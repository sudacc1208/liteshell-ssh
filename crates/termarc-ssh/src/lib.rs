//! 交互与非交互 SSH 操作共用的传输边界

use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::SeekFrom,
    ops::{Deref, DerefMut},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU8, AtomicU16, AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

mod resume;
pub use resume::SftpResumeState;
use resume::{CheckpointWriter, PartialFile, ResumePoint};

use anyhow::{Context, Result, bail};
use russh::{
    ChannelMsg, Disconnect,
    keys::{PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate, ssh_key::HashAlg},
};
use russh_sftp::{
    client::{RawSftpSession, SftpSession, error::Error as SftpClientError},
    protocol::{FileAttributes, FileType as SftpFileType, OpenFlags, StatusCode},
};
use tokio::{
    fs as async_fs,
    io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWrite, AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream},
    sync::{Mutex as AsyncMutex, Semaphore, mpsc, oneshot, watch},
    task::JoinSet,
};

/// 一次 SSH 探测观察到的主机密钥
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostKeyObservation {
    pub algorithm: String,
    pub fingerprint_sha256: String,
}

/// SSH 连通性与凭据验证结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeResult {
    Authenticated,
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
}

/// 提供给 SSH 客户端的认证秘密
pub enum Authentication {
    Password(String),
    PrivateKey {
        contents: String,
        passphrase: Option<String>,
    },
    Routed {
        authentication: Box<Authentication>,
        proxy_jumps: Vec<ProxyJumpHop>,
    },
}

/// 已保存的 SSH 跳板机连接与主机密钥确认
pub struct ProxyJumpHop {
    pub name: String,
    pub hostname: String,
    pub port: u16,
    pub username: String,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
}

/// 安装交互式 SSH 会话时发生的错误
#[derive(Debug)]
pub enum TerminalOpenError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    Failed(String),
}

/// 从远程 PTY 收到的事件
#[derive(Debug)]
pub enum TerminalOutputEvent {
    Data(Vec<u8>),
    Closed {
        reason: Option<String>,
        retryable: bool,
    },
}

enum TerminalCommand {
    Input(Vec<u8>),
    Resize {
        columns: u32,
        rows: u32,
    },
    OpenSftpSession {
        timeout_duration: Duration,
        response: oneshot::Sender<std::result::Result<Arc<SftpSession>, String>>,
    },
    OpenRawSftpSession {
        timeout_duration: Duration,
        response: oneshot::Sender<std::result::Result<RawSftpSession, String>>,
    },
    ReadLinuxMetrics {
        timeout_duration: Duration,
        response: oneshot::Sender<std::result::Result<LinuxMetricsSnapshot, String>>,
    },
    Close,
}

/// 已打开 PTY 会话的写入与尺寸控制接口
#[derive(Clone)]
pub struct TerminalControl {
    sender: mpsc::Sender<TerminalCommand>,
    sftp_session: Arc<AsyncMutex<Option<Arc<SftpSession>>>>,
    directory_cursors: Arc<AsyncMutex<HashMap<(String, usize), RemoteDirectoryCursor>>>,
}

struct RemoteDirectoryCursor {
    sftp: RawSftpSession,
    handle: String,
    canonical_path: String,
    position: u64,
    pending: VecDeque<SftpDirectoryEntry>,
    last_used: Instant,
}

impl TerminalControl {
    /// 判断终端控制通道是否已关闭
    pub fn is_closed(&self) -> bool {
        self.sender.is_closed()
    }

    /// 将键盘或粘贴输入写入远程终端
    pub async fn write(&self, data: Vec<u8>) -> Result<()> {
        if data.len() > 64 * 1024 {
            bail!("单次终端输入不能超过 64 KiB");
        }
        self.sender
            .send(TerminalCommand::Input(data))
            .await
            .context("终端会话已关闭")
    }

    /// 将远程 PTY 调整为新的字符行列数
    pub async fn resize(&self, columns: u32, rows: u32) -> Result<()> {
        if !(2..=500).contains(&columns) || !(2..=300).contains(&rows) {
            bail!("终端尺寸超出允许范围");
        }
        self.sender
            .send(TerminalCommand::Resize { columns, rows })
            .await
            .context("终端会话已关闭")
    }

    /// 在当前已验证的 SSH 连接上复用 SFTP 通道
    pub async fn open_sftp_session(&self, timeout_duration: Duration) -> Result<Arc<SftpSession>> {
        let mut cached = self.sftp_session.lock().await;
        if let Some(session) = cached.as_ref() {
            return Ok(session.clone());
        }

        let (response, receiver) = oneshot::channel();
        self.sender
            .send(TerminalCommand::OpenSftpSession {
                timeout_duration,
                response,
            })
            .await
            .context("终端会话已关闭")?;
        let session = receiver
            .await
            .context("终端会话已关闭")?
            .map_err(anyhow::Error::msg)?;
        *cached = Some(session.clone());
        Ok(session)
    }

    /// 在当前已验证的 SSH 连接上采集 Linux 服务器指标
    pub async fn read_linux_metrics(
        &self,
        timeout_duration: Duration,
    ) -> Result<LinuxMetricsSnapshot> {
        let (response, receiver) = oneshot::channel();
        self.sender
            .send(TerminalCommand::ReadLinuxMetrics {
                timeout_duration,
                response,
            })
            .await
            .context("终端会话已关闭")?;
        receiver
            .await
            .context("终端会话已关闭")?
            .map_err(anyhow::Error::msg)
    }

    /// 在当前 SSH 连接上为远程目录分页打开独立 SFTP 通道
    pub async fn list_remote_directory_page(
        &self,
        path: &str,
        offset: u64,
        limit: usize,
        timeout_duration: Duration,
    ) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
        if path.is_empty() || path.len() > 4096 || path.as_bytes().contains(&0) {
            return Err(SftpDirectoryError::Failed("远程目录路径无效".to_owned()));
        }
        if offset > MAX_MCP_DIRECTORY_OFFSET
            || !(1..=MAX_MCP_DIRECTORY_PAGE_ENTRIES).contains(&limit)
        {
            return Err(SftpDirectoryError::Failed(
                "远程目录分页参数无效".to_owned(),
            ));
        }

        match tokio::time::timeout(
            timeout_duration,
            self.list_remote_directory_page_inner(path, offset, limit, timeout_duration),
        )
        .await
        {
            Ok(result) => result,
            Err(_) => Err(SftpDirectoryError::Failed(format!(
                "远程目录读取超时（{} 秒）",
                timeout_duration.as_secs()
            ))),
        }
    }

    async fn list_remote_directory_page_inner(
        &self,
        path: &str,
        offset: u64,
        limit: usize,
        timeout_duration: Duration,
    ) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
        let mut cursor = {
            let mut cursors = self.directory_cursors.lock().await;
            prune_remote_directory_cursors(&mut cursors);
            let key = (path.to_owned(), limit);
            if offset == 0 {
                cursors.remove(&key);
                None
            } else {
                cursors
                    .remove(&key)
                    .filter(|cursor| cursor.position == offset)
            }
        };

        if cursor.is_none() {
            let sftp = self.open_raw_sftp_session(timeout_duration).await?;
            let canonical_path = sftp
                .realpath(path)
                .await
                .map_err(|error| SftpDirectoryError::Failed(error.to_string()))?
                .files
                .into_iter()
                .next()
                .map(|entry| entry.filename)
                .ok_or_else(|| {
                    SftpDirectoryError::Failed("服务器没有返回规范化目录路径".to_owned())
                })?;
            let handle = sftp
                .opendir(canonical_path.clone())
                .await
                .map_err(|error| SftpDirectoryError::Failed(error.to_string()))?;
            cursor = Some(RemoteDirectoryCursor {
                sftp,
                handle: handle.handle,
                canonical_path: canonical_path.clone(),
                position: 0,
                pending: VecDeque::new(),
                last_used: Instant::now(),
            });
            let mut cursors = self.directory_cursors.lock().await;
            prune_remote_directory_cursors(&mut cursors);
            cursors.remove(&(canonical_path, limit));
        }

        let Some(mut cursor) = cursor else {
            return Err(SftpDirectoryError::Failed("远程目录游标不可用".to_owned()));
        };
        while cursor.position < offset {
            let Some(_) = next_remote_directory_entry(&mut cursor)
                .await
                .map_err(|error| SftpDirectoryError::Failed(error.to_string()))?
            else {
                return Ok(SftpDirectoryListing {
                    canonical_path: cursor.canonical_path.clone(),
                    entries: Vec::new(),
                    truncated: false,
                });
            };
            cursor.position = cursor.position.saturating_add(1);
        }

        let mut entries = Vec::with_capacity(limit);
        let mut reached_end = false;
        while entries.len() < limit {
            let Some(entry) = next_remote_directory_entry(&mut cursor)
                .await
                .map_err(|error| SftpDirectoryError::Failed(error.to_string()))?
            else {
                reached_end = true;
                break;
            };
            entries.push(entry);
            cursor.position = cursor.position.saturating_add(1);
            if cursor.pending.is_empty() {
                break;
            }
        }
        // 当前 SFTP 批次已耗尽时先返回已读条目，避免等待下一次网络往返
        let truncated = !reached_end && !entries.is_empty();

        let listing = SftpDirectoryListing {
            canonical_path: cursor.canonical_path.clone(),
            entries,
            truncated,
        };
        if truncated {
            // 保留仍可续读的目录句柄，避免下一页重新扫描已返回的条目
            cursor.last_used = Instant::now();
            let mut cursors = self.directory_cursors.lock().await;
            prune_remote_directory_cursors(&mut cursors);
            if cursors.len() >= MAX_ACTIVE_REMOTE_DIRECTORY_CURSORS
                && let Some(oldest_path) = cursors
                    .iter()
                    .min_by_key(|(_, cursor)| cursor.last_used)
                    .map(|(path, _)| path.clone())
            {
                cursors.remove(&oldest_path);
            }
            cursors.insert((path.to_owned(), limit), cursor);
        }
        Ok(listing)
    }

    async fn open_raw_sftp_session(
        &self,
        timeout_duration: Duration,
    ) -> std::result::Result<RawSftpSession, SftpDirectoryError> {
        let (response, receiver) = oneshot::channel();
        self.sender
            .send(TerminalCommand::OpenRawSftpSession {
                timeout_duration,
                response,
            })
            .await
            .map_err(|_| SftpDirectoryError::Failed("终端会话已关闭".to_owned()))?;
        receiver
            .await
            .map_err(|_| SftpDirectoryError::Failed("终端会话已关闭".to_owned()))?
            .map_err(SftpDirectoryError::Failed)
    }

    /// 关闭远程 PTY 会话
    pub async fn close(&self) -> Result<()> {
        self.sender
            .send(TerminalCommand::Close)
            .await
            .context("终端会话已关闭")
    }
}

/// 接收远程 PTY 持续输出
pub struct TerminalOutput {
    receiver: mpsc::Receiver<TerminalOutputEvent>,
}

/// 描述创建 SSH PTY 会话所需的连接认证与窗口参数
pub struct TerminalOpenRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub columns: u32,
    pub rows: u32,
}

/// 描述创建本地 SSH 端口转发所需的连接与目标地址
pub struct LocalForwardOpenRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub local_port: u16,
    pub remote_host: &'a str,
    pub remote_port: u16,
}

/// 描述创建动态 SOCKS5 转发所需的 SSH 连接参数
pub struct DynamicSocksOpenRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub local_port: u16,
}

/// 描述创建 SSH 远程端口转发所需的服务器监听地址和本地目标
pub struct RemoteForwardOpenRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub remote_bind_address: &'a str,
    pub remote_port: u16,
    pub local_host: &'a str,
    pub local_port: u16,
}

/// 启动本地端口转发时发生的错误
#[derive(Debug)]
pub enum LocalForwardOpenError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    Failed(String),
}

/// 控制运行中的本地端口转发
pub struct LocalForwardControl {
    cancellation: watch::Sender<bool>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl LocalForwardControl {
    /// 检查转发监听与 SSH 会话任务是否仍在运行
    pub fn is_running(&self) -> bool {
        self.task.as_ref().is_some_and(|task| !task.is_finished())
    }

    /// 停止监听、关闭转发通道并释放 SSH 会话
    pub async fn stop(mut self) -> Result<()> {
        let _ = self.cancellation.send(true);
        if let Some(task) = self.task.take() {
            task.await.context("本地端口转发任务异常结束")?;
        }
        Ok(())
    }
}

impl Drop for LocalForwardControl {
    fn drop(&mut self) {
        let _ = self.cancellation.send(true);
    }
}

/// 描述一次远程目录读取所需的 SSH 参数
pub struct SftpDirectoryRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub path: &'a str,
}

/// 描述一次 MCP 远程文本文件读取所需的 SSH 参数
pub struct SftpTextFileRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub path: &'a str,
    pub offset: u64,
    pub limit: usize,
}

/// MCP 返回的一页 UTF-8 文本内容
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SftpTextFilePage {
    pub content: String,
    pub bytes_read: usize,
    pub file_size: Option<u64>,
    pub next_offset: Option<u64>,
}

/// 桌面端远程文本预览的一页内容
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SftpTextFilePreviewPage {
    pub content: String,
    pub file_size: u64,
    pub page_number: u64,
    pub page_count: u64,
}

/// MCP 新建文本文件允许的最大字节数
pub const MCP_FILE_WRITE_MAX_BYTES: usize = 64 * 1024;

/// 桌面远程文本预览和编辑允许的最大文件字节数
pub const REMOTE_TEXT_FILE_MAX_BYTES: usize = 1024 * 1024;

/// 为跨页 UTF-8 字符预留最多 3 字节的边界回退
const REMOTE_TEXT_PREVIEW_PAGE_STRIDE: usize = REMOTE_TEXT_FILE_MAX_BYTES - 3;

/// MCP 单次读取的文本页最多返回的字节数
pub const MAX_MCP_TEXT_FILE_PAGE_BYTES: usize = 64 * 1024;
const MIN_MCP_TEXT_FILE_PAGE_BYTES: usize = 4;

/// 远程目录项的文件类型
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SftpEntryKind {
    Directory,
    File,
    Symlink,
    Other,
}

/// SFTP 返回的远程文件元数据
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SftpDirectoryEntry {
    pub name: String,
    pub path: String,
    pub kind: SftpEntryKind,
    pub size: Option<u64>,
    pub permissions: Option<u32>,
    pub modified_at: Option<u64>,
}

/// 远程目录读取的结果
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SftpDirectoryListing {
    pub canonical_path: String,
    pub entries: Vec<SftpDirectoryEntry>,
    /// 标记当前响应后是否需要继续分页，包括尚未读取 EOF 的情况
    pub truncated: bool,
}

/// MCP 单页最多返回的远程目录项数量
pub const MAX_MCP_DIRECTORY_PAGE_ENTRIES: usize = 1000;
/// MCP 远程目录分页允许的最大偏移
pub const MAX_MCP_DIRECTORY_OFFSET: u64 = 100_000;
const REMOTE_DIRECTORY_CURSOR_IDLE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_ACTIVE_REMOTE_DIRECTORY_CURSORS: usize = 4;

fn prune_remote_directory_cursors(cursors: &mut HashMap<(String, usize), RemoteDirectoryCursor>) {
    let now = Instant::now();
    cursors.retain(|_, cursor| {
        now.saturating_duration_since(cursor.last_used) < REMOTE_DIRECTORY_CURSOR_IDLE_TIMEOUT
    });
}

async fn next_remote_directory_entry(
    cursor: &mut RemoteDirectoryCursor,
) -> Result<Option<SftpDirectoryEntry>> {
    if let Some(entry) = cursor.pending.pop_front() {
        return Ok(Some(entry));
    }

    loop {
        let batch = match cursor.sftp.readdir(cursor.handle.clone()).await {
            Ok(batch) => batch,
            Err(SftpClientError::Status(status)) if status.status_code == StatusCode::Eof => {
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        };
        for entry in batch.files {
            let name = entry.filename;
            if name == "." || name == ".." {
                continue;
            }
            if name.is_empty()
                || name.contains('/')
                || name.contains('\\')
                || name.chars().any(char::is_control)
            {
                bail!("服务器返回了无效的远程目录项名称");
            }
            let kind = match entry.attrs.file_type() {
                SftpFileType::Dir => SftpEntryKind::Directory,
                SftpFileType::File => SftpEntryKind::File,
                SftpFileType::Symlink => SftpEntryKind::Symlink,
                SftpFileType::Other => SftpEntryKind::Other,
            };
            cursor.pending.push_back(SftpDirectoryEntry {
                path: join_remote_path(&cursor.canonical_path, &name),
                name,
                kind,
                size: entry.attrs.size,
                permissions: entry.attrs.permissions,
                modified_at: entry.attrs.mtime.map(u64::from),
            });
        }
        if let Some(entry) = cursor.pending.pop_front() {
            return Ok(Some(entry));
        }
    }
}

/// 描述一次 Linux 系统指标读取所需的 SSH 参数
pub struct LinuxMetricsRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    /// 仅桌面监控请求固定的进程排行和架构信息
    pub include_processes: bool,
}

/// MCP 可显式授权的固定只读 Linux 命令动作
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum McpCommandAction {
    ListProcesses,
    ListListeningPorts,
    ListServices,
}

impl McpCommandAction {
    pub const ALL: [Self; 3] = [
        Self::ListProcesses,
        Self::ListListeningPorts,
        Self::ListServices,
    ];

    /// 返回供 MCP 权限配置保存的稳定动作标识
    pub const fn id(self) -> &'static str {
        match self {
            Self::ListProcesses => "list_processes",
            Self::ListListeningPorts => "list_listening_ports",
            Self::ListServices => "list_services",
        }
    }

    /// 从配置或 MCP 参数解析已注册动作
    pub fn parse(id: &str) -> Option<Self> {
        match id {
            "list_processes" => Some(Self::ListProcesses),
            "list_listening_ports" => Some(Self::ListListeningPorts),
            "list_services" => Some(Self::ListServices),
            _ => None,
        }
    }

    fn command(self) -> &'static str {
        match self {
            Self::ListProcesses => "ps -eo pid,comm,%cpu,%mem --sort=-%cpu | head -n 101",
            Self::ListListeningPorts => "ss -lnt",
            Self::ListServices => {
                "systemctl list-units --type=service --state=running --no-legend --no-pager"
            }
        }
    }
}

/// 描述一次已授权的 MCP 命令动作所需的 SSH 参数
pub struct McpCommandRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub action: McpCommandAction,
}

/// 描述一次经 LiteShell 授权的 MCP Shell 命令所需的 SSH 参数
pub struct McpShellCommandRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub command: &'a str,
}

/// 已完成的 MCP 命令动作输出
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpCommandOutput {
    pub exit_status: Option<u32>,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
}

/// MCP 命令动作执行遇到的错误
#[derive(Debug)]
pub enum McpCommandError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    Failed(String),
}

/// 根文件系统容量
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxDiskSnapshot {
    pub mount_point: String,
    pub total_bytes: u64,
    pub used_bytes: u64,
}

/// 进程名称与资源占用，不包含启动参数
#[derive(Debug, Clone, PartialEq)]
pub struct LinuxProcessSnapshot {
    pub pid: u32,
    pub name: String,
    pub cpu_usage_percent: f64,
    pub memory_used_bytes: u64,
}

/// 单个网卡的累计收发字节数
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinuxNetworkSnapshot {
    pub name: String,
    pub received_bytes: u64,
    pub transmitted_bytes: u64,
}

/// 从 Linux 系统接口读取的原始指标
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LinuxMetricsSnapshot {
    pub hostname: Option<String>,
    pub os_name: Option<String>,
    pub kernel_release: Option<String>,
    pub cpu_core_count: Option<u32>,
    pub cpu_model: Option<String>,
    pub architecture: Option<String>,
    pub uptime_seconds: Option<u64>,
    pub load_average: Option<[f64; 3]>,
    pub cpu_total_ticks: u64,
    pub cpu_idle_ticks: u64,
    pub memory_total_bytes: u64,
    pub memory_available_bytes: u64,
    pub swap_total_bytes: Option<u64>,
    pub swap_free_bytes: Option<u64>,
    pub network_received_bytes: Option<u64>,
    pub network_transmitted_bytes: Option<u64>,
    pub network_interfaces: Vec<LinuxNetworkSnapshot>,
    pub processes: Option<Vec<LinuxProcessSnapshot>>,
    pub disks: Vec<LinuxDiskSnapshot>,
}

/// 可通过 SFTP 执行的单项远程文件操作
pub enum SftpMutation {
    CreateDirectory {
        parent_path: String,
        name: String,
    },
    CreateDirectoryWithinRoots {
        path: String,
        allowed_roots: Vec<String>,
    },
    CreateFileWithinRoots {
        path: String,
        contents: Vec<u8>,
        allowed_roots: Vec<String>,
    },
    UpdateFileWithinRoots {
        path: String,
        expected_contents: String,
        contents: String,
        allowed_roots: Vec<String>,
    },
    Rename {
        path: String,
        new_name: String,
    },
    Move {
        source_path: String,
        destination_path: String,
        overwrite: bool,
    },
    Delete {
        path: String,
    },
    DeleteRecursive {
        path: String,
    },
    DeleteWithinRoots {
        path: String,
        allowed_roots: Vec<String>,
    },
}

/// 描述一次远程文件修改所需的 SSH 参数
pub struct SftpMutationRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub mutation: SftpMutation,
}

/// 远程文件修改的结束状态
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SftpMutationOutcome {
    Completed,
    CompletedWithWarning,
    Created(String),
    Updated(String),
    DestinationExists(String),
    PathNotAllowed,
    ContentNotAllowed,
}

/// 远程文件修改遇到的错误
#[derive(Debug)]
pub enum SftpMutationError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    Failed(String),
}

/// Linux 系统指标采集遇到的错误
#[derive(Debug)]
pub enum LinuxMetricsError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    Failed(String),
}

/// SFTP 文件传输方向
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SftpTransferDirection {
    Upload,
    Download,
    RemoteCopy,
}

/// 描述一次流式 SFTP 文件传输
pub struct SftpTransferRequest<'a> {
    pub hostname: &'a str,
    pub port: u16,
    pub username: &'a str,
    pub authentication: Authentication,
    pub confirmed_pins: HashMap<String, String>,
    pub timeout_duration: Duration,
    pub direction: SftpTransferDirection,
    pub local_path: Option<PathBuf>,
    pub source_remote_path: Option<String>,
    pub remote_path: String,
    pub overwrite: bool,
}

/// 文件传输的当前进度
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SftpTransferProgress {
    pub transferred_bytes: u64,
    pub total_bytes: Option<u64>,
}

/// 协调文件传输取消与最终文件提交
#[derive(Clone)]
pub struct SftpTransferControl {
    cancellation: watch::Sender<bool>,
    state: Arc<AtomicU8>,
}

const TRANSFER_RUNNING: u8 = 0;
const TRANSFER_CANCELLED: u8 = 1;
const TRANSFER_COMMITTING: u8 = 2;
const TRANSFER_PAUSED: u8 = 3;
const TRANSFER_FINISHED: u8 = 4;

impl SftpTransferControl {
    /// 创建新的可取消传输控制句柄
    pub fn new() -> Self {
        let (cancellation, _) = watch::channel(false);
        Self {
            cancellation,
            state: Arc::new(AtomicU8::new(TRANSFER_RUNNING)),
        }
    }

    /// 请求取消尚未进入目标文件提交阶段的传输
    pub fn cancel(&self) -> bool {
        self.stop(TRANSFER_CANCELLED)
    }

    pub fn pause(&self) -> bool {
        self.stop(TRANSFER_PAUSED)
    }

    pub fn is_paused(&self) -> bool {
        self.state.load(Ordering::Acquire) == TRANSFER_PAUSED
    }

    // 传输出错时也要关闭控制入口，不能在 Core 等待断点落盘期间误报取消成功
    fn finish(&self) -> bool {
        self.state.compare_exchange(
            TRANSFER_RUNNING,
            TRANSFER_FINISHED,
            Ordering::AcqRel,
            Ordering::Acquire,
        ) == Err(TRANSFER_CANCELLED)
    }

    fn stop(&self, next: u8) -> bool {
        if self
            .state
            .compare_exchange(TRANSFER_RUNNING, next, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return false;
        }
        self.cancellation.send_replace(true);
        true
    }

    fn begin_commit(&self) -> bool {
        self.state
            .compare_exchange(
                TRANSFER_RUNNING,
                TRANSFER_COMMITTING,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_ok()
    }

    // 在释放断点前原子决定是否进入不可中断的提交阶段
    fn prepare_commit(&self, prepared: Result<(), TransferFailure>) -> Result<(), TransferFailure> {
        prepared?;
        if self.begin_commit() {
            Ok(())
        } else {
            Err(TransferFailure::Cancelled)
        }
    }

    fn subscribe(&self) -> watch::Receiver<bool> {
        self.cancellation.subscribe()
    }
}

impl Default for SftpTransferControl {
    fn default() -> Self {
        Self::new()
    }
}

/// SFTP 文件传输的结束状态
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SftpTransferOutcome {
    Completed,
    Cancelled,
}

/// SFTP 文件传输遇到的失败
#[derive(Debug)]
pub enum SftpTransferError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    DestinationExists(String),
    Failed(String),
}

/// 建立 SFTP 目录读取会话时发生的错误
#[derive(Debug)]
pub enum SftpDirectoryError {
    AuthenticationRejected,
    HostKeyRejected {
        observed: HostKeyObservation,
        expected_fingerprint: Option<String>,
    },
    Failed(String),
}

impl TerminalOutput {
    /// 等待下一段终端输出或会话结束
    pub async fn recv(&mut self) -> Option<TerminalOutputEvent> {
        self.receiver.recv().await
    }
}

/// 按 OpenSSH SHA-256 格式生成 SSH 公钥指纹
pub fn ssh_sha256_fingerprint(key: &PublicKey) -> String {
    key.fingerprint(HashAlg::Sha256).to_string()
}

