import { lazy, Suspense, useCallback, useContext, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import type { TerminalSessionResult } from "./features/terminal/TerminalSession";
import { shouldSampleSelectedHostMetrics } from "./features/monitor/monitorSampling";
import { MonitorTrend } from "./features/monitor/MonitorTrend";
import { CommandSnippetDialog } from "./features/terminal/CommandSnippetDialog";
import { SshConfigImportDialog } from "./features/connections/SshConfigImportDialog";
import type { OpenSshConfigHost } from "./features/connections/openSshConfig";
import { RemoteDirectoryPane, type RemoteDirectoryEntry, type RemoteFileClipboard, type SftpHostKeyEvent } from "./features/sftp/RemoteDirectoryPane";
import { TransferQueuePane } from "./features/sftp/TransferQueuePane";
import { canRetryFileTransfer, isFinishedFileTransfer, type FileTransferQueueItem, type FileTransferRequest, type FileTransferResult, type FileTransferStreamMessage, type QueuedFileTransfer } from "./features/sftp/transferTypes";
import { ForwardPane, type PortForwardDraft, type PortForwardInfo } from "./features/forwarding/ForwardPane";
import { LocaleContext, translateText, useLocaleText, type AppLocale } from "./lib/localization";
import {
  Activity, BookmarkPlus, Check, Columns2, Copy, FileInput, Folder, FolderPlus, History, Maximize2, Minimize2,
  MoreHorizontal, Pencil, Plus, RotateCcw, Search, Server,
  Settings2, ShieldCheck, SquareTerminal, Star, Trash2, X,
} from "lucide-react";

type AuthKind = "password" | "private_key";
type ConnectionDialogInitialValues = {
  name: string;
  hostname: string;
  port: number;
  username: string;
  authKind: AuthKind;
};
type ImportedSshConnection = { alias: string; connection: Connection };
type Connection = {
  id: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  groupId: string | null;
  groupName: string | null;
  jumpHostId: string | null;
  authKind: AuthKind;
  connectTimeoutSecs: number;
  autoReconnect: boolean;
  favorite: boolean;
  lastConnectedAt: string | null;
};
type ConnectionTestResult =
  | { status: "authenticated" }
  | { status: "authentication_rejected" }
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string };
type PortForwardStartResult =
  | { status: "started"; forward: PortForwardInfo }
  | { status: "authentication_rejected" }
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string };
type HostKeyPrompt = {
  hostId: string;
  hostName: string;
  algorithm: string;
  fingerprint: string;
  previousFingerprint?: string;
  origin: "terminal" | "sftp" | "monitor" | "forward";
  sessionClientKey?: string;
  transferId?: string;
  forwardRequest?: PortForwardDraft;
};
type ConnectionGroup = { id: string; name: string; sortOrder: number; connectionCount: number };
type UtilityPane = "文件" | "传输" | "转发" | "日志";
type WorkspacePaneKey = "files" | "transfers" | "forwards" | "logs";
type WorkspaceLayoutPreferences = {
  filePaneSharePercent: number;
  terminalExpanded: boolean;
  monitorOpen: boolean;
  activePane: WorkspacePaneKey;
};
type TerminalPreferences = {
  fontSize: number;
  fontFamily: "cascadia_mono" | "consolas" | "lucida_console";
  theme: "light" | "dark";
  scrollbackLines: number;
};
type ApplicationPreferences = { theme: "light" | "dark"; locale: AppLocale };
type ConnectionPreferences = {
  defaultConnectTimeoutSecs: number;
  defaultAutoReconnect: boolean;
};
type ApplicationInfo = {
  version: string;
  databasePath: string;
};
type MonitorPreferences = {
  refreshIntervalSecs: number;
  cpuAlertPercent: number;
  memoryAlertPercent: number;
  diskAlertPercent: number;
  historyRetentionDays: number;
};
type MonitorSample = { metrics: ServerMetrics; updatedAt: number };
type McpCommandActionId = "list_processes" | "list_listening_ports" | "list_services";
type McpHostPermission = {
  hostId: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  accessLevel: number;
  writeRoots: string[];
  directoryCreateEnabled: boolean;
  fileWriteEnabled: boolean;
  commandActionIds: McpCommandActionId[];
  deleteEnabled: boolean;
  shellCommandEnabled: boolean;
};
type McpAccessSettings = {
  enabled: boolean;
  hosts: McpHostPermission[];
};
type McpClientKey = "codex" | "claudeCode" | "cursor";
type McpClientConfiguration = {
  executablePath: string | null;
  codexToml: string | null;
  claudeCodeJson: string | null;
  cursorJson: string | null;
};
type McpServerCheck = { ready: boolean; message: string };
type McpAuditEvent = {
  id: string;
  recordedAt: string;
  clientId: string | null;
  hostId: string | null;
  hostName: string | null;
  toolName: string;
  operationSummary: string;
  authorizationDecision: string;
  executionResult: string;
  durationMs: number;
  errorKind: string | null;
};
type RuntimeLogEntry = {
  timestamp: string;
  level: "INFO" | "WARN" | "ERROR";
  event: string;
  operation: string | null;
  errorKind: string | null;
};
type McpApprovalRequest = {
  id: string;
  requestDigest: string;
  hostId: string;
  hostName: string;
  hostname: string;
  port: number;
  username: string;
  clientId: string | null;
  targetPath: string;
  approvalKind: "delete_path" | "execute_shell_command";
  operationDetail: string;
  expiresAtUnixMs: number;
};
const mcpClientOptions: Record<McpClientKey, { label: string; target: string }> = {
  codex: { label: "Codex", target: "%USERPROFILE%\\.codex\\config.toml" },
  claudeCode: { label: "Claude Code", target: "项目根目录 .mcp.json" },
  cursor: { label: "Cursor", target: "项目目录 .cursor\\mcp.json" },
};
type TerminalSessionEntry = {
  clientKey: string;
  host: Connection;
  label: string;
  attempt: number;
  sessionId: string;
  status: "connecting" | "connected" | "disconnected";
  hasRunningTask: boolean;
  message: string;
};
type TerminalTextInsertRequest = { requestId: number; clientKey: string; text: string };

const panes: UtilityPane[] = ["文件", "传输", "转发", "日志"];
const workspacePaneKeys: Record<UtilityPane, WorkspacePaneKey> = {
  文件: "files",
  传输: "transfers",
  转发: "forwards",
  日志: "logs",
};
const workspacePaneLabels: Record<WorkspacePaneKey, UtilityPane> = {
  files: "文件",
  transfers: "传输",
  forwards: "转发",
  logs: "日志",
};
const defaultWorkspaceLayoutPreferences: WorkspaceLayoutPreferences = {
  filePaneSharePercent: 38,
  terminalExpanded: false,
  monitorOpen: false,
  activePane: "files",
};
const defaultTerminalPreferences: TerminalPreferences = {
  fontSize: 14,
  fontFamily: "cascadia_mono",
  theme: "light",
  scrollbackLines: 10000,
};
const defaultApplicationPreferences: ApplicationPreferences = { theme: "light", locale: "zh_cn" };
const terminalFontFamilies: Record<TerminalPreferences["fontFamily"], { label: string; css: string }> = {
  cascadia_mono: { label: "Cascadia Mono", css: '"Cascadia Mono", Consolas, monospace' },
  consolas: { label: "Consolas", css: 'Consolas, "Cascadia Mono", monospace' },
  lucida_console: { label: "Lucida Console", css: '"Lucida Console", Consolas, monospace' },
};
const terminalScrollbackOptions = [1000, 5000, 10000, 20000];
function completeTerminalPreferences(preferences: Partial<TerminalPreferences>): TerminalPreferences {
  const requestedFontFamily = preferences.fontFamily;
  const requestedScrollbackLines = preferences.scrollbackLines;
  return {
    ...defaultTerminalPreferences,
    ...preferences,
    fontFamily: requestedFontFamily && Object.hasOwn(terminalFontFamilies, requestedFontFamily)
      ? requestedFontFamily
      : defaultTerminalPreferences.fontFamily,
    scrollbackLines: requestedScrollbackLines !== undefined && terminalScrollbackOptions.includes(requestedScrollbackLines)
      ? requestedScrollbackLines
      : defaultTerminalPreferences.scrollbackLines,
  };
}
function completeApplicationPreferences(preferences: Partial<ApplicationPreferences>): ApplicationPreferences {
  return {
    theme: preferences.theme === "dark" ? "dark" : "light",
    locale: preferences.locale === "en_us" ? "en_us" : "zh_cn",
  };
}
const defaultConnectionPreferences: ConnectionPreferences = {
  defaultConnectTimeoutSecs: 15,
  defaultAutoReconnect: false,
};
const defaultMonitorPreferences: MonitorPreferences = {
  refreshIntervalSecs: 5,
  cpuAlertPercent: 85,
  memoryAlertPercent: 85,
  diskAlertPercent: 90,
  historyRetentionDays: 7,
};
const TerminalSession = lazy(() => import("./features/terminal/TerminalSession").then((module) => ({ default: module.TerminalSession })));

function getMonitorCacheKey(host: Connection): string {
  return JSON.stringify([host.id, host.hostname.toLowerCase(), host.port, host.username, host.authKind]);
}

function formatMcpAuditDecision(value: string) {
  if (value === "allowed") return "已授权";
  if (value === "pending") return "等待确认";
  if (value === "denied") return "已拒绝";
  return value;
}

function formatMcpAuditResult(value: string) {
  const labels: Record<string, string> = {
    success: "成功",
    failure: "失败",
    awaiting_approval: "等待桌面批准",
    in_progress: "执行中或结果待确认",
    cancelled: "已取消",
    remote_exit: "远程命令失败",
  };
  return labels[value] ?? value;
}

function mcpAuditStatusClass(event: McpAuditEvent) {
  if (event.authorizationDecision === "denied" || event.executionResult === "failure" || event.executionResult === "remote_exit") {
    return "log-event-status failed";
  }
  if (event.authorizationDecision === "pending" || event.executionResult === "awaiting_approval" || event.executionResult === "in_progress") {
    return "log-event-status pending";
  }
  if (event.executionResult === "success") return "log-event-status success";
  return "log-event-status";
}

// SQLite datetime('now') 不带时区标记，MCP 审计时间按 UTC 保存
function normalizeAuditTime(value: string) {
  if (/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) return value;
  return `${value.replace(" ", "T")}Z`;
}

function formatAuditTime(value: string, locale: AppLocale) {
  const date = new Date(normalizeAuditTime(value));
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN");
}

function formatRuntimeTime(value: string, locale: AppLocale) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN");
}

function runtimeEventLabel(event: string) {
  const labels: Record<string, string> = {
    application_started: "LiteShell 已启动",
    database_ready: "本地数据已就绪",
    command_completed: "桌面操作完成",
    command_attention: "桌面操作需要处理",
    command_cancelled: "桌面操作已取消",
    command_failed: "桌面操作失败",
  };
  return labels[event] ?? event;
}

function runtimeErrorKindLabel(errorKind: string) {
  const labels: Record<string, string> = {
    operation_failed: "操作未完成",
    authentication_rejected: "认证被拒绝",
    host_key_confirmation_required: "需要确认服务器主机密钥",
    host_key_changed: "服务器主机密钥已变化",
    destination_exists: "目标已存在",
    remote_path_not_allowed: "远程路径未授权",
    metrics_unavailable: "服务器监控数据不可用",
    remote_directory_unavailable: "远程目录不可用",
    approval_request_unavailable: "审批请求已失效",
    transfer_not_active: "没有可取消的活动传输",
    forward_not_active: "端口转发已停止或不存在",
    database_initialization_failed: "本地数据初始化失败",
  };
  return labels[errorKind] ?? errorKind;
}

function runtimeOperationLabel(operation: string) {
  const labels: Record<string, string> = {
    create_connection: "新建连接",
    update_connection: "编辑连接",
    delete_connection: "删除连接",
    set_favorite: "更新收藏",
    create_group: "新建分组",
    rename_group: "重命名分组",
    delete_group: "删除分组",
    test_connection: "测试 SSH 连接",
    list_remote_directory: "读取远程目录",
    get_server_metrics: "读取服务器监控",
    confirm_host_key: "确认服务器主机密钥",
    save_monitor_preferences: "保存监控设置",
    save_terminal_preferences: "保存终端显示偏好",
    save_connection_preferences: "保存新建连接默认值",
    save_mcp_access_settings: "保存 MCP 授权",
    resolve_mcp_approval_request: "处理 MCP 桌面审批",
    mutate_remote_path: "修改远程文件",
    transfer_remote_file: "传输文件",
    cancel_file_transfer: "取消文件传输",
    start_terminal: "打开 SSH 终端",
    close_terminal: "关闭 SSH 终端",
    start_local_forward: "启动本地端口转发",
    start_dynamic_socks: "启动 SOCKS5 转发",
    start_remote_forward: "启动远程端口转发",
    stop_port_forward: "停止端口转发",
    database_initialization: "初始化本地数据",
  };
  return labels[operation] ?? operation;
}

function runtimeLogLevelLabel(level: RuntimeLogEntry["level"]) {
  if (level === "ERROR") return "错误";
  if (level === "WARN") return "警告";
  return "信息";
}

function runtimeLogStatusClass(level: RuntimeLogEntry["level"]) {
  if (level === "ERROR") return "log-event-status failed";
  if (level === "WARN") return "log-event-status pending";
  return "log-event-status success";
}

