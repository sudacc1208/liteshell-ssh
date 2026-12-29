//! 桌面端与 MCP 适配器共用的领域模型和应用接口

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use termarc_security::{delete_secret, read_secret_optional, store_secret};
use termarc_ssh::{
    Authentication, HostKeyObservation, LocalForwardOpenError, LocalForwardOpenRequest,
    McpCommandAction, McpCommandError, McpCommandOutput, McpCommandRequest, McpShellCommandRequest,
    ProbeResult, ProxyJumpHop, SftpDirectoryError, SftpEntryKind, SftpTransferControl,
    SftpTransferDirection, SftpTransferError, SftpTransferOutcome, SftpTransferProgress,
    SftpTransferRequest, TerminalControl, TerminalOpenError, TerminalOutput,
};
use termarc_storage::{
    HostSummary, McpApprovalDecision, McpApprovalRequestDraft, McpHostPolicyDraft,
    MonitorHistorySampleInput, Store, StoredConnection, StoredGroup, StoredMonitorHistorySample,
};
use tokio::sync::mpsc;
use uuid::Uuid;

mod file_resume;
pub use file_resume::FileResumeListing;
use file_resume::{ResumeBinding, SavedTransfer};

const MCP_DELETE_APPROVAL_TTL: Duration = Duration::from_secs(60);
const MCP_APPROVAL_POLL_INTERVAL: Duration = Duration::from_millis(200);
const MCP_SHELL_COMMAND_MAX_BYTES: usize = 16 * 1024;
const DRAFT_CONNECTION_TEST_KEY_TTL: Duration = Duration::from_secs(300);
const DEFAULT_MONITOR_HISTORY_RETENTION_DAYS: u8 = 7;

#[derive(Debug)]
struct McpJumpAuthorizationDenied;

impl std::fmt::Display for McpJumpAuthorizationDenied {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("MCP 未授权访问连接链中的跳板机")
    }
}

impl std::error::Error for McpJumpAuthorizationDenied {}

struct McpContextAudit {
    decision: &'static str,
    result: &'static str,
    error_kind: Option<&'static str>,
}

fn mcp_context_audit(error: &anyhow::Error) -> McpContextAudit {
    if error.is::<McpJumpAuthorizationDenied>() {
        McpContextAudit {
            decision: "denied",
            result: "blocked",
            error_kind: Some("not_authorized"),
        }
    } else {
        McpContextAudit {
            decision: "allowed",
            result: "error",
            error_kind: Some("connection_setup"),
        }
    }
}

fn mcp_remote_path_is_within(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn mcp_remote_path_is_strictly_within(path: &str, root: &str) -> bool {
    path != root && mcp_remote_path_is_within(path, root)
}

fn unix_time_milliseconds() -> Result<i64> {
    let milliseconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("系统时间早于 Unix epoch")?
        .as_millis();
    Ok(i64::try_from(milliseconds).unwrap_or(i64::MAX))
}

#[allow(clippy::too_many_arguments)]
fn mcp_approval_request_digest(
    approval_kind: &str,
    request_id: &str,
    host_id: &str,
    connection: &StoredConnection,
    client_id: Option<&str>,
    target_path: &str,
    operation_detail: &str,
    expires_at_unix_ms: i64,
) -> Result<String> {
    let request_binding = (
        approval_kind,
        request_id,
        host_id,
        connection.name.as_str(),
        connection.hostname.as_str(),
        connection.port,
        connection.username.as_str(),
        connection.auth_kind.as_str(),
        connection.credential_ref.as_deref(),
        client_id,
        target_path,
        operation_detail,
        expires_at_unix_ms,
    );
    let serialized = serde_json::to_vec(&request_binding).context("无法编码 MCP 审批请求摘要")?;
    Ok(format!("{:x}", Sha256::digest(serialized)))
}

fn mcp_delete_request_digest(
    request_id: &str,
    host_id: &str,
    connection: &StoredConnection,
    client_id: Option<&str>,
    target_path: &str,
    expires_at_unix_ms: i64,
) -> Result<String> {
    mcp_approval_request_digest(
        "delete_path",
        request_id,
        host_id,
        connection,
        client_id,
        target_path,
        "",
        expires_at_unix_ms,
    )
}

/// 桌面端与 MCP 进程共用的领域类型
pub mod domain {
    use serde::{Deserialize, Serialize};

    /// SSH 连接使用的认证方式
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum AuthKind {
        Password,
        PrivateKey,
    }

    impl AuthKind {
        pub(super) fn as_storage_value(self) -> &'static str {
            match self {
                Self::Password => "password",
                Self::PrivateKey => "private_key",
            }
        }
    }

    /// 创建或更新连接时提交的配置与一次性凭据
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ConnectionDraft {
        pub name: String,
        pub hostname: String,
        pub port: u16,
        pub username: String,
        pub group_id: Option<String>,
        pub jump_host_id: Option<String>,
        pub auth_kind: AuthKind,
        pub auth_secret: Option<String>,
        pub passphrase: Option<String>,
        pub connect_timeout_secs: u16,
        pub auto_reconnect: bool,
    }

    /// 可显示在连接列表中的 SSH 配置
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Connection {
        pub id: String,
        pub group_id: Option<String>,
        pub group_name: Option<String>,
        pub name: String,
        pub hostname: String,
        pub port: u16,
        pub username: String,
        pub jump_host_id: Option<String>,
        pub auth_kind: AuthKind,
        pub connect_timeout_secs: u16,
        pub auto_reconnect: bool,
        pub favorite: bool,
        pub last_connected_at: Option<String>,
    }

    /// 可显示和管理的连接分组
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ConnectionGroup {
        pub id: String,
        pub name: String,
        pub sort_order: i64,
        pub connection_count: i64,
    }

    /// SSH 测试连接的结构化结果
    #[derive(Debug, Clone, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum ConnectionTestResult {
        Authenticated,
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// 当前进程管理的 SSH 端口转发
    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct PortForwardInfo {
        pub id: String,
        pub connection_id: String,
        pub connection_name: String,
        pub listen_address: String,
        pub mode: PortForwardMode,
        pub target_address: Option<String>,
        pub status: PortForwardStatus,
    }

    /// 端口转发的类型
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PortForwardMode {
        Local,
        DynamicSocks,
        Remote,
    }

    /// 端口转发的运行状态
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PortForwardStatus {
        Running,
        Stopped,
    }

    /// 端口转发启动结果及 SSH 身份验证状态
    #[derive(Debug, Clone, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum PortForwardStartResult {
        Started {
            forward: PortForwardInfo,
        },
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// 远程目录项的类型
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RemoteEntryKind {
        Directory,
        File,
        Symlink,
        Other,
    }

    /// 可显示在远程文件列表中的元数据
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RemoteDirectoryEntry {
        pub name: String,
        pub path: String,
        pub kind: RemoteEntryKind,
        pub size: Option<u64>,
        pub permissions: Option<u32>,
        pub modified_at: Option<u64>,
    }

    /// 桌面远程文本预览的一页内容
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RemoteTextFilePreviewPage {
        pub content: String,
        pub file_size: u64,
        pub page_number: u64,
        pub page_count: u64,
    }

    /// 允许文件窗口识别同一终端标签重连后的会话
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RemoteTextFilePreviewBinding {
        pub client_key: String,
        pub token: String,
    }

    /// 远程目录读取状态
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum RemoteDirectoryResult {
        Listed {
            path: String,
            entries: Vec<RemoteDirectoryEntry>,
            truncated: bool,
            next_offset: Option<u64>,
        },
        InvalidPagination,
        PathNotAllowed,
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// 本地与远程之间的文件传输方向
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum FileTransferDirection {
        Upload,
        Download,
        RemoteCopy,
    }

    /// 从桌面端提交的一次文件传输请求
    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RemoteFileTransferRequest {
        pub transfer_id: String,
        pub resume_id: Option<String>,
        pub connection_id: String,
        pub session_id: String,
        pub direction: FileTransferDirection,
        pub local_path: Option<String>,
        pub source_remote_path: Option<String>,
        pub remote_path: String,
        pub overwrite: bool,
    }

    /// 文件传输的结构化结果
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum FileTransferResult {
        Completed {
            #[serde(skip_serializing_if = "Option::is_none")]
            warning: Option<String>,
        },
        Paused {
            resume_id: String,
            persisted: bool,
            transferred_bytes: u64,
            total_bytes: u64,
            error: Option<String>,
        },
        Failed {
            error: String,
        },
        Cancelled {
            #[serde(skip_serializing_if = "Option::is_none")]
            warning: Option<String>,
        },
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
        DestinationExists {
            path: String,
        },
    }

    /// 单个远程文件系统的容量指标
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ServerDiskMetrics {
        pub mount_point: String,
        pub total_bytes: u64,
        pub used_bytes: u64,
        pub usage_percent: Option<f64>,
    }

    /// 单个网卡的实时收发速率
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ServerNetworkMetrics {
        pub name: String,
        pub receive_bytes_per_second: Option<u64>,
        pub transmit_bytes_per_second: Option<u64>,
    }

    /// 桌面监控中的进程资源占用，不返回启动参数
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ServerProcessMetrics {
        pub pid: u32,
        pub name: String,
        pub cpu_usage_percent: f64,
        pub memory_used_bytes: u64,
    }

    /// 一次 Linux 服务器指标采集结果
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ServerMetrics {
        pub hostname: Option<String>,
        pub os_name: Option<String>,
        pub kernel_release: Option<String>,
        pub cpu_core_count: Option<u32>,
        pub cpu_model: Option<String>,
        pub architecture: Option<String>,
        pub uptime_seconds: Option<u64>,
        pub load_average: Option<[f64; 3]>,
        pub cpu_usage_percent: Option<f64>,
        pub memory_total_bytes: u64,
        pub memory_used_bytes: u64,
        pub memory_usage_percent: Option<f64>,
        pub swap_total_bytes: Option<u64>,
        pub swap_used_bytes: Option<u64>,
        pub swap_usage_percent: Option<f64>,
        pub network_receive_bytes_per_second: Option<u64>,
        pub network_transmit_bytes_per_second: Option<u64>,
        pub network_interfaces: Vec<ServerNetworkMetrics>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub processes: Option<Vec<ServerProcessMetrics>>,
        pub disks: Vec<ServerDiskMetrics>,
    }

    /// Linux 主机的基础系统信息
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ServerSystemInfo {
        pub hostname: Option<String>,
        pub os_name: Option<String>,
        pub kernel_release: Option<String>,
        pub cpu_core_count: Option<u32>,
        pub uptime_seconds: Option<u64>,
        pub load_average: Option<[f64; 3]>,
    }

    /// MCP 系统信息读取结果及主机密钥状态
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum ServerSystemInfoResult {
        Collected {
            system_info: ServerSystemInfo,
        },
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// MCP 可读取的单台主机非敏感连接配置
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct McpHostDetails {
        pub id: String,
        pub name: String,
        pub hostname: String,
        pub port: u16,
        pub username: String,
        pub group_name: Option<String>,
        pub auth_kind: AuthKind,
        pub connect_timeout_secs: u16,
        pub auto_reconnect: bool,
    }

    /// 服务器监控的刷新周期与告警阈值
    #[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct MonitorPreferences {
        pub refresh_interval_secs: u16,
        pub cpu_alert_percent: u8,
        pub memory_alert_percent: u8,
        pub disk_alert_percent: u8,
        #[serde(default = "default_monitor_history_retention_days")]
        pub history_retention_days: u8,
    }

    /// 一台服务器在一个历史时间点的监控趋势数据
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct MonitorHistoryPoint {
        pub sampled_at_unix_ms: i64,
        pub cpu_usage_percent: Option<f64>,
        pub memory_usage_percent: Option<f64>,
        pub network_receive_bytes_per_second: Option<u64>,
        pub network_transmit_bytes_per_second: Option<u64>,
    }

    /// 监控历史查询结果、聚合间隔和本次查询的时段终点
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct MonitorHistory {
        pub bucket_duration_ms: i64,
        pub range_end_unix_ms: i64,
        pub points: Vec<MonitorHistoryPoint>,
    }

    /// 新建服务器连接时使用的默认值
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ConnectionPreferences {
        pub default_connect_timeout_secs: u16,
        #[serde(default)]
        pub default_auto_reconnect: bool,
    }

    /// 终端显示偏好
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct TerminalPreferences {
        pub font_size: u8,
        #[serde(default = "default_terminal_font_family")]
        pub font_family: TerminalFontFamily,
        pub theme: TerminalTheme,
        #[serde(default = "default_terminal_cursor_style")]
        pub cursor_style: TerminalCursorStyle,
        #[serde(default)]
        pub cursor_blink: bool,
        #[serde(default = "default_terminal_scrollback_lines")]
        pub scrollback_lines: u32,
    }

    /// 应用界面的整体显示偏好
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ApplicationPreferences {
        pub theme: ApplicationTheme,
        #[serde(default = "default_application_locale")]
        pub locale: ApplicationLocale,
    }

    /// 应用界面的主题
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum ApplicationTheme {
        Light,
        Dark,
    }

    /// 应用界面语言
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum ApplicationLocale {
        ZhCn,
        EnUs,
    }

    fn default_application_locale() -> ApplicationLocale {
        ApplicationLocale::ZhCn
    }

    fn default_terminal_font_family() -> TerminalFontFamily {
        TerminalFontFamily::CascadiaMono
    }

    fn default_terminal_cursor_style() -> TerminalCursorStyle {
        TerminalCursorStyle::Block
    }

    fn default_terminal_scrollback_lines() -> u32 {
        10_000
    }

    /// 终端等宽字体
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum TerminalFontFamily {
        CascadiaMono,
        Consolas,
        LucidaConsole,
    }

    /// 终端配色方案
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum TerminalTheme {
        Light,
        Dark,
    }

    /// 终端光标形状
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum TerminalCursorStyle {
        Block,
        Underline,
        Bar,
    }

    /// 工作区面板排列与尺寸偏好
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum WorkspacePane {
        Files,
        Transfers,
        Forwards,
        Logs,
    }

    /// 工作区面板排列与尺寸偏好
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct WorkspaceLayoutPreferences {
        pub file_pane_share_percent: u8,
        pub terminal_expanded: bool,
        pub monitor_open: bool,
        pub active_pane: WorkspacePane,
    }

    /// MCP 总开关及逐主机授权设置
    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct McpAccessSettings {
        pub enabled: bool,
        pub hosts: Vec<McpHostPermission>,
    }

    /// 可供桌面设置页展示和提交的单台主机 MCP 授权
    #[derive(Debug, Clone, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct McpHostPermission {
        pub host_id: String,
        pub name: String,
        pub hostname: String,
        pub port: u16,
        pub username: String,
        pub access_level: u8,
        pub write_roots: Vec<String>,
        pub directory_create_enabled: bool,
        pub file_write_enabled: bool,
        pub command_action_ids: Vec<String>,
        #[serde(default)]
        pub delete_enabled: bool,
        #[serde(default)]
        pub shell_command_enabled: bool,
    }

    /// MCP 固定只读命令动作的远程执行结果
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum McpCommandExecution {
        Executed {
            action_id: String,
            exit_status: Option<u32>,
            stdout: String,
            stderr: String,
            truncated: bool,
        },
        RemoteCommandFailed {
            action_id: String,
            exit_status: Option<u32>,
            stdout: String,
            stderr: String,
            truncated: bool,
        },
        ApprovalDenied,
        ApprovalUnavailable,
        ApprovalQueueFull,
        Cancelled,
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// 桌面端展示的非敏感 MCP 调用审计记录
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct McpAuditEvent {
        pub id: String,
        pub recorded_at: String,
        pub client_id: Option<String>,
        pub host_id: Option<String>,
        pub host_name: Option<String>,
        pub tool_name: String,
        pub operation_summary: String,
        pub authorization_decision: String,
        pub execution_result: String,
        pub duration_ms: u64,
        pub error_kind: Option<String>,
    }

    /// 等待桌面用户处理的单次 MCP 高风险操作请求
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct McpApprovalRequest {
        pub id: String,
        pub request_digest: String,
        pub host_id: String,
        pub host_name: String,
        pub hostname: String,
        pub port: u16,
        pub username: String,
        pub client_id: Option<String>,
        pub target_path: String,
        pub approval_kind: String,
        pub operation_detail: String,
        pub expires_at_unix_ms: i64,
    }

    /// MCP 单路径删除的执行状态
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum McpDeletePathResult {
        Deleted {
            path: String,
        },
        PathNotAllowed,
        ApprovalDenied,
        ApprovalUnavailable,
        ApprovalQueueFull,
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// MCP 受控目录创建的结果和授权状态
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum McpCreateDirectoryResult {
        Created {
            path: String,
        },
        DestinationExists {
            path: String,
        },
        AuthenticationRejected,
        PathNotAllowed,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// MCP 受控新建文本文件的结果和授权状态
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum McpWriteFileResult {
        Created {
            path: String,
            bytes_written: usize,
        },
        Updated {
            path: String,
            bytes_written: usize,
        },
        DestinationExists {
            path: String,
        },
        AuthenticationRejected,
        ContentRejected,
        PathNotAllowed,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// MCP 远程 UTF-8 文本文件读取结果
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum McpReadFileResult {
        Read {
            path: String,
            content: String,
            offset: u64,
            bytes_read: usize,
            file_size: Option<u64>,
            next_offset: Option<u64>,
        },
        InvalidRange,
        PathNotAllowed,
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    impl Default for MonitorPreferences {
        fn default() -> Self {
            Self {
                refresh_interval_secs: 5,
                cpu_alert_percent: 85,
                memory_alert_percent: 85,
                disk_alert_percent: 90,
                history_retention_days: default_monitor_history_retention_days(),
            }
        }
    }

    fn default_monitor_history_retention_days() -> u8 {
        super::DEFAULT_MONITOR_HISTORY_RETENTION_DAYS
    }

    impl Default for ConnectionPreferences {
        fn default() -> Self {
            Self {
                default_connect_timeout_secs: 15,
                default_auto_reconnect: false,
            }
        }
    }

    impl Default for TerminalPreferences {
        fn default() -> Self {
            Self {
                font_size: 14,
                font_family: TerminalFontFamily::CascadiaMono,
                theme: TerminalTheme::Light,
                cursor_style: TerminalCursorStyle::Block,
                cursor_blink: false,
                scrollback_lines: 10_000,
            }
        }
    }

    impl Default for ApplicationPreferences {
        fn default() -> Self {
            Self {
                theme: ApplicationTheme::Light,
                locale: ApplicationLocale::ZhCn,
            }
        }
    }

    impl Default for WorkspaceLayoutPreferences {
        fn default() -> Self {
            Self {
                file_pane_share_percent: 38,
                terminal_expanded: false,
                monitor_open: false,
                active_pane: WorkspacePane::Files,
            }
        }
    }

    impl From<ServerMetricsResult> for ServerSystemInfoResult {
        fn from(result: ServerMetricsResult) -> Self {
            match result {
                ServerMetricsResult::Collected { metrics, .. } => Self::Collected {
                    system_info: ServerSystemInfo {
                        hostname: metrics.hostname,
                        os_name: metrics.os_name,
                        kernel_release: metrics.kernel_release,
                        cpu_core_count: metrics.cpu_core_count,
                        uptime_seconds: metrics.uptime_seconds,
                        load_average: metrics.load_average,
                    },
                },
                ServerMetricsResult::AuthenticationRejected => Self::AuthenticationRejected,
                ServerMetricsResult::HostKeyConfirmationRequired {
                    algorithm,
                    fingerprint,
                } => Self::HostKeyConfirmationRequired {
                    algorithm,
                    fingerprint,
                },
                ServerMetricsResult::HostKeyChanged {
                    algorithm,
                    previous_fingerprint,
                    fingerprint,
                } => Self::HostKeyChanged {
                    algorithm,
                    previous_fingerprint,
                    fingerprint,
                },
            }
        }
    }

    /// Linux 指标采集结果及主机密钥状态
    #[derive(Debug, Clone, PartialEq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum ServerMetricsResult {
        Collected {
            metrics: Box<ServerMetrics>,
            #[serde(skip_serializing_if = "Option::is_none")]
            sampled_at_unix_ms: Option<i64>,
        },
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }

    /// 远程文件面板允许执行的修改类型
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
    #[serde(rename_all = "snake_case")]
    pub enum RemoteFileOperationKind {
        CreateDirectory,
        Rename,
        Move,
        Delete,
    }

    /// 从桌面端提交的单项远程文件修改
    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RemoteFileOperationRequest {
        pub connection_id: String,
        pub operation: RemoteFileOperationKind,
        pub path: String,
        pub name: Option<String>,
        pub destination_path: Option<String>,
        #[serde(default)]
        pub overwrite: bool,
    }

    /// 远程文件修改结果及主机密钥状态
    #[derive(Debug, Clone, PartialEq, Eq, Serialize)]
    #[serde(
        tag = "status",
        rename_all = "snake_case",
        rename_all_fields = "camelCase"
    )]
    pub enum RemoteFileOperationResult {
        Completed,
        CompletedWithWarning,
        DestinationExists {
            path: String,
        },
        AuthenticationRejected,
        HostKeyConfirmationRequired {
            algorithm: String,
            fingerprint: String,
        },
        HostKeyChanged {
            algorithm: String,
            previous_fingerprint: String,
            fingerprint: String,
        },
    }
}

use domain::{
    ApplicationPreferences, AuthKind, Connection, ConnectionDraft, ConnectionGroup,
    ConnectionPreferences, ConnectionTestResult, FileTransferDirection, McpAccessSettings,
    McpApprovalRequest, McpAuditEvent, McpCommandExecution, McpCreateDirectoryResult,
    McpDeletePathResult, McpHostDetails, McpHostPermission, McpReadFileResult, McpWriteFileResult,
    MonitorHistory, MonitorHistoryPoint, MonitorPreferences, RemoteDirectoryEntry,
    RemoteDirectoryResult, RemoteEntryKind, RemoteFileOperationKind, RemoteFileOperationResult,
    ServerDiskMetrics, ServerMetrics, ServerMetricsResult, ServerSystemInfoResult,
    TerminalPreferences, WorkspaceLayoutPreferences,
};
pub use domain::{
    FileTransferResult, PortForwardInfo, PortForwardMode, PortForwardStartResult,
    PortForwardStatus, RemoteFileOperationRequest, RemoteFileTransferRequest,
};

/// 打开 PTY 后返回的连接状态
pub enum TerminalStartResult {
    Connected {
        session_id: String,
        output: TerminalOutput,
    },
    AuthenticationRejected,
    HostKeyConfirmationRequired {
        algorithm: String,
        fingerprint: String,
    },
    HostKeyChanged {
        algorithm: String,
        previous_fingerprint: String,
        fingerprint: String,
    },
}

struct PendingHostKey {
    observation: HostKeyObservation,
    expected_fingerprint: Option<String>,
    observed_at: Instant,
}

struct DraftConnectionTest {
    hostname: String,
    port: u16,
    observation: HostKeyObservation,
    expected_fingerprint: Option<String>,
    observed_at: Instant,
    confirmed: bool,
}

struct FileTransferGuard {
    active_transfers: Arc<Mutex<HashMap<String, ManagedFileTransfer>>>,
    transfer_id: String,
}

struct ManagedFileTransfer {
    connection_id: String,
    control: SftpTransferControl,
}

struct PreviousMetricsSample {
    sampled_at: Instant,
    cpu_total_ticks: u64,
    cpu_idle_ticks: u64,
    network_received_bytes: Option<u64>,
    network_transmitted_bytes: Option<u64>,
    network_interfaces: Vec<termarc_ssh::LinuxNetworkSnapshot>,
}

impl Drop for FileTransferGuard {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active_transfers.lock() {
            active.remove(&self.transfer_id);
        }
    }
}

struct ManagedPortForward {
    control: ManagedForwardControl,
    info: PortForwardInfo,
}

enum ManagedForwardControl {
    Ssh(termarc_ssh::LocalForwardControl),
    #[cfg(test)]
    Test(Arc<std::sync::atomic::AtomicBool>),
    #[cfg(test)]
    TestBlocking {
        stopped: Arc<std::sync::atomic::AtomicBool>,
        stop_started: tokio::sync::oneshot::Sender<()>,
        resume: tokio::sync::oneshot::Receiver<()>,
    },
}

impl ManagedForwardControl {
    fn is_running(&self) -> bool {
        match self {
            Self::Ssh(control) => control.is_running(),
            #[cfg(test)]
            Self::Test(stopped) => !stopped.load(std::sync::atomic::Ordering::Acquire),
            #[cfg(test)]
            Self::TestBlocking { stopped, .. } => {
                !stopped.load(std::sync::atomic::Ordering::Acquire)
            }
        }
    }

    async fn stop(self) -> Result<()> {
        match self {
            Self::Ssh(control) => control.stop().await,
            #[cfg(test)]
            Self::Test(stopped) => {
                stopped.store(true, std::sync::atomic::Ordering::Release);
                Ok(())
            }
            #[cfg(test)]
            Self::TestBlocking {
                stopped,
                stop_started,
                resume,
            } => {
                let _ = stop_started.send(());
                let _ = resume.await;
                stopped.store(true, std::sync::atomic::Ordering::Release);
                Ok(())
            }
        }
    }
}

struct PortForwardRegistration {
    connection_id: String,
    connection_name: String,
    listen_address: String,
    mode: PortForwardMode,
    target_address: Option<String>,
    control: ManagedForwardControl,
}

#[cfg(test)]
struct ForwardRegistrationPause {
    reached: tokio::sync::oneshot::Sender<()>,
    resume: tokio::sync::oneshot::Receiver<()>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct ConnectionProfileBinding {
    connection_id: String,
    hostname: String,
    port: u16,
    username: String,
    auth_kind: String,
    credential_ref: Option<String>,
    connect_timeout_secs: u16,
    jump_host_id: Option<String>,
}

impl From<&StoredConnection> for ConnectionProfileBinding {
    fn from(connection: &StoredConnection) -> Self {
        Self {
            connection_id: connection.id.clone(),
            hostname: connection.hostname.clone(),
            port: connection.port,
            username: connection.username.clone(),
            auth_kind: connection.auth_kind.clone(),
            credential_ref: connection.credential_ref.clone(),
            connect_timeout_secs: connection.connect_timeout_secs,
            jump_host_id: connection.jump_host_id.clone(),
        }
    }
}

#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct TerminalSessionBinding {
    connection: ConnectionProfileBinding,
    jump_chain: Vec<ConnectionProfileBinding>,
    confirmed_pins: HashMap<String, String>,
    jump_pins: Vec<BTreeMap<String, String>>,
}

impl TerminalSessionBinding {
    fn matches(&self, connection: &StoredConnection, pins: &HashMap<String, String>) -> bool {
        self.connection == ConnectionProfileBinding::from(connection)
            && self.confirmed_pins.eq(pins)
    }

    /// 比较 SSH 连接与跳板路由，主机密钥指纹由传输握手单独校验
    fn matches_transfer_context(&self, current: &Self) -> bool {
        self.connection == current.connection && self.jump_chain == current.jump_chain
    }
}

fn file_transfer_session_is_current(
    session_binding: Option<&TerminalSessionBinding>,
    current_binding: &TerminalSessionBinding,
) -> bool {
    session_binding.is_some_and(|binding| binding.matches_transfer_context(current_binding))
}

fn remote_text_preview_token(
    scope: Uuid,
    client_key: &str,
    binding: &TerminalSessionBinding,
) -> Result<String> {
    let target_pins: BTreeMap<_, _> = binding.confirmed_pins.iter().collect();
    let identity = serde_json::to_vec(&(
        client_key,
        &binding.connection,
        &binding.jump_chain,
        target_pins,
        &binding.jump_pins,
    ))?;
    let mut digest = Sha256::new();
    digest.update(scope.as_bytes());
    digest.update(identity);
    Ok(format!("{:x}", digest.finalize()))
}

fn select_remote_text_session<'a>(
    sessions: impl Iterator<Item = (&'a str, Option<&'a str>, &'a TerminalSessionBinding)>,
    original_session_id: &str,
    client_key: Option<&str>,
    current_binding: &TerminalSessionBinding,
) -> Option<&'a str> {
    let mut replacement = None;
    let mut ambiguous = false;
    for (session_id, session_key, binding) in sessions {
        if binding != current_binding || client_key.is_some_and(|key| session_key != Some(key)) {
            continue;
        }
        if session_id == original_session_id {
            return Some(session_id);
        }
        if replacement.replace(session_id).is_some() {
            ambiguous = true;
        }
    }
    if client_key.is_some() && !ambiguous {
        return replacement;
    }
    None
}

