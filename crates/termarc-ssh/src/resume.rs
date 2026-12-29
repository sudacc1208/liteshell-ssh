//! 只在当前应用内保留已确认写入的断点，临时路径和偏移量不接受前端输入

use super::*;
use sha2::{Digest, Sha256};

const CHECKPOINT_STEP: u64 = 1024 * 1024;

/// 每个暂停的传输独占一份状态，由 Core 绑定原连接、路由和文件
#[derive(Default)]
pub struct SftpResumeState {
    pub(super) point: Option<ResumePoint>,
}

pub(super) enum PartialFile {
    Download {
        temporary: PathBuf,
        identity: (u64, u64),
        source: String,
        modified: Option<u32>,
    },
    Upload {
        temporary: String,
        target: String,
        modified: Option<SystemTime>,
    },
}

pub(super) struct ResumePoint {
    pub file: PartialFile,
    pub total: u64,
    pub offset: u64,
    digest: Sha256,
}

impl SftpResumeState {
    pub fn progress(&self) -> Option<SftpTransferProgress> {
        self.point.as_ref().map(|p| SftpTransferProgress {
            transferred_bytes: p.offset,
            total_bytes: Some(p.total),
        })
    }

    /// 放弃时只处理本次传输生成的临时文件
    pub fn remote_partial(&self) -> Option<&str> {
        match &self.point.as_ref()?.file {
            PartialFile::Upload { temporary, .. } => Some(temporary),
            _ => None,
        }
    }

    pub async fn discard_remote(&mut self, sftp: &SftpSession) -> Result<()> {
        let point = self.point.as_ref().context("断点已失效")?;
        let path = self.remote_partial().context("临时文件不在远端")?;
        let Some(meta) = remote_metadata(sftp, path)
            .await
            .map_err(|_| anyhow::anyhow!("无法检查远程临时文件"))?
        else {
            self.point = None;
            return Ok(());
        };
        if meta.file_type() != SftpFileType::File
            || meta
                .size
                .is_none_or(|n| n < point.offset || n > point.total)
        {
            bail!("临时文件已变化，未删除");
        }
        let mut file = sftp.open(path).await?;
        point
            .check_prefix(&mut file)
            .await
            .map_err(|_| anyhow::anyhow!("临时文件已变化，未删除"))?;
        file.close().await?;
        sftp.remove_file(path).await?;
        self.point = None;
        Ok(())
    }

    pub async fn discard_local(&mut self) -> Result<()> {
        if let Some(point) = self.point.as_ref()
            && let PartialFile::Download {
                temporary,
                identity,
                ..
            } = &point.file
            && let Some(metadata) = local_metadata(temporary)
                .await
                .map_err(|_| anyhow::anyhow!("无法检查本地临时文件"))?
        {
            if !metadata.is_file()
                || metadata.file_type().is_symlink()
                || metadata.len() < point.offset
                || metadata.len() > point.total
            {
                bail!("临时文件已变化，未删除：{}", temporary.display());
            }
            let mut file = async_fs::File::open(temporary).await?;
            if local_file_identity(&file).await != Some(*identity)
                || !same_file_identity(&file, temporary, &metadata).await
                || point.check_prefix(&mut file).await.is_err()
            {
                bail!("临时文件已变化，未删除：{}", temporary.display());
            }
            drop(file);
            async_fs::remove_file(temporary).await?;
        }
        self.point = None;
        Ok(())
    }
}

fn changed() -> TransferFailure {
    TransferFailure::Failed("源文件或临时文件已变化，请放弃断点后重新传输。".to_owned())
}

fn io_error(error: impl std::fmt::Display) -> TransferFailure {
    TransferFailure::Failed(format!("无法验证文件断点：{error}"))
}

impl ResumePoint {
    pub fn new(file: PartialFile, total: u64) -> Self {
        Self {
            file,
            total,
            offset: 0,
            digest: Sha256::new(),
        }
    }

    /// 保留已完成 flush 的部分，未确认写入的尾部会在下次从断点重新写入
    pub fn save(
        self,
        slot: &mut Option<&mut SftpResumeState>,
        result: &Result<(), TransferFailure>,
        control: &SftpTransferControl,
    ) -> bool {
        let Some(slot) = slot.as_mut() else {
            return false;
        };
        slot.point = None;
        if self.offset == 0
            || self.offset >= self.total
            || result.is_ok()
            || (matches!(result, Err(TransferFailure::Cancelled)) && !control.is_paused())
        {
            return false;
        }
        slot.point = Some(self);
        true
    }

    async fn check_prefix(
        &self,
        local: &mut (impl AsyncRead + tokio::io::AsyncSeek + Unpin),
    ) -> Result<(), TransferFailure> {
        let mut digest = Sha256::new();
        let mut buf = vec![0; 64 * 1024];
        let mut left = self.offset;
        local.seek(SeekFrom::Start(0)).await.map_err(io_error)?;
        while left > 0 {
            let size = left.min(buf.len() as u64) as usize;
            local.read_exact(&mut buf[..size]).await.map_err(io_error)?;
            digest.update(&buf[..size]);
            left -= size as u64;
        }
        if digest.finalize() != self.digest.clone().finalize() {
            return Err(changed());
        }
        Ok(())
    }