function App() {
  const [hosts, setHosts] = useState<Connection[]>([]);
  const [groups, setGroups] = useState<ConnectionGroup[]>([]);
  const [activePane, setActivePane] = useState<UtilityPane>(workspacePaneLabels[defaultWorkspaceLayoutPreferences.activePane]);
  const [monitorOpen, setMonitorOpen] = useState(defaultWorkspaceLayoutPreferences.monitorOpen);
  const [monitorReloadCount, setMonitorReloadCount] = useState(0);
  const [monitorSamples, setMonitorSamples] = useState<Record<string, MonitorSample>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"preferences" | "mcp">("preferences");
  const [applicationInfo, setApplicationInfo] = useState<ApplicationInfo | null>(null);
  const [applicationInfoError, setApplicationInfoError] = useState("");
  const [applicationInfoCopied, setApplicationInfoCopied] = useState(false);
  const [applicationPreferences, setApplicationPreferences] = useState(defaultApplicationPreferences);
  const t = useCallback((text: string) => translateText(applicationPreferences.locale, text), [applicationPreferences.locale]);
  const [applicationPreferencesLoaded, setApplicationPreferencesLoaded] = useState(() => !isTauri());
  const [applicationPreferencesError, setApplicationPreferencesError] = useState("");
  const [terminalPreferences, setTerminalPreferences] = useState(defaultTerminalPreferences);
  const [terminalPreferencesLoaded, setTerminalPreferencesLoaded] = useState(() => !isTauri());
  const [terminalPreferencesError, setTerminalPreferencesError] = useState("");
  const [connectionPreferences, setConnectionPreferences] = useState(defaultConnectionPreferences);
  const [connectionPreferencesDraft, setConnectionPreferencesDraft] = useState(String(defaultConnectionPreferences.defaultConnectTimeoutSecs));
  const [connectionAutoReconnectDraft, setConnectionAutoReconnectDraft] = useState(defaultConnectionPreferences.defaultAutoReconnect);
  const [loadingConnectionPreferences, setLoadingConnectionPreferences] = useState(() => isTauri());
  const [savingConnectionPreferences, setSavingConnectionPreferences] = useState(false);
  const [connectionPreferencesError, setConnectionPreferencesError] = useState("");
  const [monitorPreferences, setMonitorPreferences] = useState(defaultMonitorPreferences);
  const [monitorPreferencesDraft, setMonitorPreferencesDraft] = useState(defaultMonitorPreferences);
  const [mcpAccessSettings, setMcpAccessSettings] = useState<McpAccessSettings>({ enabled: false, hosts: [] });
  const [mcpAccessSettingsDraft, setMcpAccessSettingsDraft] = useState<McpAccessSettings>({ enabled: false, hosts: [] });
  const [loadingMonitorPreferences, setLoadingMonitorPreferences] = useState(() => isTauri());
  const [workspaceLayoutLoaded, setWorkspaceLayoutLoaded] = useState(() => !isTauri());
  const [workspaceLayoutError, setWorkspaceLayoutError] = useState("");
  const [savingMonitorPreferences, setSavingMonitorPreferences] = useState(false);
  const [monitorPreferencesError, setMonitorPreferencesError] = useState("");
  const [monitorPreferencesSaved, setMonitorPreferencesSaved] = useState(false);
  const [loadingMcpAccessSettings, setLoadingMcpAccessSettings] = useState(() => isTauri());
  const [savingMcpAccessSettings, setSavingMcpAccessSettings] = useState(false);
  const [mcpAccessSettingsError, setMcpAccessSettingsError] = useState("");
  const [mcpAccessSettingsSaved, setMcpAccessSettingsSaved] = useState(false);
  const [mcpClient, setMcpClient] = useState<McpClientKey>("codex");
  const [mcpSettingsSection, setMcpSettingsSection] = useState<"connection" | "permissions">("connection");
  const [mcpClientConfiguration, setMcpClientConfiguration] = useState<McpClientConfiguration | null>(null);
  const [mcpClientConfigurationError, setMcpClientConfigurationError] = useState("");
  const [mcpServerCheck, setMcpServerCheck] = useState<McpServerCheck | null>(null);
  const [checkingMcpServer, setCheckingMcpServer] = useState(false);
  const [mcpClientActionMessage, setMcpClientActionMessage] = useState("");
  const [mcpAuditEvents, setMcpAuditEvents] = useState<McpAuditEvent[]>([]);
  const [loadingMcpAudit, setLoadingMcpAudit] = useState(false);
  const [mcpAuditError, setMcpAuditError] = useState("");
  const [mcpAuditSearch, setMcpAuditSearch] = useState("");
  const [logView, setLogView] = useState<"runtime" | "mcp">("runtime");
  const [runtimeLogEntries, setRuntimeLogEntries] = useState<RuntimeLogEntry[]>([]);
  const [loadingRuntimeLogs, setLoadingRuntimeLogs] = useState(false);
  const [runtimeLogError, setRuntimeLogError] = useState("");
  const [runtimeLogLevel, setRuntimeLogLevel] = useState<"all" | RuntimeLogEntry["level"]>("all");
  const [mcpApprovalRequests, setMcpApprovalRequests] = useState<McpApprovalRequest[]>([]);
  const [mcpApprovalClock, setMcpApprovalClock] = useState<{ requestId: string; now: number } | null>(null);
  const [resolvingMcpApprovalId, setResolvingMcpApprovalId] = useState("");
  const [mcpApprovalError, setMcpApprovalError] = useState("");
  const [terminalSessions, setTerminalSessions] = useState<TerminalSessionEntry[]>([]);
  const [sessionContextMenu, setSessionContextMenu] = useState<{ clientKey: string; x: number; y: number } | null>(null);
  const [sftpReloadCount, setSftpReloadCount] = useState(0);
  const [selectedRemoteFiles, setSelectedRemoteFiles] = useState<{ hostId: string; entries: RemoteDirectoryEntry[] } | null>(null);
  const [remoteFileClipboard, setRemoteFileClipboard] = useState<RemoteFileClipboard | null>(null);
  const [fileTransfers, setFileTransfers] = useState<QueuedFileTransfer[]>([]);
  const [portForwards, setPortForwards] = useState<PortForwardInfo[]>([]);
  const [startingLocalForward, setStartingLocalForward] = useState(false);
  const [localForwardError, setLocalForwardError] = useState("");
  const [localForwardMessage, setLocalForwardMessage] = useState("");
  const [activeTerminalKey, setActiveTerminalKey] = useState("");
  const [splitTerminalKeys, setSplitTerminalKeys] = useState<[string, string] | null>(null);
  const [terminalSplitShare, setTerminalSplitShare] = useState(50);
  const [terminalSearchRequest, setTerminalSearchRequest] = useState<{ clientKey: string; requestId: number }>({ clientKey: "", requestId: 0 });
  const [terminalTextInsertRequest, setTerminalTextInsertRequest] = useState<TerminalTextInsertRequest | null>(null);
  const [commandSnippetDialogOpen, setCommandSnippetDialogOpen] = useState(false);
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const [renamingTerminalKey, setRenamingTerminalKey] = useState("");
  const [terminalLabelDraft, setTerminalLabelDraft] = useState("");
  const [connectionDialogOpen, setConnectionDialogOpen] = useState(false);
  const [editingConnection, setEditingConnection] = useState<Connection | null>(null);
  const [connectionDialogInitialValues, setConnectionDialogInitialValues] = useState<ConnectionDialogInitialValues | null>(null);
  const [sshConfigImportOpen, setSshConfigImportOpen] = useState(false);
  const [pendingImportedSshHost, setPendingImportedSshHost] = useState<OpenSshConfigHost | null>(null);
  const [importedSshConfigAliases, setImportedSshConfigAliases] = useState<string[]>([]);
  const [importedSshConnections, setImportedSshConnections] = useState<ImportedSshConnection[]>([]);
  const [movingConnection, setMovingConnection] = useState<Connection | null>(null);
  const [groupDialogOpen, setGroupDialogOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<ConnectionGroup | null>(null);
  const [terminalExpanded, setTerminalExpanded] = useState(defaultWorkspaceLayoutPreferences.terminalExpanded);
  const [fileShare, setFileShare] = useState(defaultWorkspaceLayoutPreferences.filePaneSharePercent);
  const [search, setSearch] = useState("");
  const [reloadCount, setReloadCount] = useState(0);
  const [loadingConnections, setLoadingConnections] = useState(() => isTauri());
  const [connectionError, setConnectionError] = useState("");
  const [connectionActionMessage, setConnectionActionMessage] = useState<{ hostId: string; message: string } | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);
  const [confirmingHostKey, setConfirmingHostKey] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const settingsRef = useRef<HTMLDialogElement>(null);
  const hostKeyDialogRef = useRef<HTMLDialogElement>(null);
  const mcpApprovalDialogRef = useRef<HTMLDialogElement>(null);
  const sessionContextMenuRef = useRef<HTMLDivElement>(null);
  const mcpApprovalRefreshVersionRef = useRef(0);
  const terminalTextInsertRequestIdRef = useRef(0);
  const resolvingMcpApprovalRef = useRef(false);
  const hostKeyPromptRef = useRef<HostKeyPrompt | null>(null);
  const hostKeyPromptQueueRef = useRef<HostKeyPrompt[]>([]);
  const workbenchRef = useRef<HTMLElement>(null);
  const cancelTerminalRenameRef = useRef(false);
  const fileTransferQueueRef = useRef<QueuedFileTransfer[]>([]);
  const fileTransferQueueRunningRef = useRef(false);
  const fileTransferQueuePausedRef = useRef(false);
  const fileTransferPausedForRef = useRef<string | null>(null);
  const retryingFileTransfersRef = useRef(new Set<string>());
  const fileTransferSpeedSamplesRef = useRef(new Map<string, { bytes: number; sampledAt: number; bytesPerSecond: number | null }>());
  const applicationPreferencesDirtyRef = useRef(false);
  const applicationPreferencesSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const terminalPreferencesDirtyRef = useRef(false);
  const terminalPreferencesSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const runFileTransferQueueRef = useRef<() => void>(() => {});
  const activeTerminal = sessionPickerOpen ? undefined : terminalSessions.find((session) => session.clientKey === activeTerminalKey);
  const terminalSplitActive = Boolean(splitTerminalKeys && splitTerminalKeys.every((key) => terminalSessions.some((session) => session.clientKey === key)));
  const selectedHost = hosts.find((host) => host.id === activeTerminal?.host.id) ?? activeTerminal?.host;
  const selectedHostMonitorCacheKey = selectedHost ? getMonitorCacheKey(selectedHost) : "";
  const selectedHostMonitorSample = selectedHostMonitorCacheKey ? monitorSamples[selectedHostMonitorCacheKey] ?? null : null;
  const selectedRemoteEntries = selectedRemoteFiles && selectedRemoteFiles.hostId === selectedHost?.id ? selectedRemoteFiles.entries : [];
  const showSessionPicker = sessionPickerOpen || terminalSessions.length === 0;
  const showSessionBar = terminalSessions.length > 0;
  const workbenchRows = showSessionBar
    ? terminalExpanded || showSessionPicker
      ? "38px minmax(0, 1fr)"
      : `38px minmax(140px, 1fr) 5px minmax(180px, ${fileShare}%)`
    : "minmax(0, 1fr)";
  const selectedHostConnectionKey = activeTerminal?.status === "connected" ? activeTerminal.clientKey : null;
  const selectedHostSshSessionId = activeTerminal?.status === "connected" ? activeTerminal.sessionId : null;
  const selectedHostConnected = Boolean(selectedHostConnectionKey);
  const canShowMonitor = !showSessionPicker && selectedHostConnected && Boolean(selectedHost);
  const showMonitor = monitorOpen && canShowMonitor;
  const sampleSelectedHostMetrics = shouldSampleSelectedHostMetrics({
    hostId: selectedHost?.id ?? null,
    sessionStatus: activeTerminal?.status ?? null,
    sessionPickerOpen: showSessionPicker,
  });
  const pendingMcpApproval = mcpApprovalRequests[0];
  const pendingMcpApprovalId = pendingMcpApproval?.id;
  const pendingMcpApprovalExpiresAt = pendingMcpApproval?.expiresAtUnixMs;
  const approvalClockNow = pendingMcpApproval && mcpApprovalClock?.requestId === pendingMcpApproval.id
    ? mcpApprovalClock.now
    : pendingMcpApproval
      ? pendingMcpApproval.expiresAtUnixMs - 60_000
      : 0;
  const mcpApprovalSecondsRemaining = pendingMcpApproval
    ? Math.ceil(Math.max(0, pendingMcpApproval.expiresAtUnixMs - approvalClockNow) / 1000)
    : 0;
  const filteredHosts = hosts.filter((host) => `${host.name} ${host.hostname} ${host.username} ${host.groupName ?? ""}`.toLowerCase().includes(search.toLowerCase()));
  const queueHostKeyPrompt = useCallback((prompt: HostKeyPrompt) => {
    const isDuplicateSftpPrompt = (candidate: HostKeyPrompt) => candidate.origin === "sftp"
      && prompt.origin === "sftp"
      && !candidate.transferId
      && !prompt.transferId
      && candidate.hostId === prompt.hostId
      && candidate.algorithm === prompt.algorithm
      && candidate.fingerprint === prompt.fingerprint
      && candidate.previousFingerprint === prompt.previousFingerprint;
    if (hostKeyPromptRef.current && isDuplicateSftpPrompt(hostKeyPromptRef.current)) return;
    if (hostKeyPromptQueueRef.current.some(isDuplicateSftpPrompt)) return;
    if (hostKeyPromptRef.current) {
      hostKeyPromptQueueRef.current.push(prompt);
      return;
    }
    hostKeyPromptRef.current = prompt;
    setHostKeyPrompt(prompt);
  }, []);

  const advanceHostKeyPrompt = useCallback(() => {
    const next = hostKeyPromptQueueRef.current.shift() ?? null;
    hostKeyPromptRef.current = next;
    setHostKeyPrompt(next);
  }, []);

  const removeQueuedHostKeyPrompt = useCallback((transferId: string) => {
    if (hostKeyPromptRef.current?.transferId === transferId) {
      advanceHostKeyPrompt();
      return;
    }
    hostKeyPromptQueueRef.current = hostKeyPromptQueueRef.current.filter((prompt) => prompt.transferId !== transferId);
  }, [advanceHostKeyPrompt]);

  const onSftpHostKeyRequired = useCallback((result: SftpHostKeyEvent) => {
    if (!selectedHost) return;
    queueHostKeyPrompt({
      hostId: selectedHost.id,
      hostName: selectedHost.name,
      algorithm: result.algorithm,
      fingerprint: result.fingerprint,
      ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
      origin: "sftp",
    });
  }, [queueHostKeyPrompt, selectedHost]);

  const onMonitorHostKeyRequired = useCallback((result: SftpHostKeyEvent) => {
    if (!selectedHost) return;
    queueHostKeyPrompt({
      hostId: selectedHost.id,
      hostName: selectedHost.name,
      algorithm: result.algorithm,
      fingerprint: result.fingerprint,
      ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
      origin: "monitor",
    });
  }, [queueHostKeyPrompt, selectedHost]);

  const saveMonitorSample = useCallback((cacheKey: string, sample: MonitorSample) => {
    setMonitorSamples((current) => ({ ...current, [cacheKey]: sample }));
  }, []);

  const invalidateMonitorSample = useCallback((cacheKey: string) => {
    setMonitorSamples((current) => {
      if (!current[cacheKey]) return current;
      const next = { ...current };
      delete next[cacheKey];
      return next;
    });
  }, []);

  const loadTerminalPreferences = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const preferences = await invoke<Partial<TerminalPreferences>>("get_terminal_preferences");
      setTerminalPreferences(completeTerminalPreferences(preferences));
      setTerminalPreferencesLoaded(true);
    } catch (error) {
      setTerminalPreferencesError(`读取终端显示偏好失败：${String(error)}`);
    }
  }, []);

  const loadApplicationPreferences = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const preferences = await invoke<Partial<ApplicationPreferences>>("get_application_preferences");
      setApplicationPreferences(completeApplicationPreferences(preferences));
      setApplicationPreferencesLoaded(true);
      setApplicationPreferencesError("");
    } catch (error) {
      setApplicationPreferencesError(`读取应用设置失败：${String(error)}`);
    }
  }, []);

  const selectRemoteFiles = useCallback((entries: RemoteDirectoryEntry[]) => {
    setSelectedRemoteFiles(entries.length > 0 && selectedHost ? { hostId: selectedHost.id, entries } : null);
  }, [selectedHost]);

  const updateFileTransfer = useCallback((id: string, changes: Partial<FileTransferQueueItem>) => {
    setFileTransfers((items) => items.map((item) => item.id === id ? { ...item, ...changes } : item));
  }, []);

  const continuePausedFileTransferQueue = useCallback((transferId: string, resolution?: {
    status: "cancelled" | "failed";
    error: string;
  }) => {
    if (resolution) {
      fileTransferQueueRef.current = fileTransferQueueRef.current.filter((item) => item.id !== transferId);
      retryingFileTransfersRef.current.delete(transferId);
      updateFileTransfer(transferId, resolution);
      removeQueuedHostKeyPrompt(transferId);
    }
    if (fileTransferPausedForRef.current !== transferId) return;
    fileTransferPausedForRef.current = null;
    fileTransferQueuePausedRef.current = false;
    window.setTimeout(() => runFileTransferQueueRef.current(), 0);
  }, [removeQueuedHostKeyPrompt, updateFileTransfer]);

  const runFileTransferQueue = useCallback(() => {
    if (fileTransferQueueRunningRef.current || fileTransferQueuePausedRef.current) return;
    fileTransferQueueRunningRef.current = true;
    void (async () => {
      let remoteDirectoryChanged = false;
      while (fileTransferQueueRef.current.length > 0 && !fileTransferQueuePausedRef.current) {
        const task = fileTransferQueueRef.current.shift();
        if (!task) continue;
        updateFileTransfer(task.id, { status: "running", error: "", speedBytesPerSecond: null });
        fileTransferSpeedSamplesRef.current.set(task.id, { bytes: 0, sampledAt: performance.now(), bytesPerSecond: null });
        let waitingForHostKey = false;
        try {
          const progressChannel = new Channel<FileTransferStreamMessage>();
          progressChannel.onmessage = (message) => {
            if (message.type === "progress") {
              const previous = fileTransferSpeedSamplesRef.current.get(task.id);
              if (!previous) return;
              const now = performance.now();
              let speedBytesPerSecond = previous.bytesPerSecond;
              if (now - previous.sampledAt >= 500) {
                const elapsedSeconds = (now - previous.sampledAt) / 1000;
                const sampleSpeed = Math.max(0, message.transferredBytes - previous.bytes) / elapsedSeconds;
                speedBytesPerSecond = previous.bytesPerSecond === null
                  ? sampleSpeed
                  : previous.bytesPerSecond * 0.65 + sampleSpeed * 0.35;
                fileTransferSpeedSamplesRef.current.set(task.id, {
                  bytes: message.transferredBytes,
                  sampledAt: now,
                  bytesPerSecond: speedBytesPerSecond,
                });
              }
              updateFileTransfer(task.id, {
                transferredBytes: message.transferredBytes,
                totalBytes: message.totalBytes,
                speedBytesPerSecond,
              });
            }
          };
          const result = await invoke<FileTransferResult>("transfer_remote_file", {
            request: task.request,
            progressChannel,
          });
          switch (result.status) {
            case "completed":
              updateFileTransfer(task.id, { status: "completed", error: "" });
              if (task.direction !== "download") remoteDirectoryChanged = true;
              break;
            case "cancelled":
              updateFileTransfer(task.id, { status: "cancelled" });
              break;
            case "authentication_rejected":
              updateFileTransfer(task.id, { status: "failed", error: "SSH 服务器拒绝了此认证方式或凭据" });
              break;
            case "destination_exists":
              if (task.direction === "remote_copy" && !task.request.overwrite) {
                if (await confirmDialog(`${t("目标文件已存在，确认覆盖吗？")}\n${JSON.stringify(result.path)}`, { title: t("确认覆盖"), kind: "warning" })) {
                  fileTransferQueueRef.current.unshift({ ...task, request: { ...task.request, overwrite: true } });
                  updateFileTransfer(task.id, { status: "queued", error: "" });
                } else {
                  updateFileTransfer(task.id, { status: "cancelled", error: "已取消覆盖" });
                }
              } else {
                updateFileTransfer(task.id, { status: "failed", retryable: false, error: `目标文件已存在，请刷新目录并重新确认覆盖：${result.path}` });
              }
              break;
            case "host_key_confirmation_required":
            case "host_key_changed":
              waitingForHostKey = true;
              fileTransferQueuePausedRef.current = true;
              fileTransferPausedForRef.current = task.id;
              updateFileTransfer(task.id, {
                status: "queued",
                transferredBytes: 0,
                totalBytes: null,
                speedBytesPerSecond: null,
                error: "等待确认服务器主机密钥",
              });
              fileTransferQueueRef.current.unshift(task);
              queueHostKeyPrompt({
                hostId: task.request.connectionId,
                hostName: task.hostName,
                algorithm: result.algorithm,
                fingerprint: result.fingerprint,
                ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
                origin: "sftp",
                transferId: task.id,
              });
              break;
            default:
              updateFileTransfer(task.id, { status: "failed", error: "服务器返回了未知的传输状态" });
          }
        } catch (error) {
          updateFileTransfer(task.id, { status: "failed", error: String(error) });
        } finally {
          fileTransferSpeedSamplesRef.current.delete(task.id);
          if (!waitingForHostKey) updateFileTransfer(task.id, { speedBytesPerSecond: null });
          if (!waitingForHostKey) retryingFileTransfersRef.current.delete(task.id);
        }
      }
      if (remoteDirectoryChanged) setSftpReloadCount((count) => count + 1);
      if (!fileTransferQueuePausedRef.current && fileTransferQueueRef.current.length === 0 && remoteDirectoryChanged) {
        setSelectedRemoteFiles(null);
      }
      fileTransferQueueRunningRef.current = false;
    })();
  }, [queueHostKeyPrompt, t, updateFileTransfer]);
  useEffect(() => {
    runFileTransferQueueRef.current = runFileTransferQueue;
  }, [runFileTransferQueue]);

  const enqueueFileTransfer = useCallback((direction: FileTransferRequest["direction"], selection: {
    localPath?: string;
    sourceRemotePath?: string;
    remotePath: string;
    fileName: string;
    overwrite: boolean;
  }) => {
    if (!selectedHost || !isTauri()) return;
    const id = crypto.randomUUID();
    const request: FileTransferRequest = {
      transferId: id,
      connectionId: selectedHost.id,
      direction,
      ...(selection.localPath === undefined ? {} : { localPath: selection.localPath }),
      ...(selection.sourceRemotePath === undefined ? {} : { sourceRemotePath: selection.sourceRemotePath }),
      remotePath: selection.remotePath,
      overwrite: selection.overwrite,
    };
    const item: QueuedFileTransfer = {
      id,
      direction,
      hostName: selectedHost.name,
      fileName: selection.fileName,
      status: "queued",
      transferredBytes: 0,
      totalBytes: null,
      error: "",
      request,
    };
    fileTransferQueueRef.current.push(item);
    setFileTransfers((items) => [...items, item]);
    setActivePane("传输");
    runFileTransferQueueRef.current();
  }, [selectedHost]);

  const cancelFileTransfer = useCallback((id: string) => {
    const task = fileTransfers.find((item) => item.id === id);
    if (!task) return;
    if (task.status === "queued") {
      if (fileTransferPausedForRef.current === id) {
        continuePausedFileTransferQueue(id, { status: "cancelled", error: "传输已取消" });
      } else {
        fileTransferQueueRef.current = fileTransferQueueRef.current.filter((item) => item.id !== id);
        retryingFileTransfersRef.current.delete(id);
        updateFileTransfer(id, { status: "cancelled" });
      }
      return;
    }
    if (task.status !== "running") return;
    void invoke<boolean>("cancel_file_transfer", { transferId: id })
      .then((accepted) => {
        if (!accepted) updateFileTransfer(id, { error: "传输已进入文件保存阶段或已经结束，当前无法取消" });
      })
      .catch((error: unknown) => updateFileTransfer(id, { error: `取消传输失败：${String(error)}` }));
  }, [continuePausedFileTransferQueue, fileTransfers, updateFileTransfer]);

  const retryFileTransfer = useCallback((id: string) => {
    const task = fileTransfers.find((item) => item.id === id);
    if (!task || !canRetryFileTransfer(task.status, task.retryable !== false, retryingFileTransfersRef.current.has(id))) return;
    retryingFileTransfersRef.current.add(id);
    const retry = { ...task, status: "queued" as const, transferredBytes: 0, totalBytes: null, speedBytesPerSecond: null, error: "", retryable: true };
    fileTransferQueueRef.current.push(retry);
    updateFileTransfer(id, { status: "queued", transferredBytes: 0, totalBytes: null, speedBytesPerSecond: null, error: "", retryable: true });
    runFileTransferQueueRef.current();
  }, [fileTransfers, updateFileTransfer]);

  const clearFinishedFileTransfers = useCallback(() => {
    setFileTransfers((items) => items.filter((item) => !isFinishedFileTransfer(item.status)));
    fileTransferQueueRef.current = fileTransferQueueRef.current.filter((item) => !isFinishedFileTransfer(item.status));
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoadingConnections(true);
      void Promise.all([
        invoke<Connection[]>("list_connections", { query: search || null }),
        invoke<ConnectionGroup[]>("list_groups"),
      ]).then(([connections, nextGroups]) => {
        if (cancelled) return;
        setHosts(connections);
        setGroups(nextGroups);
        setConnectionError("");
      }).catch((error: unknown) => {
        if (!cancelled) setConnectionError(String(error));
      }).finally(() => {
        if (!cancelled) setLoadingConnections(false);
      });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [search, reloadCount]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<MonitorPreferences>("get_monitor_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setMonitorPreferences(preferences);
        setMonitorPreferencesDraft(preferences);
        setMonitorPreferencesError("");
      })
      .catch((error: unknown) => {
        if (!cancelled) setMonitorPreferencesError(`读取监控设置失败：${String(error)}`);
      })
      .finally(() => {
        if (!cancelled) setLoadingMonitorPreferences(false);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<Partial<ApplicationPreferences>>("get_application_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setApplicationPreferences(completeApplicationPreferences(preferences));
        setApplicationPreferencesLoaded(true);
        setApplicationPreferencesError("");
      })
      .catch((error: unknown) => {
        if (!cancelled) setApplicationPreferencesError(`读取应用设置失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    document.documentElement.lang = applicationPreferences.locale === "en_us" ? "en" : "zh-CN";
  }, [applicationPreferences.locale]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<Partial<TerminalPreferences>>("get_terminal_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setTerminalPreferences(completeTerminalPreferences(preferences));
        setTerminalPreferencesLoaded(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) setTerminalPreferencesError(`读取终端显示偏好失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<ApplicationInfo>("get_application_info")
      .then((info) => {
        if (cancelled) return;
        setApplicationInfo(info);
        setApplicationInfoError("");
      })
      .catch((error: unknown) => {
        if (!cancelled) setApplicationInfoError(`读取应用信息失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<ConnectionPreferences>("get_connection_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setConnectionPreferences(preferences);
        setConnectionPreferencesDraft(String(preferences.defaultConnectTimeoutSecs));
        setConnectionAutoReconnectDraft(preferences.defaultAutoReconnect);
        setConnectionPreferencesError("");
      })
      .catch((error: unknown) => {
        if (!cancelled) setConnectionPreferencesError(`读取连接默认设置失败：${String(error)}`);
      })
      .finally(() => {
        if (!cancelled) setLoadingConnectionPreferences(false);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isTauri() || !terminalPreferencesLoaded || !terminalPreferencesDirtyRef.current) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      terminalPreferencesSaveQueueRef.current = terminalPreferencesSaveQueueRef.current
        .catch(() => {})
        .then(async () => {
          await invoke<TerminalPreferences>("save_terminal_preferences", { preferences: terminalPreferences });
          if (!cancelled) setTerminalPreferencesError("");
        })
        .catch((error: unknown) => {
          if (!cancelled) setTerminalPreferencesError(`保存终端显示偏好失败：${String(error)}`);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [terminalPreferences, terminalPreferencesLoaded]);

  useEffect(() => {
    if (!isTauri() || !applicationPreferencesLoaded || !applicationPreferencesDirtyRef.current) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      applicationPreferencesSaveQueueRef.current = applicationPreferencesSaveQueueRef.current
        .catch(() => {})
        .then(async () => {
          await invoke<ApplicationPreferences>("save_application_preferences", { preferences: applicationPreferences });
          if (!cancelled) {
            applicationPreferencesDirtyRef.current = false;
            setApplicationPreferencesError("");
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) setApplicationPreferencesError(`保存应用设置失败：${String(error)}`);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [applicationPreferences, applicationPreferencesLoaded]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<WorkspaceLayoutPreferences>("get_workspace_layout_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setFileShare(preferences.filePaneSharePercent);
        setTerminalExpanded(preferences.terminalExpanded);
        setMonitorOpen(preferences.monitorOpen);
        setActivePane(workspacePaneLabels[preferences.activePane]);
        setWorkspaceLayoutError("");
        setWorkspaceLayoutLoaded(true);
      })
      .catch((error: unknown) => {
        if (!cancelled) setWorkspaceLayoutError(`读取工作区布局失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isTauri() || !workspaceLayoutLoaded) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void invoke<WorkspaceLayoutPreferences>("save_workspace_layout_preferences", {
        preferences: {
          filePaneSharePercent: fileShare,
          terminalExpanded,
          monitorOpen,
          activePane: workspacePaneKeys[activePane],
        },
      }).then(() => {
        if (!cancelled) setWorkspaceLayoutError("");
      }).catch((error: unknown) => {
        if (!cancelled) setWorkspaceLayoutError(`保存工作区布局失败：${String(error)}`);
      });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activePane, fileShare, monitorOpen, terminalExpanded, workspaceLayoutLoaded]);

  useEffect(() => {
    if (!isTauri() || activePane !== "转发") return;
    let cancelled = false;
    let requestPending = false;
    const refreshForwards = async () => {
      if (requestPending) return;
      requestPending = true;
      try {
        const forwards = await invoke<PortForwardInfo[]>("list_port_forwards");
        if (!cancelled) setPortForwards(forwards);
      } catch (error) {
        if (!cancelled) setLocalForwardError(`读取转发状态失败：${String(error)}`);
      } finally {
        requestPending = false;
      }
    };
    void refreshForwards();
    const timer = window.setInterval(() => void refreshForwards(), 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activePane]);

  useEffect(() => {
    if (!pendingMcpApprovalId || pendingMcpApprovalExpiresAt == null) return;
    const updateClock = () => setMcpApprovalClock({ requestId: pendingMcpApprovalId, now: Date.now() });
    const initialTimer = window.setTimeout(updateClock, 0);
    const timer = window.setInterval(updateClock, 250);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(timer);
    };
  }, [pendingMcpApprovalId, pendingMcpApprovalExpiresAt]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<McpAccessSettings>("get_mcp_access_settings")
      .then((settings) => {
        if (cancelled) return;
        setMcpAccessSettings(settings);
        setMcpAccessSettingsDraft(settings);
        setMcpAccessSettingsError("");
      })
      .catch((error: unknown) => {
        if (!cancelled) setMcpAccessSettingsError(`读取 MCP 授权失败：${String(error)}`);
      })
      .finally(() => {
        if (!cancelled) setLoadingMcpAccessSettings(false);
      });
    return () => { cancelled = true; };
  }, [reloadCount, settingsOpen, settingsTab]);

  useEffect(() => {
    if (!settingsOpen || settingsTab !== "mcp" || !isTauri()) return;
    let cancelled = false;
    void invoke<McpClientConfiguration>("get_mcp_client_configuration")
      .then((configuration) => {
        if (!cancelled) {
          setMcpClientConfiguration(configuration);
          setMcpClientConfigurationError("");
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setMcpClientConfigurationError(`读取 MCP 客户端配置失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, [settingsOpen, settingsTab]);

  const loadMcpAuditEvents = useCallback(async () => {
    if (!isTauri()) {
      setMcpAuditError("请在 LiteShell 桌面端查看 MCP 调用记录");
      return;
    }
    setLoadingMcpAudit(true);
    setMcpAuditError("");
    try {
      const events = await invoke<McpAuditEvent[]>("list_recent_mcp_audit_events");
      setMcpAuditEvents(events);
    } catch (error) {
      setMcpAuditError(`读取 MCP 调用记录失败：${String(error)}`);
    } finally {
      setLoadingMcpAudit(false);
    }
  }, []);

  const loadRuntimeLogs = useCallback(async () => {
    if (!isTauri()) {
      setRuntimeLogError("请在 LiteShell 桌面端查看应用运行日志");
      return;
    }
    setLoadingRuntimeLogs(true);
    setRuntimeLogError("");
    try {
      const entries = await invoke<RuntimeLogEntry[]>("list_recent_runtime_logs");
      setRuntimeLogEntries(entries);
    } catch (error) {
      setRuntimeLogError(`读取应用运行日志失败：${String(error)}`);
    } finally {
      setLoadingRuntimeLogs(false);
    }
  }, []);

  const activateUtilityPane = useCallback((pane: UtilityPane) => {
    setActivePane(pane);
    if (pane === "日志") {
      if (logView === "mcp") void loadMcpAuditEvents();
      else void loadRuntimeLogs();
    }
  }, [loadMcpAuditEvents, loadRuntimeLogs, logView]);

  const selectLogView = (view: "runtime" | "mcp") => {
    setLogView(view);
    if (view === "mcp") void loadMcpAuditEvents();
    else void loadRuntimeLogs();
  };

  const loadMcpApprovalRequests = async () => {
    if (!isTauri()) return;
    const refreshVersion = ++mcpApprovalRefreshVersionRef.current;
    try {
      const requests = await invoke<McpApprovalRequest[]>("list_pending_mcp_approval_requests");
      if (refreshVersion !== mcpApprovalRefreshVersionRef.current) return;
      setMcpApprovalRequests(requests);
      setMcpApprovalError("");
    } catch (error) {
      if (refreshVersion !== mcpApprovalRefreshVersionRef.current) return;
      setMcpApprovalError(`读取 MCP 桌面审批请求失败：${String(error)}`);
    }
  };

  const resolveMcpApproval = async (approve: boolean) => {
    const request = mcpApprovalRequests[0];
    if (!request || !isTauri() || resolvingMcpApprovalRef.current) return;
    resolvingMcpApprovalRef.current = true;
    setResolvingMcpApprovalId(request.id);
    setMcpApprovalError("");
    try {
      const resolved = await invoke<boolean>("resolve_mcp_approval_request", {
        id: request.id,
        requestDigest: request.requestDigest,
        approve,
      });
      if (!resolved) setMcpApprovalError("请求已过期或已处理，远程操作不会执行");
      await loadMcpApprovalRequests();
    } catch (error) {
      setMcpApprovalError(`提交 MCP 审批决定失败：${String(error)}`);
    } finally {
      resolvingMcpApprovalRef.current = false;
      setResolvingMcpApprovalId("");
    }
  };

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    let loading = false;
    const refresh = async () => {
      if (cancelled || loading) return;
      loading = true;
      const refreshVersion = ++mcpApprovalRefreshVersionRef.current;
      try {
        const requests = await invoke<McpApprovalRequest[]>("list_pending_mcp_approval_requests");
        if (!cancelled && refreshVersion === mcpApprovalRefreshVersionRef.current) {
          setMcpApprovalRequests(requests);
          setMcpApprovalError("");
        }
      } catch (error) {
        if (!cancelled && refreshVersion === mcpApprovalRefreshVersionRef.current) {
          setMcpApprovalError(`读取 MCP 桌面审批请求失败：${String(error)}`);
        }
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 750);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const dialog = mcpApprovalDialogRef.current;
    if (!dialog) return;
    if (mcpApprovalRequests.length > 0 && !dialog.open) dialog.showModal();
    if (mcpApprovalRequests.length === 0 && dialog.open) dialog.close();
  }, [mcpApprovalRequests]);

  const saveConnectionPreferences = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const defaultConnectTimeoutSecs = Number(connectionPreferencesDraft);
    if (!Number.isInteger(defaultConnectTimeoutSecs) || defaultConnectTimeoutSecs < 1 || defaultConnectTimeoutSecs > 120) {
      setConnectionPreferencesError("默认连接超时需在 1 到 120 秒之间");
      return;
    }
    setSavingConnectionPreferences(true);
    setConnectionPreferencesError("");
    try {
      const saved = await invoke<ConnectionPreferences>("save_connection_preferences", {
        preferences: { defaultConnectTimeoutSecs, defaultAutoReconnect: connectionAutoReconnectDraft },
      });
      setConnectionPreferences(saved);
      setConnectionPreferencesDraft(String(saved.defaultConnectTimeoutSecs));
      setConnectionAutoReconnectDraft(saved.defaultAutoReconnect);
    } catch (error) {
      setConnectionPreferencesError(`保存连接默认设置失败：${String(error)}`);
    } finally {
      setSavingConnectionPreferences(false);
    }
  };

  const saveMonitorPreferences = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isValidMonitorPreferences(monitorPreferencesDraft)) {
      setMonitorPreferencesError("刷新间隔或告警阈值无效，请检查输入");
      return;
    }
    setSavingMonitorPreferences(true);
    setMonitorPreferencesError("");
    setMonitorPreferencesSaved(false);
    try {
      const saved = await invoke<MonitorPreferences>("save_monitor_preferences", {
        preferences: monitorPreferencesDraft,
      });
      setMonitorPreferences(saved);
      setMonitorPreferencesDraft(saved);
      setMonitorPreferencesSaved(true);
    } catch (error) {
      setMonitorPreferencesError(`保存监控设置失败：${String(error)}`);
    } finally {
      setSavingMonitorPreferences(false);
    }
  };

  const saveMcpAccessSettings = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSavingMcpAccessSettings(true);
    setMcpAccessSettingsError("");
    setMcpAccessSettingsSaved(false);
    try {
      const saved = await invoke<McpAccessSettings>("save_mcp_access_settings", {
        settings: mcpAccessSettingsDraft,
      });
      setMcpAccessSettings(saved);
      setMcpAccessSettingsDraft(saved);
      setMcpAccessSettingsSaved(true);
    } catch (error) {
      setMcpAccessSettingsError(`保存 MCP 授权失败：${String(error)}`);
    } finally {
      setSavingMcpAccessSettings(false);
    }
  };

  const checkMcpServer = async () => {
    setCheckingMcpServer(true);
    setMcpClientActionMessage("");
    try {
      const result = await invoke<McpServerCheck>("check_mcp_server");
      setMcpServerCheck(result);
    } catch (error) {
      setMcpServerCheck({ ready: false, message: `MCP Server 检查失败：${String(error)}` });
    } finally {
      setCheckingMcpServer(false);
    }
  };

  const openSessionPicker = useCallback(() => {
    setSessionPickerOpen(true);
    setReloadCount((count) => count + 1);
  }, []);

  const copyMcpClientConfiguration = async () => {
    const configuration = mcpClient === "codex"
      ? mcpClientConfiguration?.codexToml
      : mcpClient === "claudeCode"
        ? mcpClientConfiguration?.claudeCodeJson
        : mcpClientConfiguration?.cursorJson;
    if (!configuration) return;
    try {
      await navigator.clipboard.writeText(configuration);
      setMcpClientActionMessage("配置片段已复制");
    } catch {
      setMcpClientActionMessage("无法访问剪贴板，请手动复制配置片段");
    }
  };

  useEffect(() => {
    if (settingsOpen) settingsRef.current?.showModal();
    else settingsRef.current?.close();
  }, [settingsOpen]);

  useEffect(() => {
    const dialog = hostKeyDialogRef.current;
    if (hostKeyPrompt && !dialog?.open) dialog?.showModal();
    else if (!hostKeyPrompt && dialog?.open) dialog.close();
  }, [hostKeyPrompt]);

  useEffect(() => {
    const focusConnectionSearch = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (event.ctrlKey && event.key.toLowerCase() === "k" && !target?.closest("input, textarea, select, [contenteditable='true'], .xterm") && !connectionDialogOpen && !groupDialogOpen && !settingsRef.current?.open) {
        event.preventDefault();
        openSessionPicker();
        requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", focusConnectionSearch);
    return () => window.removeEventListener("keydown", focusConnectionSearch);
  }, [connectionDialogOpen, groupDialogOpen, openSessionPicker]);

  useEffect(() => {
    if (!sessionContextMenu) return;
    requestAnimationFrame(() => sessionContextMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!sessionContextMenuRef.current?.contains(event.target as Node)) setSessionContextMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSessionContextMenu(null);
    };
    window.addEventListener("pointerdown", closeOnOutsidePointer);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("pointerdown", closeOnOutsidePointer);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [sessionContextMenu]);

  const openConnectionDialog = useCallback((connection: Connection | null = null, initialValues: ConnectionDialogInitialValues | null = null) => {
    setEditingConnection(connection);
    setConnectionDialogInitialValues(initialValues);
    setConnectionDialogOpen(true);
  }, []);

  useEffect(() => {
    const openNewConnection = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.key.toLowerCase() !== "n" || event.repeat) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (document.querySelector("dialog[open]") || target?.closest("input, textarea, select, [contenteditable='true'], .xterm")) return;
      event.preventDefault();
      openConnectionDialog();
    };
    window.addEventListener("keydown", openNewConnection);
    return () => window.removeEventListener("keydown", openNewConnection);
  }, [openConnectionDialog]);

  useEffect(() => {
    const openSettings = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || event.repeat || (event.key !== "," && event.code !== "Comma")) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (document.querySelector("dialog[open]") || target?.closest("input, textarea, select, [contenteditable='true'], .xterm")) return;
      event.preventDefault();
      setSettingsTab("preferences");
      setSettingsOpen(true);
    };
    window.addEventListener("keydown", openSettings);
    return () => window.removeEventListener("keydown", openSettings);
  }, []);

  const moveConnectionToGroup = async (connection: Connection, groupId: string | null) => {
    await invoke<Connection>("update_connection", {
      id: connection.id,
      draft: {
        name: connection.name,
        hostname: connection.hostname,
        port: connection.port,
        username: connection.username,
        groupId,
        jumpHostId: connection.jumpHostId,
        authKind: connection.authKind,
        authSecret: null,
        passphrase: null,
        connectTimeoutSecs: connection.connectTimeoutSecs,
        autoReconnect: connection.autoReconnect,
      },
    });
    setConnectionActionMessage(null);
    setReloadCount((value) => value + 1);
  };

  const onConnectionSaved = (connection: Connection) => {
    setSearch("");
    setConnectionDialogOpen(false);
    setEditingConnection(null);
    setConnectionDialogInitialValues(null);
    if (pendingImportedSshHost) {
      const alias = pendingImportedSshHost.alias;
      setImportedSshConfigAliases((current) => current.some((item) => item.toLowerCase() === alias.toLowerCase()) ? current : [...current, alias]);
      setImportedSshConnections((current) => [...current.filter((item) => item.alias.toLowerCase() !== alias.toLowerCase()), { alias, connection }]);
      setPendingImportedSshHost(null);
      setSshConfigImportOpen(true);
    }
    setReloadCount((value) => value + 1);
  };

  const closeConnectionDialog = () => {
    setConnectionDialogOpen(false);
    setEditingConnection(null);
    setConnectionDialogInitialValues(null);
    if (pendingImportedSshHost) setSshConfigImportOpen(true);
    setPendingImportedSshHost(null);
  };

  const startImportedSshConnection = (host: OpenSshConfigHost) => {
    setPendingImportedSshHost(host);
    openConnectionDialog(null, {
      name: host.alias,
      hostname: host.hostname,
      port: host.port,
      username: host.username,
      authKind: host.usesIdentityFile ? "private_key" : "password",
    });
  };

  const toggleFavorite = async (connection: Connection) => {
    try {
      await invoke("set_favorite", { id: connection.id, favorite: !connection.favorite });
      setReloadCount((value) => value + 1);
    } catch (error) {
      setConnectionError(String(error));
    }
  };

  const removeConnection = async (connection: Connection) => {
    if (!window.confirm(t("连接删除确认").replace("{name}", connection.name))) return;
    try {
      await invoke("delete_connection", { id: connection.id });
      setReloadCount((value) => value + 1);
    } catch (error) {
      setConnectionError(String(error));
    }
  };

  const onGroupSaved = () => {
    setGroupDialogOpen(false);
    setReloadCount((value) => value + 1);
  };

  const beginMcpAccessSettingsLoad = () => {
    setLoadingMcpAccessSettings(true);
    setMcpAccessSettingsError("");
    setMcpAccessSettingsSaved(false);
  };

  const showSettings = (tab: "preferences" | "mcp" = "preferences") => {
    if (tab === "mcp") beginMcpAccessSettingsLoad();
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const selectSettingsTab = (tab: "preferences" | "mcp") => {
    if (tab === "mcp") beginMcpAccessSettingsLoad();
    setSettingsTab(tab);
  };

  const openMcpAuditLog = () => {
    setLogView("mcp");
    setActivePane("日志");
    void loadMcpAuditEvents();
    setSettingsOpen(false);
    settingsRef.current?.close();
  };

  const startPortForward = async (request: PortForwardDraft) => {
    if (!isTauri()) {
      setLocalForwardError("请在 LiteShell 桌面应用中启动 SSH 端口转发");
      return;
    }
    setStartingLocalForward(true);
    setLocalForwardError("");
    setLocalForwardMessage("");
    try {
      const result = request.mode === "dynamic_socks"
        ? await invoke<PortForwardStartResult>("start_dynamic_socks", {
          id: request.connectionId,
          localPort: request.localPort,
        })
        : request.mode === "remote"
          ? await invoke<PortForwardStartResult>("start_remote_forward", {
            id: request.connectionId,
            remoteBindAddress: request.remoteBindAddress,
            remotePort: request.remotePort,
            localHost: request.localHost,
            localPort: request.localPort,
          })
          : await invoke<PortForwardStartResult>("start_local_forward", {
            id: request.connectionId,
            localPort: request.localPort,
            remoteHost: request.remoteHost,
            remotePort: request.remotePort,
          });
      switch (result.status) {
        case "started":
          setPortForwards((current) => [result.forward, ...current.filter((forward) => forward.id !== result.forward.id)]);
          setLocalForwardMessage(result.forward.mode === "dynamic_socks"
            ? `SOCKS5 代理已启动：${result.forward.listenAddress}`
            : result.forward.mode === "remote"
              ? `远程转发已启动：${result.forward.listenAddress} → ${result.forward.targetAddress ?? "未知目标"}`
              : `转发已启动：${result.forward.listenAddress} → ${result.forward.targetAddress ?? "未知目标"}`);
          break;
        case "authentication_rejected":
          setLocalForwardError("SSH 服务器拒绝了此认证方式或凭据");
          break;
        case "host_key_confirmation_required":
        case "host_key_changed": {
          const host = hosts.find((item) => item.id === request.connectionId);
          if (!host) {
            setLocalForwardError("连接配置已不存在，无法确认主机密钥");
            break;
          }
          setLocalForwardError(result.status === "host_key_changed" ? "服务器主机密钥已变更，转发已阻止" : "首次连接需要确认服务器主机密钥");
          queueHostKeyPrompt({
            hostId: host.id,
            hostName: host.name,
            algorithm: result.algorithm,
            fingerprint: result.fingerprint,
            ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
            origin: "forward",
            forwardRequest: request,
          });
          break;
        }
      }
    } catch (error) {
      setLocalForwardError(`启动转发失败：${String(error)}`);
    } finally {
      setStartingLocalForward(false);
    }
  };

  const stopPortForward = async (forwardId: string) => {
    setLocalForwardError("");
    setLocalForwardMessage("");
    try {
      await invoke<boolean>("stop_port_forward", { forwardId });
      const forwards = await invoke<PortForwardInfo[]>("list_port_forwards");
      setPortForwards(forwards);
    } catch (error) {
      setLocalForwardError(`停止转发失败：${String(error)}`);
    }
  };

  const confirmHostKey = async () => {
    const prompt = hostKeyPromptRef.current;
    if (!prompt) return;
    setConfirmingHostKey(true);
    try {
      await invoke("confirm_host_key", {
        id: prompt.hostId,
        algorithm: prompt.algorithm,
        fingerprint: prompt.fingerprint,
      });
      if (prompt.origin === "sftp") {
        setSftpReloadCount((value) => value + 1);
        if (prompt.transferId) {
          updateFileTransfer(prompt.transferId, { error: "" });
          continuePausedFileTransferQueue(prompt.transferId);
        }
      }
      if (prompt.origin === "monitor") setMonitorReloadCount((value) => value + 1);
      if (prompt.origin === "forward" && prompt.forwardRequest) await startPortForward(prompt.forwardRequest);
      if (prompt.origin === "terminal" && prompt.sessionClientKey) {
        setTerminalSessions((sessions) => sessions.map((session) => session.clientKey === prompt.sessionClientKey
          ? { ...session, attempt: session.attempt + 1, status: "connecting", message: "正在建立 SSH 终端…" }
          : session));
      }
      advanceHostKeyPrompt();
    } catch (error) {
      const message = `保存主机密钥失败：${String(error)}`;
      setConnectionActionMessage({ hostId: prompt.hostId, message });
      if (prompt.origin === "terminal" && prompt.sessionClientKey) {
        setTerminalSessions((sessions) => sessions.map((session) => session.clientKey === prompt.sessionClientKey
          ? { ...session, status: "disconnected", message }
          : session));
      }
      if (prompt.origin === "forward") setLocalForwardError(message);
      if (prompt.transferId) {
        continuePausedFileTransferQueue(prompt.transferId, { status: "failed", error: message });
      } else advanceHostKeyPrompt();
      if (prompt.origin === "monitor") setMonitorReloadCount((value) => value + 1);
    } finally {
      setConfirmingHostKey(false);
    }
  };

  const rejectHostKey = () => {
    if (confirmingHostKey) return;
    const prompt = hostKeyPromptRef.current;
    if (!prompt) return;
    if (prompt.transferId) {
      continuePausedFileTransferQueue(prompt.transferId, {
        status: "cancelled",
        error: "已拒绝服务器主机密钥，传输已取消",
      });
    } else {
      if (prompt.origin === "forward") setLocalForwardError("已拒绝服务器主机密钥，端口转发未启动");
      advanceHostKeyPrompt();
    }
  };

  const openTerminal = useCallback((host: Connection, label = host.name) => {
    setSessionPickerOpen(false);
    if (!isTauri()) {
      setConnectionActionMessage({ hostId: host.id, message: "请在 LiteShell 桌面应用中连接服务器" });
      return;
    }
    setConnectionActionMessage(null);
    const clientKey = crypto.randomUUID();
    setTerminalSessions((sessions) => [...sessions, {
      clientKey,
      host,
      label,
      attempt: 0,
      sessionId: "",
      status: "connecting",
      hasRunningTask: false,
      message: "正在建立 SSH 终端…",
    }]);
    setSplitTerminalKeys((keys) => {
      if (!keys) return null;
      if (keys[0] === activeTerminalKey) return [clientKey, keys[1]];
      if (keys[1] === activeTerminalKey) return [keys[0], clientKey];
      return keys;
    });
    setActiveTerminalKey(clientKey);
  }, [activeTerminalKey]);

  const duplicateTerminal = useCallback((session: TerminalSessionEntry) => {
    const english = applicationPreferences.locale === "en_us";
    const baseLabel = session.label.replace(/(?:（副本(?:\s+\d+)?）| \(copy(?: \d+)?\))$/i, "");
    let label = `${baseLabel}${english ? " (copy)" : "（副本）"}`;
    let copyNumber = 2;
    while (terminalSessions.some((existing) => existing.label === label)) {
      label = `${baseLabel}${english ? ` (copy ${copyNumber})` : `（副本 ${copyNumber}）`}`;
      copyNumber += 1;
    }
    openTerminal(session.host, label);
  }, [applicationPreferences.locale, openTerminal, terminalSessions]);

  const requestTerminalSearch = (clientKey: string) => {
    setTerminalSearchRequest((request) => ({ clientKey, requestId: request.requestId + 1 }));
  };

  const selectTerminalSession = useCallback((clientKey: string) => {
    setSessionPickerOpen(false);
    setSplitTerminalKeys((keys) => {
      if (!keys || keys.includes(clientKey)) return keys;
      if (keys[0] === activeTerminalKey) return [clientKey, keys[1]];
      if (keys[1] === activeTerminalKey) return [keys[0], clientKey];
      return [clientKey, keys[1]];
    });
    setActiveTerminalKey(clientKey);
  }, [activeTerminalKey]);

  const toggleTerminalSplit = () => {
    if (splitTerminalKeys) {
      setSplitTerminalKeys(null);
      return;
    }
    const selected = terminalSessions.find((session) => session.clientKey === activeTerminalKey);
    const first = selected ?? terminalSessions[0];
    const second = terminalSessions.find((session) => session.clientKey !== first?.clientKey);
    if (first && second) setSplitTerminalKeys([first.clientKey, second.clientKey]);
  };

  const handleSessionTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const tabs = Array.from(event.currentTarget.closest(".session-tabs")?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const currentIndex = tabs.indexOf(event.currentTarget);
    if (currentIndex < 0 || tabs.length < 2) return;
    event.preventDefault();
    const offset = event.key === "ArrowRight" ? 1 : -1;
    const nextTab = tabs[(currentIndex + offset + tabs.length) % tabs.length];
    if (!nextTab) return;
    nextTab.focus();
    if (nextTab.id === "session-picker-tab") {
      openSessionPicker();
    } else {
      selectTerminalSession(nextTab.id.slice("session-".length));
    }
  };

  const onTerminalStarted = (clientKey: string, result: TerminalSessionResult) => {
    setTerminalSessions((sessions) => sessions.map((session) => {
      if (session.clientKey !== clientKey) return session;
      switch (result.status) {
        case "connected":
          return { ...session, sessionId: result.sessionId, status: "connected", hasRunningTask: false, message: "" };
        case "authentication_rejected":
          return { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: "SSH 服务器拒绝了此认证方式或凭据" };
        case "host_key_confirmation_required":
          return { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: "首次连接需要确认服务器主机密钥" };
        case "host_key_changed":
          return { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: "服务器主机密钥已变更，连接已阻止" };
        case "failed":
          return { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: `SSH 连接失败：${result.message}` };
      }
    }));
    if (result.status === "host_key_confirmation_required" || result.status === "host_key_changed") {
      const session = terminalSessions.find((item) => item.clientKey === clientKey);
      if (session) queueHostKeyPrompt({
        hostId: session.host.id,
        hostName: session.host.name,
        algorithm: result.algorithm,
        fingerprint: result.fingerprint,
        ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
        origin: "terminal",
        sessionClientKey: clientKey,
      });
    }
  };

  const onTerminalClosed = (clientKey: string, reason: string | null) => {
    setTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: reason ? `SSH 会话已断开：${reason}` : "SSH 会话已断开" }
      : session));
  };

  const onTerminalTaskActivityChange = (clientKey: string, hasRunningTask: boolean) => {
    setTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, hasRunningTask }
      : session));
  };

  const reconnectTerminal = (clientKey: string) => {
    setTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, attempt: session.attempt + 1, status: "connecting", message: "正在重新连接 SSH 终端…" }
      : session));
  };

  const beginTerminalRename = (session: TerminalSessionEntry) => {
    cancelTerminalRenameRef.current = false;
    setTerminalLabelDraft(session.label);
    setRenamingTerminalKey(session.clientKey);
  };

  const saveTerminalRename = () => {
    if (cancelTerminalRenameRef.current) {
      cancelTerminalRenameRef.current = false;
      return;
    }
    const label = terminalLabelDraft.trim();
    setTerminalSessions((sessions) => sessions.map((session) => session.clientKey === renamingTerminalKey
      ? { ...session, label: label || session.host.name }
      : session));
    setRenamingTerminalKey("");
  };

  const cancelTerminalRename = () => {
    cancelTerminalRenameRef.current = true;
    setRenamingTerminalKey("");
  };

  const closeTerminal = useCallback((clientKey: string) => {
    const session = terminalSessions.find((item) => item.clientKey === clientKey);
    if (!session) return;
    if (session.hasRunningTask && !window.confirm(t("会话关闭确认").replace("{name}", session.label))) return;
    const remaining = terminalSessions.filter((item) => item.clientKey !== clientKey);
    setTerminalSessions(remaining);
    setSplitTerminalKeys((keys) => {
      if (!keys?.includes(clientKey)) return keys;
      const survivingKey = keys.find((key) => key !== clientKey && remaining.some((item) => item.clientKey === key));
      const replacement = remaining.find((item) => item.clientKey !== survivingKey);
      return survivingKey && replacement ? [survivingKey, replacement.clientKey] : null;
    });
    if (activeTerminalKey === clientKey) {
      const otherPane = splitTerminalKeys?.find((key) => key !== clientKey && remaining.some((item) => item.clientKey === key));
      setActiveTerminalKey(otherPane ?? remaining.at(-1)?.clientKey ?? "");
    }
  }, [activeTerminalKey, splitTerminalKeys, t, terminalSessions]);

  useEffect(() => {
    const handleTerminalShortcuts = (event: KeyboardEvent) => {
      if (!event.ctrlKey || event.altKey || event.metaKey || document.querySelector("dialog[open]")) return;
      const target = event.target instanceof HTMLElement ? event.target : null;

      if (event.shiftKey && event.key.toLowerCase() === "p" && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        if (sessionPickerOpen) {
          if (terminalSessions.length > 0) setSessionPickerOpen(false);
        } else {
          openSessionPicker();
        }
        return;
      }

      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;

      if (event.shiftKey && event.key.toLowerCase() === "t" && !event.repeat && activeTerminalKey) {
        const session = terminalSessions.find((item) => item.clientKey === activeTerminalKey);
        if (!session) return;
        event.preventDefault();
        event.stopPropagation();
        duplicateTerminal(session);
        return;
      }

      const paneShortcut = event.shiftKey ? event.code.match(/^(?:Digit|Numpad)([1-4])$/)?.[1] : undefined;
      if (paneShortcut && !event.repeat) {
        const pane = panes[Number(paneShortcut) - 1];
        if (!pane) return;
        event.preventDefault();
        event.stopPropagation();
        activateUtilityPane(pane);
        return;
      }

      if (target?.closest(".xterm")) {
        let fontSizeAction: -1 | 0 | 1 | null = null;
        if ((event.key === "0" && !event.shiftKey) || event.code === "Numpad0") fontSizeAction = 0;
        else if (event.key === "+" || event.code === "NumpadAdd" || (event.code === "Equal" && event.shiftKey)) fontSizeAction = 1;
        else if (event.key === "-" || event.code === "NumpadSubtract") fontSizeAction = -1;
        if (fontSizeAction !== null) {
          event.preventDefault();
          event.stopPropagation();
          if (!terminalPreferencesLoaded) return;
          const nextFontSize = fontSizeAction === 0
            ? defaultTerminalPreferences.fontSize
            : Math.max(12, Math.min(16, terminalPreferences.fontSize + fontSizeAction));
          if (nextFontSize !== terminalPreferences.fontSize) {
            terminalPreferencesDirtyRef.current = true;
            setTerminalPreferencesError("");
            setTerminalPreferences((current) => ({ ...current, fontSize: nextFontSize }));
          }
          return;
        }
      }

      const sessionCycleDirection = event.key === "Tab"
        ? event.shiftKey ? -1 : 1
        : event.key === "PageUp" ? -1
          : event.key === "PageDown" ? 1
            : 0;
      if (sessionCycleDirection !== 0 && terminalSessions.length > 0) {
        const activeIndex = terminalSessions.findIndex((session) => session.clientKey === activeTerminalKey);
        const nextIndex = activeIndex < 0
          ? sessionCycleDirection < 0 ? terminalSessions.length - 1 : 0
          : (activeIndex + sessionCycleDirection + terminalSessions.length) % terminalSessions.length;
        const nextSession = terminalSessions[nextIndex];
        if (!nextSession) return;
        event.preventDefault();
        event.stopPropagation();
        selectTerminalSession(nextSession.clientKey);
        return;
      }

      if (!event.shiftKey && /^[1-9]$/.test(event.key)) {
        const session = terminalSessions[Number(event.key) - 1];
        if (!session) return;
        event.preventDefault();
        event.stopPropagation();
        selectTerminalSession(session.clientKey);
        return;
      }

      if (!event.shiftKey && event.key.toLowerCase() === "w" && activeTerminalKey && !target?.closest(".xterm")) {
        event.preventDefault();
        event.stopPropagation();
        closeTerminal(activeTerminalKey);
      }
    };

    window.addEventListener("keydown", handleTerminalShortcuts, true);
    return () => window.removeEventListener("keydown", handleTerminalShortcuts, true);
  }, [activeTerminalKey, activateUtilityPane, closeTerminal, duplicateTerminal, openSessionPicker, selectTerminalSession, sessionPickerOpen, terminalPreferences.fontSize, terminalPreferencesLoaded, terminalSessions]);

  const mcpClientConfigText = mcpClient === "codex"
    ? mcpClientConfiguration?.codexToml
    : mcpClient === "claudeCode"
      ? mcpClientConfiguration?.claudeCodeJson
      : mcpClientConfiguration?.cursorJson;
  const loadingMcpClientConfiguration = settingsOpen
    && settingsTab === "mcp"
    && isTauri()
    && !mcpClientConfiguration
    && !mcpClientConfigurationError;
  const contextMenuSession = sessionContextMenu
    ? terminalSessions.find((session) => session.clientKey === sessionContextMenu.clientKey)
    : undefined;
  const terminalScrollbackLines = terminalScrollbackOptions.includes(terminalPreferences.scrollbackLines)
    ? terminalPreferences.scrollbackLines
    : defaultTerminalPreferences.scrollbackLines;
  const visibleRuntimeLogEntries = runtimeLogEntries.filter((entry) => runtimeLogLevel === "all" || entry.level === runtimeLogLevel);
  const normalizedMcpAuditSearch = mcpAuditSearch.trim().toLowerCase();
  const visibleMcpAuditEvents = normalizedMcpAuditSearch
    ? mcpAuditEvents.filter((event) => [
      event.recordedAt,
      event.clientId ?? "",
      event.hostId ?? "",
      event.hostName ?? "",
      event.toolName,
      event.operationSummary,
      t(event.operationSummary),
      event.authorizationDecision,
      t(formatMcpAuditDecision(event.authorizationDecision)),
      event.executionResult,
      t(formatMcpAuditResult(event.executionResult)),
      event.errorKind ?? "",
      String(event.durationMs),
    ].some((value) => value.toLowerCase().includes(normalizedMcpAuditSearch)))
    : mcpAuditEvents;

  return (
    <LocaleContext.Provider value={applicationPreferences.locale}>
    <main className={`app-shell theme-${terminalPreferences.theme}${applicationPreferences.theme === "dark" ? " app-theme-dark" : ""}`}>
      <header className="titlebar">
        <span className="app-brand"><SquareTerminal size={20} /><strong>LiteShell</strong></span>
        <div className="titlebar-spacer" />
        {canShowMonitor && <button className={`toolbar-button toolbar-button--monitor${monitorOpen ? " active" : ""}`} aria-label={t("监控")} aria-pressed={monitorOpen} title={t("监控")} onClick={() => setMonitorOpen((open) => !open)}><Activity size={15} />{t("监控")}</button>}
        <button className="icon-button" aria-label={t("设置")} aria-keyshortcuts="Control+," title={t("设置（Ctrl+,）")} onClick={() => showSettings()}><Settings2 size={16} /></button>
      </header>

      <div className="desktop-layout" style={{gridTemplateColumns:`${showMonitor ? "var(--monitor-width) " : ""}minmax(0, 1fr)`}}>
        {sampleSelectedHostMetrics && selectedHost && <section className="monitor-details" aria-label={t("服务器监控详情")} style={{ display: showMonitor ? undefined : "none" }}><div className="monitor-close"><span>{t("监控详情")}</span><button className="icon-button" aria-label={t("关闭监控详情")} onClick={() => setMonitorOpen(false)}><X size={16} /></button></div><Monitor host={selectedHost} cacheKey={selectedHostMonitorCacheKey} cachedSample={selectedHostMonitorSample} reloadKey={monitorReloadCount + reloadCount} preferences={monitorPreferences} onMetricsCollected={saveMonitorSample} onSampleInvalidated={invalidateMonitorSample} onHostKeyRequired={onMonitorHostKeyRequired} /></section>}
      <section ref={workbenchRef} className={`workbench${terminalExpanded ? " terminal-expanded" : ""}`} aria-label={t("服务器工作区")} style={{ gridTemplateRows: workbenchRows }}>
          {showSessionBar && <div className="session-bar">
            {terminalSessions.length > 0 && <div className="session-tabs" role="tablist" aria-label={t("服务器会话")}>
              {terminalSessions.map((session) => <div key={session.clientKey} className={`session-tab${!sessionPickerOpen && activeTerminalKey === session.clientKey ? " active" : ""}`} onClick={(event) => { if (event.target instanceof Element && event.target.closest(".session-tab-close")) return; selectTerminalSession(session.clientKey); }} onContextMenu={(event) => {
                event.preventDefault();
                const rect = event.currentTarget.getBoundingClientRect();
                const menuWidth = 236;
                const menuHeight = 48;
                const x = event.clientX || rect.left;
                const y = event.clientY || rect.bottom;
                setSessionContextMenu({
                  clientKey: session.clientKey,
                  x: Math.max(8, Math.min(x, window.innerWidth - menuWidth - 8)),
                  y: Math.max(8, Math.min(y, window.innerHeight - menuHeight - 8)),
                });
              }}>
                {renamingTerminalKey === session.clientKey
                  ? <input className="session-tab-rename-input" aria-label={t("重命名终端标签")} autoFocus maxLength={64} value={terminalLabelDraft} onChange={(event) => setTerminalLabelDraft(event.target.value)} onFocus={(event) => event.currentTarget.select()} onBlur={saveTerminalRename} onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      saveTerminalRename();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelTerminalRename();
                    }
                  }} />
                  : <button id={`session-${session.clientKey}`} role="tab" className="session-tab-select" aria-selected={!sessionPickerOpen && activeTerminalKey === session.clientKey} aria-controls="session-panel" aria-keyshortcuts={`Control+Tab Control+Shift+Tab Control+PageUp Control+PageDown Control+Shift+T${terminalSessions.indexOf(session) < 9 ? ` Control+${terminalSessions.indexOf(session) + 1}` : ""}`} tabIndex={!sessionPickerOpen && activeTerminalKey === session.clientKey ? 0 : -1} title={t("Ctrl+Tab / Ctrl+Shift+Tab 或 Ctrl+PageUp / PageDown 切换 · Ctrl+1–9 定位 · Ctrl+W 关闭 · Ctrl+Shift+T 复制；双击或 F2 重命名")} onClick={() => { setSessionPickerOpen(false); setActiveTerminalKey(session.clientKey); }} onDoubleClick={() => beginTerminalRename(session)} onKeyDown={(event) => {
                    handleSessionTabKeyDown(event);
                    if (event.key === "F2") {
                      event.preventDefault();
                      beginTerminalRename(session);
                    }
                  }}><ConnectionState status={session.status} /><span className="session-tab-label">{session.label}</span></button>}
                <button className="session-tab-close" aria-label={`${t("关闭")} ${session.label} ${t("终端会话")}`} onClick={() => closeTerminal(session.clientKey)}><X size={13} /></button>
              </div>)}
              <button id="session-picker-tab" type="button" role="tab" className={`session-tab-add${sessionPickerOpen ? " active" : ""}`} aria-label={t("打开会话管理")} aria-keyshortcuts="Control+Shift+P" title={t("打开会话管理（Ctrl+Shift+P）")} aria-selected={sessionPickerOpen} aria-controls="session-panel" tabIndex={sessionPickerOpen ? 0 : -1} onClick={openSessionPicker} onKeyDown={handleSessionTabKeyDown}><Plus size={16} aria-hidden="true" /></button>
            </div>}
            <div className="session-bar-spacer" />
            {!sessionPickerOpen && terminalSessions.length > 0 && <button className={`icon-button terminal-split-trigger${terminalSplitActive ? " active" : ""}`} aria-label={t(terminalSplitActive ? "关闭左右分屏" : "左右分屏")} aria-pressed={terminalSplitActive} disabled={!terminalSplitActive && terminalSessions.length < 2} title={t(terminalSplitActive ? "关闭左右分屏" : terminalSessions.length < 2 ? "至少需要两个已打开的会话才能分屏" : "左右分屏")} onClick={toggleTerminalSplit}><Columns2 size={16} aria-hidden="true" /></button>}
            {activeTerminal && !sessionPickerOpen && <button className="icon-button terminal-search-trigger" aria-label={t("查找终端输出")} title={t("查找终端输出（Ctrl+F）")} onClick={() => requestTerminalSearch(activeTerminal.clientKey)}><Search size={16} aria-hidden="true" /></button>}
            {activeTerminal?.status === "connected" && !sessionPickerOpen && <button className="toolbar-button terminal-snippet-trigger" aria-label={t("快捷命令")} title={t("快捷命令")} onClick={() => setCommandSnippetDialogOpen(true)}><BookmarkPlus size={15} aria-hidden="true" />{t("快捷命令")}</button>}
            {activeTerminal?.status === "disconnected" && <button className="toolbar-button" aria-label={t("重新连接当前终端")} disabled={Boolean(hostKeyPrompt)} title={t("在当前标签中重新建立 SSH 会话")} onClick={() => reconnectTerminal(activeTerminal.clientKey)}><RotateCcw size={15} aria-hidden="true" />{t("重连")}</button>}
            {terminalSessions.length > 0 && !sessionPickerOpen && selectedHost && !selectedHostConnected && <button className="toolbar-button" aria-label={t("连接到所选服务器")} disabled={Boolean(hostKeyPrompt) || terminalSessions.some((session) => session.host.id === selectedHost.id && session.status === "connecting")} title={t("建立交互式 SSH 终端")} onClick={() => openTerminal(selectedHost)}><SquareTerminal size={15} aria-hidden="true" />{t("连接")}</button>}
            {!showSessionPicker && <button className="icon-button" aria-label={terminalExpanded ? t("还原终端") : t("展开终端")} title={terminalExpanded ? t("还原终端") : t("展开终端")} onClick={() => setTerminalExpanded((expanded) => !expanded)}>{terminalExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>}
          </div>}

          <section id="session-panel" className={`terminal-panel${terminalSplitActive && !sessionPickerOpen ? " terminal-panel--split" : ""}`} style={terminalSplitActive && !sessionPickerOpen ? { gridTemplateColumns: `minmax(0, ${terminalSplitShare}fr) 5px minmax(0, ${100 - terminalSplitShare}fr)` } : undefined} role="tabpanel" aria-labelledby={activeTerminal ? `session-${activeTerminal.clientKey}` : sessionPickerOpen && terminalSessions.length > 0 ? "session-picker-tab" : undefined} aria-label={activeTerminal ? undefined : showSessionPicker ? t("选择服务器") : t("终端会话")}>
            {terminalSessions.map((session) => {
              const splitPaneIndex = terminalSplitActive ? splitTerminalKeys?.indexOf(session.clientKey) ?? -1 : -1;
              const isSplitPane = !sessionPickerOpen && splitPaneIndex >= 0;
              const isVisible = !sessionPickerOpen && (terminalSplitActive ? isSplitPane : activeTerminalKey === session.clientKey);
              return <div key={session.clientKey} className={`terminal-session-slot${isSplitPane ? ` terminal-session-slot--split${activeTerminalKey === session.clientKey ? " is-focused" : ""}` : ""}`} style={isSplitPane ? { gridColumn: splitPaneIndex === 0 ? "1" : "3", gridRow: "1" } : undefined} hidden={!isVisible} onPointerDown={isSplitPane ? () => setActiveTerminalKey(session.clientKey) : undefined}>
                {isSplitPane && <div className={`terminal-split-pane-header${activeTerminalKey === session.clientKey ? " focused" : ""}`}><ConnectionState status={session.status} /><strong title={session.host.hostname}>{session.label}</strong>{splitPaneIndex === 1 && <button type="button" className="terminal-split-close" aria-label={t("退出左右分屏")} title={t("退出左右分屏")} onClick={() => setSplitTerminalKeys(null)}><X size={13} aria-hidden="true" /></button>}</div>}
                <div className={`terminal-session-body${isSplitPane ? " split" : ""}`}>
                  <Suspense fallback={<div className="terminal-loading">{t("正在加载终端…")}</div>}><TerminalSession clientKey={session.clientKey} host={session.host} attempt={session.attempt} autoReconnect={session.host.autoReconnect} active={!sessionPickerOpen && activeTerminalKey === session.clientKey} fontSize={terminalPreferences.fontSize} fontFamily={terminalFontFamilies[terminalPreferences.fontFamily].css} theme={terminalPreferences.theme} scrollbackLines={terminalScrollbackLines} message={session.message} searchRequest={terminalSearchRequest.clientKey === session.clientKey ? terminalSearchRequest.requestId : 0} insertTextRequest={terminalTextInsertRequest} onStarted={onTerminalStarted} onClosed={onTerminalClosed} onReconnect={reconnectTerminal} onTaskActivityChange={onTerminalTaskActivityChange} /></Suspense>
                </div>
              </div>;
            })}
            {terminalSplitActive && !sessionPickerOpen && <div className="terminal-split-divider" role="separator" aria-label={t("调整终端分屏宽度")} aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={terminalSplitShare} tabIndex={0}
              onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const rect = event.currentTarget.parentElement?.getBoundingClientRect();
                if (rect && rect.width > 0) setTerminalSplitShare(Math.round(Math.max(25, Math.min(75, (event.clientX - rect.left) / rect.width * 100))));
              }}
              onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
              onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setTerminalSplitShare((value) => Math.max(25, Math.min(75, value + (event.key === "ArrowRight" ? 2 : -2)))); } }}><span /></div>}
            {!activeTerminal && showSessionPicker && <ConnectionPicker
              hosts={hosts}
              groups={groups}
              filteredHosts={filteredHosts}
              loading={loadingConnections}
              error={connectionError}
              search={search}
              actionMessage={connectionActionMessage}
              sshConfigImportOpen={sshConfigImportOpen}
              importedSshConfigAliases={importedSshConfigAliases}
              importedSshConnections={importedSshConnections}
              searchInputRef={searchInputRef}
              onSearchChange={setSearch}
              onConnect={openTerminal}
              onCreateConnection={() => openConnectionDialog()}
              onImportSshConfig={() => setSshConfigImportOpen(true)}
              onSshConfigImportOpenChange={setSshConfigImportOpen}
              onUseImportedSshHost={startImportedSshConnection}
              onCreateGroup={() => { setEditingGroup(null); setGroupDialogOpen(true); }}
              onManageGroup={(group) => { setEditingGroup(group); setGroupDialogOpen(true); }}
              onToggleFavorite={(host) => void toggleFavorite(host)}
              onEditConnection={(host) => openConnectionDialog(host)}
              onMoveConnection={(host) => setMovingConnection(host)}
              onDeleteConnection={(host) => void removeConnection(host)}
              onClearSearch={() => setSearch("")}
            />}
            {!activeTerminal && terminalSessions.length > 0 && !sessionPickerOpen && <div className="terminal-offline"><SquareTerminal size={29} /><strong>{t("没有可显示的终端")}</strong><p>{t("请从上方标签中选择会话，或关闭断开的标签后重新连接。")}</p></div>}
          </section>

          {!terminalExpanded && (!showSessionPicker || activePane === "日志") && <>
            <div className="pane-splitter" role="separator" aria-label={t("调整文件区高度")} aria-orientation="horizontal" aria-valuemin={24} aria-valuemax={55} aria-valuenow={fileShare} tabIndex={0}
              onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const rect = workbenchRef.current?.getBoundingClientRect();
                if (rect) setFileShare(Math.round(Math.max(24, Math.min(55, (rect.bottom - event.clientY) / rect.height * 100))));
              }}
              onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
              onKeyDown={(event) => { if (event.key === "ArrowUp" || event.key === "ArrowDown") { event.preventDefault(); setFileShare((value) => Math.max(24, Math.min(55, value + (event.key === "ArrowUp" ? 2 : -2)))); } }}><span /></div>
            <section className="utility-panel" aria-label={t("会话工具")}>
              <div className="utility-heading"><div className="utility-tabs" role="tablist" aria-label={t("工作区面板")}>
                {panes.map((pane, index) => <button key={pane} id={`tab-${pane}`} role="tab" aria-selected={activePane === pane} aria-controls="utility-content" aria-keyshortcuts={`Control+Shift+${index + 1}`} title={`${t(pane)}（Ctrl+Shift+${index + 1}）`} tabIndex={activePane === pane ? 0 : -1} className={`utility-tab${activePane === pane ? " active" : ""}`} onClick={() => activateUtilityPane(pane)} onKeyDown={(event) => {
                  const nextIndex = event.key === "ArrowRight" ? (index + 1) % panes.length : event.key === "ArrowLeft" ? (index - 1 + panes.length) % panes.length : event.key === "Home" ? 0 : event.key === "End" ? panes.length - 1 : -1;
                  const next = panes[nextIndex];
                  if (next) { event.preventDefault(); activateUtilityPane(next); document.getElementById(`tab-${next}`)?.focus(); }
                }}>{t(pane)}</button>)}
              </div></div>
              <div id="utility-content" className="utility-content" role="tabpanel" aria-labelledby={`tab-${activePane}`}>
                <div className="file-manager-split" hidden={activePane !== "文件"}>
                  <RemoteDirectoryPane key={`host:${selectedHost?.id ?? "none"}:session:${selectedHostConnectionKey ?? "disconnected"}`} host={selectedHost ?? null} appTheme={applicationPreferences.theme} connectionKey={selectedHostConnectionKey} sessionId={selectedHostSshSessionId} reloadKey={sftpReloadCount} selectedPaths={selectedRemoteEntries.map((entry) => entry.path)} clipboard={remoteFileClipboard} onSelectEntries={selectRemoteFiles} onClipboardChange={setRemoteFileClipboard} onUpload={(request) => enqueueFileTransfer("upload", request)} onDownload={(request) => enqueueFileTransfer("download", request)} onRemoteCopy={(request) => enqueueFileTransfer("remote_copy", request)} onHostKeyRequired={onSftpHostKeyRequired} />
                </div>
                <div className="transfer-panel-wrapper" hidden={activePane !== "传输"}><TransferQueuePane items={fileTransfers} onCancel={cancelFileTransfer} onRetry={retryFileTransfer} onClearFinished={clearFinishedFileTransfers} /></div>
                {activePane === "转发" && <ForwardPane host={selectedHost ?? null} forwards={portForwards} isTauri={isTauri()} starting={startingLocalForward} error={localForwardError} message={localForwardMessage} onStart={(request) => void startPortForward(request)} onStop={(forwardId) => void stopPortForward(forwardId)} />}
                {activePane === "日志" && <section className="log-pane" aria-label={t("应用运行日志和 MCP 调用记录")}>
                  <div className="log-pane-heading">
                    <div>
                      <h2>{logView === "runtime" ? t("应用运行日志") : t("MCP 调用记录")}</h2>
                      <p>{logView === "runtime"
                        ? t("最近 500 条桌面事件；日志按日分段，每份不超过 4 MiB，每个运行实例最多保留 7 份；不记录凭据、命令输出或文件内容。")
                        : t("最近 50 条工具调用；远程文件内容和命令输出不会显示在审计中。")}</p>
                    </div>
                    <div className="log-pane-actions">
                      {logView === "runtime" && <select aria-label={t("按日志级别筛选")} value={runtimeLogLevel} onChange={(event) => setRuntimeLogLevel(event.target.value as typeof runtimeLogLevel)}>
                        <option value="all">{t("全部级别")}</option>
                        <option value="ERROR">{t("错误")}</option>
                        <option value="WARN">{t("警告")}</option>
                        <option value="INFO">{t("信息")}</option>
                      </select>}
                      {logView === "mcp" && mcpAuditEvents.length > 0 && <label className="log-audit-search"><Search size={14} aria-hidden="true" /><input type="search" aria-label={t("筛选 MCP 调用")} placeholder={t("搜索主机、工具、客户端或操作")} value={mcpAuditSearch} onChange={(event) => setMcpAuditSearch(event.target.value)} /></label>}
                      <button className="secondary-button" type="button" onClick={() => void (logView === "runtime" ? loadRuntimeLogs() : loadMcpAuditEvents())} disabled={!isTauri() || (logView === "runtime" ? loadingRuntimeLogs : loadingMcpAudit)}>
                        <RotateCcw size={14} />{(logView === "runtime" ? loadingRuntimeLogs : loadingMcpAudit) ? t("正在读取…") : t("刷新")}
                      </button>
                    </div>
                  </div>
                  <div className="log-view-tabs" role="tablist" aria-label={t("日志类型")}>
                    <button type="button" role="tab" aria-selected={logView === "runtime"} className={logView === "runtime" ? "active" : ""} onClick={() => selectLogView("runtime")}>{t("应用运行")}</button>
                    <button type="button" role="tab" aria-selected={logView === "mcp"} className={logView === "mcp" ? "active" : ""} onClick={() => selectLogView("mcp")}>{t("MCP 调用")}</button>
                  </div>
                  {logView === "runtime" ? <>
                    {loadingRuntimeLogs && runtimeLogEntries.length === 0 && <p className="log-pane-state" role="status">{t("正在读取本机运行日志…")}</p>}
                    {runtimeLogError && <p className="log-pane-error" role="alert">{t(runtimeLogError)}</p>}
                    {!loadingRuntimeLogs && !runtimeLogError && runtimeLogEntries.length === 0 && <div className="log-pane-empty"><Activity size={24} aria-hidden="true" /><strong>{t("还没有应用运行记录")}</strong><span>{t("LiteShell 的启动状态和桌面操作结果会显示在这里。")}</span></div>}
                    {visibleRuntimeLogEntries.length > 0 && <div className="log-list">
                      {visibleRuntimeLogEntries.map((entry, index) => <article className="log-row" key={`${entry.timestamp}-${entry.event}-${index}`}>
                        <div className="log-event-content">
                          <div className="log-event-heading">
                            <strong>{t(runtimeEventLabel(entry.event))}</strong>
                            <span className={runtimeLogStatusClass(entry.level)}>{t(runtimeLogLevelLabel(entry.level))}</span>
                          </div>
                          <div className="log-event-meta">
                            <time dateTime={entry.timestamp}>{formatRuntimeTime(entry.timestamp, applicationPreferences.locale)}</time>
                            {entry.operation && <span>{t(runtimeOperationLabel(entry.operation))}</span>}
                            {entry.errorKind && <span>{t("原因：")}{t(runtimeErrorKindLabel(entry.errorKind))}</span>}
                          </div>
                        </div>
                      </article>)}
                    </div>}
                    {runtimeLogEntries.length > 0 && visibleRuntimeLogEntries.length === 0 && <div className="log-pane-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有符合级别的记录")}</strong><span>{t("请选择其他日志级别查看。")}</span></div>}
                  </> : <>
                    {loadingMcpAudit && mcpAuditEvents.length === 0 && <p className="log-pane-state" role="status">{t("正在读取本机审计记录…")}</p>}
                    {mcpAuditError && <p className="log-pane-error" role="alert">{t(mcpAuditError)}</p>}
                    {!loadingMcpAudit && !mcpAuditError && mcpAuditEvents.length === 0 && <div className="log-pane-empty"><History size={23} aria-hidden="true" /><strong>{t("还没有 MCP 调用记录")}</strong><span>{t("外部客户端调用 LiteShell MCP 工具后，记录会显示在这里。")}</span></div>}
                    {mcpAuditEvents.length > 0 && visibleMcpAuditEvents.length === 0 && <div className="log-pane-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有匹配的 MCP 记录")}</strong><span>{t("尝试更换关键词，或清空搜索。")}</span></div>}
                    {visibleMcpAuditEvents.length > 0 && <div className="log-list">
                      {visibleMcpAuditEvents.map((event) => <article className="log-row" key={event.id}>
                        <div className="log-event-content">
                          <div className="log-event-heading">
                            <strong>{event.toolName}</strong>
                            <span className={mcpAuditStatusClass(event)}>
                              {t(formatMcpAuditDecision(event.authorizationDecision))} · {t(formatMcpAuditResult(event.executionResult))}
                            </span>
                          </div>
                            <p className="log-event-summary"><strong>{event.hostName ?? event.hostId ?? t("无目标主机")}</strong><span>{t(event.operationSummary)}</span></p>
                          <div className="log-event-meta">
                            <time dateTime={normalizeAuditTime(event.recordedAt)}>{formatAuditTime(event.recordedAt, applicationPreferences.locale)}</time>
                            <span>{event.clientId ?? t("客户端未提供名称")}</span>
                            <span>{event.durationMs} ms</span>
                            {event.errorKind && <span>{t("错误：")}{event.errorKind}</span>}
                          </div>
                        </div>
                      </article>)}
                    </div>}
                  </>}
                </section>}
              </div>
            </section>
          </>}
        </section>
      </div>

      {sessionContextMenu && contextMenuSession && <div ref={sessionContextMenuRef} className="session-context-menu" role="menu" aria-label={`${contextMenuSession.label} ${t("标签操作")}`} style={{ left: sessionContextMenu.x, top: sessionContextMenu.y }} onContextMenu={(event) => event.preventDefault()}>
        <button type="button" role="menuitem" onClick={() => {
          setSessionContextMenu(null);
          duplicateTerminal(contextMenuSession);
        }}><Copy size={15} aria-hidden="true" />{t("复制标签")}</button>
      </div>}

      {mcpApprovalError && mcpApprovalRequests.length === 0 && <div className="mcp-approval-error-banner" role="alert">{t(mcpApprovalError)}</div>}
      <dialog ref={settingsRef} className={`connection-dialog settings-dialog settings-dialog-${settingsTab}${settingsTab === "mcp" && mcpSettingsSection === "permissions" ? " settings-dialog-mcp-permissions" : ""}`} aria-labelledby="settings-title" onClose={() => setSettingsOpen(false)}>
        <div className="dialog-heading"><h2 id="settings-title">{t("设置")}</h2><button className="icon-button" aria-label={t("关闭设置")} onClick={() => setSettingsOpen(false)}><X size={17} /></button></div>
        <div className="settings-tabs"><button aria-pressed={settingsTab === "preferences"} className={settingsTab === "preferences" ? "active" : ""} onClick={() => selectSettingsTab("preferences")}>{t("工作区偏好")}</button><button aria-pressed={settingsTab === "mcp"} className={settingsTab === "mcp" ? "active" : ""} onClick={() => selectSettingsTab("mcp")}>{t("MCP 访问")}</button></div>
        {settingsTab === "preferences" ? <div className="settings-content">
          <h3 className="settings-section-heading">{t("界面")}</h3>
          <label className="setting-row"><span>{t("应用语言")}</span><select aria-label={t("应用语言")} value={applicationPreferences.locale} disabled={!applicationPreferencesLoaded} onChange={(event) => { applicationPreferencesDirtyRef.current = true; setApplicationPreferencesError(""); setApplicationPreferences((current) => ({ ...current, locale: event.target.value as AppLocale })); }}><option value="zh_cn">{t("中文")}</option><option value="en_us">{t("英文")}</option></select></label>
          <label className="setting-row"><span>{t("应用主题")}</span><select aria-label={t("应用主题")} value={applicationPreferences.theme} disabled={!applicationPreferencesLoaded} onChange={(event) => { applicationPreferencesDirtyRef.current = true; setApplicationPreferencesError(""); setApplicationPreferences((current) => ({ ...current, theme: event.target.value as ApplicationPreferences["theme"] })); }}><option value="light">{t("浅色")}</option><option value="dark">{t("深色")}</option></select></label>
          {!applicationPreferencesLoaded && !applicationPreferencesError && <p className="dialog-note">{t("正在读取应用主题…")}</p>}
          {applicationPreferencesError && <p className="settings-error" role="alert">{t(applicationPreferencesError)}</p>}
          {!applicationPreferencesLoaded && applicationPreferencesError && <button className="secondary-button" type="button" onClick={() => { setApplicationPreferencesError(""); void loadApplicationPreferences(); }}>{t("重新读取应用主题")}</button>}
          {applicationPreferencesLoaded && applicationPreferencesError && <button className="secondary-button" type="button" onClick={() => { applicationPreferencesDirtyRef.current = true; setApplicationPreferencesError(""); setApplicationPreferences((current) => ({ ...current })); }}>{t("重试保存应用主题")}</button>}
          <h3 className="settings-section-heading settings-section-heading-separated">{t("终端")}</h3>
          <label className="setting-row"><span>{t("终端字号")}</span><select aria-label={t("终端字号")} value={terminalPreferences.fontSize} disabled={!terminalPreferencesLoaded} onChange={(event) => { terminalPreferencesDirtyRef.current = true; setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, fontSize: Number(event.target.value) })); }}>{[12,13,14,15,16].map((size) => <option key={size} value={size}>{size} px</option>)}</select></label>
          <label className="setting-row"><span>{t("终端字体")}</span><select aria-label={t("终端字体")} value={terminalPreferences.fontFamily} disabled={!terminalPreferencesLoaded} onChange={(event) => { terminalPreferencesDirtyRef.current = true; setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, fontFamily: event.target.value as TerminalPreferences["fontFamily"] })); }}>{Object.entries(terminalFontFamilies).map(([value, family]) => <option key={value} value={value}>{family.label}</option>)}</select></label>
          <label className="setting-row"><span>{t("终端配色")}</span><select aria-label={t("终端配色")} value={terminalPreferences.theme} disabled={!terminalPreferencesLoaded} onChange={(event) => { terminalPreferencesDirtyRef.current = true; setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, theme: event.target.value as TerminalPreferences["theme"] })); }}><option value="light">{t("浅色")}</option><option value="dark">{t("深色")}</option></select></label>
          <label className="setting-row"><span>{t("滚动缓冲")}</span><select aria-label={t("终端滚动缓冲")} value={terminalScrollbackLines} disabled={!terminalPreferencesLoaded} onChange={(event) => { terminalPreferencesDirtyRef.current = true; setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, scrollbackLines: Number(event.target.value) })); }}>{terminalScrollbackOptions.map((lines) => <option key={lines} value={lines}>{lines.toLocaleString(applicationPreferences.locale === "en_us" ? "en-US" : "zh-CN")} {t("行")}</option>)}</select></label>
          {!terminalPreferencesLoaded && !terminalPreferencesError && <p className="dialog-note">{t("正在读取终端设置…")}</p>}
          {terminalPreferencesError && <p className="settings-error" role="alert">{t(terminalPreferencesError)}</p>}
          {!terminalPreferencesLoaded && terminalPreferencesError && <button className="secondary-button" type="button" onClick={() => { setTerminalPreferencesLoaded(false); setTerminalPreferencesError(""); void loadTerminalPreferences(); }}>{t("重新读取终端设置")}</button>}
          <div className="settings-divider" />
          <form className="monitor-preferences-content" onSubmit={(event) => void saveConnectionPreferences(event)}>
            <h3>{t("新建连接")}</h3>
            <label className="setting-row"><span>{t("默认连接超时")}</span><div className="setting-number-input"><input aria-label={t("默认连接超时")} type="number" min="1" max="120" step="1" value={connectionPreferencesDraft} disabled={loadingConnectionPreferences} onChange={(event) => { setConnectionPreferencesError(""); setConnectionPreferencesDraft(event.target.value); }} /><b>{t("秒")}</b></div></label>
            <label className="setting-row"><span>{t("默认启用断线自动重连")}</span><input type="checkbox" aria-label={t("新建连接默认启用断线自动重连")} checked={connectionAutoReconnectDraft} disabled={loadingConnectionPreferences} onChange={(event) => { setConnectionPreferencesError(""); setConnectionAutoReconnectDraft(event.target.checked); }} /></label>
            {loadingConnectionPreferences && <p className="dialog-note">{t("正在读取连接默认设置…")}</p>}
            {connectionPreferencesError && <p className="settings-error" role="alert">{t(connectionPreferencesError)}</p>}
            <button className="primary-button" type="submit" disabled={!isTauri() || loadingConnectionPreferences || savingConnectionPreferences || !Number.isInteger(Number(connectionPreferencesDraft)) || Number(connectionPreferencesDraft) < 1 || Number(connectionPreferencesDraft) > 120}>{savingConnectionPreferences ? t("正在保存…") : t("保存默认值")}</button>
          </form>
          <div className="settings-divider" />
          <form className="monitor-preferences-content" onSubmit={(event) => void saveMonitorPreferences(event)}>
            <h3>{t("服务器监控")}</h3>
            <label className="setting-row"><span>{t("刷新间隔")}</span><select aria-label={t("监控刷新间隔")} value={monitorPreferencesDraft.refreshIntervalSecs} disabled={loadingMonitorPreferences} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, refreshIntervalSecs: Number(event.target.value) })); }}>
              {[5, 10, 15, 30, 60].map((seconds) => <option key={seconds} value={seconds}>{seconds} {t("秒")}</option>)}
            </select></label>
            <label className="setting-row"><span>{t("趋势保留时间")}</span><select aria-label={t("趋势保留时间")} value={monitorPreferencesDraft.historyRetentionDays} disabled={loadingMonitorPreferences} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, historyRetentionDays: Number(event.target.value) })); }}>
              {[1, 7, 30].map((days) => <option key={days} value={days}>{days === 1 ? t("1 天") : `${days} ${t("天")}`}</option>)}
            </select></label>
            <div className="monitor-threshold-grid">
              <label><span>{t("CPU 告警")}</span><div><input aria-label={t("CPU 告警阈值")} type="number" min="1" max="100" step="1" value={Number.isNaN(monitorPreferencesDraft.cpuAlertPercent) ? "" : monitorPreferencesDraft.cpuAlertPercent} disabled={loadingMonitorPreferences} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, cpuAlertPercent: event.target.valueAsNumber })); }} /><b>%</b></div></label>
              <label><span>{t("内存告警")}</span><div><input aria-label={t("内存告警阈值")} type="number" min="1" max="100" step="1" value={Number.isNaN(monitorPreferencesDraft.memoryAlertPercent) ? "" : monitorPreferencesDraft.memoryAlertPercent} disabled={loadingMonitorPreferences} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, memoryAlertPercent: event.target.valueAsNumber })); }} /><b>%</b></div></label>
              <label><span>{t("磁盘告警")}</span><div><input aria-label={t("磁盘告警阈值")} type="number" min="1" max="100" step="1" value={Number.isNaN(monitorPreferencesDraft.diskAlertPercent) ? "" : monitorPreferencesDraft.diskAlertPercent} disabled={loadingMonitorPreferences} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, diskAlertPercent: event.target.valueAsNumber })); }} /><b>%</b></div></label>
            </div>
            {loadingMonitorPreferences && <p className="dialog-note">{t("正在读取已保存的监控设置…")}</p>}
            {monitorPreferencesError && <p className="settings-error" role="alert">{t(monitorPreferencesError)}</p>}
            {monitorPreferencesSaved && <p className="settings-saved" role="status">{t("监控设置已保存到本机")}</p>}
            {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中保存监控设置。")}</p>}
            <button className="primary-button" type="submit" disabled={!isTauri() || loadingMonitorPreferences || savingMonitorPreferences || !isValidMonitorPreferences(monitorPreferencesDraft)}>{savingMonitorPreferences ? t("正在保存…") : t("保存监控设置")}</button>
          </form>
          <div className="settings-divider" />
          <button className="secondary-button" onClick={() => { setFileShare(defaultWorkspaceLayoutPreferences.filePaneSharePercent); setMonitorOpen(defaultWorkspaceLayoutPreferences.monitorOpen); setTerminalExpanded(defaultWorkspaceLayoutPreferences.terminalExpanded); setActivePane(workspacePaneLabels[defaultWorkspaceLayoutPreferences.activePane]); setWorkspaceLayoutLoaded(true); }}>{t("恢复默认布局")}</button>
          {workspaceLayoutError && <p className="settings-error" role="alert">{t(workspaceLayoutError)}</p>}
          <div className="settings-divider" />
          <section className="application-info" aria-label={t("应用信息")}>
            <h3>{t("应用信息")}</h3>
            <div className="application-info-row"><span>{t("版本")}</span><strong>{applicationInfo ? `v${applicationInfo.version}` : isTauri() ? t("读取中") : t("仅桌面版")}</strong></div>
            <div className="application-info-path"><span>{t("数据库位置")}</span><div><code>{applicationInfo?.databasePath ?? (isTauri() ? t("读取中") : t("请在桌面版查看"))}</code>{applicationInfo && <button className="icon-button" type="button" aria-label={t("复制数据库路径")} title={applicationInfoCopied ? t("已复制") : t("复制数据库路径")} onClick={() => {
              void navigator.clipboard.writeText(applicationInfo.databasePath).then(() => {
                setApplicationInfoCopied(true);
                window.setTimeout(() => setApplicationInfoCopied(false), 1400);
              }).catch((error: unknown) => setApplicationInfoError(`复制数据库路径失败：${String(error)}`));
            }}>{applicationInfoCopied ? <Check size={14} /> : <Copy size={14} />}</button>}</div></div>
            <p>{t("密码和私钥口令由 Windows 凭据管理器保护。")}</p>
            {applicationInfoError && <p className="settings-error" role="alert">{t(applicationInfoError)}</p>}
          </section>
        </div> : <form className="settings-content mcp-settings" onSubmit={(event) => void saveMcpAccessSettings(event)}>
          <div className="mcp-settings-tabs" role="tablist" aria-label={t("MCP 设置")}>
            <button type="button" role="tab" aria-selected={mcpSettingsSection === "connection"} className={mcpSettingsSection === "connection" ? "active" : ""} onClick={() => setMcpSettingsSection("connection")}>{t("接入方式")}</button>
            <button type="button" role="tab" aria-selected={mcpSettingsSection === "permissions"} className={mcpSettingsSection === "permissions" ? "active" : ""} onClick={() => setMcpSettingsSection("permissions")}>{t("权限管理")}</button>
          </div>
          {mcpSettingsSection === "connection" ? <section className="mcp-connection-settings" aria-label={t("MCP 接入方式")}>
            <div className={`mcp-closed${mcpAccessSettings.enabled ? " enabled" : ""}`}><ShieldCheck size={19} /><div><strong>{!isTauri() ? t("桌面端设置预览") : loadingMcpAccessSettings ? t("正在读取 MCP 状态…") : mcpAccessSettingsError ? t("MCP 状态未知") : mcpAccessSettings.enabled ? t("MCP 访问已开启") : t("MCP 访问已关闭")}</strong><p>{!isTauri() ? t("运行状态和授权数据请在 LiteShell 桌面应用中查看。") : loadingMcpAccessSettings ? t("正在读取本机保存的 MCP 授权。") : mcpAccessSettingsError ? t("读取失败，无法确认当前状态；设置暂不可更改。") : mcpAccessSettings.enabled ? t("外部客户端仅能访问已授权的服务器和操作。") : t("独立 MCP Server 当前会拒绝所有工具调用。")}</p></div></div>
            <div className="mcp-transport-tabs" role="tablist" aria-label={t("接入类型")}>
              <button type="button" role="tab" aria-selected="true" className="active">{t("本地 stdio")}</button>
              <button type="button" role="tab" aria-selected="false" disabled title={t("V1.0 暂不提供 HTTP 服务")}>{t("HTTP 服务")} <span>{t("暂未提供")}</span></button>
            </div>
            <div className="mcp-runtime-card">
              <div className="mcp-runtime-heading"><div><strong>MCP Server</strong><span>{t("由 AI 客户端按需启动的本地独立进程")}</span></div><button className="secondary-button" type="button" onClick={() => void checkMcpServer()} disabled={!isTauri() || checkingMcpServer || loadingMcpClientConfiguration}>{checkingMcpServer ? t("正在检查…") : t("检查可启动")}</button></div>
              <div className="mcp-executable-path"><span>{t("程序路径")}</span><code>{!isTauri() ? t("请在桌面应用中查看") : loadingMcpClientConfiguration ? t("正在定位可执行文件…") : mcpClientConfiguration?.executablePath ?? t("未找到可执行文件")}</code></div>
              {mcpServerCheck && <p className={mcpServerCheck.ready ? "settings-saved" : "settings-error"} role="status">{t(mcpServerCheck.message)}</p>}
              {mcpClientConfigurationError && <p className="settings-error" role="alert">{t(mcpClientConfigurationError)}</p>}
            </div>
            <div className="mcp-client-config-panel">
              <div className="mcp-client-config-heading"><div><h3>{t("客户端配置")}</h3><p>{t("选择 AI 客户端并复制对应配置")}</p></div></div>
              <div className="mcp-client-tabs" role="tablist" aria-label={t("AI 客户端")}>
                {(["codex", "claudeCode", "cursor"] as const).map((key) => <button key={key} type="button" role="tab" aria-selected={mcpClient === key} className={mcpClient === key ? "active" : ""} onClick={() => { setMcpClient(key); setMcpClientActionMessage(""); }}>{mcpClientOptions[key].label}</button>)}
              </div>
              <p className="mcp-config-target">{t("配置位置：")}{t(mcpClientOptions[mcpClient].target)}{t("。如果文件已有其他 MCP 配置，请保留原有内容。")}</p>
              {mcpClientConfigText
                ? <pre className="mcp-client-config-code"><code>{mcpClientConfigText}</code></pre>
                : <p className="dialog-note">{!isTauri() ? t("请在 LiteShell 桌面应用中查看并复制客户端配置。") : loadingMcpClientConfiguration ? t("正在生成配置…") : t("当前运行目录中没有 MCP Server；开发版启动时会自动构建。")}</p>}
              <div className="mcp-client-config-actions">
                <button className="secondary-button" type="button" onClick={() => void copyMcpClientConfiguration()} disabled={!mcpClientConfigText}>{t("复制配置")}</button>
                {mcpClientActionMessage && <span role="status">{t(mcpClientActionMessage)}</span>}
              </div>
            </div>
            <p className="mcp-connection-note">{t("保存授权后，客户端启动的 MCP Server 会立即读取最新设置。")}</p>
          </section> : <>
          <section className="mcp-permissions-settings" aria-label={t("MCP 权限管理")}>
          <label className="setting-row mcp-global-toggle"><span className="mcp-global-label"><strong>{t("启用 MCP 访问")}</strong><small>{t("关闭后，外部客户端的所有工具调用都会被拒绝")}</small></span><input type="checkbox" checked={mcpAccessSettingsDraft.enabled} disabled={!isTauri() || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)} onChange={(event) => { setMcpAccessSettingsSaved(false); setMcpAccessSettingsDraft((current) => ({ ...current, enabled: event.target.checked })); }} /></label>
          <p className="mcp-permission-note">{t("Level 2 文件读取范围跟随 SSH 用户权限，不需要单独配置目录。Level 3/4 写入和删除仅限写入目录；删除和任意 Shell 命令每次都需桌面审批。上传和下载暂未开放。")}</p>
          <h3 className="mcp-hosts-title">{t("已授权服务器")}</h3>
          <div className="permission-hosts">
            {mcpAccessSettingsDraft.hosts.length === 0 ? <div className="permission-hosts-empty"><Server size={18} aria-hidden="true" /><div><strong>{t("还没有保存的服务器连接。")}</strong><span>{t("保存连接后，可在这里设置对应的 MCP 权限。")}</span></div></div> : mcpAccessSettingsDraft.hosts.map((host) => <div className="mcp-host-card" key={host.hostId}>
              <div className="mcp-host-permission">
                <Server size={15} aria-hidden="true" />
                <span className="mcp-host-copy"><strong>{host.name}</strong><small>{host.username}@{host.hostname}:{host.port}</small></span>
                <label className="mcp-host-access"><span>{t("权限")}</span><select aria-label={t("{name} 的 MCP 权限等级").replace("{name}", host.name)} aria-describedby={`mcp-access-description-${host.hostId}`} value={host.accessLevel} disabled={!isTauri() || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)} onChange={(event) => { const accessLevel = Number(event.target.value); setMcpAccessSettingsSaved(false); setMcpAccessSettingsDraft((current) => ({ ...current, hosts: current.hosts.map((item) => item.hostId === host.hostId ? { ...item, accessLevel, writeRoots: accessLevel >= 3 ? item.writeRoots : [], directoryCreateEnabled: accessLevel >= 3 && item.writeRoots.length > 0, fileWriteEnabled: accessLevel >= 3 && item.writeRoots.length > 0, deleteEnabled: accessLevel >= 4 && item.writeRoots.length > 0, commandActionIds: accessLevel >= 1 ? ["list_processes", "list_listening_ports", "list_services"] : [], shellCommandEnabled: accessLevel >= 3 && item.shellCommandEnabled } : item) })); }}><option value={0}>{t("关闭")}</option><option value={1}>{t("运行状态只读")}</option><option value={2}>{t("文件只读")}</option><option value={3}>{t("文件读写")}</option><option value={4}>{t("文件读写和删除")}</option>{host.accessLevel > 4 && <option value={host.accessLevel} disabled>Level {host.accessLevel}{t("（当前版本已阻止）")}</option>}</select></label>
              </div>
              <small id={`mcp-access-description-${host.hostId}`} className="mcp-access-level-description">
                {host.accessLevel === 0
                  ? t("拒绝这台服务器的所有 MCP 调用。")
                  : host.accessLevel === 1
                    ? t("可查看系统信息、监控、进程、服务和监听端口；这些状态查询由 LiteShell 内置，不接收命令文本。")
                    : host.accessLevel === 2
                      ? t("在运行状态只读基础上，可浏览目录并读取普通 UTF-8 文本文件。读取范围跟随已保存的 SSH 用户权限。")
                      : host.accessLevel === 3
                        ? t("可在下方写入目录内创建文件夹、创建和编辑文本文件；不能删除。")
                        : host.accessLevel === 4
                          ? t("包含文件读写，并可请求删除写入目录内的单个文件或空目录；每次都需桌面确认。")
                          : t("当前版本不支持此权限等级。")}
              </small>
              {host.accessLevel > 4 && <p className="mcp-policy-warning" role="alert">Level {host.accessLevel} {t("超出当前支持范围，MCP 请求会被拒绝。请选择 Level 0 到 Level 4。")}</p>}
              {host.accessLevel >= 3 && <details className="mcp-host-roots mcp-write-roots">
                <summary>{t("写入目录 ·")} {host.writeRoots.length}</summary>
                <textarea aria-label={t("{name} 的 MCP 写入目录").replace("{name}", host.name)} rows={2} value={host.writeRoots.join("\n")} disabled={!isTauri() || host.accessLevel > 4 || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)} onChange={(event) => { const writeRoots = event.target.value.split(/\r?\n/).map((root) => root.trim()).filter(Boolean); setMcpAccessSettingsSaved(false); setMcpAccessSettingsDraft((current) => ({ ...current, hosts: current.hosts.map((item) => item.hostId === host.hostId ? { ...item, writeRoots, directoryCreateEnabled: writeRoots.length > 0, fileWriteEnabled: writeRoots.length > 0, deleteEnabled: host.accessLevel === 4 && writeRoots.length > 0 } : item) })); }} />
                <small>{t("每行一个 Linux 绝对路径；创建和编辑仅作用于这些目录及其子目录。文件内容最多 64 KiB。")}</small>
                {host.accessLevel === 4 && <small>{t("删除也限于这些目录；仅能删除单个文件、符号链接或空目录，并且每次都要在 LiteShell 桌面确认。")}</small>}
              </details>}
              {host.accessLevel >= 1 && <details className="mcp-host-roots mcp-command-actions">
                <summary>{t("内置状态查询 · 3 项")}</summary>
                <p>{t("LiteShell 内置进程、监听端口和运行服务查询，不接收 AI 提供的 Shell 命令。运行服务查询需要服务器使用 systemd。")}</p>
              </details>}
              {host.accessLevel >= 3 && <details className="mcp-host-roots mcp-command-actions">
                <summary>{t("任意 Shell 命令 ·")} {host.shellCommandEnabled ? t("已启用桌面审批") : t("已关闭")}</summary>
                <p>{t("这是独立于文件权限的设置。每条命令都要在 LiteShell 桌面逐次批准，审批显示完整命令并在 60 秒后过期。桌面未运行、请求取消或授权发生变化时，命令不会执行。")}</p>
                <label className="mcp-command-action"><input type="checkbox" aria-label={t("允许 MCP 为 {name} 请求执行 Shell 命令").replace("{name}", host.name)} checked={host.shellCommandEnabled} disabled={!isTauri() || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)} onChange={(event) => { setMcpAccessSettingsSaved(false); setMcpAccessSettingsDraft((current) => ({ ...current, hosts: current.hosts.map((item) => item.hostId === host.hostId ? { ...item, shellCommandEnabled: event.target.checked } : item) })); }} />{t("允许逐次审批的 Shell 命令")}</label>
              </details>}
            </div>)}
          </div>
          <div className="mcp-audit-link">
            <div><strong>{t("调用审计")}</strong><span>{t("集中查看最近 50 条 MCP 工具调用记录")}</span></div>
            <button className="secondary-button" type="button" onClick={openMcpAuditLog}><History size={14} />{t("查看调用记录")}</button>
          </div>
          </section>
          <div className="mcp-permissions-actions">
            <div className="mcp-permissions-feedback">
          {isTauri() && loadingMcpAccessSettings && <p className="dialog-note">{t("正在读取 MCP 授权设置…")}</p>}
          {mcpAccessSettingsError && <p className="settings-error" role="alert">{t(mcpAccessSettingsError)}</p>}
          {mcpAccessSettingsSaved && <p className="settings-saved" role="status">{t("MCP 授权已保存")}</p>}
          {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中配置 MCP 授权。")}</p>}
            </div>
          <button className="primary-button" type="submit" disabled={!isTauri() || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)}>{savingMcpAccessSettings ? t("正在保存…") : t("保存 MCP 设置")}</button>
          </div>
          </>}
        </form>}
      </dialog>

      <dialog ref={mcpApprovalDialogRef} className="connection-dialog mcp-approval-dialog" aria-labelledby="mcp-approval-title" onCancel={(event) => { event.preventDefault(); void resolveMcpApproval(false); }}>
        {mcpApprovalRequests[0] && <>
          <div className="dialog-heading"><h2 id="mcp-approval-title">{mcpApprovalRequests[0].approvalKind === "execute_shell_command" ? t("确认执行 MCP Shell 命令") : t("确认 MCP 远程删除")}</h2></div>
          <p className="mcp-approval-intro">{t("外部 AI 客户端请求一项远程操作。请核对目标服务器和完整操作内容；批准只对这一次请求生效。")}</p>
          <div className="mcp-approval-field"><span>{t("服务器")}</span><strong>{mcpApprovalRequests[0].hostName}</strong><code>{mcpApprovalRequests[0].username}@{mcpApprovalRequests[0].hostname}:{mcpApprovalRequests[0].port}</code></div>
          {mcpApprovalRequests[0].approvalKind === "execute_shell_command"
            ? <div className="mcp-approval-field"><span>{t("完整命令")}</span><code className="mcp-approval-path">{mcpApprovalRequests[0].operationDetail}</code></div>
            : <div className="mcp-approval-field"><span>{t("删除路径")}</span><code className="mcp-approval-path">{mcpApprovalRequests[0].targetPath}</code></div>}
          <div className="mcp-approval-field"><span>{t("客户端标签")}</span><code>{mcpApprovalRequests[0].clientId ?? "未提供"}</code></div>
          <p className="mcp-approval-warning">{mcpApprovalRequests[0].approvalKind === "execute_shell_command"
            ? t("命令将以此服务器保存的 SSH 用户身份执行；输出会返回给 MCP 客户端。请确认完整命令及其可能产生的副作用。")
            : t("仅删除这个文件、符号链接或空目录。不会递归删除目录；该操作无法撤销。")} {t("请求将在")} {mcpApprovalSecondsRemaining} {t("秒后自动拒绝。")}</p>
          {mcpApprovalError && <p className="settings-error" role="alert">{t(mcpApprovalError)}</p>}
          <div className="dialog-actions"><button className="secondary-button" type="button" onClick={() => void resolveMcpApproval(false)} disabled={Boolean(resolvingMcpApprovalId)}>{resolvingMcpApprovalId ? t("正在处理…") : t("拒绝")}</button><button className="danger-button" type="button" onClick={() => void resolveMcpApproval(true)} disabled={Boolean(resolvingMcpApprovalId)}>{resolvingMcpApprovalId ? t("正在处理…") : mcpApprovalRequests[0].approvalKind === "execute_shell_command" ? t("批准并执行命令") : t("批准删除此路径")}</button></div>
        </>}
      </dialog>

      <dialog ref={hostKeyDialogRef} className="connection-dialog host-key-dialog" aria-labelledby="host-key-title" onCancel={(event) => { event.preventDefault(); rejectHostKey(); }}>
        {hostKeyPrompt && <>
          <div className="dialog-heading"><h2 id="host-key-title">{hostKeyPrompt.previousFingerprint ? t("服务器主机密钥已变更") : t("确认服务器主机密钥")}</h2><button className="icon-button" aria-label={t("关闭")} disabled={confirmingHostKey} onClick={rejectHostKey}><X size={17} /></button></div>
          <p className={`host-key-warning${hostKeyPrompt.previousFingerprint ? " is-changed" : ""}`} role={hostKeyPrompt.previousFingerprint ? "alert" : undefined}>{hostKeyPrompt.previousFingerprint
            ? t("主机密钥变更警告").replace("{name}", hostKeyPrompt.hostName)
            : t("首次连接主机密钥警告").replace("{name}", hostKeyPrompt.hostName)}</p>
          {hostKeyPrompt.previousFingerprint && <div className="host-key-value host-key-value--previous"><strong>{t("已保存的指纹")}</strong><code>{hostKeyPrompt.previousFingerprint}</code></div>}
          <div className={`host-key-value${hostKeyPrompt.previousFingerprint ? " host-key-value--changed" : ""}`}><strong>{hostKeyPrompt.previousFingerprint ? t("新指纹") : t("服务器指纹")} · {hostKeyPrompt.algorithm}</strong><code>{hostKeyPrompt.fingerprint}</code></div>
          <p className="dialog-note">{t("未确认前，LiteShell 不会发送登录凭据。")}{hostKeyPrompt.origin === "terminal" ? t("确认后会重新发起终端连接。") : hostKeyPrompt.origin === "monitor" ? t("确认后会重新读取系统指标。") : hostKeyPrompt.origin === "sftp" ? t("确认后会继续远程文件操作。") : t("确认后会重新启动端口转发。")}</p>
          <div className="dialog-actions"><button className="secondary-button" disabled={confirmingHostKey} onClick={rejectHostKey}>{t("拒绝连接")}</button><button className="primary-button" disabled={confirmingHostKey} onClick={() => void confirmHostKey()}>{confirmingHostKey ? t("正在保存…") : hostKeyPrompt.previousFingerprint ? t("确认并替换密钥") : t("确认主机密钥")}</button></div>
        </>}
      </dialog>

      {connectionDialogOpen && <ConnectionDialog key={editingConnection?.id ?? "new"} connection={editingConnection} initialValues={connectionDialogInitialValues} groups={groups} defaultConnectTimeoutSecs={connectionPreferences.defaultConnectTimeoutSecs} defaultAutoReconnect={connectionPreferences.defaultAutoReconnect} onClose={closeConnectionDialog} onSaved={onConnectionSaved} />}
      {movingConnection && <MoveGroupDialog key={movingConnection.id} connection={movingConnection} groups={groups} onClose={() => setMovingConnection(null)} onMove={(groupId) => moveConnectionToGroup(movingConnection, groupId)} />}
      {groupDialogOpen && <GroupDialog key={editingGroup?.id ?? "new"} group={editingGroup} onClose={() => setGroupDialogOpen(false)} onSaved={onGroupSaved} />}
      {commandSnippetDialogOpen && activeTerminal?.status === "connected" && !sessionPickerOpen && <CommandSnippetDialog
        key={activeTerminal.clientKey}
        sessionLabel={`${activeTerminal.label} (${activeTerminal.host.hostname})`}
        onClose={() => setCommandSnippetDialogOpen(false)}
        onInsert={(command) => {
          const requestId = terminalTextInsertRequestIdRef.current + 1;
          terminalTextInsertRequestIdRef.current = requestId;
          setTerminalTextInsertRequest({ requestId, clientKey: activeTerminal.clientKey, text: command });
        }}
      />}
    </main>
    </LocaleContext.Provider>
  );
}

function ConnectionState({ sessions, hostId, status }: {
  sessions?: TerminalSessionEntry[];
  hostId?: string;
  status?: TerminalSessionEntry["status"] | "offline";
}) {
  const t = useLocaleText();
  const hostSessions = sessions?.filter((session) => session.host.id === hostId) ?? [];
  const resolvedStatus = status
    ?? (hostSessions.some((session) => session.status === "connected") ? "connected"
      : hostSessions.some((session) => session.status === "connecting") ? "connecting"
        : hostSessions.length > 0 ? "disconnected" : "offline");
  const label = t(resolvedStatus === "connected" ? "已连接"
    : resolvedStatus === "connecting" ? "连接中"
      : resolvedStatus === "disconnected" ? "已断开" : "未连接");
  const stateClass = resolvedStatus === "connected" ? "online"
    : resolvedStatus === "connecting" ? "connecting" : "offline";
  return <span className={`state-dot ${stateClass}`} role="img" aria-label={label} title={label} />;
}

type ServerMetrics = {
  cpuUsagePercent: number | null;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryUsagePercent: number | null;
  networkReceiveBytesPerSecond: number | null;
  networkTransmitBytesPerSecond: number | null;
  disks: { mountPoint: string; totalBytes: number; usedBytes: number; usagePercent: number | null }[];
};
type ServerMetricsResult =
  | { status: "collected"; metrics: ServerMetrics }
  | { status: "authentication_rejected" }
  | SftpHostKeyEvent;

function Monitor({ host, cacheKey, cachedSample, reloadKey, preferences, onMetricsCollected, onSampleInvalidated, onHostKeyRequired }: {
  host: Connection;
  cacheKey: string;
  cachedSample: MonitorSample | null;
  reloadKey: number;
  preferences: MonitorPreferences;
  onMetricsCollected: (cacheKey: string, sample: MonitorSample) => void;
  onSampleInvalidated: (cacheKey: string) => void;
  onHostKeyRequired: (result: SftpHostKeyEvent) => void;
}) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const [monitorError, setMonitorError] = useState<{ hostId: string; message: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const refreshIntervalMs = preferences.refreshIntervalSecs * 1000;
  const error = monitorError?.hostId === host.id ? monitorError.message : "";

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    let shouldRetry = true;
    if (!isTauri()) {
      return () => { cancelled = true; };
    }
    const loadMetrics = async () => {
      setLoading(true);
      try {
        const result = await invoke<ServerMetricsResult>("get_server_metrics", { id: host.id });
        if (cancelled) return;
        switch (result.status) {
          case "collected":
            onMetricsCollected(cacheKey, { metrics: result.metrics, updatedAt: Date.now() });
            setMonitorError(null);
            break;
          case "authentication_rejected":
            setMonitorError({ hostId: host.id, message: "SSH 服务器拒绝了此认证方式或凭据，请检查连接设置" });
            shouldRetry = false;
            break;
          case "host_key_confirmation_required":
            onSampleInvalidated(cacheKey);
            setMonitorError({ hostId: host.id, message: "首次连接需要确认服务器主机密钥" });
            onHostKeyRequired(result);
            shouldRetry = false;
            break;
          case "host_key_changed":
            onSampleInvalidated(cacheKey);
            setMonitorError({ hostId: host.id, message: "服务器主机密钥已变化，监控采集已阻止" });
            onHostKeyRequired(result);
            shouldRetry = false;
            break;
        }
      } catch (reason) {
        if (!cancelled) setMonitorError({ hostId: host.id, message: `监控采集失败：${String(reason)}` });
      } finally {
        if (!cancelled) {
          setLoading(false);
          if (shouldRetry) timer = window.setTimeout(() => void loadMetrics(), refreshIntervalMs);
        }
      }
    };
    void loadMetrics();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cacheKey, host.id, host.hostname, host.port, host.username, host.connectTimeoutSecs, host.authKind, onHostKeyRequired, onMetricsCollected, onSampleInvalidated, refreshIntervalMs, reloadKey]);

  const metrics = cachedSample?.metrics ?? null;
  const updatedAt = cachedSample ? new Date(cachedSample.updatedAt) : null;
  const alerts = metrics ? getMonitorAlerts(metrics, preferences, t) : [];
  const monitorStatus = error ? { label: t("采集异常"), state: "error" }
    : loading ? { label: t(metrics ? "更新中" : "采集中"), state: "connecting" }
      : metrics ? { label: t("运行正常"), state: "online" }
        : { label: t("等待采集"), state: "offline" };
  return <aside className="monitor" aria-label={t("服务器监控")}>
    <div className="monitor-heading"><strong>{t("系统监控")}</strong><span className={`state-dot ${monitorStatus.state}`} /><span className={`monitor-status-label ${monitorStatus.state}`}>{monitorStatus.label}</span></div>
      <div className="monitor-host"><strong>{host.name}</strong><span title={`SSH ${host.username}@${host.hostname}:${host.port}`}>SSH <b>{host.username}@{host.hostname}:{host.port}</b></span></div>
    {!isTauri()
      ? <div className="monitor-offline"><Server size={26} /><span>{t("请在 LiteShell 桌面应用中查看实时监控")}</span></div>
      : <div className="monitor-content">
          {error && <div className="monitor-error" role="alert">{t(error)}</div>}
          {alerts.length > 0 && <div className="monitor-alert" role="alert"><strong>{t("资源告警")}</strong><ul>{alerts.map((alert) => <li key={alert}>{alert}</li>)}</ul></div>}
          {loading && !metrics && <div className="monitor-loading" role="status">{t("正在读取服务器指标…")}</div>}
          {cachedSample && metrics && <>
            <section className="monitor-metric-section cpu">
              <div className="monitor-metric-heading"><strong>{t("CPU 使用率")}</strong><b>{formatPercent(metrics.cpuUsagePercent, t)}</b></div>
              <div className="monitor-meter"><span style={{ width: `${Math.max(0, Math.min(100, metrics.cpuUsagePercent ?? 0))}%` }} /></div>
            </section>
            <section className="monitor-metric-section memory">
              <div className="monitor-metric-heading"><strong>{t("内存")}</strong><b>{formatPercent(metrics.memoryUsagePercent, t)}</b></div>
              <div className="monitor-meter"><span style={{ width: `${Math.max(0, Math.min(100, metrics.memoryUsagePercent ?? 0))}%` }} /></div>
              <div className="monitor-metric-detail"><span>{formatMetricBytes(metrics.memoryUsedBytes)} / {formatMetricBytes(metrics.memoryTotalBytes)}</span></div>
            </section>
            <section className="monitor-metric-section">
              <div className="monitor-metric-heading"><strong>{t("网络速率")}</strong></div>
              <div className="monitor-network-row receive"><span>{t("接收")}</span><strong>{formatMetricRate(metrics.networkReceiveBytesPerSecond, t)}</strong></div>
              <div className="monitor-network-row send"><span>{t("发送")}</span><strong>{formatMetricRate(metrics.networkTransmitBytesPerSecond, t)}</strong></div>
            </section>
            <MonitorTrend hostId={host.id} retentionDays={preferences.historyRetentionDays} currentSample={cachedSample} t={t} />
            <div className="monitor-updated">{updatedAt ? `${t("更新于")} ${updatedAt.toLocaleTimeString(locale === "en_us" ? "en-US" : "zh-CN")}` : t("等待首次采样")}{loading && t("· 正在更新")}</div>
          </>}
          {!metrics && !loading && !error && <div className="monitor-loading">{t("等待服务器指标")}</div>}
        </div>}
  </aside>;
}

function getMonitorAlerts(metrics: ServerMetrics, preferences: MonitorPreferences, t: (text: string) => string): string[] {
  const alerts: string[] = [];
  if (metrics.cpuUsagePercent !== null && metrics.cpuUsagePercent >= preferences.cpuAlertPercent) {
    alerts.push(`${t("CPU 使用率")} ${formatPercent(metrics.cpuUsagePercent, t)}${t("，阈值")} ${preferences.cpuAlertPercent}%`);
  }
  if (metrics.memoryUsagePercent !== null && metrics.memoryUsagePercent >= preferences.memoryAlertPercent) {
    alerts.push(`${t("内存使用率")} ${formatPercent(metrics.memoryUsagePercent, t)}${t("，阈值")} ${preferences.memoryAlertPercent}%`);
  }
  for (const disk of metrics.disks) {
    if (disk.usagePercent !== null && disk.usagePercent >= preferences.diskAlertPercent) {
      alerts.push(`${t("磁盘")} ${disk.mountPoint} ${t("使用率")} ${formatPercent(disk.usagePercent, t)}${t("，阈值")} ${preferences.diskAlertPercent}%`);
    }
  }
  return alerts;
}

function isValidMonitorPreferences(preferences: MonitorPreferences): boolean {
  return [5, 10, 15, 30, 60].includes(preferences.refreshIntervalSecs)
    && [1, 7, 30].includes(preferences.historyRetentionDays)
    && [preferences.cpuAlertPercent, preferences.memoryAlertPercent, preferences.diskAlertPercent]
      .every((value) => Number.isInteger(value) && value >= 1 && value <= 100);
}

function formatPercent(value: number | null | undefined, t: (text: string) => string): string {
  return value === null || value === undefined ? t("采集中") : `${value.toFixed(1)}%`;
}

function formatMetricBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = units[0];
  for (const next of units.slice(1)) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function formatMetricRate(bytesPerSecond: number | null, t: (text: string) => string): string {
  return bytesPerSecond === null ? t("采集中") : `${formatMetricBytes(bytesPerSecond)}/s`;
}

function ConnectionPicker({
  hosts,
  groups,
  filteredHosts,
  loading,
  error,
  search,
  actionMessage,
  sshConfigImportOpen,
  importedSshConfigAliases,
  importedSshConnections,
  searchInputRef,
  onSearchChange,
  onConnect,
  onCreateConnection,
  onImportSshConfig,
  onSshConfigImportOpenChange,
  onUseImportedSshHost,
  onCreateGroup,
  onManageGroup,
  onToggleFavorite,
  onEditConnection,
  onMoveConnection,
  onDeleteConnection,
  onClearSearch,
}: {
  hosts: Connection[];
  groups: ConnectionGroup[];
  filteredHosts: Connection[];
  loading: boolean;
  error: string;
  search: string;
  actionMessage: { hostId: string; message: string } | null;
  sshConfigImportOpen: boolean;
  importedSshConfigAliases: string[];
  importedSshConnections: ImportedSshConnection[];
  searchInputRef: { current: HTMLInputElement | null };
  onSearchChange: (value: string) => void;
  onConnect: (host: Connection) => void;
  onCreateConnection: () => void;
  onImportSshConfig: () => void;
  onSshConfigImportOpenChange: (open: boolean) => void;
  onUseImportedSshHost: (host: OpenSshConfigHost) => void;
  onCreateGroup: () => void;
  onManageGroup: (group: ConnectionGroup) => void;
  onToggleFavorite: (host: Connection) => void;
  onEditConnection: (host: Connection) => void;
  onMoveConnection: (host: Connection) => void;
  onDeleteConnection: (host: Connection) => void;
  onClearSearch: () => void;
}) {
  const t = useLocaleText();
  const [connectionFilter, setConnectionFilter] = useState<"all" | "recent" | "favorites">("all");
  const favoriteCount = filteredHosts.filter((host) => host.favorite).length;
  const recentHosts = filteredHosts
    .filter((host) => host.lastConnectedAt)
    .sort((left, right) => (right.lastConnectedAt ?? "").localeCompare(left.lastConnectedAt ?? ""));
  const visibleHosts = connectionFilter === "favorites"
    ? filteredHosts.filter((host) => host.favorite)
    : connectionFilter === "recent"
      ? recentHosts
      : filteredHosts;
  const knownGroupIds = new Set(groups.map((group) => group.id));
  const orphanGroupIds = connectionFilter === "recent" ? [] : [...new Set(visibleHosts.map((host) => host.groupId).filter((id): id is string => id !== null && id !== "" && !knownGroupIds.has(id)))];
  const unassignedHosts = connectionFilter === "recent" ? [] : visibleHosts.filter((host) => !host.groupId);
  const pickerGroups = connectionFilter === "recent"
    ? visibleHosts.length > 0 ? [{ id: "recent", name: "最近连接", group: null }] : []
    : [
      ...groups
        .filter((group) => connectionFilter === "all" || visibleHosts.some((host) => host.groupId === group.id))
        .map((group) => ({ id: group.id, name: group.name, group })),
      ...orphanGroupIds.map((id) => ({ id, name: visibleHosts.find((host) => host.groupId === id)?.groupName ?? "其他分组", group: null })),
    ];
  const closeConnectionMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const menu = event.currentTarget.closest("details");
    if (menu instanceof HTMLDetailsElement) menu.open = false;
  };
  const renderHost = (host: Connection) => <div className="quick-connect-item" key={host.id}>
    <button type="button" className="quick-connect-entry" aria-label={t("连接到 {name}").replace("{name}", host.name)} onClick={() => onConnect(host)}>
      <span className="quick-connect-icon"><Server size={17} aria-hidden="true" /></span>
      <span className="quick-connect-copy"><strong>{host.name}{host.favorite && <Star size={13} fill="currentColor" aria-label={t("已收藏")} />}</strong><small>{host.username}@{host.hostname}:{host.port}</small></span>
      <span className="quick-connect-action"><SquareTerminal size={15} aria-hidden="true" />{t("连接")}</span>
    </button>
    <details className="quick-connect-menu">
      <summary aria-label={t("管理连接 {name}").replace("{name}", host.name)} title={t("连接选项")}><MoreHorizontal size={17} /></summary>
      <div className="quick-connect-menu-items">
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onToggleFavorite(host); }}><Star size={14} />{host.favorite ? t("取消收藏") : t("收藏")}</button>
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onEditConnection(host); }}><Pencil size={14} />{t("编辑连接")}</button>
        {(groups.length > 0 || host.groupId) && <button type="button" onClick={(event) => { closeConnectionMenu(event); onMoveConnection(host); }}><Folder size={14} />{t("移动到分组")}</button>}
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onDeleteConnection(host); }}><Trash2 size={14} />{t("删除连接")}</button>
      </div>
    </details>
    {actionMessage?.hostId === host.id && <p className="quick-connect-error" role="alert">{t(actionMessage.message)}</p>}
  </div>;
  return <div className="connection-picker">
    <section className="connection-picker-content" aria-label={t("选择服务器")}>
      <header className="connection-picker-heading">
        <div><h2>{t("选择服务器")}</h2><p>{t("连接已保存的服务器，开始远程工作")}</p></div>
        <div className="connection-picker-actions">
          <button type="button" className="secondary-button" onClick={onCreateGroup}><FolderPlus size={16} />{t("新建分组")}</button>
          {isTauri() && <button type="button" className="secondary-button connection-picker-import" onClick={onImportSshConfig}><FileInput size={16} />{t("导入 SSH 配置")}</button>}
          <button type="button" className="primary-button connection-picker-new" aria-keyshortcuts="Control+N" title={t("新建连接（Ctrl+N）")} onClick={onCreateConnection}><Plus size={16} />{t("新建连接")}</button>
        </div>
      </header>
        {(loading || hosts.length > 0 || search.trim()) && <div className="connection-picker-toolbar">
          <label className="connection-picker-search"><Search size={17} /><input ref={searchInputRef} aria-label={t("搜索服务器")} title={t("搜索服务器 (Ctrl+K)")} placeholder={t("搜索名称、地址或分组…")} value={search} onChange={(event) => onSearchChange(event.target.value)} /></label>
          {hosts.length > 0 && <div className="connection-picker-filters" role="group" aria-label={t("筛选服务器")}>
            <button type="button" aria-pressed={connectionFilter === "all"} className={connectionFilter === "all" ? "active" : ""} onClick={() => setConnectionFilter("all")}>{t("全部")} <span>{filteredHosts.length}</span></button>
            <button type="button" aria-pressed={connectionFilter === "recent"} className={connectionFilter === "recent" ? "active" : ""} onClick={() => setConnectionFilter("recent")}>{t("最近")} <span>{recentHosts.length}</span></button>
            <button type="button" aria-pressed={connectionFilter === "favorites"} className={connectionFilter === "favorites" ? "active" : ""} onClick={() => setConnectionFilter("favorites")}>{t("收藏")} <span>{favoriteCount}</span></button>
          </div>}
        </div>}
      {loading && <p className="connection-picker-message" role="status">{t("正在读取已保存的服务器…")}</p>}
      {!loading && error && <p className="connection-picker-message connection-picker-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>}
      {!loading && !error && search.trim() && visibleHosts.length === 0 && <div className="connection-picker-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有匹配的服务器")}</strong><button type="button" className="text-tool" onClick={onClearSearch}>{t("清除搜索")}</button></div>}
      {!loading && !error && !search.trim() && connectionFilter === "all" && hosts.length === 0 && groups.length === 0 && <div className="connection-picker-empty connection-picker-empty-onboarding"><span className="connection-picker-empty-icon"><Server size={22} aria-hidden="true" /></span><strong>{t("还没有服务器连接")}</strong><p>{t("新建连接或导入 SSH 配置后，服务器会显示在这里。")}</p></div>}
      {!loading && !error && !search.trim() && connectionFilter !== "all" && visibleHosts.length === 0 && <div className="connection-picker-empty">{connectionFilter === "recent" ? <History size={23} aria-hidden="true" /> : <Star size={23} aria-hidden="true" />}<strong>{connectionFilter === "recent" ? t("还没有最近连接的服务器") : t("还没有收藏的服务器")}</strong><button type="button" className="text-tool" onClick={() => setConnectionFilter("all")}>{t("查看全部服务器")}</button></div>}
      {!loading && !error && (pickerGroups.length > 0 || unassignedHosts.length > 0) && <div className="quick-connect-list">
        {pickerGroups.map(({ id, name, group }) => {
          const groupHosts = connectionFilter === "recent" ? visibleHosts : visibleHosts.filter((host) => host.groupId === id);
          if (search && groupHosts.length === 0) return null;
          return <section className="quick-connect-section" key={id}>
            <header className="quick-connect-section-heading">
              <div className="quick-connect-section-title"><Folder size={16} /><strong>{name}</strong><span>{groupHosts.length}</span></div>
              {group && <button type="button" className="quick-connect-group-manage" aria-label={t("管理分组 {name}").replace("{name}", name)} title={t("管理分组")} onClick={() => onManageGroup(group)}><MoreHorizontal size={17} /></button>}
            </header>
            {groupHosts.length === 0
              ? <p className="quick-connect-empty-group">{t("分组内还没有服务器")}</p>
              : groupHosts.map(renderHost)}
          </section>;
        })}
        {unassignedHosts.length > 0 && <section className="quick-connect-section quick-connect-unassigned" key="unassigned">
          <header className="quick-connect-section-heading">
            <div className="quick-connect-section-title"><strong>{t("未分组")}</strong><span>{unassignedHosts.length}</span></div>
          </header>
          {unassignedHosts.map(renderHost)}
        </section>}
      </div>}
      <SshConfigImportDialog
        open={sshConfigImportOpen}
        connections={hosts}
        importedAliases={importedSshConfigAliases}
        importedConnections={importedSshConnections}
        onOpenChange={onSshConfigImportOpenChange}
        onUseHost={onUseImportedSshHost}
      />
    </section>
  </div>;
}

function MoveGroupDialog({ connection, groups, onClose, onMove }: {
  connection: Connection;
  groups: ConnectionGroup[];
  onClose: () => void;
  onMove: (groupId: string | null) => Promise<void>;
}) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [targetGroupId, setTargetGroupId] = useState(connection.groupId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector<HTMLSelectElement>("select")?.focus());
  }, []);

  const targetGroup = targetGroupId === "__unassigned" ? null : targetGroupId || null;
  const unchanged = targetGroup === connection.groupId;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTauri()) {
      setError("请在 LiteShell 桌面应用中移动服务器");
      return;
    }
    if (unchanged) return;
    setSaving(true);
    setError("");
    let moved = false;
    try {
      await onMove(targetGroup);
      moved = true;
    } catch (moveError) {
      setError(String(moveError));
    } finally {
      setSaving(false);
    }
    if (moved) onClose();
  };

  return <dialog ref={dialogRef} className="connection-dialog move-group-dialog" aria-labelledby="move-group-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <div className="dialog-heading"><h2 id="move-group-title">{t("移动到分组")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={onClose}><X size={17} /></button></div>
      <p className="dialog-note">{connection.name} · {connection.hostname}:{connection.port}</p>
      <label className="form-field"><span>{t("目标分组")}</span><select value={targetGroupId} onChange={(event) => { setTargetGroupId(event.target.value); setError(""); }}>
        {!connection.groupId && <option value="" disabled>{t("请选择分组")}</option>}
        {connection.groupId && !groups.some((group) => group.id === connection.groupId) && <option value={connection.groupId}>{connection.groupName ?? "当前分组"}</option>}
        {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        {connection.groupId && <option value="__unassigned">{t("移出分组")}</option>}
      </select></label>
      {groups.length === 0 && !connection.groupId && <p className="connection-save-hint">{t("请先新建一个分组。")}</p>}
      {error && <p className="form-error" role="alert">{t(`移动失败：${error}`)}</p>}
      <div className="dialog-actions">
        <span className="statusbar-spacer" />
        <button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={saving || unchanged || (targetGroup === null && !connection.groupId)}>{saving ? t("正在移动…") : t("移动")}</button>
      </div>
    </form>
  </dialog>;
}

function ConnectionDialog({ connection, initialValues, groups, defaultConnectTimeoutSecs, defaultAutoReconnect, onClose, onSaved }: {
  connection: Connection | null;
  initialValues: ConnectionDialogInitialValues | null;
  groups: ConnectionGroup[];
  defaultConnectTimeoutSecs: number;
  defaultAutoReconnect: boolean;
  onClose: () => void;
  onSaved: (connection: Connection) => void;
}) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(connection?.name ?? initialValues?.name ?? '');
  const [hostname, setHostname] = useState(connection?.hostname ?? initialValues?.hostname ?? '');
  const [port, setPort] = useState(String(connection?.port ?? initialValues?.port ?? 22));
  const [username, setUsername] = useState(connection?.username ?? initialValues?.username ?? '');
  const [groupId, setGroupId] = useState(connection?.groupId ?? '');
  const [authKind, setAuthKind] = useState<AuthKind>(connection?.authKind ?? initialValues?.authKind ?? 'password');
  const [authSecret, setAuthSecret] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [connectTimeoutSecs, setConnectTimeoutSecs] = useState(String(connection?.connectTimeoutSecs ?? defaultConnectTimeoutSecs));
  const [autoReconnect, setAutoReconnect] = useState(connection?.autoReconnect ?? defaultAutoReconnect);
  const [saving, setSaving] = useState(false);
  const [saveAttempted, setSaveAttempted] = useState(false);
  const [error, setError] = useState('');
  const [testId] = useState(() => crypto.randomUUID());
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestMessage, setConnectionTestMessage] = useState<{ kind: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const [pendingTestHostKey, setPendingTestHostKey] = useState<{
    hostname: string;
    port: number;
    algorithm: string;
    fingerprint: string;
    previousFingerprint?: string;
  } | null>(null);

  const needsSecret = !connection || authKind !== connection.authKind;
  const saveValidationReason = !name.trim()
    ? '请填写连接名称'
    : !hostname.trim()
      ? '请填写主机地址'
      : !username.trim()
        ? '请填写用户名'
        : !(Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535)
          ? '端口需在 1 到 65535 之间'
          : !(Number.isInteger(Number(connectTimeoutSecs)) && Number(connectTimeoutSecs) >= 1 && Number(connectTimeoutSecs) <= 120)
            ? '连接超时需在 1 到 120 秒之间'
            : (needsSecret && !authSecret)
              ? '请填写密码或选择私钥文件'
              : '';

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector<HTMLInputElement>('input:not([type=file])')?.focus());
  }, []);

  useEffect(() => () => {
    if (isTauri()) {
      void invoke('clear_connection_test_draft', { testId }).catch(() => undefined);
    }
  }, [testId]);

  const buildDraft = () => ({
    name,
    hostname,
    port: Number(port),
    username,
    groupId: groupId || null,
    jumpHostId: connection?.jumpHostId ?? null,
    authKind,
    authSecret: authSecret || null,
    passphrase: passphrase || null,
    connectTimeoutSecs: Number(connectTimeoutSecs),
    autoReconnect,
  });

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaveAttempted(true);
    setError('');
    if (saving || testingConnection) return;
    if (saveValidationReason) return;
    if (!isTauri()) {
      setError('请在 LiteShell 桌面应用中保存连接');
      return;
    }
    setSaveAttempted(false);
    setSaving(true);
    const draft = buildDraft();
    try {
      const saved = connection
        ? await invoke<Connection>('update_connection', { id: connection.id, draft })
        : await invoke<Connection>('create_connection', { draft, draftTestId: testId });
      setAuthSecret('');
      setPassphrase('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      onSaved(saved);
    } catch (saveError) {
      setError(String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const testBlockReason = !isTauri()
    ? '请在 LiteShell 桌面应用中测试连接'
    : !hostname.trim()
      ? '请先填写主机地址'
      : !username.trim()
        ? '请先填写用户名'
        : !(Number.isInteger(Number(port)) && Number(port) > 0 && Number(port) <= 65535)
          ? '端口需在 1 到 65535 之间'
          : !(Number.isInteger(Number(connectTimeoutSecs)) && Number(connectTimeoutSecs) >= 1 && Number(connectTimeoutSecs) <= 120)
            ? '连接超时需在 1 到 120 秒之间'
            : (!connection && !authSecret)
              ? '请先填写密码或选择私钥文件'
              : '';

  const showDraftTestResult = (result: ConnectionTestResult) => {
    switch (result.status) {
      case 'authenticated':
        setPendingTestHostKey(null);
        setConnectionTestMessage({ kind: 'success', text: 'SSH 连接和身份验证成功；测试没有保存连接配置' });
        break;
      case 'authentication_rejected':
        setPendingTestHostKey(null);
        setConnectionTestMessage({ kind: 'error', text: '服务器拒绝了此认证方式或凭据，请检查用户名、密码或私钥' });
        break;
      case 'host_key_confirmation_required':
        setPendingTestHostKey({ hostname: hostname.trim(), port: Number(port), algorithm: result.algorithm, fingerprint: result.fingerprint });
        setConnectionTestMessage({ kind: 'warning', text: '首次连接。请先通过可信渠道核对指纹；确认前不会发送登录凭据' });
        break;
      case 'host_key_changed':
        setPendingTestHostKey({ hostname: hostname.trim(), port: Number(port), algorithm: result.algorithm, fingerprint: result.fingerprint, previousFingerprint: result.previousFingerprint });
        setConnectionTestMessage({ kind: 'warning', text: '本次测试观察到的主机密钥与刚才确认的不同，登录凭据尚未发送' });
        break;
    }
  };

  const performDraftTest = async () => {
    const result = await invoke<ConnectionTestResult>('test_connection_draft', { testId, draft: buildDraft() });
    showDraftTestResult(result);
  };

  const testDraftConnection = async () => {
    if (testBlockReason) {
      setConnectionTestMessage({ kind: 'error', text: testBlockReason });
      return;
    }
    setTestingConnection(true);
    setPendingTestHostKey(null);
    setConnectionTestMessage({ kind: 'warning', text: '正在测试 SSH 连接…' });
    try {
      await performDraftTest();
    } catch (testError) {
      setConnectionTestMessage({ kind: 'error', text: `SSH 连接测试失败：${String(testError)}` });
    } finally {
      setTestingConnection(false);
    }
  };

  const confirmTestHostKey = async () => {
    if (!pendingTestHostKey) return;
    if (pendingTestHostKey.hostname !== hostname.trim() || pendingTestHostKey.port !== Number(port)) {
      setPendingTestHostKey(null);
      setConnectionTestMessage({ kind: 'error', text: '主机地址或端口已变化，请重新测试并核对指纹' });
      return;
    }
    setTestingConnection(true);
    try {
      await invoke('confirm_connection_test_host_key', {
        testId,
        hostname: pendingTestHostKey.hostname,
        port: pendingTestHostKey.port,
        algorithm: pendingTestHostKey.algorithm,
        fingerprint: pendingTestHostKey.fingerprint,
      });
      setPendingTestHostKey(null);
      setConnectionTestMessage({ kind: 'warning', text: '正在使用已确认的主机密钥重新测试…' });
      await performDraftTest();
    } catch (confirmationError) {
      setConnectionTestMessage({ kind: 'error', text: `主机密钥确认失败：${String(confirmationError)}` });
    } finally {
      setTestingConnection(false);
    }
  };

  const choosePrivateKey = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      setAuthSecret(await file.text());
      setError('');
    } catch (readError) {
      setError('无法读取私钥文件：' + String(readError));
    }
  };

  return <dialog ref={dialogRef} className="connection-dialog connection-form-dialog" aria-labelledby="connection-dialog-title" onClose={onClose}>
    <form noValidate onSubmit={handleSubmit}>
      <div className="dialog-heading"><h2 id="connection-dialog-title">{connection ? t("编辑连接") : t("新建连接")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={onClose}><X size={17} /></button></div>
      <div className="form-grid connection-form-grid">
        <label className="form-field"><span>{t("连接名称")}</span><input required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label className="form-field"><span>{t("分组")}</span><select value={groupId} onChange={(event) => setGroupId(event.target.value)}><option value="">{t("未分组")}</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
        <label className="form-field connection-host-field"><span>{t("主机地址")}</span><input required maxLength={253} value={hostname} onChange={(event) => { setHostname(event.target.value); setPendingTestHostKey(null); setConnectionTestMessage(null); }} autoCapitalize="none" /></label>
        <label className="form-field connection-port-field"><span>{t("端口")}</span><input required type="text" inputMode="numeric" maxLength={5} value={port} onChange={(event) => { setPort(event.target.value); setPendingTestHostKey(null); setConnectionTestMessage(null); }} /></label>
        <label className="form-field"><span>{t("用户名")}</span><input required maxLength={255} value={username} onChange={(event) => setUsername(event.target.value)} autoCapitalize="none" /></label>
        <label className="form-field"><span>{t("认证方式")}</span><select value={authKind} onChange={(event) => { setAuthKind(event.target.value as AuthKind); setAuthSecret(''); setPassphrase(''); }}><option value="password">{t("密码")}</option><option value="private_key">{t("SSH 私钥")}</option></select></label>
      </div>
      {authKind === 'password' ? <label className="form-field"><span>{t("密码")}{connection ? t("（留空表示不更改）") : ''}</span><input type="password" autoComplete="new-password" value={authSecret} onChange={(event) => setAuthSecret(event.target.value)} required={!connection || needsSecret} /></label> : <>
        <label className="form-field"><span>{t("OpenSSH 私钥文件")}{connection ? t("（留空表示不更改）") : ''}</span><input key={authKind} ref={fileInputRef} type="file" accept=".pem,.key,id_rsa,id_ed25519,id_ecdsa" onChange={(event) => void choosePrivateKey(event)} required={!connection || needsSecret} /><small className="field-status">{authSecret ? t("已读取私钥文件，保存后内容只写入 Windows 凭据管理器") : connection ? t("不读取或显示已保存的私钥") : t("支持常见 OpenSSH 私钥格式")}</small></label>
        <label className="form-field"><span>{t("私钥口令")}</span><input type="password" autoComplete="new-password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} /></label>
      </>}
      <div className="form-grid connection-advanced">
        <label className="form-field"><span>{t("连接超时（秒）")}</span><input required type="number" min="1" max="120" value={connectTimeoutSecs} onChange={(event) => setConnectTimeoutSecs(event.target.value)} /></label>
        <label className="setting-row form-checkbox"><span>{t("断线后自动重连")}</span><input type="checkbox" checked={autoReconnect} onChange={(event) => setAutoReconnect(event.target.checked)} /></label>
      </div>
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {!connection && connectionTestMessage && <div className={`connection-test-status ${connectionTestMessage.kind}`} role={connectionTestMessage.kind === 'error' ? 'alert' : 'status'}>
        <p>{t(connectionTestMessage.text)}</p>
        {pendingTestHostKey && <>
          {pendingTestHostKey.previousFingerprint && <div><strong>{t("上次确认的指纹")}</strong><code>{pendingTestHostKey.previousFingerprint}</code></div>}
          <div><strong>{pendingTestHostKey.previousFingerprint ? t("当前指纹") : t("服务器指纹")} · {pendingTestHostKey.algorithm}</strong><code>{pendingTestHostKey.fingerprint}</code></div>
          <button type="button" className="secondary-button" disabled={testingConnection} onClick={() => void confirmTestHostKey()}>
            {testingConnection ? t("正在确认…") : pendingTestHostKey.previousFingerprint ? t("核对新指纹并继续测试") : t("核对指纹并继续测试")}
          </button>
        </>}
      </div>}
      {!isTauri() && <p className="dialog-note">{t("连接配置只能在 LiteShell 桌面应用中保存。")}</p>}
      {saveAttempted && saveValidationReason && <p className="connection-save-hint" role="alert">{t(saveValidationReason)}</p>}
      <div className="dialog-actions">
        {!connection && <button type="button" className="secondary-button" disabled={Boolean(testBlockReason) || testingConnection || saving} title={t(testBlockReason || '使用当前表单信息测试 SSH 登录')} onClick={() => void testDraftConnection()}>{testingConnection ? t("正在测试…") : t("测试连接")}</button>}
        <span className="statusbar-spacer" />
        <button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={!isTauri() || saving || testingConnection}>{saving ? t("正在保存…") : connection ? t("保存更改") : t("保存连接")}</button>
      </div>
    </form>
  </dialog>;
}

function GroupDialog({ group, onClose, onSaved }: {
  group: ConnectionGroup | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(group?.name ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector<HTMLInputElement>('input')?.focus());
  }, []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTauri()) {
      setError('请在 LiteShell 桌面应用中管理分组');
      return;
    }
    setSaving(true);
    setError('');
    try {
      if (group) await invoke('rename_group', { groupId: group.id, name });
      else await invoke('create_group', { name });
      onSaved();
    } catch (saveError) {
      setError(String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!group || !window.confirm(t("分组删除确认").replace("{name}", group.name).replace("{count}", String(group.connectionCount)))) return;
    setSaving(true);
    setError('');
    try {
      await invoke('delete_group', { groupId: group.id });
      onSaved();
    } catch (deleteError) {
      setError(String(deleteError));
    } finally {
      setSaving(false);
    }
  };

  return <dialog ref={dialogRef} className="connection-dialog" aria-labelledby="group-dialog-title" onClose={onClose}>
    <form onSubmit={save}>
      <div className="dialog-heading"><h2 id="group-dialog-title">{group ? t("管理分组") : t("新建分组")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={onClose}><X size={17} /></button></div>
      <label className="form-field"><span>{t("分组名称")}</span><input required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} /></label>
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中管理分组。")}</p>}
      <div className="dialog-actions group-dialog-actions">{group && <button type="button" className="danger-button" disabled={saving || !isTauri()} onClick={() => void remove()}>{t("删除分组")}</button>}<span className="statusbar-spacer" /><button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button><button type="submit" className="primary-button" disabled={saving || !isTauri() || !name.trim()}>{saving ? t("正在保存…") : t("保存")}</button></div>
    </form>
  </dialog>;
}

export default App;
