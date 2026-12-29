//! 断点只属于创建它的桌面会话队列，重连后重新核对服务器和跳板链

use super::*;
use termarc_ssh::SftpResumeState;

#[derive(PartialEq, Eq)]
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

pub(super) struct SavedTransfer {
    binding: ResumeBinding,
    state: SftpResumeState,
}

impl AppCore {
    /// 取出后不能再次并发使用，覆盖许可和新会话标识不从断点恢复
    pub(super) fn take_resume(
        &self,
        id: Option<&str>,
        binding: &ResumeBinding,
    ) -> Result<SftpResumeState> {
        let Some(id) = id else {
            return Ok(SftpResumeState::default());
        };
        let mut saved = self
            .saved_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件断点不可用"))?;
        let entry = saved.get(id).context("断点不存在或正在使用")?;
        if &entry.binding != binding {
            bail!("连接、主机密钥或文件路径已变化，无法续传")
        }
        Ok(saved.remove(id).context("断点已失效")?.state)
    }

    pub(super) fn save_resume(
        &self,
        id: Option<String>,
        binding: ResumeBinding,
        state: SftpResumeState,
    ) -> Result<String> {
        let id = id.unwrap_or_else(|| Uuid::new_v4().to_string());
        self.saved_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件断点不可用"))?
            .insert(id.clone(), SavedTransfer { binding, state });
        Ok(id)
    }

    pub fn pause_file_transfer(&self, transfer_id: &str) -> Result<bool> {
        let active = self
            .file_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件传输状态不可用"))?;
        Ok(active.get(transfer_id).is_some_and(|t| t.control.pause()))
    }

    /// 用户放弃断点后只清理该记录对应的临时文件。离线时不主动建立新连接
    pub async fn discard_file_resume(
        &self,
        resume_id: &str,
        session_id: Option<&str>,
    ) -> Result<()> {
        let Some(mut saved) = self
            .saved_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件断点不可用"))?
            .remove(resume_id)
        else {
            return Ok(());
        };
        let Some(path) = saved.state.remote_partial().map(str::to_owned) else {
            return saved.state.discard_local().await;
        };
        let cleanup = async {
            let (_, _, _, current) =
                ssh_context_with_binding(&self.store, &saved.binding.connection_id).await?;
            let session = self
                .terminal_sessions
                .lock()
                .map_err(|_| anyhow::anyhow!("会话不可用"))?
                .get(session_id.context("终端已断开")?)
                .filter(|session| session.binding == current && current == saved.binding.profile)
                .map(|session| session.control.clone())
                .context("原会话已断开或配置已变更")?;
            let sftp = session.open_sftp_session(Duration::from_secs(5)).await?;
            // 大文件的前缀复核可持续较长时间，只限制单次服务器响应
            sftp.set_timeout(15);
            saved.state.discard_remote(&sftp).await
        };
        cleanup
            .await
            .with_context(|| format!("断点已放弃，请检查远程临时文件：{path}"))
    }
}