    /// SFTP v3 修改时间只有秒级精度，两端均复核已写入的前缀，避免拼接同秒改写的文件
    async fn verify(
        &self,
        local: &mut async_fs::File,
        remote: &mut russh_sftp::client::fs::File,
    ) -> Result<(), TransferFailure> {
        tokio::try_join!(self.check_prefix(local), self.check_prefix(remote))?;
        // 读写共用的远程句柄在读后显式切换到已确认的写入位置
        if matches!(self.file, PartialFile::Upload { .. }) {
            remote
                .seek(SeekFrom::Start(self.offset))
                .await
                .map_err(io_error)?;
        }
        Ok(())
    }

    pub async fn reopen_download(
        &self,
        source: &str,
        target: &Path,
        total: Option<u64>,
        modified: Option<u32>,
        remote: &mut russh_sftp::client::fs::File,
    ) -> Result<(PathBuf, async_fs::File), TransferFailure> {
        let PartialFile::Download {
            temporary,
            identity,
            source: original,
            modified: version,
        } = &self.file
        else {
            return Err(changed());
        };
        if original != source
            || temporary.parent() != target.parent()
            || Some(self.total) != total
            || modified != *version
        {
            return Err(changed());
        }
        let metadata = async_fs::symlink_metadata(temporary)
            .await
            .map_err(io_error)?;
        if !metadata.is_file()
            || metadata.file_type().is_symlink()
            || metadata.len() < self.offset
            || metadata.len() > self.total
        {
            return Err(changed());
        }
        let mut local = async_fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(temporary)
            .await
            .map_err(io_error)?;
        if local_file_identity(&local).await != Some(*identity)
            || !same_file_identity(&local, temporary, &metadata).await
        {
            return Err(changed());
        }
        self.verify(&mut local, remote).await?;
        Ok((temporary.clone(), local))
    }

    pub async fn reopen_upload(
        &self,
        sftp: &SftpSession,
        target: &str,
        local: &mut async_fs::File,
        metadata: &std::fs::Metadata,
    ) -> Result<(String, russh_sftp::client::fs::File), TransferFailure> {
        let PartialFile::Upload {
            temporary,
            target: original,
            modified,
        } = &self.file
        else {
            return Err(changed());
        };
        if original != target
            || metadata.len() != self.total
            || metadata.modified().ok() != *modified
        {
            return Err(changed());
        }
        let attrs = remote_metadata(sftp, temporary)
            .await?
            .ok_or_else(changed)?;
        if attrs.file_type() != SftpFileType::File
            || attrs.size.is_none_or(|n| n < self.offset || n > self.total)
        {
            return Err(changed());
        }
        // 只打开已有的普通文件，禁止续传时创建、追加或截断
        let mut remote = sftp
            .open_with_flags(temporary.clone(), OpenFlags::READ | OpenFlags::WRITE)
            .await
            .map_err(io_error)?;
        self.verify(local, &mut remote).await?;
        Ok((temporary.clone(), remote))
    }
}

pub(super) struct CheckpointWriter<'a> {
    point: &'a mut ResumePoint,
    rolling: Sha256,
}

impl<'a> CheckpointWriter<'a> {
    pub fn new(point: &'a mut ResumePoint) -> Self {
        Self {
            rolling: point.digest.clone(),
            point,
        }
    }

    pub fn offset(&self) -> u64 {
        self.point.offset
    }

    pub async fn written<W: AsyncWrite + Unpin>(
        &mut self,
        writer: &mut W,
        data: &[u8],
        bytes: u64,
    ) -> Result<(), TransferFailure> {
        self.rolling.update(data);
        // 最后一块写完后仍有关闭与复核步骤，失败时应能回到上一处已确认的断点
        if bytes < self.point.total
            && (self.point.offset == 0 || bytes - self.point.offset >= CHECKPOINT_STEP)
        {
            writer
                .flush()
                .await
                .map_err(|error| TransferFailure::Failed(format!("刷新传输数据失败：{error}")))?;
            self.point.offset = bytes;
            self.point.digest = self.rolling.clone();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn closing_failure_or_late_pause_preserves_the_last_confirmed_block() {
        for mode in ["close_failure", "pause", "cancel", "commit"] {
            let mut point = ResumePoint::new(
                PartialFile::Upload {
                    temporary: "/.partial".into(),
                    target: "/target".into(),
                    modified: None,
                },
                8,
            );
            let mut writer = tokio::io::sink();
            let mut checkpoint = CheckpointWriter::new(&mut point);
            checkpoint.written(&mut writer, b"abcd", 4).await.unwrap();
            checkpoint.written(&mut writer, b"efgh", 8).await.unwrap();
            let control = SftpTransferControl::new();
            let result = match mode {
                "close_failure" => Err(TransferFailure::Failed("close failed".into())),
                "pause" => {
                    assert!(control.pause());
                    Ok(())
                }
                "cancel" => {
                    assert!(control.cancel());
                    Ok(())
                }
                _ => Ok(()),
            };
            let prepared = control.prepare_commit(result);
            let mut state = SftpResumeState::default();
            let keep = point.save(&mut Some(&mut state), &prepared, &control);
            assert_eq!(keep, matches!(mode, "close_failure" | "pause"));
            assert_eq!(
                state.progress().map(|p| p.transferred_bytes),
                keep.then_some(4)
            );
            if let Some(saved) = state.point {
                saved
                    .check_prefix(&mut std::io::Cursor::new(b"abcd----"))
                    .await
                    .unwrap();
            }
            if mode == "commit" {
                assert!(!control.pause());
            }
        }
    }
}
