//! 暂停时在本机保存受保护的断点，恢复时重新核对连接、跳板链和路径

use super::*;
use serde::{Deserialize, Serialize};
use termarc_security::{protect_transfer_checkpoint, unprotect_transfer_checkpoint};
use termarc_ssh::SftpResumeState;

#[derive(PartialEq, Eq, Serialize, Deserialize)]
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

    async fn persist(&self, store: &Store) -> Result<()> {
        self.validate(&self.id, &self.binding.connection_id)?;
        let protected = protect_transfer_checkpoint(&serde_json::to_vec(self)?)?;
        store
            .insert_file_resume(
                &self.binding.connection_id,
                &self.id,
                &serde_json::to_string(&protected)?,
            )
            .await?;
        Ok(())
    }

    fn into_item(self) -> Result<PausedTransfer> {
        let progress = self.state.progress().context("断点缺少进度")?;
        Ok(PausedTransfer {
            resume_id: self.id,
            connection_id: self.binding.connection_id,
            direction: self.binding.direction,
            local_path: self.binding.local_path.context("断点缺少本机路径")?,
            remote_path: self.binding.remote_path,
            transferred_bytes: progress.transferred_bytes,
            total_bytes: progress.total_bytes.context("断点缺少文件大小")?,
        })
    }
}

impl AppCore {
    /// 读取本机队列，不发起连接、不打开文件，也不自动执行传输
    pub async fn list_file_resumes(&self, connection_id: &str) -> Result<FileResumeListing> {
        let rows = self.store.file_resumes(connection_id, None).await?;
        let mut listing = FileResumeListing::default();
        for (id, payload) in rows {
            match SavedTransfer::decode(&id, connection_id, &payload)
                .and_then(SavedTransfer::into_item)
            {
                Ok(item) => listing.items.push(item),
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

    /// 校验绑定后才认领，其他窗口先取走或替换记录时绝不复用旧状态
    async fn claim_resume(
        &self,
        connection_id: &str,
        id: &str,
        expected: Option<&ResumeBinding>,
    ) -> Result<Option<SavedTransfer>> {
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
                return Ok(memory.remove(id));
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
        let claimed = self
            .store
            .consume_file_resume(connection_id, id, &payload)
            .await?;
        Ok(claimed.then_some(saved))
    }

    pub(super) async fn take_resume(
        &self,
        id: Option<&str>,
        binding: &ResumeBinding,
    ) -> Result<Option<SftpResumeState>> {
        let Some(id) = id else {
            return Ok(Some(SftpResumeState::default()));
        };
        Ok(self
            .claim_resume(&binding.connection_id, id, Some(binding))
            .await?
            .map(|s| s.state))
    }

    pub(super) async fn save_resume(
        &self,
        id: Option<String>,
        binding: ResumeBinding,
        state: SftpResumeState,
    ) -> Result<(String, bool)> {
        let id = id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let saved = SavedTransfer {
            id: id.clone(),
            binding,
            state,
        };
        if let Err(reason) = saved.persist(&self.store).await {
            // 本次会话仍可继续或取消。桌面必须阻止此类任务随标签关闭而丢失
            tracing::warn!(error=%reason, "无法持久化文件断点，已保留在当前会话");
            self.saved_transfers
                .lock()
                .map_err(|_| anyhow::anyhow!("文件断点不可用"))?
                .insert(id.clone(), saved);
            return Ok((id, false));
        }
        Ok((id, true))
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
        let Some(saved) = self.claim_resume(connection_id, resume_id, None).await? else {
            return Ok(None);
        };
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