/// 将服务端提供的主机密钥与用户确认的指纹精确比对
pub fn matches_host_key_pin(offered: &PublicKeyOrCertificate, expected_fingerprint: &str) -> bool {
    ssh_sha256_fingerprint(&offered.public_key()) == expected_fingerprint
}

/// 连接 SSH 主机、验证已确认的主机密钥并执行一次认证探测
pub async fn test_connection(
    hostname: &str,
    port: u16,
    username: &str,
    authentication: Authentication,
    confirmed_pins: HashMap<String, String>,
    timeout_duration: Duration,
) -> Result<ProbeResult> {
    let (authentication, proxy_jumps) = split_authentication(authentication);
    let prepared_authentication = prepare_authentication(authentication)?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins,
        rejected_key: rejected_key.clone(),
    };

    let operation = async {
        let mut session = connect_transport(hostname, port, handler, proxy_jumps).await?;
        let result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session.authenticate_password(username, password).await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session.authenticate_publickey(username, key).await?
            }
        };
        if !result.success() {
            return Ok(ProbeResult::AuthenticationRejected);
        }
        let _ = session
            .disconnect(Disconnect::ByApplication, "connection test complete", "en")
            .await;
        Ok(ProbeResult::Authenticated)
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(result)) => Ok(result),
        Ok(Err(error)) => {
            let rejected = rejected_key.lock().ok().and_then(|value| value.clone());
            if let Some((observed, expected_fingerprint)) = rejected {
                Ok(ProbeResult::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(error)
            }
        }
        Err(_) => bail!("SSH 连接超时（{} 秒）", timeout_duration.as_secs()),
    }
}

/// 校验主机密钥并列出指定远程目录
pub async fn list_remote_directory(
    request: SftpDirectoryRequest<'_>,
) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
    list_remote_directory_inner(request, None).await
}

/// 校验主机密钥并按偏移分页读取远程目录
pub async fn list_remote_directory_page(
    request: SftpDirectoryRequest<'_>,
    offset: u64,
    limit: usize,
) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
    if offset > MAX_MCP_DIRECTORY_OFFSET || !(1..=MAX_MCP_DIRECTORY_PAGE_ENTRIES).contains(&limit) {
        return Err(SftpDirectoryError::Failed(
            "远程目录分页参数无效".to_owned(),
        ));
    }
    list_remote_directory_inner(request, Some((offset, limit))).await
}

/// 按 MCP 只读策略与偏移分页列出远程目录
pub async fn list_mcp_remote_directory(
    request: SftpDirectoryRequest<'_>,
    offset: u64,
    limit: usize,
) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
    const MAX_ENTRIES: usize = MAX_MCP_DIRECTORY_PAGE_ENTRIES;
    if offset > MAX_MCP_DIRECTORY_OFFSET || !(1..=MAX_ENTRIES).contains(&limit) {
        return Err(SftpDirectoryError::Failed(
            "MCP 目录分页参数无效".to_owned(),
        ));
    }
    let path = normalize_mcp_read_path(request.path).map_err(SftpDirectoryError::Failed)?;
    let mut listing = list_remote_directory_inner(
        SftpDirectoryRequest {
            hostname: request.hostname,
            port: request.port,
            username: request.username,
            authentication: request.authentication,
            confirmed_pins: request.confirmed_pins,
            timeout_duration: request.timeout_duration,
            path: &path,
        },
        Some((offset, limit)),
    )
    .await?;
    listing.canonical_path =
        normalize_mcp_read_path(&listing.canonical_path).map_err(SftpDirectoryError::Failed)?;
    Ok(listing)
}

/// 通过已验证主机密钥的 SFTP 会话读取普通 UTF-8 文件
pub async fn read_mcp_remote_text_file(
    request: SftpTextFileRequest<'_>,
) -> std::result::Result<SftpTextFilePage, SftpDirectoryError> {
    let normalized_path =
        normalize_mcp_read_path(request.path).map_err(SftpDirectoryError::Failed)?;
    if !(MIN_MCP_TEXT_FILE_PAGE_BYTES..=MAX_MCP_TEXT_FILE_PAGE_BYTES).contains(&request.limit) {
        return Err(SftpDirectoryError::Failed(
            "MCP 文本分页大小无效".to_owned(),
        ));
    }
    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| SftpDirectoryError::Failed(error.to_string()))?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins,
        rejected_key: rejected_key.clone(),
    };
    let operation = async {
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "MCP SFTP read authentication rejected",
                    "en",
                )
                .await;
            return Ok::<_, anyhow::Error>(None);
        }

        let channel = session.channel_open_session().await?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("远程服务器拒绝 SFTP 子系统请求")?;
        let sftp = SftpSession::new(channel.into_stream())
            .await
            .context("无法初始化远程 SFTP 会话")?;
        sftp.set_timeout(request.timeout_duration.as_secs().max(1));
        let canonical_path = sftp
            .canonicalize(&normalized_path)
            .await
            .context("无法解析远程文件路径")?;
        let canonical_path =
            normalize_mcp_read_path(&canonical_path).map_err(anyhow::Error::msg)?;
        let page = read_remote_text_file_page_on_session(
            &sftp,
            &canonical_path,
            request.offset,
            request.limit,
            request.timeout_duration,
        )
        .await?;
        let _ = sftp.close().await;
        let _ = session
            .disconnect(
                Disconnect::ByApplication,
                "MCP SFTP text read complete",
                "en",
            )
            .await;
        Ok(Some(page))
    };

    match tokio::time::timeout(request.timeout_duration, operation).await {
        Ok(Ok(Some(page))) => Ok(page),
        Ok(Ok(None)) => Err(SftpDirectoryError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(SftpDirectoryError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(SftpDirectoryError::Failed(error.to_string()))
            }
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(SftpDirectoryError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(SftpDirectoryError::Failed(format!(
                    "远程文件读取超时（{} 秒）",
                    request.timeout_duration.as_secs()
                )))
            }
        }
    }
}

/// 通过已经验证的 SSH 会话列出远程目录
pub async fn list_remote_directory_on_session(
    sftp: &SftpSession,
    path: &str,
    timeout_duration: Duration,
) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
    if path.is_empty() || path.len() > 4096 || path.as_bytes().contains(&0) {
        return Err(SftpDirectoryError::Failed("远程目录路径无效".to_owned()));
    }

    let operation = async {
        let canonical_path = sftp
            .canonicalize(path)
            .await
            .context("无法解析远程目录路径")?;
        let entries = sftp
            .read_dir(canonical_path.clone())
            .await
            .context("无法读取远程目录")?
            .map(|entry| {
                let metadata = entry.metadata();
                let kind = match entry.file_type() {
                    russh_sftp::protocol::FileType::Dir => SftpEntryKind::Directory,
                    russh_sftp::protocol::FileType::File => SftpEntryKind::File,
                    russh_sftp::protocol::FileType::Symlink => SftpEntryKind::Symlink,
                    russh_sftp::protocol::FileType::Other => SftpEntryKind::Other,
                };
                SftpDirectoryEntry {
                    name: entry.file_name(),
                    path: entry.path(),
                    kind,
                    size: metadata.size,
                    permissions: metadata.permissions,
                    modified_at: metadata.mtime.map(u64::from),
                }
            })
            .collect();
        Ok::<_, anyhow::Error>(SftpDirectoryListing {
            canonical_path,
            entries,
            truncated: false,
        })
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(listing)) => Ok(listing),
        Ok(Err(error)) => Err(SftpDirectoryError::Failed(error.to_string())),
        Err(_) => Err(SftpDirectoryError::Failed(format!(
            "远程目录读取超时（{} 秒）",
            timeout_duration.as_secs()
        ))),
    }
}

/// 在现有 SSH 连接的新 SFTP 通道上读取远程目录的一页
pub async fn list_remote_directory_page_on_session(
    sftp: &RawSftpSession,
    path: &str,
    offset: u64,
    limit: usize,
    timeout_duration: Duration,
) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
    if offset > MAX_MCP_DIRECTORY_OFFSET || !(1..=MAX_MCP_DIRECTORY_PAGE_ENTRIES).contains(&limit) {
        return Err(SftpDirectoryError::Failed(
            "远程目录分页参数无效".to_owned(),
        ));
    }
    sftp.set_timeout(timeout_duration.as_secs().max(1));
    let operation = list_remote_directory_page_on_raw_session(sftp, path, offset, limit);
    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(listing)) => Ok(listing),
        Ok(Err(error)) => Err(SftpDirectoryError::Failed(error.to_string())),
        Err(_) => Err(SftpDirectoryError::Failed(format!(
            "远程目录读取超时（{} 秒）",
            timeout_duration.as_secs()
        ))),
    }
}

async fn list_remote_directory_page_on_raw_session(
    sftp: &RawSftpSession,
    path: &str,
    offset: u64,
    limit: usize,
) -> Result<SftpDirectoryListing> {
    if path.is_empty() || path.len() > 4096 || path.as_bytes().contains(&0) {
        bail!("远程目录路径无效");
    }
    if offset > MAX_MCP_DIRECTORY_OFFSET || !(1..=MAX_MCP_DIRECTORY_PAGE_ENTRIES).contains(&limit) {
        bail!("远程目录分页参数无效");
    }

    let canonical_path = sftp
        .realpath(path)
        .await
        .context("无法解析远程目录路径")?
        .files
        .into_iter()
        .next()
        .map(|entry| entry.filename)
        .context("服务器没有返回规范化目录路径")?;
    let handle = sftp
        .opendir(canonical_path.clone())
        .await
        .context("无法读取远程目录")?;
    let read_result = async {
        let mut entries = Vec::with_capacity(limit);
        let mut skipped = 0_u64;
        let mut truncated = false;

        loop {
            let batch = match sftp.readdir(handle.handle.clone()).await {
                Ok(batch) => batch,
                Err(SftpClientError::Status(status)) if status.status_code == StatusCode::Eof => {
                    break;
                }
                Err(error) => return Err(anyhow::Error::from(error)),
            };
            if batch.files.is_empty() {
                break;
            }

            for entry in batch.files {
                let name = entry.filename;
                if name == "." || name == ".." {
                    continue;
                }
                if name.is_empty()
                    || name.contains('/')
                    || name.contains('\\')
                    || name.chars().any(char::is_control)
                {
                    bail!("服务器返回了无效的远程目录项名称");
                }
                if skipped < offset {
                    skipped = skipped.saturating_add(1);
                    continue;
                }
                let kind = match entry.attrs.file_type() {
                    SftpFileType::Dir => SftpEntryKind::Directory,
                    SftpFileType::File => SftpEntryKind::File,
                    SftpFileType::Symlink => SftpEntryKind::Symlink,
                    SftpFileType::Other => SftpEntryKind::Other,
                };
                entries.push(SftpDirectoryEntry {
                    path: join_remote_path(&canonical_path, &name),
                    name,
                    kind,
                    size: entry.attrs.size,
                    permissions: entry.attrs.permissions,
                    modified_at: entry.attrs.mtime.map(u64::from),
                });
                if entries.len() == limit {
                    truncated = true;
                    break;
                }
            }
            if truncated {
                break;
            }
            if !entries.is_empty() {
                // 当前 SFTP 批次已读完，后续目录项留给下一页读取
                truncated = true;
                break;
            }
        }

        Ok::<_, anyhow::Error>((entries, truncated))
    }
    .await;
    let close_result = sftp.close(handle.handle).await;

    let (entries, truncated) = read_result?;
    close_result.context("无法关闭远程目录")?;
    Ok(SftpDirectoryListing {
        canonical_path,
        entries,
        truncated,
    })
}

/// 在已验证的 SFTP 会话中读取受大小限制的 UTF-8 普通文件
pub async fn read_remote_text_file_on_session(
    sftp: &SftpSession,
    path: &str,
    timeout_duration: Duration,
) -> Result<String> {
    validate_remote_path(path).map_err(anyhow::Error::msg)?;
    let operation = async {
        let (parent, name) = canonical_remote_target(sftp, path).await?;
        let target = join_remote_path(&parent, &name);
        let metadata = remote_entry_metadata(sftp, &target)
            .await?
            .context("远程文件不存在")?;
        if metadata.file_type() != SftpFileType::File {
            bail!("只支持预览普通文件");
        }
        if metadata
            .size
            .is_some_and(|size| size > REMOTE_TEXT_FILE_MAX_BYTES as u64)
        {
            bail!("文本预览最多支持 1 MiB 的文件");
        }

        let mut remote_file = sftp.open(&target).await.context("无法打开远程文件")?;
        let mut contents = Vec::with_capacity(
            metadata
                .size
                .unwrap_or_default()
                .min(REMOTE_TEXT_FILE_MAX_BYTES as u64) as usize,
        );
        let read_result = (&mut remote_file)
            .take(REMOTE_TEXT_FILE_MAX_BYTES as u64 + 1)
            .read_to_end(&mut contents)
            .await;
        let close_result = remote_file.close().await;
        read_result.context("无法读取远程文件内容")?;
        close_result.context("无法完成远程文件读取")?;
        if contents.len() > REMOTE_TEXT_FILE_MAX_BYTES {
            bail!("文本预览最多支持 1 MiB 的文件");
        }
        if contents.contains(&0) {
            bail!("文件包含二进制内容，暂不支持预览");
        }
        String::from_utf8(contents).context("文件不是有效的 UTF-8 文本，暂不支持预览")
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(result) => result,
        Err(_) => bail!("远程文件读取超时（{} 秒）", timeout_duration.as_secs()),
    }
}

/// 在已验证的 SFTP 会话中按字节偏移读取一页 UTF-8 文本
pub async fn read_remote_text_file_page_on_session(
    sftp: &SftpSession,
    path: &str,
    offset: u64,
    limit: usize,
    timeout_duration: Duration,
) -> Result<SftpTextFilePage> {
    validate_remote_path(path).map_err(anyhow::Error::msg)?;
    if !(MIN_MCP_TEXT_FILE_PAGE_BYTES..=MAX_MCP_TEXT_FILE_PAGE_BYTES).contains(&limit) {
        bail!("文本分页大小必须介于 4 字节和 64 KiB 之间");
    }

    let operation = async {
        let (parent, name) = canonical_remote_target(sftp, path).await?;
        let target = join_remote_path(&parent, &name);
        let metadata = remote_entry_metadata(sftp, &target)
            .await?
            .context("远程文件不存在")?;
        if metadata.file_type() != SftpFileType::File {
            bail!("只支持读取普通文件");
        }
        let file_size = metadata.size;
        if file_size.is_some_and(|size| offset > size) {
            bail!("文本读取偏移超出文件大小");
        }

        let mut remote_file = sftp.open(&target).await.context("无法打开远程文件")?;
        remote_file
            .seek(SeekFrom::Start(offset))
            .await
            .context("无法定位远程文件读取偏移")?;
        let mut contents = Vec::with_capacity(limit.saturating_add(4));
        let read_result = (&mut remote_file)
            .take(limit.saturating_add(4) as u64)
            .read_to_end(&mut contents)
            .await;
        let close_result = remote_file.close().await;
        read_result.context("无法读取远程文件内容")?;
        close_result.context("无法完成远程文件读取")?;

        let requested_prefix_len = contents.len().min(limit);
        let bytes_read = match std::str::from_utf8(&contents[..requested_prefix_len]) {
            Ok(_) => requested_prefix_len,
            Err(error) if error.error_len().is_none() && contents.len() > limit => {
                error.valid_up_to()
            }
            Err(_) => bail!("文件内容不是有效的 UTF-8 文本，暂不支持读取"),
        };
        let text_bytes = &contents[..bytes_read];
        if text_bytes.contains(&0) {
            bail!("文件包含二进制内容，暂不支持读取");
        }
        let content = std::str::from_utf8(text_bytes)
            .context("文件内容不是有效的 UTF-8 文本，暂不支持读取")?
            .to_owned();
        let next_position = offset
            .checked_add(bytes_read as u64)
            .context("文本读取偏移超出支持范围")?;
        let has_more = bytes_read > 0
            && (contents.len() > bytes_read || file_size.is_some_and(|size| next_position < size));

        Ok::<_, anyhow::Error>(SftpTextFilePage {
            content,
            bytes_read,
            file_size,
            next_offset: has_more.then_some(next_position),
        })
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(result) => result,
        Err(_) => bail!("远程文件读取超时（{} 秒）", timeout_duration.as_secs()),
    }
}

/// 在已验证的 SFTP 会话中按页码读取远程 UTF-8 文本
pub async fn read_remote_text_file_preview_page_on_session(
    sftp: &SftpSession,
    path: &str,
    page_number: u64,
    timeout_duration: Duration,
) -> Result<SftpTextFilePreviewPage> {
    validate_remote_path(path).map_err(anyhow::Error::msg)?;

    let operation = async {
        let (parent, name) = canonical_remote_target(sftp, path).await?;
        let target = join_remote_path(&parent, &name);
        let metadata = remote_entry_metadata(sftp, &target)
            .await?
            .context("远程文件不存在")?;
        if metadata.file_type() != SftpFileType::File {
            bail!("只支持读取普通文件");
        }
        let file_size = metadata
            .size
            .context("无法获取远程文件大小，无法分页预览")?;
        let (nominal_start, nominal_end, page_count) =
            remote_text_preview_page_bounds(file_size, page_number)?;
        let start =
            align_remote_text_page_boundary(sftp, &target, nominal_start, file_size).await?;
        let end = if nominal_end == file_size {
            file_size
        } else {
            align_remote_text_page_boundary(sftp, &target, nominal_end, file_size).await?
        };
        if end < start {
            bail!("远程文件在分页读取期间发生变化");
        }
        let content =
            read_remote_text_file_range_on_session(sftp, &target, start, end - start).await?;

        Ok::<_, anyhow::Error>(SftpTextFilePreviewPage {
            content,
            file_size,
            page_number,
            page_count,
        })
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(result) => result,
        Err(_) => bail!("远程文件读取超时（{} 秒）", timeout_duration.as_secs()),
    }
}

fn remote_text_preview_page_bounds(file_size: u64, page_number: u64) -> Result<(u64, u64, u64)> {
    let page_size = if file_size <= REMOTE_TEXT_FILE_MAX_BYTES as u64 {
        REMOTE_TEXT_FILE_MAX_BYTES as u64
    } else {
        REMOTE_TEXT_PREVIEW_PAGE_STRIDE as u64
    };
    let page_count = if file_size == 0 {
        1
    } else {
        let full_pages = file_size / page_size;
        full_pages
            + if file_size.is_multiple_of(page_size) {
                0
            } else {
                1
            }
    };
    if page_number == 0 || page_number > page_count {
        bail!("页码超出文件范围");
    }

    let start = (page_number - 1)
        .checked_mul(page_size)
        .context("文本页码超出支持范围")?;
    let end = start.saturating_add(page_size).min(file_size);
    Ok((start, end, page_count))
}

fn align_utf8_boundary_before(bytes: &[u8], offset: usize) -> usize {
    let mut boundary = offset.min(bytes.len());
    while boundary > 0 && boundary < bytes.len() && bytes[boundary] & 0b1100_0000 == 0b1000_0000 {
        boundary -= 1;
    }
    boundary
}

async fn align_remote_text_page_boundary(
    sftp: &SftpSession,
    path: &str,
    offset: u64,
    file_size: u64,
) -> Result<u64> {
    if offset == 0 || offset >= file_size {
        return Ok(offset);
    }

    let probe_start = offset.saturating_sub(3);
    let probe_length = usize::try_from(offset - probe_start + 1).context("无法计算文本分页边界")?;
    let mut remote_file = sftp.open(path).await.context("无法打开远程文件")?;
    remote_file
        .seek(SeekFrom::Start(probe_start))
        .await
        .context("无法定位文本分页边界")?;
    let mut bytes = Vec::with_capacity(probe_length);
    let read_result = (&mut remote_file)
        .take(probe_length as u64)
        .read_to_end(&mut bytes)
        .await;
    let close_result = remote_file.close().await;
    read_result.context("无法读取文本分页边界")?;
    close_result.context("无法完成文本分页边界读取")?;
    if bytes.len() != probe_length {
        bail!("远程文件在分页读取期间发生变化");
    }

    let relative_offset = usize::try_from(offset - probe_start).context("无法计算文本分页边界")?;
    let boundary = align_utf8_boundary_before(&bytes, relative_offset);
    Ok(probe_start + boundary as u64)
}

async fn read_remote_text_file_range_on_session(
    sftp: &SftpSession,
    path: &str,
    offset: u64,
    length: u64,
) -> Result<String> {
    if length > REMOTE_TEXT_FILE_MAX_BYTES as u64 {
        bail!("文本预览分页超过支持范围");
    }
    if length == 0 {
        return Ok(String::new());
    }

    let mut remote_file = sftp.open(path).await.context("无法打开远程文件")?;
    remote_file
        .seek(SeekFrom::Start(offset))
        .await
        .context("无法定位远程文件读取位置")?;
    let capacity = usize::try_from(length).context("文本分页大小超出支持范围")?;
    let mut contents = Vec::with_capacity(capacity);
    let read_result = (&mut remote_file)
        .take(length)
        .read_to_end(&mut contents)
        .await;
    let close_result = remote_file.close().await;
    read_result.context("无法读取远程文件内容")?;
    close_result.context("无法完成远程文件读取")?;
    if contents.len() != capacity {
        bail!("远程文件在分页读取期间发生变化");
    }
    if contents.contains(&0) {
        bail!("文件包含二进制内容，暂不支持预览");
    }
    String::from_utf8(contents).context("文件不是有效的 UTF-8 文本，暂不支持预览")
}

/// 在已验证的 SFTP 会话中原子保存 UTF-8 文件并拒绝覆盖并发修改
pub async fn write_remote_text_file_on_session(
    sftp: &SftpSession,
    path: &str,
    expected_contents: &str,
    contents: &str,
    timeout_duration: Duration,
) -> Result<()> {
    validate_remote_path(path).map_err(anyhow::Error::msg)?;
    if contents.len() > REMOTE_TEXT_FILE_MAX_BYTES {
        bail!("文本编辑最多支持 1 MiB 的文件");
    }
    if contents.as_bytes().contains(&0) {
        bail!("文本文件不能包含空字符");
    }

    let mut temporary_path: Option<String> = None;
    let operation = async {
        let (parent, name) = canonical_remote_target(sftp, path).await?;
        let target = join_remote_path(&parent, &name);
        let existing = remote_entry_metadata(sftp, &target)
            .await?
            .context("远程文件不存在，无法保存")?;
        if existing.file_type() != SftpFileType::File {
            bail!("只支持编辑普通文件");
        }
        let current_contents =
            read_remote_text_file_on_session(sftp, &target, timeout_duration).await?;
        if current_contents != expected_contents {
            bail!("远程文件在编辑期间已发生变化，请重新打开后再编辑");
        }

        let temporary = unique_remote_path(&parent);
        temporary_path = Some(temporary.clone());
        let mut temporary_file = sftp
            .open_with_flags(
                temporary.clone(),
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            )
            .await
            .context("无法创建远程临时文件")?;
        if let Err(error) = temporary_file.write_all(contents.as_bytes()).await {
            let _ = temporary_file.close().await;
            let _ = sftp.remove_file(&temporary).await;
            return Err(error).context("无法写入远程临时文件");
        }
        if let Err(error) = temporary_file.close().await {
            let _ = sftp.remove_file(&temporary).await;
            return Err(error).context("无法完成远程临时文件写入");
        }

        if let Some(permissions) = existing.permissions {
            let attributes = FileAttributes {
                permissions: Some(permissions),
                ..FileAttributes::default()
            };
            if let Err(error) = sftp.set_metadata(&temporary, attributes).await {
                let _ = sftp.remove_file(&temporary).await;
                return Err(error).context("无法保留远程文件权限");
            }
        }

        let latest_contents =
            read_remote_text_file_on_session(sftp, &target, timeout_duration).await;
        match latest_contents {
            Ok(latest) if latest == expected_contents => {}
            Ok(_) => {
                let _ = sftp.remove_file(&temporary).await;
                bail!("远程文件在编辑期间已发生变化，请重新打开后再编辑");
            }
            Err(error) => {
                let _ = sftp.remove_file(&temporary).await;
                return Err(error).context("无法确认远程文件是否已变化");
            }
        }

        let latest_metadata = remote_entry_metadata(sftp, &target)
            .await?
            .context("远程文件在保存期间已被删除")?;
        if latest_metadata.file_type() != SftpFileType::File {
            let _ = sftp.remove_file(&temporary).await;
            bail!("远程目标已不再是普通文件，拒绝保存");
        }
        commit_remote_file(sftp, &temporary, &target, Some(latest_metadata), true)
            .await
            .map_err(|error| anyhow::anyhow!("{error:?}"))?;
        temporary_path = None;
        Ok::<_, anyhow::Error>(())
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(result) => {
            let cleanup_error = match temporary_path.take() {
                Some(path) => cleanup_remote_temp_file(sftp, &path, timeout_duration).await,
                None => None,
            };
            match (result, cleanup_error) {
                (Err(error), Some(cleanup_error)) => {
                    bail!("{error}；{cleanup_error}")
                }
                (result, _) => result,
            }
        }
        Err(_) => {
            let timeout_error = format!("远程文件保存超时（{} 秒）", timeout_duration.as_secs());
            let cleanup_error = match temporary_path.take() {
                Some(path) => cleanup_remote_temp_file(sftp, &path, timeout_duration).await,
                None => None,
            };
            match cleanup_error {
                Some(cleanup_error) => bail!("{timeout_error}；{cleanup_error}"),
                None => bail!("{timeout_error}"),
            }
        }
    }
}