struct ManagedTerminalSession {
    connection_id: String,
    client_key: Option<String>,
    binding: TerminalSessionBinding,
    control: TerminalControl,
}

/// 负责连接配置和凭据生命周期的共享应用服务
#[derive(Clone)]
pub struct AppCore {
    store: Store,
    pending_host_keys: Arc<Mutex<HashMap<String, PendingHostKey>>>,
    draft_connection_tests: Arc<Mutex<HashMap<String, DraftConnectionTest>>>,
    terminal_sessions: Arc<Mutex<HashMap<String, ManagedTerminalSession>>>,
    remote_text_preview_scope: Uuid,
    file_transfers: Arc<Mutex<HashMap<String, ManagedFileTransfer>>>,
    saved_transfers: Arc<Mutex<HashMap<String, SavedTransfer>>>,
    port_forwards: Arc<Mutex<HashMap<String, ManagedPortForward>>>,
    forward_lifecycle: Arc<tokio::sync::Mutex<()>>,
    session_lifecycle: Arc<tokio::sync::Mutex<()>>,
    #[cfg(test)]
    forward_registration_pause: Arc<Mutex<Option<ForwardRegistrationPause>>>,
    metrics_samples: Arc<Mutex<HashMap<String, PreviousMetricsSample>>>,
    mcp_client_id: Arc<Mutex<Option<String>>>,
}

impl AppCore {
    /// 创建桌面端与独立 MCP 进程共用的核心服务
    pub fn new(store: Store) -> Self {
        Self {
            store,
            pending_host_keys: Arc::new(Mutex::new(HashMap::new())),
            draft_connection_tests: Arc::new(Mutex::new(HashMap::new())),
            terminal_sessions: Arc::new(Mutex::new(HashMap::new())),
            remote_text_preview_scope: Uuid::new_v4(),
            file_transfers: Arc::new(Mutex::new(HashMap::new())),
            saved_transfers: Arc::new(Mutex::new(HashMap::new())),
            port_forwards: Arc::new(Mutex::new(HashMap::new())),
            forward_lifecycle: Arc::new(tokio::sync::Mutex::new(())),
            session_lifecycle: Arc::new(tokio::sync::Mutex::new(())),
            #[cfg(test)]
            forward_registration_pause: Arc::new(Mutex::new(None)),
            metrics_samples: Arc::new(Mutex::new(HashMap::new())),
            mcp_client_id: Arc::new(Mutex::new(None)),
        }
    }

    /// 记录当前 MCP 会话提供的客户端名称和版本
    pub fn set_mcp_client_identity(&self, name: &str, version: &str) -> Result<()> {
        let name = sanitize_mcp_client_component(name);
        let version = sanitize_mcp_client_component(version);
        let client_id = if name.is_empty() {
            None
        } else if version.is_empty() {
            Some(name)
        } else {
            Some(format!("{name}@{version}"))
        };
        *self
            .mcp_client_id
            .lock()
            .map_err(|_| anyhow::anyhow!("MCP 客户端审计身份不可用"))? = client_id;
        Ok(())
    }

    fn remember_pending_host_key(
        &self,
        id: &str,
        observation: &HostKeyObservation,
        expected_fingerprint: Option<String>,
    ) -> Result<()> {
        self.pending_host_keys
            .lock()
            .map_err(|_| anyhow::anyhow!("主机密钥确认状态不可用"))?
            .insert(
                id.to_owned(),
                PendingHostKey {
                    observation: observation.clone(),
                    expected_fingerprint,
                    observed_at: Instant::now(),
                },
            );
        Ok(())
    }

    /// 搜索连接列表并返回不含凭据的配置
    pub async fn list_connections(&self, query: Option<&str>) -> Result<Vec<Connection>> {
        self.store
            .list_connections(query)
            .await?
            .into_iter()
            .map(connection_from_storage)
            .collect()
    }

    /// 列出连接分组
    pub async fn list_groups(&self) -> Result<Vec<ConnectionGroup>> {
        Ok(self
            .store
            .list_groups()
            .await?
            .into_iter()
            .map(group_from_storage)
            .collect())
    }

    /// 检查编辑密码认证连接是否仍有可用的已保存密码
    pub async fn has_connection_password_for_edit(&self, id: &str) -> Result<bool> {
        let connection = self
            .store
            .get_connection(id)
            .await?
            .with_context(|| format!("找不到连接 {id}"))?;
        if connection.auth_kind != "password" {
            return Ok(false);
        }
        let Some(credential_ref) = connection.credential_ref.as_deref() else {
            return Ok(false);
        };
        read_secret_optional(&format!("{credential_ref}:auth"))
            .context("无法从 Windows 凭据管理器读取连接密码")
            .map(|secret| secret.is_some())
    }

    /// 在 SQLite 保存连接配置并将秘密写入 Windows Credential Manager
    pub async fn create_connection(&self, draft: ConnectionDraft) -> Result<Connection> {
        self.create_connection_with_draft_test(draft, None).await
    }

    /// 保存连接，并在表单中已确认时一并保存服务器主机密钥
    pub async fn create_connection_with_draft_test(
        &self,
        draft: ConnectionDraft,
        draft_test_id: Option<&str>,
    ) -> Result<Connection> {
        validate_draft(&draft)?;
        validate_proxy_jump_selection(&self.store, None, draft.jump_host_id.as_deref()).await?;
        if let Some(test_id) = draft_test_id {
            validate_draft_test_id(test_id)?;
        }
        let host_key_pin = draft_test_id
            .map(|test_id| self.confirmed_draft_host_key(test_id, &draft.hostname, draft.port))
            .transpose()?
            .flatten();
        let auth_secret = draft
            .auth_secret
            .as_deref()
            .filter(|secret| !secret.is_empty());
        let Some(auth_secret) = auth_secret else {
            bail!("首次保存连接时必须填写密码或私钥");
        };

        let id = Uuid::new_v4().to_string();
        let credential_ref = format!("termarc-{}", Uuid::new_v4());
        store_credentials(
            &credential_ref,
            draft.auth_kind,
            auth_secret,
            draft.passphrase.as_deref(),
        )?;

        match self
            .store
            .create_connection(&termarc_storage::ConnectionStorageInput {
                id: &id,
                group_id: draft.group_id.as_deref(),
                name: draft.name.trim(),
                hostname: draft.hostname.trim(),
                port: draft.port,
                username: draft.username.trim(),
                auth_kind: draft.auth_kind.as_storage_value(),
                connect_timeout_secs: draft.connect_timeout_secs,
                auto_reconnect: draft.auto_reconnect,
                jump_host_id: draft.jump_host_id.as_deref(),
                credential_ref: &credential_ref,
                host_key_pin: host_key_pin
                    .as_ref()
                    .map(|pin| (pin.0.as_str(), pin.1.as_str())),
            })
            .await
        {
            Ok(connection) => {
                if let Some(test_id) = draft_test_id {
                    let _ = self.clear_connection_test_draft(test_id);
                }
                connection_from_storage(connection)
            }
            Err(error) => {
                if let Err(cleanup_error) = delete_credentials(&credential_ref) {
                    return Err(error)
                        .context(format!("连接保存失败，临时凭据清理也失败：{cleanup_error}"));
                }
                Err(error.into())
            }
        }
    }

    /// 更新连接配置，仅在提交新秘密时轮换系统凭据
    pub async fn update_connection(&self, id: &str, draft: ConnectionDraft) -> Result<Connection> {
        validate_draft(&draft)?;
        let existing = self
            .store
            .get_connection(id)
            .await?
            .with_context(|| format!("找不到连接 {id}"))?;
        validate_proxy_jump_selection(&self.store, Some(id), draft.jump_host_id.as_deref()).await?;
        let secret = draft
            .auth_secret
            .as_deref()
            .filter(|secret| !secret.is_empty());
        if existing.auth_kind != draft.auth_kind.as_storage_value() && secret.is_none() {
            bail!("更改认证方式时必须重新填写凭据");
        }
        if secret.is_none() && existing.auth_kind == draft.auth_kind.as_storage_value() {
            let credential_ref = existing
                .credential_ref
                .as_deref()
                .context("此连接没有可用凭据引用，请重新输入凭据")?;
            if read_secret_optional(&format!("{credential_ref}:auth"))
                .context("无法从 Windows 凭据管理器验证连接凭据")?
                .is_none()
            {
                bail!("此连接没有可用凭据，请重新输入凭据");
            }
        }

        let new_credential_ref = if let Some(secret) = secret {
            let reference = format!("termarc-{}", Uuid::new_v4());
            store_credentials(
                &reference,
                draft.auth_kind,
                secret,
                draft.passphrase.as_deref(),
            )?;
            Some(reference)
        } else {
            None
        };
        let credential_ref = new_credential_ref
            .as_deref()
            .or(existing.credential_ref.as_deref())
            .context("此连接没有可用凭据引用，请重新输入凭据")?;

        let updated = self
            .store
            .update_connection(&termarc_storage::ConnectionStorageInput {
                id,
                group_id: draft.group_id.as_deref(),
                name: draft.name.trim(),
                hostname: draft.hostname.trim(),
                port: draft.port,
                username: draft.username.trim(),
                auth_kind: draft.auth_kind.as_storage_value(),
                connect_timeout_secs: draft.connect_timeout_secs,
                auto_reconnect: draft.auto_reconnect,
                jump_host_id: draft.jump_host_id.as_deref(),
                credential_ref,
                host_key_pin: None,
            })
            .await;
        let updated = match updated {
            Ok(Some(connection)) => connection,
            Ok(None) => {
                if let Some(reference) = &new_credential_ref
                    && let Err(cleanup_error) = delete_credentials(reference)
                {
                    bail!("连接已被其他操作删除，新凭据清理失败：{cleanup_error}");
                }
                bail!("连接已被其他操作删除");
            }
            Err(error) => {
                if let Some(reference) = &new_credential_ref
                    && let Err(cleanup_error) = delete_credentials(reference)
                {
                    return Err(error).context(format!(
                        "连接配置更新失败，新凭据清理也失败：{cleanup_error}"
                    ));
                }
                return Err(error.into());
            }
        };

        if let (Some(old_ref), Some(new_ref)) = (
            existing.credential_ref.as_deref(),
            new_credential_ref.as_deref(),
        ) && old_ref != new_ref
        {
            delete_credentials(old_ref)
                .context("连接配置已更新，但旧凭据未能从 Windows 凭据管理器删除")?;
        }
        if let Ok(mut samples) = self.metrics_samples.lock() {
            samples.remove(id);
        }
        connection_from_storage(updated)
    }

    /// 删除连接并清理与其关联的系统凭据
    pub async fn delete_connection(&self, id: &str) -> Result<()> {
        let _forward_lifecycle = self.forward_lifecycle.lock().await;
        let _session_lifecycle = self.session_lifecycle.lock().await;
        let existing = self
            .store
            .get_connection(id)
            .await?
            .with_context(|| format!("找不到连接 {id}"))?;
        if self.store.count_jump_host_references(id).await? > 0 {
            bail!("此连接正在被其他连接用作跳板机，请先修改相关连接的跳板机设置");
        }
        let active_sessions = self
            .terminal_sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
            .values()
            .filter(|session| session.connection_id == id && !session.control.is_closed())
            .count();
        if active_sessions > 0 {
            bail!("此连接仍有 {active_sessions} 个活动终端会话，请先关闭会话后再删除");
        }
        let active_transfers = self
            .file_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件传输状态不可用"))?
            .values()
            .filter(|transfer| transfer.connection_id == id)
            .count();
        if active_transfers > 0 {
            bail!("此连接仍有 {active_transfers} 项文件传输，请等待或取消后再删除");
        }
        #[cfg(windows)]
        let _deleting =
            termarc_security::TransferMarker::for_deletion(file_resume::connection_marker_key(id))
                .context("其他窗口正在使用此连接，暂时无法删除。")?;
        let unreadable = self.check_resumes_before_delete(id).await?;
        self.stop_forwards_for_connection(id).await?;
        self.store
            .delete_connection_with_resumes(id, &unreadable)
            .await?;
        if let Ok(mut samples) = self.metrics_samples.lock() {
            samples.remove(id);
        }
        if let Some(reference) = existing.credential_ref.as_deref() {
            delete_credentials(reference)
                .context("连接已删除，但凭据未能从 Windows 凭据管理器清理")?;
        }
        Ok(())
    }

    async fn stop_forwards_for_connection(&self, connection_id: &str) -> Result<()> {
        let forwards = {
            let mut forwards = self
                .port_forwards
                .lock()
                .map_err(|_| anyhow::anyhow!("端口转发状态不可用"))?;
            let ids = forwards
                .iter()
                .filter(|(_, forward)| forward.info.connection_id == connection_id)
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            ids.into_iter()
                .filter_map(|id| forwards.remove(&id))
                .collect::<Vec<_>>()
        };
        for forward in forwards {
            forward.control.stop().await?;
        }
        Ok(())
    }

    /// 更新连接收藏状态
    pub async fn set_favorite(&self, id: &str, favorite: bool) -> Result<()> {
        if !self.store.set_connection_favorite(id, favorite).await? {
            bail!("找不到连接 {id}");
        }
        Ok(())
    }

    /// 新建连接分组
    pub async fn create_group(&self, name: &str) -> Result<ConnectionGroup> {
        let name = validate_group_name(name)?;
        let id = Uuid::new_v4().to_string();
        Ok(group_from_storage(
            self.store.create_group(&id, name).await?,
        ))
    }

    /// 修改连接分组名称
    pub async fn rename_group(&self, id: &str, name: &str) -> Result<()> {
        let name = validate_group_name(name)?;
        if !self.store.rename_group(id, name).await? {
            bail!("找不到连接分组 {id}");
        }
        Ok(())
    }

    /// 删除连接分组并将原有连接移到未分组
    pub async fn delete_group(&self, id: &str) -> Result<()> {
        if !self.store.delete_group(id).await? {
            bail!("找不到连接分组 {id}");
        }
        Ok(())
    }

