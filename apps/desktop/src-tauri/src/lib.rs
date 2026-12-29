use serde::Serialize;
use std::{
    fmt::Display,
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Instant, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager, State, ipc::Channel};
use termarc_core::{
    AppCore, FileTransferResult, PortForwardStartResult, RemoteFileOperationRequest,
    RemoteFileTransferRequest, TerminalStartResult,
    domain::{
        ApplicationPreferences, Connection, ConnectionDraft, ConnectionGroup,
        ConnectionPreferences, ConnectionTestResult, McpAccessSettings, McpApprovalRequest,
        McpAuditEvent, MonitorHistory, MonitorPreferences, PortForwardInfo, RemoteDirectoryResult,
        RemoteFileOperationResult, RemoteTextFilePreviewBinding, RemoteTextFilePreviewPage,
        ServerMetricsResult, TerminalPreferences, WorkspaceLayoutPreferences,
    },
};
use termarc_ssh::TerminalOutputEvent;
use termarc_storage::{Store, default_database_path};

mod runtime_logs;
mod transfer_progress;

use runtime_logs::{
    RuntimeLogEntry, RuntimeLogIssue, RuntimeLogState, record_application_event,
    record_operation_cancelled, record_operation_completed, record_operation_failed,
    record_operation_failed_rate_limited, record_operation_warning,
    record_operation_warning_rate_limited, record_slow_remote_directory,
};

fn command_result<T, E: Display>(
    operation: &'static str,
    result: Result<T, E>,
) -> Result<T, String> {
    match result {
        Ok(value) => Ok(value),
        Err(error) => {
            record_operation_failed(operation, "operation_failed");
            Err(error.to_string())
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ApplicationInfo {
    version: String,
}

#[tauri::command]
fn get_application_info() -> Result<ApplicationInfo, String> {
    Ok(ApplicationInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
    })
}

fn logged_command_result<T, E: Display>(
    operation: &'static str,
    result: Result<T, E>,
) -> Result<T, String> {
    let value = command_result(operation, result)?;
    record_operation_completed(operation);
    Ok(value)
}

fn record_connection_test_outcome(operation: &'static str, result: &ConnectionTestResult) {
    match result {
        ConnectionTestResult::Authenticated => record_operation_completed(operation),
        ConnectionTestResult::AuthenticationRejected => {
            record_operation_warning(operation, "authentication_rejected");
        }
        ConnectionTestResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning(operation, "host_key_confirmation_required");
        }
        ConnectionTestResult::HostKeyChanged { .. } => {
            record_operation_failed(operation, "host_key_changed");
        }
    }
}

fn record_terminal_start_outcome(operation: &'static str, result: &TerminalStartResult) {
    match result {
        TerminalStartResult::Connected { .. } => record_operation_completed(operation),
        TerminalStartResult::AuthenticationRejected => {
            record_operation_warning(operation, "authentication_rejected");
        }
        TerminalStartResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning(operation, "host_key_confirmation_required");
        }
        TerminalStartResult::HostKeyChanged { .. } => {
            record_operation_failed(operation, "host_key_changed");
        }
    }
}

fn record_port_forward_start_outcome(operation: &'static str, result: &PortForwardStartResult) {
    match result {
        PortForwardStartResult::Started { .. } => record_operation_completed(operation),
        PortForwardStartResult::AuthenticationRejected => {
            record_operation_warning(operation, "authentication_rejected");
        }
        PortForwardStartResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning(operation, "host_key_confirmation_required");
        }
        PortForwardStartResult::HostKeyChanged { .. } => {
            record_operation_failed(operation, "host_key_changed");
        }
    }
}

fn record_remote_file_operation_outcome(
    operation: &'static str,
    result: &RemoteFileOperationResult,
) {
    match result {
        RemoteFileOperationResult::Completed => record_operation_completed(operation),
        RemoteFileOperationResult::CompletedWithWarning => {
            record_operation_warning(operation, "remote_backup_cleanup_failed");
        }
        RemoteFileOperationResult::DestinationExists { .. } => {
            record_operation_warning(operation, "destination_exists");
        }
        RemoteFileOperationResult::AuthenticationRejected => {
            record_operation_warning(operation, "authentication_rejected");
        }
        RemoteFileOperationResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning(operation, "host_key_confirmation_required");
        }
        RemoteFileOperationResult::HostKeyChanged { .. } => {
            record_operation_failed(operation, "host_key_changed");
        }
    }
}

fn record_file_transfer_outcome(operation: &'static str, result: &FileTransferResult) {
    match result {
        FileTransferResult::Completed { .. } => record_operation_completed(operation),
        FileTransferResult::Paused { error: Some(_), .. } => {
            record_operation_warning(operation, "transfer_interrupted")
        }
        FileTransferResult::Paused { error: None, .. } => {
            record_operation_completed("pause_file_transfer")
        }
        FileTransferResult::Failed { .. } => record_operation_failed(operation, "transfer_failed"),
        FileTransferResult::Cancelled { .. } => record_operation_cancelled(operation),
        FileTransferResult::AuthenticationRejected => {
            record_operation_warning(operation, "authentication_rejected");
        }
        FileTransferResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning(operation, "host_key_confirmation_required");
        }
        FileTransferResult::HostKeyChanged { .. } => {
            record_operation_failed(operation, "host_key_changed");
        }
        FileTransferResult::DestinationExists { .. } => {
            record_operation_warning(operation, "destination_exists");
        }
    }
}