async fn cleanup_remote_temp_file(
    sftp: &SftpSession,
    path: &str,
    timeout_duration: Duration,
) -> Option<String> {
    let cleanup_timeout = timeout_duration
        .min(Duration::from_secs(3))
        .max(Duration::from_secs(1));
    match tokio::time::timeout(cleanup_timeout, sftp.remove_file(path)).await {
        Ok(Ok(())) => None,
        Ok(Err(SftpClientError::Status(status)))
            if status.status_code == StatusCode::NoSuchFile =>
        {
            None
        }
        Ok(Err(error)) => Some(format!("远程临时文件未能清理：{path}（{error}）")),
        Err(_) => Some(format!("清理远程临时文件超时：{path}")),
    }
}

async fn list_remote_directory_inner(
    request: SftpDirectoryRequest<'_>,
    page: Option<(u64, usize)>,
) -> std::result::Result<SftpDirectoryListing, SftpDirectoryError> {
    if request.path.is_empty() || request.path.len() > 4096 || request.path.as_bytes().contains(&0)
    {
        return Err(SftpDirectoryError::Failed("远程目录路径无效".to_owned()));
    }

    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| SftpDirectoryError::Failed(error.to_string()))?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins,
        rejected_key: rejected_key.clone(),
    };

    let operation = async {
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "SFTP authentication rejected",
                    "en",
                )
                .await;
            return Ok::<_, anyhow::Error>(None);
        }

        let channel = session.channel_open_session().await?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("远程服务器拒绝 SFTP 子系统请求")?;
        let stream = channel.into_stream();
        let (canonical_path, entries, truncated) = if let Some((offset, limit)) = page {
            let sftp = RawSftpSession::new(stream);
            sftp.set_timeout(request.timeout_duration.as_secs().max(1));
            sftp.init().await.context("无法初始化远程 SFTP 会话")?;
            let listing =
                list_remote_directory_page_on_raw_session(&sftp, request.path, offset, limit)
                    .await?;
            (listing.canonical_path, listing.entries, listing.truncated)
        } else {
            let sftp = SftpSession::new(stream)
                .await
                .context("无法初始化远程 SFTP 会话")?;
            sftp.set_timeout(request.timeout_duration.as_secs().max(1));
            let canonical_path = sftp
                .canonicalize(request.path)
                .await
                .context("无法解析远程目录路径")?;
            let entries = sftp
                .read_dir(canonical_path.clone())
                .await
                .context("无法读取远程目录")?
                .map(|entry| {
                    let metadata = entry.metadata();
                    let kind = match entry.file_type() {
                        SftpFileType::Dir => SftpEntryKind::Directory,
                        SftpFileType::File => SftpEntryKind::File,
                        SftpFileType::Symlink => SftpEntryKind::Symlink,
                        SftpFileType::Other => SftpEntryKind::Other,
                    };
                    SftpDirectoryEntry {
                        name: entry.file_name(),
                        path: entry.path(),
                        kind,
                        size: metadata.size,
                        permissions: metadata.permissions,
                        modified_at: metadata.mtime.map(u64::from),
                    }
                })
                .collect();
            let _ = sftp.close().await;
            (canonical_path, entries, false)
        };
        let _ = session
            .disconnect(Disconnect::ByApplication, "SFTP directory listed", "en")
            .await;
        Ok(Some(SftpDirectoryListing {
            canonical_path,
            entries,
            truncated,
        }))
    };

    match tokio::time::timeout(request.timeout_duration, operation).await {
        Ok(Ok(Some(listing))) => Ok(listing),
        Ok(Ok(None)) => Err(SftpDirectoryError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(SftpDirectoryError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(SftpDirectoryError::Failed(error.to_string()))
            }
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(SftpDirectoryError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(SftpDirectoryError::Failed(format!(
                    "SFTP 操作超时（{} 秒）",
                    request.timeout_duration.as_secs()
                )))
            }
        }
    }
}
fn remote_path_is_within(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

async fn read_linux_metrics_on_terminal_session(
    session: &Arc<AsyncMutex<ConnectedSession<PinningHandler>>>,
    timeout_duration: Duration,
) -> Result<LinuxMetricsSnapshot> {
    let started_at = Instant::now();
    let operation = async {
        let channel = {
            let session = session.lock().await;
            if session.is_closed() {
                bail!("SSH 会话已关闭");
            }
            session.channel_open_session().await?
        };
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("远程服务器拒绝 SFTP 子系统请求")?;
        let sftp = Arc::new(
            SftpSession::new(channel.into_stream())
                .await
                .context("无法初始化远程 SFTP 会话")?,
        );
        sftp.set_timeout(timeout_duration.as_secs().max(1));
        let snapshot = collect_linux_metrics(sftp.clone()).await;
        let _ = sftp.close().await;
        let mut snapshot = snapshot?;
        let remaining = timeout_duration
            .saturating_sub(started_at.elapsed())
            .saturating_sub(Duration::from_millis(100))
            .min(Duration::from_secs(2));
        if !remaining.is_zero() {
            let process_result = tokio::time::timeout(remaining, async {
                let channel = {
                    let session = session.lock().await;
                    if session.is_closed() {
                        bail!("SSH 会话已关闭");
                    }
                    session.channel_open_session().await?
                };
                collect_monitor_processes_on_channel(channel).await
            })
            .await;
            if let Ok(Ok((architecture, processes))) = process_result {
                snapshot.architecture = architecture;
                snapshot.processes = processes;
            }
        }
        Ok::<_, anyhow::Error>(snapshot)
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(result) => result,
        Err(_) => bail!("服务器指标采集超时（{} 秒）", timeout_duration.as_secs()),
    }
}

/// 通过经过主机密钥校验的 SSH/SFTP 会话读取 Linux 系统指标
pub async fn read_linux_metrics(
    request: LinuxMetricsRequest<'_>,
) -> std::result::Result<LinuxMetricsSnapshot, LinuxMetricsError> {
    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| LinuxMetricsError::Failed(error.to_string()))?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins,
        rejected_key: rejected_key.clone(),
    };
    let timeout_duration = request.timeout_duration;
    let include_processes = request.include_processes;
    let operation = async move {
        let started_at = Instant::now();
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "Linux metrics authentication rejected",
                    "en",
                )
                .await;
            return Ok::<_, anyhow::Error>(None);
        }

        let channel = session.channel_open_session().await?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("远程服务器拒绝 SFTP 子系统请求")?;
        let sftp = Arc::new(
            SftpSession::new(channel.into_stream())
                .await
                .context("无法初始化远程 SFTP 会话")?,
        );
        sftp.set_timeout(timeout_duration.as_secs().max(1));
        let snapshot = collect_linux_metrics(sftp.clone()).await;
        let _ = sftp.close().await;
        let mut snapshot = snapshot?;
        let remaining = timeout_duration
            .saturating_sub(started_at.elapsed())
            .saturating_sub(Duration::from_millis(100))
            .min(Duration::from_secs(2));
        // 固定查询不可用时保留已经取得的系统指标
        if include_processes
            && !remaining.is_zero()
            && let Ok(Ok((architecture, processes))) =
                tokio::time::timeout(remaining, collect_monitor_processes(&session)).await
        {
            snapshot.architecture = architecture;
            snapshot.processes = processes;
        }
        let _ = session
            .disconnect(Disconnect::ByApplication, "Linux metrics collected", "en")
            .await;
        Ok(Some(snapshot))
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(Some(snapshot))) => Ok(snapshot),
        Ok(Ok(None)) => Err(LinuxMetricsError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(LinuxMetricsError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(LinuxMetricsError::Failed(error.to_string()))
            }
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(LinuxMetricsError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(LinuxMetricsError::Failed(format!(
                    "系统指标采集超时（{} 秒）",
                    timeout_duration.as_secs()
                )))
            }
        }
    }
}

/// 在已确认的 SSH 主机上执行一个不带调用方参数的固定只读动作
pub async fn execute_mcp_command_action(
    request: McpCommandRequest<'_>,
) -> std::result::Result<McpCommandOutput, McpCommandError> {
    let command = request.action.command();
    execute_mcp_shell_command(McpShellCommandRequest {
        hostname: request.hostname,
        port: request.port,
        username: request.username,
        authentication: request.authentication,
        confirmed_pins: request.confirmed_pins,
        timeout_duration: request.timeout_duration,
        command,
    })
    .await
}

/// 在已确认主机密钥的 SSH 会话中执行一条经上层授权的 MCP 命令
pub async fn execute_mcp_shell_command(
    request: McpShellCommandRequest<'_>,
) -> std::result::Result<McpCommandOutput, McpCommandError> {
    const MAX_OUTPUT_BYTES: usize = 64 * 1024;
    const MAX_COMMAND_BYTES: usize = 16 * 1024;
    if request.command.trim().is_empty()
        || request.command.len() > MAX_COMMAND_BYTES
        || request.command.chars().any(|character| {
            character == '\0' || (character.is_control() && !matches!(character, '\n' | '\t'))
        })
    {
        return Err(McpCommandError::Failed(
            "MCP 命令为空、过长或包含不支持的控制字符".to_owned(),
        ));
    }

    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| McpCommandError::Failed(error.to_string()))?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins,
        rejected_key: rejected_key.clone(),
    };
    let timeout_duration = request.timeout_duration;
    let command = request.command.to_owned();
    let operation = async move {
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "MCP command authentication rejected",
                    "en",
                )
                .await;
            return Ok::<_, anyhow::Error>(None);
        }

        let mut channel = session.channel_open_session().await?;
        channel
            .exec(true, command.as_bytes())
            .await
            .context("远程服务器拒绝固定只读动作")?;

        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut total_output_bytes = 0usize;
        let mut truncated = false;
        let mut exit_status = None;
        while let Some(message) = channel.wait().await {
            match message {
                ChannelMsg::Data { data } => append_mcp_command_output(
                    &mut stdout,
                    &data,
                    &mut total_output_bytes,
                    &mut truncated,
                    MAX_OUTPUT_BYTES,
                ),
                ChannelMsg::ExtendedData { data, .. } => append_mcp_command_output(
                    &mut stderr,
                    &data,
                    &mut total_output_bytes,
                    &mut truncated,
                    MAX_OUTPUT_BYTES,
                ),
                ChannelMsg::ExitStatus {
                    exit_status: status,
                } => exit_status = Some(status),
                // 等待读取队列排空，部分服务会在 EOF 或 Close 后才投递退出码
                ChannelMsg::Eof | ChannelMsg::Close => {}
                _ => {}
            }
        }

        let _ = channel.close().await;
        let _ = session
            .disconnect(
                Disconnect::ByApplication,
                "MCP read-only command completed",
                "en",
            )
            .await;
        Ok(Some(McpCommandOutput {
            exit_status,
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            truncated,
        }))
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(Some(output))) => Ok(output),
        Ok(Ok(None)) => Err(McpCommandError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(McpCommandError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(McpCommandError::Failed(error.to_string()))
            }
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(McpCommandError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(McpCommandError::Failed(format!(
                    "只读命令执行超时（{} 秒）",
                    timeout_duration.as_secs()
                )))
            }
        }
    }
}

fn append_mcp_command_output(
    output: &mut Vec<u8>,
    chunk: &[u8],
    total_output_bytes: &mut usize,
    truncated: &mut bool,
    max_output_bytes: usize,
) {
    let accepted_bytes = chunk
        .len()
        .min(max_output_bytes.saturating_sub(*total_output_bytes));
    output.extend_from_slice(&chunk[..accepted_bytes]);
    *total_output_bytes = total_output_bytes.saturating_add(accepted_bytes);
    *truncated |= accepted_bytes < chunk.len();
}

/// 在通过主机密钥验证后执行一次受路径校验的远程文件操作
pub async fn mutate_remote_path(
    request: SftpMutationRequest<'_>,
) -> std::result::Result<SftpMutationOutcome, SftpMutationError> {
    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| SftpMutationError::Failed(error.to_string()))?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins,
        rejected_key: rejected_key.clone(),
    };
    let timeout_duration = request.timeout_duration;
    let operation = async move {
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "SFTP mutation authentication rejected",
                    "en",
                )
                .await;
            return Ok::<_, anyhow::Error>(None);
        }

        let channel = session.channel_open_session().await?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("远程服务器拒绝 SFTP 子系统请求")?;
        let sftp = SftpSession::new(channel.into_stream())
            .await
            .context("无法初始化远程 SFTP 会话")?;
        sftp.set_timeout(timeout_duration.as_secs().max(1));
        let mutation_result = apply_sftp_mutation(&sftp, request.mutation, timeout_duration).await;
        let _ = sftp.close().await;
        let _ = session
            .disconnect(Disconnect::ByApplication, "SFTP mutation completed", "en")
            .await;
        mutation_result.map(Some)
    };

    match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(Some(outcome))) => Ok(outcome),
        Ok(Ok(None)) => Err(SftpMutationError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(SftpMutationError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(SftpMutationError::Failed(error.to_string()))
            }
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                Err(SftpMutationError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                })
            } else {
                Err(SftpMutationError::Failed(format!(
                    "远程文件操作超时（{} 秒）",
                    timeout_duration.as_secs()
                )))
            }
        }
    }
}

/// 在已经验证的 SSH 会话上执行远程文件操作
pub async fn mutate_remote_path_on_session(
    sftp: &SftpSession,
    mutation: SftpMutation,
    timeout_duration: Duration,
) -> std::result::Result<SftpMutationOutcome, SftpMutationError> {
    match tokio::time::timeout(
        timeout_duration,
        apply_sftp_mutation(sftp, mutation, timeout_duration),
    )
    .await
    {
        Ok(Ok(outcome)) => Ok(outcome),
        Ok(Err(error)) => Err(SftpMutationError::Failed(error.to_string())),
        Err(_) => Err(SftpMutationError::Failed(format!(
            "远程文件操作超时（{} 秒）",
            timeout_duration.as_secs()
        ))),
    }
}

