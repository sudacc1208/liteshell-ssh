//! 保存已确认写入的断点，临时路径和偏移量只从 Core 保护的记录恢复

use super::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const CHECKPOINT_STEP: u64 = 1024 * 1024;
const PUBLISH_STEP: u64 = 4 * CHECKPOINT_STEP;
const PUBLISH_INTERVAL: Duration = Duration::from_secs(2);

/// 每个暂停的传输独占一份状态，由 Core 绑定原连接、路由和文件
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SftpResumeState {
    pub(super) point: Option<ResumePoint>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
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

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResumePoint {
    pub file: PartialFile,
    pub total: u64,
    pub offset: u64,
    digest: [u8; 32],
}

impl SftpResumeState {
    /// 检查持久化记录的方向、已确认范围和临时路径，实际文件另在使用前核验
    pub fn validate_checkpoint(&self, direction: SftpTransferDirection) -> Result<()> {
        let point = self.point.as_ref().context("断点已失效")?;
        if point.offset == 0 || point.offset >= point.total {
            bail!("文件断点范围无效");
        }
        match (&point.file, direction) {
            (
                PartialFile::Download {
                    temporary, source, ..
                },
                SftpTransferDirection::Download,
            ) => {
                remote_parts(source)?;
                if !valid_local_partial(temporary) {
                    bail!("下载断点临时路径无效");
                }
            }
            (
                PartialFile::Upload {
                    temporary, target, ..
                },
                SftpTransferDirection::Upload,
            ) => {
                let (folder, name) = remote_parts(temporary)?;
                let (target_folder, target_name) = remote_parts(target)?;
                if folder != target_folder
                    || name == target_name
                    || !valid_partial_name(name, ".tmp")
                {
                    bail!("上传断点临时路径无效");
                }
            }
            _ => bail!("文件断点与传输方向不匹配"),
        }
        Ok(())
    }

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
        self.validate_checkpoint(SftpTransferDirection::Upload)?;
        let point = self.point.as_ref().context("断点已失效")?;
        let path = self.remote_partial().context("临时文件不在远端")?;
        let (folder, name) = resolve_remote_target(sftp, path)
            .await
            .map_err(|_| anyhow::anyhow!("无法检查远程临时文件夹"))?;
        if join_remote_path(&folder, &name) != path {
            bail!("临时文件夹已变化，未删除");
        }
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
        verify_remote_partial_metadata(sftp, path, &meta)
            .await
            .map_err(|_| anyhow::anyhow!("临时文件已变化，未删除：{path}"))?;
        sftp.remove_file(path).await?;
        self.point = None;
        Ok(())
    }

    pub async fn discard_local(&mut self) -> Result<()> {
        if self.point.is_none() {
            return Ok(());
        }
        self.validate_checkpoint(SftpTransferDirection::Download)?;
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
            if prepare_local_destination(temporary).await.as_ref() != Ok(temporary)
                || !metadata.is_file()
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
            // 前缀读取可能持续很久，删除前必须重新比对路径与原打开句柄
            remove_local_partial(&file, temporary).await?;
        }
        self.point = None;
        Ok(())
    }
}

// 与 transfer_temp_token 生成的进程号、纳秒时间戳、序号三段十进制值保持一致
fn valid_partial_name(name: &str, suffix: &str) -> bool {
    let Some(token) = name
        .strip_prefix(".termarc-")
        .and_then(|name| name.strip_suffix(suffix))
    else {
        return false;
    };
    let mut parts = token.split('-');
    let mut number = || {
        parts.next().filter(|part| {
            !part.is_empty()
                && (part.len() == 1 || !part.starts_with('0'))
                && part.bytes().all(|b| b.is_ascii_digit())
        })
    };
    number().is_some_and(|pid| pid.parse::<u32>().is_ok_and(|n| n > 0))
        && number().is_some_and(|time| time.parse::<u128>().is_ok())
        && number().is_some_and(|seq| seq.parse::<u64>().is_ok())
        && parts.next().is_none()
}