fn record_remote_directory_outcome(result: &RemoteDirectoryResult) {
    match result {
        RemoteDirectoryResult::Listed { .. } => {}
        RemoteDirectoryResult::InvalidPagination => {
            record_operation_warning_rate_limited("list_remote_directory", "invalid_pagination");
        }
        RemoteDirectoryResult::PathNotAllowed => {
            record_operation_warning_rate_limited("list_remote_directory", "path_not_allowed");
        }
        RemoteDirectoryResult::AuthenticationRejected => {
            record_operation_warning_rate_limited(
                "list_remote_directory",
                "authentication_rejected",
            );
        }
        RemoteDirectoryResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning_rate_limited(
                "list_remote_directory",
                "host_key_confirmation_required",
            );
        }
        RemoteDirectoryResult::HostKeyChanged { .. } => {
            record_operation_failed_rate_limited("list_remote_directory", "host_key_changed");
        }
    }
}

fn record_server_metrics_outcome(result: &ServerMetricsResult) {
    match result {
        ServerMetricsResult::Collected { .. } => {}
        ServerMetricsResult::AuthenticationRejected => {
            record_operation_warning_rate_limited("get_server_metrics", "authentication_rejected");
        }
        ServerMetricsResult::HostKeyConfirmationRequired { .. } => {
            record_operation_warning_rate_limited(
                "get_server_metrics",
                "host_key_confirmation_required",
            );
        }
        ServerMetricsResult::HostKeyChanged { .. } => {
            record_operation_failed_rate_limited("get_server_metrics", "host_key_changed");
        }
    }
}