async fn apply_sftp_mutation(
    sftp: &SftpSession,
    mutation: SftpMutation,
    timeout_duration: Duration,
) -> Result<SftpMutationOutcome> {
    match mutation {
        SftpMutation::CreateDirectory { parent_path, name } => {
            validate_file_name(&name).map_err(anyhow::Error::msg)?;
            let parent = canonical_remote_directory(sftp, &parent_path).await?;
            let target = join_remote_path(&parent, &name);
            if remote_entry_metadata(sftp, &target).await?.is_some() {
                return Ok(SftpMutationOutcome::DestinationExists(target));
            }
            sftp.create_dir(&target)
                .await
                .context("无法创建远程文件夹")?;
            Ok(SftpMutationOutcome::Completed)
        }
        SftpMutation::CreateDirectoryWithinRoots {
            path,
            allowed_roots,
        } => {
            let normalized_path = match normalize_mcp_write_path(&path) {
                Ok(path) => path,
                Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
            };
            if allowed_roots.is_empty() {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let (parent, name) = canonical_remote_target(sftp, &normalized_path).await?;
            validate_file_name(&name).map_err(anyhow::Error::msg)?;
            let target = join_remote_path(&parent, &name);
            if normalize_mcp_write_path(&target).ok().as_deref() != Some(target.as_str()) {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let mut allowed = false;
            for root in allowed_roots {
                let normalized_root = match normalize_mcp_write_path(&root) {
                    Ok(root) => root,
                    Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
                };
                let canonical_root = canonical_remote_directory(sftp, &normalized_root).await?;
                if normalize_mcp_write_path(&canonical_root).ok().as_deref()
                    != Some(canonical_root.as_str())
                {
                    return Ok(SftpMutationOutcome::PathNotAllowed);
                }
                if remote_path_is_within(&target, &canonical_root) {
                    allowed = true;
                    break;
                }
            }
            if !allowed {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            if remote_entry_metadata(sftp, &target).await?.is_some() {
                return Ok(SftpMutationOutcome::DestinationExists(target));
            }
            sftp.create_dir(&target).await.context("无法创建授权目录")?;
            Ok(SftpMutationOutcome::Created(target))
        }
        SftpMutation::CreateFileWithinRoots {
            path,
            contents,
            allowed_roots,
        } => {
            let normalized_path = match normalize_mcp_write_path(&path) {
                Ok(path) => path,
                Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
            };
            if contents.len() > MCP_FILE_WRITE_MAX_BYTES || contents.contains(&0) {
                return Ok(SftpMutationOutcome::ContentNotAllowed);
            }
            if allowed_roots.is_empty() {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let (parent, name) = canonical_remote_target(sftp, &normalized_path).await?;
            validate_file_name(&name).map_err(anyhow::Error::msg)?;
            let target = join_remote_path(&parent, &name);
            if normalize_mcp_write_path(&target).ok().as_deref() != Some(target.as_str()) {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let mut allowed = false;
            for root in allowed_roots {
                let normalized_root = match normalize_mcp_write_path(&root) {
                    Ok(root) => root,
                    Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
                };
                let canonical_root = canonical_remote_directory(sftp, &normalized_root).await?;
                if normalize_mcp_write_path(&canonical_root).ok().as_deref()
                    != Some(canonical_root.as_str())
                {
                    return Ok(SftpMutationOutcome::PathNotAllowed);
                }
                if remote_path_is_within(&target, &canonical_root) {
                    allowed = true;
                    break;
                }
            }
            if !allowed {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            if remote_entry_metadata(sftp, &target).await?.is_some() {
                return Ok(SftpMutationOutcome::DestinationExists(target));
            }
            let mut remote_file = sftp
                .open_with_flags_and_attributes(
                    &target,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                    FileAttributes {
                        permissions: Some(0o600),
                        ..FileAttributes::default()
                    },
                )
                .await
                .context("无法独占创建授权文件")?;
            if let Err(error) = remote_file.write_all(&contents).await {
                let _ = remote_file.close().await;
                let _ = sftp.remove_file(&target).await;
                return Err(error).context("无法写入授权文件");
            }
            if let Err(error) = remote_file.close().await {
                let _ = sftp.remove_file(&target).await;
                return Err(error).context("无法完成授权文件写入");
            }
            Ok(SftpMutationOutcome::Created(target))
        }
        SftpMutation::UpdateFileWithinRoots {
            path,
            expected_contents,
            contents,
            allowed_roots,
        } => {
            let normalized_path = match normalize_mcp_write_path(&path) {
                Ok(path) => path,
                Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
            };
            if contents.len() > MCP_FILE_WRITE_MAX_BYTES
                || contents.as_bytes().contains(&0)
                || expected_contents.len() > REMOTE_TEXT_FILE_MAX_BYTES
            {
                return Ok(SftpMutationOutcome::ContentNotAllowed);
            }
            if allowed_roots.is_empty() {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let (parent, name) = canonical_remote_target(sftp, &normalized_path).await?;
            validate_file_name(&name).map_err(anyhow::Error::msg)?;
            let target = join_remote_path(&parent, &name);
            if normalize_mcp_write_path(&target).ok().as_deref() != Some(target.as_str()) {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let mut allowed = false;
            for root in allowed_roots {
                let normalized_root = match normalize_mcp_write_path(&root) {
                    Ok(root) => root,
                    Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
                };
                let canonical_root = canonical_remote_directory(sftp, &normalized_root).await?;
                if normalize_mcp_write_path(&canonical_root).ok().as_deref()
                    != Some(canonical_root.as_str())
                {
                    return Ok(SftpMutationOutcome::PathNotAllowed);
                }
                if remote_path_is_within(&target, &canonical_root) {
                    allowed = true;
                    break;
                }
            }
            if !allowed {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            write_remote_text_file_on_session(
                sftp,
                &target,
                &expected_contents,
                &contents,
                timeout_duration,
            )
            .await?;
            Ok(SftpMutationOutcome::Updated(target))
        }
        SftpMutation::Rename { path, new_name } => {
            validate_file_name(&new_name).map_err(anyhow::Error::msg)?;
            let (parent, current_name) = canonical_remote_target(sftp, &path).await?;
            let source = join_remote_path(&parent, &current_name);
            let Some(metadata) = remote_entry_metadata(sftp, &source).await? else {
                bail!("远程重命名源不存在：{source}");
            };
            if metadata.file_type() == SftpFileType::Other {
                bail!("不支持重命名远程特殊文件");
            }
            let destination = join_remote_path(&parent, &new_name);
            if source == destination {
                return Ok(SftpMutationOutcome::Completed);
            }
            if remote_entry_metadata(sftp, &destination).await?.is_some() {
                return Ok(SftpMutationOutcome::DestinationExists(destination));
            }
            sftp.rename(&source, &destination)
                .await
                .context("无法重命名远程文件")?;
            Ok(SftpMutationOutcome::Completed)
        }
        SftpMutation::Move {
            source_path,
            destination_path,
            overwrite,
        } => move_remote_file(sftp, &source_path, &destination_path, overwrite).await,
        SftpMutation::Delete { path } => {
            let (parent, name) = canonical_remote_target(sftp, &path).await?;
            let target = join_remote_path(&parent, &name);
            delete_remote_entry(sftp, &target).await?;
            Ok(SftpMutationOutcome::Completed)
        }
        SftpMutation::DeleteRecursive { path } => {
            let (parent, name) = canonical_remote_target(sftp, &path).await?;
            let target = join_remote_path(&parent, &name);
            delete_remote_entry_recursively(sftp, &target)
                .await
                .context("递归删除远程项目失败；服务器可能已删除部分内容")?;
            Ok(SftpMutationOutcome::Completed)
        }
        SftpMutation::DeleteWithinRoots {
            path,
            allowed_roots,
        } => {
            let normalized_path = match normalize_mcp_write_path(&path) {
                Ok(path) => path,
                Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
            };
            if allowed_roots.is_empty() {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let (parent, name) = canonical_remote_target(sftp, &normalized_path).await?;
            let target = join_remote_path(&parent, &name);
            if normalize_mcp_write_path(&target).ok().as_deref() != Some(target.as_str()) {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            let mut allowed = false;
            for root in allowed_roots {
                let normalized_root = match normalize_mcp_write_path(&root) {
                    Ok(root) => root,
                    Err(_) => return Ok(SftpMutationOutcome::PathNotAllowed),
                };
                let canonical_root = canonical_remote_directory(sftp, &normalized_root).await?;
                if normalize_mcp_write_path(&canonical_root).ok().as_deref()
                    != Some(canonical_root.as_str())
                {
                    return Ok(SftpMutationOutcome::PathNotAllowed);
                }
                if target != canonical_root && remote_path_is_within(&target, &canonical_root) {
                    allowed = true;
                    break;
                }
            }
            if !allowed {
                return Ok(SftpMutationOutcome::PathNotAllowed);
            }
            delete_remote_entry(sftp, &target).await?;
            Ok(SftpMutationOutcome::Completed)
        }
    }
}

async fn move_remote_file(
    sftp: &SftpSession,
    source_path: &str,
    destination_path: &str,
    overwrite: bool,
) -> Result<SftpMutationOutcome> {
    let (source_parent, source_name) = canonical_remote_target(sftp, source_path).await?;
    let source = join_remote_path(&source_parent, &source_name);
    let Some(source_metadata) = remote_entry_metadata(sftp, &source).await? else {
        bail!("远程移动源文件不存在");
    };
    if source_metadata.file_type() != SftpFileType::File {
        bail!("只支持剪切普通文件，符号链接、文件夹和特殊文件不支持");
    }

    let (destination_parent, destination_name) =
        canonical_remote_target(sftp, destination_path).await?;
    validate_file_name(&destination_name).map_err(anyhow::Error::msg)?;
    let destination = join_remote_path(&destination_parent, &destination_name);
    if source == destination {
        return Ok(SftpMutationOutcome::Completed);
    }

    let existing = remote_entry_metadata(sftp, &destination).await?;
    if let Some(metadata) = &existing {
        if !overwrite {
            return Ok(SftpMutationOutcome::DestinationExists(destination));
        }
        if metadata.file_type() != SftpFileType::File {
            bail!("远程目标不是普通文件，拒绝覆盖");
        }
    }

    let backup = if existing.is_some() {
        let backup = unique_remote_path(&destination_parent);
        sftp.rename(&destination, &backup)
            .await
            .context("无法暂存同名远程文件")?;
        Some(backup)
    } else {
        None
    };

    if let Err(error) = sftp.rename(&source, &destination).await {
        if let Some(backup) = &backup
            && let Err(restore_error) = sftp.rename(backup, &destination).await
        {
            bail!(
                "无法移动远程文件：{error}；恢复原目标失败，旧文件保留在 {backup}：{restore_error}"
            );
        }
        return Err(error).context("无法移动远程文件");
    }

    if let Some(backup) = backup
        && sftp.remove_file(&backup).await.is_err()
    {
        return Ok(SftpMutationOutcome::CompletedWithWarning);
    }
    Ok(SftpMutationOutcome::Completed)
}

/// 删除单个文件、符号链接或空目录，不递归处理目录内容
async fn delete_remote_entry(sftp: &SftpSession, target: &str) -> Result<()> {
    let Some(metadata) = remote_entry_metadata(sftp, target).await? else {
        bail!("远程删除目标不存在：{target}");
    };
    match metadata.file_type() {
        SftpFileType::Dir => sftp
            .remove_dir(target)
            .await
            .context("无法删除远程文件夹；文件夹必须为空，LiteShell 不会递归删除其中内容")?,
        SftpFileType::File | SftpFileType::Symlink => sftp
            .remove_file(target)
            .await
            .context("无法删除远程文件或符号链接")?,
        SftpFileType::Other => bail!("不支持删除远程特殊文件"),
    }
    Ok(())
}

async fn delete_remote_entry_recursively(sftp: &SftpSession, target: &str) -> Result<()> {
    let Some(metadata) = remote_entry_metadata(sftp, target).await? else {
        bail!("远程删除目标不存在：{target}");
    };
    match metadata.file_type() {
        SftpFileType::File | SftpFileType::Symlink => {
            return sftp
                .remove_file(target)
                .await
                .context("无法删除远程文件或符号链接");
        }
        SftpFileType::Other => bail!("不支持删除远程特殊文件"),
        SftpFileType::Dir => {}
    }

    let mut pending_directories = vec![target.to_owned()];
    let mut directories_to_remove = Vec::new();
    while let Some(directory) = pending_directories.pop() {
        let entries = sftp
            .read_dir(directory.clone())
            .await
            .context("无法读取远程文件夹内容")?;
        for entry in entries {
            let name = entry.file_name();
            validate_remote_entry_name(&name).map_err(anyhow::Error::msg)?;
            if name.contains('\\') {
                bail!("服务器返回了无法安全处理的远程文件名");
            }
            let child_path = join_remote_path(&directory, &name);
            match entry.file_type() {
                SftpFileType::Dir => pending_directories.push(child_path),
                SftpFileType::File | SftpFileType::Symlink => {
                    sftp.remove_file(&child_path)
                        .await
                        .context("无法删除远程文件或符号链接")?
                }
                SftpFileType::Other => bail!("目录中包含不支持删除的远程特殊文件"),
            }
        }
        directories_to_remove.push(directory);
    }

    for directory in directories_to_remove.into_iter().rev() {
        sftp.remove_dir(&directory)
            .await
            .context("无法删除远程文件夹；其中可能仍有无法删除的内容")?;
    }
    Ok(())
}

async fn canonical_remote_directory(sftp: &SftpSession, path: &str) -> Result<String> {
    validate_remote_path(path).map_err(anyhow::Error::msg)?;
    let canonical = sftp
        .canonicalize(path)
        .await
        .context("无法解析远程文件夹路径")?;
    let metadata = sftp
        .metadata(&canonical)
        .await
        .context("无法读取远程文件夹属性")?;
    if metadata.file_type() != SftpFileType::Dir {
        bail!("远程路径不是文件夹");
    }
    Ok(canonical)
}

async fn canonical_remote_target(sftp: &SftpSession, path: &str) -> Result<(String, String)> {
    validate_remote_path(path).map_err(anyhow::Error::msg)?;
    let trimmed = path.trim_end_matches('/');
    let (parent, name) = match trimmed.rsplit_once('/') {
        Some(("", name)) => ("/", name),
        Some((parent, name)) => (parent, name),
        None => (".", trimmed),
    };
    validate_remote_entry_name(name).map_err(anyhow::Error::msg)?;
    let canonical_parent = canonical_remote_directory(sftp, parent).await?;
    Ok((canonical_parent, name.to_owned()))
}

fn validate_remote_entry_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.len() > 255
        || name
            .chars()
            .any(|character| character <= '\u{001f}' || character == '/')
    {
        return Err("远程文件名无效".to_owned());
    }
    Ok(())
}

async fn remote_entry_metadata(
    sftp: &SftpSession,
    path: &str,
) -> Result<Option<russh_sftp::client::fs::Metadata>> {
    match sftp.symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(SftpClientError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
            Ok(None)
        }
        Err(error) => Err(error).context("无法读取远程文件属性"),
    }
}

async fn collect_linux_metrics(sftp: Arc<SftpSession>) -> Result<LinuxMetricsSnapshot> {
    // 独立指标文件并发读取，减少高延迟服务器上的 SFTP 往返等待
    let (
        cpu_stat,
        memory_info,
        network_info,
        uptime_info,
        load_average_info,
        cpu_info,
        hostname_info,
        kernel_release_info,
        os_release_info,
        mount_table_info,
    ) = tokio::join!(
        read_required_sftp_text(&sftp, "/proc/stat"),
        read_required_sftp_text(&sftp, "/proc/meminfo"),
        read_optional_sftp_text(&sftp, "/proc/net/dev"),
        read_optional_sftp_text(&sftp, "/proc/uptime"),
        read_optional_sftp_text(&sftp, "/proc/loadavg"),
        read_optional_sftp_text(&sftp, "/proc/cpuinfo"),
        read_optional_sftp_text(&sftp, "/proc/sys/kernel/hostname"),
        read_optional_sftp_text(&sftp, "/proc/sys/kernel/osrelease"),
        read_optional_sftp_text(&sftp, "/etc/os-release"),
        read_optional_sftp_text(&sftp, "/proc/mounts"),
    );
    let cpu_stat = cpu_stat?;
    let memory_info = memory_info?;
    let (cpu_total_ticks, cpu_idle_ticks) = parse_cpu_ticks(&cpu_stat)?;
    let memory_total_kib =
        parse_memory_kib(&memory_info, "MemTotal").context("Linux 未提供有效的 MemTotal 指标")?;
    let memory_available_kib = parse_memory_kib(&memory_info, "MemAvailable")
        .unwrap_or_else(|| fallback_memory_available_kib(&memory_info));
    let network_info = network_info?;
    let (network_received_bytes, network_transmitted_bytes) = network_info
        .as_deref()
        .map(parse_network_bytes)
        .unwrap_or((None, None));
    let network_interfaces = network_info
        .as_deref()
        .map(parse_network_interfaces)
        .unwrap_or_default();
    let uptime_seconds = uptime_info?
        .and_then(|value| value.split_whitespace().next()?.parse::<f64>().ok())
        .map(|seconds| seconds.max(0.0) as u64);
    let load_average = load_average_info?.and_then(|value| parse_load_average(&value));
    let cpu_info = cpu_info?;
    let cpu_core_count = cpu_info.as_deref().and_then(parse_cpu_core_count);
    let cpu_model = cpu_info.as_deref().and_then(parse_cpu_model);
    let hostname = hostname_info?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let kernel_release = kernel_release_info?
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let os_name = os_release_info?.and_then(|value| parse_os_name(&value));
    let mount_table = mount_table_info.ok().flatten().unwrap_or_default();
    let mount_points = parse_linux_mount_points(&mount_table);
    // 挂载点在解析阶段已限制为 32，并发查询保持有界
    let mut disk_tasks = JoinSet::new();
    for (index, mount_point) in mount_points.into_iter().enumerate() {
        let sftp = sftp.clone();
        disk_tasks.spawn(async move {
            let Ok(Some(info)) = sftp.fs_info(&mount_point).await else {
                return None;
            };
            let block_size = info.fragment_size.max(1);
            let total_bytes = info.blocks.saturating_mul(block_size);
            if total_bytes == 0 {
                return None;
            }
            let free_bytes = info.blocks_free.saturating_mul(block_size);
            Some((
                index,
                LinuxDiskSnapshot {
                    mount_point,
                    total_bytes,
                    used_bytes: total_bytes.saturating_sub(free_bytes),
                },
            ))
        });
    }
    let mut indexed_disks = Vec::new();
    while let Some(result) = disk_tasks.join_next().await {
        if let Ok(Some(disk)) = result {
            indexed_disks.push(disk);
        }
    }
    indexed_disks.sort_by_key(|(index, _)| *index);
    let disks = indexed_disks.into_iter().map(|(_, disk)| disk).collect();

    Ok(LinuxMetricsSnapshot {
        hostname,
        os_name,
        kernel_release,
        cpu_core_count,
        cpu_model,
        architecture: None,
        uptime_seconds,
        load_average,
        cpu_total_ticks,
        cpu_idle_ticks,
        memory_total_bytes: memory_total_kib.saturating_mul(1024),
        memory_available_bytes: memory_available_kib.saturating_mul(1024),
        swap_total_bytes: parse_memory_kib(&memory_info, "SwapTotal")
            .map(|value| value.saturating_mul(1024)),
        swap_free_bytes: parse_memory_kib(&memory_info, "SwapFree")
            .map(|value| value.saturating_mul(1024)),
        network_received_bytes,
        network_transmitted_bytes,
        network_interfaces,
        processes: None,
        disks,
    })
}

/// 在已经鉴权的会话中读取架构与 CPU、内存占用前五的进程
async fn collect_monitor_processes(
    session: &russh::client::Handle<PinningHandler>,
) -> Result<(Option<String>, Option<Vec<LinuxProcessSnapshot>>)> {
    let channel = session.channel_open_session().await?;
    collect_monitor_processes_on_channel(channel).await
}

async fn collect_monitor_processes_on_channel(
    mut channel: russh::Channel<russh::client::Msg>,
) -> Result<(Option<String>, Option<Vec<LinuxProcessSnapshot>>)> {
    const COMMAND: &str = "printf '__TERMARC_ARCH__\\n'; uname -m; printf '__TERMARC_PROCESSES__\\n'; LC_ALL=C ps -eo pid=,pcpu=,rss=,comm= --sort=-pcpu | head -n 5; LC_ALL=C ps -eo pid=,pcpu=,rss=,comm= --sort=-rss | head -n 5";
    channel.exec(true, COMMAND.as_bytes()).await?;
    let mut stdout = Vec::new();
    let mut total_bytes = 0usize;
    while let Some(message) = channel.wait().await {
        let data = match message {
            ChannelMsg::Data { data } => Some((data, true)),
            ChannelMsg::ExtendedData { data, .. } => Some((data, false)),
            _ => None,
        };
        if let Some((data, is_stdout)) = data {
            total_bytes = total_bytes.saturating_add(data.len());
            if total_bytes > 16 * 1024 {
                let _ = channel.close().await;
                bail!("监控进程查询输出超过限制");
            }
            if is_stdout {
                stdout.extend_from_slice(&data);
            }
        }
    }
    let _ = channel.close().await;
    Ok(parse_monitor_processes(std::str::from_utf8(&stdout)?))
}

fn parse_monitor_processes(contents: &str) -> (Option<String>, Option<Vec<LinuxProcessSnapshot>>) {
    let architecture = contents
        .split_once("__TERMARC_ARCH__\n")
        .and_then(|(_, value)| value.lines().next())
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte))
        })
        .map(str::to_owned);
    let mut processes = Vec::new();
    if let Some((_, rows)) = contents.split_once("__TERMARC_PROCESSES__\n") {
        for line in rows.lines().take(10) {
            let mut fields = line.split_whitespace();
            let Some(pid) = fields.next().and_then(|value| value.parse::<u32>().ok()) else {
                continue;
            };
            let Some(cpu_usage_percent) = fields.next().and_then(|value| value.parse::<f64>().ok())
            else {
                continue;
            };
            let Some(memory_used_bytes) = fields
                .next()
                .and_then(|value| value.parse::<u64>().ok())
                .and_then(|value| value.checked_mul(1024))
            else {
                continue;
            };
            let name = fields.collect::<Vec<_>>().join(" ");
            if pid == 0
                || !cpu_usage_percent.is_finite()
                || cpu_usage_percent < 0.0
                || name.is_empty()
                || name.len() > 256
                || name.chars().any(char::is_control)
                || processes
                    .iter()
                    .any(|process: &LinuxProcessSnapshot| process.pid == pid)
            {
                continue;
            }
            processes.push(LinuxProcessSnapshot {
                pid,
                name,
                cpu_usage_percent,
                memory_used_bytes,
            });
        }
    }
    (architecture, (!processes.is_empty()).then_some(processes))
}

fn parse_cpu_model(contents: &str) -> Option<String> {
    for name in ["model name", "Hardware", "Processor"] {
        if let Some(value) = contents.lines().find_map(|line| {
            let (key, value) = line.split_once(':')?;
            (key.trim() == name && !value.trim().is_empty()).then(|| value.trim().to_owned())
        }) {
            return Some(value);
        }
    }
    None
}

async fn read_required_sftp_text(sftp: &SftpSession, path: &str) -> Result<String> {
    read_optional_sftp_text(sftp, path)
        .await?
        .with_context(|| format!("Linux 系统接口不存在：{path}"))
}

async fn read_optional_sftp_text(sftp: &SftpSession, path: &str) -> Result<Option<String>> {
    match sftp.read(path).await {
        Ok(contents) => String::from_utf8(contents)
            .map(Some)
            .with_context(|| format!("Linux 系统接口不是有效 UTF-8 文本：{path}")),
        Err(SftpClientError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
            Ok(None)
        }
        Err(error) => Err(error).with_context(|| format!("无法读取 Linux 系统接口：{path}")),
    }
}

fn parse_cpu_ticks(contents: &str) -> Result<(u64, u64)> {
    let line = contents
        .lines()
        .next()
        .context("/proc/stat 缺少 CPU 统计行")?;
    let mut fields = line.split_whitespace();
    if fields.next() != Some("cpu") {
        bail!("/proc/stat 首行不是 CPU 统计数据");
    }
    let ticks = fields
        .take(8)
        .map(str::parse::<u64>)
        .collect::<std::result::Result<Vec<_>, _>>()?;
    if ticks.len() < 4 {
        bail!("/proc/stat CPU 统计字段不足");
    }
    let total = ticks.iter().copied().fold(0u64, u64::saturating_add);
    let idle = ticks[3].saturating_add(ticks.get(4).copied().unwrap_or_default());
    Ok((total, idle))
}

fn parse_memory_kib(contents: &str, name: &str) -> Option<u64> {
    contents.lines().find_map(|line| {
        let (key, value) = line.split_once(':')?;
        if key.trim() != name {
            return None;
        }
        value.split_whitespace().next()?.parse().ok()
    })
}

fn fallback_memory_available_kib(contents: &str) -> u64 {
    let value = |name| parse_memory_kib(contents, name).unwrap_or_default();
    value("MemFree")
        .saturating_add(value("Buffers"))
        .saturating_add(value("Cached"))
        .saturating_add(value("SReclaimable"))
        .saturating_sub(value("Shmem"))
}

fn parse_network_bytes(contents: &str) -> (Option<u64>, Option<u64>) {
    let interfaces = parse_network_interfaces(contents);
    if interfaces.is_empty() {
        return (None, None);
    }
    let received = interfaces.iter().fold(0u64, |total, interface| {
        total.saturating_add(interface.received_bytes)
    });
    let transmitted = interfaces.iter().fold(0u64, |total, interface| {
        total.saturating_add(interface.transmitted_bytes)
    });
    (Some(received), Some(transmitted))
}

fn parse_network_interfaces(contents: &str) -> Vec<LinuxNetworkSnapshot> {
    let mut interfaces = Vec::new();
    for line in contents.lines() {
        let Some((interface, counters)) = line.split_once(':') else {
            continue;
        };
        let name = interface.trim();
        if name == "lo" || name.is_empty() || name.chars().any(char::is_control) {
            continue;
        }
        let Ok(values) = counters
            .split_whitespace()
            .map(str::parse::<u64>)
            .collect::<std::result::Result<Vec<_>, _>>()
        else {
            continue;
        };
        if values.len() < 9 {
            continue;
        }
        interfaces.push(LinuxNetworkSnapshot {
            name: name.to_owned(),
            received_bytes: values[0],
            transmitted_bytes: values[8],
        });
    }
    interfaces
}

fn parse_linux_mount_points(contents: &str) -> Vec<String> {
    const PSEUDO_FILESYSTEMS: &[&str] = &[
        "autofs",
        "binfmt_misc",
        "cgroup",
        "cgroup2",
        "configfs",
        "debugfs",
        "devpts",
        "devtmpfs",
        "fusectl",
        "hugetlbfs",
        "mqueue",
        "nsfs",
        "proc",
        "pstore",
        "ramfs",
        "securityfs",
        "sysfs",
        "tracefs",
        "tmpfs",
    ];
    let mut mount_points = HashSet::from(["/".to_owned()]);
    let mut sources = HashMap::new();
    for line in contents.lines() {
        let mut fields = line.split_whitespace();
        let source = fields.next().unwrap_or_default();
        let Some(raw_mount_point) = fields.next() else {
            continue;
        };
        let Some(filesystem) = fields.next() else {
            continue;
        };
        if PSEUDO_FILESYSTEMS.contains(&filesystem) || filesystem.starts_with("cgroup") {
            continue;
        }
        let Some(mount_point) = unescape_proc_mount_field(raw_mount_point) else {
            continue;
        };
        if (filesystem == "overlay" && mount_point != "/")
            || mount_point.starts_with("/var/lib/docker/")
            || mount_point.starts_with("/var/lib/containers/")
        {
            continue;
        }
        if mount_point.starts_with('/') && !mount_point.contains('\0') {
            sources.insert(mount_point.clone(), source.to_owned());
            mount_points.insert(mount_point);
        }
    }
    let mut mount_points = mount_points.into_iter().collect::<Vec<_>>();
    mount_points.sort_by(|left, right| {
        if left == "/" {
            std::cmp::Ordering::Less
        } else if right == "/" {
            std::cmp::Ordering::Greater
        } else {
            left.cmp(right)
        }
    });
    let mut seen_devices = HashSet::new();
    mount_points.retain(|mount_point| {
        sources.get(mount_point).is_none_or(|source| {
            !source.starts_with("/dev/") || seen_devices.insert(source.clone())
        })
    });
    mount_points.truncate(32);
    mount_points
}

fn unescape_proc_mount_field(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'\\'
            && index + 3 < bytes.len()
            && bytes[index + 1..index + 4]
                .iter()
                .all(|digit| (b'0'..=b'7').contains(digit))
        {
            let octal = std::str::from_utf8(&bytes[index + 1..index + 4]).ok()?;
            decoded.push(u8::from_str_radix(octal, 8).ok()?);
            index += 4;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

fn parse_load_average(contents: &str) -> Option<[f64; 3]> {
    let mut values = contents.split_whitespace().take(3).map(str::parse::<f64>);
    let values = [
        values.next()?.ok()?,
        values.next()?.ok()?,
        values.next()?.ok()?,
    ];
    values
        .iter()
        .all(|value| value.is_finite() && *value >= 0.0)
        .then_some(values)
}

fn parse_cpu_core_count(contents: &str) -> Option<u32> {
    let count = contents
        .lines()
        .filter(|line| {
            line.split_once(':')
                .is_some_and(|(key, _)| key.trim().eq_ignore_ascii_case("processor"))
        })
        .count();
    u32::try_from(count).ok().filter(|count| *count > 0)
}

fn parse_os_name(contents: &str) -> Option<String> {
    ["PRETTY_NAME", "NAME"].into_iter().find_map(|key| {
        let value = contents
            .lines()
            .find_map(|line| line.strip_prefix(&format!("{key}=")))?
            .trim();
        let unquoted = value
            .strip_prefix('"')
            .and_then(|value| value.strip_suffix('"'))
            .or_else(|| {
                value
                    .strip_prefix('\'')
                    .and_then(|value| value.strip_suffix('\''))
            })
            .unwrap_or(value)
            .replace("\\\"", "\"")
            .replace("\\\\", "\\");
        (!unquoted.is_empty()).then_some(unquoted)
    })
}

/// 在确认主机密钥后流式传输单个文件
pub async fn transfer_file(
    request: SftpTransferRequest<'_>,
    control: SftpTransferControl,
    progress: mpsc::Sender<SftpTransferProgress>,
) -> std::result::Result<SftpTransferOutcome, SftpTransferError> {
    transfer_file_inner(request, control, progress, None, None).await
}

/// 为桌面队列保留可续传的临时文件。每次继续都走完整的连接和路径校验
pub async fn transfer_with_resume(
    request: SftpTransferRequest<'_>,
    control: SftpTransferControl,
    progress: mpsc::Sender<SftpTransferProgress>,
    resume: &mut SftpResumeState,
) -> std::result::Result<SftpTransferOutcome, SftpTransferError> {
    transfer_file_inner(request, control, progress, Some(resume), None).await
}

/// 在上传或下载仍运行时向 Core 发布可持久化的断点。调用方须并行消费通道
pub async fn transfer_with_checkpoints(
    request: SftpTransferRequest<'_>,
    control: SftpTransferControl,
    progress: mpsc::Sender<SftpTransferProgress>,
    resume: &mut SftpResumeState,
    checkpoints: mpsc::Sender<SftpResumeState>,
) -> std::result::Result<SftpTransferOutcome, SftpTransferError> {
    let outcome = transfer_file_inner(
        request,
        control.clone(),
        progress,
        Some(resume),
        Some(checkpoints),
    )
    .await;
    // 取消与网络错误同时出现时，交回仍在手里的断点由 Core 清理
    if control.finish() && resume.progress().is_some() {
        Ok(SftpTransferOutcome::Cancelled)
    } else {
        outcome
    }
}

async fn transfer_file_inner(
    request: SftpTransferRequest<'_>,
    control: SftpTransferControl,
    progress: mpsc::Sender<SftpTransferProgress>,
    resume: Option<&mut SftpResumeState>,
    checkpoints: Option<mpsc::Sender<SftpResumeState>>,
) -> std::result::Result<SftpTransferOutcome, SftpTransferError> {
    if let Some(state) = resume.as_deref()
        && state.point.is_some()
    {
        state
            .validate_checkpoint(request.direction)
            .map_err(|error| SftpTransferError::Failed(error.to_string()))?;
    }
    let mut cancelled = control.subscribe();
    if *cancelled.borrow() {
        return Ok(SftpTransferOutcome::Cancelled);
    }
    validate_remote_path(&request.remote_path).map_err(SftpTransferError::Failed)?;
    match request.direction {
        SftpTransferDirection::RemoteCopy => {
            let source_path = request
                .source_remote_path
                .as_deref()
                .ok_or_else(|| SftpTransferError::Failed("远程复制源路径不能为空".to_owned()))?;
            validate_remote_path(source_path).map_err(SftpTransferError::Failed)?;
        }
        SftpTransferDirection::Upload | SftpTransferDirection::Download => {
            if request.source_remote_path.is_some() {
                return Err(SftpTransferError::Failed(
                    "本机文件传输不能包含远程复制源路径".to_owned(),
                ));
            }
        }
    }

    let (local_path, local_source) = match request.direction {
        SftpTransferDirection::Upload => {
            let path = request
                .local_path
                .as_deref()
                .ok_or_else(|| SftpTransferError::Failed("上传源文件路径不能为空".to_owned()))?;
            let (path, source) = prepare_local_source(path)
                .await
                .map_err(SftpTransferError::Failed)?;
            (Some(path), Some(source))
        }
        SftpTransferDirection::Download => {
            let path = request
                .local_path
                .as_deref()
                .ok_or_else(|| SftpTransferError::Failed("下载目标路径不能为空".to_owned()))?;
            (
                Some(
                    prepare_local_destination(path)
                        .await
                        .map_err(SftpTransferError::Failed)?,
                ),
                None,
            )
        }
        SftpTransferDirection::RemoteCopy => (None, None),
    };
    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| SftpTransferError::Failed(error.to_string()))?;

    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins,
        rejected_key: rejected_key.clone(),
    };
    let connection_timeout = request.timeout_duration;
    let setup = async move {
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "SFTP authentication rejected",
                    "en",
                )
                .await;
            return Ok::<_, anyhow::Error>(None);
        }

        let channel = session.channel_open_session().await?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("远程服务器拒绝 SFTP 子系统请求")?;
        let sftp = SftpSession::new(channel.into_stream())
            .await
            .context("无法初始化远程 SFTP 会话")?;
        sftp.set_timeout(connection_timeout.as_secs().max(1));
        Ok(Some((session, sftp)))
    };

    let setup_result = tokio::select! {
        _ = cancelled.changed() => return Ok(SftpTransferOutcome::Cancelled),
        result = tokio::time::timeout(connection_timeout, setup) => result,
    };
    let (session, sftp) = match setup_result {
        Ok(Ok(Some(connected))) => connected,
        Ok(Ok(None)) => return Err(SftpTransferError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                return Err(SftpTransferError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                });
            }
            return Err(SftpTransferError::Failed(error.to_string()));
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                return Err(SftpTransferError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                });
            }
            return Err(SftpTransferError::Failed(format!(
                "SFTP 连接超时（{} 秒）",
                connection_timeout.as_secs()
            )));
        }
    };

    let mut runtime = TransferRuntime {
        control: &control,
        cancelled: &mut cancelled,
        progress: &progress,
        resume,
        checkpoints: checkpoints.as_ref(),
    };
    let transfer = match request.direction {
        SftpTransferDirection::Upload => match local_source {
            Some(source) => {
                upload_file(
                    &sftp,
                    source,
                    &request.remote_path,
                    request.overwrite,
                    &mut runtime,
                )
                .await
            }
            None => Err(TransferFailure::Failed("上传源文件未能安全打开".to_owned())),
        },
        SftpTransferDirection::Download => match local_path.as_deref() {
            Some(local_path) => {
                download_file(
                    &sftp,
                    &request.remote_path,
                    local_path,
                    request.overwrite,
                    &mut runtime,
                )
                .await
            }
            None => Err(TransferFailure::Failed(
                "下载目标文件路径不能为空".to_owned(),
            )),
        },
        SftpTransferDirection::RemoteCopy => match request.source_remote_path.as_deref() {
            Some(source_path) => {
                copy_remote_file(
                    &sftp,
                    source_path,
                    &request.remote_path,
                    request.overwrite,
                    &mut runtime,
                )
                .await
            }
            None => Err(TransferFailure::Failed("远程复制源路径不能为空".to_owned())),
        },
    };

    let _ = sftp.close().await;
    let _ = session
        .disconnect(Disconnect::ByApplication, "SFTP file transfer ended", "en")
        .await;

    match transfer {
        Ok(()) => Ok(SftpTransferOutcome::Completed),
        Err(TransferFailure::Cancelled) => Ok(SftpTransferOutcome::Cancelled),
        Err(TransferFailure::DestinationExists(path)) => {
            Err(SftpTransferError::DestinationExists(path))
        }
        Err(TransferFailure::Failed(error)) => Err(SftpTransferError::Failed(error)),
    }
}

#[derive(Debug)]
enum TransferFailure {
    Cancelled,
    DestinationExists(String),
    Failed(String),
}

struct TransferRuntime<'a> {
    control: &'a SftpTransferControl,
    cancelled: &'a mut watch::Receiver<bool>,
    progress: &'a mpsc::Sender<SftpTransferProgress>,
    resume: Option<&'a mut SftpResumeState>,
    checkpoints: Option<&'a mpsc::Sender<SftpResumeState>>,
}

impl TransferFailure {
    fn with_cleanup_error(self, cleanup: String) -> Self {
        let reason = match self {
            Self::Failed(message) => message,
            Self::Cancelled => "传输已取消".to_owned(),
            Self::DestinationExists(path) => format!("目标文件已存在：{path}"),
        };
        Self::Failed(format!("{reason}；{cleanup}"))
    }
}