fn remote_parts(path: &str) -> Result<(&str, &str)> {
    if validate_remote_path(path).is_err()
        || path.contains('\\')
        || !path.starts_with('/')
        || path[1..]
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
    {
        bail!("断点远程路径无效");
    }
    let (folder, name) = path.rsplit_once('/').context("断点远程路径无效")?;
    validate_file_name(name).map_err(anyhow::Error::msg)?;
    Ok((folder, name))
}

fn valid_local_partial(path: &Path) -> bool {
    let Some(raw) = path.to_str() else {
        return false;
    };
    if !path.is_absolute()
        || raw.chars().any(char::is_control)
        || raw
            .split(['/', '\\'])
            .any(|part| matches!(part, "." | ".."))
    {
        return false;
    }
    #[cfg(windows)]
    if let Some(std::path::Component::Prefix(prefix)) = path.components().next()
        && matches!(
            prefix.kind(),
            std::path::Prefix::DeviceNS(_) | std::path::Prefix::Verbatim(_)
        )
    {
        return false;
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| raw.ends_with(name) && valid_partial_name(name, "-part.tmp"))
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
            digest: [0; 32],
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
    ) -> Result<Sha256, TransferFailure> {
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
        if <[u8; 32]>::from(digest.clone().finalize()) != self.digest {
            return Err(changed());
        }
        Ok(digest)
    }

    /// SFTP v3 修改时间只有秒级精度，两端均复核已写入的前缀，避免拼接同秒改写的文件
    async fn verify(
        &self,
        local: &mut async_fs::File,
        remote: &mut russh_sftp::client::fs::File,
    ) -> Result<Sha256, TransferFailure> {
        let (rolling, _) = tokio::try_join!(self.check_prefix(local), self.check_prefix(remote))?;
        // 读写共用的远程句柄在读后显式切换到已确认的写入位置
        if matches!(self.file, PartialFile::Upload { .. }) {
            remote
                .seek(SeekFrom::Start(self.offset))
                .await
                .map_err(io_error)?;
        }
        // 只有两端均已复核，才使用本地前缀重建出的状态计算下一段摘要
        Ok(rolling)
    }

    pub async fn reopen_download(
        &self,
        source: &str,
        target: &Path,
        total: Option<u64>,
        modified: Option<u32>,
        remote: &mut russh_sftp::client::fs::File,
    ) -> Result<(PathBuf, async_fs::File, Sha256), TransferFailure> {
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
            || temporary == target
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
        let rolling = self.verify(&mut local, remote).await?;
        if !current_local_partial(&local, temporary).await {
            return Err(changed());
        }
        Ok((temporary.clone(), local, rolling))
    }

    pub async fn reopen_upload(
        &self,
        sftp: &SftpSession,
        target: &str,
        local: &mut async_fs::File,
        metadata: &std::fs::Metadata,
    ) -> Result<(String, russh_sftp::client::fs::File, Sha256), TransferFailure> {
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
        let rolling = self.verify(local, &mut remote).await?;
        verify_remote_partial_metadata(sftp, temporary, &attrs).await?;
        Ok((temporary.clone(), remote, rolling))
    }
}

// SFTP 的 flush 已等待写入确认，本地下载还需在原写入句柄上同步数据
pub(super) trait CheckpointTarget: AsyncWrite + Unpin {
    fn sync_checkpoint(&mut self) -> impl Future<Output = std::io::Result<()>> + Send {
        std::future::ready(Ok(()))
    }
}

impl CheckpointTarget for russh_sftp::client::fs::File {}

impl CheckpointTarget for async_fs::File {
    async fn sync_checkpoint(&mut self) -> std::io::Result<()> {
        self.sync_data().await
    }
}

#[cfg(test)]
impl CheckpointTarget for tokio::io::Sink {}

#[cfg(test)]
impl CheckpointTarget for Vec<u8> {}

pub(super) struct CheckpointWriter<'a> {
    point: &'a mut ResumePoint,
    rolling: Sha256,
    checkpoints: Option<&'a mpsc::Sender<SftpResumeState>>,
    published: Option<(u64, Instant)>,
}