#[tauri::command]
async fn list_connections(
    core: State<'_, AppCore>,
    query: Option<String>,
) -> Result<Vec<Connection>, String> {
    core.list_connections(query.as_deref())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_groups(core: State<'_, AppCore>) -> Result<Vec<ConnectionGroup>, String> {
    core.list_groups().await.map_err(|error| error.to_string())
}

#[tauri::command]
async fn has_connection_password_for_edit(
    core: State<'_, AppCore>,
    id: String,
) -> Result<bool, String> {
    core.has_connection_password_for_edit(&id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn create_connection(
    core: State<'_, AppCore>,
    draft: ConnectionDraft,
    draft_test_id: Option<String>,
) -> Result<Connection, String> {
    logged_command_result(
        "create_connection",
        core.create_connection_with_draft_test(draft, draft_test_id.as_deref())
            .await,
    )
}

#[tauri::command]
async fn update_connection(
    core: State<'_, AppCore>,
    id: String,
    draft: ConnectionDraft,
) -> Result<Connection, String> {
    logged_command_result(
        "update_connection",
        core.update_connection(&id, draft).await,
    )
}

#[tauri::command]
async fn delete_connection(core: State<'_, AppCore>, id: String) -> Result<(), String> {
    logged_command_result("delete_connection", core.delete_connection(&id).await)
}

#[tauri::command]
async fn set_favorite(core: State<'_, AppCore>, id: String, favorite: bool) -> Result<(), String> {
    logged_command_result("set_favorite", core.set_favorite(&id, favorite).await)
}

#[tauri::command]
async fn create_group(core: State<'_, AppCore>, name: String) -> Result<ConnectionGroup, String> {
    logged_command_result("create_group", core.create_group(&name).await)
}

#[tauri::command]
async fn rename_group(
    core: State<'_, AppCore>,
    group_id: String,
    name: String,
) -> Result<(), String> {
    logged_command_result("rename_group", core.rename_group(&group_id, &name).await)
}

#[tauri::command]
async fn delete_group(core: State<'_, AppCore>, group_id: String) -> Result<(), String> {
    logged_command_result("delete_group", core.delete_group(&group_id).await)
}

#[tauri::command]
async fn test_connection(
    core: State<'_, AppCore>,
    id: String,
) -> Result<ConnectionTestResult, String> {
    let result = command_result("test_connection", core.test_connection(&id).await)?;
    record_connection_test_outcome("test_connection", &result);
    Ok(result)
}

#[tauri::command]
async fn test_connection_draft(
    core: State<'_, AppCore>,
    test_id: String,
    draft: ConnectionDraft,
) -> Result<ConnectionTestResult, String> {
    let result = command_result(
        "test_connection_draft",
        core.test_connection_draft(&test_id, draft).await,
    )?;
    record_connection_test_outcome("test_connection_draft", &result);
    Ok(result)
}

#[tauri::command]
fn confirm_connection_test_host_key(
    core: State<'_, AppCore>,
    test_id: String,
    hostname: String,
    port: u16,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    logged_command_result(
        "confirm_connection_test_host_key",
        core.confirm_connection_test_host_key(&test_id, &hostname, port, &algorithm, &fingerprint),
    )
}

#[tauri::command]
fn clear_connection_test_draft(core: State<'_, AppCore>, test_id: String) -> Result<(), String> {
    logged_command_result(
        "clear_connection_test_draft",
        core.clear_connection_test_draft(&test_id),
    )
}

#[tauri::command]
async fn confirm_host_key(
    core: State<'_, AppCore>,
    id: String,
    algorithm: String,
    fingerprint: String,
) -> Result<(), String> {
    logged_command_result(
        "confirm_host_key",
        core.confirm_host_key(&id, &algorithm, &fingerprint).await,
    )
}

#[tauri::command]
async fn list_remote_directory(
    core: State<'_, AppCore>,
    id: String,
    path: String,
    session_id: Option<String>,
    offset: Option<u64>,
    limit: Option<usize>,
) -> Result<RemoteDirectoryResult, String> {
    let started_at = Instant::now();
    match core
        .list_remote_directory_page_for_terminal(&id, &path, session_id.as_deref(), offset, limit)
        .await
    {
        Ok(directory) => {
            let result = if matches!(&directory, RemoteDirectoryResult::Listed { .. }) {
                "listed"
            } else {
                "rejected"
            };
            record_slow_remote_directory(started_at.elapsed(), result);
            record_remote_directory_outcome(&directory);
            Ok(directory)
        }
        Err(error) => {
            record_slow_remote_directory(started_at.elapsed(), "failed");
            record_operation_warning_rate_limited(
                "list_remote_directory",
                "remote_directory_unavailable",
            );
            Err(error.to_string())
        }
    }
}

#[tauri::command]
async fn get_remote_text_file_preview_binding(
    core: State<'_, AppCore>,
    id: String,
    session_id: String,
) -> Result<Option<RemoteTextFilePreviewBinding>, String> {
    core.get_remote_text_file_preview_binding(&id, &session_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn read_remote_text_file(
    core: State<'_, AppCore>,
    id: String,
    path: String,
    session_id: String,
    preview_binding: Option<RemoteTextFilePreviewBinding>,
) -> Result<String, String> {
    logged_command_result(
        "read_remote_text_file",
        core.read_remote_text_file_for_terminal(&id, &path, &session_id, preview_binding.as_ref())
            .await,
    )
}

#[tauri::command]
async fn read_remote_text_file_preview_page(
    core: State<'_, AppCore>,
    id: String,
    path: String,
    session_id: String,
    page_number: u64,
    preview_binding: Option<RemoteTextFilePreviewBinding>,
) -> Result<RemoteTextFilePreviewPage, String> {
    logged_command_result(
        "read_remote_text_file_preview_page",
        core.read_remote_text_file_preview_page_for_terminal(
            &id,
            &path,
            &session_id,
            page_number,
            preview_binding.as_ref(),
        )
        .await,
    )
}

#[tauri::command]
async fn write_remote_text_file(
    core: State<'_, AppCore>,
    id: String,
    path: String,
    expected_contents: String,
    contents: String,
    session_id: String,
    preview_binding: Option<RemoteTextFilePreviewBinding>,
) -> Result<String, String> {
    logged_command_result(
        "write_remote_text_file",
        core.write_remote_text_file_for_terminal(
            &id,
            &path,
            &expected_contents,
            &contents,
            &session_id,
            preview_binding.as_ref(),
        )
        .await,
    )
}

#[tauri::command]
async fn get_server_metrics(
    core: State<'_, AppCore>,
    id: String,
) -> Result<ServerMetricsResult, String> {
    match core.get_server_metrics(&id).await {
        Ok(metrics) => {
            record_server_metrics_outcome(&metrics);
            Ok(metrics)
        }
        Err(error) => {
            record_operation_warning_rate_limited("get_server_metrics", "metrics_unavailable");
            Err(error.to_string())
        }
    }
}

#[tauri::command]
async fn get_monitor_history(
    core: State<'_, AppCore>,
    id: String,
    range_hours: u16,
) -> Result<MonitorHistory, String> {
    core.get_monitor_history(&id, range_hours)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn get_monitor_preferences(core: State<'_, AppCore>) -> Result<MonitorPreferences, String> {
    core.get_monitor_preferences()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_monitor_preferences(
    core: State<'_, AppCore>,
    preferences: MonitorPreferences,
) -> Result<MonitorPreferences, String> {
    logged_command_result(
        "save_monitor_preferences",
        core.save_monitor_preferences(preferences).await,
    )
}

#[tauri::command]
async fn get_terminal_preferences(core: State<'_, AppCore>) -> Result<TerminalPreferences, String> {
    core.get_terminal_preferences()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_terminal_preferences(
    core: State<'_, AppCore>,
    preferences: TerminalPreferences,
) -> Result<TerminalPreferences, String> {
    logged_command_result(
        "save_terminal_preferences",
        core.save_terminal_preferences(preferences).await,
    )
}

#[tauri::command]
async fn get_application_preferences(
    core: State<'_, AppCore>,
) -> Result<ApplicationPreferences, String> {
    core.get_application_preferences()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_application_preferences(
    core: State<'_, AppCore>,
    preferences: ApplicationPreferences,
) -> Result<ApplicationPreferences, String> {
    logged_command_result(
        "save_application_preferences",
        core.save_application_preferences(preferences).await,
    )
}

#[tauri::command]
async fn get_connection_preferences(
    core: State<'_, AppCore>,
) -> Result<ConnectionPreferences, String> {
    core.get_connection_preferences()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_connection_preferences(
    core: State<'_, AppCore>,
    preferences: ConnectionPreferences,
) -> Result<ConnectionPreferences, String> {
    logged_command_result(
        "save_connection_preferences",
        core.save_connection_preferences(preferences).await,
    )
}

#[tauri::command]
async fn get_workspace_layout_preferences(
    core: State<'_, AppCore>,
) -> Result<WorkspaceLayoutPreferences, String> {
    core.get_workspace_layout_preferences()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_workspace_layout_preferences(
    core: State<'_, AppCore>,
    preferences: WorkspaceLayoutPreferences,
) -> Result<WorkspaceLayoutPreferences, String> {
    command_result(
        "save_workspace_layout_preferences",
        core.save_workspace_layout_preferences(preferences).await,
    )
}

#[tauri::command]
async fn get_mcp_access_settings(core: State<'_, AppCore>) -> Result<McpAccessSettings, String> {
    core.get_mcp_access_settings()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn save_mcp_access_settings(
    core: State<'_, AppCore>,
    settings: McpAccessSettings,
) -> Result<McpAccessSettings, String> {
    logged_command_result(
        "save_mcp_access_settings",
        core.save_mcp_access_settings(settings).await,
    )
}

#[tauri::command]
async fn list_recent_mcp_audit_events(
    core: State<'_, AppCore>,
) -> Result<Vec<McpAuditEvent>, String> {
    core.list_recent_mcp_audit_events()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn list_recent_runtime_logs(
    logs: State<'_, RuntimeLogState>,
) -> Result<Vec<RuntimeLogEntry>, String> {
    logs.list_recent()
        .map_err(|issue: RuntimeLogIssue| issue.user_message().to_owned())
}

#[tauri::command]
async fn list_pending_mcp_approval_requests(
    core: State<'_, AppCore>,
) -> Result<Vec<McpApprovalRequest>, String> {
    core.list_pending_mcp_approval_requests()
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn resolve_mcp_approval_request(
    core: State<'_, AppCore>,
    id: String,
    request_digest: String,
    approve: bool,
) -> Result<bool, String> {
    let resolved = command_result(
        "resolve_mcp_approval_request",
        core.resolve_mcp_approval_request(&id, &request_digest, approve)
            .await,
    )?;
    if resolved {
        record_operation_completed("resolve_mcp_approval_request");
    } else {
        record_operation_warning(
            "resolve_mcp_approval_request",
            "approval_request_unavailable",
        );
    }
    Ok(resolved)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpClientConfiguration {
    executable_path: Option<String>,
    codex_toml: Option<String>,
    claude_code_json: Option<String>,
    cursor_json: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpServerCheck {
    ready: bool,
    message: String,
}

#[tauri::command]
fn get_mcp_client_configuration(app: AppHandle) -> Result<McpClientConfiguration, String> {
    let Some(executable) = locate_mcp_server_executable(&app) else {
        return Ok(McpClientConfiguration {
            executable_path: None,
            codex_toml: None,
            claude_code_json: None,
            cursor_json: None,
        });
    };
    build_mcp_client_configuration(&executable)
}

#[tauri::command]
async fn check_mcp_server(app: AppHandle) -> Result<McpServerCheck, String> {
    let Some(executable) = locate_mcp_server_executable(&app) else {
        return Ok(McpServerCheck {
            ready: false,
            message: "找不到 MCP Server 可执行文件，请重新构建或重新安装 LiteShell".to_owned(),
        });
    };

    let output = tauri::async_runtime::spawn_blocking(move || {
        let mut command = Command::new(executable);
        command.arg("--check");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        command.output()
    })
    .await
    .map_err(|error| format!("MCP Server 检查任务失败：{error}"))?
    .map_err(|error| format!("无法启动 MCP Server 检查：{error}"))?;

    if output.status.success() {
        return Ok(McpServerCheck {
            ready: true,
            message: "MCP Server 可启动，本机数据库结构有效".to_owned(),
        });
    }

    let diagnostic = String::from_utf8_lossy(&output.stderr)
        .chars()
        .filter(|character| !character.is_control() || matches!(character, '\n' | '\t'))
        .take(512)
        .collect::<String>()
        .trim()
        .to_owned();
    let message = if diagnostic.is_empty() {
        format!("MCP Server 检查失败，退出码：{}", output.status)
    } else {
        format!("MCP Server 检查失败：{diagnostic}")
    };
    Ok(McpServerCheck {
        ready: false,
        message,
    })
}

fn locate_mcp_server_executable(app: &AppHandle) -> Option<PathBuf> {
    let executable_name = if cfg!(target_os = "windows") {
        "termarc-mcp-server.exe"
    } else {
        "termarc-mcp-server"
    };
    let mut candidates = Vec::with_capacity(3);
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join(executable_name));
        candidates.push(resource_dir.join("binaries").join(executable_name));
    }
    if let Ok(current_executable) = std::env::current_exe()
        && let Some(parent) = current_executable.parent()
    {
        candidates.push(parent.join(executable_name));
    }
    candidates
        .into_iter()
        .find(|candidate| candidate.is_file())
        .and_then(|candidate| fs::canonicalize(candidate).ok())
}

fn build_mcp_client_configuration(executable: &Path) -> Result<McpClientConfiguration, String> {
    let executable_path = executable.to_string_lossy().into_owned();
    let quoted_executable = serde_json::to_string(&executable_path)
        .map_err(|error| format!("无法编码 MCP Server 路径：{error}"))?;
    let codex_toml = format!("[mcp_servers.termarc]\ncommand = {quoted_executable}\nargs = []\n");
    let claude_code_json = serde_json::to_string_pretty(&serde_json::json!({
        "mcpServers": {
            "termarc": {
                "type": "stdio",
                "command": executable_path.clone()
            }
        }
    }))
    .map_err(|error| format!("无法生成 Claude Code MCP 配置：{error}"))?;
    let cursor_json = serde_json::to_string_pretty(&serde_json::json!({
        "mcpServers": {
            "termarc": {
                "type": "stdio",
                "command": executable_path.clone(),
                "args": []
            }
        }
    }))
    .map_err(|error| format!("无法生成 Cursor MCP 配置：{error}"))?;
    Ok(McpClientConfiguration {
        executable_path: Some(executable.to_string_lossy().into_owned()),
        codex_toml: Some(codex_toml),
        claude_code_json: Some(claude_code_json),
        cursor_json: Some(cursor_json),
    })
}

#[cfg(test)]
mod mcp_client_configuration_tests {
    use super::build_mcp_client_configuration;
    use std::path::Path;

    #[test]
    fn generates_client_configs_with_an_escaped_absolute_executable_path() {
        let executable = Path::new(r"C:\Program Files\LiteShell\termarc-mcp-server.exe");

        let configuration =
            build_mcp_client_configuration(executable).expect("build MCP client configuration");

        assert_eq!(
            configuration.executable_path.as_deref(),
            Some(r"C:\Program Files\LiteShell\termarc-mcp-server.exe")
        );
        assert!(configuration.codex_toml.as_deref().is_some_and(|config| {
            config.contains(r#"command = "C:\\Program Files\\LiteShell\\termarc-mcp-server.exe""#)
        }));
        let claude_config: serde_json::Value = serde_json::from_str(
            configuration
                .claude_code_json
                .as_deref()
                .expect("Claude Code JSON configuration"),
        )
        .expect("parse Claude Code configuration");
        assert_eq!(
            claude_config["mcpServers"]["termarc"]["command"],
            r"C:\Program Files\LiteShell\termarc-mcp-server.exe"
        );
        assert!(claude_config["mcpServers"]["termarc"].get("args").is_none());

        let cursor_config: serde_json::Value = serde_json::from_str(
            configuration
                .cursor_json
                .as_deref()
                .expect("Cursor JSON configuration"),
        )
        .expect("parse Cursor configuration");
        assert_eq!(
            cursor_config["mcpServers"]["termarc"]["command"],
            r"C:\Program Files\LiteShell\termarc-mcp-server.exe"
        );
        assert_eq!(
            cursor_config["mcpServers"]["termarc"]["args"],
            serde_json::json!([])
        );
    }
}

#[tauri::command]
async fn mutate_remote_path(
    core: State<'_, AppCore>,
    request: RemoteFileOperationRequest,
    session_id: Option<String>,
) -> Result<RemoteFileOperationResult, String> {
    let result = command_result(
        "mutate_remote_path",
        core.mutate_remote_path_for_terminal(request, session_id.as_deref())
            .await,
    )?;
    record_remote_file_operation_outcome("mutate_remote_path", &result);
    Ok(result)
}

#[derive(Serialize, Clone)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum FileTransferStreamMessage {
    Progress {
        transferred_bytes: u64,
        total_bytes: Option<u64>,
    },
}

#[tauri::command]
async fn transfer_remote_file(
    core: State<'_, AppCore>,
    request: RemoteFileTransferRequest,
    progress_channel: Channel<FileTransferStreamMessage>,
) -> Result<FileTransferResult, String> {
    let (progress_sender, progress_receiver) =
        tokio::sync::mpsc::channel::<termarc_ssh::SftpTransferProgress>(8);
    let relay = tauri::async_runtime::spawn(transfer_progress::relay(
        progress_receiver,
        move |progress| {
            progress_channel
                .send(FileTransferStreamMessage::Progress {
                    transferred_bytes: progress.transferred_bytes,
                    total_bytes: progress.total_bytes,
                })
                .is_ok()
        },
    ));
    let result = core.transfer_remote_file(request, progress_sender).await;
    let _ = relay.await;
    let result = command_result("transfer_remote_file", result)?;
    record_file_transfer_outcome("transfer_remote_file", &result);
    Ok(result)
}

#[tauri::command]
fn pause_file_transfer(core: State<'_, AppCore>, transfer_id: String) -> Result<bool, String> {
    core.pause_file_transfer(&transfer_id)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn list_file_resumes(
    core: State<'_, AppCore>,
    connection_id: String,
) -> Result<termarc_core::FileResumeListing, String> {
    command_result(
        "list_file_resumes",
        core.list_file_resumes(&connection_id).await,
    )
}

#[tauri::command]
async fn discard_file_resume(
    core: State<'_, AppCore>,
    connection_id: String,
    resume_id: String,
    session_id: Option<String>,
) -> Result<Option<String>, String> {
    core.discard_file_resume(&connection_id, &resume_id, session_id.as_deref())
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn cancel_file_transfer(core: State<'_, AppCore>, transfer_id: String) -> Result<bool, String> {
    let cancelled = command_result(
        "cancel_file_transfer",
        core.cancel_file_transfer(&transfer_id),
    )?;
    if cancelled {
        record_operation_completed("cancel_file_transfer");
    } else {
        record_operation_warning("cancel_file_transfer", "transfer_not_active");
    }
    Ok(cancelled)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalDirectoryEntry {
    name: String,
    path: String,
    kind: &'static str,
    size: Option<u64>,
    modified_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalDirectoryResult {
    path: String,
    entries: Vec<LocalDirectoryEntry>,
}

#[tauri::command]
async fn list_local_directory(
    app: AppHandle,
    path: Option<String>,
) -> Result<LocalDirectoryResult, String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|error| format!("无法定位当前用户目录：{error}"))?;
    let path = path.map(PathBuf::from).unwrap_or_else(|| home.clone());
    let path = if path.is_absolute() {
        path
    } else {
        home.join(path)
    };

    tauri::async_runtime::spawn_blocking(move || read_local_directory(path))
        .await
        .map_err(|error| format!("读取本地目录任务失败：{error}"))?
        .map_err(|error| format!("读取本地目录失败：{error}"))
}

#[tauri::command]
async fn inspect_local_paths(paths: Vec<String>) -> Result<Vec<LocalDirectoryEntry>, String> {
    if paths.len() > 5000 {
        return Err("拖放项目超过 5000 项，已停止上传".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        paths
            .into_iter()
            .map(|path| inspect_local_path_entry(PathBuf::from(path)))
            .collect()
    })
    .await
    .map_err(|error| format!("读取本机拖放项目任务失败：{error}"))?
}

fn inspect_local_path_entry(path: PathBuf) -> Result<LocalDirectoryEntry, String> {
    let path = if path.is_absolute() {
        path
    } else {
        std::env::current_dir()
            .map_err(|error| format!("无法定位当前目录：{error}"))?
            .join(path)
    };
    let metadata = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    let file_type = metadata.file_type();
    let kind = if file_type.is_dir() {
        "directory"
    } else if file_type.is_file() {
        "file"
    } else if file_type.is_symlink() {
        "symlink"
    } else {
        "other"
    };
    let path = if kind == "symlink" {
        path
    } else {
        path.canonicalize().map_err(|error| error.to_string())?
    };
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .ok_or_else(|| "不能直接上传磁盘根目录".to_owned())?;
    let modified_at = metadata
        .modified()
        .ok()
        .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
        .and_then(|duration| i64::try_from(duration.as_secs()).ok());

    Ok(LocalDirectoryEntry {
        name,
        path: path.to_string_lossy().into_owned(),
        kind,
        size: (kind == "file").then_some(metadata.len()),
        modified_at,
    })
}

#[tauri::command]
async fn create_local_directories(root: String, relative_paths: Vec<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        create_local_directories_in_root(PathBuf::from(root), relative_paths)
    })
    .await
    .map_err(|error| format!("创建本地文件夹任务失败：{error}"))?
}

fn create_local_directories_in_root(
    root: PathBuf,
    relative_paths: Vec<String>,
) -> Result<(), String> {
    let root = root
        .canonicalize()
        .map_err(|error| format!("无法解析本地目标文件夹：{error}"))?;
    if !root.is_dir() {
        return Err("本地目标路径不是文件夹".to_owned());
    }

    for relative_path in relative_paths {
        let components = relative_path.split('/').collect::<Vec<_>>();
        if components.is_empty()
            || components
                .iter()
                .any(|component| !is_safe_windows_component(component))
        {
            return Err("本地相对路径包含无效文件夹名称".to_owned());
        }

        let mut current = root.clone();
        for component in components {
            current.push(component);
            match fs::symlink_metadata(&current) {
                Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
                    return Err(format!(
                        "本地目标路径已存在且不是普通文件夹：{}",
                        current.display()
                    ));
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    fs::create_dir(&current).map_err(|error| {
                        format!("无法创建本地文件夹：{}（{error}）", current.display())
                    })?;
                }
                Err(error) => {
                    return Err(format!(
                        "无法检查本地目标路径：{}（{error}）",
                        current.display()
                    ));
                }
            }
        }
    }

    Ok(())
}

fn is_safe_windows_component(component: &str) -> bool {
    if component.is_empty()
        || component == "."
        || component == ".."
        || component.ends_with(' ')
        || component.ends_with('.')
        || component.chars().any(|character| {
            character.is_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
        })
    {
        return false;
    }

    let device_name = component
        .split('.')
        .next()
        .unwrap_or(component)
        .to_ascii_uppercase();
    !matches!(device_name.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !["COM", "LPT"].iter().any(|prefix| {
            device_name.strip_prefix(prefix).is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
        })
}

#[cfg(test)]
#[test]
fn rejects_windows_superscript_device_names() {
    for prefix in ["com", "lpt"] {
        for digit in ['¹', '²', '³'] {
            let name = format!("{prefix}{digit}.txt");
            assert!(!is_safe_windows_component(&name), "{name}");
        }
    }
    assert!(is_safe_windows_component("COM⁴.txt"));
}

fn read_local_directory(path: PathBuf) -> Result<LocalDirectoryResult, String> {
    let path = path.canonicalize().map_err(|error| error.to_string())?;
    if !path.is_dir() {
        return Err("指定路径不是文件夹".to_string());
    }

    let mut entries = Vec::new();
    for entry in fs::read_dir(&path).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let entry_path = entry.path();
        let metadata = fs::symlink_metadata(&entry_path).ok();
        let file_type = metadata.as_ref().map(|metadata| metadata.file_type());
        let kind = match file_type {
            Some(file_type) if file_type.is_dir() => "directory",
            Some(file_type) if file_type.is_file() => "file",
            Some(file_type) if file_type.is_symlink() => "symlink",
            _ => "other",
        };
        let size = (kind == "file")
            .then(|| metadata.as_ref().map(std::fs::Metadata::len))
            .flatten();
        let modified_at = metadata
            .as_ref()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .and_then(|duration| i64::try_from(duration.as_secs()).ok());

        entries.push(LocalDirectoryEntry {
            name: entry.file_name().to_string_lossy().into_owned(),
            path: entry_path.to_string_lossy().into_owned(),
            kind,
            size,
            modified_at,
        });
    }
    entries.sort_by(|left, right| {
        let left_is_directory = left.kind == "directory";
        let right_is_directory = right.kind == "directory";
        right_is_directory
            .cmp(&left_is_directory)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });

    Ok(LocalDirectoryResult {
        path: path.to_string_lossy().into_owned(),
        entries,
    })
}

#[derive(Serialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum TerminalStartResponse {
    Connected {
        session_id: String,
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

#[derive(Serialize, Clone)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum TerminalStreamMessage {
    Data {
        data: Vec<u8>,
    },
    Closed {
        reason: Option<String>,
        retryable: bool,
    },
}

#[tauri::command]
async fn start_terminal(
    core: State<'_, AppCore>,
    id: String,
    client_key: Option<String>,
    columns: u32,
    rows: u32,
    output_channel: Channel<TerminalStreamMessage>,
) -> Result<TerminalStartResponse, String> {
    let result = core
        .start_terminal(&id, client_key.as_deref(), columns, rows)
        .await;
    let result = command_result("start_terminal", result)?;
    record_terminal_start_outcome("start_terminal", &result);
    match result {
        TerminalStartResult::Connected {
            session_id,
            output: mut terminal_output,
        } => {
            let relay_core = core.inner().clone();
            let relay_session_id = session_id.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(event) = terminal_output.recv().await {
                    match event {
                        TerminalOutputEvent::Data(data) => {
                            if output_channel
                                .send(TerminalStreamMessage::Data { data })
                                .is_err()
                            {
                                break;
                            }
                        }
                        TerminalOutputEvent::Closed { reason, retryable } => {
                            let _ = output_channel
                                .send(TerminalStreamMessage::Closed { reason, retryable });
                            break;
                        }
                    }
                }
                relay_core.finish_terminal(&relay_session_id);
            });
            Ok(TerminalStartResponse::Connected { session_id })
        }
        TerminalStartResult::AuthenticationRejected => {
            Ok(TerminalStartResponse::AuthenticationRejected)
        }
        TerminalStartResult::HostKeyConfirmationRequired {
            algorithm,
            fingerprint,
        } => Ok(TerminalStartResponse::HostKeyConfirmationRequired {
            algorithm,
            fingerprint,
        }),
        TerminalStartResult::HostKeyChanged {
            algorithm,
            previous_fingerprint,
            fingerprint,
        } => Ok(TerminalStartResponse::HostKeyChanged {
            algorithm,
            previous_fingerprint,
            fingerprint,
        }),
    }
}

#[tauri::command]
async fn write_terminal(
    core: State<'_, AppCore>,
    session_id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    core.write_terminal(&session_id, data)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn resize_terminal(
    core: State<'_, AppCore>,
    session_id: String,
    columns: u32,
    rows: u32,
) -> Result<(), String> {
    core.resize_terminal(&session_id, columns, rows)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn close_terminal(core: State<'_, AppCore>, session_id: String) -> Result<(), String> {
    logged_command_result("close_terminal", core.close_terminal(&session_id).await)
}

#[tauri::command]
async fn start_local_forward(
    core: State<'_, AppCore>,
    id: String,
    local_port: u16,
    remote_host: String,
    remote_port: u16,
) -> Result<PortForwardStartResult, String> {
    let result = command_result(
        "start_local_forward",
        core.start_local_forward(&id, local_port, &remote_host, remote_port)
            .await,
    )?;
    record_port_forward_start_outcome("start_local_forward", &result);
    Ok(result)
}

#[tauri::command]
async fn start_dynamic_socks(
    core: State<'_, AppCore>,
    id: String,
    local_port: u16,
) -> Result<PortForwardStartResult, String> {
    let result = command_result(
        "start_dynamic_socks",
        core.start_dynamic_socks(&id, local_port).await,
    )?;
    record_port_forward_start_outcome("start_dynamic_socks", &result);
    Ok(result)
}

#[tauri::command]
async fn start_remote_forward(
    core: State<'_, AppCore>,
    id: String,
    remote_bind_address: String,
    remote_port: u16,
    local_host: String,
    local_port: u16,
) -> Result<PortForwardStartResult, String> {
    let result = command_result(
        "start_remote_forward",
        core.start_remote_forward(
            &id,
            &remote_bind_address,
            remote_port,
            &local_host,
            local_port,
        )
        .await,
    )?;
    record_port_forward_start_outcome("start_remote_forward", &result);
    Ok(result)
}

#[tauri::command]
fn list_port_forwards(core: State<'_, AppCore>) -> Result<Vec<PortForwardInfo>, String> {
    core.list_port_forwards().map_err(|error| error.to_string())
}

#[tauri::command]
async fn stop_port_forward(core: State<'_, AppCore>, forward_id: String) -> Result<bool, String> {
    let stopped = command_result(
        "stop_port_forward",
        core.stop_port_forward(&forward_id).await,
    )?;
    if stopped {
        record_operation_completed("stop_port_forward");
    } else {
        record_operation_warning("stop_port_forward", "forward_not_active");
    }
    Ok(stopped)
}

/// 启动 LiteShell 桌面壳并初始化共享数据库
pub fn run() -> Result<(), Box<dyn std::error::Error>> {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let runtime_logs = app
                .path()
                .app_log_dir()
                .map(RuntimeLogState::initialize)
                .unwrap_or_else(|_| RuntimeLogState::unavailable());
            app.manage(runtime_logs);
            record_application_event("application_started");

            let database = default_database_path()?;
            if let Some(parent) = database.parent() {
                std::fs::create_dir_all(parent)?;
            }

            let store_result = tauri::async_runtime::block_on(async {
                let store = Store::open_writable(&database).await?;
                store.migrate().await?;
                Ok::<_, Box<dyn std::error::Error>>(store)
            });
            let store = match store_result {
                Ok(store) => store,
                Err(error) => {
                    record_operation_failed(
                        "database_initialization",
                        "database_initialization_failed",
                    );
                    return Err(error);
                }
            };
            app.manage(AppCore::new(store));
            record_application_event("database_ready");
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_application_info,
            list_connections,
            list_groups,
            has_connection_password_for_edit,
            create_connection,
            update_connection,
            delete_connection,
            set_favorite,
            create_group,
            rename_group,
            delete_group,
            test_connection,
            test_connection_draft,
            confirm_connection_test_host_key,
            clear_connection_test_draft,
            confirm_host_key,
            list_remote_directory,
            read_remote_text_file,
            get_remote_text_file_preview_binding,
            read_remote_text_file_preview_page,
            write_remote_text_file,
            get_server_metrics,
            get_monitor_history,
            get_monitor_preferences,
            save_monitor_preferences,
            get_terminal_preferences,
            save_terminal_preferences,
            get_application_preferences,
            save_application_preferences,
            get_connection_preferences,
            save_connection_preferences,
            get_workspace_layout_preferences,
            save_workspace_layout_preferences,
            get_mcp_access_settings,
            save_mcp_access_settings,
            list_recent_mcp_audit_events,
            list_recent_runtime_logs,
            list_pending_mcp_approval_requests,
            resolve_mcp_approval_request,
            get_mcp_client_configuration,
            check_mcp_server,
            mutate_remote_path,
            transfer_remote_file,
            cancel_file_transfer,
            pause_file_transfer,
            list_file_resumes,
            discard_file_resume,
            list_local_directory,
            inspect_local_paths,
            create_local_directories,
            start_terminal,
            write_terminal,
            resize_terminal,
            close_terminal,
            start_local_forward,
            start_dynamic_socks,
            start_remote_forward,
            list_port_forwards,
            stop_port_forward
        ])
        .run(tauri::generate_context!())?;
    Ok(())
}