impl From<anyhow::Error> for TransferFailure {
    fn from(error: anyhow::Error) -> Self {
        Self::Failed(error.to_string())
    }
}

// 在临时文件上读写、确认关闭和复核时都允许取消，进入提交阶段后必须等到保存结果
async fn until_transfer_cancelled<T>(
    cancelled: &mut watch::Receiver<bool>,
    operation: impl Future<Output = Result<T, TransferFailure>>,
) -> Result<T, TransferFailure> {
    if *cancelled.borrow() {
        return Err(TransferFailure::Cancelled);
    }
    tokio::select! {
        biased;
        _ = cancelled.changed() => Err(TransferFailure::Cancelled),
        result = operation => result,
    }
}

async fn finish_remote_transfer(
    sftp: &SftpSession,
    temporary: &str,
    target: &str,
    existing: Option<russh_sftp::client::fs::Metadata>,
    overwrite: bool,
    prepared: Result<(), TransferFailure>,
) -> Result<(), TransferFailure> {
    let error = match prepared {
        Ok(()) => {
            return commit_remote_file(sftp, temporary, target, existing, overwrite).await;
        }
        Err(error) => error,
    };
    // 断网时清理也可能阻塞，保留失败信息和临时路径供用户核查
    if let Some(cleanup) = cleanup_remote_temp_file(sftp, temporary, Duration::from_secs(3)).await {
        return Err(error.with_cleanup_error(cleanup));
    }
    Err(error)
}

async fn check_remote_transfer_size(
    sftp: &SftpSession,
    temporary: &str,
    transferred_bytes: u64,
) -> Result<(), TransferFailure> {
    let stored = sftp
        .symlink_metadata(temporary)
        .await
        .map_err(|error| TransferFailure::Failed(format!("无法复核远程临时文件属性：{error}")))?;
    if stored.file_type() != SftpFileType::File {
        return Err(TransferFailure::Failed("远程临时文件已变化".to_owned()));
    }
    if let Some(stored_bytes) = stored.size {
        ensure_transfer_size_matches(Some(transferred_bytes), stored_bytes, "远程临时文件")
            .map_err(TransferFailure::Failed)?;
    }
    Ok(())
}

// SFTP v3 不提供稳定文件编号。续传发布及清理前按打开的本地源核对远端内容
async fn verify_remote_upload(
    sftp: &SftpSession,
    path: &str,
    local: &mut async_fs::File,
    total: u64,
    completed: bool,
) -> Result<(), TransferFailure> {
    let changed = || TransferFailure::Failed(format!("远程临时文件已变化：{path}"));
    let before = remote_metadata(sftp, path).await?.ok_or_else(changed)?;
    let size = before.size.ok_or_else(changed)?;
    if before.file_type() != SftpFileType::File || size > total || (completed && size != total) {
        return Err(changed());
    }
    let mut remote = sftp.open(path).await.map_err(|_| changed())?;
    local
        .seek(SeekFrom::Start(0))
        .await
        .map_err(|_| changed())?;
    let mut left = size;
    let mut a = vec![0; 64 * 1024];
    let mut b = vec![0; 64 * 1024];
    while left > 0 {
        let n = left.min(a.len() as u64) as usize;
        tokio::try_join!(
            local.read_exact(&mut a[..n]),
            remote.read_exact(&mut b[..n])
        )
        .map_err(|_| changed())?;
        if a[..n] != b[..n] {
            return Err(changed());
        }
        left -= n as u64;
    }
    remote.close().await.map_err(|_| changed())?;
    verify_remote_partial_metadata(sftp, path, &before).await
}

async fn verify_remote_partial_metadata(
    sftp: &SftpSession,
    path: &str,
    before: &russh_sftp::client::fs::Metadata,
) -> Result<(), TransferFailure> {
    if remote_metadata(sftp, path).await?.is_none_or(|now| {
        now.file_type() != SftpFileType::File
            || now.size != before.size
            || now.mtime != before.mtime
    }) {
        return Err(TransferFailure::Failed(format!(
            "远程临时文件已变化：{path}"
        )));
    }
    Ok(())
}

async fn upload_file(
    sftp: &SftpSession,
    mut local_file: async_fs::File,
    remote_path: &str,
    overwrite: bool,
    runtime: &mut TransferRuntime<'_>,
) -> std::result::Result<(), TransferFailure> {
    let metadata = local_file
        .metadata()
        .await
        .map_err(|error| TransferFailure::Failed(format!("无法读取本地文件属性：{error}")))?;
    let total_bytes = metadata.len();
    let (remote_directory, remote_target, existing) =
        until_transfer_cancelled(runtime.cancelled, async {
            let (remote_directory, remote_name) = resolve_remote_target(sftp, remote_path).await?;
            let remote_target = join_remote_path(&remote_directory, &remote_name);
            let existing = remote_metadata(sftp, &remote_target).await?;
            ensure_remote_target_is_file(existing.as_ref(), overwrite, &remote_target)?;
            Ok((remote_directory, remote_target, existing))
        })
        .await?;
    let saved = runtime.resume.as_deref_mut().and_then(|r| r.point.as_ref());
    let resumed = saved.is_some();
    let (temporary, mut remote_file, rolling) = if let Some(point) = saved {
        until_transfer_cancelled(
            runtime.cancelled,
            point.reopen_upload(sftp, &remote_target, &mut local_file, &metadata),
        )
        .await?
    } else {
        let temporary = unique_remote_path(&remote_directory);
        let remote_file = sftp
            .open_with_flags(
                temporary.clone(),
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
            )
            .await
            .map_err(|error| TransferFailure::Failed(format!("无法创建远程临时文件：{error}")))?;
        (temporary, remote_file, Default::default())
    };
    let mut point = runtime.resume.as_deref_mut().map(|state| {
        state.point.take().unwrap_or_else(|| {
            ResumePoint::new(
                PartialFile::Upload {
                    temporary: temporary.clone(),
                    target: remote_target.clone(),
                    modified: metadata.modified().ok(),
                },
                total_bytes,
            )
        })
    });
    let prepared = until_transfer_cancelled(runtime.cancelled, async {
        let transferred_bytes = copy_stream(
            &mut local_file,
            &mut remote_file,
            Some(total_bytes),
            runtime.progress,
            point
                .as_mut()
                .map(|point| CheckpointWriter::new(point, rolling, runtime.checkpoints)),
        )
        .await?;
        remote_file
            .close()
            .await
            .map_err(|error| TransferFailure::Failed(format!("远程文件写入未能完成：{error}")))?;
        ensure_transfer_size_matches(Some(total_bytes), transferred_bytes, "本地源文件")
            .map_err(TransferFailure::Failed)?;
        let latest = local_file
            .metadata()
            .await
            .map_err(|error| TransferFailure::Failed(format!("无法复核本地文件属性：{error}")))?;
        if latest.modified().ok() != metadata.modified().ok() {
            return Err(TransferFailure::Failed(
                "传输期间本地源文件已变化".to_owned(),
            ));
        }
        ensure_transfer_size_matches(Some(total_bytes), latest.len(), "本地源文件")
            .map_err(TransferFailure::Failed)?;
        if resumed {
            verify_remote_upload(sftp, &temporary, &mut local_file, transferred_bytes, true).await
        } else {
            check_remote_transfer_size(sftp, &temporary, transferred_bytes).await
        }
    })
    .await;
    let prepared = runtime.control.prepare_commit(prepared);
    if let Some(point) = point
        && point.save(&mut runtime.resume, &prepared, runtime.control)
    {
        return prepared;
    }
    let prepared = if let Err(error) = prepared {
        // 取消不能等待完整的大文件核对。超时或无法确认时保留路径供用户处理
        let check = verify_remote_upload(sftp, &temporary, &mut local_file, total_bytes, false);
        if !matches!(
            tokio::time::timeout(Duration::from_secs(3), check).await,
            Ok(Ok(()))
        ) {
            return Err(error.with_cleanup_error(format!("无法确认临时文件，未删除：{temporary}")));
        }
        Err(error)
    } else {
        Ok(())
    };
    finish_remote_transfer(
        sftp,
        &temporary,
        &remote_target,
        existing,
        overwrite,
        prepared,
    )
    .await
}

async fn copy_remote_file(
    sftp: &SftpSession,
    source_path: &str,
    target_path: &str,
    overwrite: bool,
    runtime: &mut TransferRuntime<'_>,
) -> std::result::Result<(), TransferFailure> {
    let (remote_source, total_bytes) = until_transfer_cancelled(runtime.cancelled, async {
        let (source_directory, source_name) = resolve_remote_target(sftp, source_path).await?;
        let remote_source = join_remote_path(&source_directory, &source_name);
        let source_metadata = remote_metadata(sftp, &remote_source)
            .await?
            .ok_or_else(|| TransferFailure::Failed("远程复制源文件不存在".to_owned()))?;
        if source_metadata.file_type() != SftpFileType::File {
            return Err(TransferFailure::Failed(
                "只支持复制普通文件，符号链接和特殊文件不支持".to_owned(),
            ));
        }
        let total_bytes = source_metadata.size;
        Ok((remote_source, total_bytes))
    })
    .await?;
    let (mut remote_source_file, target_directory, remote_target, existing) =
        until_transfer_cancelled(runtime.cancelled, async {
            let (target_directory, target_name) = resolve_remote_target(sftp, target_path).await?;
            let remote_target = join_remote_path(&target_directory, &target_name);
            if remote_source == remote_target {
                return Err(TransferFailure::Failed("源文件与目标文件相同".to_owned()));
            }
            let existing = remote_metadata(sftp, &remote_target).await?;
            ensure_remote_target_is_file(existing.as_ref(), overwrite, &remote_target)?;
            let remote_source_file = sftp
                .open(&remote_source)
                .await
                .map_err(|error| TransferFailure::Failed(format!("无法打开远程源文件：{error}")))?;
            Ok((
                remote_source_file,
                target_directory,
                remote_target,
                existing,
            ))
        })
        .await?;
    let temporary = unique_remote_path(&target_directory);
    let mut remote_target_file = sftp
        .open_with_flags(
            temporary.clone(),
            OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
        )
        .await
        .map_err(|error| TransferFailure::Failed(format!("无法创建远程临时文件：{error}")))?;
    let prepared = until_transfer_cancelled(runtime.cancelled, async {
        let transferred_bytes = copy_stream(
            &mut remote_source_file,
            &mut remote_target_file,
            total_bytes,
            runtime.progress,
            None,
        )
        .await?;
        remote_source_file
            .close()
            .await
            .map_err(|error| TransferFailure::Failed(format!("远程源文件读取未能完成：{error}")))?;
        remote_target_file.close().await.map_err(|error| {
            TransferFailure::Failed(format!("远程复制目标写入未能完成：{error}"))
        })?;
        ensure_transfer_size_matches(total_bytes, transferred_bytes, "远程源文件")
            .map_err(TransferFailure::Failed)?;
        let current_source = remote_metadata(sftp, &remote_source).await?;
        if current_source.as_ref().is_none_or(|metadata| {
            metadata.file_type() != SftpFileType::File || metadata.size != total_bytes
        }) {
            return Err(TransferFailure::Failed(
                "复制期间远程源文件发生变化，目标文件未保存".to_owned(),
            ));
        }
        check_remote_transfer_size(sftp, &temporary, transferred_bytes).await
    })
    .await;
    finish_remote_transfer(
        sftp,
        &temporary,
        &remote_target,
        existing,
        overwrite,
        runtime.control.prepare_commit(prepared),
    )
    .await
}

async fn download_file(
    sftp: &SftpSession,
    remote_path: &str,
    local_target: &Path,
    overwrite: bool,
    runtime: &mut TransferRuntime<'_>,
) -> std::result::Result<(), TransferFailure> {
    let (mut remote_file, remote_source, total_bytes, modified, existing) =
        until_transfer_cancelled(runtime.cancelled, async {
            let (remote_directory, remote_name) = resolve_remote_target(sftp, remote_path).await?;
            let remote_source = join_remote_path(&remote_directory, &remote_name);
            let remote_metadata = sftp
                .symlink_metadata(&remote_source)
                .await
                .map_err(|error| {
                    TransferFailure::Failed(format!("无法读取远程文件属性：{error}"))
                })?;
            if remote_metadata.file_type() != SftpFileType::File {
                return Err(TransferFailure::Failed(
                    "只能下载普通文件，符号链接和特殊文件不支持".to_owned(),
                ));
            }
            let total_bytes = remote_metadata.size;
            let existing = local_metadata(local_target).await?;
            ensure_local_target_is_file(existing.as_ref(), overwrite, local_target)?;
            let remote_file = sftp
                .open(&remote_source)
                .await
                .map_err(|error| TransferFailure::Failed(format!("无法打开远程文件：{error}")))?;
            Ok((
                remote_file,
                remote_source,
                total_bytes,
                remote_metadata.mtime,
                existing,
            ))
        })
        .await?;
    let saved = runtime.resume.as_deref_mut().and_then(|r| r.point.as_ref());
    let (temporary, mut local_file, rolling) = if let Some(point) = saved {
        until_transfer_cancelled(
            runtime.cancelled,
            point.reopen_download(
                &remote_source,
                local_target,
                total_bytes,
                modified,
                &mut remote_file,
            ),
        )
        .await?
    } else {
        let temporary = unique_local_path(local_target, "part");
        let local_file = async_fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .await
            .map_err(|error| TransferFailure::Failed(format!("无法创建本地临时文件：{error}")))?;
        (temporary, local_file, Default::default())
    };
    let mut point = if let (Some(state), Some(total)) = (runtime.resume.as_deref_mut(), total_bytes)
    {
        if let Some(saved) = state.point.take() {
            Some(saved)
        } else {
            local_file_identity(&local_file).await.map(|identity| {
                ResumePoint::new(
                    PartialFile::Download {
                        temporary: temporary.clone(),
                        identity,
                        source: remote_source.clone(),
                        modified,
                    },
                    total,
                )
            })
        }
    } else {
        None
    };
    let prepared = until_transfer_cancelled(runtime.cancelled, async {
        let transferred_bytes = copy_stream(
            &mut remote_file,
            &mut local_file,
            total_bytes,
            runtime.progress,
            point
                .as_mut()
                .map(|point| CheckpointWriter::new(point, rolling, runtime.checkpoints)),
        )
        .await?;
        remote_file
            .close()
            .await
            .map_err(|error| TransferFailure::Failed(format!("远程文件读取未能完成：{error}")))?;
        ensure_transfer_size_matches(total_bytes, transferred_bytes, "远程源文件")
            .map_err(TransferFailure::Failed)?;
        if point.is_some() {
            let latest = sftp
                .symlink_metadata(&remote_source)
                .await
                .map_err(|error| TransferFailure::Failed(format!("无法复核远程源文件：{error}")))?;
            if latest.file_type() != SftpFileType::File
                || latest.size != total_bytes
                || latest.mtime != modified
            {
                return Err(TransferFailure::Failed(
                    "传输期间远程源文件已变化".to_owned(),
                ));
            }
        }
        local_file
            .sync_all()
            .await
            .map_err(|error| TransferFailure::Failed(format!("本地文件写入未能完成：{error}")))?;
        let temporary_size = local_file
            .metadata()
            .await
            .map_err(|error| TransferFailure::Failed(format!("无法复核本地临时文件属性：{error}")))?
            .len();
        ensure_transfer_size_matches(Some(transferred_bytes), temporary_size, "本地临时文件")
            .map_err(TransferFailure::Failed)
    })
    .await;
    // 长时间传输期间同名文件可能被同步工具替换，始终以实际写入的打开句柄为准
    if !current_local_partial(&local_file, &temporary).await {
        return Err(TransferFailure::Failed(format!(
            "本地临时文件已变化，未保存或删除：{}",
            temporary.display()
        )));
    }
    let prepared = runtime.control.prepare_commit(prepared);
    if let Some(point) = point
        && point.save(&mut runtime.resume, &prepared, runtime.control)
    {
        return prepared;
    }
    let error = match prepared {
        Ok(()) => {
            return commit_local_file(&local_file, &temporary, local_target, existing, overwrite)
                .await;
        }
        Err(error) => error,
    };
    if let Err(cleanup) = remove_local_partial(&local_file, &temporary).await
        && cleanup.kind() != std::io::ErrorKind::NotFound
    {
        return Err(error.with_cleanup_error(format!(
            "本地临时文件未能清理：{}（{cleanup}）",
            temporary.display()
        )));
    }
    Err(error)
}

async fn copy_stream<R, W>(
    reader: &mut R,
    writer: &mut W,
    total_bytes: Option<u64>,
    progress: &mpsc::Sender<SftpTransferProgress>,
    mut checkpoint: Option<CheckpointWriter<'_>>,
) -> std::result::Result<u64, TransferFailure>
where
    R: AsyncRead + Unpin,
    W: resume::CheckpointTarget,
{
    let mut buffer = vec![0u8; 64 * 1024];
    let mut transferred_bytes = checkpoint.as_ref().map_or(0, CheckpointWriter::offset);
    loop {
        progress
            .send(SftpTransferProgress {
                transferred_bytes,
                total_bytes,
            })
            .await
            .map_err(|_| {
                // 失去界面反馈不代表用户同意删除已写入的数据
                if checkpoint
                    .as_ref()
                    .is_some_and(|writer| writer.offset() > 0)
                {
                    TransferFailure::Failed("进度窗口已关闭，传输已中断。".to_owned())
                } else {
                    TransferFailure::Cancelled
                }
            })?;
        let read = reader
            .read(&mut buffer)
            .await
            .map_err(|error| TransferFailure::Failed(format!("读取传输数据失败：{error}")))?;
        if read == 0 {
            break;
        }
        writer
            .write_all(&buffer[..read])
            .await
            .map_err(|error| TransferFailure::Failed(format!("写入传输数据失败：{error}")))?;
        transferred_bytes = transferred_bytes.saturating_add(read as u64);
        if let Some(checkpoint) = &mut checkpoint {
            checkpoint
                .written(writer, &buffer[..read], transferred_bytes)
                .await?;
        }
    }
    writer
        .flush()
        .await
        .map_err(|error| TransferFailure::Failed(format!("刷新传输数据失败：{error}")))?;
    Ok(transferred_bytes)
}

fn ensure_transfer_size_matches(
    expected_bytes: Option<u64>,
    actual_bytes: u64,
    description: &str,
) -> std::result::Result<(), String> {
    if let Some(expected_bytes) = expected_bytes
        && expected_bytes != actual_bytes
    {
        return Err(format!(
            "{description}在传输期间大小发生变化：预期 {expected_bytes} 字节，实际 {actual_bytes} 字节"
        ));
    }
    Ok(())
}

async fn prepare_local_source(path: &Path) -> Result<(PathBuf, async_fs::File), String> {
    if !path.is_absolute() {
        return Err("本地上传文件路径必须是绝对路径".to_owned());
    }
    let metadata = async_fs::symlink_metadata(path)
        .await
        .map_err(|error| format!("无法读取本地文件属性：{error}"))?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err("上传源必须是普通文件，不能是目录或符号链接".to_owned());
    }
    let canonical_path = async_fs::canonicalize(path)
        .await
        .map_err(|error| format!("无法解析本地文件路径：{error}"))?;
    let source = async_fs::File::open(&canonical_path)
        .await
        .map_err(|error| format!("无法打开本地上传文件：{error}"))?;
    let resolved_path = async_fs::canonicalize(path)
        .await
        .map_err(|error| format!("无法复核本地上传文件路径：{error}"))?;
    let current_metadata = async_fs::symlink_metadata(path)
        .await
        .map_err(|error| format!("无法复核本地上传文件属性：{error}"))?;
    if resolved_path != canonical_path
        || !same_file_identity(&source, &resolved_path, &current_metadata).await
    {
        return Err("上传源在授权检查期间发生变化，请重新选择文件".to_owned());
    }
    Ok((canonical_path, source))
}

async fn prepare_local_destination(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() {
        return Err("本地下载文件路径必须是绝对路径".to_owned());
    }
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| "本地下载目标文件名无效".to_owned())?;
    validate_file_name(file_name)?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or_else(|| "本地下载目标必须位于现有文件夹中".to_owned())?;
    let canonical_parent = async_fs::canonicalize(parent)
        .await
        .map_err(|error| format!("无法解析本地下载文件夹：{error}"))?;
    let metadata = async_fs::metadata(&canonical_parent)
        .await
        .map_err(|error| format!("无法读取本地下载文件夹属性：{error}"))?;
    if !metadata.is_dir() {
        return Err("本地下载目标的父路径不是文件夹".to_owned());
    }
    Ok(canonical_parent.join(file_name))
}

fn validate_remote_path(path: &str) -> Result<(), String> {
    if path.is_empty() || path.len() > 4096 || path.chars().any(char::is_control) {
        return Err("远程路径无效".to_owned());
    }
    Ok(())
}

async fn same_file_identity(
    source: &async_fs::File,
    current_path: &Path,
    current_metadata: &std::fs::Metadata,
) -> bool {
    if !current_metadata.is_file() || current_metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;

        let Ok(source_metadata) = source.metadata().await else {
            return false;
        };
        source_metadata.dev() == current_metadata.dev()
            && source_metadata.ino() == current_metadata.ino()
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;

        let Ok(current_file) = async_fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(current_path)
            .await
        else {
            return false;
        };
        local_file_identity(source)
            .await
            .is_some_and(|left| windows_file_identity(&current_file) == Some(left))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (source, current_path, current_metadata);
        false
    }
}

async fn local_file_identity(file: &async_fs::File) -> Option<(u64, u64)> {
    #[cfg(windows)]
    {
        windows_file_identity(file)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata().await.ok()?;
        Some((metadata.dev(), metadata.ino()))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = file;
        None
    }
}

#[cfg(windows)]
fn windows_file_identity(file: &async_fs::File) -> Option<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    let succeeded = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) };
    (succeeded != 0).then_some((
        u64::from(information.dwVolumeSerialNumber),
        (u64::from(information.nFileIndexHigh) << 32) | u64::from(information.nFileIndexLow),
    ))
}

pub fn normalize_mcp_remote_path(path: &str) -> Result<String, String> {
    if path.len() > 4096
        || !path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
    {
        return Err("MCP 路径必须是有效的 Linux 绝对路径".to_owned());
    }

    let components = path
        .split('/')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    if components.is_empty() || components.iter().any(|part| matches!(*part, "." | "..")) {
        return Err("MCP 路径不能是根目录，也不能包含相对路径段".to_owned());
    }
    if is_sensitive_mcp_read_path(&components) {
        return Err("MCP 路径不能指向敏感系统目录或凭据文件".to_owned());
    }

    Ok(format!("/{}", components.join("/")))
}

/// 校验 MCP 只读访问使用的 Linux 绝对路径并允许浏览根目录
pub fn normalize_mcp_read_path(path: &str) -> Result<String, String> {
    if path == "/" {
        return Ok("/".to_owned());
    }
    normalize_mcp_remote_path(path)
}

/// 校验并规范化 MCP 受控写入使用的 Linux 路径
pub fn normalize_mcp_write_path(path: &str) -> Result<String, String> {
    let normalized_path = normalize_mcp_remote_path(path)?;
    let components = normalized_path
        .split('/')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    let first_component = normalized_path.split('/').nth(1).unwrap_or_default();
    if is_sensitive_mcp_write_path(&components)
        || matches!(
            first_component,
            "etc" | "bin" | "boot" | "lib" | "lib64" | "opt" | "sbin" | "usr"
        )
        || remote_path_is_within(&normalized_path, "/var/spool/cron")
        || remote_path_is_within(&normalized_path, "/var/lib/systemd")
    {
        return Err("MCP 受控写入不能指向敏感配置、自动执行或服务目录".to_owned());
    }
    Ok(normalized_path)
}

fn is_sensitive_mcp_write_path(components: &[&str]) -> bool {
    components.iter().any(|component| {
        matches!(
            component.to_ascii_lowercase().as_str(),
            ".bashrc"
                | ".bash_profile"
                | ".bash_login"
                | ".bash_logout"
                | ".profile"
                | ".zshenv"
                | ".zprofile"
                | ".zshrc"
                | ".zlogin"
                | ".zlogout"
                | ".kshrc"
                | ".cshrc"
                | ".tcshrc"
                | ".login"
                | ".logout"
                | ".xinitrc"
                | ".xprofile"
                | ".xsession"
                | ".xsessionrc"
                | ".git"
                | ".hg"
                | ".bzr"
        )
    }) || components.windows(2).any(|pair| {
        pair[0].eq_ignore_ascii_case(".config")
            && matches!(
                pair[1].to_ascii_lowercase().as_str(),
                "fish" | "systemd" | "autostart" | "environment.d"
            )
    }) || components.windows(3).any(|parts| {
        parts[0].eq_ignore_ascii_case(".local")
            && matches!(parts[1].to_ascii_lowercase().as_str(), "share" | "lib")
            && parts[2].eq_ignore_ascii_case("systemd")
    })
}

fn is_sensitive_mcp_read_path(components: &[&str]) -> bool {
    matches!(
        components.first().copied(),
        Some("root" | "proc" | "sys" | "dev")
    ) || components.iter().any(|component| {
        let component = *component;
        let lowercase_component = component.to_ascii_lowercase();
        lowercase_component == ".env"
            || lowercase_component.starts_with(".env.")
            || lowercase_component.starts_with(".env-")
            || matches!(
                component,
                ".ssh"
                    | ".gnupg"
                    | ".aws"
                    | ".azure"
                    | ".docker"
                    | ".kube"
                    | ".netrc"
                    | ".npmrc"
                    | ".pypirc"
                    | ".git-credentials"
                    | ".bash_history"
                    | ".zsh_history"
                    | ".lesshst"
                    | "id_rsa"
                    | "id_ed25519"
                    | "id_ecdsa"
                    | "id_xmss"
                    | "id_dsa"
                    | "authorized_keys"
                    | "known_hosts"
            )
    }) || components.windows(2).any(|pair| {
        (pair[0] == "etc"
            && matches!(
                pair[1],
                "shadow" | "gshadow" | "sudoers" | "sudoers.d" | "ssh"
            ))
            || (pair[0] == "run" && pair[1] == "secrets")
    })
}