impl<'a> CheckpointWriter<'a> {
    pub fn new(
        point: &'a mut ResumePoint,
        rolling: Sha256,
        checkpoints: Option<&'a mpsc::Sender<SftpResumeState>>,
    ) -> Self {
        Self {
            rolling,
            point,
            checkpoints,
            published: None,
        }
    }

    pub fn offset(&self) -> u64 {
        self.point.offset
    }

    pub async fn written<W: CheckpointTarget>(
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
            // 首个有效断点尽早送出，之后只在检查点按传输量或耗时决定是否同步
            let publish = self.checkpoints.filter(|_| {
                self.published.is_none_or(|(offset, time)| {
                    bytes - offset >= PUBLISH_STEP || time.elapsed() >= PUBLISH_INTERVAL
                })
            });
            if publish.is_some() {
                writer.sync_checkpoint().await.map_err(|error| {
                    TransferFailure::Failed(format!("同步断点数据失败：{error}"))
                })?;
            }
            self.point.offset = bytes;
            self.point.digest = self.rolling.clone().finalize().into();
            if let Some(sender) = publish {
                sender
                    .send(SftpResumeState {
                        point: Some(self.point.clone()),
                    })
                    .await
                    .map_err(|_| TransferFailure::Failed("文件断点保存通道已关闭".to_owned()))?;
                self.published = Some((bytes, Instant::now()));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_rejects_an_invalid_range_direction_or_remote_path() {
        use SftpTransferDirection::*;
        let mut state = SftpResumeState::default();
        assert!(state.validate_checkpoint(Upload).is_err());
        state.point = Some(ResumePoint::new(
            PartialFile::Upload {
                temporary: unique_remote_path("/folder"),
                target: "/folder/file".into(),
                modified: None,
            },
            8,
        ));
        for offset in [0, 8, 9, u64::MAX] {
            state.point.as_mut().unwrap().offset = offset;
            assert!(state.validate_checkpoint(Upload).is_err());
        }
        state.point.as_mut().unwrap().offset = 4;
        state.validate_checkpoint(Upload).unwrap();
        assert!(state.validate_checkpoint(Download).is_err());
        assert!(state.validate_checkpoint(RemoteCopy).is_err());
        for path in [
            "/folder/file",
            "/folder/.termarc-1-2-3-backup.tmp",
            "/folder/.termarc-1-2-x.tmp",
            "/folder/.termarc-1-2-3-4.tmp",
            "/folder/.termarc-1-2-3.tmp\n",
            "/folder/.termarc-1-2-18446744073709551616.tmp",
            "/folder/../folder/.termarc-1-2-3.tmp",
            "/other/.termarc-1-2-3.tmp",
            "folder/.termarc-1-2-3.tmp",
        ] {
            if let PartialFile::Upload { temporary, .. } = &mut state.point.as_mut().unwrap().file {
                *temporary = path.into();
            }
            assert!(state.validate_checkpoint(Upload).is_err(), "{path:?}");
        }
    }

    #[test]
    fn checkpoint_accepts_only_local_partial_paths_created_for_downloads() {
        let target = std::env::temp_dir().join("target.txt");
        let path = unique_local_path(&target, "part");
        assert!(valid_local_partial(&path));
        assert!(!valid_local_partial(&unique_local_path(&target, "backup")));
        assert!(!valid_local_partial(&target));
        assert!(!valid_local_partial(Path::new(path.file_name().unwrap())));
        assert!(!valid_local_partial(
            &target.join("..").join(path.file_name().unwrap())
        ));
        #[cfg(windows)]
        assert!(!valid_local_partial(Path::new(
            r"\\?\GLOBALROOT\Device\.termarc-1-2-3-part.tmp"
        )));
    }

    #[tokio::test]
    async fn closing_failure_or_late_pause_preserves_the_last_confirmed_block() {
        for mode in ["close_failure", "pause", "cancel", "commit"] {
            let mut point = ResumePoint::new(
                PartialFile::Upload {
                    temporary: unique_remote_path("/"),
                    target: "/target".into(),
                    modified: None,
                },
                8,
            );
            let mut writer = tokio::io::sink();
            let mut checkpoint = CheckpointWriter::new(&mut point, Sha256::new(), None);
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
