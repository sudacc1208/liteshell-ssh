//! 传输和暂停时在本机保存受保护的断点，恢复时重新核对连接、跳板链和路径

use super::*;
use serde::{Deserialize, Serialize};
use termarc_security::{protect_transfer_checkpoint, unprotect_transfer_checkpoint};
use termarc_ssh::SftpResumeState;

#[cfg(windows)]
pub(super) fn connection_marker_key(connection_id: &str) -> u128 {
    let digest = Sha256::digest(connection_id.as_bytes());
    let mut key = [0; 16];
    key.copy_from_slice(&digest[..16]);
    u128::from_le_bytes(key)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ResumeBinding {
    connection_id: String,
    profile: TerminalSessionBinding,
    direction: FileTransferDirection,
    local_path: Option<String>,
    remote_path: String,
}

impl ResumeBinding {
    pub(super) fn new(
        request: &RemoteFileTransferRequest,
        profile: TerminalSessionBinding,
    ) -> Self {
        Self {
            connection_id: request.connection_id.clone(),
            profile,
            direction: request.direction,
            local_path: request.local_path.clone(),
            remote_path: request.remote_path.clone(),
        }
    }
}

impl From<FileTransferDirection> for SftpTransferDirection {
    fn from(value: FileTransferDirection) -> Self {
        match value {
            FileTransferDirection::Upload => Self::Upload,
            FileTransferDirection::Download => Self::Download,
            FileTransferDirection::RemoteCopy => Self::RemoteCopy,
        }
    }
}

// 仅持久化文件和原连接的身份，覆盖许可、密码、会话编号都不跨次复用
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SavedTransfer {
    id: String,
    binding: ResumeBinding,
    state: SftpResumeState,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    in_progress: bool,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct FileResumeListing {
    pub items: Vec<PausedTransfer>,
    pub unavailable_count: usize,
}

/// 只有显示队列和重建请求所需的字段可交给桌面
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PausedTransfer {
    resume_id: String,
    interrupted: bool,
    connection_id: String,
    direction: FileTransferDirection,
    local_path: String,
    remote_path: String,
    transferred_bytes: u64,
    total_bytes: u64,
}

impl SavedTransfer {
    fn validate(&self, id: &str, connection_id: &str) -> Result<()> {
        if self.id != id
            || Uuid::parse_str(id).is_err()
            || self.binding.connection_id != connection_id
            || self.binding.profile.connection.connection_id != connection_id
            || self
                .binding
                .local_path
                .as_deref()
                .is_none_or(|path| !std::path::Path::new(path).is_absolute())
            || self.binding.remote_path.is_empty()
        {
            bail!("文件断点与原连接或文件不匹配");
        }
        self.state
            .validate_checkpoint(self.binding.direction.into())
    }

    fn decode(id: &str, connection_id: &str, payload: &str) -> Result<Self> {
        let protected: Vec<u8> = serde_json::from_str(payload).context("断点记录格式无效")?;
        let plain =
            unprotect_transfer_checkpoint(&protected).context("无法在当前 Windows 账户读取断点")?;
        let saved: Self =
            serde_json::from_slice(&plain).map_err(|_| anyhow::anyhow!("断点内容无效"))?;
        saved.validate(id, connection_id)?;
        Ok(saved)
    }

    fn seal(&self) -> Result<String> {
        self.validate(&self.id, &self.binding.connection_id)?;
        let protected = protect_transfer_checkpoint(&serde_json::to_vec(self)?)?;
        Ok(serde_json::to_string(&protected)?)
    }

    fn is_active(&self) -> Result<bool> {
        #[cfg(windows)]
        if self.in_progress {
            let id = Uuid::parse_str(&self.id)?;
            return termarc_security::TransferMarker::is_active(id.as_u128())
                .context("无法确认传输是否仍在运行");
        }
        Ok(false)
    }

    fn into_item(self) -> Result<PausedTransfer> {
        let progress = self.state.progress().context("断点缺少进度")?;
        Ok(PausedTransfer {
            resume_id: self.id,
            interrupted: self.in_progress,
            connection_id: self.binding.connection_id,
            direction: self.binding.direction,
            local_path: self.binding.local_path.context("断点缺少本机路径")?,
            remote_path: self.binding.remote_path,
            transferred_bytes: progress.transferred_bytes,
            total_bytes: progress.total_bytes.context("断点缺少文件大小")?,
        })
    }
}

/// 传输期间始终保留最近一次成功写入的快照，正常结束再按版本清理
pub(super) struct TransferJournal {
    id: String,
    durable: Option<(String, SftpTransferProgress)>,
    #[cfg(windows)]
    _marker: termarc_security::TransferMarker,
}

pub(super) struct PausedPosition {
    pub id: String,
    pub progress: SftpTransferProgress,
    pub persisted: bool,
    pub warning: Option<&'static str>,
}

impl TransferJournal {
    fn new() -> Result<Self> {
        let id = Uuid::new_v4();
        Ok(Self {
            id: id.to_string(),
            durable: None,
            #[cfg(windows)]
            _marker: termarc_security::TransferMarker::create(id.as_u128())
                .context("创建文件传输标记失败")?,
        })
    }

    async fn write(&self, store: &Store, saved: &SavedTransfer) -> Result<String> {
        let payload = saved.seal()?;
        let host = &saved.binding.connection_id;
        if let Some((old, _)) = &self.durable {
            if !store
                .replace_file_resume(host, &self.id, old, &saved.id, &payload)
                .await?
            {
                bail!("文件断点已变化，无法更新");
            }
        } else {
            store.insert_file_resume(host, &saved.id, &payload).await?;
        }
        Ok(payload)
    }

    /// 与传输并行，按顺序写入已确认的快照。关闭通道并排空后才能提交最终状态
    pub(super) async fn record(
        &mut self,
        store: &Store,
        binding: &ResumeBinding,
        mut updates: mpsc::Receiver<SftpResumeState>,
    ) {
        let mut failed = false;
        while let Some(state) = updates.recv().await {
            let Some(progress) = state.progress() else {
                continue;
            };
            if self
                .durable
                .as_ref()
                .is_some_and(|(_, last)| last.transferred_bytes >= progress.transferred_bytes)
            {
                continue;
            }
            let saved = SavedTransfer {
                id: self.id.clone(),
                binding: binding.clone(),
                state,
                in_progress: true,
            };
            match self.write(store, &saved).await {
                Ok(payload) => {
                    self.durable = Some((payload, progress));
                    failed = false;
                }
                Err(error) if !failed => {
                    // 存储故障不终止文件传输，后续的已确认进度会再次尝试
                    tracing::warn!(%error, "未能保存传输中的恢复进度");
                    failed = true;
                }
                Err(_) => {}
            }
        }
    }

    pub(super) async fn cleanup_warning(
        self,
        store: &Store,
        connection_id: &str,
    ) -> Option<String> {
        self.retire(store, connection_id).await.err().map(|error| {
            tracing::warn!(%error, "传输已结束，断点清理失败");
            "传输已结束，但断点未能清理。若再次出现旧记录，请核对文件后放弃该记录。".to_owned()
        })
    }

    pub(super) async fn retire(self, store: &Store, connection_id: &str) -> Result<()> {
        if let Some((payload, _)) = self.durable {
            store
                .consume_file_resume(connection_id, &self.id, &payload)
                .await
                .context("清理已结束的文件断点失败")?;
        }
        Ok(())
    }
}

impl AppCore {
    /// 读取本机队列，不发起连接、不打开文件，也不自动执行传输
    pub async fn list_file_resumes(&self, connection_id: &str) -> Result<FileResumeListing> {
        let rows = self.store.file_resumes(connection_id, None).await?;
        let mut listing = FileResumeListing::default();
        for (id, payload) in rows {
            match SavedTransfer::decode(&id, connection_id, &payload).and_then(|saved| {
                if saved.is_active()? {
                    Ok(None)
                } else {
                    saved.into_item().map(Some)
                }
            }) {
                Ok(Some(item)) => listing.items.push(item),
                Ok(None) => {}
                Err(_) => listing.unavailable_count += 1,
            }
        }
        Ok(listing)
    }

    pub(super) async fn check_resumes_before_delete(
        &self,
        connection_id: &str,
    ) -> Result<Vec<(String, String)>> {
        let memory = self
            .saved_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件断点不可用"))?
            .values()
            .any(|saved| saved.binding.connection_id == connection_id);
        let rows = self.store.file_resumes(connection_id, None).await?;
        if memory
            || rows
                .iter()
                .any(|(id, payload)| SavedTransfer::decode(id, connection_id, payload).is_ok())
        {
            bail!("此连接还有已保存的文件传输，请在传输面板继续或放弃后再删除。");
        }
        Ok(rows)
    }

    /// 校验原始授权和文件后读取快照，真正接手时仍须原子校验版本
    async fn read_resume(
        &self,
        connection_id: &str,
        id: &str,
        expected: Option<&ResumeBinding>,
    ) -> Result<Option<(SavedTransfer, Option<String>)>> {
        let check = |saved: &SavedTransfer| -> Result<()> {
            if saved.binding.connection_id != connection_id
                || expected.is_some_and(|binding| binding != &saved.binding)
            {
                bail!("连接、主机密钥或文件路径已变化，无法续传");
            }
            Ok(())
        };
        {
            let mut memory = self
                .saved_transfers
                .lock()
                .map_err(|_| anyhow::anyhow!("文件断点不可用"))?;
            if let Some(saved) = memory.get(id) {
                check(saved)?;
                return Ok(memory.remove(id).map(|saved| (saved, None)));
            }
        }
        let Some((_, payload)) = self
            .store
            .file_resumes(connection_id, Some(id))
            .await?
            .pop()
        else {
            return Ok(None);
        };
        let saved = SavedTransfer::decode(id, connection_id, &payload)?;
        check(&saved)?;
        if saved.is_active()? {
            bail!("此传输正在其他窗口运行，请稍后再试。");
        }
        Ok(Some((saved, Some(payload))))
    }

    pub(super) async fn take_resume(
        &self,
        id: Option<&str>,
        binding: &ResumeBinding,
    ) -> Result<Option<(TransferJournal, SftpResumeState)>> {
        let mut journal = TransferJournal::new()?;
        let Some(id) = id else {
            return Ok(Some((journal, SftpResumeState::default())));
        };
        let host = &binding.connection_id;
        let Some((mut saved, previous)) = self.read_resume(host, id, Some(binding)).await? else {
            return Ok(None);
        };
        if let Some(old) = previous {
            // 不先删除旧记录。即使在握手或长时间校验前缀时退出，仍可从原来的字节位置继续
            saved.id.clone_from(&journal.id);
            saved.in_progress = true;
            let progress = saved.state.progress().context("断点缺少进度")?;
            let payload = saved.seal()?;
            if !self
                .store
                .replace_file_resume(host, id, &old, &journal.id, &payload)
                .await?
            {
                return Ok(None);
            }
            journal.durable = Some((payload, progress));
        }
        Ok(Some((journal, saved.state)))
    }

    pub(super) async fn save_resume(
        &self,
        journal: TransferJournal,
        prior: Option<String>,
        binding: ResumeBinding,
        state: SftpResumeState,
    ) -> Result<PausedPosition> {
        let progress = state.progress().context("断点缺少进度")?;
        let id = prior.unwrap_or_else(|| journal.id.clone());
        let saved = SavedTransfer {
            id: id.clone(),
            binding,
            state,
            in_progress: false,
        };
        if let Err(reason) = journal.write(&self.store, &saved).await {
            tracing::warn!(error=%reason, "未能保存暂停时的文件进度");
            // 不能把同一临时文件分别交给内存记录和上一次仍有效的持久化记录
            if let Some((_, last)) = journal.durable {
                return Ok(PausedPosition {
                    id: journal.id,
                    persisted: true,
                    progress: last,
                    warning: Some("最新进度未能保存，可从上次保存的位置继续。"),
                });
            }
            self.saved_transfers
                .lock()
                .map_err(|_| anyhow::anyhow!("文件断点不可用"))?
                .insert(id.clone(), saved);
            return Ok(PausedPosition {
                id,
                persisted: false,
                progress,
                warning: Some("保存断点失败，当前只能在本次运行中继续传输。"),
            });
        }
        Ok(PausedPosition {
            id,
            persisted: true,
            progress,
            warning: None,
        })
    }

    pub fn pause_file_transfer(&self, transfer_id: &str) -> Result<bool> {
        let active = self
            .file_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件传输状态不可用"))?;
        Ok(active.get(transfer_id).is_some_and(|t| t.control.pause()))
    }

    /// 返回的警告表示断点已经移除，但临时文件需要用户核查
    pub async fn discard_file_resume(
        &self,
        connection_id: &str,
        resume_id: &str,
        session_id: Option<&str>,
    ) -> Result<Option<String>> {
        let Some((saved, previous)) = self.read_resume(connection_id, resume_id, None).await?
        else {
            return Ok(None);
        };
        if let Some(payload) = previous
            && !self
                .store
                .consume_file_resume(connection_id, resume_id, &payload)
                .await?
        {
            return Ok(None);
        }
        Ok(self
            .cleanup_partial(saved.binding, saved.state, session_id)
            .await
            .err()
            .map(|error| error.to_string()))
    }

    pub(super) async fn cleanup_partial(
        &self,
        binding: ResumeBinding,
        mut state: SftpResumeState,
        session_id: Option<&str>,
    ) -> Result<()> {
        let Some(path) = state.remote_partial().map(str::to_owned) else {
            return state.discard_local().await;
        };
        let cleanup = async {
            let (_, _, _, current) =
                ssh_context_with_binding(&self.store, &binding.connection_id).await?;
            let session = self
                .terminal_sessions
                .lock()
                .map_err(|_| anyhow::anyhow!("会话不可用"))?
                .get(session_id.context("终端已断开")?)
                .filter(|session| session.binding == current && current == binding.profile)
                .map(|session| session.control.clone())
                .context("原会话已断开或配置已变更")?;
            let sftp = session.open_sftp_session(Duration::from_secs(5)).await?;
            // 大文件的前缀复核可持续较长时间，只限制单次服务器响应
            sftp.set_timeout(15);
            state.discard_remote(&sftp).await
        };
        cleanup
            .await
            .with_context(|| format!("断点已放弃，请检查远程临时文件：{path}"))
    }
}