fn validate_file_name(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.len() > 255
        || name.chars().any(|character| {
            character <= '\u{001f}'
                || matches!(
                    character,
                    '/' | '\\' | '\0' | '<' | '>' | ':' | '"' | '|' | '?' | '*'
                )
        })
        || name.ends_with([' ', '.'])
        || is_windows_device_name(name)
    {
        return Err("文件名无效或无法在 Windows 上保存".to_owned());
    }
    Ok(())
}

fn is_windows_device_name(name: &str) -> bool {
    let basename = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    matches!(basename.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|prefix| {
            basename.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(suffix, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
            })
        })
}

async fn resolve_remote_target(
    sftp: &SftpSession,
    path: &str,
) -> std::result::Result<(String, String), TransferFailure> {
    validate_remote_path(path).map_err(TransferFailure::Failed)?;
    let trimmed = path.trim_end_matches('/');
    let (parent, name) = match trimmed.rsplit_once('/') {
        Some(("", name)) => ("/", name),
        Some((parent, name)) => (parent, name),
        None => (".", trimmed),
    };
    validate_file_name(name).map_err(TransferFailure::Failed)?;
    let canonical_parent = sftp
        .canonicalize(parent)
        .await
        .map_err(|error| TransferFailure::Failed(format!("无法解析远程文件夹：{error}")))?;
    let metadata = sftp
        .metadata(&canonical_parent)
        .await
        .map_err(|error| TransferFailure::Failed(format!("无法读取远程文件夹属性：{error}")))?;
    if metadata.file_type() != SftpFileType::Dir {
        return Err(TransferFailure::Failed("远程目标路径不是文件夹".to_owned()));
    }
    Ok((canonical_parent, name.to_owned()))
}

fn join_remote_path(directory: &str, name: &str) -> String {
    if directory == "/" {
        format!("/{name}")
    } else {
        format!("{}/{name}", directory.trim_end_matches('/'))
    }
}

async fn remote_metadata(
    sftp: &SftpSession,
    path: &str,
) -> std::result::Result<Option<russh_sftp::client::fs::Metadata>, TransferFailure> {
    match sftp.symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(SftpClientError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
            Ok(None)
        }
        Err(error) => Err(TransferFailure::Failed(format!(
            "无法读取远程目标属性：{error}"
        ))),
    }
}

fn ensure_remote_target_is_file(
    existing: Option<&russh_sftp::client::fs::Metadata>,
    overwrite: bool,
    path: &str,
) -> std::result::Result<(), TransferFailure> {
    let Some(metadata) = existing else {
        return Ok(());
    };
    if !overwrite {
        return Err(TransferFailure::DestinationExists(path.to_owned()));
    }
    if metadata.file_type() == SftpFileType::Dir || metadata.file_type() == SftpFileType::Other {
        return Err(TransferFailure::Failed(
            "远程目标是目录或特殊文件，拒绝覆盖".to_owned(),
        ));
    }
    Ok(())
}

async fn commit_remote_file(
    sftp: &SftpSession,
    temporary: &str,
    target: &str,
    existing: Option<russh_sftp::client::fs::Metadata>,
    overwrite: bool,
) -> std::result::Result<(), TransferFailure> {
    // SFTP rename 可能替换目标，无覆盖时用硬链接原子占位
    if existing.is_none() && !overwrite {
        match sftp.hardlink(temporary, target).await {
            Ok(true) => {
                if let Err(error) = sftp.remove_file(temporary).await {
                    return Err(TransferFailure::Failed(format!(
                        "远程文件已保存，但临时文件无法清理：{temporary}（{error}）"
                    )));
                }
                return Ok(());
            }
            Ok(false) => {
                let cleanup_error = sftp.remove_file(temporary).await.err();
                let cleanup_message = cleanup_error.map_or_else(String::new, |error| {
                    format!("；临时文件清理失败：{temporary}（{error}）")
                });
                return Err(TransferFailure::Failed(format!(
                    "SFTP 服务器未提供安全的远程防覆盖提交能力{cleanup_message}"
                )));
            }
            Err(error) => {
                let cleanup_error = sftp.remove_file(temporary).await.err();
                let cleanup_message = cleanup_error.as_ref().map_or_else(String::new, |error| {
                    format!("；临时文件清理失败：{temporary}（{error}）")
                });
                return match remote_metadata(sftp, target).await {
                    Ok(Some(_)) if cleanup_error.is_none() => {
                        Err(TransferFailure::DestinationExists(target.to_owned()))
                    }
                    Ok(Some(_)) => Err(TransferFailure::Failed(format!(
                        "远程目标已存在且未覆盖：{target}{cleanup_message}"
                    ))),
                    Ok(None) => Err(TransferFailure::Failed(format!(
                        "无法以防覆盖方式保存远程文件：{error}{cleanup_message}"
                    ))),
                    Err(metadata_error) => Err(TransferFailure::Failed(format!(
                        "无法以防覆盖方式保存远程文件：{error}；无法检查目标状态：{metadata_error:?}{cleanup_message}"
                    ))),
                };
            }
        }
    }

    let backup = if existing.is_some() {
        if !overwrite {
            let _ = sftp.remove_file(temporary).await;
            return Err(TransferFailure::DestinationExists(target.to_owned()));
        }
        let parent =
            target.rsplit_once('/').map_or(
                ".",
                |(parent, _)| {
                    if parent.is_empty() { "/" } else { parent }
                },
            );
        let backup = unique_remote_path(parent);
        if let Err(error) = sftp.rename(target, &backup).await {
            let _ = sftp.remove_file(temporary).await;
            return Err(TransferFailure::Failed(format!(
                "无法暂存原远程文件：{error}"
            )));
        }
        Some(backup)
    } else {
        None
    };

    if let Err(error) = sftp.rename(temporary, target).await {
        let restore_error = if let Some(backup) = &backup {
            sftp.rename(backup, target).await.err()
        } else {
            None
        };
        let _ = sftp.remove_file(temporary).await;
        let restore_message = match (&backup, restore_error) {
            (Some(backup), Some(restore_error)) => {
                format!("；恢复旧文件失败，旧文件仍保存在 {backup}：{restore_error}")
            }
            _ => String::new(),
        };
        return Err(TransferFailure::Failed(format!(
            "无法保存远程文件：{error}{restore_message}"
        )));
    }
    if let Some(backup) = backup
        && let Err(error) = sftp.remove_file(&backup).await
    {
        return Err(TransferFailure::Failed(format!(
            "远程新文件已保存，但旧文件暂存副本无法清理：{backup}（{error}）"
        )));
    }
    Ok(())
}

async fn local_metadata(
    path: &Path,
) -> std::result::Result<Option<std::fs::Metadata>, TransferFailure> {
    match async_fs::symlink_metadata(path).await {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(TransferFailure::Failed(format!(
            "无法读取本地目标属性：{error}"
        ))),
    }
}

fn ensure_local_target_is_file(
    existing: Option<&std::fs::Metadata>,
    overwrite: bool,
    path: &Path,
) -> std::result::Result<(), TransferFailure> {
    let Some(metadata) = existing else {
        return Ok(());
    };
    if !overwrite {
        return Err(TransferFailure::DestinationExists(
            path.to_string_lossy().into_owned(),
        ));
    }
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return Err(TransferFailure::Failed(
            "本地目标是目录或符号链接，拒绝覆盖".to_owned(),
        ));
    }
    Ok(())
}

async fn current_local_partial(file: &async_fs::File, path: &Path) -> bool {
    let Ok(metadata) = async_fs::symlink_metadata(path).await else {
        return false;
    };
    same_file_identity(file, path, &metadata).await
}

async fn remove_local_partial(file: &async_fs::File, path: &Path) -> std::io::Result<()> {
    if !current_local_partial(file, path).await {
        return Err(std::io::Error::other("本地临时文件已变化，未删除"));
    }
    async_fs::remove_file(path).await
}

async fn commit_local_file(
    file: &async_fs::File,
    temporary: &Path,
    target: &Path,
    existing: Option<std::fs::Metadata>,
    overwrite: bool,
) -> std::result::Result<(), TransferFailure> {
    if !current_local_partial(file, temporary).await {
        return Err(TransferFailure::Failed(
            "本地临时文件已变化，未保存".to_owned(),
        ));
    }
    if existing.is_none() {
        return match move_local_file_without_replacing(temporary, target) {
            Ok(()) => Ok(()),
            Err(error) => {
                let target_exists = local_metadata(target).await?.is_some();
                let _ = remove_local_partial(file, temporary).await;
                if error.kind() == std::io::ErrorKind::AlreadyExists || target_exists {
                    Err(TransferFailure::DestinationExists(
                        target.to_string_lossy().into_owned(),
                    ))
                } else {
                    Err(TransferFailure::Failed(format!(
                        "无法安全保存本地文件：{error}"
                    )))
                }
            }
        };
    }

    let backup = if existing.is_some() {
        if !overwrite {
            let _ = remove_local_partial(file, temporary).await;
            return Err(TransferFailure::DestinationExists(
                target.to_string_lossy().into_owned(),
            ));
        }
        let backup = unique_local_path(target, "backup");
        if let Err(error) = async_fs::rename(target, &backup).await {
            let _ = remove_local_partial(file, temporary).await;
            return Err(TransferFailure::Failed(format!(
                "无法暂存原本地文件：{error}"
            )));
        }
        Some(backup)
    } else {
        None
    };

    // 暂存原目标也是一次异步文件操作，完成后再确认要发布的仍是本次写入的文件
    let moved = if current_local_partial(file, temporary).await {
        async_fs::rename(temporary, target).await
    } else {
        Err(std::io::Error::other("本地临时文件已变化"))
    };
    if let Err(error) = moved {
        let restore_error = if let Some(backup) = &backup {
            async_fs::rename(backup, target).await.err()
        } else {
            None
        };
        let _ = remove_local_partial(file, temporary).await;
        let restore_message = match (&backup, restore_error) {
            (Some(backup), Some(restore_error)) => {
                format!(
                    "；恢复旧文件失败，旧文件仍保存在 {}：{restore_error}",
                    backup.display()
                )
            }
            _ => String::new(),
        };
        return Err(TransferFailure::Failed(format!(
            "无法保存本地文件：{error}{restore_message}"
        )));
    }
    if let Some(backup) = backup
        && let Err(error) = async_fs::remove_file(&backup).await
    {
        return Err(TransferFailure::Failed(format!(
            "本地新文件已保存，但旧文件暂存副本无法清理：{}（{error}）",
            backup.display()
        )));
    }
    Ok(())
}

// 下载开始时不存在的目标可能在传输期间被创建，最终提交必须阻止静默替换
#[cfg(windows)]
fn move_local_file_without_replacing(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};

    let mut source_path: Vec<u16> = source.as_os_str().encode_wide().collect();
    let mut target_path: Vec<u16> = target.as_os_str().encode_wide().collect();
    if source_path.contains(&0) || target_path.contains(&0) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "本地文件路径包含 NUL 字符",
        ));
    }
    source_path.push(0);
    target_path.push(0);

    // SAFETY: 两个参数都指向以 NUL 结束且在调用期间有效的 UTF-16 路径
    let moved = unsafe {
        MoveFileExW(
            source_path.as_ptr(),
            target_path.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    };
    if moved == 0 {
        Err(std::io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn move_local_file_without_replacing(source: &Path, target: &Path) -> std::io::Result<()> {
    std::fs::hard_link(source, target)?;
    std::fs::remove_file(source)
}

static TRANSFER_TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn unique_remote_path(directory: &str) -> String {
    let token = transfer_temp_token();
    join_remote_path(directory, &format!(".termarc-{token}.tmp"))
}

fn unique_local_path(target: &Path, suffix: &str) -> PathBuf {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    parent.join(format!(".termarc-{}-{suffix}.tmp", transfer_temp_token()))
}

fn transfer_temp_token() -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let sequence = TRANSFER_TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{timestamp}-{sequence}", std::process::id())
}

/// 校验主机密钥并打开持续交互的远程 PTY
pub async fn open_terminal(
    request: TerminalOpenRequest<'_>,
) -> std::result::Result<(TerminalControl, TerminalOutput), TerminalOpenError> {
    let TerminalOpenRequest {
        hostname,
        port,
        username,
        authentication,
        confirmed_pins,
        timeout_duration,
        columns,
        rows,
    } = request;
    if !(2..=500).contains(&columns) || !(2..=300).contains(&rows) {
        return Err(TerminalOpenError::Failed("终端尺寸超出允许范围".to_owned()));
    }
    let (authentication, proxy_jumps) = split_authentication(authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| TerminalOpenError::Failed(error.to_string()))?;
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins,
        rejected_key: rejected_key.clone(),
    };

    let operation = async {
        let mut session = connect_transport(hostname, port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session.authenticate_password(username, password).await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session.authenticate_publickey(username, key).await?
            }
        };
        if !auth_result.success() {
            return Ok::<_, anyhow::Error>(None);
        }

        let mut channel = session.channel_open_session().await?;
        let mut startup_output = Vec::new();
        channel
            .request_pty(true, "xterm-256color", columns, rows, 0, 0, &[])
            .await
            .context("发送 SSH PTY 请求失败")?;
        wait_for_terminal_request_reply(&mut channel, "PTY", &mut startup_output).await?;
        channel
            .request_shell(true)
            .await
            .context("发送 SSH Shell 请求失败")?;
        wait_for_terminal_request_reply(&mut channel, "Shell", &mut startup_output).await?;
        let (reader, writer) = channel.split();
        Ok(Some((session, reader, writer, startup_output)))
    };

    let established = match tokio::time::timeout(timeout_duration, operation).await {
        Ok(Ok(Some(established))) => established,
        Ok(Ok(None)) => return Err(TerminalOpenError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                return Err(TerminalOpenError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                });
            }
            return Err(TerminalOpenError::Failed(error.to_string()));
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                return Err(TerminalOpenError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                });
            }
            return Err(TerminalOpenError::Failed(format!(
                "SSH 连接超时（{} 秒）",
                timeout_duration.as_secs()
            )));
        }
    };

    let (session, mut reader, writer, startup_output) = established;
    let session = Arc::new(AsyncMutex::new(session));
    let sftp_session = Arc::new(AsyncMutex::new(None::<Arc<SftpSession>>));
    let directory_cursors = Arc::new(AsyncMutex::new(HashMap::new()));
    let weak_directory_cursors = Arc::downgrade(&directory_cursors);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(REMOTE_DIRECTORY_CURSOR_IDLE_TIMEOUT / 2).await;
            let Some(cursors) = weak_directory_cursors.upgrade() else {
                break;
            };
            let mut active_cursors = cursors.lock().await;
            prune_remote_directory_cursors(&mut active_cursors);
        }
    });
    let (command_sender, mut commands) = mpsc::channel(64);
    let (output_sender, output_receiver) = mpsc::channel(32);
    if !startup_output.is_empty() {
        let _ = output_sender
            .send(TerminalOutputEvent::Data(startup_output))
            .await;
    }
    let task_session = session.clone();
    let task_sftp_session = sftp_session.clone();
    let task_directory_cursors = directory_cursors.clone();
    tokio::spawn(async move {
        let mut close_reason = None;
        let mut remote_exit_reason = None;
        let mut retryable = false;
        'session: loop {
            tokio::select! {
                message = reader.wait() => {
                    match message {
                        Some(ChannelMsg::Data { data }) | Some(ChannelMsg::ExtendedData { data, .. }) => {
                            let event = TerminalOutputEvent::Data(data.to_vec());
                            loop {
                                tokio::select! {
                                    permit = output_sender.reserve() => {
                                        match permit {
                                            Ok(permit) => permit.send(event),
                                            Err(_) => break 'session,
                                        }
                                        break;
                                    }
                                    command = commands.recv() => {
                                        match handle_terminal_command(command, &writer, &task_session).await {
                                            TerminalCommandResult::Continue => {}
                                            TerminalCommandResult::Close => break 'session,
                                            TerminalCommandResult::Failed(reason) => {
                                                retryable = true;
                                                close_reason = Some(reason);
                                                break 'session;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        Some(ChannelMsg::Eof | ChannelMsg::Close) => {
                            remote_exit_reason.get_or_insert_with(|| "远程 Shell 已关闭".to_owned());
                            break;
                        }
                        None => {
                            retryable = remote_exit_reason.is_none();
                            if retryable {
                                close_reason = Some("SSH 连接意外关闭".to_owned());
                            }
                            break;
                        }
                        Some(ChannelMsg::ExitStatus { exit_status }) => {
                            remote_exit_reason = Some(format!("远程 Shell 已退出（状态码 {exit_status}）"));
                        }
                        Some(ChannelMsg::ExitSignal { signal_name, .. }) => {
                            remote_exit_reason = Some(format!("远程 Shell 被信号中断：{signal_name:?}"));
                        }
                        _ => {}
                    }
                }
                command = commands.recv() => {
                    match handle_terminal_command(command, &writer, &task_session).await {
                        TerminalCommandResult::Continue => {}
                        TerminalCommandResult::Close => break,
                        TerminalCommandResult::Failed(reason) => {
                            retryable = true;
                            close_reason = Some(reason);
                            break;
                        }
                    }
                }
            }
        }
        if let Err(error) = writer.close().await {
            close_reason.get_or_insert_with(|| error.to_string());
        }
        if let Some(sftp) = task_sftp_session.lock().await.take() {
            let _ = sftp.close().await;
        }
        task_directory_cursors.lock().await.clear();
        let _ = task_session
            .lock()
            .await
            .disconnect(Disconnect::ByApplication, "terminal closed", "en")
            .await;
        let close_reason = remote_exit_reason.or(close_reason);
        let _ = output_sender
            .send(TerminalOutputEvent::Closed {
                reason: close_reason,
                retryable,
            })
            .await;
    });

    Ok((
        TerminalControl {
            sender: command_sender,
            sftp_session,
            directory_cursors,
        },
        TerminalOutput {
            receiver: output_receiver,
        },
    ))
}

async fn wait_for_terminal_request_reply(
    channel: &mut russh::Channel<russh::client::Msg>,
    request: &str,
    startup_output: &mut Vec<u8>,
) -> anyhow::Result<()> {
    const MAX_STARTUP_OUTPUT_BYTES: usize = 1024 * 1024;

    // russh 的请求方法只确认请求已发送，服务器回应从通道读取
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Success => return Ok(()),
            ChannelMsg::Failure => anyhow::bail!("远程服务器拒绝 {request} 请求"),
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                anyhow::ensure!(
                    startup_output.len() + data.len() <= MAX_STARTUP_OUTPUT_BYTES,
                    "服务器确认终端前发送了过多输出"
                );
                startup_output.extend_from_slice(&data);
            }
            ChannelMsg::Eof
            | ChannelMsg::Close
            | ChannelMsg::ExitStatus { .. }
            | ChannelMsg::ExitSignal { .. } => break,
            _ => {}
        }
    }
    anyhow::bail!("SSH 通道在服务器确认 {request} 请求前关闭")
}

/// 在 SSH 服务器上打开受主机密钥保护的本地 TCP 转发
pub async fn open_local_forward(
    request: LocalForwardOpenRequest<'_>,
) -> std::result::Result<(LocalForwardControl, std::net::SocketAddr), LocalForwardOpenError> {
    if request.remote_port == 0 || !valid_forward_target_host(request.remote_host) {
        return Err(LocalForwardOpenError::Failed(
            "本地转发的远程目标地址或端口无效".to_owned(),
        ));
    }

    let (listener, bind_address) = bind_forward_listener(request.local_port).await?;
    let session = connect_forward_session(ForwardSessionRequest {
        hostname: request.hostname,
        port: request.port,
        username: request.username,
        authentication: request.authentication,
        confirmed_pins: request.confirmed_pins,
        timeout_duration: request.timeout_duration,
    })
    .await?;
    Ok(spawn_local_forward(
        listener,
        bind_address,
        session,
        ForwardDestination::Fixed {
            host: request.remote_host.to_owned(),
            port: request.remote_port,
        },
        request.timeout_duration,
    ))
}

/// 在 SSH 服务器一侧解析并访问 SOCKS5 客户端指定的 TCP 目标
pub async fn open_dynamic_socks(
    request: DynamicSocksOpenRequest<'_>,
) -> std::result::Result<(LocalForwardControl, std::net::SocketAddr), LocalForwardOpenError> {
    let (listener, bind_address) = bind_forward_listener(request.local_port).await?;
    let session = connect_forward_session(ForwardSessionRequest {
        hostname: request.hostname,
        port: request.port,
        username: request.username,
        authentication: request.authentication,
        confirmed_pins: request.confirmed_pins,
        timeout_duration: request.timeout_duration,
    })
    .await?;
    Ok(spawn_local_forward(
        listener,
        bind_address,
        session,
        ForwardDestination::DynamicSocks,
        request.timeout_duration,
    ))
}

/// 由 SSH 服务器监听远程 TCP 端口并将连接转发到本机目标
pub async fn open_remote_forward(
    request: RemoteForwardOpenRequest<'_>,
) -> std::result::Result<(LocalForwardControl, u16), LocalForwardOpenError> {
    if request.remote_bind_address.is_empty()
        || request.remote_bind_address.len() > 253
        || !request.remote_bind_address.is_ascii()
        || request.remote_bind_address.chars().any(char::is_whitespace)
        || request.local_host.is_empty()
        || request.local_host.len() > 253
        || !request.local_host.is_ascii()
        || request.local_host.chars().any(char::is_whitespace)
        || request.local_port == 0
    {
        return Err(LocalForwardOpenError::Failed(
            "远程转发的监听地址或本机目标地址无效".to_owned(),
        ));
    }

    if !valid_remote_bind_address(request.remote_bind_address)
        || !valid_forward_target_host(request.local_host)
    {
        return Err(LocalForwardOpenError::Failed(
            "远程转发的监听地址或本机目标地址无效".to_owned(),
        ));
    }

    let target = Arc::new(RemoteForwardTarget {
        host: request.local_host.to_owned(),
        port: request.local_port,
        remote_bind_address: request.remote_bind_address.to_owned(),
        remote_port: AtomicU16::new(0),
        active: AtomicBool::new(false),
        permits: Arc::new(Semaphore::new(64)),
        timeout_duration: request.timeout_duration,
    });
    let rejected_key = Arc::new(Mutex::new(None));
    let confirmed_pins = request.confirmed_pins;
    let handler = RemoteForwardHandler {
        pinning: PinningHandler {
            confirmed_pins: confirmed_pins.clone(),
            rejected_key: rejected_key.clone(),
        },
        target: target.clone(),
    };
    let session = connect_authenticated_forward_session(
        ForwardSessionRequest {
            hostname: request.hostname,
            port: request.port,
            username: request.username,
            authentication: request.authentication,
            confirmed_pins,
            timeout_duration: request.timeout_duration,
        },
        handler,
        rejected_key,
    )
    .await?;

    let assigned_port = match tokio::time::timeout(
        request.timeout_duration,
        session.tcpip_forward(request.remote_bind_address, u32::from(request.remote_port)),
    )
    .await
    {
        Ok(Ok(port)) if (1..=u32::from(u16::MAX)).contains(&port) => port as u16,
        Ok(Ok(_)) => {
            let _ = session
                .disconnect(
                    Disconnect::ByApplication,
                    "invalid remote forward port",
                    "en",
                )
                .await;
            return Err(LocalForwardOpenError::Failed(
                "SSH 服务器返回了无效的远程监听端口".to_owned(),
            ));
        }
        Ok(Err(error)) => {
            let _ = session
                .disconnect(Disconnect::ByApplication, "remote forward denied", "en")
                .await;
            return Err(LocalForwardOpenError::Failed(format!(
                "SSH 服务器拒绝远程端口转发：{error}"
            )));
        }
        Err(_) => {
            let _ = session
                .disconnect(Disconnect::ByApplication, "remote forward timed out", "en")
                .await;
            return Err(LocalForwardOpenError::Failed(format!(
                "请求远程端口转发超时（{} 秒）",
                request.timeout_duration.as_secs()
            )));
        }
    };

    target.remote_port.store(assigned_port, Ordering::Release);
    target.active.store(true, Ordering::Release);
    let (cancellation, receiver) = watch::channel(false);
    let task = tokio::spawn(run_remote_forward(session, target, receiver));
    Ok((
        LocalForwardControl {
            cancellation,
            task: Some(task),
        },
        assigned_port,
    ))
}

async fn bind_forward_listener(
    local_port: u16,
) -> std::result::Result<(TcpListener, std::net::SocketAddr), LocalForwardOpenError> {
    let listener = TcpListener::bind(("127.0.0.1", local_port))
        .await
        .map_err(|error| LocalForwardOpenError::Failed(format!("无法绑定本地回环端口：{error}")))?;
    let bind_address = listener
        .local_addr()
        .map_err(|error| LocalForwardOpenError::Failed(format!("无法读取本地监听地址：{error}")))?;
    Ok((listener, bind_address))
}

struct ForwardSessionRequest<'a> {
    hostname: &'a str,
    port: u16,
    username: &'a str,
    authentication: Authentication,
    confirmed_pins: HashMap<String, String>,
    timeout_duration: Duration,
}

async fn connect_forward_session(
    request: ForwardSessionRequest<'_>,
) -> std::result::Result<ConnectedSession<PinningHandler>, LocalForwardOpenError> {
    let rejected_key = Arc::new(Mutex::new(None));
    let handler = PinningHandler {
        confirmed_pins: request.confirmed_pins.clone(),
        rejected_key: rejected_key.clone(),
    };
    connect_authenticated_forward_session(request, handler, rejected_key).await
}