    /// 使用已保存凭据测试 SSH 连接并校验主机密钥
    pub async fn test_connection(&self, id: &str) -> Result<ConnectionTestResult> {
        self.pending_host_keys
            .lock()
            .map_err(|_| anyhow::anyhow!("主机密钥确认状态不可用"))?
            .remove(id);

        let (connection, authentication, pins) = ssh_context(&self.store, id).await?;
        let result = termarc_ssh::test_connection(
            &connection.hostname,
            connection.port,
            &connection.username,
            authentication,
            pins,
            Duration::from_secs(u64::from(connection.connect_timeout_secs)),
        )
        .await?;

        match result {
            ProbeResult::Authenticated => Ok(ConnectionTestResult::Authenticated),
            ProbeResult::AuthenticationRejected => Ok(ConnectionTestResult::AuthenticationRejected),
            ProbeResult::HostKeyRejected {
                observed,
                expected_fingerprint,
            } => {
                self.remember_pending_host_key(id, &observed, expected_fingerprint.clone())?;
                if let Some(previous_fingerprint) = expected_fingerprint {
                    Ok(ConnectionTestResult::HostKeyChanged {
                        algorithm: observed.algorithm,
                        previous_fingerprint,
                        fingerprint: observed.fingerprint_sha256,
                    })
                } else {
                    Ok(ConnectionTestResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm,
                        fingerprint: observed.fingerprint_sha256,
                    })
                }
            }
        }
    }

    /// 使用表单中的临时凭据测试尚未保存的 SSH 连接
    pub async fn test_connection_draft(
        &self,
        test_id: &str,
        draft: ConnectionDraft,
    ) -> Result<ConnectionTestResult> {
        validate_draft_test_id(test_id)?;
        validate_connection_target(&draft)?;
        let auth_secret = draft
            .auth_secret
            .as_deref()
            .filter(|secret| !secret.is_empty())
            .context("测试连接前必须填写密码或选择私钥")?;
        let authentication = match draft.auth_kind {
            AuthKind::Password => Authentication::Password(auth_secret.to_owned()),
            AuthKind::PrivateKey => Authentication::PrivateKey {
                contents: auth_secret.to_owned(),
                passphrase: draft.passphrase.clone().filter(|value| !value.is_empty()),
            },
        };
        let proxy_jumps =
            load_proxy_jump_chain_from_id(&self.store, test_id, draft.jump_host_id.as_deref())
                .await?;
        let authentication = if proxy_jumps.is_empty() {
            authentication
        } else {
            Authentication::Routed {
                authentication: Box::new(authentication),
                proxy_jumps,
            }
        };

        let pins = {
            let mut tests = self
                .draft_connection_tests
                .lock()
                .map_err(|_| anyhow::anyhow!("连接测试状态不可用"))?;
            tests.retain(|_, test| test.observed_at.elapsed() <= DRAFT_CONNECTION_TEST_KEY_TTL);
            match tests.get(test_id) {
                Some(test)
                    if test.confirmed
                        && test.hostname == draft.hostname.trim()
                        && test.port == draft.port =>
                {
                    HashMap::from([(
                        test.observation.algorithm.clone(),
                        test.observation.fingerprint_sha256.clone(),
                    )])
                }
                Some(test) if test.hostname != draft.hostname.trim() || test.port != draft.port => {
                    tests.remove(test_id);
                    HashMap::new()
                }
                _ => HashMap::new(),
            }
        };

        let result = termarc_ssh::test_connection(
            draft.hostname.trim(),
            draft.port,
            draft.username.trim(),
            authentication,
            pins,
            Duration::from_secs(u64::from(draft.connect_timeout_secs)),
        )
        .await?;

        match result {
            ProbeResult::Authenticated => Ok(ConnectionTestResult::Authenticated),
            ProbeResult::AuthenticationRejected => Ok(ConnectionTestResult::AuthenticationRejected),
            ProbeResult::HostKeyRejected {
                observed,
                expected_fingerprint,
            } => {
                let result = if let Some(previous_fingerprint) = expected_fingerprint.as_ref() {
                    ConnectionTestResult::HostKeyChanged {
                        algorithm: observed.algorithm.clone(),
                        previous_fingerprint: previous_fingerprint.clone(),
                        fingerprint: observed.fingerprint_sha256.clone(),
                    }
                } else {
                    ConnectionTestResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm.clone(),
                        fingerprint: observed.fingerprint_sha256.clone(),
                    }
                };
                self.draft_connection_tests
                    .lock()
                    .map_err(|_| anyhow::anyhow!("连接测试状态不可用"))?
                    .insert(
                        test_id.to_owned(),
                        DraftConnectionTest {
                            hostname: draft.hostname.trim().to_owned(),
                            port: draft.port,
                            observation: observed,
                            expected_fingerprint,
                            observed_at: Instant::now(),
                            confirmed: false,
                        },
                    );
                Ok(result)
            }
        }
    }

    /// 确认表单测试刚刚观测到的 SSH 主机密钥
    pub fn confirm_connection_test_host_key(
        &self,
        test_id: &str,
        hostname: &str,
        port: u16,
        algorithm: &str,
        fingerprint: &str,
    ) -> Result<()> {
        validate_draft_test_id(test_id)?;
        let mut tests = self
            .draft_connection_tests
            .lock()
            .map_err(|_| anyhow::anyhow!("连接测试状态不可用"))?;
        let test = tests
            .get_mut(test_id)
            .context("没有待确认的主机密钥；请重新测试连接")?;
        if test.observed_at.elapsed() > DRAFT_CONNECTION_TEST_KEY_TTL {
            tests.remove(test_id);
            bail!("主机密钥确认已过期；请重新测试连接");
        }
        if test.hostname != hostname.trim() || test.port != port {
            tests.remove(test_id);
            bail!("连接目标已变化；请重新测试并核对主机密钥");
        }
        if test.observation.algorithm != algorithm
            || test.observation.fingerprint_sha256 != fingerprint
        {
            bail!("主机密钥与本次连接观测不匹配；请重新测试连接");
        }
        if test.expected_fingerprint.as_deref() == Some(fingerprint) {
            bail!("主机密钥未发生变化，无需替换");
        }
        test.confirmed = true;
        test.observed_at = Instant::now();
        Ok(())
    }

    /// 清理连接表单的临时主机密钥确认状态
    pub fn clear_connection_test_draft(&self, test_id: &str) -> Result<()> {
        validate_draft_test_id(test_id)?;
        self.draft_connection_tests
            .lock()
            .map_err(|_| anyhow::anyhow!("连接测试状态不可用"))?
            .remove(test_id);
        Ok(())
    }

    fn confirmed_draft_host_key(
        &self,
        test_id: &str,
        hostname: &str,
        port: u16,
    ) -> Result<Option<(String, String)>> {
        let mut tests = self
            .draft_connection_tests
            .lock()
            .map_err(|_| anyhow::anyhow!("连接测试状态不可用"))?;
        let Some(test) = tests.get(test_id) else {
            return Ok(None);
        };
        if test.observed_at.elapsed() > DRAFT_CONNECTION_TEST_KEY_TTL {
            tests.remove(test_id);
            return Ok(None);
        }
        if test.hostname != hostname.trim() || test.port != port {
            tests.remove(test_id);
            return Ok(None);
        }
        if !test.confirmed {
            return Ok(None);
        }
        Ok(Some((
            test.observation.algorithm.clone(),
            test.observation.fingerprint_sha256.clone(),
        )))
    }

    /// 创建只绑定回环地址的本地 SSH 端口转发
    pub async fn start_local_forward(
        &self,
        id: &str,
        local_port: u16,
        remote_host: &str,
        remote_port: u16,
    ) -> Result<PortForwardStartResult> {
        let remote_host = remote_host.trim();
        validate_forward_target_host(remote_host)?;
        if remote_port == 0 {
            bail!("远程目标端口必须在 1 到 65535 之间");
        }

        let (connection, authentication, pins) = ssh_context(&self.store, id).await?;
        match termarc_ssh::open_local_forward(LocalForwardOpenRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            local_port,
            remote_host,
            remote_port,
        })
        .await
        {
            Ok((control, bind_address)) => {
                self.register_port_forward(PortForwardRegistration {
                    connection_id: id.to_owned(),
                    connection_name: connection.name,
                    listen_address: bind_address.to_string(),
                    mode: PortForwardMode::Local,
                    target_address: Some(format_forward_endpoint(remote_host, remote_port)),
                    control: ManagedForwardControl::Ssh(control),
                })
                .await
            }
            Err(error) => self.map_forward_open_error(id, error),
        }
    }

    /// 创建只绑定回环地址的动态 SOCKS5 代理
    pub async fn start_dynamic_socks(
        &self,
        id: &str,
        local_port: u16,
    ) -> Result<PortForwardStartResult> {
        let (connection, authentication, pins) = ssh_context(&self.store, id).await?;
        match termarc_ssh::open_dynamic_socks(termarc_ssh::DynamicSocksOpenRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            local_port,
        })
        .await
        {
            Ok((control, bind_address)) => {
                self.register_port_forward(PortForwardRegistration {
                    connection_id: id.to_owned(),
                    connection_name: connection.name,
                    listen_address: bind_address.to_string(),
                    mode: PortForwardMode::DynamicSocks,
                    target_address: None,
                    control: ManagedForwardControl::Ssh(control),
                })
                .await
            }
            Err(error) => self.map_forward_open_error(id, error),
        }
    }

    /// 在 SSH 服务器上创建远程监听并转发到本机 TCP 服务
    pub async fn start_remote_forward(
        &self,
        id: &str,
        remote_bind_address: &str,
        remote_port: u16,
        local_host: &str,
        local_port: u16,
    ) -> Result<PortForwardStartResult> {
        let remote_bind_address = validate_remote_bind_address(remote_bind_address)?;
        let local_host = local_host.trim();
        validate_forward_target_host(local_host)?;
        if local_port == 0 {
            bail!("本机目标端口必须在 1 到 65535 之间");
        }

        let (connection, authentication, pins) = ssh_context(&self.store, id).await?;
        match termarc_ssh::open_remote_forward(termarc_ssh::RemoteForwardOpenRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            remote_bind_address,
            remote_port,
            local_host,
            local_port,
        })
        .await
        {
            Ok((control, assigned_port)) => {
                self.register_port_forward(PortForwardRegistration {
                    connection_id: id.to_owned(),
                    connection_name: connection.name,
                    listen_address: format_forward_endpoint(remote_bind_address, assigned_port),
                    mode: PortForwardMode::Remote,
                    target_address: Some(format_forward_endpoint(local_host, local_port)),
                    control: ManagedForwardControl::Ssh(control),
                })
                .await
            }
            Err(error) => self.map_forward_open_error(id, error),
        }
    }

    async fn register_port_forward(
        &self,
        registration: PortForwardRegistration,
    ) -> Result<PortForwardStartResult> {
        let _forward_lifecycle = self.forward_lifecycle.lock().await;
        if !self
            .store
            .record_connection_success(&registration.connection_id)
            .await?
        {
            let _ = registration.control.stop().await;
            bail!("连接配置已被删除，已关闭新建的端口转发");
        }
        #[cfg(test)]
        if let Some(pause) = self
            .forward_registration_pause
            .lock()
            .ok()
            .and_then(|mut pause| pause.take())
        {
            let _ = pause.reached.send(());
            let _ = pause.resume.await;
        }
        let forward_id = Uuid::new_v4().to_string();
        let info = PortForwardInfo {
            id: forward_id.clone(),
            connection_id: registration.connection_id,
            connection_name: registration.connection_name,
            listen_address: registration.listen_address,
            mode: registration.mode,
            target_address: registration.target_address,
            status: PortForwardStatus::Running,
        };
        self.port_forwards
            .lock()
            .map_err(|_| anyhow::anyhow!("端口转发状态不可用"))?
            .insert(
                forward_id,
                ManagedPortForward {
                    control: registration.control,
                    info: info.clone(),
                },
            );
        Ok(PortForwardStartResult::Started { forward: info })
    }

    fn map_forward_open_error(
        &self,
        connection_id: &str,
        error: LocalForwardOpenError,
    ) -> Result<PortForwardStartResult> {
        match error {
            LocalForwardOpenError::AuthenticationRejected => {
                Ok(PortForwardStartResult::AuthenticationRejected)
            }
            LocalForwardOpenError::HostKeyRejected {
                observed,
                expected_fingerprint,
            } => {
                self.remember_pending_host_key(
                    connection_id,
                    &observed,
                    expected_fingerprint.clone(),
                )?;
                if let Some(previous_fingerprint) = expected_fingerprint {
                    Ok(PortForwardStartResult::HostKeyChanged {
                        algorithm: observed.algorithm,
                        previous_fingerprint,
                        fingerprint: observed.fingerprint_sha256,
                    })
                } else {
                    Ok(PortForwardStartResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm,
                        fingerprint: observed.fingerprint_sha256,
                    })
                }
            }
            LocalForwardOpenError::Failed(error) => bail!("{error}"),
        }
    }

    /// 列出当前桌面进程持有的 SSH 端口转发
    pub fn list_port_forwards(&self) -> Result<Vec<PortForwardInfo>> {
        let forwards = self
            .port_forwards
            .lock()
            .map_err(|_| anyhow::anyhow!("端口转发状态不可用"))?;
        Ok(forwards
            .values()
            .map(|forward| {
                let mut info = forward.info.clone();
                info.status = if forward.control.is_running() {
                    PortForwardStatus::Running
                } else {
                    PortForwardStatus::Stopped
                };
                info
            })
            .collect())
    }

    /// 停止指定的 SSH 端口转发并释放其监听端口
    pub async fn stop_port_forward(&self, forward_id: &str) -> Result<bool> {
        let _forward_lifecycle = self.forward_lifecycle.lock().await;
        let Some(forward) = self
            .port_forwards
            .lock()
            .map_err(|_| anyhow::anyhow!("端口转发状态不可用"))?
            .remove(forward_id)
        else {
            return Ok(false);
        };
        forward.control.stop().await?;
        Ok(true)
    }

    /// 建立经过主机密钥校验的交互式 SSH PTY 会话
    pub async fn start_terminal(
        &self,
        id: &str,
        client_key: Option<&str>,
        columns: u32,
        rows: u32,
    ) -> Result<TerminalStartResult> {
        if client_key.is_some_and(|key| key.is_empty() || key.len() > 128) {
            bail!("终端标签标识无效");
        }
        let (connection, authentication, pins, binding) =
            ssh_context_with_binding(&self.store, id).await?;
        match termarc_ssh::open_terminal(termarc_ssh::TerminalOpenRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            columns,
            rows,
        })
        .await
        {
            Ok((control, output)) => {
                let _session_lifecycle = self.session_lifecycle.lock().await;
                if !self.store.record_connection_success(id).await? {
                    let _ = control.close().await;
                    bail!("连接配置已被删除，已关闭新建的终端会话");
                }
                let session_id = Uuid::new_v4().to_string();
                self.terminal_sessions
                    .lock()
                    .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
                    .insert(
                        session_id.clone(),
                        ManagedTerminalSession {
                            connection_id: id.to_owned(),
                            client_key: client_key.map(str::to_owned),
                            binding,
                            control,
                        },
                    );
                Ok(TerminalStartResult::Connected { session_id, output })
            }
            Err(TerminalOpenError::AuthenticationRejected) => {
                Ok(TerminalStartResult::AuthenticationRejected)
            }
            Err(TerminalOpenError::HostKeyRejected {
                observed,
                expected_fingerprint,
            }) => {
                self.remember_pending_host_key(id, &observed, expected_fingerprint.clone())?;
                if let Some(previous_fingerprint) = expected_fingerprint {
                    Ok(TerminalStartResult::HostKeyChanged {
                        algorithm: observed.algorithm,
                        previous_fingerprint,
                        fingerprint: observed.fingerprint_sha256,
                    })
                } else {
                    Ok(TerminalStartResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm,
                        fingerprint: observed.fingerprint_sha256,
                    })
                }
            }
            Err(TerminalOpenError::Failed(error)) => bail!("{error}"),
        }
    }

    /// 使用已保存凭据读取经过主机密钥校验的远程目录
    pub async fn list_remote_directory(
        &self,
        id: &str,
        path: &str,
    ) -> Result<RemoteDirectoryResult> {
        self.list_remote_directory_for_terminal(id, path, None)
            .await
    }

    /// 通过匹配当前连接配置的终端会话读取远程目录
    pub async fn list_remote_directory_for_terminal(
        &self,
        id: &str,
        path: &str,
        session_id: Option<&str>,
    ) -> Result<RemoteDirectoryResult> {
        self.list_remote_directory_page_for_terminal(id, path, session_id, None, None)
            .await
    }

    /// 使用当前连接读取远程目录的一页
    pub async fn list_remote_directory_page_for_terminal(
        &self,
        id: &str,
        path: &str,
        session_id: Option<&str>,
        offset: Option<u64>,
        limit: Option<usize>,
    ) -> Result<RemoteDirectoryResult> {
        let page = match (offset, limit) {
            (None, None) => None,
            (Some(offset), Some(limit))
                if offset <= termarc_ssh::MAX_MCP_DIRECTORY_OFFSET
                    && (1..=termarc_ssh::MAX_MCP_DIRECTORY_PAGE_ENTRIES).contains(&limit) =>
            {
                Some((offset, limit))
            }
            _ => return Ok(RemoteDirectoryResult::InvalidPagination),
        };
        let (connection, authentication, pins) = ssh_context(&self.store, id).await?;
        let timeout_duration = Duration::from_secs(u64::from(connection.connect_timeout_secs));
        let terminal_control = match session_id {
            Some(session_id) => self
                .terminal_sessions
                .lock()
                .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
                .get(session_id)
                .filter(|session| session.binding.matches(&connection, &pins))
                .map(|session| session.control.clone()),
            None => None,
        };
        let reused_terminal = terminal_control.is_some();
        let request = termarc_ssh::SftpDirectoryRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration,
            path,
        };
        let result = match (terminal_control, page) {
            (Some(control), Some((offset, limit))) => {
                control
                    .list_remote_directory_page(path, offset, limit, timeout_duration)
                    .await
            }
            (Some(control), None) => match control.open_sftp_session(timeout_duration).await {
                Ok(sftp) => {
                    termarc_ssh::list_remote_directory_on_session(&sftp, path, timeout_duration)
                        .await
                }
                Err(error) => Err(SftpDirectoryError::Failed(error.to_string())),
            },
            (None, Some((offset, limit))) => {
                termarc_ssh::list_remote_directory_page(request, offset, limit).await
            }
            (None, None) => termarc_ssh::list_remote_directory(request).await,
        };

        match result {
            Ok(listing) => {
                if !self.check_connection_after_ssh(id, reused_terminal).await? {
                    bail!("连接配置已被删除，远程目录读取结果已丢弃");
                }
                let entry_count = listing.entries.len() as u64;
                let next_offset = page
                    .filter(|_| listing.truncated)
                    .map(|(offset, _)| offset.saturating_add(entry_count));
                let entries = listing
                    .entries
                    .into_iter()
                    .map(|entry| RemoteDirectoryEntry {
                        name: entry.name,
                        path: entry.path,
                        kind: match entry.kind {
                            SftpEntryKind::Directory => RemoteEntryKind::Directory,
                            SftpEntryKind::File => RemoteEntryKind::File,
                            SftpEntryKind::Symlink => RemoteEntryKind::Symlink,
                            SftpEntryKind::Other => RemoteEntryKind::Other,
                        },
                        size: entry.size,
                        permissions: entry.permissions,
                        modified_at: entry.modified_at,
                    })
                    .collect();
                Ok(RemoteDirectoryResult::Listed {
                    path: listing.canonical_path,
                    entries,
                    truncated: listing.truncated,
                    next_offset,
                })
            }
            Err(SftpDirectoryError::AuthenticationRejected) => {
                Ok(RemoteDirectoryResult::AuthenticationRejected)
            }
            Err(SftpDirectoryError::HostKeyRejected {
                observed,
                expected_fingerprint,
            }) => {
                self.remember_pending_host_key(id, &observed, expected_fingerprint.clone())?;
                if let Some(previous_fingerprint) = expected_fingerprint {
                    Ok(RemoteDirectoryResult::HostKeyChanged {
                        algorithm: observed.algorithm,
                        previous_fingerprint,
                        fingerprint: observed.fingerprint_sha256,
                    })
                } else {
                    Ok(RemoteDirectoryResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm,
                        fingerprint: observed.fingerprint_sha256,
                    })
                }
            }
            Err(SftpDirectoryError::Failed(error)) => bail!("{error}"),
        }
    }

    /// 为文本预览窗口记录打开时的终端标签和连接身份
    pub async fn get_remote_text_file_preview_binding(
        &self,
        id: &str,
        session_id: &str,
    ) -> Result<Option<domain::RemoteTextFilePreviewBinding>> {
        let (_, _, _, current_binding) = ssh_context_with_binding(&self.store, id).await?;
        let sessions = self
            .terminal_sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?;
        let session = sessions
            .get(session_id)
            .filter(|session| session.binding == current_binding)
            .context("连接配置已发生变化或终端会话已断开，请重新连接后重试")?;
        let Some(client_key) = session.client_key.as_deref() else {
            return Ok(None);
        };
        let token = remote_text_preview_token(
            self.remote_text_preview_scope,
            client_key,
            &current_binding,
        )?;
        Ok(Some(domain::RemoteTextFilePreviewBinding {
            client_key: client_key.to_owned(),
            token,
        }))
    }

    async fn resolve_remote_text_file_session(
        &self,
        id: &str,
        session_id: &str,
        preview_binding: Option<&domain::RemoteTextFilePreviewBinding>,
    ) -> Result<(String, Duration, TerminalControl)> {
        let (connection, _, _, current_binding) = ssh_context_with_binding(&self.store, id).await?;
        let client_key = if let Some(preview) = preview_binding {
            let token = remote_text_preview_token(
                self.remote_text_preview_scope,
                &preview.client_key,
                &current_binding,
            )?;
            if preview.token != token {
                bail!("连接配置或主机密钥已变化，请重新打开远程文件");
            }
            Some(preview.client_key.as_str())
        } else {
            None
        };
        let sessions = self
            .terminal_sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?;
        let active_id = select_remote_text_session(
            sessions.iter().map(|(id, session)| {
                (id.as_str(), session.client_key.as_deref(), &session.binding)
            }),
            session_id,
            client_key,
            &current_binding,
        )
        .context("连接配置已发生变化或终端会话已断开，请重新连接后重试")?;
        let session = sessions.get(active_id).context("终端会话状态不可用")?;
        Ok((
            active_id.to_owned(),
            Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            session.control.clone(),
        ))
    }

    /// 通过匹配当前终端会话读取小型 UTF-8 远程文件
    pub async fn read_remote_text_file_for_terminal(
        &self,
        id: &str,
        path: &str,
        session_id: &str,
        preview_binding: Option<&domain::RemoteTextFilePreviewBinding>,
    ) -> Result<String> {
        let (_, timeout_duration, terminal_control) = self
            .resolve_remote_text_file_session(id, session_id, preview_binding)
            .await?;
        let sftp = terminal_control.open_sftp_session(timeout_duration).await?;
        let contents =
            termarc_ssh::read_remote_text_file_on_session(&sftp, path, timeout_duration).await?;
        if !self.store.has_connection_activity(id).await? {
            bail!("连接配置已被删除，远程文件读取结果已丢弃");
        }
        Ok(contents)
    }

    /// 通过匹配当前终端会话读取远程 UTF-8 文本的一页
    pub async fn read_remote_text_file_preview_page_for_terminal(
        &self,
        id: &str,
        path: &str,
        session_id: &str,
        page_number: u64,
        preview_binding: Option<&domain::RemoteTextFilePreviewBinding>,
    ) -> Result<domain::RemoteTextFilePreviewPage> {
        let (_, timeout_duration, terminal_control) = self
            .resolve_remote_text_file_session(id, session_id, preview_binding)
            .await?;
        let sftp = terminal_control.open_sftp_session(timeout_duration).await?;
        let page = termarc_ssh::read_remote_text_file_preview_page_on_session(
            &sftp,
            path,
            page_number,
            timeout_duration,
        )
        .await?;
        if !self.store.has_connection_activity(id).await? {
            bail!("连接配置已被删除，远程文件读取结果已丢弃");
        }

        Ok(domain::RemoteTextFilePreviewPage {
            content: page.content,
            file_size: page.file_size,
            page_number: page.page_number,
            page_count: page.page_count,
        })
    }

    /// 通过匹配当前终端会话原子更新远程 UTF-8 文件
    pub async fn write_remote_text_file_for_terminal(
        &self,
        id: &str,
        path: &str,
        expected_contents: &str,
        contents: &str,
        session_id: &str,
        preview_binding: Option<&domain::RemoteTextFilePreviewBinding>,
    ) -> Result<String> {
        let (active_session_id, timeout_duration, terminal_control) = self
            .resolve_remote_text_file_session(id, session_id, preview_binding)
            .await?;
        let sftp = terminal_control.open_sftp_session(timeout_duration).await?;
        termarc_ssh::write_remote_text_file_on_session(
            &sftp,
            path,
            expected_contents,
            contents,
            timeout_duration,
        )
        .await?;
        if !self.store.has_connection_activity(id).await? {
            bail!("连接配置已被删除，远程文件保存结果已丢弃");
        }
        Ok(active_session_id)
    }

    /// 读取经主机密钥校验的 Linux 指标，并按前一次采样计算使用率和速率
    pub async fn get_server_metrics(&self, id: &str) -> Result<ServerMetricsResult> {
        let (connection, authentication, pins) = ssh_context(&self.store, id).await?;
        let timeout_duration = Duration::from_secs(u64::from(connection.connect_timeout_secs));
        let terminal_control = self
            .terminal_sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
            .values()
            .find(|session| {
                session.binding.matches(&connection, &pins) && !session.control.is_closed()
            })
            .map(|session| session.control.clone());
        let reused_terminal = terminal_control.is_some();
        let snapshot = if let Some(control) = terminal_control {
            control.read_linux_metrics(timeout_duration).await?
        } else {
            match termarc_ssh::read_linux_metrics(termarc_ssh::LinuxMetricsRequest {
                hostname: &connection.hostname,
                port: connection.port,
                username: &connection.username,
                authentication,
                confirmed_pins: pins,
                timeout_duration,
                include_processes: true,
            })
            .await
            {
                Ok(snapshot) => snapshot,
                Err(termarc_ssh::LinuxMetricsError::AuthenticationRejected) => {
                    return Ok(ServerMetricsResult::AuthenticationRejected);
                }
                Err(termarc_ssh::LinuxMetricsError::HostKeyRejected {
                    observed,
                    expected_fingerprint,
                }) => {
                    self.remember_pending_host_key(id, &observed, expected_fingerprint.clone())?;
                    return Ok(if let Some(previous_fingerprint) = expected_fingerprint {
                        ServerMetricsResult::HostKeyChanged {
                            algorithm: observed.algorithm,
                            previous_fingerprint,
                            fingerprint: observed.fingerprint_sha256,
                        }
                    } else {
                        ServerMetricsResult::HostKeyConfirmationRequired {
                            algorithm: observed.algorithm,
                            fingerprint: observed.fingerprint_sha256,
                        }
                    });
                }
                Err(termarc_ssh::LinuxMetricsError::Failed(error)) => bail!("{error}"),
            }
        };
        self.complete_server_metrics_sample(id, snapshot, reused_terminal)
            .await
    }

    async fn complete_server_metrics_sample(
        &self,
        id: &str,
        snapshot: termarc_ssh::LinuxMetricsSnapshot,
        reused_terminal: bool,
    ) -> Result<ServerMetricsResult> {
        let sampled_at_unix_ms = unix_time_milliseconds()
            .inspect_err(
                |error| tracing::warn!(host_id = id, %error, "监控采样时间无效，跳过持久化"),
            )
            .ok();
        let _session_lifecycle = self.session_lifecycle.lock().await;
        if !self.check_connection_after_ssh(id, reused_terminal).await? {
            bail!("连接配置已被删除，系统指标采集结果已丢弃");
        }

        let metrics = self.server_metrics_from_snapshot(id, snapshot)?;
        if let Some(timestamp) = sampled_at_unix_ms {
            self.record_monitor_history_sample(id, &metrics, timestamp)
                .await;
        }
        Ok(ServerMetricsResult::Collected {
            metrics: Box::new(metrics),
            sampled_at_unix_ms,
        })
    }

    /// 新建 SSH 连接时登记活动，复用终端时只检查活动记录仍存在
    async fn check_connection_after_ssh(&self, id: &str, reused_terminal: bool) -> Result<bool> {
        let activity_exists = if reused_terminal {
            self.store.has_connection_activity(id).await
        } else {
            self.store.record_connection_success(id).await
        };
        activity_exists.map_err(Into::into)
    }

    async fn record_monitor_history_sample(
        &self,
        host_id: &str,
        metrics: &ServerMetrics,
        sampled_at_unix_ms: i64,
    ) {
        let retention_days = self
            .get_monitor_preferences()
            .await
            .map(|preferences| preferences.history_retention_days)
            .inspect_err(
                |error| tracing::warn!(host_id, %error, "读取监控历史保留设置失败，暂缓清理"),
            )
            .ok();
        if let Err(error) = self
            .store
            .record_monitor_history_sample(&MonitorHistorySampleInput {
                host_id: host_id.to_owned(),
                sampled_at_unix_ms,
                cpu_usage_percent: metrics.cpu_usage_percent,
                memory_usage_percent: metrics.memory_usage_percent,
                network_receive_bytes_per_second: metrics.network_receive_bytes_per_second,
                network_transmit_bytes_per_second: metrics.network_transmit_bytes_per_second,
                retention_days,
            })
            .await
        {
            tracing::warn!(host_id, %error, "保存监控历史采样失败");
        }
    }

    /// 读取指定服务器在保留期限内的监控趋势
    pub async fn get_monitor_history(
        &self,
        host_id: &str,
        range_hours: u16,
    ) -> Result<MonitorHistory> {
        if ![1, 24, 168, 720].contains(&range_hours) {
            bail!("监控趋势时间范围无效");
        }
        let preferences = self.get_monitor_preferences().await?;
        let now_unix_ms = unix_time_milliseconds()?;
        let retention_ms = i64::from(preferences.history_retention_days) * 24 * 60 * 60 * 1000;
        let retention_cutoff_unix_ms = now_unix_ms.saturating_sub(retention_ms);
        self.store
            .prune_monitor_history_before(retention_cutoff_unix_ms)
            .await?;

        let requested_range_ms = i64::from(range_hours) * 60 * 60 * 1000;
        let range_start_unix_ms = now_unix_ms
            .saturating_sub(requested_range_ms)
            .max(retention_cutoff_unix_ms);
        let point_bucket_count = 600 * 60_000;
        let step_ms =
            ((requested_range_ms + point_bucket_count - 1) / point_bucket_count).max(1) * 60_000;
        let samples = self
            .store
            .list_monitor_history(host_id, range_start_unix_ms, now_unix_ms, step_ms, 600)
            .await?;
        Ok(MonitorHistory {
            bucket_duration_ms: step_ms,
            range_end_unix_ms: now_unix_ms,
            points: samples
                .into_iter()
                .map(monitor_history_point_from_stored)
                .collect::<Result<Vec<_>>>()?,
        })
    }

    fn server_metrics_from_snapshot(
        &self,
        id: &str,
        snapshot: termarc_ssh::LinuxMetricsSnapshot,
    ) -> Result<ServerMetrics> {
        let sampled_at = Instant::now();
        let previous = {
            let mut samples = self
                .metrics_samples
                .lock()
                .map_err(|_| anyhow::anyhow!("监控采样状态不可用"))?;
            samples.insert(
                id.to_owned(),
                PreviousMetricsSample {
                    sampled_at,
                    cpu_total_ticks: snapshot.cpu_total_ticks,
                    cpu_idle_ticks: snapshot.cpu_idle_ticks,
                    network_received_bytes: snapshot.network_received_bytes,
                    network_transmitted_bytes: snapshot.network_transmitted_bytes,
                    network_interfaces: snapshot.network_interfaces.clone(),
                },
            )
        };
        let elapsed = previous
            .as_ref()
            .map(|sample| sampled_at.duration_since(sample.sampled_at));
        let cpu_usage_percent = previous.as_ref().and_then(|sample| {
            let total_delta = snapshot
                .cpu_total_ticks
                .checked_sub(sample.cpu_total_ticks)?;
            let idle_delta = snapshot.cpu_idle_ticks.checked_sub(sample.cpu_idle_ticks)?;
            (total_delta > 0 && idle_delta <= total_delta).then(|| {
                (total_delta.saturating_sub(idle_delta) as f64 / total_delta as f64) * 100.0
            })
        });
        let memory_used_bytes = snapshot.memory_total_bytes.saturating_sub(
            snapshot
                .memory_available_bytes
                .min(snapshot.memory_total_bytes),
        );
        let memory_usage_percent = (snapshot.memory_total_bytes > 0)
            .then(|| memory_used_bytes as f64 / snapshot.memory_total_bytes as f64 * 100.0);
        let swap_used_bytes = snapshot
            .swap_total_bytes
            .zip(snapshot.swap_free_bytes)
            .map(|(total, free)| total.saturating_sub(free.min(total)));
        let swap_usage_percent = snapshot
            .swap_total_bytes
            .zip(swap_used_bytes)
            .and_then(|(total, used)| (total > 0).then(|| used as f64 / total as f64 * 100.0));
        let network_interfaces = snapshot
            .network_interfaces
            .into_iter()
            .map(|interface| {
                let previous_interface = previous.as_ref().and_then(|sample| {
                    sample
                        .network_interfaces
                        .iter()
                        .find(|value| value.name == interface.name)
                });
                domain::ServerNetworkMetrics {
                    name: interface.name,
                    receive_bytes_per_second: previous_interface.and_then(|sample| {
                        elapsed.and_then(|elapsed| {
                            bytes_per_second(
                                Some(sample.received_bytes),
                                Some(interface.received_bytes),
                                elapsed,
                            )
                        })
                    }),
                    transmit_bytes_per_second: previous_interface.and_then(|sample| {
                        elapsed.and_then(|elapsed| {
                            bytes_per_second(
                                Some(sample.transmitted_bytes),
                                Some(interface.transmitted_bytes),
                                elapsed,
                            )
                        })
                    }),
                }
            })
            .collect();
        let disks = snapshot
            .disks
            .into_iter()
            .map(|disk| ServerDiskMetrics {
                mount_point: disk.mount_point,
                total_bytes: disk.total_bytes,
                used_bytes: disk.used_bytes,
                usage_percent: (disk.total_bytes > 0)
                    .then(|| disk.used_bytes as f64 / disk.total_bytes as f64 * 100.0),
            })
            .collect();
        let metrics = ServerMetrics {
            hostname: snapshot.hostname,
            os_name: snapshot.os_name,
            kernel_release: snapshot.kernel_release,
            cpu_core_count: snapshot.cpu_core_count,
            cpu_model: snapshot.cpu_model,
            architecture: snapshot.architecture,
            uptime_seconds: snapshot.uptime_seconds,
            load_average: snapshot.load_average,
            cpu_usage_percent,
            memory_total_bytes: snapshot.memory_total_bytes,
            memory_used_bytes,
            memory_usage_percent,
            swap_total_bytes: snapshot.swap_total_bytes,
            swap_used_bytes,
            swap_usage_percent,
            network_receive_bytes_per_second: previous.as_ref().and_then(|sample| {
                elapsed.and_then(|elapsed| {
                    bytes_per_second(
                        sample.network_received_bytes,
                        snapshot.network_received_bytes,
                        elapsed,
                    )
                })
            }),
            network_transmit_bytes_per_second: previous.as_ref().and_then(|sample| {
                elapsed.and_then(|elapsed| {
                    bytes_per_second(
                        sample.network_transmitted_bytes,
                        snapshot.network_transmitted_bytes,
                        elapsed,
                    )
                })
            }),
            network_interfaces,
            processes: snapshot.processes.map(|processes| {
                processes
                    .into_iter()
                    .map(|process| domain::ServerProcessMetrics {
                        pid: process.pid,
                        name: process.name,
                        cpu_usage_percent: process.cpu_usage_percent,
                        memory_used_bytes: process.memory_used_bytes,
                    })
                    .collect()
            }),
            disks,
        };
        Ok(metrics)
    }

    /// 读取持久化的监控刷新周期与告警阈值
    pub async fn get_monitor_preferences(&self) -> Result<MonitorPreferences> {
        let Some(value) = self.store.get_app_setting("monitor_preferences").await? else {
            return Ok(MonitorPreferences::default());
        };
        let preferences: MonitorPreferences =
            serde_json::from_str(&value).context("已保存的监控设置无法解析")?;
        validate_monitor_preferences(&preferences)?;
        Ok(preferences)
    }

    /// 读取持久化的终端显示偏好
    pub async fn get_terminal_preferences(&self) -> Result<TerminalPreferences> {
        let Some(value) = self.store.get_app_setting("terminal_preferences").await? else {
            return Ok(TerminalPreferences::default());
        };
        let preferences: TerminalPreferences =
            serde_json::from_str(&value).context("已保存的终端设置无法解析")?;
        validate_terminal_preferences(&preferences)?;
        Ok(preferences)
    }

    /// 校验并持久化终端显示偏好
    pub async fn save_terminal_preferences(
        &self,
        preferences: TerminalPreferences,
    ) -> Result<TerminalPreferences> {
        validate_terminal_preferences(&preferences)?;
        let value = serde_json::to_string(&preferences).context("无法编码终端设置")?;
        self.store
            .set_app_setting("terminal_preferences", &value)
            .await?;
        Ok(preferences)
    }

    /// 读取持久化的应用界面偏好
    pub async fn get_application_preferences(&self) -> Result<ApplicationPreferences> {
        let Some(value) = self
            .store
            .get_app_setting("application_preferences")
            .await?
        else {
            return Ok(ApplicationPreferences::default());
        };
        serde_json::from_str(&value).context("已保存的应用界面偏好无法解析")
    }

    /// 保存应用界面偏好
    pub async fn save_application_preferences(
        &self,
        preferences: ApplicationPreferences,
    ) -> Result<ApplicationPreferences> {
        let value = serde_json::to_string(&preferences).context("无法编码应用界面偏好")?;
        self.store
            .set_app_setting("application_preferences", &value)
            .await?;
        Ok(preferences)
    }

    /// 读取新建服务器连接的默认设置
    pub async fn get_connection_preferences(&self) -> Result<ConnectionPreferences> {
        let Some(value) = self.store.get_app_setting("connection_preferences").await? else {
            return Ok(ConnectionPreferences::default());
        };
        let preferences: ConnectionPreferences =
            serde_json::from_str(&value).context("已保存的连接默认设置无法解析")?;
        validate_connection_preferences(&preferences)?;
        Ok(preferences)
    }

    /// 校验并保存新建服务器连接的默认设置
    pub async fn save_connection_preferences(
        &self,
        preferences: ConnectionPreferences,
    ) -> Result<ConnectionPreferences> {
        validate_connection_preferences(&preferences)?;
        let value = serde_json::to_string(&preferences).context("无法编码连接默认设置")?;
        self.store
            .set_app_setting("connection_preferences", &value)
            .await?;
        Ok(preferences)
    }

    /// 校验并持久化监控刷新周期与告警阈值
    pub async fn save_monitor_preferences(
        &self,
        preferences: MonitorPreferences,
    ) -> Result<MonitorPreferences> {
        validate_monitor_preferences(&preferences)?;
        let value = serde_json::to_string(&preferences).context("无法编码监控设置")?;
        self.store
            .set_app_setting("monitor_preferences", &value)
            .await?;
        if let Ok(now_unix_ms) = unix_time_milliseconds() {
            let cutoff_unix_ms = now_unix_ms.saturating_sub(
                i64::from(preferences.history_retention_days) * 24 * 60 * 60 * 1000,
            );
            if let Err(error) = self
                .store
                .prune_monitor_history_before(cutoff_unix_ms)
                .await
            {
                tracing::warn!(%error, "调整监控历史保留期限后清理旧采样失败");
            }
        }
        Ok(preferences)
    }

    /// 读取持久化的工作区布局偏好
    pub async fn get_workspace_layout_preferences(&self) -> Result<WorkspaceLayoutPreferences> {
        let Some(value) = self
            .store
            .get_app_setting("workspace_layout_preferences")
            .await?
        else {
            return Ok(WorkspaceLayoutPreferences::default());
        };
        let preferences: WorkspaceLayoutPreferences =
            serde_json::from_str(&value).context("已保存的工作区布局无法解析")?;
        validate_workspace_layout_preferences(&preferences)?;
        Ok(preferences)
    }

    /// 校验并持久化工作区布局偏好
    pub async fn save_workspace_layout_preferences(
        &self,
        preferences: WorkspaceLayoutPreferences,
    ) -> Result<WorkspaceLayoutPreferences> {
        validate_workspace_layout_preferences(&preferences)?;
        let value = serde_json::to_string(&preferences).context("无法编码工作区布局")?;
        self.store
            .set_app_setting("workspace_layout_preferences", &value)
            .await?;
        Ok(preferences)
    }

    /// 读取 MCP 总开关和每台主机的权限范围
    pub async fn get_mcp_access_settings(&self) -> Result<McpAccessSettings> {
        let enabled = self.store.mcp_access_enabled().await?;
        let hosts = self
            .store
            .list_mcp_host_policies()
            .await?
            .into_iter()
            .map(|host| {
                let access_level = if host.enabled { host.access_level } else { 0 };
                let write_roots = if access_level >= 3 {
                    host.write_roots
                } else {
                    Vec::new()
                };
                let directory_create_enabled = access_level >= 3 && !write_roots.is_empty();
                let file_write_enabled = access_level >= 3 && !write_roots.is_empty();
                let command_action_ids = if access_level >= 1 {
                    McpCommandAction::ALL
                        .iter()
                        .map(|action| action.id().to_owned())
                        .collect()
                } else {
                    Vec::new()
                };
                let delete_enabled =
                    access_level >= 4 && host.delete_enabled && !write_roots.is_empty();
                let shell_command_enabled = access_level >= 3 && host.shell_command_enabled;
                McpHostPermission {
                    host_id: host.id,
                    name: host.name,
                    hostname: host.hostname,
                    port: host.port,
                    username: host.username,
                    access_level,
                    write_roots,
                    directory_create_enabled,
                    file_write_enabled,
                    command_action_ids,
                    delete_enabled,
                    shell_command_enabled,
                }
            })
            .collect();
        Ok(McpAccessSettings { enabled, hosts })
    }

    /// 读取最近五十条 MCP 调用审计记录
    pub async fn list_recent_mcp_audit_events(&self) -> Result<Vec<McpAuditEvent>> {
        let events = self
            .store
            .list_recent_mcp_audit_events(50)
            .await?
            .into_iter()
            .map(|event| McpAuditEvent {
                id: event.id,
                recorded_at: event.recorded_at,
                client_id: event.client_id,
                host_id: event.host_id,
                host_name: event.host_name,
                tool_name: event.tool_name,
                operation_summary: event.operation_summary,
                authorization_decision: event.authorization_decision,
                execution_result: event.execution_result,
                duration_ms: event.duration_ms,
                error_kind: event.error_kind,
            })
            .collect();
        Ok(events)
    }

    /// 列出仍可由桌面端处理的 MCP 高风险操作审批请求
    pub async fn list_pending_mcp_approval_requests(&self) -> Result<Vec<McpApprovalRequest>> {
        let requests = self
            .store
            .list_pending_mcp_approval_requests(unix_time_milliseconds()?)
            .await?;
        Ok(requests
            .into_iter()
            .map(|request| McpApprovalRequest {
                id: request.id,
                request_digest: request.request_digest,
                host_id: request.host_id,
                host_name: request.host_name,
                hostname: request.hostname,
                port: request.port,
                username: request.username,
                client_id: request.client_id,
                target_path: request.target_path,
                approval_kind: request.approval_kind,
                operation_detail: request.operation_detail,
                expires_at_unix_ms: request.expires_at_unix_ms,
            })
            .collect())
    }

    /// 仅对仍有效且摘要匹配的 MCP 审批请求写入一次性桌面决定
    pub async fn resolve_mcp_approval_request(
        &self,
        id: &str,
        request_digest: &str,
        approve: bool,
    ) -> Result<bool> {
        if id.len() > 64 || request_digest.len() != 64 {
            return Ok(false);
        }
        self.store
            .resolve_mcp_approval_request(id, request_digest, approve, unix_time_milliseconds()?)
            .await
            .context("无法记录 MCP 桌面审批决定")
    }

    /// 校验并原子保存 MCP 总开关与逐主机授权
    pub async fn save_mcp_access_settings(
        &self,
        settings: McpAccessSettings,
    ) -> Result<McpAccessSettings> {
        if settings.hosts.len() > 10_000 {
            bail!("MCP 主机授权列表过大");
        }
        let mut host_ids = HashSet::with_capacity(settings.hosts.len());
        let mut host_policies = Vec::with_capacity(settings.hosts.len());
        let mut path_root_count = 0usize;
        for host in settings.hosts {
            if host.host_id.trim().is_empty() || host.host_id.len() > 128 {
                bail!("MCP 主机授权包含无效的主机 ID");
            }
            if !host_ids.insert(host.host_id.clone()) {
                bail!("MCP 主机授权包含重复的主机 ID");
            }
            if host.access_level > 4 {
                bail!("MCP 权限等级必须介于 Level 0 和 Level 4 之间");
            }
            if host.write_roots.len() > 32 {
                bail!("每台 MCP 主机最多允许配置 32 个目录创建范围");
            }
            if host.access_level < 3
                && (!host.write_roots.is_empty()
                    || host.directory_create_enabled
                    || host.file_write_enabled
                    || host.delete_enabled)
            {
                bail!("MCP 文件写入需要逐主机启用 Level 3 或 Level 4");
            }
            if host.access_level < 3 && host.shell_command_enabled {
                bail!("任意 MCP Shell 命令需要 Level 3 或 Level 4 并逐次桌面审批");
            }
            path_root_count = path_root_count.saturating_add(host.write_roots.len());
            if path_root_count > 10_000 {
                bail!("MCP 路径授权过多");
            }
            let mut write_root_set = HashSet::with_capacity(host.write_roots.len());
            let mut write_roots = Vec::with_capacity(host.write_roots.len());
            for root in host.write_roots {
                let root =
                    termarc_ssh::normalize_mcp_write_path(&root).map_err(anyhow::Error::msg)?;
                if !write_root_set.insert(root.clone()) {
                    bail!("MCP 受控写入范围包含重复路径");
                }
                write_roots.push(root);
            }
            let write_access_enabled = host.access_level >= 3 && !write_roots.is_empty();
            let delete_enabled = host.access_level >= 4 && !write_roots.is_empty();
            host_policies.push(McpHostPolicyDraft {
                host_id: host.host_id,
                access_level: host.access_level,
                write_roots,
                directory_create_enabled: write_access_enabled,
                file_write_enabled: write_access_enabled,
                command_action_grants: Vec::new(),
                delete_enabled,
                shell_command_enabled: host.access_level >= 3 && host.shell_command_enabled,
            });
        }
        self.store
            .save_mcp_settings(settings.enabled, &host_policies)
            .await
            .context("保存 MCP 授权设置失败")?;
        self.get_mcp_access_settings().await
    }

    /// 每次调用重新检查 MCP 总开关和主机白名单后列出允许访问的主机
    pub async fn list_mcp_hosts(&self) -> Result<Vec<HostSummary>> {
        let started_at = Instant::now();
        let (enabled, hosts) = match self.store.list_mcp_host_access_snapshot().await {
            Ok(snapshot) => snapshot,
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    None,
                    "termarc_list_hosts",
                    "列出已授权主机",
                    "denied",
                    "error",
                    Some("storage"),
                )
                .await?;
                return Err(error).context("读取 MCP 授权状态失败");
            }
        };
        if !enabled {
            self.audit_mcp_call(
                started_at,
                None,
                "termarc_list_hosts",
                "列出已授权主机",
                "denied",
                "blocked",
                Some("mcp_disabled"),
            )
            .await?;
            bail!("MCP 访问已关闭");
        }

        self.audit_mcp_call(
            started_at,
            None,
            "termarc_list_hosts",
            "列出已授权主机",
            "allowed",
            "success",
            None,
        )
        .await?;
        Ok(hosts)
    }

    /// 读取当前授权主机的非敏感连接配置
    pub async fn get_mcp_host(&self, id: &str) -> Result<McpHostDetails> {
        const TOOL_NAME: &str = "termarc_get_host";
        const SUMMARY: &str = "读取已授权主机非敏感配置";
        let started_at = Instant::now();
        let stored = self
            .require_mcp_host(id, started_at, TOOL_NAME, SUMMARY)
            .await?;
        let connection = match connection_from_storage(stored) {
            Ok(connection) => connection,
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "error",
                    Some("configuration"),
                )
                .await?;
                return Err(error).context("读取 MCP 主机配置失败");
            }
        };
        let details = McpHostDetails {
            id: connection.id,
            name: connection.name,
            hostname: connection.hostname,
            port: connection.port,
            username: connection.username,
            group_name: connection.group_name,
            auth_kind: connection.auth_kind,
            connect_timeout_secs: connection.connect_timeout_secs,
            auto_reconnect: connection.auto_reconnect,
        };
        self.audit_mcp_call(
            started_at,
            Some(id),
            TOOL_NAME,
            SUMMARY,
            "allowed",
            "success",
            None,
        )
        .await?;
        Ok(details)
    }

    /// 按主机白名单重新读取 MCP 可访问的连接配置
    async fn require_mcp_host(
        &self,
        id: &str,
        started_at: Instant,
        tool_name: &str,
        operation_summary: &str,
    ) -> Result<StoredConnection> {
        self.require_mcp_host_at_least(id, 1, started_at, tool_name, operation_summary)
            .await
    }

    /// 按最低 MCP 权限等级重新验证主机并读取连接配置
    async fn require_mcp_host_at_least(
        &self,
        id: &str,
        minimum_access_level: u8,
        started_at: Instant,
        tool_name: &str,
        operation_summary: &str,
    ) -> Result<StoredConnection> {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            self.audit_mcp_call(
                started_at,
                None,
                tool_name,
                operation_summary,
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            bail!("主机 ID 格式无效");
        }

        let connection = match self
            .store
            .get_mcp_authorized_connection_at_least(id, minimum_access_level)
            .await
        {
            Ok(Some(connection)) => connection,
            Ok(None) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    tool_name,
                    operation_summary,
                    "denied",
                    "blocked",
                    Some("not_authorized"),
                )
                .await?;
                bail!("MCP 主机未授权或 MCP 访问已关闭");
            }
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    tool_name,
                    operation_summary,
                    "denied",
                    "error",
                    Some("storage"),
                )
                .await?;
                return Err(error).context("读取 MCP 主机授权失败");
            }
        };
        Ok(connection)
    }

    /// 按当前 MCP 授权快照读取连接和目录白名单
    async fn require_mcp_host_and_path_roots(
        &self,
        id: &str,
        operation: &str,
        minimum_access_level: u8,
        started_at: Instant,
        tool_name: &str,
        operation_summary: &str,
    ) -> Result<(StoredConnection, Vec<String>)> {
        if !is_valid_mcp_host_id(id) {
            self.audit_mcp_call(
                started_at,
                None,
                tool_name,
                operation_summary,
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            bail!("主机 ID 格式无效");
        }

        match self
            .store
            .get_mcp_authorized_connection_and_path_roots(id, operation, minimum_access_level)
            .await
        {
            Ok(Some(connection_and_roots)) => Ok(connection_and_roots),
            Ok(None) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    tool_name,
                    operation_summary,
                    "denied",
                    "blocked",
                    Some("not_authorized"),
                )
                .await?;
                bail!("MCP 主机未授权或 MCP 访问已关闭");
            }
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    tool_name,
                    operation_summary,
                    "denied",
                    "error",
                    Some("storage"),
                )
                .await?;
                Err(error).context("读取 MCP 主机目录授权失败")
            }
        }
    }

    /// 仅对当前已授权的主机发起 SSH 连通性探测
    pub async fn test_mcp_connection(&self, id: &str) -> Result<ConnectionTestResult> {
        let started_at = Instant::now();
        let connection = self
            .require_mcp_host(
                id,
                started_at,
                "termarc_test_connection",
                "测试已授权主机 SSH 连通性",
            )
            .await?;

        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        "termarc_test_connection",
                        "测试已授权主机 SSH 连通性",
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP SSH 连接测试失败");
                }
            };

        let probe = termarc_ssh::test_connection(
            &connection.hostname,
            connection.port,
            &connection.username,
            authentication,
            pins,
            Duration::from_secs(u64::from(connection.connect_timeout_secs)),
        )
        .await;
        let (result, execution_result, error_kind) = match probe {
            Ok(ProbeResult::Authenticated) => {
                (ConnectionTestResult::Authenticated, "success", None)
            }
            Ok(ProbeResult::AuthenticationRejected) => (
                ConnectionTestResult::AuthenticationRejected,
                "failure",
                Some("authentication"),
            ),
            Ok(ProbeResult::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => (
                ConnectionTestResult::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                },
                "blocked",
                Some("host_key_confirmation_required"),
            ),
            Ok(ProbeResult::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => (
                ConnectionTestResult::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                },
                "blocked",
                Some("host_key_changed"),
            ),
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    "termarc_test_connection",
                    "测试已授权主机 SSH 连通性",
                    "allowed",
                    "error",
                    Some("connection"),
                )
                .await?;
                return Err(error).context("MCP SSH 连通性测试失败");
            }
        };

        self.audit_mcp_call(
            started_at,
            Some(id),
            "termarc_test_connection",
            "测试已授权主机 SSH 连通性",
            "allowed",
            execution_result,
            error_kind,
        )
        .await?;
        Ok(result)
    }

    /// 读取当前已授权主机的 Linux 系统指标
    pub async fn get_mcp_server_metrics(&self, id: &str) -> Result<ServerMetricsResult> {
        self.get_mcp_metrics_for_tool(id, "termarc_get_metrics", "读取已授权主机 Linux 指标")
            .await
    }

    /// 执行按主机单独授权的固定只读诊断动作
    pub async fn execute_mcp_command_action(
        &self,
        id: &str,
        action_id: &str,
    ) -> Result<McpCommandExecution> {
        const TOOL_NAME: &str = "termarc_execute_command";

        let started_at = Instant::now();
        if !is_valid_mcp_host_id(id) {
            self.audit_mcp_call(
                started_at,
                None,
                TOOL_NAME,
                "执行固定只读诊断动作",
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            bail!("MCP 主机 ID 格式无效");
        }

        let action = if action_id.len() <= 64 {
            McpCommandAction::parse(action_id)
        } else {
            None
        };
        let Some(action) = action else {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                "执行固定只读诊断动作",
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            bail!("MCP 固定只读诊断动作无效");
        };
        let operation_summary = match action {
            McpCommandAction::ListProcesses => "读取已授权主机进程列表",
            McpCommandAction::ListListeningPorts => "读取已授权主机监听端口",
            McpCommandAction::ListServices => "读取已授权主机运行服务",
        };

        let connection = match self.store.get_mcp_authorized_command(id).await {
            Ok(Some(connection)) => connection,
            Ok(None) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    operation_summary,
                    "denied",
                    "blocked",
                    Some("not_authorized"),
                )
                .await?;
                bail!("MCP 主机未授权此固定只读诊断动作");
            }
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    operation_summary,
                    "denied",
                    "error",
                    Some("storage"),
                )
                .await?;
                return Err(error).context("读取 MCP 固定动作授权失败");
            }
        };

        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        TOOL_NAME,
                        operation_summary,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 固定只读动作失败");
                }
            };

        let audit_id = self
            .begin_mcp_operation_audit(id, TOOL_NAME, operation_summary)
            .await?;
        match termarc_ssh::execute_mcp_command_action(McpCommandRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            action,
        })
        .await
        {
            Ok(output) => {
                self.complete_mcp_command_execution(id, action.id(), &audit_id, started_at, output)
                    .await
            }
            Err(McpCommandError::AuthenticationRejected) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "failure",
                    Some("authentication"),
                )
                .await?;
                Ok(McpCommandExecution::AuthenticationRejected)
            }
            Err(McpCommandError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "blocked",
                    Some("host_key_confirmation_required"),
                )
                .await?;
                Ok(McpCommandExecution::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                })
            }
            Err(McpCommandError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "blocked",
                    Some("host_key_changed"),
                )
                .await?;
                Ok(McpCommandExecution::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                })
            }
            Err(McpCommandError::Failed(_)) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("command"),
                )
                .await?;
                bail!("MCP 固定只读诊断动作执行失败");
            }
        }
    }

    /// 逐次桌面批准后以 SSH 用户身份执行一条任意 Shell 命令
    pub async fn execute_mcp_shell_command(
        &self,
        id: &str,
        command: &str,
        cancellation: impl std::future::Future<Output = ()> + Send,
    ) -> Result<McpCommandExecution> {
        const TOOL_NAME: &str = "termarc_execute_command";
        const SUMMARY: &str = "请求桌面批准后执行一条远程 Shell 命令";

        let started_at = Instant::now();
        if !is_valid_mcp_host_id(id) {
            self.audit_mcp_call(
                started_at,
                None,
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            bail!("MCP 主机 ID 格式无效");
        }
        if command.trim().is_empty()
            || command.len() > MCP_SHELL_COMMAND_MAX_BYTES
            || command.chars().any(|character| {
                character == '\0' || (character.is_control() && !matches!(character, '\n' | '\t'))
            })
        {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            bail!("MCP Shell 命令为空、过长或包含不支持的控制字符");
        }

        let (connection, client_id) = match self.store.get_mcp_authorized_shell_command(id).await {
            Ok(Some(connection)) => {
                let client_id = self
                    .mcp_client_id
                    .lock()
                    .map_err(|_| anyhow::anyhow!("MCP 客户端审计身份不可用"))?
                    .clone();
                (connection, client_id)
            }
            Ok(None) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "blocked",
                    Some("not_authorized"),
                )
                .await?;
                bail!("MCP 主机未授权逐次桌面审批的 Shell 命令");
            }
            Err(error) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "error",
                    Some("storage"),
                )
                .await?;
                return Err(error).context("读取 MCP Shell 命令授权失败");
            }
        };

        let audit_id = Uuid::new_v4().to_string();
        self.store
            .record_mcp_audit_event(
                &audit_id,
                client_id.as_deref(),
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "pending",
                "awaiting_approval",
                0,
                None,
            )
            .await
            .context("请求 MCP Shell 审批前无法持久化审计记录")?;

        let request_id = Uuid::new_v4().to_string();
        let created_at_unix_ms = unix_time_milliseconds()?;
        let expires_at_unix_ms = created_at_unix_ms
            .saturating_add(i64::try_from(MCP_DELETE_APPROVAL_TTL.as_millis()).unwrap_or(i64::MAX));
        let request_digest = mcp_approval_request_digest(
            "execute_shell_command",
            &request_id,
            id,
            &connection,
            client_id.as_deref(),
            "",
            command,
            expires_at_unix_ms,
        )?;
        let created = match self
            .store
            .create_mcp_approval_request(McpApprovalRequestDraft {
                id: &request_id,
                host_id: id,
                host_name: &connection.name,
                hostname: &connection.hostname,
                port: connection.port,
                username: &connection.username,
                client_id: client_id.as_deref(),
                target_path: "",
                approval_kind: "execute_shell_command",
                operation_detail: command,
                request_digest: &request_digest,
                created_at_unix_ms,
                expires_at_unix_ms,
            })
            .await
        {
            Ok(created) => created,
            Err(error) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "error",
                    Some("approval_store"),
                )
                .await?;
                return Err(error).context("保存 MCP Shell 审批请求失败");
            }
        };
        if !created {
            self.complete_mcp_operation_audit(
                &audit_id,
                started_at,
                "denied",
                "blocked",
                Some("approval_queue_full"),
            )
            .await?;
            return Ok(McpCommandExecution::ApprovalQueueFull);
        }

        let mut cancellation = Box::pin(cancellation);
        let decision = match self
            .wait_for_mcp_approval(&request_id, &request_digest, &mut cancellation)
            .await
        {
            Ok(decision) => decision,
            Err(error) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "error",
                    Some("approval_store"),
                )
                .await?;
                return Err(error).context("等待 MCP Shell 桌面审批失败");
            }
        };
        match decision {
            McpApprovalDecision::Approved => {}
            McpApprovalDecision::Denied => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "blocked",
                    Some("desktop_denied"),
                )
                .await?;
                return Ok(McpCommandExecution::ApprovalDenied);
            }
            McpApprovalDecision::Cancelled => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "cancelled",
                    Some("approval_cancelled"),
                )
                .await?;
                return Ok(McpCommandExecution::Cancelled);
            }
            McpApprovalDecision::Expired
            | McpApprovalDecision::Missing
            | McpApprovalDecision::Pending => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "blocked",
                    Some("approval_unavailable"),
                )
                .await?;
                return Ok(McpCommandExecution::ApprovalUnavailable);
            }
        }

        let latest_connection = match self.store.get_mcp_authorized_shell_command(id).await {
            Ok(Some(connection)) => connection,
            Ok(None) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "blocked",
                    Some("authorization_changed"),
                )
                .await?;
                return Ok(McpCommandExecution::ApprovalUnavailable);
            }
            Err(error) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "error",
                    Some("storage"),
                )
                .await?;
                return Err(error).context("审批后重新读取 MCP Shell 授权失败");
            }
        };
        let current_digest = mcp_approval_request_digest(
            "execute_shell_command",
            &request_id,
            id,
            &latest_connection,
            client_id.as_deref(),
            "",
            command,
            expires_at_unix_ms,
        )?;
        if current_digest != request_digest {
            self.complete_mcp_operation_audit(
                &audit_id,
                started_at,
                "denied",
                "blocked",
                Some("authorization_changed"),
            )
            .await?;
            return Ok(McpCommandExecution::ApprovalUnavailable);
        }

        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, latest_connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.complete_mcp_operation_audit(
                        &audit_id,
                        started_at,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP Shell 命令失败");
                }
            };
        self.complete_mcp_operation_audit(&audit_id, started_at, "allowed", "in_progress", None)
            .await?;

        let execution = tokio::select! {
            _ = cancellation.as_mut() => None,
            execution = termarc_ssh::execute_mcp_shell_command(McpShellCommandRequest {
                hostname: &connection.hostname,
                port: connection.port,
                username: &connection.username,
                authentication,
                confirmed_pins: pins,
                timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
                command,
            }) => Some(execution),
        };
        let Some(execution) = execution else {
            self.complete_mcp_operation_audit(
                &audit_id,
                started_at,
                "allowed",
                "cancelled",
                Some("cancelled"),
            )
            .await?;
            return Ok(McpCommandExecution::Cancelled);
        };
        match execution {
            Ok(output) => {
                self.complete_mcp_command_execution(
                    id,
                    "shell_command",
                    &audit_id,
                    started_at,
                    output,
                )
                .await
            }
            Err(McpCommandError::AuthenticationRejected) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "failure",
                    Some("authentication"),
                )
                .await?;
                Ok(McpCommandExecution::AuthenticationRejected)
            }
            Err(McpCommandError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "blocked",
                    Some("host_key_confirmation_required"),
                )
                .await?;
                Ok(McpCommandExecution::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                })
            }
            Err(McpCommandError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "blocked",
                    Some("host_key_changed"),
                )
                .await?;
                Ok(McpCommandExecution::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                })
            }
            Err(McpCommandError::Failed(_)) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("command"),
                )
                .await?;
                bail!("获批的 MCP Shell 命令执行失败");
            }
        }
    }

    async fn complete_mcp_command_execution(
        &self,
        id: &str,
        action_id: &str,
        audit_id: &str,
        started_at: Instant,
        output: McpCommandOutput,
    ) -> Result<McpCommandExecution> {
        let success = output.exit_status == Some(0);
        match self.store.record_connection_success(id).await {
            Ok(true) => {}
            Ok(false) => {
                self.complete_mcp_operation_audit(
                    audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("storage"),
                )
                .await?;
                bail!("连接配置已删除，MCP 命令结果无法关联到主机");
            }
            Err(error) => {
                self.complete_mcp_operation_audit(
                    audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("storage"),
                )
                .await?;
                return Err(error).context("保存 MCP 主机连接状态失败");
            }
        }

        self.complete_mcp_operation_audit(
            audit_id,
            started_at,
            "allowed",
            if success { "success" } else { "failure" },
            if success { None } else { Some("remote_exit") },
        )
        .await?;
        Ok(if success {
            McpCommandExecution::Executed {
                action_id: action_id.to_owned(),
                exit_status: output.exit_status,
                stdout: output.stdout,
                stderr: output.stderr,
                truncated: output.truncated,
            }
        } else {
            McpCommandExecution::RemoteCommandFailed {
                action_id: action_id.to_owned(),
                exit_status: output.exit_status,
                stdout: output.stdout,
                stderr: output.stderr,
                truncated: output.truncated,
            }
        })
    }

    /// 读取当前已授权主机的基础系统信息
    pub async fn get_mcp_system_info(&self, id: &str) -> Result<ServerSystemInfoResult> {
        let result = self
            .get_mcp_metrics_for_tool(
                id,
                "termarc_get_system_info",
                "读取已授权主机 Linux 系统信息",
            )
            .await?;
        Ok(result.into())
    }

    /// 在 Level 2 及以上权限内按页浏览远程目录
    pub async fn list_mcp_directory(
        &self,
        id: &str,
        path: &str,
        offset: Option<u64>,
        limit: Option<u32>,
    ) -> Result<RemoteDirectoryResult> {
        const TOOL_NAME: &str = "termarc_list_directory";
        const SUMMARY: &str = "浏览已授权主机的远程目录";
        let started_at = Instant::now();
        let offset = offset.unwrap_or_default();
        let limit = limit.unwrap_or(termarc_ssh::MAX_MCP_DIRECTORY_PAGE_ENTRIES as u32);
        if offset > termarc_ssh::MAX_MCP_DIRECTORY_OFFSET
            || !(1..=termarc_ssh::MAX_MCP_DIRECTORY_PAGE_ENTRIES as u32).contains(&limit)
        {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("invalid_pagination"),
            )
            .await?;
            return Ok(RemoteDirectoryResult::InvalidPagination);
        }
        let normalized_path = match termarc_ssh::normalize_mcp_read_path(path) {
            Ok(path) => path,
            Err(_) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "blocked",
                    Some("invalid_path"),
                )
                .await?;
                return Ok(RemoteDirectoryResult::PathNotAllowed);
            }
        };
        let connection = self
            .require_mcp_host_at_least(id, 2, started_at, TOOL_NAME, SUMMARY)
            .await?;
        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        TOOL_NAME,
                        SUMMARY,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 远程目录读取失败");
                }
            };

        let listing = termarc_ssh::list_mcp_remote_directory(
            termarc_ssh::SftpDirectoryRequest {
                hostname: &connection.hostname,
                port: connection.port,
                username: &connection.username,
                authentication,
                confirmed_pins: pins,
                timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
                path: &normalized_path,
            },
            offset,
            limit as usize,
        )
        .await;
        let result = match listing {
            Ok(listing) => {
                if !self.store.record_connection_success(id).await? {
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        TOOL_NAME,
                        SUMMARY,
                        "allowed",
                        "error",
                        Some("storage"),
                    )
                    .await?;
                    bail!("连接配置已被删除，MCP 目录读取结果已丢弃");
                }
                let next_offset = if listing.truncated {
                    let candidate = offset.saturating_add(listing.entries.len() as u64);
                    (candidate <= termarc_ssh::MAX_MCP_DIRECTORY_OFFSET).then_some(candidate)
                } else {
                    None
                };
                let entries = listing
                    .entries
                    .into_iter()
                    .map(|entry| RemoteDirectoryEntry {
                        name: entry.name,
                        path: entry.path,
                        kind: match entry.kind {
                            SftpEntryKind::Directory => RemoteEntryKind::Directory,
                            SftpEntryKind::File => RemoteEntryKind::File,
                            SftpEntryKind::Symlink => RemoteEntryKind::Symlink,
                            SftpEntryKind::Other => RemoteEntryKind::Other,
                        },
                        size: entry.size,
                        permissions: entry.permissions,
                        modified_at: entry.modified_at,
                    })
                    .collect();
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "success",
                    None,
                )
                .await?;
                RemoteDirectoryResult::Listed {
                    path: listing.canonical_path,
                    entries,
                    truncated: listing.truncated,
                    next_offset,
                }
            }
            Err(termarc_ssh::SftpDirectoryError::AuthenticationRejected) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "failure",
                    Some("authentication"),
                )
                .await?;
                RemoteDirectoryResult::AuthenticationRejected
            }
            Err(termarc_ssh::SftpDirectoryError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "blocked",
                    Some("host_key_confirmation_required"),
                )
                .await?;
                RemoteDirectoryResult::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                }
            }
            Err(termarc_ssh::SftpDirectoryError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "blocked",
                    Some("host_key_changed"),
                )
                .await?;
                RemoteDirectoryResult::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                }
            }
            Err(termarc_ssh::SftpDirectoryError::Failed(_)) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "error",
                    Some("sftp"),
                )
                .await?;
                bail!("MCP 远程目录读取失败");
            }
        };
        Ok(result)
    }

    /// 在 Level 2 及以上权限内读取受大小和路径限制的 UTF-8 文件
    pub async fn read_mcp_file(
        &self,
        id: &str,
        path: &str,
        offset: Option<u64>,
        limit: Option<u32>,
    ) -> Result<McpReadFileResult> {
        const TOOL_NAME: &str = "termarc_read_file";
        const SUMMARY: &str = "读取已授权主机的 UTF-8 文本文件";
        let started_at = Instant::now();
        let offset = offset.unwrap_or_default();
        let limit = limit.unwrap_or(termarc_ssh::MAX_MCP_TEXT_FILE_PAGE_BYTES as u32);
        if !(4..=termarc_ssh::MAX_MCP_TEXT_FILE_PAGE_BYTES as u32).contains(&limit) {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("invalid_page_size"),
            )
            .await?;
            return Ok(McpReadFileResult::InvalidRange);
        }
        let normalized_path = match termarc_ssh::normalize_mcp_read_path(path) {
            Ok(path) if path != "/" => path,
            _ => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "blocked",
                    Some("invalid_path"),
                )
                .await?;
                return Ok(McpReadFileResult::PathNotAllowed);
            }
        };
        let connection = self
            .require_mcp_host_at_least(id, 2, started_at, TOOL_NAME, SUMMARY)
            .await?;
        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        TOOL_NAME,
                        SUMMARY,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 文本文件读取失败");
                }
            };
        let read = termarc_ssh::read_mcp_remote_text_file(termarc_ssh::SftpTextFileRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            path: &normalized_path,
            offset,
            limit: limit as usize,
        })
        .await;
        let result = match read {
            Ok(page) => {
                if !self.store.record_connection_success(id).await? {
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        TOOL_NAME,
                        SUMMARY,
                        "allowed",
                        "error",
                        Some("storage"),
                    )
                    .await?;
                    bail!("连接配置已被删除，MCP 文件读取结果已丢弃");
                }
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "success",
                    None,
                )
                .await?;
                McpReadFileResult::Read {
                    path: normalized_path,
                    content: page.content,
                    offset,
                    bytes_read: page.bytes_read,
                    file_size: page.file_size,
                    next_offset: page.next_offset,
                }
            }
            Err(termarc_ssh::SftpDirectoryError::AuthenticationRejected) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "failure",
                    Some("authentication"),
                )
                .await?;
                McpReadFileResult::AuthenticationRejected
            }
            Err(termarc_ssh::SftpDirectoryError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "blocked",
                    Some("host_key_confirmation_required"),
                )
                .await?;
                McpReadFileResult::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                }
            }
            Err(termarc_ssh::SftpDirectoryError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "blocked",
                    Some("host_key_changed"),
                )
                .await?;
                McpReadFileResult::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                }
            }
            Err(termarc_ssh::SftpDirectoryError::Failed(_)) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "allowed",
                    "error",
                    Some("sftp"),
                )
                .await?;
                bail!("MCP 远程文本文件读取失败");
            }
        };
        Ok(result)
    }

    async fn get_mcp_metrics_for_tool(
        &self,
        id: &str,
        tool_name: &str,
        operation_summary: &str,
    ) -> Result<ServerMetricsResult> {
        let started_at = Instant::now();
        let connection = self
            .require_mcp_host(id, started_at, tool_name, operation_summary)
            .await?;
        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.audit_mcp_call(
                        started_at,
                        Some(id),
                        tool_name,
                        operation_summary,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 指标采集失败");
                }
            };

        let collected = termarc_ssh::read_linux_metrics(termarc_ssh::LinuxMetricsRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            include_processes: false,
        })
        .await;
        let (result, execution_result, error_kind) = match collected {
            Ok(snapshot) => {
                match self.store.record_connection_success(id).await {
                    Ok(true) => {}
                    Ok(false) => {
                        self.audit_mcp_call(
                            started_at,
                            Some(id),
                            tool_name,
                            operation_summary,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        bail!("连接配置已被删除，MCP 指标采集结果已丢弃");
                    }
                    Err(error) => {
                        self.audit_mcp_call(
                            started_at,
                            Some(id),
                            tool_name,
                            operation_summary,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        return Err(error).context("保存 MCP 主机连接状态失败");
                    }
                }
                match self.server_metrics_from_snapshot(id, snapshot) {
                    Ok(metrics) => (
                        ServerMetricsResult::Collected {
                            metrics: Box::new(metrics),
                            sampled_at_unix_ms: None,
                        },
                        "success",
                        None,
                    ),
                    Err(error) => {
                        self.audit_mcp_call(
                            started_at,
                            Some(id),
                            tool_name,
                            operation_summary,
                            "allowed",
                            "error",
                            Some("metrics"),
                        )
                        .await?;
                        return Err(error).context("整理 MCP 指标采集结果失败");
                    }
                }
            }
            Err(termarc_ssh::LinuxMetricsError::AuthenticationRejected) => (
                ServerMetricsResult::AuthenticationRejected,
                "failure",
                Some("authentication"),
            ),
            Err(termarc_ssh::LinuxMetricsError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => (
                ServerMetricsResult::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                },
                "blocked",
                Some("host_key_confirmation_required"),
            ),
            Err(termarc_ssh::LinuxMetricsError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => (
                ServerMetricsResult::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                },
                "blocked",
                Some("host_key_changed"),
            ),
            Err(termarc_ssh::LinuxMetricsError::Failed(_)) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    tool_name,
                    operation_summary,
                    "allowed",
                    "error",
                    Some("metrics"),
                )
                .await?;
                bail!("Linux 指标采集失败");
            }
        };

        self.audit_mcp_call(
            started_at,
            Some(id),
            tool_name,
            operation_summary,
            "allowed",
            execution_result,
            error_kind,
        )
        .await?;
        Ok(result)
    }

    /// 在单台主机的 Level 3 写入范围内创建空目录
    pub async fn create_mcp_directory(
        &self,
        id: &str,
        path: &str,
    ) -> Result<McpCreateDirectoryResult> {
        let started_at = Instant::now();
        const TOOL_NAME: &str = "termarc_create_directory";
        const SUMMARY: &str = "在已授权目录中创建空目录";

        let (connection, write_roots) = self
            .require_mcp_host_and_path_roots(
                id,
                "create_directory",
                3,
                started_at,
                TOOL_NAME,
                SUMMARY,
            )
            .await?;
        let normalized_path = match termarc_ssh::normalize_mcp_write_path(path) {
            Ok(path) => path,
            Err(_) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "blocked",
                    Some("invalid_path"),
                )
                .await?;
                return Ok(McpCreateDirectoryResult::PathNotAllowed);
            }
        };
        if write_roots.is_empty() {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("no_path_grant"),
            )
            .await?;
            return Ok(McpCreateDirectoryResult::PathNotAllowed);
        }

        let audit_id = self
            .begin_mcp_operation_audit(id, TOOL_NAME, SUMMARY)
            .await?;

        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.complete_mcp_operation_audit(
                        &audit_id,
                        started_at,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 目录创建失败");
                }
            };

        let mutation = termarc_ssh::mutate_remote_path(termarc_ssh::SftpMutationRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            mutation: termarc_ssh::SftpMutation::CreateDirectoryWithinRoots {
                path: normalized_path,
                allowed_roots: write_roots,
            },
        })
        .await;

        let (result, decision, execution_result, error_kind) = match mutation {
            Ok(outcome) => {
                match self.store.record_connection_success(id).await {
                    Ok(true) => {}
                    Ok(false) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        bail!("连接配置已被删除，MCP 目录创建结果已丢弃");
                    }
                    Err(error) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        return Err(error).context("保存 MCP 主机连接状态失败");
                    }
                }
                match outcome {
                    termarc_ssh::SftpMutationOutcome::Created(path) => (
                        McpCreateDirectoryResult::Created { path },
                        "allowed",
                        "success",
                        None,
                    ),
                    termarc_ssh::SftpMutationOutcome::DestinationExists(path) => (
                        McpCreateDirectoryResult::DestinationExists { path },
                        "allowed",
                        "failure",
                        Some("destination_exists"),
                    ),
                    termarc_ssh::SftpMutationOutcome::PathNotAllowed => (
                        McpCreateDirectoryResult::PathNotAllowed,
                        "denied",
                        "blocked",
                        Some("path_not_allowed"),
                    ),
                    termarc_ssh::SftpMutationOutcome::ContentNotAllowed => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "denied",
                            "blocked",
                            Some("unexpected_content"),
                        )
                        .await?;
                        bail!("MCP 目录创建返回了文件内容状态");
                    }
                    termarc_ssh::SftpMutationOutcome::Updated(_) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("unexpected_result"),
                        )
                        .await?;
                        bail!("MCP 目录创建返回了文本文件更新结果");
                    }
                    termarc_ssh::SftpMutationOutcome::Completed
                    | termarc_ssh::SftpMutationOutcome::CompletedWithWarning => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("unexpected_result"),
                        )
                        .await?;
                        bail!("MCP 目录创建返回了无目标路径的结果");
                    }
                }
            }
            Err(termarc_ssh::SftpMutationError::AuthenticationRejected) => (
                McpCreateDirectoryResult::AuthenticationRejected,
                "allowed",
                "failure",
                Some("authentication"),
            ),
            Err(termarc_ssh::SftpMutationError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => (
                McpCreateDirectoryResult::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                },
                "allowed",
                "blocked",
                Some("host_key_confirmation_required"),
            ),
            Err(termarc_ssh::SftpMutationError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => (
                McpCreateDirectoryResult::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                },
                "allowed",
                "blocked",
                Some("host_key_changed"),
            ),
            Err(termarc_ssh::SftpMutationError::Failed(_)) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("sftp"),
                )
                .await?;
                bail!("MCP SFTP 目录创建失败");
            }
        };

        self.complete_mcp_operation_audit(
            &audit_id,
            started_at,
            decision,
            execution_result,
            error_kind,
        )
        .await?;
        Ok(result)
    }

    /// 在单台主机的 Level 3 写入范围内独占新建 UTF-8 文本文件
    pub async fn write_mcp_file(
        &self,
        id: &str,
        path: &str,
        content: &str,
        expected_content: Option<&str>,
    ) -> Result<McpWriteFileResult> {
        let started_at = Instant::now();
        const TOOL_NAME: &str = "termarc_write_file";
        const SUMMARY: &str = "在已授权目录中新建或编辑文本文件";

        let (connection, write_roots) = self
            .require_mcp_host_and_path_roots(id, "write_file", 3, started_at, TOOL_NAME, SUMMARY)
            .await?;
        let normalized_path = match termarc_ssh::normalize_mcp_write_path(path) {
            Ok(path) => path,
            Err(_) => {
                self.audit_mcp_call(
                    started_at,
                    Some(id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "blocked",
                    Some("invalid_path"),
                )
                .await?;
                return Ok(McpWriteFileResult::PathNotAllowed);
            }
        };
        if content.len() > termarc_ssh::MCP_FILE_WRITE_MAX_BYTES
            || content.contains('\0')
            || expected_content.is_some_and(|previous| {
                previous.len() > termarc_ssh::REMOTE_TEXT_FILE_MAX_BYTES || previous.contains('\0')
            })
        {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("content_rejected"),
            )
            .await?;
            return Ok(McpWriteFileResult::ContentRejected);
        }
        if write_roots.is_empty() {
            self.audit_mcp_call(
                started_at,
                Some(id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("no_path_grant"),
            )
            .await?;
            return Ok(McpWriteFileResult::PathNotAllowed);
        }

        let audit_id = self
            .begin_mcp_operation_audit(id, TOOL_NAME, SUMMARY)
            .await?;

        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.complete_mcp_operation_audit(
                        &audit_id,
                        started_at,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 文件写入失败");
                }
            };

        let mutation_kind = match expected_content {
            Some(expected_contents) => termarc_ssh::SftpMutation::UpdateFileWithinRoots {
                path: normalized_path,
                expected_contents: expected_contents.to_owned(),
                contents: content.to_owned(),
                allowed_roots: write_roots,
            },
            None => termarc_ssh::SftpMutation::CreateFileWithinRoots {
                path: normalized_path,
                contents: content.as_bytes().to_vec(),
                allowed_roots: write_roots,
            },
        };
        let mutation = termarc_ssh::mutate_remote_path(termarc_ssh::SftpMutationRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            mutation: mutation_kind,
        })
        .await;

        let (result, decision, execution_result, error_kind) = match mutation {
            Ok(outcome) => {
                match self.store.record_connection_success(id).await {
                    Ok(true) => {}
                    Ok(false) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        bail!("连接配置已被删除，MCP 文件创建结果已丢弃");
                    }
                    Err(error) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        return Err(error).context("保存 MCP 主机连接状态失败");
                    }
                }
                match outcome {
                    termarc_ssh::SftpMutationOutcome::Created(path) => (
                        McpWriteFileResult::Created {
                            path,
                            bytes_written: content.len(),
                        },
                        "allowed",
                        "success",
                        None,
                    ),
                    termarc_ssh::SftpMutationOutcome::DestinationExists(path) => (
                        McpWriteFileResult::DestinationExists { path },
                        "allowed",
                        "failure",
                        Some("destination_exists"),
                    ),
                    termarc_ssh::SftpMutationOutcome::Updated(path) => (
                        McpWriteFileResult::Updated {
                            path,
                            bytes_written: content.len(),
                        },
                        "allowed",
                        "success",
                        None,
                    ),
                    termarc_ssh::SftpMutationOutcome::PathNotAllowed => (
                        McpWriteFileResult::PathNotAllowed,
                        "denied",
                        "blocked",
                        Some("path_not_allowed"),
                    ),
                    termarc_ssh::SftpMutationOutcome::ContentNotAllowed => (
                        McpWriteFileResult::ContentRejected,
                        "denied",
                        "blocked",
                        Some("content_rejected"),
                    ),
                    termarc_ssh::SftpMutationOutcome::Completed
                    | termarc_ssh::SftpMutationOutcome::CompletedWithWarning => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("unexpected_result"),
                        )
                        .await?;
                        bail!("MCP 文件创建返回了无目标路径的结果");
                    }
                }
            }
            Err(termarc_ssh::SftpMutationError::AuthenticationRejected) => (
                McpWriteFileResult::AuthenticationRejected,
                "allowed",
                "failure",
                Some("authentication"),
            ),
            Err(termarc_ssh::SftpMutationError::HostKeyRejected {
                observed,
                expected_fingerprint: None,
            }) => (
                McpWriteFileResult::HostKeyConfirmationRequired {
                    algorithm: observed.algorithm,
                    fingerprint: observed.fingerprint_sha256,
                },
                "allowed",
                "blocked",
                Some("host_key_confirmation_required"),
            ),
            Err(termarc_ssh::SftpMutationError::HostKeyRejected {
                observed,
                expected_fingerprint: Some(previous_fingerprint),
            }) => (
                McpWriteFileResult::HostKeyChanged {
                    algorithm: observed.algorithm,
                    previous_fingerprint,
                    fingerprint: observed.fingerprint_sha256,
                },
                "allowed",
                "blocked",
                Some("host_key_changed"),
            ),
            Err(termarc_ssh::SftpMutationError::Failed(_)) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("sftp"),
                )
                .await?;
                bail!("MCP SFTP 文件创建失败");
            }
        };

        self.complete_mcp_operation_audit(
            &audit_id,
            started_at,
            decision,
            execution_result,
            error_kind,
        )
        .await?;
        Ok(result)
    }

    /// 删除经路径授权且由桌面用户单次批准的远程文件或空目录
    pub async fn delete_mcp_path(
        &self,
        host_id: &str,
        path: &str,
        cancellation: impl std::future::Future<Output = ()> + Send,
    ) -> Result<McpDeletePathResult> {
        let started_at = Instant::now();
        const TOOL_NAME: &str = "termarc_delete_path";
        const SUMMARY: &str = "请求桌面批准后删除一个远程路径";
        if !is_valid_mcp_host_id(host_id) {
            self.audit_mcp_call(
                started_at,
                None,
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("invalid_argument"),
            )
            .await?;
            return Ok(McpDeletePathResult::PathNotAllowed);
        }
        let (connection, delete_roots) =
            match self.store.get_mcp_authorized_delete_path(host_id).await {
                Ok(Some(authorization)) => authorization,
                Ok(None) => {
                    self.audit_mcp_call(
                        started_at,
                        Some(host_id),
                        TOOL_NAME,
                        SUMMARY,
                        "denied",
                        "blocked",
                        Some("not_authorized"),
                    )
                    .await?;
                    return Ok(McpDeletePathResult::PathNotAllowed);
                }
                Err(error) => {
                    self.audit_mcp_call(
                        started_at,
                        Some(host_id),
                        TOOL_NAME,
                        SUMMARY,
                        "denied",
                        "error",
                        Some("storage"),
                    )
                    .await?;
                    return Err(error).context("读取 MCP 删除授权失败");
                }
            };
        let normalized_path = match termarc_ssh::normalize_mcp_write_path(path) {
            Ok(path) => path,
            Err(_) => {
                self.audit_mcp_call(
                    started_at,
                    Some(host_id),
                    TOOL_NAME,
                    SUMMARY,
                    "denied",
                    "blocked",
                    Some("invalid_path"),
                )
                .await?;
                return Ok(McpDeletePathResult::PathNotAllowed);
            }
        };
        if !delete_roots.iter().any(|root| {
            termarc_ssh::normalize_mcp_write_path(root)
                .ok()
                .is_some_and(|root| mcp_remote_path_is_strictly_within(&normalized_path, &root))
        }) {
            self.audit_mcp_call(
                started_at,
                Some(host_id),
                TOOL_NAME,
                SUMMARY,
                "denied",
                "blocked",
                Some("path_not_allowed"),
            )
            .await?;
            return Ok(McpDeletePathResult::PathNotAllowed);
        }

        let audit_id = Uuid::new_v4().to_string();
        let client_id = self
            .mcp_client_id
            .lock()
            .map_err(|_| anyhow::anyhow!("MCP 客户端审计身份不可用"))?
            .clone();
        self.store
            .record_mcp_audit_event(
                &audit_id,
                client_id.as_deref(),
                Some(host_id),
                TOOL_NAME,
                SUMMARY,
                "pending",
                "awaiting_approval",
                0,
                None,
            )
            .await
            .context("请求 MCP 删除审批前无法持久化审计记录")?;

        let request_id = Uuid::new_v4().to_string();
        let created_at_unix_ms = unix_time_milliseconds()?;
        let expires_at_unix_ms = created_at_unix_ms
            .saturating_add(i64::try_from(MCP_DELETE_APPROVAL_TTL.as_millis()).unwrap_or(i64::MAX));
        let request_digest = mcp_delete_request_digest(
            &request_id,
            host_id,
            &connection,
            client_id.as_deref(),
            &normalized_path,
            expires_at_unix_ms,
        )?;
        let created = match self
            .store
            .create_mcp_approval_request(McpApprovalRequestDraft {
                id: &request_id,
                host_id,
                host_name: &connection.name,
                hostname: &connection.hostname,
                port: connection.port,
                username: &connection.username,
                client_id: client_id.as_deref(),
                target_path: &normalized_path,
                approval_kind: "delete_path",
                operation_detail: "",
                request_digest: &request_digest,
                created_at_unix_ms,
                expires_at_unix_ms,
            })
            .await
        {
            Ok(created) => created,
            Err(error) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "error",
                    Some("approval_store"),
                )
                .await?;
                return Err(error).context("保存 MCP 删除审批请求失败");
            }
        };
        if !created {
            self.complete_mcp_operation_audit(
                &audit_id,
                started_at,
                "denied",
                "blocked",
                Some("approval_queue_full"),
            )
            .await?;
            return Ok(McpDeletePathResult::ApprovalQueueFull);
        }

        let mut cancellation = Box::pin(cancellation);
        let decision = match self
            .wait_for_mcp_approval(&request_id, &request_digest, &mut cancellation)
            .await
        {
            Ok(decision) => decision,
            Err(error) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "error",
                    Some("approval_store"),
                )
                .await?;
                return Err(error).context("等待 MCP 删除桌面审批失败");
            }
        };
        match decision {
            McpApprovalDecision::Approved => {}
            McpApprovalDecision::Denied => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "blocked",
                    Some("desktop_denied"),
                )
                .await?;
                return Ok(McpDeletePathResult::ApprovalDenied);
            }
            McpApprovalDecision::Cancelled => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "cancelled",
                    Some("approval_cancelled"),
                )
                .await?;
                return Ok(McpDeletePathResult::ApprovalUnavailable);
            }
            McpApprovalDecision::Expired | McpApprovalDecision::Missing => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "blocked",
                    Some("approval_unavailable"),
                )
                .await?;
                return Ok(McpDeletePathResult::ApprovalUnavailable);
            }
            McpApprovalDecision::Pending => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "denied",
                    "blocked",
                    Some("approval_unavailable"),
                )
                .await?;
                return Ok(McpDeletePathResult::ApprovalUnavailable);
            }
        }

        let (connection, latest_roots) =
            match self.store.get_mcp_authorized_delete_path(host_id).await {
                Ok(Some(authorization)) => authorization,
                Ok(None) => {
                    self.complete_mcp_operation_audit(
                        &audit_id,
                        started_at,
                        "denied",
                        "blocked",
                        Some("authorization_changed"),
                    )
                    .await?;
                    return Ok(McpDeletePathResult::PathNotAllowed);
                }
                Err(error) => {
                    self.complete_mcp_operation_audit(
                        &audit_id,
                        started_at,
                        "denied",
                        "error",
                        Some("storage"),
                    )
                    .await?;
                    return Err(error).context("审批后重新读取 MCP 删除授权失败");
                }
            };
        let current_digest = mcp_delete_request_digest(
            &request_id,
            host_id,
            &connection,
            client_id.as_deref(),
            &normalized_path,
            expires_at_unix_ms,
        )?;
        let path_still_allowed = latest_roots.iter().any(|root| {
            termarc_ssh::normalize_mcp_write_path(root)
                .ok()
                .is_some_and(|root| mcp_remote_path_is_strictly_within(&normalized_path, &root))
        });
        if current_digest != request_digest || !path_still_allowed {
            self.complete_mcp_operation_audit(
                &audit_id,
                started_at,
                "denied",
                "blocked",
                Some("authorization_changed"),
            )
            .await?;
            return Ok(McpDeletePathResult::PathNotAllowed);
        }

        self.complete_mcp_operation_audit(&audit_id, started_at, "allowed", "in_progress", None)
            .await?;
        let (connection, authentication, pins) =
            match mcp_ssh_context_from_connection(&self.store, connection).await {
                Ok(context) => context,
                Err(error) => {
                    let audit = mcp_context_audit(&error);
                    self.complete_mcp_operation_audit(
                        &audit_id,
                        started_at,
                        audit.decision,
                        audit.result,
                        audit.error_kind,
                    )
                    .await?;
                    return Err(error).context("准备 MCP 远程删除失败");
                }
            };
        let mutation = termarc_ssh::mutate_remote_path(termarc_ssh::SftpMutationRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            mutation: termarc_ssh::SftpMutation::DeleteWithinRoots {
                path: normalized_path.clone(),
                allowed_roots: latest_roots,
            },
        })
        .await;
        let (result, decision, execution_result, error_kind) = match mutation {
            Ok(termarc_ssh::SftpMutationOutcome::Completed) => {
                match self.store.record_connection_success(host_id).await {
                    Ok(true) => (
                        McpDeletePathResult::Deleted {
                            path: normalized_path,
                        },
                        "allowed",
                        "success",
                        None,
                    ),
                    Ok(false) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        bail!("连接配置已被删除，MCP 删除操作结果已丢弃");
                    }
                    Err(error) => {
                        self.complete_mcp_operation_audit(
                            &audit_id,
                            started_at,
                            "allowed",
                            "error",
                            Some("storage"),
                        )
                        .await?;
                        return Err(error).context("保存 MCP 删除后的主机连接状态失败");
                    }
                }
            }
            Ok(termarc_ssh::SftpMutationOutcome::PathNotAllowed) => (
                McpDeletePathResult::PathNotAllowed,
                "denied",
                "blocked",
                Some("path_not_allowed"),
            ),
            Ok(_) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("unexpected_sftp_result"),
                )
                .await?;
                bail!("MCP 删除收到不适用的 SFTP 操作结果");
            }
            Err(termarc_ssh::SftpMutationError::AuthenticationRejected) => (
                McpDeletePathResult::AuthenticationRejected,
                "allowed",
                "failure",
                Some("authentication"),
            ),
            Err(termarc_ssh::SftpMutationError::HostKeyRejected {
                observed,
                expected_fingerprint,
            }) => {
                let (result, error_kind) = match expected_fingerprint {
                    Some(previous_fingerprint) => (
                        McpDeletePathResult::HostKeyChanged {
                            algorithm: observed.algorithm,
                            previous_fingerprint,
                            fingerprint: observed.fingerprint_sha256,
                        },
                        "host_key_changed",
                    ),
                    None => (
                        McpDeletePathResult::HostKeyConfirmationRequired {
                            algorithm: observed.algorithm,
                            fingerprint: observed.fingerprint_sha256,
                        },
                        "host_key_unconfirmed",
                    ),
                };
                (result, "allowed", "blocked", Some(error_kind))
            }
            Err(termarc_ssh::SftpMutationError::Failed(_)) => {
                self.complete_mcp_operation_audit(
                    &audit_id,
                    started_at,
                    "allowed",
                    "error",
                    Some("sftp"),
                )
                .await?;
                bail!("MCP SFTP 远程删除失败");
            }
        };
        self.complete_mcp_operation_audit(
            &audit_id,
            started_at,
            decision,
            execution_result,
            error_kind,
        )
        .await?;
        Ok(result)
    }

    async fn wait_for_mcp_approval<C>(
        &self,
        request_id: &str,
        request_digest: &str,
        cancellation: &mut std::pin::Pin<Box<C>>,
    ) -> Result<McpApprovalDecision>
    where
        C: std::future::Future<Output = ()> + Send,
    {
        let wait = async {
            loop {
                match self
                    .store
                    .take_mcp_approval_decision(
                        request_id,
                        request_digest,
                        unix_time_milliseconds()?,
                    )
                    .await?
                {
                    McpApprovalDecision::Pending => {}
                    decision => return Ok(decision),
                }
                tokio::select! {
                    _ = cancellation.as_mut() => {
                        self.store.cancel_mcp_approval_request(
                            request_id,
                            request_digest,
                            unix_time_milliseconds()?,
                        ).await?;
                        let _ = self.store.take_mcp_approval_decision(
                            request_id,
                            request_digest,
                            i64::MAX,
                        ).await?;
                        return Ok(McpApprovalDecision::Cancelled);
                    }
                    _ = tokio::time::sleep(MCP_APPROVAL_POLL_INTERVAL) => {}
                }
            }
        };
        match tokio::time::timeout(MCP_DELETE_APPROVAL_TTL, wait).await {
            Ok(result) => result,
            Err(_) => {
                let decision = self
                    .store
                    .take_mcp_approval_decision(request_id, request_digest, i64::MAX)
                    .await?;
                Ok(if decision == McpApprovalDecision::Approved {
                    McpApprovalDecision::Approved
                } else {
                    McpApprovalDecision::Expired
                })
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn audit_mcp_call(
        &self,
        started_at: Instant,
        host_id: Option<&str>,
        tool_name: &str,
        operation_summary: &str,
        decision: &str,
        result: &str,
        error_kind: Option<&str>,
    ) -> Result<()> {
        let duration_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
        let client_id = self
            .mcp_client_id
            .lock()
            .map_err(|_| anyhow::anyhow!("MCP 客户端审计身份不可用"))?
            .clone();
        self.store
            .record_mcp_audit_event(
                &Uuid::new_v4().to_string(),
                client_id.as_deref(),
                host_id,
                tool_name,
                operation_summary,
                decision,
                result,
                duration_ms,
                error_kind,
            )
            .await
            .context("写入 MCP 审计记录失败")
    }

    /// 在 MCP 受控操作开始前持久化授权记录
    async fn begin_mcp_operation_audit(
        &self,
        host_id: &str,
        tool_name: &str,
        operation_summary: &str,
    ) -> Result<String> {
        let audit_id = Uuid::new_v4().to_string();
        let client_id = self
            .mcp_client_id
            .lock()
            .map_err(|_| anyhow::anyhow!("MCP 客户端审计身份不可用"))?
            .clone();
        self.store
            .record_mcp_audit_event(
                &audit_id,
                client_id.as_deref(),
                Some(host_id),
                tool_name,
                operation_summary,
                "allowed",
                "in_progress",
                0,
                None,
            )
            .await
            .context("开始 MCP 操作前无法持久化审计记录")?;
        Ok(audit_id)
    }

    /// 更新 MCP 受控操作的执行结果
    async fn complete_mcp_operation_audit(
        &self,
        audit_id: &str,
        started_at: Instant,
        decision: &str,
        result: &str,
        error_kind: Option<&str>,
    ) -> Result<()> {
        let duration_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
        self.store
            .complete_mcp_audit_event(audit_id, decision, result, duration_ms, error_kind)
            .await
            .context("更新 MCP 操作审计结果失败")
    }

    /// 执行经过凭据、主机密钥和远程路径校验的单项文件修改
    pub async fn mutate_remote_path(
        &self,
        request: RemoteFileOperationRequest,
    ) -> Result<RemoteFileOperationResult> {
        self.mutate_remote_path_for_terminal(request, None).await
    }

    /// 通过匹配当前连接配置的终端会话执行远程文件操作
    pub async fn mutate_remote_path_for_terminal(
        &self,
        request: RemoteFileOperationRequest,
        session_id: Option<&str>,
    ) -> Result<RemoteFileOperationResult> {
        let RemoteFileOperationRequest {
            connection_id,
            operation,
            path,
            name,
            destination_path,
            overwrite,
        } = request;
        let mutation = match operation {
            RemoteFileOperationKind::CreateDirectory => {
                let name = name.context("新文件夹名称不能为空")?;
                termarc_ssh::SftpMutation::CreateDirectory {
                    parent_path: path,
                    name,
                }
            }
            RemoteFileOperationKind::Rename => {
                let new_name = name.context("新文件名不能为空")?;
                termarc_ssh::SftpMutation::Rename { path, new_name }
            }
            RemoteFileOperationKind::Move => termarc_ssh::SftpMutation::Move {
                source_path: path,
                destination_path: destination_path.context("远程移动目标路径不能为空")?,
                overwrite,
            },
            RemoteFileOperationKind::Delete => termarc_ssh::SftpMutation::DeleteRecursive { path },
        };
        let (connection, authentication, pins) = ssh_context(&self.store, &connection_id).await?;
        let timeout_duration = Duration::from_secs(u64::from(connection.connect_timeout_secs));
        let terminal_control = match session_id {
            Some(session_id) => self
                .terminal_sessions
                .lock()
                .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
                .get(session_id)
                .filter(|session| session.binding.matches(&connection, &pins))
                .map(|session| session.control.clone()),
            None => None,
        };
        let reused_terminal = terminal_control.is_some();
        let result = if let Some(control) = terminal_control {
            match control.open_sftp_session(timeout_duration).await {
                Ok(sftp) => {
                    termarc_ssh::mutate_remote_path_on_session(&sftp, mutation, timeout_duration)
                        .await
                }
                Err(error) => Err(termarc_ssh::SftpMutationError::Failed(error.to_string())),
            }
        } else {
            termarc_ssh::mutate_remote_path(termarc_ssh::SftpMutationRequest {
                hostname: &connection.hostname,
                port: connection.port,
                username: &connection.username,
                authentication,
                confirmed_pins: pins,
                timeout_duration,
                mutation,
            })
            .await
        };
        match result {
            Ok(outcome) => {
                if !self
                    .check_connection_after_ssh(&connection_id, reused_terminal)
                    .await?
                {
                    bail!("连接配置已被删除，远程文件操作结果已丢弃");
                }
                match outcome {
                    termarc_ssh::SftpMutationOutcome::Completed => {
                        Ok(RemoteFileOperationResult::Completed)
                    }
                    termarc_ssh::SftpMutationOutcome::CompletedWithWarning => {
                        Ok(RemoteFileOperationResult::CompletedWithWarning)
                    }
                    termarc_ssh::SftpMutationOutcome::Created(_) => {
                        Ok(RemoteFileOperationResult::Completed)
                    }
                    termarc_ssh::SftpMutationOutcome::Updated(_) => {
                        Ok(RemoteFileOperationResult::Completed)
                    }
                    termarc_ssh::SftpMutationOutcome::DestinationExists(path) => {
                        Ok(RemoteFileOperationResult::DestinationExists { path })
                    }
                    termarc_ssh::SftpMutationOutcome::PathNotAllowed => {
                        bail!("远程文件操作超出了授权路径")
                    }
                    termarc_ssh::SftpMutationOutcome::ContentNotAllowed => {
                        bail!("远程文件操作不接受 MCP 文件内容")
                    }
                }
            }
            Err(termarc_ssh::SftpMutationError::AuthenticationRejected) => {
                Ok(RemoteFileOperationResult::AuthenticationRejected)
            }
            Err(termarc_ssh::SftpMutationError::HostKeyRejected {
                observed,
                expected_fingerprint,
            }) => {
                self.remember_pending_host_key(
                    &connection_id,
                    &observed,
                    expected_fingerprint.clone(),
                )?;
                Ok(if let Some(previous_fingerprint) = expected_fingerprint {
                    RemoteFileOperationResult::HostKeyChanged {
                        algorithm: observed.algorithm,
                        previous_fingerprint,
                        fingerprint: observed.fingerprint_sha256,
                    }
                } else {
                    RemoteFileOperationResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm,
                        fingerprint: observed.fingerprint_sha256,
                    }
                })
            }
            Err(termarc_ssh::SftpMutationError::Failed(error)) => bail!("{error}"),
        }
    }

    /// 使用已保存凭据流式传输单个文件，并提供可取消的进度
    pub async fn transfer_remote_file(
        &self,
        request: RemoteFileTransferRequest,
        progress: mpsc::Sender<SftpTransferProgress>,
    ) -> Result<FileTransferResult> {
        self.transfer_remote_file_inner(request, progress).await
    }

    async fn transfer_remote_file_inner(
        &self,
        request: RemoteFileTransferRequest,
        progress: mpsc::Sender<SftpTransferProgress>,
    ) -> Result<FileTransferResult> {
        if request.transfer_id.is_empty() || request.transfer_id.len() > 128 {
            bail!("文件传输标识无效");
        }
        // 在获取连接配置前登记，避免首个文件块写入前另一进程删除主机和凭据
        #[cfg(windows)]
        let _transferring = termarc_security::TransferMarker::for_transfer(
            file_resume::connection_marker_key(&request.connection_id),
        )
        .context("连接正在被删除，无法开始传输。")?;
        let (transfer_control, _guard) = {
            let _session_lifecycle = self.session_lifecycle.lock().await;
            let transfer_control = SftpTransferControl::new();
            {
                let mut active = self
                    .file_transfers
                    .lock()
                    .map_err(|_| anyhow::anyhow!("文件传输状态不可用"))?;
                if active.contains_key(&request.transfer_id) {
                    bail!("文件传输标识已在使用");
                }
                active.insert(
                    request.transfer_id.clone(),
                    ManagedFileTransfer {
                        connection_id: request.connection_id.clone(),
                        control: transfer_control.clone(),
                    },
                );
            }
            let guard = FileTransferGuard {
                active_transfers: self.file_transfers.clone(),
                transfer_id: request.transfer_id.clone(),
            };
            (transfer_control, guard)
        };
        let (connection, authentication, pins, current_binding) =
            ssh_context_with_binding(&self.store, &request.connection_id).await?;
        let session_matches = {
            let sessions = self
                .terminal_sessions
                .lock()
                .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?;
            file_transfer_session_is_current(
                sessions
                    .get(&request.session_id)
                    .map(|session| &session.binding),
                &current_binding,
            )
        };
        if !session_matches {
            bail!("连接配置已发生变化或终端会话已断开，请重新连接后重试");
        }

        let direction = SftpTransferDirection::from(request.direction);
        if request.resume_id.is_some() && direction == SftpTransferDirection::RemoteCopy {
            bail!("远程复制不支持续传");
        }
        let resume_binding = ResumeBinding::new(&request, current_binding);
        let local_path = match direction {
            SftpTransferDirection::Upload | SftpTransferDirection::Download => Some(PathBuf::from(
                request.local_path.context("本机文件路径不能为空")?,
            )),
            SftpTransferDirection::RemoteCopy => {
                if request.local_path.is_some() {
                    bail!("远程文件复制不能包含本机路径");
                }
                None
            }
        };
        let source_remote_path = match direction {
            SftpTransferDirection::RemoteCopy => Some(
                request
                    .source_remote_path
                    .context("远程复制源路径不能为空")?,
            ),
            SftpTransferDirection::Upload | SftpTransferDirection::Download => {
                if request.source_remote_path.is_some() {
                    bail!("本机文件传输不能包含远程复制源路径");
                }
                None
            }
        };
        if request.session_id.is_empty() || request.session_id.len() > 128 {
            bail!("文件传输所属终端会话无效");
        }
        let transfer_request = SftpTransferRequest {
            hostname: &connection.hostname,
            port: connection.port,
            username: &connection.username,
            authentication,
            confirmed_pins: pins,
            timeout_duration: Duration::from_secs(u64::from(connection.connect_timeout_secs)),
            direction,
            local_path,
            source_remote_path,
            remote_path: request.remote_path,
            overwrite: request.overwrite,
        };
        let Some((mut journal, mut resume)) = self
            .take_resume(request.resume_id.as_deref(), &resume_binding)
            .await?
        else {
            return Ok(FileTransferResult::Failed {
                error: "断点不存在或正在其他窗口使用，请重新选择文件。".to_owned(),
            });
        };
        // 有界通道避免磁盘缓慢时积压。必须等待最后一次写入完成才能清理或发布暂停状态
        let (updates, snapshots) = mpsc::channel(1);
        let (result, ()) = tokio::join!(
            termarc_ssh::transfer_with_checkpoints(
                transfer_request,
                transfer_control.clone(),
                progress,
                &mut resume,
                updates,
            ),
            journal.record(&self.store, &resume_binding, snapshots),
        );
        let saved_progress = resume.progress();
        let mut warning = None;
        if saved_progress.is_some() {
            // 恢复握手或校验期间取消时，旧断点尚未交给写入流程
            if matches!(&result, Ok(SftpTransferOutcome::Cancelled))
                && !transfer_control.is_paused()
            {
                let cleanup_warning = journal
                    .cleanup_warning(&self.store, &request.connection_id)
                    .await;
                let partial_warning = self
                    .cleanup_partial(resume_binding, resume, Some(&request.session_id))
                    .await
                    .err()
                    .map(|error| error.to_string());
                return Ok(FileTransferResult::Cancelled {
                    warning: partial_warning.or(cleanup_warning),
                });
            }
            // 仅覆盖确认等前置检查沿用旧编号，重新暂停后旧窗口不能放弃新进度
            let interrupted = matches!(
                &result,
                Err(SftpTransferError::Failed(_)) | Ok(SftpTransferOutcome::Cancelled)
            );
            let prior = if interrupted {
                None
            } else {
                request.resume_id.clone()
            };
            let saved = self
                .save_resume(journal, prior, resume_binding, resume)
                .await?;
            if saved.warning.is_some() || interrupted {
                let error = saved.warning.map(str::to_owned).or_else(|| match &result {
                    Err(SftpTransferError::Failed(reason)) => Some(reason.clone()),
                    _ => None,
                });
                return Ok(FileTransferResult::Paused {
                    resume_id: saved.id,
                    persisted: saved.persisted,
                    transferred_bytes: saved.progress.transferred_bytes,
                    total_bytes: saved.progress.total_bytes.context("断点缺少文件大小")?,
                    error,
                });
            }
        } else {
            // 文件已经提交或取消，断点清理失败不能诱导用户重放传输
            warning = journal
                .cleanup_warning(&self.store, &request.connection_id)
                .await;
        }
        match result {
            Ok(SftpTransferOutcome::Completed) => Ok(FileTransferResult::Completed { warning }),
            Ok(SftpTransferOutcome::Cancelled) => Ok(FileTransferResult::Cancelled { warning }),
            Err(SftpTransferError::AuthenticationRejected) => {
                Ok(FileTransferResult::AuthenticationRejected)
            }
            Err(SftpTransferError::HostKeyRejected {
                observed,
                expected_fingerprint,
            }) => {
                self.remember_pending_host_key(
                    &request.connection_id,
                    &observed,
                    expected_fingerprint.clone(),
                )?;
                if let Some(previous_fingerprint) = expected_fingerprint {
                    Ok(FileTransferResult::HostKeyChanged {
                        algorithm: observed.algorithm,
                        previous_fingerprint,
                        fingerprint: observed.fingerprint_sha256,
                    })
                } else {
                    Ok(FileTransferResult::HostKeyConfirmationRequired {
                        algorithm: observed.algorithm,
                        fingerprint: observed.fingerprint_sha256,
                    })
                }
            }
            // 提交阶段的冲突已经清理临时文件，不能再次使用原断点
            Err(SftpTransferError::DestinationExists(path))
                if request.resume_id.is_some() && saved_progress.is_none() =>
            {
                Ok(FileTransferResult::Failed {
                    error: format!("目标文件已存在，请刷新目录并重新确认覆盖：{path}"),
                })
            }
            Err(SftpTransferError::DestinationExists(path)) => {
                Ok(FileTransferResult::DestinationExists { path })
            }
            Err(SftpTransferError::Failed(error)) if request.resume_id.is_some() => {
                Ok(FileTransferResult::Failed { error })
            }
            Err(SftpTransferError::Failed(error)) => bail!("{error}"),
        }
    }

    /// 请求取消指定的文件传输
    pub fn cancel_file_transfer(&self, transfer_id: &str) -> Result<bool> {
        let active = self
            .file_transfers
            .lock()
            .map_err(|_| anyhow::anyhow!("文件传输状态不可用"))?;
        let Some(cancellation) = active.get(transfer_id) else {
            return Ok(false);
        };
        Ok(cancellation.control.cancel())
    }

    /// 将终端输入发送到指定 SSH 会话
    pub async fn write_terminal(&self, session_id: &str, data: Vec<u8>) -> Result<()> {
        terminal_control(&self.terminal_sessions, session_id)?
            .write(data)
            .await
    }

    /// 更新指定 SSH 会话的 PTY 尺寸
    pub async fn resize_terminal(&self, session_id: &str, columns: u32, rows: u32) -> Result<()> {
        terminal_control(&self.terminal_sessions, session_id)?
            .resize(columns, rows)
            .await
    }

    /// 主动关闭指定 SSH PTY 会话
    pub async fn close_terminal(&self, session_id: &str) -> Result<()> {
        let _session_lifecycle = self.session_lifecycle.lock().await;
        let control = self
            .terminal_sessions
            .lock()
            .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
            .remove(session_id)
            .with_context(|| format!("找不到终端会话 {session_id}"))?;
        control.control.close().await
    }

    /// 清理已经结束的 SSH 会话控制句柄
    pub fn finish_terminal(&self, session_id: &str) {
        if let Ok(mut sessions) = self.terminal_sessions.lock() {
            sessions.remove(session_id);
        }
    }

    /// 仅在用户确认本次观测到的指纹后保存或轮换主机密钥 pin
    pub async fn confirm_host_key(
        &self,
        id: &str,
        algorithm: &str,
        fingerprint: &str,
    ) -> Result<()> {
        let pending = self
            .pending_host_keys
            .lock()
            .map_err(|_| anyhow::anyhow!("主机密钥确认状态不可用"))?
            .remove(id)
            .context("没有待确认的主机密钥；请重新测试连接")?;
        if pending.observed_at.elapsed() > Duration::from_secs(300) {
            bail!("主机密钥确认已过期；请重新测试连接");
        }
        if pending.observation.algorithm != algorithm
            || pending.observation.fingerprint_sha256 != fingerprint
        {
            bail!("主机密钥与本次连接观测不匹配；请重新测试连接");
        }
        if pending.expected_fingerprint.as_deref() == Some(fingerprint) {
            bail!("主机密钥未发生变化，无需替换");
        }
        self.store
            .confirm_host_key(id, algorithm, fingerprint)
            .await?;
        if let Ok(mut samples) = self.metrics_samples.lock() {
            samples.remove(id);
        }
        Ok(())
    }
}

fn is_valid_mcp_host_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn sanitize_mcp_client_component(value: &str) -> String {
    let normalized = value
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .take(64)
        .collect::<String>();
    normalized.split_whitespace().collect::<Vec<_>>().join(" ")
}

async fn ssh_context(
    store: &Store,
    id: &str,
) -> Result<(StoredConnection, Authentication, HashMap<String, String>)> {
    let (connection, authentication, pins, _) = ssh_context_with_binding(store, id).await?;
    Ok((connection, authentication, pins))
}

async fn ssh_context_with_binding(
    store: &Store,
    id: &str,
) -> Result<(
    StoredConnection,
    Authentication,
    HashMap<String, String>,
    TerminalSessionBinding,
)> {
    let connection = store
        .get_connection(id)
        .await?
        .with_context(|| format!("找不到连接 {id}"))?;
    ssh_context_from_connection_with_binding(store, connection).await
}

async fn ssh_context_from_connection(
    store: &Store,
    connection: StoredConnection,
) -> Result<(StoredConnection, Authentication, HashMap<String, String>)> {
    let (connection, authentication, pins, _) =
        ssh_context_from_connection_with_binding(store, connection).await?;
    Ok((connection, authentication, pins))
}

async fn ssh_context_from_connection_with_binding(
    store: &Store,
    connection: StoredConnection,
) -> Result<(
    StoredConnection,
    Authentication,
    HashMap<String, String>,
    TerminalSessionBinding,
)> {
    let authentication = load_connection_authentication(&connection)?;
    let (proxy_jumps, jump_chain) = load_proxy_jump_chain_context_from_id(
        store,
        &connection.id,
        connection.jump_host_id.as_deref(),
    )
    .await?;
    let jump_pins = proxy_jumps
        .iter()
        .map(|hop| {
            hop.confirmed_pins
                .iter()
                .map(|(algorithm, pin)| (algorithm.clone(), pin.clone()))
                .collect()
        })
        .collect();
    let authentication = if proxy_jumps.is_empty() {
        authentication
    } else {
        Authentication::Routed {
            authentication: Box::new(authentication),
            proxy_jumps,
        }
    };
    let pins: HashMap<String, String> = store
        .list_host_key_pins(&connection.id)
        .await?
        .into_iter()
        .map(|pin| (pin.algorithm, pin.fingerprint_sha256))
        .collect();
    let binding = TerminalSessionBinding {
        connection: ConnectionProfileBinding::from(&connection),
        jump_chain,
        confirmed_pins: pins.clone(),
        jump_pins,
    };
    Ok((connection, authentication, pins, binding))
}

async fn mcp_ssh_context_from_connection(
    store: &Store,
    connection: StoredConnection,
) -> Result<(StoredConnection, Authentication, HashMap<String, String>)> {
    let mut next_id = connection.jump_host_id.clone();
    let mut visited = HashSet::from([connection.id.clone()]);
    while let Some(id) = next_id {
        if !visited.insert(id.clone()) {
            bail!("MCP 跳板机配置形成循环连接");
        }
        let Some(jump) = store.get_mcp_authorized_connection(&id).await? else {
            return Err(McpJumpAuthorizationDenied.into());
        };
        next_id = jump.jump_host_id;
    }
    ssh_context_from_connection(store, connection).await
}

fn load_connection_authentication(connection: &StoredConnection) -> Result<Authentication> {
    let credential_ref = connection
        .credential_ref
        .as_deref()
        .context("此连接没有凭据引用，请重新录入密码或私钥")?;
    let auth_secret = read_secret_optional(&format!("{credential_ref}:auth"))
        .context("无法访问当前 Windows 用户的连接凭据")?
        .context(
            "当前 Windows 用户的凭据管理器中没有此连接的认证信息，请编辑连接并重新录入密码或私钥",
        )?;
    match connection.auth_kind.as_str() {
        "password" => Ok(Authentication::Password(auth_secret)),
        "private_key" => Ok(Authentication::PrivateKey {
            contents: auth_secret,
            passphrase: read_secret_optional(&format!("{credential_ref}:passphrase"))
                .context("无法从 Windows 凭据管理器读取私钥口令")?,
        }),
        value => bail!("数据库中存在不支持的认证方式：{value}"),
    }
}

async fn load_proxy_jump_chain_from_id(
    store: &Store,
    target_id: &str,
    jump_host_id: Option<&str>,
) -> Result<Vec<ProxyJumpHop>> {
    Ok(
        load_proxy_jump_chain_context_from_id(store, target_id, jump_host_id)
            .await?
            .0,
    )
}

async fn load_proxy_jump_chain_context_from_id(
    store: &Store,
    target_id: &str,
    jump_host_id: Option<&str>,
) -> Result<(Vec<ProxyJumpHop>, Vec<ConnectionProfileBinding>)> {
    const MAX_PROXY_JUMPS: usize = 4;
    let mut next_id = jump_host_id.map(str::to_owned);
    let mut visited = HashSet::from([target_id.to_owned()]);
    let mut jumps = Vec::new();
    let mut jump_chain = Vec::new();
    while let Some(id) = next_id {
        if !visited.insert(id.clone()) {
            bail!("跳板机配置形成循环连接");
        }
        if jumps.len() >= MAX_PROXY_JUMPS {
            bail!("跳板机最多支持 4 个连续节点");
        }
        let connection = store
            .get_connection(&id)
            .await?
            .with_context(|| format!("找不到跳板机连接 {id}"))?;
        let authentication = load_connection_authentication(&connection)?;
        let confirmed_pins = store
            .list_host_key_pins(&connection.id)
            .await?
            .into_iter()
            .map(|pin| (pin.algorithm, pin.fingerprint_sha256))
            .collect();
        next_id = connection.jump_host_id.clone();
        jump_chain.push(ConnectionProfileBinding::from(&connection));
        jumps.push(ProxyJumpHop {
            name: connection.name,
            hostname: connection.hostname,
            port: connection.port,
            username: connection.username,
            authentication,
            confirmed_pins,
        });
    }
    jumps.reverse();
    jump_chain.reverse();
    Ok((jumps, jump_chain))
}

fn bytes_per_second(previous: Option<u64>, current: Option<u64>, elapsed: Duration) -> Option<u64> {
    let bytes = current?.checked_sub(previous?)?;
    let seconds = elapsed.as_secs_f64();
    (seconds > 0.0).then(|| (bytes as f64 / seconds).round() as u64)
}

fn validate_monitor_preferences(preferences: &MonitorPreferences) -> Result<()> {
    if ![5, 10, 15, 30, 60].contains(&preferences.refresh_interval_secs) {
        bail!("监控刷新间隔必须为 5、10、15、30 或 60 秒");
    }
    if !(1..=100).contains(&preferences.cpu_alert_percent)
        || !(1..=100).contains(&preferences.memory_alert_percent)
        || !(1..=100).contains(&preferences.disk_alert_percent)
    {
        bail!("监控告警阈值必须在 1 到 100 之间");
    }
    if ![1, 7, 30].contains(&preferences.history_retention_days) {
        bail!("监控历史保留期限必须为 1、7 或 30 天");
    }
    Ok(())
}

fn monitor_history_point_from_stored(
    sample: StoredMonitorHistorySample,
) -> Result<MonitorHistoryPoint> {
    Ok(MonitorHistoryPoint {
        sampled_at_unix_ms: sample.sampled_at_unix_ms,
        cpu_usage_percent: sample.cpu_usage_percent,
        memory_usage_percent: sample.memory_usage_percent,
        network_receive_bytes_per_second: sample
            .network_receive_bytes_per_second
            .map(u64::try_from)
            .transpose()
            .context("监控历史接收速率无效")?,
        network_transmit_bytes_per_second: sample
            .network_transmit_bytes_per_second
            .map(u64::try_from)
            .transpose()
            .context("监控历史发送速率无效")?,
    })
}

fn validate_workspace_layout_preferences(preferences: &WorkspaceLayoutPreferences) -> Result<()> {
    if !(24..=55).contains(&preferences.file_pane_share_percent) {
        bail!("文件面板高度比例必须在 24% 到 55% 之间");
    }
    Ok(())
}

fn validate_terminal_preferences(preferences: &TerminalPreferences) -> Result<()> {
    if !(12..=16).contains(&preferences.font_size) {
        bail!("终端字号必须在 12 到 16 之间");
    }
    if !matches!(
        preferences.scrollback_lines,
        1_000 | 5_000 | 10_000 | 20_000
    ) {
        bail!("终端滚动缓冲仅支持 1,000、5,000、10,000 或 20,000 行");
    }
    Ok(())
}

fn validate_connection_preferences(preferences: &ConnectionPreferences) -> Result<()> {
    if !(1..=120).contains(&preferences.default_connect_timeout_secs) {
        bail!("默认连接超时必须在 1 到 120 秒之间");
    }
    Ok(())
}

fn terminal_control(
    sessions: &Arc<Mutex<HashMap<String, ManagedTerminalSession>>>,
    session_id: &str,
) -> Result<TerminalControl> {
    sessions
        .lock()
        .map_err(|_| anyhow::anyhow!("终端会话状态不可用"))?
        .get(session_id)
        .map(|session| session.control.clone())
        .with_context(|| format!("找不到终端会话 {session_id}"))
}

fn validate_draft(draft: &ConnectionDraft) -> Result<()> {
    let name = draft.name.trim();
    if name.is_empty() || name.chars().count() > 64 {
        bail!("连接名称不能为空且不能超过 64 个字符");
    }
    validate_connection_target(draft)
}

async fn validate_proxy_jump_selection(
    store: &Store,
    target_id: Option<&str>,
    jump_host_id: Option<&str>,
) -> Result<()> {
    const MAX_PROXY_JUMPS: usize = 4;
    let Some(mut current_id) = jump_host_id.map(str::to_owned) else {
        return Ok(());
    };
    let mut visited = HashSet::new();
    let target_count = if target_id.is_some() { 1 } else { 0 };
    if let Some(target_id) = target_id {
        visited.insert(target_id.to_owned());
    }

    loop {
        if !visited.insert(current_id.clone()) {
            bail!("跳板机配置不能形成循环连接");
        }
        if visited.len() > MAX_PROXY_JUMPS + target_count {
            bail!("跳板机最多支持 4 个连续节点");
        }
        let connection = store
            .get_connection(&current_id)
            .await?
            .with_context(|| format!("找不到跳板机连接 {current_id}"))?;
        let Some(next_id) = connection.jump_host_id else {
            return Ok(());
        };
        current_id = next_id;
    }
}

fn validate_connection_target(draft: &ConnectionDraft) -> Result<()> {
    let hostname = draft.hostname.trim();
    let username = draft.username.trim();
    if hostname.is_empty() || hostname.len() > 253 || hostname.chars().any(char::is_whitespace) {
        bail!("主机地址无效");
    }
    if draft.port == 0 {
        bail!("SSH 端口必须在 1 到 65535 之间");
    }
    if username.is_empty() || username.chars().count() > 255 {
        bail!("用户名不能为空且不能超过 255 个字符");
    }
    if !(1..=120).contains(&draft.connect_timeout_secs) {
        bail!("连接超时必须在 1 到 120 秒之间");
    }
    Ok(())
}

fn validate_draft_test_id(test_id: &str) -> Result<()> {
    Uuid::parse_str(test_id).context("连接测试标识无效")?;
    Ok(())
}

fn validate_forward_target_host(host: &str) -> Result<()> {
    if host.is_empty()
        || host.len() > 253
        || !host.is_ascii()
        || host.chars().any(|character| {
            !(character.is_ascii_alphanumeric() || matches!(character, '.' | '-' | ':' | '%' | '_'))
        })
    {
        bail!("转发目标地址无效");
    }
    Ok(())
}

fn validate_remote_bind_address(address: &str) -> Result<&str> {
    let address = address.trim();
    if address.is_empty()
        || address.len() > 253
        || !address.is_ascii()
        || address.chars().any(char::is_whitespace)
        || !(address == "*"
            || address == "localhost"
            || address.parse::<std::net::IpAddr>().is_ok())
    {
        bail!("SSH 服务器监听地址必须是 IP 地址、localhost 或 *");
    }
    Ok(address)
}

fn format_forward_endpoint(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn validate_group_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 64 {
        bail!("分组名称不能为空且不能超过 64 个字符");
    }
    Ok(name)
}

fn store_credentials(
    credential_ref: &str,
    auth_kind: AuthKind,
    auth_secret: &str,
    passphrase: Option<&str>,
) -> Result<()> {
    store_secret(&format!("{credential_ref}:auth"), auth_secret)
        .context("无法将认证凭据保存到 Windows 凭据管理器")?;
    if auth_kind == AuthKind::PrivateKey
        && let Some(passphrase) = passphrase.filter(|value| !value.is_empty())
        && let Err(error) = store_secret(&format!("{credential_ref}:passphrase"), passphrase)
    {
        if let Err(cleanup_error) = delete_credentials(credential_ref) {
            return Err(error).context(format!(
                "无法将私钥口令保存到 Windows 凭据管理器，已保存凭据清理失败：{cleanup_error}"
            ));
        }
        return Err(error).context("无法将私钥口令保存到 Windows 凭据管理器");
    }
    Ok(())
}

fn delete_credentials(credential_ref: &str) -> Result<()> {
    let authentication =
        delete_secret(&format!("{credential_ref}:auth")).context("无法删除连接认证凭据");
    let passphrase =
        delete_secret(&format!("{credential_ref}:passphrase")).context("无法删除私钥口令");
    authentication?;
    passphrase?;
    Ok(())
}

fn connection_from_storage(stored: StoredConnection) -> Result<Connection> {
    let auth_kind = match stored.auth_kind.as_str() {
        "password" => AuthKind::Password,
        "private_key" => AuthKind::PrivateKey,
        value => bail!("数据库中存在不支持的认证方式：{value}"),
    };
    Ok(Connection {
        id: stored.id,
        group_id: stored.group_id,
        group_name: stored.group_name,
        name: stored.name,
        hostname: stored.hostname,
        port: stored.port,
        username: stored.username,
        jump_host_id: stored.jump_host_id,
        auth_kind,
        connect_timeout_secs: stored.connect_timeout_secs,
        auto_reconnect: stored.auto_reconnect,
        favorite: stored.favorite,
        last_connected_at: stored.last_connected_at,
    })
}

fn group_from_storage(stored: StoredGroup) -> ConnectionGroup {
    ConnectionGroup {
        id: stored.id,
        name: stored.name,
        sort_order: stored.sort_order,
        connection_count: stored.connection_count,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AppCore, ConnectionProfileBinding, ForwardRegistrationPause, ManagedForwardControl,
        ManagedPortForward, PortForwardInfo, PortForwardRegistration, RemoteFileTransferRequest,
        TerminalSessionBinding, file_transfer_session_is_current, format_forward_endpoint,
        mcp_approval_request_digest, mcp_delete_request_digest, mcp_remote_path_is_strictly_within,
        mcp_remote_path_is_within, validate_forward_target_host, validate_monitor_preferences,
        validate_remote_bind_address,
    };
    use crate::domain::{
        AuthKind, ConnectionDraft, ConnectionPreferences, McpAccessSettings, McpCommandExecution,
        McpDeletePathResult, McpHostDetails, McpHostPermission, MonitorPreferences,
        PortForwardMode, PortForwardStatus, ServerDiskMetrics, ServerMetrics, ServerMetricsResult,
        ServerSystemInfoResult,
    };
    use std::{
        collections::HashMap,
        sync::Arc,
        time::{Duration, Instant},
    };
    use termarc_ssh::{McpCommandAction, McpCommandOutput};
    use termarc_storage::{
        ConnectionStorageInput, MonitorHistorySampleInput, Store, StoredConnection,
    };
    use uuid::Uuid;

    struct TestDatabase {
        path: std::path::PathBuf,
    }

    impl TestDatabase {
        fn new() -> Self {
            Self {
                path: std::env::temp_dir()
                    .join(format!("termarc-core-test-{}.sqlite", Uuid::new_v4())),
            }
        }
    }

    impl Drop for TestDatabase {
        fn drop(&mut self) {
            let mut wal_path = self.path.as_os_str().to_os_string();
            wal_path.push("-wal");
            let mut shared_memory_path = self.path.as_os_str().to_os_string();
            shared_memory_path.push("-shm");
            let _ = std::fs::remove_file(&self.path);
            let _ = std::fs::remove_file(std::path::PathBuf::from(wal_path));
            let _ = std::fs::remove_file(std::path::PathBuf::from(shared_memory_path));
        }
    }

    #[test]
    fn terminal_session_binding_rejects_replaced_connection_credentials() {
        let connection = StoredConnection {
            id: "connection-1".to_owned(),
            group_id: None,
            group_name: None,
            name: "测试连接".to_owned(),
            hostname: "server.example".to_owned(),
            port: 22,
            username: "admin".to_owned(),
            auth_kind: "password".to_owned(),
            connect_timeout_secs: 15,
            auto_reconnect: false,
            jump_host_id: None,
            favorite: false,
            last_connected_at: None,
            credential_ref: Some("credential-old".to_owned()),
        };
        let pins = HashMap::new();
        let binding = TerminalSessionBinding {
            connection: ConnectionProfileBinding::from(&connection),
            jump_chain: Vec::new(),
            confirmed_pins: pins.clone(),
            jump_pins: Vec::new(),
        };
        let mut updated = connection.clone();
        updated.credential_ref = Some("credential-new".to_owned());

        assert!(binding.matches(&connection, &pins));
        assert!(
            !binding.matches(&updated, &pins),
            "已轮换凭据的连接不能与旧终端会话绑定匹配"
        );
        let current_binding = TerminalSessionBinding {
            connection: ConnectionProfileBinding::from(&connection),
            jump_chain: Vec::new(),
            confirmed_pins: pins,
            jump_pins: Vec::new(),
        };
        let updated_binding = TerminalSessionBinding {
            connection: ConnectionProfileBinding::from(&updated),
            jump_chain: Vec::new(),
            confirmed_pins: HashMap::new(),
            jump_pins: Vec::new(),
        };
        assert!(file_transfer_session_is_current(
            Some(&binding),
            &current_binding
        ));
        assert!(!file_transfer_session_is_current(None, &current_binding));
        assert!(!file_transfer_session_is_current(
            Some(&binding),
            &updated_binding
        ));
    }

    #[test]
    fn file_transfer_session_binding_rejects_changed_jump_host_profile() {
        let connection = StoredConnection {
            id: "connection-1".to_owned(),
            group_id: None,
            group_name: None,
            name: "测试连接".to_owned(),
            hostname: "server.example".to_owned(),
            port: 22,
            username: "admin".to_owned(),
            auth_kind: "password".to_owned(),
            connect_timeout_secs: 15,
            auto_reconnect: false,
            jump_host_id: Some("jump-1".to_owned()),
            favorite: false,
            last_connected_at: None,
            credential_ref: Some("credential-target".to_owned()),
        };
        let jump_host = StoredConnection {
            id: "jump-1".to_owned(),
            group_id: None,
            group_name: None,
            name: "跳板机".to_owned(),
            hostname: "old-jump.example".to_owned(),
            port: 22,
            username: "jump-user".to_owned(),
            auth_kind: "password".to_owned(),
            connect_timeout_secs: 15,
            auto_reconnect: false,
            jump_host_id: None,
            favorite: false,
            last_connected_at: None,
            credential_ref: Some("credential-jump".to_owned()),
        };
        let session_binding = TerminalSessionBinding {
            connection: ConnectionProfileBinding::from(&connection),
            jump_chain: vec![ConnectionProfileBinding::from(&jump_host)],
            confirmed_pins: HashMap::new(),
            jump_pins: Vec::new(),
        };
        let mut updated_jump_host = jump_host;
        updated_jump_host.hostname = "new-jump.example".to_owned();
        let current_binding = TerminalSessionBinding {
            connection: ConnectionProfileBinding::from(&connection),
            jump_chain: vec![ConnectionProfileBinding::from(&updated_jump_host)],
            confirmed_pins: HashMap::new(),
            jump_pins: Vec::new(),
        };

        assert!(
            !file_transfer_session_is_current(Some(&session_binding), &current_binding),
            "跳板机路由改变后不能让旧队列项沿用新路由"
        );
    }

    #[test]
    fn file_resume_rechecks_paths_and_route_but_accepts_a_new_session() {
        let profile = remote_text_preview_test_binding();
        let mut request = serde_json::from_value::<RemoteFileTransferRequest>(serde_json::json!({
            "transferId": "attempt-1", "connectionId": "target", "sessionId": "first",
            "direction": "download", "localPath": "C:/data.bin", "remotePath": "/data.bin", "overwrite": true
        })).unwrap();
        let original = super::ResumeBinding::new(&request, profile.clone());
        request.session_id = "reconnected".to_owned();
        request.transfer_id = "attempt-2".to_owned();
        request.overwrite = false;
        assert!(original == super::ResumeBinding::new(&request, profile.clone()));
        let mut changed = profile.clone();
        changed.jump_pins.clear();
        assert!(original != super::ResumeBinding::new(&request, changed));
        let mut changed = profile.clone();
        changed.confirmed_pins.clear();
        assert!(original != super::ResumeBinding::new(&request, changed));
        request.remote_path = "/another.bin".to_owned();
        assert!(original != super::ResumeBinding::new(&request, profile.clone()));
        request.remote_path = "/data.bin".to_owned();
        request.local_path = Some("C:/another.bin".to_owned());
        assert!(original != super::ResumeBinding::new(&request, profile));
    }

    #[test]
    fn file_resume_result_uses_the_desktop_contract() {
        assert_eq!(
            serde_json::to_value(super::FileTransferResult::Completed { warning: None }).unwrap(),
            serde_json::json!({"status":"completed"})
        );
        assert_eq!(
            serde_json::to_value(super::FileTransferResult::Cancelled {
                warning: Some("cleanup".to_owned())
            })
            .unwrap(),
            serde_json::json!({"status":"cancelled","warning":"cleanup"})
        );
        let result = super::FileTransferResult::Paused {
            resume_id: "saved".into(),
            persisted: true,
            transferred_bytes: 123,
            total_bytes: 456,
            error: None,
        };
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            serde_json::json!({
                "status": "paused", "resumeId": "saved", "persisted":true, "transferredBytes": 123, "totalBytes": 456, "error": null
            })
        );
    }

    #[cfg(windows)]
    fn resume_test_request() -> serde_json::Result<RemoteFileTransferRequest> {
        serde_json::from_value(serde_json::json!({
            "transferId": "attempt", "connectionId":"target", "sessionId":"session-before-restart",
            "direction":"upload","localPath":"C:/private-fixture.bin","remotePath":"/data/target.bin","overwrite":true
        }))
    }

    #[cfg(windows)]
    fn resume_test_state(offset: u64) -> serde_json::Result<termarc_ssh::SftpResumeState> {
        serde_json::from_value(serde_json::json!({
            "point": {
                "file":{"Upload":{"temporary":"/data/.termarc-1-2-3.tmp","target":"/data/target.bin","modified":null}},
                "total":1000,"offset":offset,"digest":vec![12u8;32]
            }
        }))
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn active_transfer_survives_exit_during_write_and_again_during_reconnect()
    -> anyhow::Result<()> {
        let db = TestDatabase::new();
        let core = monitor_test_core(&db, "target").await;
        let peer = AppCore::new(Store::open_writable(&db.path).await?);
        let binding =
            super::ResumeBinding::new(&resume_test_request()?, remote_text_preview_test_binding());
        let (mut journal, _) = core.take_resume(None, &binding).await?.unwrap();
        let (send, receive) = tokio::sync::mpsc::channel(3);
        for offset in [400, 700, 500] {
            assert!(send.try_send(resume_test_state(offset)?).is_ok());
        }
        drop(send);
        journal.record(&core.store, &binding, receive).await;
        let rows = peer.store.file_resumes("target", None).await?;
        assert_eq!(rows.len(), 1);
        let id = &rows[0].0;
        assert!(peer.list_file_resumes("target").await?.items.is_empty());
        assert!(peer.take_resume(Some(id), &binding).await.is_err());
        assert!(peer.discard_file_resume("target", id, None).await.is_err());
        assert!(peer.delete_connection("target").await.is_err());

        // 模拟传输进程异常结束，不走 pause 或 retire
        drop(journal);
        let listing = serde_json::to_value(peer.list_file_resumes("target").await?)?;
        assert_eq!(listing["items"][0]["interrupted"], true);
        assert_eq!(listing["items"][0]["transferredBytes"], 700);
        let (claim, saved) = peer.take_resume(Some(id), &binding).await?.unwrap();
        assert_eq!(saved.progress().unwrap().transferred_bytes, 700);
        assert!(core.list_file_resumes("target").await?.items.is_empty());
        assert!(core.take_resume(Some(id), &binding).await?.is_none());

        // 已接手但尚未传输新字节，旧窗口不能删除刚接手的那条记录
        drop(claim);
        core.discard_file_resume("target", id, None).await?;
        let rows = core.store.file_resumes("target", None).await?;
        assert_eq!(rows.len(), 1);
        let next = &rows[0].0;
        assert_ne!(next, id);
        let (resumed, saved) = core.take_resume(Some(next), &binding).await?.unwrap();
        assert_eq!(saved.progress().unwrap().transferred_bytes, 700);
        resumed.retire(&core.store, "target").await?;
        assert!(peer.store.file_resumes("target", None).await?.is_empty());
        peer.store.close().await;
        core.store.close().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn another_instance_cannot_delete_a_host_before_the_first_checkpoint()
    -> anyhow::Result<()> {
        let db = TestDatabase::new();
        let host = Uuid::new_v4().to_string();
        let peer = monitor_test_core(&db, &host).await;
        let _running = termarc_security::TransferMarker::for_transfer(
            super::file_resume::connection_marker_key(&host),
        )?;
        let result = peer.delete_connection(&host).await.unwrap_err();
        assert!(result.to_string().contains("其他窗口"));
        assert!(peer.store.get_connection(&host).await?.is_some());
        peer.store.close().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn completed_transfer_keeps_its_status_if_checkpoint_removal_fails() -> anyhow::Result<()>
    {
        let db = TestDatabase::new();
        let core = monitor_test_core(&db, "target").await;
        let binding =
            super::ResumeBinding::new(&resume_test_request()?, remote_text_preview_test_binding());
        let (mut journal, _) = core.take_resume(None, &binding).await?.unwrap();
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        assert!(tx.try_send(resume_test_state(500)?).is_ok());
        drop(tx);
        journal.record(&core.store, &binding, rx).await;
        core.store.close().await;
        let warning = journal.cleanup_warning(&core.store, "target").await;
        assert!(
            warning
                .as_deref()
                .is_some_and(|text| text.contains("断点未能清理"))
        );
        let result = serde_json::to_value(super::FileTransferResult::Completed { warning })?;
        assert_eq!(result["status"], "completed");
        assert!(result["warning"].is_string());
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn failed_pause_write_preserves_the_last_durable_progress_only() -> anyhow::Result<()> {
        let db = TestDatabase::new();
        let core = monitor_test_core(&db, "target").await;
        let binding =
            super::ResumeBinding::new(&resume_test_request()?, remote_text_preview_test_binding());
        let (mut journal, _) = core.take_resume(None, &binding).await?.unwrap();
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        assert!(tx.try_send(resume_test_state(400)?).is_ok());
        drop(tx);
        journal.record(&core.store, &binding, rx).await;
        core.store.close().await;
        let paused = core
            .save_resume(journal, None, binding.clone(), resume_test_state(700)?)
            .await?;
        assert!(paused.persisted && paused.warning.is_some());
        assert_eq!(paused.progress.transferred_bytes, 400);
        assert!(core.saved_transfers.lock().unwrap().is_empty());
        let peer = AppCore::new(Store::open_writable(&db.path).await?);
        let (journal, state) = peer.take_resume(Some(&paused.id), &binding).await?.unwrap();
        assert_eq!(state.progress().unwrap().transferred_bytes, 400);
        journal.retire(&peer.store, "target").await?;
        peer.store.close().await;
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn saved_transfer_reopens_only_with_the_original_route_and_identity() -> anyhow::Result<()>
    {
        let db = TestDatabase::new();
        let core = monitor_test_core(&db, "target").await;
        let request = resume_test_request()?;
        let original = remote_text_preview_test_binding();
        let binding = || super::ResumeBinding::new(&request, original.clone());
        let checkpoint = || resume_test_state(400);
        let (journal, _) = core.take_resume(None, &binding()).await?.unwrap();
        let paused = core
            .save_resume(journal, None, binding(), checkpoint()?)
            .await?;
        assert!(paused.persisted);
        let id = paused.id;
        let rows = core.store.file_resumes("target", None).await?;
        assert_eq!(rows.len(), 1);
        let sealed = &rows[0].1;
        assert!(!sealed.contains("private-fixture"));
        assert!(!sealed.contains("target-credential"));
        core.store.close().await;
        let store = Store::open_writable(&db.path).await?;
        store.migrate().await?;
        let reopened = AppCore::new(store);
        assert!(reopened.list_file_resumes("other").await?.items.is_empty());
        assert!(
            reopened
                .delete_connection("target")
                .await
                .unwrap_err()
                .to_string()
                .contains("已保存的文件传输")
        );
        let listed = serde_json::to_value(reopened.list_file_resumes("target").await?)?;
        assert_eq!(
            listed,
            serde_json::json!({"items":[{
            "resumeId":id,"interrupted":false,"connectionId":"target","direction":"upload","localPath":"C:/private-fixture.bin",
            "remotePath":"/data/target.bin","totalBytes":1000,"transferredBytes":400
        }],"unavailableCount":0})
        );
        let mut changed = original.clone();
        changed.jump_pins.clear();
        let changed = super::ResumeBinding::new(&request, changed);
        assert!(reopened.take_resume(Some(&id), &changed).await.is_err());
        // 错误记录与正常记录互不干扰，复制密文到另一个编号也不能认领
        let wrong_id = Uuid::new_v4().to_string();
        reopened
            .store
            .insert_file_resume("target", &wrong_id, sealed)
            .await?;
        reopened
            .store
            .insert_file_resume("target", &Uuid::new_v4().to_string(), "[]")
            .await?;
        let listed = reopened.list_file_resumes("target").await?;
        assert_eq!((listed.items.len(), listed.unavailable_count), (1, 2));
        assert!(
            reopened
                .take_resume(Some(&wrong_id), &binding())
                .await
                .is_err()
        );
        let (journal, state) = reopened.take_resume(Some(&id), &binding()).await?.unwrap();
        assert_eq!(state.progress().unwrap().transferred_bytes, 400);
        assert!(reopened.take_resume(Some(&id), &binding()).await?.is_none());
        let paused = reopened
            .save_resume(journal, None, binding(), state)
            .await?;
        assert!(paused.persisted);
        let next = paused.id;
        assert_ne!(next, id);
        assert!(
            reopened
                .discard_file_resume("target", &id, None)
                .await?
                .is_none()
        );
        let (journal, state) = reopened
            .take_resume(Some(&next), &binding())
            .await?
            .unwrap();
        journal.retire(&reopened.store, "target").await?;
        reopened.store.close().await;

        // 存储失效时仍能用本次进程中的断点恢复，不允许误报已保存
        let (journal, _) = reopened.take_resume(None, &binding()).await?.unwrap();
        let paused = reopened
            .save_resume(journal, None, binding(), state)
            .await?;
        assert!(!paused.persisted);
        assert!(
            reopened
                .take_resume(Some(&paused.id), &binding())
                .await?
                .is_some()
        );
        Ok(())
    }

    #[test]
    fn remote_text_preview_only_rebinds_to_the_same_tab_and_connection() {
        let binding = remote_text_preview_test_binding();
        let mut changed = binding.clone();
        changed.connection.credential_ref = Some("new-credential".to_owned());
        let matching = [
            ("other-tab", Some("other"), &binding),
            ("changed-session", Some("editor-tab"), &changed),
            ("reconnected", Some("editor-tab"), &binding),
        ];
        assert_eq!(
            super::select_remote_text_session(
                matching.into_iter(),
                "old",
                Some("editor-tab"),
                &binding
            ),
            Some("reconnected"),
        );
        assert_eq!(
            super::select_remote_text_session(matching.into_iter(), "old", None, &binding),
            None,
        );
        assert_eq!(
            super::select_remote_text_session(
                matching[..2].iter().copied(),
                "old",
                Some("editor-tab"),
                &binding
            ),
            None,
        );
        let overlapping = [
            ("old", Some("editor-tab"), &binding),
            ("second", Some("editor-tab"), &binding),
            ("third", Some("editor-tab"), &binding),
        ];
        assert_eq!(
            super::select_remote_text_session(
                overlapping.into_iter(),
                "old",
                Some("editor-tab"),
                &binding
            ),
            Some("old"),
        );
        assert_eq!(
            super::select_remote_text_session(
                overlapping.into_iter(),
                "missing",
                Some("editor-tab"),
                &binding
            ),
            None,
        );
    }

    #[test]
    fn remote_text_preview_token_binds_credentials_and_target_and_jump_pins() {
        use super::remote_text_preview_token;

        let scope = uuid::Uuid::new_v4();
        let binding = remote_text_preview_test_binding();
        let token = remote_text_preview_token(scope, "editor-tab", &binding).unwrap();
        let mut reordered = binding.clone();
        reordered.confirmed_pins = HashMap::from([
            ("ssh-rsa".to_owned(), "second".to_owned()),
            ("ssh-ed25519".to_owned(), "first".to_owned()),
        ]);
        assert_eq!(
            remote_text_preview_token(scope, "editor-tab", &reordered).unwrap(),
            token
        );
        assert_ne!(
            remote_text_preview_token(scope, "other-tab", &binding).unwrap(),
            token
        );
        assert_ne!(
            remote_text_preview_token(uuid::Uuid::new_v4(), "editor-tab", &binding).unwrap(),
            token
        );
        let mut changed = binding.clone();
        changed.connection.credential_ref = Some("new-credential".to_owned());
        assert_ne!(
            remote_text_preview_token(scope, "editor-tab", &changed).unwrap(),
            token
        );
        changed = binding.clone();
        changed
            .confirmed_pins
            .insert("ssh-ed25519".to_owned(), "new-target-pin".to_owned());
        assert_ne!(
            remote_text_preview_token(scope, "editor-tab", &changed).unwrap(),
            token
        );
        changed = binding.clone();
        changed.jump_pins[0].insert("ssh-ed25519".to_owned(), "new-jump-pin".to_owned());
        assert_ne!(
            remote_text_preview_token(scope, "editor-tab", &changed).unwrap(),
            token
        );
    }

    fn remote_text_preview_test_binding() -> TerminalSessionBinding {
        let connection = ConnectionProfileBinding {
            connection_id: "target".to_owned(),
            hostname: "server.example".to_owned(),
            port: 22,
            username: "admin".to_owned(),
            auth_kind: "password".to_owned(),
            credential_ref: Some("target-credential".to_owned()),
            connect_timeout_secs: 15,
            jump_host_id: Some("jump".to_owned()),
        };
        TerminalSessionBinding {
            jump_chain: vec![ConnectionProfileBinding {
                connection_id: "jump".to_owned(),
                hostname: "jump.example".to_owned(),
                jump_host_id: None,
                ..connection.clone()
            }],
            connection,
            confirmed_pins: HashMap::from([
                ("ssh-ed25519".to_owned(), "first".to_owned()),
                ("ssh-rsa".to_owned(), "second".to_owned()),
            ]),
            jump_pins: vec![std::collections::BTreeMap::from([(
                "ssh-ed25519".to_owned(),
                "jump-pin".to_owned(),
            )])],
        }
    }

    #[test]
    fn file_transfer_request_requires_the_bound_terminal_session() {
        let request = serde_json::from_value::<RemoteFileTransferRequest>(serde_json::json!({
            "transferId": "transfer-1",
            "connectionId": "connection-1",
            "sessionId": "session-1",
            "direction": "upload",
            "localPath": "C:\\temp\\file.txt",
            "remotePath": "/tmp/file.txt",
            "overwrite": false
        }))
        .expect("transfer request should include its terminal session");

        assert_eq!(request.session_id, "session-1");
        let missing_session =
            serde_json::from_value::<RemoteFileTransferRequest>(serde_json::json!({
                "transferId": "transfer-2",
                "connectionId": "connection-1",
                "direction": "upload",
                "localPath": "C:\\temp\\file.txt",
                "remotePath": "/tmp/file.txt",
                "overwrite": false
            }));
        assert!(missing_session.is_err());
    }

    #[test]
    fn legacy_connection_preferences_keep_auto_reconnect_disabled() {
        let preferences: ConnectionPreferences =
            serde_json::from_str(r#"{"defaultConnectTimeoutSecs":30}"#)
                .expect("legacy connection preferences should remain readable");

        assert_eq!(preferences.default_connect_timeout_secs, 30);
        assert!(!preferences.default_auto_reconnect);
    }

    #[test]
    fn accepts_supported_monitor_refresh_intervals() {
        for refresh_interval_secs in [5, 10, 15, 30, 60] {
            let preferences = MonitorPreferences {
                refresh_interval_secs,
                ..MonitorPreferences::default()
            };

            assert!(validate_monitor_preferences(&preferences).is_ok());
        }
    }

    #[test]
    fn rejects_unsupported_monitor_refresh_intervals() {
        for refresh_interval_secs in [0, 4, 6, 120] {
            let preferences = MonitorPreferences {
                refresh_interval_secs,
                ..MonitorPreferences::default()
            };

            assert!(validate_monitor_preferences(&preferences).is_err());
        }
    }

    #[test]
    fn rejects_monitor_alert_thresholds_outside_percentage_range() {
        for threshold in [0, 101] {
            for field in 0..3 {
                let mut preferences = MonitorPreferences::default();
                match field {
                    0 => preferences.cpu_alert_percent = threshold,
                    1 => preferences.memory_alert_percent = threshold,
                    _ => preferences.disk_alert_percent = threshold,
                }

                assert!(validate_monitor_preferences(&preferences).is_err());
            }
        }
    }

    #[test]
    fn validates_local_forward_target_as_a_network_host() {
        for host in ["localhost", "db.internal", "::1", "fe80::1%eth0"] {
            assert!(validate_forward_target_host(host).is_ok());
        }
        for host in ["", "has space", "127.0.0.1;whoami", "/tmp/socket"] {
            assert!(validate_forward_target_host(host).is_err());
        }
    }

    #[test]
    fn validates_remote_forward_bind_address_and_endpoint_format() {
        assert_eq!(
            validate_remote_bind_address(" 127.0.0.1 ").unwrap(),
            "127.0.0.1"
        );
        assert_eq!(validate_remote_bind_address("0.0.0.0").unwrap(), "0.0.0.0");
        assert!(validate_remote_bind_address("127.0.0.1;echo unsafe").is_err());
        assert!(validate_remote_bind_address("").is_err());
        assert_eq!(format_forward_endpoint("127.0.0.1", 8080), "127.0.0.1:8080");
        assert_eq!(format_forward_endpoint("::1", 8080), "[::1]:8080");
    }

    #[test]
    fn mcp_remote_path_checks_respect_segment_boundaries() {
        assert!(mcp_remote_path_is_within(
            "/srv/export/file.txt",
            "/srv/export"
        ));
        assert!(!mcp_remote_path_is_within(
            "/srv/exported/file.txt",
            "/srv/export"
        ));
        assert!(mcp_remote_path_is_strictly_within(
            "/srv/export/file.txt",
            "/srv/export"
        ));
        assert!(!mcp_remote_path_is_strictly_within(
            "/srv/export",
            "/srv/export"
        ));
        assert!(!mcp_remote_path_is_strictly_within(
            "/srv/exported/file.txt",
            "/srv/export"
        ));
    }

    #[test]
    fn mcp_approval_digest_binds_host_client_target_operation_and_expiry() {
        let connection = StoredConnection {
            id: "host-1".to_owned(),
            group_id: None,
            group_name: None,
            name: "Staging server".to_owned(),
            hostname: "staging.example.test".to_owned(),
            port: 2222,
            username: "deploy".to_owned(),
            auth_kind: "private_key".to_owned(),
            connect_timeout_secs: 10,
            auto_reconnect: false,
            jump_host_id: None,
            favorite: false,
            last_connected_at: None,
            credential_ref: Some("credential-ref-1".to_owned()),
        };
        let digest = mcp_delete_request_digest(
            "approval-1",
            "host-1",
            &connection,
            Some("Codex@1.0"),
            "/srv/app/cache/item.txt",
            1_800_000_000_000,
        )
        .expect("hash approval binding");
        assert_eq!(digest.len(), 64);
        assert_eq!(
            digest,
            mcp_delete_request_digest(
                "approval-1",
                "host-1",
                &connection,
                Some("Codex@1.0"),
                "/srv/app/cache/item.txt",
                1_800_000_000_000,
            )
            .expect("hash identical approval binding")
        );
        assert_ne!(
            digest,
            mcp_delete_request_digest(
                "approval-1",
                "host-1",
                &connection,
                Some("Codex@1.0"),
                "/srv/app/cache/other.txt",
                1_800_000_000_000,
            )
            .expect("hash changed path")
        );
        assert_ne!(
            digest,
            mcp_delete_request_digest(
                "approval-1",
                "host-1",
                &connection,
                Some("Cursor@1.0"),
                "/srv/app/cache/item.txt",
                1_800_000_000_000,
            )
            .expect("hash changed client tag")
        );
        assert_ne!(
            digest,
            mcp_delete_request_digest(
                "approval-1",
                "host-1",
                &connection,
                Some("Codex@1.0"),
                "/srv/app/cache/item.txt",
                1_800_000_000_001,
            )
            .expect("hash changed expiry")
        );

        let shell_digest = mcp_approval_request_digest(
            "execute_shell_command",
            "approval-shell-1",
            "host-1",
            &connection,
            Some("Codex@1.0"),
            "",
            "touch /tmp/termarc-approved",
            1_800_000_000_000,
        )
        .expect("hash exact Shell command");
        assert_ne!(
            shell_digest,
            mcp_approval_request_digest(
                "execute_shell_command",
                "approval-shell-1",
                "host-1",
                &connection,
                Some("Codex@1.0"),
                "",
                "touch /tmp/termarc-other",
                1_800_000_000_000,
            )
            .expect("hash changed Shell command")
        );
    }

    #[tokio::test]
    async fn cancelled_mcp_delete_is_audited_and_never_reaches_ssh() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let host_id = "mcp-delete-cancel-host";
        store
            .create_connection(&ConnectionStorageInput {
                id: host_id,
                group_id: None,
                name: "MCP delete approval test host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "private_key",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-missing-credential",
                host_key_pin: None,
            })
            .await
            .expect("create the approval test host");
        let core = AppCore::new(store);
        core.save_mcp_access_settings(McpAccessSettings {
            enabled: true,
            hosts: vec![McpHostPermission {
                host_id: host_id.to_owned(),
                name: "MCP delete approval test host".to_owned(),
                hostname: "127.0.0.1".to_owned(),
                port: 22,
                username: "test".to_owned(),
                access_level: 4,
                write_roots: vec!["/srv/app".to_owned()],
                directory_create_enabled: false,
                file_write_enabled: false,
                command_action_ids: Vec::new(),
                delete_enabled: true,
                shell_command_enabled: false,
            }],
        })
        .await
        .expect("grant isolated delete access");
        core.set_mcp_client_identity("Phase3 test", "0.1.0")
            .expect("set the test client identity");

        let result = core
            .delete_mcp_path(
                host_id,
                "/srv/app/delete-cancel.txt",
                std::future::ready(()),
            )
            .await
            .expect("cancel the pending desktop approval");

        assert_eq!(result, McpDeletePathResult::ApprovalUnavailable);
        assert!(
            core.list_pending_mcp_approval_requests()
                .await
                .expect("list remaining approval requests")
                .is_empty()
        );
        let audit = core
            .list_recent_mcp_audit_events()
            .await
            .expect("list the delete audit event")
            .into_iter()
            .next()
            .expect("record the delete audit event");
        assert_eq!(audit.tool_name, "termarc_delete_path");
        assert_eq!(audit.authorization_decision, "denied");
        assert_eq!(audit.execution_result, "cancelled");
        assert_eq!(audit.error_kind.as_deref(), Some("approval_cancelled"));
        assert_eq!(audit.client_id.as_deref(), Some("Phase3 test@0.1.0"));
        assert!(!audit.operation_summary.contains("delete-cancel.txt"));
    }

    #[tokio::test]
    async fn deleting_connection_waits_for_forward_registration_to_finish() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let connection_id = "forward-delete-race-host";
        store
            .create_connection(&ConnectionStorageInput {
                id: connection_id,
                group_id: None,
                name: "Forward deletion race host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "password",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-missing-credential",
                host_key_pin: None,
            })
            .await
            .expect("create the test connection");
        let core = AppCore::new(store);
        let (checked_sender, checked_receiver) = tokio::sync::oneshot::channel();
        let (resume_sender, resume_receiver) = tokio::sync::oneshot::channel();
        *core
            .forward_registration_pause
            .lock()
            .expect("lock the test registration pause") = Some(ForwardRegistrationPause {
            reached: checked_sender,
            resume: resume_receiver,
        });

        let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let registration_core = core.clone();
        let stopped_by_control = stopped.clone();
        let registration = tokio::spawn(async move {
            registration_core
                .register_port_forward(PortForwardRegistration {
                    connection_id: connection_id.to_owned(),
                    connection_name: "Forward deletion race host".to_owned(),
                    listen_address: "127.0.0.1:40000".to_owned(),
                    mode: PortForwardMode::Local,
                    target_address: Some("127.0.0.1:80".to_owned()),
                    control: ManagedForwardControl::Test(stopped_by_control),
                })
                .await
        });
        checked_receiver
            .await
            .expect("registration reaches the pause after checking the connection");

        let deletion_core = core.clone();
        let mut deletion =
            tokio::spawn(async move { deletion_core.delete_connection(connection_id).await });
        let deleted_before_registration_resumed =
            tokio::time::timeout(Duration::from_millis(100), &mut deletion)
                .await
                .is_ok();
        let _ = resume_sender.send(());

        assert!(
            !deleted_before_registration_resumed,
            "connection deletion must wait while a checked forward is being registered"
        );
        registration
            .await
            .expect("register the test forward")
            .expect("complete forward registration");
        deletion
            .await
            .expect("delete the test connection")
            .expect("complete connection deletion");
        assert!(
            core.list_port_forwards()
                .expect("list active forwards")
                .is_empty()
        );
        assert!(stopped.load(std::sync::atomic::Ordering::Acquire));
    }

    #[tokio::test]
    async fn deleting_connection_is_rejected_while_file_transfer_is_active() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let connection_id = "active-transfer-delete-host";
        store
            .create_connection(&ConnectionStorageInput {
                id: connection_id,
                group_id: None,
                name: "Active transfer delete host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "password",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-missing-credential",
                host_key_pin: None,
            })
            .await
            .expect("create the test connection");
        let core = AppCore::new(store);
        core.file_transfers
            .lock()
            .expect("lock active transfers")
            .insert(
                "active-transfer".to_owned(),
                super::ManagedFileTransfer {
                    connection_id: connection_id.to_owned(),
                    control: termarc_ssh::SftpTransferControl::new(),
                },
            );

        let error = core
            .delete_connection(connection_id)
            .await
            .expect_err("connection deletion must wait for its active file transfer");

        assert!(error.to_string().contains("1 项文件传输"));
        assert!(
            core.store
                .get_connection(connection_id)
                .await
                .expect("read the retained connection")
                .is_some()
        );
    }

    #[tokio::test]
    async fn deleting_connection_waits_for_manual_forward_stop_to_finish() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let connection_id = "forward-stop-race-host";
        store
            .create_connection(&ConnectionStorageInput {
                id: connection_id,
                group_id: None,
                name: "Forward stop race host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "password",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-missing-credential",
                host_key_pin: None,
            })
            .await
            .expect("create the test connection");
        let core = AppCore::new(store);
        let forward_id = "forward-stop-race-id";
        let (stop_started_sender, stop_started_receiver) = tokio::sync::oneshot::channel();
        let (resume_sender, resume_receiver) = tokio::sync::oneshot::channel();
        let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        core.port_forwards
            .lock()
            .expect("lock active forwards")
            .insert(
                forward_id.to_owned(),
                ManagedPortForward {
                    control: ManagedForwardControl::TestBlocking {
                        stopped: stopped.clone(),
                        stop_started: stop_started_sender,
                        resume: resume_receiver,
                    },
                    info: PortForwardInfo {
                        id: forward_id.to_owned(),
                        connection_id: connection_id.to_owned(),
                        connection_name: "Forward stop race host".to_owned(),
                        listen_address: "127.0.0.1:40000".to_owned(),
                        mode: PortForwardMode::Local,
                        target_address: Some("127.0.0.1:80".to_owned()),
                        status: PortForwardStatus::Running,
                    },
                },
            );

        let stopping_core = core.clone();
        let stopping =
            tokio::spawn(async move { stopping_core.stop_port_forward(forward_id).await });
        stop_started_receiver
            .await
            .expect("manual stop reaches the blocking control");

        let deletion_core = core.clone();
        let mut deletion =
            tokio::spawn(async move { deletion_core.delete_connection(connection_id).await });
        let deleted_before_stop_completed =
            tokio::time::timeout(Duration::from_millis(100), &mut deletion)
                .await
                .is_ok();
        let _ = resume_sender.send(());

        assert!(
            !deleted_before_stop_completed,
            "connection deletion must wait for a removed forward to finish stopping"
        );
        stopping
            .await
            .expect("stop the manually selected forward")
            .expect("complete manual forward stop");
        deletion
            .await
            .expect("delete the test connection")
            .expect("complete connection deletion");
        assert!(stopped.load(std::sync::atomic::Ordering::Acquire));
        assert!(
            core.list_port_forwards()
                .expect("list active forwards")
                .is_empty()
        );
    }

    #[tokio::test]
    async fn invalid_mcp_delete_host_id_is_rejected_and_not_recorded_as_a_host() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let core = AppCore::new(store);

        let result = core
            .delete_mcp_path(
                "invalid host id",
                "/srv/app/delete-invalid-host.txt",
                std::future::pending(),
            )
            .await
            .expect("reject the invalid host identifier");

        assert_eq!(result, McpDeletePathResult::PathNotAllowed);
        let audit = core
            .list_recent_mcp_audit_events()
            .await
            .expect("list the delete audit event")
            .into_iter()
            .next()
            .expect("record the invalid host identifier");
        assert_eq!(audit.host_id, None);
        assert_eq!(audit.authorization_decision, "denied");
        assert_eq!(audit.execution_result, "blocked");
        assert_eq!(audit.error_kind.as_deref(), Some("invalid_argument"));
    }

    #[tokio::test]
    async fn update_connection_rejects_a_missing_saved_credential_when_secret_is_unchanged() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let host_id = Uuid::new_v4().to_string();
        let credential_ref = format!("termarc-test-missing-{}", Uuid::new_v4());
        store
            .create_connection(&ConnectionStorageInput {
                id: &host_id,
                group_id: None,
                name: "Credential preservation test",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "password",
                connect_timeout_secs: 10,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: &credential_ref,
                host_key_pin: None,
            })
            .await
            .expect("create the test connection");
        let core = AppCore::new(store);
        assert!(
            !core
                .has_connection_password_for_edit(&host_id)
                .await
                .expect("check the missing saved password"),
            "a missing credential must not be reported as available"
        );

        let result = core
            .update_connection(
                &host_id,
                ConnectionDraft {
                    name: "Updated connection".to_owned(),
                    hostname: "127.0.0.1".to_owned(),
                    port: 22,
                    username: "test".to_owned(),
                    group_id: None,
                    jump_host_id: None,
                    auth_kind: AuthKind::Password,
                    auth_secret: None,
                    passphrase: None,
                    connect_timeout_secs: 10,
                    auto_reconnect: false,
                },
            )
            .await;

        assert!(
            result.is_err(),
            "metadata changes must not retain a missing saved credential"
        );
    }

    #[tokio::test]
    async fn cancelled_mcp_shell_command_is_not_written_to_audit_or_sent_to_ssh() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let host_id = "mcp-shell-cancel-host";
        store
            .create_connection(&ConnectionStorageInput {
                id: host_id,
                group_id: None,
                name: "MCP Shell approval test host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "private_key",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-missing-credential",
                host_key_pin: None,
            })
            .await
            .expect("create the approval test host");
        let core = AppCore::new(store);
        core.save_mcp_access_settings(McpAccessSettings {
            enabled: true,
            hosts: vec![McpHostPermission {
                host_id: host_id.to_owned(),
                name: "MCP Shell approval test host".to_owned(),
                hostname: "127.0.0.1".to_owned(),
                port: 22,
                username: "test".to_owned(),
                access_level: 3,
                write_roots: Vec::new(),
                directory_create_enabled: false,
                file_write_enabled: false,
                command_action_ids: Vec::new(),
                delete_enabled: false,
                shell_command_enabled: true,
            }],
        })
        .await
        .expect("grant Level 3 Shell access");
        core.set_mcp_client_identity("Phase3 test", "0.1.0")
            .expect("set the test client identity");

        let command = "touch /tmp/termarc-shell-approval-probe";
        let result = core
            .execute_mcp_shell_command(host_id, command, std::future::ready(()))
            .await
            .expect("cancel before connecting to SSH");

        assert_eq!(result, McpCommandExecution::Cancelled);
        assert!(
            core.list_pending_mcp_approval_requests()
                .await
                .expect("list remaining approval requests")
                .is_empty()
        );
        let audit = core
            .list_recent_mcp_audit_events()
            .await
            .expect("list the Shell audit event")
            .into_iter()
            .next()
            .expect("record the Shell audit event");
        assert_eq!(audit.tool_name, "termarc_execute_command");
        assert_eq!(audit.authorization_decision, "denied");
        assert_eq!(audit.execution_result, "cancelled");
        assert_eq!(audit.error_kind.as_deref(), Some("approval_cancelled"));
        assert!(!audit.operation_summary.contains(command));
        assert_eq!(
            audit.operation_summary,
            "请求桌面批准后执行一条远程 Shell 命令"
        );
    }

    #[tokio::test]
    async fn running_mcp_core_observes_desktop_policy_revocation_immediately() {
        let database = TestDatabase::new();
        let desktop_store = Store::open_writable(&database.path)
            .await
            .expect("open the desktop database");
        desktop_store.migrate().await.expect("migrate the database");
        let host_id = "mcp-revocation-host";
        desktop_store
            .create_connection(&ConnectionStorageInput {
                id: host_id,
                group_id: None,
                name: "MCP revocation test host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "private_key",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-missing-credential",
                host_key_pin: None,
            })
            .await
            .expect("create an isolated authorization host");

        let desktop_core = AppCore::new(desktop_store);
        let mut settings = desktop_core
            .get_mcp_access_settings()
            .await
            .expect("load desktop MCP settings");
        settings.enabled = true;
        settings.hosts[0].access_level = 1;
        let saved_settings = desktop_core
            .save_mcp_access_settings(settings)
            .await
            .expect("grant read-only MCP access from the desktop core");
        assert!(saved_settings.enabled);
        assert_eq!(saved_settings.hosts[0].access_level, 1);

        let mcp_store = Store::open_mcp(&database.path)
            .await
            .expect("open the shared database as an independent MCP process");
        let mcp_core = AppCore::new(mcp_store);
        assert_eq!(
            mcp_core
                .get_mcp_host(host_id)
                .await
                .expect("read the authorized host")
                .id,
            host_id
        );

        for access_level in [0, 1, 0, 1, 0, 1, 0, 1] {
            let mut concurrent_settings = desktop_core
                .get_mcp_access_settings()
                .await
                .expect("load MCP settings before the concurrent save");
            concurrent_settings.hosts[0].access_level = access_level;

            let save = desktop_core.save_mcp_access_settings(concurrent_settings);
            let first_read = mcp_core.get_mcp_host(host_id);
            let second_read = mcp_core.get_mcp_host(host_id);
            let (saved, first_read, second_read) = tokio::join!(save, first_read, second_read);
            assert_eq!(
                saved
                    .expect("save MCP settings while requests are active")
                    .hosts[0]
                    .access_level,
                access_level
            );

            for result in [first_read, second_read] {
                match result {
                    Ok(host) => assert_eq!(host.id, host_id),
                    Err(error) => assert!(
                        error
                            .to_string()
                            .contains("MCP 主机未授权或 MCP 访问已关闭"),
                        "unexpected MCP read failure during settings save: {error:#}"
                    ),
                }
            }
        }

        let mut restored_settings = desktop_core
            .get_mcp_access_settings()
            .await
            .expect("reload MCP settings after concurrent saves");
        restored_settings.hosts[0].access_level = 1;
        desktop_core
            .save_mcp_access_settings(restored_settings)
            .await
            .expect("restore read-only MCP access before revocation check");
        assert_eq!(
            mcp_core
                .get_mcp_host(host_id)
                .await
                .expect("read the restored host")
                .id,
            host_id
        );

        let mut revoked_settings = desktop_core
            .get_mcp_access_settings()
            .await
            .expect("reload desktop MCP settings");
        revoked_settings.hosts[0].access_level = 0;
        desktop_core
            .save_mcp_access_settings(revoked_settings)
            .await
            .expect("revoke per-host MCP access from the desktop core");

        assert!(mcp_core.get_mcp_host(host_id).await.is_err());
        let audits = mcp_core
            .list_recent_mcp_audit_events()
            .await
            .expect("read MCP audit events");
        assert!(audits.iter().any(|event| {
            event.authorization_decision == "allowed" && event.execution_result == "success"
        }));
        assert!(audits.iter().any(|event| {
            event.authorization_decision == "denied" && event.execution_result == "blocked"
        }));
    }

    #[test]
    fn metrics_results_keep_desktop_and_mcp_wire_contracts() {
        let metrics = ServerMetrics {
            hostname: Some("node-1".to_owned()),
            os_name: Some("Debian 13".to_owned()),
            kernel_release: Some("6.12.0".to_owned()),
            cpu_core_count: Some(4),
            cpu_model: Some("Test CPU".to_owned()),
            architecture: Some("x86_64".to_owned()),
            uptime_seconds: Some(86_400),
            load_average: Some([0.1, 0.2, 0.3]),
            cpu_usage_percent: Some(25.0),
            memory_total_bytes: 1024,
            memory_used_bytes: 512,
            memory_usage_percent: Some(50.0),
            swap_total_bytes: Some(0),
            swap_used_bytes: Some(0),
            swap_usage_percent: None,
            network_receive_bytes_per_second: Some(100),
            network_transmit_bytes_per_second: Some(200),
            network_interfaces: Vec::new(),
            processes: None,
            disks: vec![ServerDiskMetrics {
                mount_point: "/".to_owned(),
                total_bytes: 2048,
                used_bytes: 1024,
                usage_percent: Some(50.0),
            }],
        };

        let sampled_at_unix_ms = 1_800_000_059_900_i64;
        let desktop_metrics = serde_json::to_value(ServerMetricsResult::Collected {
            metrics: Box::new(metrics.clone()),
            sampled_at_unix_ms: Some(sampled_at_unix_ms),
        })
        .expect("serialize desktop metrics");
        assert_eq!(desktop_metrics["sampledAtUnixMs"], sampled_at_unix_ms);

        let metrics_result = ServerMetricsResult::Collected {
            metrics: Box::new(metrics),
            sampled_at_unix_ms: None,
        };
        let serialized_metrics =
            serde_json::to_value(&metrics_result).expect("serialize MCP metrics");
        assert!(serialized_metrics.get("sampledAtUnixMs").is_none());

        let serialized = serde_json::to_value(ServerSystemInfoResult::from(metrics_result))
            .expect("serialize system info");

        assert_eq!(serialized["status"], "collected");
        assert_eq!(serialized["systemInfo"]["hostname"], "node-1");
        assert_eq!(serialized["systemInfo"]["cpuCoreCount"], 4);
        assert!(serialized["systemInfo"].get("cpuUsagePercent").is_none());
        assert!(serialized["systemInfo"].get("memoryTotalBytes").is_none());
        assert!(serialized["systemInfo"].get("disks").is_none());
        assert!(serialized["systemInfo"].get("processes").is_none());
        assert!(serialized["systemInfo"].get("swapTotalBytes").is_none());
    }

    #[tokio::test]
    async fn monitor_snapshot_handles_swap_and_reset_network_counters() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open test store");
        let core = AppCore::new(store);
        let snapshot = |received_bytes| termarc_ssh::LinuxMetricsSnapshot {
            memory_total_bytes: 4096,
            memory_available_bytes: 1024,
            swap_total_bytes: Some(2048),
            swap_free_bytes: Some(512),
            network_interfaces: vec![termarc_ssh::LinuxNetworkSnapshot {
                name: "eth0".to_owned(),
                received_bytes,
                transmitted_bytes: 200,
            }],
            ..Default::default()
        };
        let first = core
            .server_metrics_from_snapshot("fixture", snapshot(100))
            .unwrap();
        assert_eq!(first.memory_used_bytes, 3072);
        assert_eq!(first.swap_used_bytes, Some(1536));
        assert_eq!(first.swap_usage_percent, Some(75.0));
        assert_eq!(first.network_interfaces[0].receive_bytes_per_second, None);
        assert!(
            serde_json::to_value(&first)
                .unwrap()
                .get("processes")
                .is_none()
        );

        let reset = core
            .server_metrics_from_snapshot("fixture", snapshot(10))
            .unwrap();
        assert_eq!(reset.network_interfaces[0].receive_bytes_per_second, None);
        assert_eq!(
            reset.network_interfaces[0].transmit_bytes_per_second,
            Some(0)
        );

        let mut no_swap = snapshot(10);
        no_swap.swap_total_bytes = Some(0);
        no_swap.swap_free_bytes = Some(4096);
        no_swap.network_interfaces[0].name = "eth1".to_owned();
        let result = core
            .server_metrics_from_snapshot("fixture", no_swap)
            .unwrap();
        assert_eq!(result.swap_used_bytes, Some(0));
        assert_eq!(result.swap_usage_percent, None);
        assert_eq!(result.network_interfaces[0].receive_bytes_per_second, None);
    }

    async fn monitor_test_core(database: &TestDatabase, host_id: &str) -> AppCore {
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the monitor test database");
        store
            .migrate()
            .await
            .expect("migrate the monitor test database");
        let credential_ref = format!("monitor-test-{}", Uuid::new_v4());
        store
            .create_connection(&ConnectionStorageInput {
                id: host_id,
                group_id: None,
                name: "Monitor activity test host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "password",
                connect_timeout_secs: 1,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: &credential_ref,
                host_key_pin: None,
            })
            .await
            .expect("create the monitor test connection");
        AppCore::new(store)
    }

    #[tokio::test]
    async fn monitor_reuse_preserves_connection_recency_and_persists_history() {
        let database = TestDatabase::new();
        let host_id = "monitor-activity-host";
        let core = monitor_test_core(&database, host_id).await;
        let snapshot = termarc_ssh::LinuxMetricsSnapshot {
            memory_total_bytes: 4096,
            memory_available_bytes: 1024,
            ..Default::default()
        };

        let result = core
            .complete_server_metrics_sample(host_id, snapshot, true)
            .await
            .expect("complete the reused session sample");
        let ServerMetricsResult::Collected {
            sampled_at_unix_ms: Some(sampled_at_unix_ms),
            ..
        } = result
        else {
            panic!("expected a collected sample with its timestamp");
        };
        let connection = core
            .store
            .get_connection(host_id)
            .await
            .expect("read the connection after the reused session sample")
            .expect("the monitor test connection exists");
        assert_eq!(connection.last_connected_at, None);

        let history = core
            .get_monitor_history(host_id, 1)
            .await
            .expect("read the persisted monitor sample");
        assert_eq!(history.bucket_duration_ms, 60_000);
        assert!(history.range_end_unix_ms >= sampled_at_unix_ms);
        let history = history.points;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].sampled_at_unix_ms, sampled_at_unix_ms);
        assert_eq!(history[0].memory_usage_percent, Some(75.0));

        core.complete_server_metrics_sample(host_id, Default::default(), false)
            .await
            .expect("complete the newly established connection sample");
        let connection = core
            .store
            .get_connection(host_id)
            .await
            .expect("read the connection after the newly established session")
            .expect("the monitor test connection exists");
        assert!(connection.last_connected_at.is_some());
    }

    #[tokio::test]
    async fn monitor_sampling_preserves_history_when_retention_cannot_be_read() {
        let database = TestDatabase::new();
        let host_id = "monitor-retention-read-failure";
        let core = monitor_test_core(&database, host_id).await;
        let preferences = MonitorPreferences {
            history_retention_days: 30,
            ..Default::default()
        };
        core.save_monitor_preferences(preferences.clone())
            .await
            .expect("save the original thirty-day retention setting");
        let old_timestamp = super::unix_time_milliseconds().unwrap() - 12 * 24 * 60 * 60 * 1000;
        core.store
            .record_monitor_history_sample(&MonitorHistorySampleInput {
                host_id: host_id.to_owned(),
                sampled_at_unix_ms: old_timestamp,
                cpu_usage_percent: None,
                memory_usage_percent: Some(25.0),
                network_receive_bytes_per_second: None,
                network_transmit_bytes_per_second: None,
                retention_days: Some(30),
            })
            .await
            .expect("seed a sample within the configured retention window");
        core.store
            .set_app_setting("monitor_preferences", "{")
            .await
            .expect("make the retention setting unreadable");
        assert!(core.get_monitor_preferences().await.is_err());

        let result = core
            .complete_server_metrics_sample(
                host_id,
                termarc_ssh::LinuxMetricsSnapshot {
                    memory_total_bytes: 4096,
                    memory_available_bytes: 1024,
                    ..Default::default()
                },
                true,
            )
            .await
            .expect("complete a sample while retention cannot be read");
        let ServerMetricsResult::Collected {
            sampled_at_unix_ms: Some(recent_timestamp),
            ..
        } = result
        else {
            panic!("expected a collected sample with its timestamp");
        };
        core.save_monitor_preferences(preferences)
            .await
            .expect("restore the original retention setting");
        let history = core.get_monitor_history(host_id, 720).await.unwrap();
        assert_eq!(history.bucket_duration_ms, 72 * 60_000);
        let history = history.points;
        assert_eq!(history.len(), 2);
        assert_eq!(history[0].sampled_at_unix_ms, old_timestamp);
        assert_eq!(history[0].memory_usage_percent, Some(25.0));
        assert_eq!(history[1].sampled_at_unix_ms, recent_timestamp);
        assert_eq!(history[1].memory_usage_percent, Some(75.0));

        core.save_monitor_preferences(MonitorPreferences::default())
            .await
            .expect("save an explicit shorter retention setting");
        let history = core.get_monitor_history(host_id, 720).await.unwrap().points;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].sampled_at_unix_ms, recent_timestamp);
    }

    #[tokio::test]
    async fn monitor_sample_queued_after_connection_deletion_is_discarded() {
        let database = TestDatabase::new();
        let host_id = "monitor-deleted-host";
        let core = monitor_test_core(&database, host_id).await;
        core.complete_server_metrics_sample(host_id, Default::default(), false)
            .await
            .expect("seed monitor history and the sample cache");

        let session_guard = core.session_lifecycle.lock().await;
        let mut deletion = std::pin::pin!(core.delete_connection(host_id));
        let mut sampling =
            std::pin::pin!(core.complete_server_metrics_sample(host_id, Default::default(), true));
        // 删除先进入生命周期锁的等待队列，随后才完成在途采样
        std::future::poll_fn(|context| {
            assert!(deletion.as_mut().poll(context).is_pending());
            assert!(sampling.as_mut().poll(context).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        drop(session_guard);

        deletion.await.expect("delete the monitored connection");
        let error = sampling.await.expect_err("discard the late monitor sample");
        assert!(error.to_string().contains("连接配置已被删除"));
        assert!(!core.metrics_samples.lock().unwrap().contains_key(host_id));
        assert!(
            core.get_monitor_history(host_id, 1)
                .await
                .expect("read monitor history after deletion")
                .points
                .is_empty()
        );
    }

    #[test]
    fn mcp_host_details_serialize_only_explicit_non_sensitive_fields() {
        let host = McpHostDetails {
            id: "host-1".to_owned(),
            name: "Production mirror".to_owned(),
            hostname: "mirror.example.test".to_owned(),
            port: 22,
            username: "deploy".to_owned(),
            group_name: Some("Linux".to_owned()),
            auth_kind: AuthKind::PrivateKey,
            connect_timeout_secs: 15,
            auto_reconnect: false,
        };

        let serialized = serde_json::to_value(host).expect("serialize host details");

        assert_eq!(serialized["authKind"], "private_key");
        assert_eq!(serialized["hostname"], "mirror.example.test");
        assert!(serialized.get("credentialRef").is_none());
        assert!(serialized.get("password").is_none());
        assert!(serialized.get("privateKey").is_none());
    }

    #[tokio::test]
    async fn nonzero_mcp_command_exit_is_returned_and_audited_as_remote_failure() {
        let database = TestDatabase::new();
        let store = Store::open_writable(&database.path)
            .await
            .expect("open the test database");
        store.migrate().await.expect("migrate the test database");
        let host_id = "mcp-command-host";
        store
            .create_connection(&ConnectionStorageInput {
                id: host_id,
                group_id: None,
                name: "MCP command test host",
                hostname: "127.0.0.1",
                port: 22,
                username: "test",
                auth_kind: "private_key",
                connect_timeout_secs: 8,
                auto_reconnect: false,
                jump_host_id: None,
                credential_ref: "test-only-credential-reference",
                host_key_pin: None,
            })
            .await
            .expect("create the audit host");
        let core = AppCore::new(store);
        let started_at = Instant::now();
        let audit_id = core
            .begin_mcp_operation_audit(
                host_id,
                "termarc_execute_command",
                "Read the authorized process list",
            )
            .await
            .expect("begin the operation audit");

        let execution = core
            .complete_mcp_command_execution(
                host_id,
                McpCommandAction::ListProcesses.id(),
                &audit_id,
                started_at,
                McpCommandOutput {
                    exit_status: Some(23),
                    stdout: "process output".to_owned(),
                    stderr: "process command failed".to_owned(),
                    truncated: false,
                },
            )
            .await
            .expect("record a non-zero remote exit");

        let serialized = serde_json::to_value(&execution).expect("serialize the MCP result");
        assert_eq!(serialized["status"], "remote_command_failed");
        assert_eq!(serialized["exitStatus"], 23);
        assert!(matches!(
            execution,
            McpCommandExecution::RemoteCommandFailed {
                action_id,
                exit_status: Some(23),
                ref stdout,
                ref stderr,
                truncated: false,
            } if action_id == "list_processes"
                && stdout == "process output"
                && stderr == "process command failed"
        ));
        let events = core
            .list_recent_mcp_audit_events()
            .await
            .expect("read the completed audit event");
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].authorization_decision, "allowed");
        assert_eq!(events[0].execution_result, "failure");
        assert_eq!(events[0].error_kind.as_deref(), Some("remote_exit"));
        core.store.close().await;
    }
}