async fn connect_authenticated_forward_session<H>(
    request: ForwardSessionRequest<'_>,
    handler: H,
    rejected_key: RejectedHostKey,
) -> std::result::Result<ConnectedSession<H>, LocalForwardOpenError>
where
    H: russh::client::Handler<Error = russh::Error> + Send + 'static,
{
    let (authentication, proxy_jumps) = split_authentication(request.authentication);
    let prepared_authentication = prepare_authentication(authentication)
        .map_err(|error| LocalForwardOpenError::Failed(error.to_string()))?;
    let operation = async {
        let mut session =
            connect_transport(request.hostname, request.port, handler, proxy_jumps).await?;
        let auth_result = match prepared_authentication {
            PreparedAuthentication::Password(password) => {
                session
                    .authenticate_password(request.username, password)
                    .await?
            }
            PreparedAuthentication::PrivateKey(key) => {
                session
                    .authenticate_publickey(request.username, key)
                    .await?
            }
        };
        if !auth_result.success() {
            return Ok::<_, anyhow::Error>(None);
        }
        Ok(Some(session))
    };

    match tokio::time::timeout(request.timeout_duration, operation).await {
        Ok(Ok(Some(session))) => Ok(session),
        Ok(Ok(None)) => Err(LocalForwardOpenError::AuthenticationRejected),
        Ok(Err(error)) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                return Err(LocalForwardOpenError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                });
            }
            Err(LocalForwardOpenError::Failed(error.to_string()))
        }
        Err(_) => {
            if let Some((observed, expected_fingerprint)) =
                rejected_key.lock().ok().and_then(|value| value.clone())
            {
                return Err(LocalForwardOpenError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                });
            }
            Err(LocalForwardOpenError::Failed(format!(
                "SSH 连接超时（{} 秒）",
                request.timeout_duration.as_secs()
            )))
        }
    }
}

fn spawn_local_forward(
    listener: TcpListener,
    bind_address: std::net::SocketAddr,
    session: ConnectedSession<PinningHandler>,
    destination: ForwardDestination,
    channel_timeout: Duration,
) -> (LocalForwardControl, std::net::SocketAddr) {
    let (cancellation, receiver) = watch::channel(false);
    let session = Arc::new(tokio::sync::Mutex::new(session));
    let task = tokio::spawn(run_local_forward(
        listener,
        session,
        destination,
        channel_timeout,
        receiver,
    ));
    (
        LocalForwardControl {
            cancellation,
            task: Some(task),
        },
        bind_address,
    )
}

#[derive(Clone)]
enum ForwardDestination {
    Fixed { host: String, port: u16 },
    DynamicSocks,
}

async fn run_local_forward(
    listener: TcpListener,
    session: Arc<tokio::sync::Mutex<ConnectedSession<PinningHandler>>>,
    destination: ForwardDestination,
    channel_timeout: Duration,
    mut cancellation: watch::Receiver<bool>,
) {
    const MAX_CONNECTIONS: usize = 64;
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    let mut relays = JoinSet::new();
    let mut health_check = tokio::time::interval(Duration::from_millis(500));
    health_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            changed = cancellation.changed() => {
                if changed.is_err() || *cancellation.borrow_and_update() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let Ok((stream, origin)) = accepted else {
                    break;
                };
                let Ok(permit) = permits.clone().try_acquire_owned() else {
                    continue;
                };
                let session = session.clone();
                let destination = destination.clone();
                relays.spawn(async move {
                    let _permit = permit;
                    match destination {
                        ForwardDestination::Fixed { host, port } => {
                            let channel = {
                                let session = session.lock().await;
                                tokio::time::timeout(
                                    channel_timeout,
                                    session.channel_open_direct_tcpip(
                                        host,
                                        u32::from(port),
                                        origin.ip().to_string(),
                                        u32::from(origin.port()),
                                    ),
                                )
                                .await
                                .context("打开 SSH 转发通道超时")?
                            }?;
                            relay_local_socket(stream, channel).await
                        }
                        ForwardDestination::DynamicSocks => {
                            relay_socks5_client(stream, origin, session, channel_timeout).await
                        }
                    }
                });
            }
            _ = health_check.tick() => {
                if session.lock().await.is_closed() {
                    break;
                }
            }
            Some(_) = relays.join_next(), if !relays.is_empty() => {}
        }
    }

    relays.abort_all();
    while relays.join_next().await.is_some() {}
    let _ = session
        .lock()
        .await
        .disconnect(Disconnect::ByApplication, "local forward stopped", "en")
        .await;
}

async fn run_remote_forward(
    session: ConnectedSession<RemoteForwardHandler>,
    target: Arc<RemoteForwardTarget>,
    mut cancellation: watch::Receiver<bool>,
) {
    let mut health_check = tokio::time::interval(Duration::from_millis(500));
    health_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            changed = cancellation.changed() => {
                if changed.is_err() || *cancellation.borrow_and_update() {
                    break;
                }
            }
            _ = health_check.tick() => {
                if session.is_closed() {
                    break;
                }
            }
        }
    }

    target.active.store(false, Ordering::Release);
    if !session.is_closed() {
        let _ = tokio::time::timeout(
            target.timeout_duration,
            session.cancel_tcpip_forward(
                target.remote_bind_address.clone(),
                u32::from(target.remote_port.load(Ordering::Acquire)),
            ),
        )
        .await;
        let _ = session
            .disconnect(Disconnect::ByApplication, "remote forward stopped", "en")
            .await;
    }
}

async fn relay_socks5_client(
    mut client: TcpStream,
    origin: std::net::SocketAddr,
    session: Arc<tokio::sync::Mutex<ConnectedSession<PinningHandler>>>,
    channel_timeout: Duration,
) -> Result<()> {
    let target =
        match tokio::time::timeout(channel_timeout, read_socks5_connect_request(&mut client)).await
        {
            Ok(Ok(Some(target))) => target,
            Ok(Ok(None)) => return Ok(()),
            Ok(Err(error)) => return Err(error),
            Err(_) => return Ok(()),
        };

    let channel = {
        let session = session.lock().await;
        tokio::time::timeout(
            channel_timeout,
            session.channel_open_direct_tcpip(
                target.0,
                u32::from(target.1),
                origin.ip().to_string(),
                u32::from(origin.port()),
            ),
        )
        .await
    };
    let channel = match channel {
        Ok(Ok(channel)) => channel,
        _ => {
            write_socks5_reply(&mut client, 1).await?;
            return Ok(());
        }
    };

    write_socks5_reply(&mut client, 0).await?;
    relay_local_socket(client, channel).await
}

async fn read_socks5_connect_request(client: &mut TcpStream) -> Result<Option<(String, u16)>> {
    let mut greeting = [0_u8; 2];
    client.read_exact(&mut greeting).await?;
    if greeting[0] != 5 || greeting[1] == 0 {
        return Ok(None);
    }

    let mut methods = vec![0_u8; usize::from(greeting[1])];
    client.read_exact(&mut methods).await?;
    if !methods.contains(&0) {
        client.write_all(&[5, 0xff]).await?;
        return Ok(None);
    }
    client.write_all(&[5, 0]).await?;

    let mut request = [0_u8; 4];
    client.read_exact(&mut request).await?;
    if request[0] != 5 || request[2] != 0 {
        write_socks5_reply(client, 1).await?;
        return Ok(None);
    }
    if request[1] != 1 {
        write_socks5_reply(client, 7).await?;
        return Ok(None);
    }

    let host = match request[3] {
        1 => {
            let mut address = [0_u8; 4];
            client.read_exact(&mut address).await?;
            std::net::Ipv4Addr::from(address).to_string()
        }
        3 => {
            let mut length = [0_u8; 1];
            client.read_exact(&mut length).await?;
            let mut domain = vec![0_u8; usize::from(length[0])];
            client.read_exact(&mut domain).await?;
            let Ok(domain) = String::from_utf8(domain) else {
                write_socks5_reply(client, 4).await?;
                return Ok(None);
            };
            if !valid_socks5_domain(&domain) {
                write_socks5_reply(client, 4).await?;
                return Ok(None);
            }
            domain
        }
        4 => {
            let mut address = [0_u8; 16];
            client.read_exact(&mut address).await?;
            std::net::Ipv6Addr::from(address).to_string()
        }
        _ => {
            write_socks5_reply(client, 8).await?;
            return Ok(None);
        }
    };
    let mut port = [0_u8; 2];
    client.read_exact(&mut port).await?;
    let port = u16::from_be_bytes(port);
    if port == 0 {
        write_socks5_reply(client, 1).await?;
        return Ok(None);
    }
    Ok(Some((host, port)))
}

fn valid_socks5_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.len() > 253 || !domain.is_ascii() {
        return false;
    }
    let domain = domain.strip_suffix('.').unwrap_or(domain);
    !domain.is_empty()
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        })
}

fn valid_forward_target_host(host: &str) -> bool {
    !host.is_empty()
        && host.len() <= 253
        && host.is_ascii()
        && host.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | ':' | '%' | '_')
        })
}

fn valid_remote_bind_address(address: &str) -> bool {
    address == "*" || address == "localhost" || address.parse::<std::net::IpAddr>().is_ok()
}

fn remote_forward_channel_matches_listener(
    bind_address: &str,
    bind_port: u16,
    connected_address: &str,
    connected_port: u32,
) -> bool {
    if bind_port == 0
        || connected_port != u32::from(bind_port)
        || connected_address.is_empty()
        || connected_address.len() > 253
        || !connected_address.is_ascii()
        || connected_address.chars().any(char::is_whitespace)
    {
        return false;
    }

    if connected_address == "localhost" {
        return bind_address == "localhost"
            || bind_address == "*"
            || bind_address
                .parse::<std::net::IpAddr>()
                .is_ok_and(|address| address.is_unspecified());
    }

    let Ok(connected_ip) = connected_address.parse::<std::net::IpAddr>() else {
        return false;
    };
    if bind_address == "*" || bind_address == "localhost" {
        return bind_address == "*" || connected_ip.is_loopback();
    }

    bind_address
        .parse::<std::net::IpAddr>()
        .is_ok_and(|bind_ip| bind_ip.is_unspecified() || bind_ip == connected_ip)
}

async fn write_socks5_reply(client: &mut TcpStream, status: u8) -> Result<()> {
    client
        .write_all(&[5, status, 0, 1, 0, 0, 0, 0, 0, 0])
        .await?;
    Ok(())
}

async fn relay_local_socket(
    mut local: TcpStream,
    channel: russh::Channel<russh::client::Msg>,
) -> Result<()> {
    let mut remote = channel.into_stream();
    copy_bidirectional(&mut local, &mut remote).await?;
    Ok(())
}

async fn handle_terminal_command(
    command: Option<TerminalCommand>,
    writer: &russh::ChannelWriteHalf<russh::client::Msg>,
    session: &Arc<AsyncMutex<ConnectedSession<PinningHandler>>>,
) -> TerminalCommandResult {
    match command {
        Some(TerminalCommand::Input(data)) => match writer.data_bytes(data).await {
            Ok(()) => TerminalCommandResult::Continue,
            Err(error) => TerminalCommandResult::Failed(error.to_string()),
        },
        Some(TerminalCommand::Resize { columns, rows }) => {
            match writer.window_change(columns, rows, 0, 0).await {
                Ok(()) => TerminalCommandResult::Continue,
                Err(error) => TerminalCommandResult::Failed(error.to_string()),
            }
        }
        Some(TerminalCommand::OpenSftpSession {
            timeout_duration,
            response,
        }) => {
            let result = match tokio::time::timeout(timeout_duration, async {
                let channel = {
                    let session = session.lock().await;
                    if session.is_closed() {
                        bail!("SSH 会话已关闭");
                    }
                    let channel = session.channel_open_session().await?;
                    channel
                        .request_subsystem(true, "sftp")
                        .await
                        .context("远程服务器拒绝 SFTP 子系统请求")?;
                    channel
                };
                let sftp = SftpSession::new(channel.into_stream())
                    .await
                    .context("无法初始化远程 SFTP 会话")?;
                sftp.set_timeout(timeout_duration.as_secs().max(1));
                Ok::<_, anyhow::Error>(Arc::new(sftp))
            })
            .await
            {
                Ok(Ok(sftp)) => Ok(sftp),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err(format!(
                    "建立远程 SFTP 会话超时（{} 秒）",
                    timeout_duration.as_secs()
                )),
            };
            let _ = response.send(result);
            TerminalCommandResult::Continue
        }
        Some(TerminalCommand::OpenRawSftpSession {
            timeout_duration,
            response,
        }) => {
            let result = match tokio::time::timeout(timeout_duration, async {
                let channel = {
                    let session = session.lock().await;
                    if session.is_closed() {
                        bail!("SSH 会话已关闭");
                    }
                    let channel = session.channel_open_session().await?;
                    channel
                        .request_subsystem(true, "sftp")
                        .await
                        .context("远程服务器拒绝 SFTP 子系统请求")?;
                    channel
                };
                let sftp = RawSftpSession::new(channel.into_stream());
                sftp.set_timeout(timeout_duration.as_secs().max(1));
                sftp.init().await.context("无法初始化远程 SFTP 会话")?;
                Ok::<_, anyhow::Error>(sftp)
            })
            .await
            {
                Ok(Ok(sftp)) => Ok(sftp),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err(format!(
                    "建立远程 SFTP 会话超时（{} 秒）",
                    timeout_duration.as_secs()
                )),
            };
            let _ = response.send(result);
            TerminalCommandResult::Continue
        }
        Some(TerminalCommand::ReadLinuxMetrics {
            timeout_duration,
            response,
        }) => {
            let session = session.clone();
            tokio::spawn(async move {
                let result = read_linux_metrics_on_terminal_session(&session, timeout_duration)
                    .await
                    .map_err(|error| error.to_string());
                let _ = response.send(result);
            });
            TerminalCommandResult::Continue
        }
        Some(TerminalCommand::Close) | None => TerminalCommandResult::Close,
    }
}

enum TerminalCommandResult {
    Continue,
    Close,
    Failed(String),
}

enum PreparedAuthentication {
    Password(String),
    PrivateKey(PrivateKeyWithHashAlg),
}

struct ConnectedSession<H: russh::client::Handler> {
    target: russh::client::Handle<H>,
    _proxy_sessions: Vec<russh::client::Handle<PinningHandler>>,
}

impl<H: russh::client::Handler> Deref for ConnectedSession<H> {
    type Target = russh::client::Handle<H>;

    fn deref(&self) -> &Self::Target {
        &self.target
    }
}

impl<H: russh::client::Handler> DerefMut for ConnectedSession<H> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.target
    }
}

fn split_authentication(authentication: Authentication) -> (Authentication, Vec<ProxyJumpHop>) {
    match authentication {
        Authentication::Routed {
            authentication,
            proxy_jumps,
        } => (*authentication, proxy_jumps),
        authentication => (authentication, Vec::new()),
    }
}

fn prepare_authentication(authentication: Authentication) -> Result<PreparedAuthentication> {
    match authentication {
        Authentication::Password(password) => Ok(PreparedAuthentication::Password(password)),
        Authentication::PrivateKey {
            contents,
            passphrase,
        } => Ok(PreparedAuthentication::PrivateKey(
            PrivateKeyWithHashAlg::new(
                Arc::new(
                    russh::keys::decode_secret_key(&contents, passphrase.as_deref())
                        .context("无法解析 SSH 私钥或私钥口令不正确")?,
                ),
                None,
            ),
        )),
        Authentication::Routed { .. } => {
            bail!("跳板机连接不能包含嵌套认证路由")
        }
    }
}

async fn authenticate_proxy_session(
    session: &mut russh::client::Handle<PinningHandler>,
    username: &str,
    authentication: Authentication,
) -> Result<bool> {
    let result = match prepare_authentication(authentication)? {
        PreparedAuthentication::Password(password) => {
            session.authenticate_password(username, password).await
        }
        PreparedAuthentication::PrivateKey(key) => {
            session.authenticate_publickey(username, key).await
        }
    }
    .map_err(anyhow::Error::from)?;
    Ok(result.success())
}

async fn connect_transport<H>(
    hostname: &str,
    port: u16,
    handler: H,
    proxy_jumps: Vec<ProxyJumpHop>,
) -> Result<ConnectedSession<H>>
where
    H: russh::client::Handler<Error = russh::Error> + Send + 'static,
{
    let config = Arc::new(russh::client::Config::default());
    let mut proxy_sessions: Vec<russh::client::Handle<PinningHandler>> =
        Vec::with_capacity(proxy_jumps.len());
    for jump in proxy_jumps {
        let rejected_key = Arc::new(Mutex::new(None));
        let jump_handler = PinningHandler {
            confirmed_pins: jump.confirmed_pins,
            rejected_key: rejected_key.clone(),
        };
        let attempt = async {
            let session = if let Some(previous) = proxy_sessions.last() {
                let channel = previous
                    .channel_open_direct_tcpip(
                        jump.hostname.clone(),
                        u32::from(jump.port),
                        "127.0.0.1",
                        0,
                    )
                    .await?;
                russh::client::connect_stream(config.clone(), channel.into_stream(), jump_handler)
                    .await?
            } else {
                russh::client::connect(
                    config.clone(),
                    (jump.hostname.as_str(), jump.port),
                    jump_handler,
                )
                .await?
            };
            Ok::<_, anyhow::Error>(session)
        }
        .await;
        let mut session = match attempt {
            Ok(session) => session,
            Err(error) => {
                if let Some((observed, expected)) =
                    rejected_key.lock().ok().and_then(|key| key.clone())
                {
                    let previous = expected
                        .map(|fingerprint| format!("（已确认指纹：{fingerprint}）"))
                        .unwrap_or_default();
                    bail!(
                        "跳板机「{}」的主机密钥未确认或已变化{}，当前指纹为 {}。请先直接连接该跳板机并核对指纹",
                        jump.name,
                        previous,
                        observed.fingerprint_sha256
                    );
                }
                return Err(error).with_context(|| format!("连接跳板机「{}」失败", jump.name));
            }
        };
        if !authenticate_proxy_session(&mut session, &jump.username, jump.authentication).await? {
            bail!("跳板机「{}」拒绝了认证信息", jump.name);
        }
        proxy_sessions.push(session);
    }

    let target = if let Some(previous) = proxy_sessions.last() {
        let channel = previous
            .channel_open_direct_tcpip(hostname.to_owned(), u32::from(port), "127.0.0.1", 0)
            .await
            .context("跳板机拒绝打开到目标服务器的隧道")?;
        russh::client::connect_stream(config, channel.into_stream(), handler)
            .await
            .context("通过跳板机建立目标 SSH 会话失败")?
    } else {
        russh::client::connect(config, (hostname, port), handler)
            .await
            .context("SSH 握手失败")?
    };
    Ok(ConnectedSession {
        target,
        _proxy_sessions: proxy_sessions,
    })
}

struct PinningHandler {
    confirmed_pins: HashMap<String, String>,
    rejected_key: RejectedHostKey,
}

struct RemoteForwardTarget {
    host: String,
    port: u16,
    remote_bind_address: String,
    remote_port: AtomicU16,
    active: AtomicBool,
    permits: Arc<Semaphore>,
    timeout_duration: Duration,
}

struct RemoteForwardHandler {
    pinning: PinningHandler,
    target: Arc<RemoteForwardTarget>,
}

impl russh::client::Handler for RemoteForwardHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        offered: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        self.pinning.check_server_key(offered).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: russh::Channel<russh::client::Msg>,
        connected_address: &str,
        connected_port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::client::ChannelOpenHandle,
        _session: &mut russh::client::Session,
    ) -> std::result::Result<(), Self::Error> {
        if !self.target.active.load(Ordering::Acquire)
            || !remote_forward_channel_matches_listener(
                &self.target.remote_bind_address,
                self.target.remote_port.load(Ordering::Acquire),
                connected_address,
                connected_port,
            )
        {
            reply
                .reject(russh::ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }

        let Ok(permit) = self.target.permits.clone().try_acquire_owned() else {
            reply
                .reject(russh::ChannelOpenFailure::ResourceShortage)
                .await;
            return Ok(());
        };
        let local = tokio::time::timeout(
            self.target.timeout_duration,
            TcpStream::connect((self.target.host.as_str(), self.target.port)),
        )
        .await;
        let local = match local {
            Ok(Ok(local)) if self.target.active.load(Ordering::Acquire) => local,
            _ => {
                reply.reject(russh::ChannelOpenFailure::ConnectFailed).await;
                return Ok(());
            }
        };

        reply.accept().await;
        tokio::spawn(async move {
            let _permit = permit;
            let mut local = local;
            let mut remote = channel.into_stream();
            let _ = copy_bidirectional(&mut local, &mut remote).await;
        });
        Ok(())
    }
}

type RejectedHostKey = Arc<Mutex<Option<(HostKeyObservation, Option<String>)>>>;

impl russh::client::Handler for PinningHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        offered: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let public_key = offered.public_key();
        let observation = HostKeyObservation {
            algorithm: public_key.algorithm().to_string(),
            fingerprint_sha256: ssh_sha256_fingerprint(&public_key),
        };
        // 新算法没有独立 pin 时仍与已知指纹比较，避免将算法变化显示为首次信任
        let expected = self
            .confirmed_pins
            .get(&observation.algorithm)
            .cloned()
            .or_else(|| self.confirmed_pins.values().min().cloned());
        if expected.as_deref() == Some(observation.fingerprint_sha256.as_str()) {
            return Ok(true);
        }

        if let Ok(mut rejected_key) = self.rejected_key.lock() {
            *rejected_key = Some((observation, expected));
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use rand::rng;
    use russh::keys::{Algorithm, PrivateKey};

    use super::*;

    #[test]
    fn remote_text_preview_page_bounds_keep_pages_within_the_preview_limit() {
        let max_bytes = REMOTE_TEXT_FILE_MAX_BYTES as u64;
        let stride = REMOTE_TEXT_PREVIEW_PAGE_STRIDE as u64;

        assert_eq!(remote_text_preview_page_bounds(0, 1).unwrap(), (0, 0, 1));
        assert_eq!(
            remote_text_preview_page_bounds(max_bytes, 1).unwrap(),
            (0, max_bytes, 1)
        );
        assert_eq!(
            remote_text_preview_page_bounds(max_bytes + 1, 1).unwrap(),
            (0, stride, 2)
        );
        assert_eq!(
            remote_text_preview_page_bounds(max_bytes + 1, 2).unwrap(),
            (stride, max_bytes + 1, 2)
        );
        assert!(remote_text_preview_page_bounds(max_bytes, 0).is_err());
        assert!(remote_text_preview_page_bounds(max_bytes, 2).is_err());
    }

    #[test]
    fn utf8_page_boundary_moves_to_the_character_start() {
        assert_eq!(align_utf8_boundary_before("aéz".as_bytes(), 2), 1);
        assert_eq!(align_utf8_boundary_before("ab😀c".as_bytes(), 5), 2);
        assert_eq!(align_utf8_boundary_before("ab😀c".as_bytes(), 6), 6);
    }

    struct HardlinkProbe {
        files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
        advertise_hardlink: bool,
        fail_remove: bool,
    }

    impl HardlinkProbe {
        fn read_sftp_string(data: &[u8], offset: &mut usize) -> Option<String> {
            let length_end = (*offset).checked_add(4)?;
            let length = u32::from_be_bytes(data.get(*offset..length_end)?.try_into().ok()?);
            *offset = length_end;
            let value_end = (*offset).checked_add(usize::try_from(length).ok()?)?;
            let value = String::from_utf8(data.get(*offset..value_end)?.to_vec()).ok()?;
            *offset = value_end;
            Some(value)
        }
    }

    impl russh_sftp::server::Handler for HardlinkProbe {
        type Error = StatusCode;

        fn unimplemented(&self) -> Self::Error {
            StatusCode::OpUnsupported
        }

        async fn init(
            &mut self,
            _version: u32,
            _extensions: HashMap<String, String>,
        ) -> std::result::Result<russh_sftp::protocol::Version, Self::Error> {
            let mut version = russh_sftp::protocol::Version::new();
            if self.advertise_hardlink {
                version
                    .extensions
                    .insert(russh_sftp::extensions::HARDLINK.to_owned(), "1".to_owned());
            }
            Ok(version)
        }

        async fn stat(
            &mut self,
            id: u32,
            path: String,
        ) -> std::result::Result<russh_sftp::protocol::Attrs, Self::Error> {
            let files = self.files.lock().map_err(|_| StatusCode::Failure)?;
            let Some(contents) = files.get(&path) else {
                return Err(StatusCode::NoSuchFile);
            };
            let mut attrs = FileAttributes::default();
            attrs.set_regular(true);
            attrs.size = Some(contents.len() as u64);
            Ok(russh_sftp::protocol::Attrs { id, attrs })
        }

        async fn lstat(
            &mut self,
            id: u32,
            path: String,
        ) -> std::result::Result<russh_sftp::protocol::Attrs, Self::Error> {
            self.stat(id, path).await
        }

        async fn remove(
            &mut self,
            id: u32,
            filename: String,
        ) -> std::result::Result<russh_sftp::protocol::Status, Self::Error> {
            if self.fail_remove {
                return Err(StatusCode::PermissionDenied);
            }
            self.files
                .lock()
                .map_err(|_| StatusCode::Failure)?
                .remove(&filename)
                .ok_or(StatusCode::NoSuchFile)?;
            Ok(russh_sftp::protocol::Status {
                id,
                status_code: StatusCode::Ok,
                error_message: "Ok".to_owned(),
                language_tag: "en-US".to_owned(),
            })
        }

        async fn extended(
            &mut self,
            id: u32,
            request: String,
            data: Vec<u8>,
        ) -> std::result::Result<russh_sftp::protocol::Packet, Self::Error> {
            if request != russh_sftp::extensions::HARDLINK {
                return Err(StatusCode::OpUnsupported);
            }
            let mut offset = 0;
            let oldpath =
                Self::read_sftp_string(&data, &mut offset).ok_or(StatusCode::BadMessage)?;
            let newpath =
                Self::read_sftp_string(&data, &mut offset).ok_or(StatusCode::BadMessage)?;
            if offset != data.len() {
                return Err(StatusCode::BadMessage);
            }
            let mut files = self.files.lock().map_err(|_| StatusCode::Failure)?;
            if files.contains_key(&newpath) {
                return Err(StatusCode::Failure);
            }
            let contents = files.get(&oldpath).cloned().ok_or(StatusCode::NoSuchFile)?;
            files.insert(newpath, contents);
            Ok(russh_sftp::protocol::Packet::Status(
                russh_sftp::protocol::Status {
                    id,
                    status_code: StatusCode::Ok,
                    error_message: "Ok".to_owned(),
                    language_tag: "en-US".to_owned(),
                },
            ))
        }
    }

    async fn hardlink_test_session(
        files: HashMap<String, Vec<u8>>,
        advertise_hardlink: bool,
        fail_remove: bool,
    ) -> (SftpSession, Arc<Mutex<HashMap<String, Vec<u8>>>>) {
        let files = Arc::new(Mutex::new(files));
        let (client_stream, server_stream) = tokio::io::duplex(64 * 1024);
        tokio::spawn(russh_sftp::server::run(
            server_stream,
            HardlinkProbe {
                files: files.clone(),
                advertise_hardlink,
                fail_remove,
            },
        ));
        let sftp = SftpSession::new(client_stream)
            .await
            .expect("initialize the hardlink test session");
        (sftp, files)
    }

    #[test]
    fn socks5_domain_parser_rejects_invalid_domain_labels() {
        assert!(valid_socks5_domain("service.internal"));
        assert!(valid_socks5_domain("service.internal."));
        assert!(!valid_socks5_domain(""));
        assert!(!valid_socks5_domain("-service.internal"));
        assert!(!valid_socks5_domain("service..internal"));
        assert!(!valid_socks5_domain("service/internal"));
        assert!(!valid_socks5_domain("服务.internal"));
    }

    #[test]
    fn remote_forward_bind_addresses_must_be_explicit_network_addresses() {
        assert!(valid_remote_bind_address("127.0.0.1"));
        assert!(valid_remote_bind_address("0.0.0.0"));
        assert!(valid_remote_bind_address("::1"));
        assert!(valid_remote_bind_address("*"));
        assert!(valid_remote_bind_address("localhost"));
        assert!(!valid_remote_bind_address(""));
        assert!(!valid_remote_bind_address("127.0.0.1;touch /tmp/pwned"));
    }

    #[test]
    fn remote_forward_channels_must_match_the_approved_listener() {
        assert!(remote_forward_channel_matches_listener(
            "127.0.0.1",
            2222,
            "127.0.0.1",
            2222,
        ));
        assert!(!remote_forward_channel_matches_listener(
            "127.0.0.1",
            2222,
            "192.0.2.10",
            2222,
        ));
        assert!(!remote_forward_channel_matches_listener(
            "127.0.0.1",
            2222,
            "127.0.0.1",
            2223,
        ));
        assert!(remote_forward_channel_matches_listener(
            "localhost",
            2222,
            "::1",
            2222,
        ));
        assert!(!remote_forward_channel_matches_listener(
            "localhost",
            2222,
            "192.0.2.10",
            2222,
        ));
        assert!(remote_forward_channel_matches_listener(
            "0.0.0.0",
            2222,
            "203.0.113.10",
            2222,
        ));
        assert!(!remote_forward_channel_matches_listener(
            "0.0.0.0",
            2222,
            "untrusted.example",
            2222,
        ));
    }

    struct TestDirectory(PathBuf);

    impl TestDirectory {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("termarc-ssh-test-{}", transfer_temp_token()));
            std::fs::create_dir(&path).expect("create isolated test directory");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn mcp_command_registry_accepts_only_fixed_read_only_actions() {
        let actions = [
            McpCommandAction::ListProcesses,
            McpCommandAction::ListListeningPorts,
        ];
        let ids = actions.map(McpCommandAction::id);

        assert_eq!(McpCommandAction::parse(ids[0]), Some(actions[0]));
        assert_eq!(McpCommandAction::parse(ids[1]), Some(actions[1]));
        assert_eq!(McpCommandAction::parse("uname -a"), None);
        assert!(actions.iter().all(|action| !action.command().is_empty()));
        assert_ne!(ids[0], ids[1]);
    }

    #[test]
    fn mcp_command_output_limit_applies_across_stdout_and_stderr() {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let mut total = 0;
        let mut truncated = false;
        append_mcp_command_output(&mut stdout, b"abcdef", &mut total, &mut truncated, 8);
        append_mcp_command_output(&mut stderr, b"ghij", &mut total, &mut truncated, 8);

        assert_eq!(stdout, b"abcdef");
        assert_eq!(stderr, b"gh");
        assert_eq!(total, 8);
        assert!(truncated);
    }

    #[test]
    fn mcp_read_path_validation_rejects_traversal_and_sensitive_locations() {
        for path in [
            "/",
            "/srv/../etc",
            "/root/backups",
            "/proc/self",
            "/sys/class",
            "/home/alice/.ssh",
            "/home/alice/.aws/credentials",
            "/srv/app/.env",
            "/srv/app/.env.production",
            "/srv/app/.env-local",
            "/srv/app/.ENV.PRODUCTION",
            "/etc/shadow",
            "/run/secrets",
            "relative/path",
            "/srv/app\\windows-style",
        ] {
            assert!(
                normalize_mcp_remote_path(path).is_err(),
                "path should be rejected: {path}"
            );
        }
    }

    #[test]
    fn mcp_read_path_validation_normalizes_separators_without_accepting_dot_segments() {
        assert_eq!(
            normalize_mcp_remote_path("/srv//app/logs/"),
            Ok("/srv/app/logs".to_owned())
        );
        assert!(normalize_mcp_remote_path("/srv/./app").is_err());
        assert!(normalize_mcp_remote_path("/srv/app/../private").is_err());
    }

    #[test]
    fn mcp_write_path_validation_rejects_system_configuration_and_service_directories() {
        for path in [
            "/etc",
            "/etc/app",
            "/usr/share/app",
            "/var/spool/cron",
            "/var/spool/cron/jobs",
            "/var/lib/systemd",
            "/var/lib/systemd/units",
        ] {
            assert!(
                normalize_mcp_write_path(path).is_err(),
                "write path should be rejected: {path}"
            );
        }
    }

    #[test]
    fn mcp_write_path_validation_rejects_user_startup_and_auto_execution_paths() {
        for path in [
            "/home/alice/.bashrc",
            "/home/alice/.bash_profile",
            "/home/alice/.bash_login",
            "/home/alice/.profile",
            "/home/alice/.zshenv",
            "/home/alice/.zprofile",
            "/home/alice/.zshrc",
            "/home/alice/.kshrc",
            "/home/alice/.xsessionrc",
            "/home/alice/.config/fish/conf.d/termarc.fish",
            "/home/alice/.config/systemd/user/termarc.service",
            "/home/alice/.local/share/systemd/user/termarc.service",
            "/home/alice/.config/autostart/termarc.desktop",
            "/home/alice/.config/environment.d/termarc.conf",
            "/home/alice/project/.git/hooks/pre-commit",
            "/home/alice/project/.hg/hgrc",
        ] {
            assert!(
                normalize_mcp_write_path(path).is_err(),
                "write path should be rejected: {path}"
            );
        }
    }

    #[test]
    fn mcp_write_path_validation_accepts_application_data_directories() {
        assert_eq!(
            normalize_mcp_write_path("/srv//app/generated/"),
            Ok("/srv/app/generated".to_owned())
        );
        assert_eq!(
            normalize_mcp_write_path("/home/alice/projects/new-files"),
            Ok("/home/alice/projects/new-files".to_owned())
        );
        assert_eq!(
            normalize_mcp_write_path("/home/alice/.config/myapp"),
            Ok("/home/alice/.config/myapp".to_owned())
        );
    }

    #[test]
    fn mcp_path_grants_match_canonical_path_segment_boundaries() {
        assert!(remote_path_is_within("/srv/app", "/srv/app"));
        assert!(remote_path_is_within("/srv/app/logs", "/srv/app"));
        assert!(!remote_path_is_within("/srv/application", "/srv/app"));
        assert!(!remote_path_is_within("/srv/app2", "/srv/app"));
    }

    #[tokio::test]
    async fn same_file_identity_accepts_current_path_and_rejects_a_different_file() {
        let directory = TestDirectory::new();
        let original_path = directory.0.join("original.txt");
        let other_path = directory.0.join("other.txt");
        std::fs::write(&original_path, b"original").expect("create original file");
        std::fs::write(&other_path, b"other").expect("create other file");

        let original = async_fs::File::open(&original_path)
            .await
            .expect("open original file");
        let original_metadata = std::fs::metadata(&original_path).expect("read original metadata");
        let other_metadata = std::fs::metadata(&other_path).expect("read other metadata");

        assert!(same_file_identity(&original, &original_path, &original_metadata).await);
        assert!(!same_file_identity(&original, &other_path, &other_metadata).await);
    }

    #[tokio::test]
    async fn prepare_local_source_accepts_regular_file_and_keeps_verified_handle() {
        let directory = TestDirectory::new();
        let path = directory.0.join("upload.txt");
        std::fs::write(&path, b"authorized file contents").expect("create upload source");

        let (resolved_path, mut source) = prepare_local_source(&path)
            .await
            .expect("prepare regular upload source");
        let mut contents = Vec::new();
        source
            .read_to_end(&mut contents)
            .await
            .expect("read from verified file handle");

        assert_eq!(
            resolved_path,
            std::fs::canonicalize(&path).expect("canonicalize source")
        );
        assert_eq!(contents, b"authorized file contents");
    }

    #[tokio::test]
    async fn prepare_local_source_rejects_symbolic_links() {
        let directory = TestDirectory::new();
        let target = directory.0.join("target.txt");
        let link = directory.0.join("link.txt");
        std::fs::write(&target, b"target").expect("create symlink target");

        #[cfg(unix)]
        std::os::unix::fs::symlink(&target, &link).expect("create symlink");
        #[cfg(windows)]
        if let Err(error) = std::os::windows::fs::symlink_file(&target, &link) {
            if error.kind() == std::io::ErrorKind::PermissionDenied
                || error.raw_os_error() == Some(1314)
            {
                return;
            }
            panic!("create symlink: {error}");
        }

        #[cfg(windows)]
        {
            let source = async_fs::File::open(&target)
                .await
                .expect("open symlink target");
            let target_metadata = std::fs::metadata(&target).expect("read target metadata");
            assert!(!same_file_identity(&source, &link, &target_metadata).await);
        }

        assert!(prepare_local_source(&link).await.is_err());
    }

    #[test]
    fn host_key_pin_matches_only_the_confirmed_sha256_fingerprint() {
        let key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)
            .expect("generate ephemeral test host key");
        let offered = PublicKeyOrCertificate::from(key.public_key().clone());
        let fingerprint = ssh_sha256_fingerprint(key.public_key());
        let other_key = PrivateKey::random(&mut rng(), Algorithm::Ed25519)
            .expect("generate a different ephemeral test host key");

        assert!(matches_host_key_pin(&offered, &fingerprint));
        assert!(!matches_host_key_pin(
            &offered,
            &ssh_sha256_fingerprint(other_key.public_key())
        ));
    }

    #[test]
    fn linux_mount_parser_decodes_mount_paths_and_skips_pseudo_filesystems() {
        let mounts = concat!(
            "sysfs /sys sysfs rw 0 0\n",
            "/dev/vda1 / ext4 rw 0 0\n",
            "/dev/sdb1 /mnt/archive\\040disk xfs rw 0 0\n",
            "server:/share /srv/nfs nfs4 rw 0 0\n",
            "tmpfs /run tmpfs rw 0 0\n",
        );

        assert_eq!(
            parse_linux_mount_points(mounts),
            vec!["/", "/mnt/archive disk", "/srv/nfs"]
        );
    }

    #[test]
    fn linux_mount_parser_keeps_root_when_mount_table_is_unavailable() {
        assert_eq!(parse_linux_mount_points(""), vec!["/"]);
    }

    #[test]
    fn linux_mount_parser_hides_container_mounts_and_duplicate_devices() {
        let mounts = concat!(
            "/dev/vda1 /bind ext4 rw 0 0\n",
            "/dev/vda1 / ext4 rw 0 0\n",
            "overlay /var/lib/docker/overlay2/example/merged overlay rw 0 0\n",
            "overlay /run/container/merged overlay rw 0 0\n",
            "/dev/sdb1 /data xfs rw 0 0\n",
        );
        assert_eq!(parse_linux_mount_points(mounts), vec!["/", "/data"]);
        assert_eq!(
            parse_linux_mount_points("overlay / overlay rw 0 0\n"),
            vec!["/"]
        );
    }

    #[test]
    fn linux_monitor_process_parser_bounds_rows_and_rejects_invalid_metrics() {
        let output = concat!(
            "__TERMARC_ARCH__\nx86_64\n__TERMARC_PROCESSES__\n",
            "42 120.5 2048 worker pool\n",
            "42 120.5 2048 worker pool\n",
            "43 NaN 20 bad\n",
            "44 -1 20 bad\n",
            "45 0 18446744073709551615 overflow\n",
            "0 0 0 invalid\n",
            "46 0.0 4096 postgres\n",
        );
        let (architecture, processes) = parse_monitor_processes(output);
        assert_eq!(architecture.as_deref(), Some("x86_64"));
        let processes = processes.unwrap();
        assert_eq!(processes.len(), 2);
        assert_eq!(processes[0].name, "worker pool");
        assert_eq!(processes[0].memory_used_bytes, 2 * 1024 * 1024);
        assert_eq!(processes[0].cpu_usage_percent, 120.5);
        assert_eq!(parse_monitor_processes("ps: unavailable"), (None, None));
        let many = format!(
            "__TERMARC_PROCESSES__\n{}",
            (1..=100)
                .map(|pid| format!("{pid} 0 1 process\n"))
                .collect::<String>()
        );
        assert_eq!(parse_monitor_processes(&many).1.unwrap().len(), 10);
    }

    #[test]
    fn linux_cpu_parser_sums_ticks_and_idle_fields() {
        assert_eq!(
            parse_cpu_ticks("cpu 10 2 3 40 5 6 7 8 9\ncpu0 1 2 3 4").unwrap(),
            (81, 45)
        );
        assert!(parse_cpu_ticks("cpu0 1 2 3 4").is_err());
    }

    #[test]
    fn linux_memory_parser_reads_values_and_uses_legacy_available_fallback() {
        let memory = concat!(
            "MemTotal: 4096 kB\n",
            "MemFree: 100 kB\n",
            "Buffers: 10 kB\n",
            "Cached: 50 kB\n",
            "SReclaimable: 20 kB\n",
            "Shmem: 5 kB\n",
        );

        assert_eq!(parse_memory_kib(memory, "MemTotal"), Some(4096));
        assert_eq!(fallback_memory_available_kib(memory), 175);
        assert_eq!(parse_memory_kib("MemTotal: invalid kB", "MemTotal"), None);
    }

    #[test]
    fn linux_network_parser_ignores_loopback_and_malformed_interfaces() {
        let network = concat!(
            "lo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0\n",
            "eth0: 100 0 0 0 0 0 0 0 200 0 0 0 0 0 0 0\n",
            "wlan0: 20 0 0 0 0 0 0 0 30 0 0 0 0 0 0 0\n",
            "bad0: 10 invalid 0 0 0 0 0 0 20 0 0 0 0 0 0 0\n",
        );

        assert_eq!(parse_network_bytes(network), (Some(120), Some(230)));
        let interfaces = parse_network_interfaces(network);
        assert_eq!(interfaces.len(), 2);
        assert_eq!(interfaces[0].name, "eth0");
        assert_eq!(interfaces[0].received_bytes, 100);
        assert_eq!(interfaces[1].transmitted_bytes, 30);
        assert_eq!(
            parse_network_bytes("bad0: 10 invalid 0 0 0 0 0 0 20"),
            (None, None)
        );
    }

    #[test]
    fn linux_load_average_rejects_non_finite_negative_and_incomplete_values() {
        assert_eq!(
            parse_load_average("0.10 0.20 0.30 1/20 100"),
            Some([0.1, 0.2, 0.3])
        );
        assert_eq!(parse_load_average("NaN 0.2 0.3"), None);
        assert_eq!(parse_load_average("-1 0.2 0.3"), None);
        assert_eq!(parse_load_average("0.1 0.2"), None);
    }

    #[test]
    fn linux_system_identity_parsers_handle_common_proc_and_os_release_values() {
        let cpu_info = "processor : 0\nmodel name : Sample\nprocessor : 1\n";
        assert_eq!(parse_cpu_core_count(cpu_info), Some(2));
        assert_eq!(parse_cpu_model(cpu_info).as_deref(), Some("Sample"));
        assert_eq!(
            parse_cpu_model("Hardware : ARM board\n").as_deref(),
            Some("ARM board")
        );
        assert_eq!(parse_cpu_core_count("model name : Sample"), None);
        assert_eq!(
            parse_os_name("ID=ubuntu\nPRETTY_NAME=\"Ubuntu 24.04 LTS\"\n"),
            Some("Ubuntu 24.04 LTS".to_owned())
        );
        assert_eq!(
            parse_os_name("NAME='Example Linux'\n"),
            Some("Example Linux".to_owned())
        );
    }

    #[test]
    fn sftp_path_and_file_name_validation_reject_invalid_boundaries() {
        assert!(validate_remote_path("/var/log/messages").is_ok());
        assert!(validate_remote_path("").is_err());
        assert!(validate_remote_path("/var/log/\0messages").is_err());
        assert!(validate_remote_path(&"x".repeat(4097)).is_err());
        assert!(validate_file_name("safe-name.txt").is_ok());
        assert!(validate_file_name("../escape.txt").is_err());
        assert!(validate_file_name("CON.txt").is_err());
        assert!(validate_file_name("trailing.").is_err());
    }

    #[test]
    fn transfer_cancel_and_commit_are_mutually_exclusive() {
        for _ in 0..32 {
            let control = SftpTransferControl::new();
            let cancel_control = control.clone();
            let commit_control = control.clone();
            let cancel = std::thread::spawn(move || cancel_control.cancel());
            let commit = std::thread::spawn(move || commit_control.begin_commit());

            assert_ne!(
                cancel.join().expect("cancel thread should finish"),
                commit.join().expect("commit thread should finish"),
                "exactly one of cancellation and commit must win"
            );
        }
    }

    #[test]
    fn transfer_stops_accepting_requests_while_the_journal_drains() {
        let control = SftpTransferControl::new();
        assert!(!control.finish());
        assert!(!control.cancel());
        assert!(!control.pause());
        let cancelled = SftpTransferControl::new();
        assert!(cancelled.cancel());
        assert!(cancelled.finish());
        let paused = SftpTransferControl::new();
        assert!(paused.pause());
        assert!(!paused.finish());
        assert!(paused.is_paused());
    }

    #[test]
    fn transfer_size_validation_rejects_incomplete_or_changed_files() {
        assert!(ensure_transfer_size_matches(Some(16), 16, "源文件").is_ok());
        assert!(ensure_transfer_size_matches(None, 16, "源文件").is_ok());
        assert_eq!(
            ensure_transfer_size_matches(Some(16), 15, "远程源文件"),
            Err("远程源文件在传输期间大小发生变化：预期 16 字节，实际 15 字节".to_owned())
        );
    }

    #[tokio::test]
    async fn transfer_cancellation_interrupts_a_full_progress_channel() {
        let control = SftpTransferControl::new();
        let mut cancelled = control.subscribe();
        let (progress, receiver) = mpsc::channel(1);
        let mut output = Vec::new();
        let mut input = b"file content".as_slice();
        let transfer = until_transfer_cancelled(
            &mut cancelled,
            copy_stream(&mut input, &mut output, None, &progress, None),
        );
        tokio::pin!(transfer);
        tokio::select! {
            biased;
            _ = &mut transfer => panic!("progress should be blocked until cancellation"),
            _ = tokio::task::yield_now() => {}
        }
        assert_eq!(receiver.len(), 1);
        assert!(control.cancel());
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), transfer).await,
            Ok(Err(TransferFailure::Cancelled))
        ));
    }

    #[tokio::test]
    async fn cancelled_remote_transfer_never_commits_and_reports_cleanup_failure() {
        for fail_remove in [false, true] {
            let temporary = "/copy.part";
            let target = "/destination.bin";
            let (sftp, files) = hardlink_test_session(
                HashMap::from([(temporary.to_owned(), b"uploaded content".to_vec())]),
                true,
                fail_remove,
            )
            .await;
            let control = SftpTransferControl::new();
            assert!(control.cancel());
            let result = finish_remote_transfer(
                &sftp,
                temporary,
                target,
                None,
                false,
                control.prepare_commit(Ok(())),
            )
            .await;
            if fail_remove {
                assert!(matches!(result, Err(TransferFailure::Failed(message))
                    if message.contains("传输已取消") && message.contains(temporary)));
            } else {
                assert!(matches!(result, Err(TransferFailure::Cancelled)));
            }
            let files = files.lock().expect("read hardlink test files");
            assert!(!files.contains_key(target));
            assert_eq!(files.contains_key(temporary), fail_remove);
        }
    }

    #[tokio::test]
    async fn local_commit_preserves_a_target_created_after_preflight() {
        let directory = TestDirectory::new();
        let temporary = directory.0.join("download.part");
        let target = directory.0.join("destination.bin");
        std::fs::write(&temporary, b"downloaded content").expect("create completed download");
        assert!(ensure_local_target_is_file(None, false, &target).is_ok());
        std::fs::write(&target, b"file created during transfer")
            .expect("simulate a target created after preflight");

        let file = async_fs::File::open(&temporary).await.unwrap();
        let result = commit_local_file(&file, &temporary, &target, None, false).await;

        assert!(matches!(
            result,
            Err(TransferFailure::DestinationExists(path)) if path == target.to_string_lossy()
        ));
        assert_eq!(
            std::fs::read(&target).expect("read existing destination"),
            b"file created during transfer"
        );
        assert!(!temporary.exists());
    }

    #[tokio::test]
    async fn local_commit_moves_a_download_when_the_target_is_absent() {
        let directory = TestDirectory::new();
        let temporary = directory.0.join("download.part");
        let target = directory.0.join("destination.bin");
        std::fs::write(&temporary, b"downloaded content").expect("create completed download");

        let file = async_fs::File::open(&temporary).await.unwrap();
        let result = commit_local_file(&file, &temporary, &target, None, false).await;

        assert!(matches!(result, Ok(())), "commit failed: {result:?}");
        assert_eq!(
            std::fs::read(&target).expect("read committed download"),
            b"downloaded content"
        );
        assert!(!temporary.exists());
    }

    #[tokio::test]
    async fn remote_commit_atomically_links_a_new_target_without_overwriting() {
        let temporary = "/upload.part";
        let target = "/destination.bin";
        let (sftp, files) = hardlink_test_session(
            HashMap::from([(temporary.to_owned(), b"uploaded content".to_vec())]),
            true,
            false,
        )
        .await;

        let result = commit_remote_file(&sftp, temporary, target, None, false).await;

        assert!(matches!(result, Ok(())));
        let files = files.lock().expect("read hardlink test files");
        assert_eq!(
            files.get(target).map(Vec::as_slice),
            Some(b"uploaded content".as_slice())
        );
        assert!(!files.contains_key(temporary));
    }

    #[tokio::test]
    async fn remote_commit_preserves_a_target_created_after_preflight() {
        let temporary = "/upload.part";
        let target = "/destination.bin";
        let (sftp, files) = hardlink_test_session(
            HashMap::from([
                (temporary.to_owned(), b"uploaded content".to_vec()),
                (target.to_owned(), b"concurrent file".to_vec()),
            ]),
            true,
            false,
        )
        .await;

        let result = commit_remote_file(&sftp, temporary, target, None, false).await;

        assert!(
            matches!(
                result,
                Err(TransferFailure::DestinationExists(ref path)) if path == target
            ),
            "unexpected remote commit result: {result:?}"
        );
        let files = files.lock().expect("read hardlink test files");
        assert_eq!(
            files.get(target).map(Vec::as_slice),
            Some(b"concurrent file".as_slice())
        );
        assert!(!files.contains_key(temporary));
    }

    #[tokio::test]
    async fn remote_commit_reports_temporary_cleanup_failure_after_conflict() {
        let temporary = "/upload.part";
        let target = "/destination.bin";
        let (sftp, files) = hardlink_test_session(
            HashMap::from([
                (temporary.to_owned(), b"uploaded content".to_vec()),
                (target.to_owned(), b"concurrent file".to_vec()),
            ]),
            true,
            true,
        )
        .await;

        let result = commit_remote_file(&sftp, temporary, target, None, false).await;

        assert!(matches!(
            result,
            Err(TransferFailure::Failed(message))
                if message.contains("远程目标已存在且未覆盖")
                    && message.contains("临时文件清理失败")
        ));
        let files = files.lock().expect("read hardlink test files");
        assert_eq!(
            files.get(target).map(Vec::as_slice),
            Some(b"concurrent file".as_slice())
        );
        assert!(files.contains_key(temporary));
    }

    #[tokio::test]
    async fn remote_commit_fails_closed_when_hardlink_extension_is_unavailable() {
        let temporary = "/upload.part";
        let target = "/destination.bin";
        let (sftp, files) = hardlink_test_session(
            HashMap::from([(temporary.to_owned(), b"uploaded content".to_vec())]),
            false,
            false,
        )
        .await;

        let result = commit_remote_file(&sftp, temporary, target, None, false).await;

        assert!(matches!(
            result,
            Err(TransferFailure::Failed(message))
                if message.contains("未提供安全的远程防覆盖提交能力")
        ));
        let files = files.lock().expect("read hardlink test files");
        assert!(!files.contains_key(target));
        assert!(!files.contains_key(temporary));
    }
}
