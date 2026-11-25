import { lazy, Suspense, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getAllWebviewWindows } from "@tauri-apps/api/webviewWindow";
import type { TerminalSessionResult } from "./features/terminal/TerminalSession";
import { shouldSampleSelectedHostMetrics, type MonitorSessionStatus } from "./features/monitor/monitorSampling";
import { MonitorNetworkTrend, MonitorTrend } from "./features/monitor/MonitorTrend";
import { CommandSnippetDialog } from "./features/terminal/CommandSnippetDialog";
import { CommandHistoryDialog } from "./features/terminal/CommandHistoryDialog";
import { SshConfigImportDialog } from "./features/connections/SshConfigImportDialog";
import { WorkspaceSwitcher, type SwitcherTarget } from "./features/connections/WorkspaceSwitcher";
import type { OpenSshConfigHost } from "./features/connections/openSshConfig";
import { RemoteDirectoryPane, type RemoteFileClipboard, type SftpHostKeyEvent } from "./features/sftp/RemoteDirectoryPane";
import { sftpSessionKeysForHostKeyConfirmation } from "./features/sftp/sftpHostKeyRefresh";
import { TransferQueuePane } from "./features/sftp/TransferQueuePane";
import { canCancelFileTransfer, canRetryFileTransfer, isFinishedFileTransfer, pendingTransfersForSession, type FileTransferQueueItem, type FileTransferRequest, type FileTransferResult, type FileTransferStreamMessage, type QueuedFileTransfer } from "./features/sftp/transferTypes";
import { ForwardPane, type PortForwardInfo } from "./features/forwarding/ForwardPane";
import { useSavedForwardRules, type PortForwardDraft } from "./features/forwarding/savedForwardRules";
import { defaultApplicationPreferences, resolveLoadedApplicationPreferences, type ApplicationPreferences } from "./lib/applicationPreferences";
import { isCompositionKey } from "./lib/keyboard";
import { LocaleContext, translateText, useLocaleText, type AppLocale } from "./lib/localization";
import { TooltipLayer } from "./components/TooltipLayer";
import { ApplicationInfoCard, type ApplicationInfo } from "./components/ApplicationInfoCard";
import { MessageDialogHost } from "./components/MessageDialogProvider";
import { useMessageDialogs } from "./components/messageDialogContext";
import { ToastViewport, type ToastNotice, type ToastNoticeInput } from "./components/ToastViewport";
import {
  Activity, Clock3, Copy, Eye, EyeOff, FileInput, Folder, FolderOpen, FolderPlus, History, Maximize2, Minimize2,
  Moon, MoreHorizontal, Pencil, Plus, RotateCcw, Search, Server,
  Settings2, ShieldCheck, SquareTerminal, Star, Sun, Trash2, X, Zap,
} from "lucide-react";

const terminalCopySuffixPattern = /(?:（副本(?:\s+(\d+))?）|\s+\(copy(?:\s+(\d+))?\)|\s*\((\d+)\))$/i;
const workspaceSidebarWidthStorageKey = "termarc.workspace-sidebar-width.v1";
const minWorkspaceSidebarWidth = 220;
const maxWorkspaceSidebarWidth = 420;
const compactWorkspaceQuery = "(width < 1160px)";
const emptySelectedRemotePaths: string[] = [];

function defaultWorkspaceSidebarWidth(viewportWidth: number) {
  if (viewportWidth <= 520) return 58;
  if (viewportWidth <= 760) return 222;
  return 300;
}

function clampWorkspaceSidebarWidth(width: number, viewportWidth: number) {
  const maxWidth = Math.max(minWorkspaceSidebarWidth, Math.min(maxWorkspaceSidebarWidth, viewportWidth - 300));
  return Math.round(Math.max(minWorkspaceSidebarWidth, Math.min(maxWidth, width)));
}

function readWorkspaceSidebarWidth() {
  try {
    const stored = window.localStorage.getItem(workspaceSidebarWidthStorageKey);
    if (stored === null) return null;
    const width = Number(stored);
    return Number.isFinite(width)
      ? Math.round(Math.max(minWorkspaceSidebarWidth, Math.min(maxWorkspaceSidebarWidth, width)))
      : null;
  } catch {
    return null;
  }
}

function persistWorkspaceSidebarWidth(width: number) {
  try {
    window.localStorage.setItem(workspaceSidebarWidthStorageKey, String(width));
  } catch {
    // 浏览器存储不可用时保留本次运行的宽度
  }
}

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
  cursorStyle: "block" | "underline" | "bar";
  cursorBlink: boolean;
  scrollbackLines: number;
};
type ConnectionPreferences = {
  defaultConnectTimeoutSecs: number;
  defaultAutoReconnect: boolean;
};
type PreferencesLoadStatus = "loading" | "ready" | "failed" | "retrying";
type MonitorPreferences = {
  refreshIntervalSecs: number;
  cpuAlertPercent: number;
  memoryAlertPercent: number;
  diskAlertPercent: number;
  historyRetentionDays: number;
};
type MonitorSample = {
  metrics: ServerMetrics;
  updatedAt: number;
  recentSamples?: { metrics: ServerMetrics; updatedAt: number }[];
};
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
type SessionOperationLogInput = {
  operation: string;
  detail?: string;
  status: "success" | "failure" | "cancelled" | "started";
};
type SessionOperationLogEntry = SessionOperationLogInput & {
  id: string;
  timestamp: number;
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
const workspacePaneLabels: Record<WorkspacePaneKey, UtilityPane> = {
  files: "文件",
  transfers: "传输",
  forwards: "转发",
  logs: "日志",
};
const defaultWorkspaceLayoutPreferences: WorkspaceLayoutPreferences = {
  filePaneSharePercent: 38,
  terminalExpanded: false,
  monitorOpen: true,
  activePane: "files",
};
const defaultTerminalPreferences: TerminalPreferences = {
  fontSize: 14,
  fontFamily: "cascadia_mono",
  theme: "light",
  cursorStyle: "block",
  cursorBlink: false,
  scrollbackLines: 10000,
};
const terminalFontFamilies: Record<TerminalPreferences["fontFamily"], { label: string; css: string }> = {
  cascadia_mono: { label: "Cascadia Mono", css: '"Cascadia Mono", Consolas, monospace' },
  consolas: { label: "Consolas", css: 'Consolas, "Cascadia Mono", monospace' },
  lucida_console: { label: "Lucida Console", css: '"Lucida Console", Consolas, monospace' },
};
const terminalScrollbackOptions = [1000, 5000, 10000, 20000];
function completeTerminalPreferences(preferences: Partial<TerminalPreferences>): TerminalPreferences {
  const requestedFontFamily = preferences.fontFamily;
  const requestedCursorStyle = preferences.cursorStyle;
  const requestedScrollbackLines = preferences.scrollbackLines;
  return {
    ...defaultTerminalPreferences,
    ...preferences,
    fontFamily: requestedFontFamily && Object.hasOwn(terminalFontFamilies, requestedFontFamily)
      ? requestedFontFamily
      : defaultTerminalPreferences.fontFamily,
    cursorStyle: requestedCursorStyle === "block" || requestedCursorStyle === "underline" || requestedCursorStyle === "bar"
      ? requestedCursorStyle
      : defaultTerminalPreferences.cursorStyle,
    cursorBlink: typeof preferences.cursorBlink === "boolean" ? preferences.cursorBlink : defaultTerminalPreferences.cursorBlink,
    scrollbackLines: requestedScrollbackLines !== undefined && terminalScrollbackOptions.includes(requestedScrollbackLines)
      ? requestedScrollbackLines
      : defaultTerminalPreferences.scrollbackLines,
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

function isDuplicateGroupNameError(error: unknown) {
  const message = String(error).toLowerCase();
  return message.includes("unique constraint failed") && message.includes("host_groups.name");
}

function App() {
  const { alert, confirm } = useMessageDialogs();
  const [hosts, setHosts] = useState<Connection[]>([]);
  const [groups, setGroups] = useState<ConnectionGroup[]>([]);
  const [storedWorkspaceLayout, setStoredWorkspaceLayout] = useState<WorkspaceLayoutPreferences | null>(null);
  const [workspaceLayoutEdits, setWorkspaceLayoutEdits] = useState<Partial<WorkspaceLayoutPreferences>>({});
  const workspaceLayout = useMemo(() => ({
    ...defaultWorkspaceLayoutPreferences,
    ...storedWorkspaceLayout,
    ...workspaceLayoutEdits,
  }), [storedWorkspaceLayout, workspaceLayoutEdits]);
  const { filePaneSharePercent: fileShare, terminalExpanded, monitorOpen } = workspaceLayout;
  const defaultActivePane = workspacePaneLabels[workspaceLayout.activePane];
  const setMonitorOpen = useCallback((open: boolean) => {
    setWorkspaceLayoutEdits((current) => current.monitorOpen === open ? current : { ...current, monitorOpen: open });
  }, []);
  const [activePaneBySession, setActivePaneBySession] = useState<Record<string, UtilityPane>>({});
  const [visitedFilePaneBySession, setVisitedFilePaneBySession] = useState<Record<string, boolean>>({});
  const [monitorReloadCount, setMonitorReloadCount] = useState(0);
  const [monitorSamples, setMonitorSamples] = useState<Record<string, MonitorSample>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspaceSidebarWidth, setWorkspaceSidebarWidth] = useState<number | null>(readWorkspaceSidebarWidth);
  const [compactSidebarViewport, setCompactSidebarViewport] = useState(() => window.matchMedia("(max-width: 520px)").matches);
  const [compactWorkspace, setCompactWorkspace] = useState(() => window.matchMedia(compactWorkspaceQuery).matches);
  const [compactMonitorOpen, setCompactMonitorOpen] = useState(false);
  const monitorToggleRef = useRef<HTMLButtonElement>(null);
  const [resizingWorkspaceSidebar, setResizingWorkspaceSidebar] = useState(false);
  const [appWindowMaximized, setAppWindowMaximized] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"preferences" | "application-info" | "mcp">("preferences");
  const [applicationInfo, setApplicationInfo] = useState<ApplicationInfo | null>(null);
  const [applicationInfoError, setApplicationInfoError] = useState("");
  const [applicationPreferences, setApplicationPreferences] = useState(defaultApplicationPreferences);
  const [appThemeTransitioning, setAppThemeTransitioning] = useState(false);
  const t = useCallback((text: string) => translateText(applicationPreferences.locale, text), [applicationPreferences.locale]);
  const [toastNotices, setToastNotices] = useState<ToastNotice[]>([]);
  const toastSequenceRef = useRef(0);
  const notifyToast = useCallback((notice: ToastNoticeInput) => {
    const id = toastSequenceRef.current + 1;
    toastSequenceRef.current = id;
    setToastNotices((current) => [{ ...notice, id }, ...current].slice(0, 3));
  }, []);
  const dismissToast = useCallback((id: number) => {
    setToastNotices((current) => current.filter((notice) => notice.id !== id));
  }, []);
  const [applicationPreferencesLoaded, setApplicationPreferencesLoaded] = useState(() => !isTauri());
  const [applicationPreferencesError, setApplicationPreferencesError] = useState("");
  const [terminalPreferences, setTerminalPreferences] = useState(defaultTerminalPreferences);
  const [terminalPreferencesLoaded, setTerminalPreferencesLoaded] = useState(() => !isTauri());
  const [terminalPreferencesDirty, setTerminalPreferencesDirty] = useState(false);
  const [terminalPreferencesError, setTerminalPreferencesError] = useState("");
  const pendingTerminalThemeSyncRef = useRef<{ from: TerminalPreferences["theme"]; to: TerminalPreferences["theme"] } | null>(null);
  const [connectionPreferences, setConnectionPreferences] = useState(defaultConnectionPreferences);
  const [connectionPreferencesDraft, setConnectionPreferencesDraft] = useState(String(defaultConnectionPreferences.defaultConnectTimeoutSecs));
  const [connectionAutoReconnectDraft, setConnectionAutoReconnectDraft] = useState(defaultConnectionPreferences.defaultAutoReconnect);
  const [connectionPreferencesLoadStatus, setConnectionPreferencesLoadStatus] = useState<PreferencesLoadStatus>(() => isTauri() ? "loading" : "ready");
  const [savingConnectionPreferences, setSavingConnectionPreferences] = useState(false);
  const [connectionPreferencesError, setConnectionPreferencesError] = useState("");
  const [monitorPreferences, setMonitorPreferences] = useState(defaultMonitorPreferences);
  const [monitorPreferencesDraft, setMonitorPreferencesDraft] = useState(defaultMonitorPreferences);
  const [mcpAccessSettings, setMcpAccessSettings] = useState<McpAccessSettings>({ enabled: false, hosts: [] });
  const [mcpAccessSettingsDraft, setMcpAccessSettingsDraft] = useState<McpAccessSettings>({ enabled: false, hosts: [] });
  const [monitorPreferencesLoadStatus, setMonitorPreferencesLoadStatus] = useState<PreferencesLoadStatus>(() => isTauri() ? "loading" : "ready");
  const [workspaceLayoutError, setWorkspaceLayoutError] = useState("");
  const [savingMonitorPreferences, setSavingMonitorPreferences] = useState(false);
  const [monitorPreferencesError, setMonitorPreferencesError] = useState("");
  const [monitorPreferencesSaved, setMonitorPreferencesSaved] = useState(false);
  const connectionPreferencesReady = connectionPreferencesLoadStatus === "ready";
  const monitorPreferencesReady = monitorPreferencesLoadStatus === "ready";
  const connectionPreferencesRetrying = connectionPreferencesLoadStatus === "retrying";
  const monitorPreferencesRetrying = monitorPreferencesLoadStatus === "retrying";
  const showConnectionPreferencesRetry = connectionPreferencesLoadStatus === "failed" || connectionPreferencesRetrying;
  const showMonitorPreferencesRetry = monitorPreferencesLoadStatus === "failed" || monitorPreferencesRetrying;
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
  const [mcpAuditExpanded, setMcpAuditExpanded] = useState(false);
  const [hostOperationLogs, setHostOperationLogs] = useState<Record<string, SessionOperationLogEntry[]>>({});
  const [mcpApprovalRequests, setMcpApprovalRequests] = useState<McpApprovalRequest[]>([]);
  const [mcpApprovalClock, setMcpApprovalClock] = useState<{ requestId: string; now: number } | null>(null);
  const [resolvingMcpApprovalId, setResolvingMcpApprovalId] = useState("");
  const [mcpApprovalError, setMcpApprovalError] = useState("");
  const [terminalSessions, setTerminalSessions] = useState<TerminalSessionEntry[]>([]);
  const [sessionContextMenu, setSessionContextMenu] = useState<{ clientKey: string; x: number; y: number } | null>(null);
  const [sftpReloadCountsBySession, setSftpReloadCountsBySession] = useState<Record<string, number>>({});
  const [sftpConnectionContextVersionsByHost, setSftpConnectionContextVersionsByHost] = useState<Record<string, number>>({});
  const [selectedRemotePathsBySession, setSelectedRemotePathsBySession] = useState<Record<string, string[]>>({});
  const [remoteFileClipboardsBySession, setRemoteFileClipboardsBySession] = useState<Record<string, RemoteFileClipboard | null>>({});
  const [fileTransfers, setFileTransfers] = useState<QueuedFileTransfer[]>([]);
  const [portForwards, setPortForwards] = useState<PortForwardInfo[]>([]);
  const { savedRules: savedForwardRules, saveRule: saveForwardRule, removeRule: removeForwardRule } = useSavedForwardRules();
  const forwardListRevisionRef = useRef(0);
  const [forwardListFailure, setForwardListFailure] = useState<{ sessionKey: string; message: string } | null>(null);
  const [startingLocalForwardBySession, setStartingLocalForwardBySession] = useState<Record<string, boolean>>({});
  const [localForwardFeedbackBySession, setLocalForwardFeedbackBySession] = useState<Record<string, { error: string; message: string }>>({});
  const [activeTerminalKey, setActiveTerminalKey] = useState("");
  const [terminalFocusRequest, setTerminalFocusRequest] = useState({ clientKey: "", requestId: 0 });
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
  const sessionTabsRef = useRef<HTMLDivElement>(null);
  const [terminalSearchRequest, setTerminalSearchRequest] = useState<{ clientKey: string; requestId: number }>({ clientKey: "", requestId: 0 });
  const [terminalSearchOpenByClient, setTerminalSearchOpenByClient] = useState<Record<string, boolean>>({});
  const [terminalTextInsertRequest, setTerminalTextInsertRequest] = useState<TerminalTextInsertRequest | null>(null);
  const [terminalCommandHistory, setTerminalCommandHistory] = useState<Record<string, string[]>>({});
  const [commandHistoryDialogOpen, setCommandHistoryDialogOpen] = useState(false);
  const [commandSnippetDialogOpen, setCommandSnippetDialogOpen] = useState(false);
  const [commandSnippetCloseRequest, setCommandSnippetCloseRequest] = useState(0);
  const closeCommandSnippetDialog = useCallback(() => setCommandSnippetDialogOpen(false), []);
  const closeCommandHistoryDialog = useCallback(() => setCommandHistoryDialogOpen(false), []);
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);
  const [workspaceSwitcherOpen, setWorkspaceSwitcherOpen] = useState(false);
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
  const [search, setSearch] = useState("");
  const [collapsedConnectionGroupIds, setCollapsedConnectionGroupIds] = useState<Set<string>>(() => new Set());
  const [reloadCount, setReloadCount] = useState(0);
  const [connectionListRetryCount, setConnectionListRetryCount] = useState(0);
  const [loadingConnections, setLoadingConnections] = useState(() => isTauri());
  const [connectionError, setConnectionError] = useState("");
  const advanceSftpConnectionContextVersion = useCallback((hostId: string) => {
    setSftpConnectionContextVersionsByHost((versions) => ({
      ...versions,
      [hostId]: (versions[hostId] ?? 0) + 1,
    }));
  }, []);
  const terminalSessionsRef = useRef(terminalSessions);
  const fileTransfersRef = useRef(fileTransfers);
  const activeTerminalKeyRef = useRef(activeTerminalKey);
  const updateTerminalSessions = useCallback((update: (sessions: TerminalSessionEntry[]) => TerminalSessionEntry[]) => {
    const next = update(terminalSessionsRef.current);
    terminalSessionsRef.current = next;
    setTerminalSessions(next);
  }, []);
  const updateFileTransfers = useCallback((update: (items: QueuedFileTransfer[]) => QueuedFileTransfer[]) => {
    const next = update(fileTransfersRef.current);
    fileTransfersRef.current = next;
    setFileTransfers(next);
  }, []);
  useLayoutEffect(() => {
    activeTerminalKeyRef.current = activeTerminalKey;
  }, [activeTerminalKey]);
  useLayoutEffect(() => {
    const splash = document.getElementById("boot-splash");
    if (!splash) return;

    const isEnglish = applicationPreferences.locale === "en_us";
    splash.setAttribute("aria-label", isEnglish ? "LiteShell is starting" : "LiteShell 正在启动");
    const status = splash.querySelector<HTMLElement>(".boot-splash-status");
    if (status) status.textContent = isEnglish ? "Starting…" : "正在启动…";
    splash.classList.toggle("boot-splash--dark", applicationPreferences.theme === "dark");

    if (!(applicationPreferencesLoaded || applicationPreferencesError) || loadingConnections) return;

    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const minimumDisplayMs = prefersReducedMotion ? 0 : 650;
    let removalTimer: number | undefined;
    const dismissalTimer = window.setTimeout(() => {
      splash.classList.add("boot-splash--exiting");
      removalTimer = window.setTimeout(() => splash.remove(), prefersReducedMotion ? 0 : 200);
    }, Math.max(0, minimumDisplayMs - performance.now()));
    return () => {
      window.clearTimeout(dismissalTimer);
      if (removalTimer !== undefined) window.clearTimeout(removalTimer);
    };
  }, [applicationPreferences.locale, applicationPreferences.theme, applicationPreferencesLoaded, applicationPreferencesError, loadingConnections]);
  const [connectionActionMessage, setConnectionActionMessage] = useState<{ hostId: string; message: string; operation?: "favorite" | "delete" } | null>(null);
  const [hostKeyPrompt, setHostKeyPrompt] = useState<HostKeyPrompt | null>(null);
  const [confirmingHostKey, setConfirmingHostKey] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const workspaceSwitcherButtonRef = useRef<HTMLButtonElement>(null);
  const restoreConnectionFocusAfterCloseRef = useRef(false);
  const workspaceSidebarRef = useRef<HTMLElement>(null);
  const workspaceSidebarResizeStartRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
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
  const activeFileTransferRef = useRef<{ id: string } | null>(null);
  const fileTransferQueuePausedRef = useRef(false);
  const fileTransferPausedForRef = useRef<string | null>(null);
  const retryingFileTransfersRef = useRef(new Set<string>());
  const fileTransferSpeedSamplesRef = useRef(new Map<string, { bytes: number; sampledAt: number; bytesPerSecond: number | null }>());
  const applicationPreferencesDirtyRef = useRef(false);
  const applicationPreferencesSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const workspaceLayoutSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingApplicationThemeRef = useRef<ApplicationPreferences["theme"] | null>(null);
  const terminalPreferencesDirtyRef = useRef(false);
  const applicationThemeTransitionTimerRef = useRef<number | null>(null);
  const transitionApplicationTheme = useCallback((theme: ApplicationPreferences["theme"]) => {
    const previousTheme = applicationPreferences.theme;
    if (theme === previousTheme) return;
    applicationPreferencesDirtyRef.current = true;
    if (!applicationPreferencesLoaded) pendingApplicationThemeRef.current = theme;

    if (applicationThemeTransitionTimerRef.current !== null) {
      window.clearTimeout(applicationThemeTransitionTimerRef.current);
      applicationThemeTransitionTimerRef.current = null;
    }
    setAppThemeTransitioning(true);
    setApplicationPreferencesError("");
    setApplicationPreferences((current) => ({ ...current, theme }));
    if (terminalPreferencesLoaded) {
      // 终端配色与旧应用主题一致时才跟随，保留单独设置的配色
      if (terminalPreferences.theme === previousTheme) {
        terminalPreferencesDirtyRef.current = true;
        setTerminalPreferences((current) => ({ ...current, theme }));
      }
    } else {
      const pending = pendingTerminalThemeSyncRef.current;
      const from = pending?.from ?? previousTheme;
      pendingTerminalThemeSyncRef.current = from === theme ? null : { from, to: theme };
    }
    const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    applicationThemeTransitionTimerRef.current = window.setTimeout(() => {
      applicationThemeTransitionTimerRef.current = null;
      setAppThemeTransitioning(false);
    }, prefersReducedMotion ? 50 : 220);
  }, [applicationPreferences.theme, applicationPreferencesLoaded, terminalPreferences.theme, terminalPreferencesLoaded]);
  useEffect(() => () => {
    if (applicationThemeTransitionTimerRef.current !== null) window.clearTimeout(applicationThemeTransitionTimerRef.current);
  }, []);
  const terminalPreferencesSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const applyLoadedTerminalPreferences = useCallback((preferences: Partial<TerminalPreferences>) => {
    const nextPreferences = completeTerminalPreferences(preferences);
    const pendingThemeSync = pendingTerminalThemeSyncRef.current;
    pendingTerminalThemeSyncRef.current = null;
    if (pendingThemeSync && nextPreferences.theme === pendingThemeSync.from) {
      nextPreferences.theme = pendingThemeSync.to;
      terminalPreferencesDirtyRef.current = pendingThemeSync.from !== pendingThemeSync.to;
    }
    setTerminalPreferences(nextPreferences);
    setTerminalPreferencesLoaded(true);
  }, []);
  const runFileTransferQueueRef = useRef<() => void>(() => {});
  const activeTerminal = sessionPickerOpen ? undefined : terminalSessions.find((session) => session.clientKey === activeTerminalKey);
  const activePane = activeTerminalKey ? activePaneBySession[activeTerminalKey] ?? defaultActivePane : defaultActivePane;
  const appendHostOperationLog = useCallback((hostId: string, entry: SessionOperationLogInput) => {
    setHostOperationLogs((current) => ({
      ...current,
      [hostId]: [{ ...entry, id: crypto.randomUUID(), timestamp: Date.now() }, ...(current[hostId] ?? [])].slice(0, 200),
    }));
  }, []);
  const updateForwardFeedback = useCallback((sessionKey: string, changes: Partial<{ error: string; message: string }>) => {
    if (!sessionKey) return;
    setLocalForwardFeedbackBySession((current) => ({
      ...current,
      [sessionKey]: { error: current[sessionKey]?.error ?? "", message: current[sessionKey]?.message ?? "", ...changes },
    }));
  }, []);
  const selectedHost = hosts.find((host) => host.id === activeTerminal?.host.id) ?? activeTerminal?.host;
  const selectedHostMonitorCacheKey = selectedHost ? getMonitorCacheKey(selectedHost) : "";
  const selectedHostMonitorSample = selectedHostMonitorCacheKey ? monitorSamples[selectedHostMonitorCacheKey] ?? null : null;
  const showSessionPicker = sessionPickerOpen || terminalSessions.length === 0;
  const showSessionBar = terminalSessions.length > 0 || settingsOpen;
  const workbenchRows = settingsOpen
    ? "38px minmax(0, 1fr)"
    : showSessionBar
    ? terminalExpanded || showSessionPicker
      ? "38px minmax(0, 1fr)"
      : `38px minmax(140px, 1fr) 5px minmax(180px, ${fileShare}%)`
    : "minmax(0, 1fr)";
  const selectedHostConnectionKey = activeTerminal?.status === "connected" ? activeTerminal.clientKey : null;
  const selectedHostConnected = Boolean(selectedHostConnectionKey);
  const hasActiveServer = !showSessionPicker && Boolean(activeTerminal && selectedHost);
  const workspaceToolsVisible = hasActiveServer && !terminalExpanded && !settingsOpen;
  const commandSnippetsVisible = hasActiveServer && selectedHostConnected && !settingsOpen;
  const showMonitor = hasActiveServer && !settingsOpen && (compactWorkspace ? compactMonitorOpen : monitorOpen);
  const monitorToggleLabel = t(showMonitor ? "隐藏服务器状态" : "显示服务器状态");
  const setMonitorDetailsOpen = (open: boolean) => {
    if (compactWorkspace) setCompactMonitorOpen(open);
    else setMonitorOpen(open);
  };
  const showConnectionPicker = showSessionPicker || !selectedHost || !activeTerminal;
  const showWorkspaceSidebar = settingsOpen || showConnectionPicker || showMonitor;
  const maxResizableSidebarWidth = Math.max(minWorkspaceSidebarWidth, Math.min(maxWorkspaceSidebarWidth, window.innerWidth - 300));
  const effectiveWorkspaceSidebarWidth = workspaceSidebarWidth === null
    ? defaultWorkspaceSidebarWidth(window.innerWidth)
    : clampWorkspaceSidebarWidth(workspaceSidebarWidth, window.innerWidth);
  const appShellStyle = workspaceSidebarWidth !== null && !compactSidebarViewport
    ? { "--workspace-sidebar-width": `${effectiveWorkspaceSidebarWidth}px` } as CSSProperties
    : undefined;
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
  const searchTerm = search.trim().toLowerCase();
  const filteredHosts = useMemo(() => {
    if (!searchTerm) return hosts;
    return hosts.filter((host) => [host.name, host.hostname, host.username, host.groupName]
      .some((field) => field?.toLowerCase().includes(searchTerm)));
  }, [hosts, searchTerm]);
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

  const onSftpHostKeyRequired = useCallback((sessionClientKey: string, result: SftpHostKeyEvent) => {
    const host = terminalSessions.find((session) => session.clientKey === sessionClientKey)?.host;
    if (!host) return;
    queueHostKeyPrompt({
      hostId: host.id,
      hostName: host.name,
      algorithm: result.algorithm,
      fingerprint: result.fingerprint,
      ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
      origin: "sftp",
      sessionClientKey,
    });
  }, [queueHostKeyPrompt, terminalSessions]);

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
    setMonitorSamples((current) => ({
      ...current,
      [cacheKey]: {
        ...sample,
        recentSamples: [
          ...(current[cacheKey]?.recentSamples ?? [])
            .filter((point) => point.updatedAt > sample.updatedAt - 60_000 && point.updatedAt < sample.updatedAt)
            .slice(-119),
          { metrics: sample.metrics, updatedAt: sample.updatedAt },
        ],
      },
    }));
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
      applyLoadedTerminalPreferences(preferences);
    } catch (error) {
      setTerminalPreferencesError(`读取终端显示偏好失败：${String(error)}`);
    }
  }, [applyLoadedTerminalPreferences]);

  const applyLoadedApplicationPreferences = useCallback((preferences: Partial<ApplicationPreferences>) => {
    setApplicationPreferences(resolveLoadedApplicationPreferences(preferences, pendingApplicationThemeRef.current));
    pendingApplicationThemeRef.current = null;
    setApplicationPreferencesLoaded(true);
    setApplicationPreferencesError("");
  }, []);
  const loadApplicationPreferences = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const preferences = await invoke<Partial<ApplicationPreferences>>("get_application_preferences");
      applyLoadedApplicationPreferences(preferences);
    } catch (error) {
      setApplicationPreferencesError(`读取应用设置失败：${String(error)}`);
    }
  }, [applyLoadedApplicationPreferences]);

  const updateFileTransfer = useCallback((id: string, changes: Partial<FileTransferQueueItem>) => {
    updateFileTransfers((items) => items.map((item) => item.id === id ? { ...item, ...changes } : item));
  }, [updateFileTransfers]);
  const recordFileTransferResult = useCallback((item: QueuedFileTransfer, status: SessionOperationLogInput["status"]) => {
    appendHostOperationLog(item.request.connectionId, {
      operation: item.direction === "upload" ? "上传文件" : item.direction === "download" ? "下载文件" : "远程复制文件",
      detail: item.fileName,
      status,
    });
  }, [appendHostOperationLog]);

  const continuePausedFileTransferQueue = useCallback((transferId: string, resolution?: {
    status: "cancelled" | "failed";
    error: string;
  }) => {
    if (resolution) {
      fileTransferQueueRef.current = fileTransferQueueRef.current.filter((item) => item.id !== transferId);
      retryingFileTransfersRef.current.delete(transferId);
      updateFileTransfer(transferId, resolution);
      const task = fileTransfers.find((item) => item.id === transferId);
      if (task) recordFileTransferResult(task, resolution.status === "cancelled" ? "cancelled" : "failure");
      removeQueuedHostKeyPrompt(transferId);
    }
    if (fileTransferPausedForRef.current !== transferId) return;
    fileTransferPausedForRef.current = null;
    fileTransferQueuePausedRef.current = false;
    window.setTimeout(() => runFileTransferQueueRef.current(), 0);
  }, [fileTransfers, recordFileTransferResult, removeQueuedHostKeyPrompt, updateFileTransfer]);

  const runFileTransferQueue = useCallback(() => {
    if (fileTransferQueueRunningRef.current || fileTransferQueuePausedRef.current) return;
    fileTransferQueueRunningRef.current = true;
    void (async () => {
      const changedRemoteHosts = new Set<string>();
      let directoryRefreshTimer: number | undefined;
      const refreshChangedDirectories = () => {
        window.clearTimeout(directoryRefreshTimer);
        directoryRefreshTimer = undefined;
        if (changedRemoteHosts.size === 0) return;
        const sessionKeys = terminalSessionsRef.current
          .filter((session) => session.status === "connected" && changedRemoteHosts.has(session.host.id))
          .map((session) => session.clientKey);
        changedRemoteHosts.clear();
        if (sessionKeys.length === 0) return;
        setSftpReloadCountsBySession((counts) => {
          const next = { ...counts };
          for (const sessionKey of sessionKeys) next[sessionKey] = (next[sessionKey] ?? 0) + 1;
          return next;
        });
        setSelectedRemotePathsBySession((current) => {
          const next = { ...current };
          for (const sessionKey of sessionKeys) delete next[sessionKey];
          return next;
        });
      };
      let completedTransferCount = 0;
      const failedTransferNames: string[] = [];
      while (fileTransferQueueRef.current.length > 0 && !fileTransferQueuePausedRef.current) {
        const task = fileTransferQueueRef.current.shift();
        if (!task) continue;
        const attempt = { id: task.id };
        activeFileTransferRef.current = attempt;
        const markTransferFailed = (error: string, retryable?: boolean) => {
          failedTransferNames.push(task.fileName);
          recordFileTransferResult(task, "failure");
          updateFileTransfer(task.id, {
            status: "failed",
            error,
            ...(retryable === undefined ? {} : { retryable }),
          });
        };
        updateFileTransfer(task.id, { status: "running", error: "", speedBytesPerSecond: null });
        fileTransferSpeedSamplesRef.current.set(task.id, { bytes: 0, sampledAt: performance.now(), bytesPerSecond: null });
        let waitingForHostKey = false;
        try {
          const progressChannel = new Channel<FileTransferStreamMessage>();
          progressChannel.onmessage = (message) => {
            if (message.type === "progress" && activeFileTransferRef.current === attempt) {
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
          activeFileTransferRef.current = null;
          switch (result.status) {
            case "completed":
              completedTransferCount += 1;
              recordFileTransferResult(task, "success");
              updateFileTransfer(task.id, { status: "completed", error: "" });
              if (task.direction !== "download") {
                changedRemoteHosts.add(task.request.connectionId);
                // 合并接连完成的远程写入，刷新同一服务器的文件标签
                window.clearTimeout(directoryRefreshTimer);
                directoryRefreshTimer = window.setTimeout(refreshChangedDirectories, 250);
              }
              break;
            case "cancelled":
              recordFileTransferResult(task, "cancelled");
              updateFileTransfer(task.id, { status: "cancelled", error: "" });
              break;
            case "authentication_rejected":
              markTransferFailed("SSH 服务器拒绝了此认证方式或凭据");
              break;
            case "destination_exists":
              if (task.direction === "remote_copy" && !task.request.overwrite) {
                if (await confirm({ title: t("确认覆盖"), message: `${t("目标文件已存在，确认覆盖吗？")}\n${JSON.stringify(result.path)}`, kind: "warning" })) {
                  fileTransferQueueRef.current.unshift({ ...task, request: { ...task.request, overwrite: true } });
                  updateFileTransfer(task.id, { status: "queued", error: "" });
                } else {
                  recordFileTransferResult(task, "cancelled");
                  updateFileTransfer(task.id, { status: "cancelled", error: "已取消覆盖" });
                }
              } else {
                markTransferFailed(`目标文件已存在，请刷新目录并重新确认覆盖：${result.path}`, false);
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
                sessionClientKey: task.sessionKey,
                transferId: task.id,
              });
              break;
            default:
              markTransferFailed("服务器返回了未知的传输状态");
          }
        } catch (error) {
          markTransferFailed(String(error));
        } finally {
          activeFileTransferRef.current = null;
          fileTransferSpeedSamplesRef.current.delete(task.id);
          if (!waitingForHostKey) updateFileTransfer(task.id, { speedBytesPerSecond: null });
          if (!waitingForHostKey) retryingFileTransfersRef.current.delete(task.id);
        }
      }
      refreshChangedDirectories();
      if (failedTransferNames.length > 0) {
        const failedCount = failedTransferNames.length;
        const message = completedTransferCount > 0
          ? t("已完成 {completed} 个文件，{failed} 个失败。详情请查看传输队列。")
            .replace("{completed}", String(completedTransferCount))
            .replace("{failed}", String(failedCount))
          : failedCount === 1
            ? t("失败文件：{name}。详情请查看传输队列。").replace("{name}", failedTransferNames[0] ?? "")
            : t("{count} 个文件传输失败，详情请查看传输队列。")
              .replace("{count}", String(failedCount));
        notifyToast({
          kind: "error",
          title: t(completedTransferCount > 0 ? "部分文件传输失败" : "文件传输失败"),
          message,
        });
      } else if (completedTransferCount > 0 && !fileTransferQueuePausedRef.current && fileTransferQueueRef.current.length === 0) {
        notifyToast({
          kind: "success",
          title: t("文件传输完成"),
          message: completedTransferCount === 1
            ? t("一个文件已传输完成")
            : t("{count} 个文件已传输完成").replace("{count}", String(completedTransferCount)),
        });
      }
      fileTransferQueueRunningRef.current = false;
    })();
  }, [confirm, notifyToast, queueHostKeyPrompt, recordFileTransferResult, t, updateFileTransfer]);
  useEffect(() => {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let syncTimer: ReturnType<typeof setTimeout> | undefined;
    const syncMaximizedState = () => {
      void appWindow.isMaximized()
        .then((maximized) => { if (!disposed) setAppWindowMaximized(maximized); })
        .catch(() => undefined);
    };
    const scheduleMaximizedStateSync = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(syncMaximizedState, 80);
    };
    syncMaximizedState();
    void appWindow.onResized(scheduleMaximizedStateSync).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      if (syncTimer) clearTimeout(syncTimer);
      unlisten?.();
    };
  }, []);
  useEffect(() => {
    const compactSidebar = window.matchMedia("(max-width: 520px)");
    const compactWorkbench = window.matchMedia(compactWorkspaceQuery);
    const syncCompactSidebar = () => setCompactSidebarViewport(compactSidebar.matches);
    const syncCompactWorkspace = () => {
      setCompactWorkspace(compactWorkbench.matches);
      if (!compactWorkbench.matches) setCompactMonitorOpen(false);
    };
    compactSidebar.addEventListener("change", syncCompactSidebar);
    compactWorkbench.addEventListener("change", syncCompactWorkspace);
    return () => {
      compactSidebar.removeEventListener("change", syncCompactSidebar);
      compactWorkbench.removeEventListener("change", syncCompactWorkspace);
    };
  }, []);
  useEffect(() => {
    runFileTransferQueueRef.current = runFileTransferQueue;
  }, [runFileTransferQueue]);

  const enqueueFileTransfer = useCallback((session: TerminalSessionEntry, direction: FileTransferRequest["direction"], selection: {
    localPath?: string;
    sourceRemotePath?: string;
    remotePath: string;
    fileName: string;
    overwrite: boolean;
  }) => {
    if (!isTauri()) return;
    const current = terminalSessionsRef.current.find((item) => item.clientKey === session.clientKey);
    if (!current) return;
    if (current.status !== "connected" || current.sessionId !== session.sessionId) {
      notifyToast({
        kind: "error",
        title: t("文件传输失败"),
        message: t("终端会话已变化，请重新选择要传输的文件。"),
      });
      return;
    }
    const host = current.host;
    const id = crypto.randomUUID();
    const request: FileTransferRequest = {
      transferId: id,
      connectionId: host.id,
      sessionId: session.sessionId,
      direction,
      ...(selection.localPath === undefined ? {} : { localPath: selection.localPath }),
      ...(selection.sourceRemotePath === undefined ? {} : { sourceRemotePath: selection.sourceRemotePath }),
      remotePath: selection.remotePath,
      overwrite: selection.overwrite,
    };
    const item: QueuedFileTransfer = {
      id,
      sessionKey: session.clientKey,
      direction,
      hostName: host.name,
      fileName: selection.fileName,
      status: "queued",
      transferredBytes: 0,
      totalBytes: null,
      error: "",
      request,
    };
    fileTransferQueueRef.current.push(item);
    updateFileTransfers((items) => [...items, item]);
    recordFileTransferResult(item, "started");
    setActivePaneBySession((current) => ({ ...current, [session.clientKey]: "传输" }));
    runFileTransferQueueRef.current();
  }, [notifyToast, recordFileTransferResult, t, updateFileTransfers]);

  const cancelFileTransfer = useCallback((id: string) => {
    const task = fileTransfersRef.current.find((item) => item.id === id);
    if (!task || !canCancelFileTransfer(task.status)) return;
    if (task.status === "queued") {
      if (fileTransferPausedForRef.current === id) {
        continuePausedFileTransferQueue(id, { status: "cancelled", error: "传输已取消" });
      } else {
        fileTransferQueueRef.current = fileTransferQueueRef.current.filter((item) => item.id !== id);
        retryingFileTransfersRef.current.delete(id);
        updateFileTransfer(id, { status: "cancelled" });
        recordFileTransferResult(task, "cancelled");
      }
      return;
    }
    const attempt = activeFileTransferRef.current;
    if (attempt?.id !== id) return;
    updateFileTransfer(id, { status: "cancelling", error: "" });
    const updateCancellationError = (error: string) => {
      if (activeFileTransferRef.current !== attempt) return;
      updateFileTransfer(id, { status: "running", error });
    };
    void invoke<boolean>("cancel_file_transfer", { transferId: id })
      .then((accepted) => {
        if (!accepted) updateCancellationError("传输已进入文件保存阶段或已经结束，当前无法取消");
      })
      .catch((error: unknown) => updateCancellationError(`取消传输失败：${String(error)}`));
  }, [continuePausedFileTransferQueue, recordFileTransferResult, updateFileTransfer]);

  const retryFileTransfer = useCallback((id: string) => {
    const task = fileTransfers.find((item) => item.id === id);
    if (!task || !canRetryFileTransfer(task.status, task.retryable !== false, retryingFileTransfersRef.current.has(id))) return;
    const session = terminalSessionsRef.current.find((item) =>
      item.clientKey === task.sessionKey && item.host.id === task.request.connectionId);
    if (!session || session.status !== "connected" || !session.sessionId) {
      notifyToast({
        kind: "error",
        title: t("无法重试文件传输"),
        message: t("请先重新连接服务器后再重试"),
      });
      return;
    }
    retryingFileTransfersRef.current.add(id);
    const retry = {
      ...task,
      status: "queued" as const,
      transferredBytes: 0,
      totalBytes: null,
      speedBytesPerSecond: null,
      error: "",
      retryable: true,
      request: { ...task.request, sessionId: session.sessionId },
    };
    fileTransferQueueRef.current.push(retry);
    updateFileTransfer(id, { status: "queued", transferredBytes: 0, totalBytes: null, speedBytesPerSecond: null, error: "", retryable: true });
    runFileTransferQueueRef.current();
  }, [fileTransfers, notifyToast, t, updateFileTransfer]);

  const clearFinishedFileTransfers = useCallback((sessionKey: string) => {
    updateFileTransfers((items) => items.filter((item) => item.sessionKey !== sessionKey || !isFinishedFileTransfer(item.status)));
    fileTransferQueueRef.current = fileTransferQueueRef.current.filter((item) => item.sessionKey !== sessionKey || !isFinishedFileTransfer(item.status));
  }, [updateFileTransfers]);

  const focusConnectionSearchOrSwitcher = useCallback((searchAvailable: boolean) => {
    const input = searchInputRef.current;
    if (searchAvailable && input?.getClientRects().length) input.focus();
    else workspaceSwitcherButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setLoadingConnections(true);
      void Promise.all([
        invoke<Connection[]>("list_connections", { query: null }),
        invoke<ConnectionGroup[]>("list_groups"),
      ]).then(([connections, nextGroups]) => {
        if (cancelled) return;
        if (document.activeElement?.classList.contains("connection-list-retry")) {
          focusConnectionSearchOrSwitcher(connections.length > 0 || Boolean(searchInputRef.current?.value.trim()));
        }
        setHosts(connections);
        setGroups(nextGroups);
        setCollapsedConnectionGroupIds((current) => {
          if (current.size === 0) return current;
          const availableIds = new Set([
            ...nextGroups.map((group) => group.id),
            ...connections.map((host) => host.groupId),
          ]);
          const remainingIds = [...current].filter((id) => availableIds.has(id));
          return remainingIds.length === current.size ? current : new Set(remainingIds);
        });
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
  }, [reloadCount, connectionListRetryCount, focusConnectionSearchOrSwitcher]);

  const retryConnectionList = () => {
    if (!isTauri() || loadingConnections) return;
    setLoadingConnections(true);
    setConnectionListRetryCount((count) => count + 1);
  };

  useEffect(() => {
    if (monitorPreferencesLoadStatus !== "loading" && monitorPreferencesLoadStatus !== "retrying") return;
    let cancelled = false;
    void invoke<MonitorPreferences>("get_monitor_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setMonitorPreferences(preferences);
        setMonitorPreferencesDraft(preferences);
        setMonitorPreferencesLoadStatus("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setMonitorPreferencesError(`读取监控设置失败：${String(error)}`);
        setMonitorPreferencesLoadStatus("failed");
      });
    return () => { cancelled = true; };
  }, [monitorPreferencesLoadStatus]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<Partial<ApplicationPreferences>>("get_application_preferences")
      .then((preferences) => {
        if (cancelled) return;
        applyLoadedApplicationPreferences(preferences);
      })
      .catch((error: unknown) => {
        if (!cancelled) setApplicationPreferencesError(`读取应用设置失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, [applyLoadedApplicationPreferences]);

  useEffect(() => {
    document.documentElement.lang = applicationPreferences.locale === "en_us" ? "en" : "zh-CN";
  }, [applicationPreferences.locale]);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<Partial<TerminalPreferences>>("get_terminal_preferences")
      .then((preferences) => {
        if (cancelled) return;
        applyLoadedTerminalPreferences(preferences);
      })
      .catch((error: unknown) => {
        if (!cancelled) setTerminalPreferencesError(`读取终端显示偏好失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, [applyLoadedTerminalPreferences]);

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
    if (connectionPreferencesLoadStatus !== "loading" && connectionPreferencesLoadStatus !== "retrying") return;
    let cancelled = false;
    void invoke<ConnectionPreferences>("get_connection_preferences")
      .then((preferences) => {
        if (cancelled) return;
        setConnectionPreferences(preferences);
        setConnectionPreferencesDraft(String(preferences.defaultConnectTimeoutSecs));
        setConnectionAutoReconnectDraft(preferences.defaultAutoReconnect);
        setConnectionPreferencesLoadStatus("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setConnectionPreferencesError(`读取连接默认设置失败：${String(error)}`);
        setConnectionPreferencesLoadStatus("failed");
      });
    return () => { cancelled = true; };
  }, [connectionPreferencesLoadStatus]);

  useEffect(() => {
    if (!isTauri() || !terminalPreferencesLoaded || (!terminalPreferencesDirty && !terminalPreferencesDirtyRef.current)) return;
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
  }, [terminalPreferences, terminalPreferencesDirty, terminalPreferencesLoaded]);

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
        setStoredWorkspaceLayout((current) => current ?? preferences);
      })
      .catch((error: unknown) => {
        if (!cancelled) setWorkspaceLayoutError(`读取工作区布局失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!isTauri() || storedWorkspaceLayout === null || Object.keys(workspaceLayoutEdits).length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      workspaceLayoutSaveQueueRef.current = workspaceLayoutSaveQueueRef.current
        .then(async () => {
          if (cancelled) return;
          await invoke<WorkspaceLayoutPreferences>("save_workspace_layout_preferences", { preferences: workspaceLayout });
          if (!cancelled) setWorkspaceLayoutError("");
        })
        .catch((error: unknown) => {
          if (!cancelled) setWorkspaceLayoutError(`保存工作区布局失败：${String(error)}`);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [storedWorkspaceLayout, workspaceLayout, workspaceLayoutEdits]);

  const restoreDefaultWorkspaceLayout = () => {
    setWorkspaceLayoutEdits({ ...defaultWorkspaceLayoutPreferences });
    setStoredWorkspaceLayout((current) => current ?? defaultWorkspaceLayoutPreferences);
    setCompactMonitorOpen(false);
    setActivePaneBySession({});
    setVisitedFilePaneBySession({});
  };

  useEffect(() => {
    if (!isTauri() || !workspaceToolsVisible || activePane !== "转发") return;
    let cancelled = false;
    let requestPending = false;
    const refreshForwards = async () => {
      if (requestPending) return;
      requestPending = true;
      const revision = forwardListRevisionRef.current;
      const isCurrent = () => !cancelled && forwardListRevisionRef.current === revision;
      try {
        const forwards = await invoke<PortForwardInfo[]>("list_port_forwards");
        if (isCurrent()) {
          setPortForwards(forwards);
          setForwardListFailure(null);
        }
      } catch (error) {
        if (isCurrent()) setForwardListFailure({ sessionKey: activeTerminalKey, message: `读取转发状态失败：${String(error)}` });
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
  }, [activePane, activeTerminalKey, workspaceToolsVisible]);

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
    if (!isTauri() || !connectionPreferencesReady || savingConnectionPreferences) return;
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
      setConnectionPreferencesDraft((current) => current === connectionPreferencesDraft ? String(saved.defaultConnectTimeoutSecs) : current);
      setConnectionAutoReconnectDraft((current) => current === connectionAutoReconnectDraft ? saved.defaultAutoReconnect : current);
    } catch (error) {
      setConnectionPreferencesError(`保存连接默认设置失败：${String(error)}`);
    } finally {
      setSavingConnectionPreferences(false);
    }
  };

  const saveMonitorPreferences = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTauri() || !monitorPreferencesReady || savingMonitorPreferences) return;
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
      setMonitorPreferencesDraft((current) => current === monitorPreferencesDraft ? saved : current);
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
    if (commandSnippetDialogOpen) setCommandSnippetCloseRequest((request) => request + 1);
    setCommandHistoryDialogOpen(false);
    setSettingsOpen(false);
    setSessionPickerOpen(true);
    setReloadCount((count) => count + 1);
  }, [commandSnippetDialogOpen]);

  const openWorkspaceSwitcher = useCallback(() => {
    if (!document.querySelector("dialog[open]")) setWorkspaceSwitcherOpen(true);
  }, []);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || isCompositionKey(event)
        || event.key.toLowerCase() !== "o" || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) openWorkspaceSwitcher();
    };
    window.addEventListener("keydown", handleShortcut, true);
    return () => window.removeEventListener("keydown", handleShortcut, true);
  }, [openWorkspaceSwitcher]);

  useLayoutEffect(() => {
    sessionTabsRef.current?.querySelector('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTerminalKey, settingsOpen, sessionPickerOpen, renamingTerminalKey]);

  useLayoutEffect(() => {
    if (!restoreConnectionFocusAfterCloseRef.current) return;
    restoreConnectionFocusAfterCloseRef.current = false;
    if (terminalSessions.length > 0 || settingsOpen || document.activeElement !== document.body || document.querySelector("dialog[open]")) return;
    const searchInput = searchInputRef.current;
    if (searchInput?.getClientRects().length) searchInput.focus();
    else workspaceSwitcherButtonRef.current?.focus();
  }, [settingsOpen, terminalSessions.length]);

  const beginWorkspaceSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || compactSidebarViewport) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    workspaceSidebarResizeStartRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: workspaceSidebarRef.current?.getBoundingClientRect().width ?? effectiveWorkspaceSidebarWidth,
    };
    setResizingWorkspaceSidebar(true);
  };

  const moveWorkspaceSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = workspaceSidebarResizeStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    setWorkspaceSidebarWidth(clampWorkspaceSidebarWidth(start.startWidth + event.clientX - start.startX, window.innerWidth));
  };

  const endWorkspaceSidebarResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = workspaceSidebarResizeStartRef.current;
    if (!start || start.pointerId !== event.pointerId) return;
    const width = clampWorkspaceSidebarWidth(start.startWidth + event.clientX - start.startX, window.innerWidth);
    setWorkspaceSidebarWidth(width);
    persistWorkspaceSidebarWidth(width);
    workspaceSidebarResizeStartRef.current = null;
    setResizingWorkspaceSidebar(false);
  };

  const handleWorkspaceSidebarResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentWidth = workspaceSidebarWidth ?? effectiveWorkspaceSidebarWidth;
    let nextWidth: number;
    if (event.key === "ArrowLeft") nextWidth = currentWidth - 16;
    else if (event.key === "ArrowRight") nextWidth = currentWidth + 16;
    else if (event.key === "Home") nextWidth = minWorkspaceSidebarWidth;
    else if (event.key === "End") nextWidth = maxResizableSidebarWidth;
    else return;
    event.preventDefault();
    const width = clampWorkspaceSidebarWidth(nextWidth, window.innerWidth);
    setWorkspaceSidebarWidth(width);
    persistWorkspaceSidebarWidth(width);
  };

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
    const dialog = hostKeyDialogRef.current;
    if (hostKeyPrompt && !dialog?.open) dialog?.showModal();
    else if (!hostKeyPrompt && dialog?.open) dialog.close();
  }, [hostKeyPrompt]);

  useEffect(() => {
    if (!sessionContextMenu) return;
    const focusFrame = requestAnimationFrame(() => sessionContextMenuRef.current?.querySelector<HTMLButtonElement>("button")?.focus());
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!sessionContextMenuRef.current?.contains(event.target as Node)) setSessionContextMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (sessionContextMenuRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        document.getElementById(`session-${sessionContextMenu.clientKey}`)?.focus();
      }
      setSessionContextMenu(null);
    };
    window.addEventListener("pointerdown", closeOnOutsidePointer);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      cancelAnimationFrame(focusFrame);
      window.removeEventListener("pointerdown", closeOnOutsidePointer);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [sessionContextMenu]);

  const openConnectionDialog = useCallback((connection: Connection | null = null, initialValues: ConnectionDialogInitialValues | null = null) => {
    setEditingConnection(connection);
    setConnectionDialogInitialValues(initialValues);
    setConnectionDialogOpen(true);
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
    advanceSftpConnectionContextVersion(connection.id);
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
      setConnectionActionMessage((current) => current?.hostId === connection.id && current.operation === "favorite" ? null : current);
      setReloadCount((value) => value + 1);
    } catch (error) {
      setConnectionActionMessage({ hostId: connection.id, operation: "favorite", message: `更新收藏失败：${String(error)}` });
    }
  };

  const removeConnection = async (connection: Connection) => {
    if (!(await confirm({ title: t("删除连接"), message: t("连接删除确认").replace("{name}", connection.name), kind: "warning" }))) return;
    try {
      await invoke("delete_connection", { id: connection.id });
      setConnectionActionMessage((current) => current?.hostId === connection.id ? null : current);
      setReloadCount((value) => value + 1);
    } catch (error) {
      setConnectionActionMessage({ hostId: connection.id, operation: "delete", message: `删除连接失败：${String(error)}` });
    }
  };

  const onGroupSaved = () => {
    setGroupDialogOpen(false);
    setReloadCount((value) => value + 1);
  };

  const toggleConnectionGroup = (groupId: string) => {
    setCollapsedConnectionGroupIds((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  const beginMcpAccessSettingsLoad = () => {
    setLoadingMcpAccessSettings(true);
    setMcpAccessSettingsError("");
    setMcpAccessSettingsSaved(false);
  };

  const showSettings = (tab: "preferences" | "application-info" | "mcp" = "preferences") => {
    if (commandSnippetDialogOpen) setCommandSnippetCloseRequest((request) => request + 1);
    setCommandHistoryDialogOpen(false);
    if (tab === "mcp") beginMcpAccessSettingsLoad();
    setSessionContextMenu(null);
    setSettingsTab(tab);
    setSettingsOpen(true);
  };

  const toggleAppWindowMaximize = async () => {
    const appWindow = getCurrentWindow();
    await appWindow.toggleMaximize();
    setAppWindowMaximized(await appWindow.isMaximized());
  };

  const selectSettingsTab = (tab: "preferences" | "application-info" | "mcp") => {
    if (tab === "mcp") beginMcpAccessSettingsLoad();
    setSettingsTab(tab);
  };

  const openMcpAuditLog = () => {
    setMcpAuditExpanded(true);
    void loadMcpAuditEvents();
  };

  const startPortForward = async (request: PortForwardDraft, sessionClientKey: string = activeTerminalKey) => {
    if (!isTauri()) {
      updateForwardFeedback(sessionClientKey, { error: "请在 LiteShell 桌面应用中启动 SSH 端口转发" });
      return;
    }
    setStartingLocalForwardBySession((current) => ({ ...current, [sessionClientKey]: true }));
    updateForwardFeedback(sessionClientKey, { error: "", message: "" });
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
          forwardListRevisionRef.current += 1;
          setForwardListFailure((failure) => failure?.sessionKey === sessionClientKey ? null : failure);
          setPortForwards((current) => [result.forward, ...current.filter((forward) => forward.id !== result.forward.id)]);
          updateForwardFeedback(sessionClientKey, { message: result.forward.mode === "dynamic_socks"
            ? `SOCKS5 代理已启动：${result.forward.listenAddress}`
            : result.forward.mode === "remote"
              ? `远程转发已启动：${result.forward.listenAddress} → ${result.forward.targetAddress ?? "未知目标"}`
              : `转发已启动：${result.forward.listenAddress} → ${result.forward.targetAddress ?? "未知目标"}` });
          appendHostOperationLog(request.connectionId, { operation: "启动端口转发", detail: result.forward.listenAddress, status: "success" });
          break;
        case "authentication_rejected":
          updateForwardFeedback(sessionClientKey, { error: "SSH 服务器拒绝了此认证方式或凭据" });
          appendHostOperationLog(request.connectionId, { operation: "启动端口转发", status: "failure" });
          break;
        case "host_key_confirmation_required":
        case "host_key_changed": {
          const host = hosts.find((item) => item.id === request.connectionId);
          if (!host) {
            updateForwardFeedback(sessionClientKey, { error: "连接配置已不存在，无法确认主机密钥" });
            break;
          }
          updateForwardFeedback(sessionClientKey, { error: result.status === "host_key_changed" ? "服务器主机密钥已变更，转发已阻止" : "首次连接需要确认服务器主机密钥" });
          queueHostKeyPrompt({
            hostId: host.id,
            hostName: host.name,
            algorithm: result.algorithm,
            fingerprint: result.fingerprint,
            ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
            origin: "forward",
            forwardRequest: request,
            sessionClientKey,
          });
          break;
        }
      }
    } catch (error) {
      updateForwardFeedback(sessionClientKey, { error: `启动转发失败：${String(error)}` });
      appendHostOperationLog(request.connectionId, { operation: "启动端口转发", status: "failure" });
    } finally {
      setStartingLocalForwardBySession((current) => ({ ...current, [sessionClientKey]: false }));
    }
  };

  const stopPortForward = async (forwardId: string, sessionClientKey: string = activeTerminalKey) => {
    const forward = portForwards.find((item) => item.id === forwardId);
    updateForwardFeedback(sessionClientKey, { error: "", message: "" });
    try {
      const stopped = await invoke<boolean>("stop_port_forward", { forwardId });
      forwardListRevisionRef.current += 1;
      setForwardListFailure((failure) => failure?.sessionKey === sessionClientKey ? null : failure);
      setPortForwards((current) => current.filter((item) => item.id !== forwardId));
      if (forward && stopped) appendHostOperationLog(forward.connectionId, { operation: "停止端口转发", detail: forward.listenAddress, status: "success" });
    } catch (error) {
      updateForwardFeedback(sessionClientKey, { error: `停止转发失败：${String(error)}` });
      if (forward) appendHostOperationLog(forward.connectionId, { operation: "停止端口转发", detail: forward.listenAddress, status: "failure" });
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
      advanceSftpConnectionContextVersion(prompt.hostId);
      if (prompt.origin === "sftp") {
        const sessionClientKeys = sftpSessionKeysForHostKeyConfirmation(
          terminalSessionsRef.current.map((session) => ({ clientKey: session.clientKey, hostId: session.host.id })),
          prompt.hostId,
        );
        if (sessionClientKeys.length > 0) {
          setSftpReloadCountsBySession((counts) => {
            const next = { ...counts };
            for (const sessionClientKey of sessionClientKeys) {
              next[sessionClientKey] = (counts[sessionClientKey] ?? 0) + 1;
            }
            return next;
          });
          appendHostOperationLog(prompt.hostId, { operation: "确认服务器主机密钥", status: "success" });
        }
        if (prompt.transferId) {
          updateFileTransfer(prompt.transferId, { error: "" });
          continuePausedFileTransferQueue(prompt.transferId);
        }
      }
      if (prompt.origin === "monitor") setMonitorReloadCount((value) => value + 1);
      if (prompt.origin === "forward" && prompt.forwardRequest) await startPortForward(prompt.forwardRequest, prompt.sessionClientKey);
      if (prompt.origin === "terminal" && prompt.sessionClientKey) {
        updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === prompt.sessionClientKey
          ? { ...session, attempt: session.attempt + 1, status: "connecting", message: "正在建立 SSH 终端…" }
          : session));
      }
      advanceHostKeyPrompt();
    } catch (error) {
      const message = `保存主机密钥失败：${String(error)}`;
      setConnectionActionMessage({ hostId: prompt.hostId, message });
      if (prompt.origin === "terminal" && prompt.sessionClientKey) {
        updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === prompt.sessionClientKey
          ? { ...session, status: "disconnected", message }
          : session));
      }
      if (prompt.origin === "forward" && prompt.sessionClientKey) updateForwardFeedback(prompt.sessionClientKey, { error: message });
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
      if (prompt.origin === "forward" && prompt.sessionClientKey) updateForwardFeedback(prompt.sessionClientKey, { error: "已拒绝服务器主机密钥，端口转发未启动" });
      advanceHostKeyPrompt();
    }
  };

  const requestTerminalFocus = useCallback((clientKey: string) => {
    setTerminalFocusRequest((current) => ({ clientKey, requestId: current.requestId + 1 }));
  }, []);

  const selectTerminalSession = useCallback((clientKey: string, focusTerminal = true) => {
    setSettingsOpen(false);
    setSessionPickerOpen(false);
    setActiveTerminalKey(clientKey);
    requestTerminalFocus(focusTerminal ? clientKey : "");
    if ((activePaneBySession[clientKey] ?? defaultActivePane) === "文件") {
      setVisitedFilePaneBySession((current) => current[clientKey] ? current : { ...current, [clientKey]: true });
    }
  }, [activePaneBySession, defaultActivePane, requestTerminalFocus]);

  const closeSettings = () => {
    setSettingsOpen(false);
    if (activeTerminal) requestTerminalFocus(activeTerminal.clientKey);
    else settingsButtonRef.current?.focus();
  };

  const openTerminal = useCallback((host: Connection, label = host.name) => {
    if (!isTauri()) {
      setSettingsOpen(false);
      setSessionPickerOpen(false);
      setConnectionActionMessage({ hostId: host.id, message: "请在 LiteShell 桌面应用中连接服务器" });
      return;
    }
    setConnectionActionMessage(null);
    const clientKey = crypto.randomUUID();
    updateTerminalSessions((sessions) => [...sessions, {
      clientKey,
      host,
      label,
      attempt: 0,
      sessionId: "",
      status: "connecting",
      hasRunningTask: false,
      message: "正在建立 SSH 终端…",
    }]);
    selectTerminalSession(clientKey);
  }, [selectTerminalSession, updateTerminalSessions]);

  const getTerminalLabel = useCallback((session: TerminalSessionEntry) => {
    const match = session.label.match(terminalCopySuffixPattern);
    if (!match) return session.label;
    const baseLabel = session.label.replace(terminalCopySuffixPattern, "");
    const copyNumber = Number(match[1] ?? match[2] ?? match[3] ?? 1);
    return `${baseLabel}${applicationPreferences.locale === "en_us" ? ` (${copyNumber})` : `(${copyNumber})`}`;
  }, [applicationPreferences.locale]);

  const duplicateTerminal = useCallback((session: TerminalSessionEntry) => {
    const english = applicationPreferences.locale === "en_us";
    const baseLabel = getTerminalLabel(session).replace(terminalCopySuffixPattern, "");
    const copyNumber = terminalSessions.reduce((highest, existing) => {
      const match = existing.label.match(terminalCopySuffixPattern);
      if (!match || existing.label.replace(terminalCopySuffixPattern, "") !== baseLabel) return highest;
      return Math.max(highest, Number(match[1] ?? match[2] ?? match[3] ?? 1));
    }, 0) + 1;
    const label = `${baseLabel}${english ? ` (${copyNumber})` : `(${copyNumber})`}`;
    openTerminal(session.host, label);
  }, [applicationPreferences.locale, getTerminalLabel, openTerminal, terminalSessions]);

  const requestTerminalSearch = (clientKey: string) => {
    setTerminalSearchRequest((request) => ({ clientKey, requestId: request.requestId + 1 }));
  };

  const handleTerminalSearchOpenChange = useCallback((clientKey: string, open: boolean) => {
    setTerminalSearchOpenByClient((current) => {
      if (open) return current[clientKey] ? current : { ...current, [clientKey]: true };
      if (!current[clientKey]) return current;
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
  }, []);

  const openOrSelectHost = useCallback((host: Connection) => {
    const existing = terminalSessions.find((session) => session.clientKey === activeTerminalKey && session.host.id === host.id)
      ?? terminalSessions.find((session) => session.host.id === host.id);
    if (existing) selectTerminalSession(existing.clientKey);
    else openTerminal(host);
  }, [activeTerminalKey, openTerminal, selectTerminalSession, terminalSessions]);

  const getSwitcherTargets = (): SwitcherTarget[] => {
    const openHostIds = new Set(terminalSessions.map((session) => session.host.id));
    const describeHost = (host: Connection) => ({
      address: `${host.username}@${host.hostname}:${host.port}`,
      groupName: host.groupName,
    });
    return [
      ...terminalSessions.map((session): SwitcherTarget => ({
        ...describeHost(session.host),
        kind: "session",
        id: session.clientKey,
        label: getTerminalLabel(session),
        hostName: session.host.name,
        status: session.status,
        current: !settingsOpen && !sessionPickerOpen && activeTerminalKey === session.clientKey,
      })),
      ...hosts.filter((host) => !openHostIds.has(host.id))
        .sort((left, right) => Number(right.favorite) - Number(left.favorite)
          || (right.lastConnectedAt ?? "").localeCompare(left.lastConnectedAt ?? ""))
        .map((host): SwitcherTarget => ({ ...describeHost(host), kind: "host", id: host.id, label: host.name })),
    ];
  };

  const activateSwitcherTarget = (target: SwitcherTarget) => {
    setSessionContextMenu(null);
    if (commandSnippetDialogOpen) setCommandSnippetCloseRequest((request) => request + 1);
    closeCommandHistoryDialog();
    if (target.kind === "session") {
      selectTerminalSession(target.id);
    } else {
      const host = hosts.find((host) => host.id === target.id);
      if (host) openOrSelectHost(host);
    }
  };

  const handleSessionTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    const { key } = event;
    if (key !== "ArrowLeft" && key !== "ArrowRight" && key !== "Home" && key !== "End") return;
    const tabs = Array.from(event.currentTarget.closest(".session-tabs")?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const currentIndex = tabs.indexOf(event.currentTarget);
    if (currentIndex < 0 || tabs.length < 2) return;
    event.preventDefault();
    const offset = key === "ArrowRight" ? 1 : -1;
    const nextIndex = key === "Home" ? 0 : key === "End" ? tabs.length - 1 : (currentIndex + offset + tabs.length) % tabs.length;
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    nextTab.focus();
    if (nextTab.id === "session-picker-tab") {
      openSessionPicker();
    } else if (nextTab.id === "settings-tab") {
      setSettingsOpen(true);
    } else {
      selectTerminalSession(nextTab.id.slice("session-".length), false);
    }
  };

  const onTerminalStarted = (clientKey: string, result: TerminalSessionResult) => {
    if (result.status === "connected") {
      const session = terminalSessions.find((item) => item.clientKey === clientKey);
      if (session) appendHostOperationLog(session.host.id, { operation: "建立 SSH 连接", status: "success" });
    }
    updateTerminalSessions((sessions) => sessions.map((session) => {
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
    if (activeTerminalKeyRef.current === clientKey) setCommandHistoryDialogOpen(false);
    updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: reason ? `SSH 会话已断开：${reason}` : "SSH 会话已断开" }
      : session));
  };

  const onTerminalTaskActivityChange = useCallback((clientKey: string, hasRunningTask: boolean) => {
    updateTerminalSessions((sessions) => {
      const index = sessions.findIndex((session) => session.clientKey === clientKey);
      const session = sessions[index];
      if (!session || session.hasRunningTask === hasRunningTask) return sessions;
      const next = sessions.slice();
      next[index] = { ...session, hasRunningTask };
      return next;
    });
  }, [updateTerminalSessions]);

  const onTerminalCommandExecuted = useCallback((clientKey: string, command: string) => {
    setTerminalCommandHistory((history) => ({
      ...history,
      [clientKey]: [command, ...(history[clientKey] ?? [])].slice(0, 50),
    }));
    const session = terminalSessions.find((item) => item.clientKey === clientKey);
    if (session) appendHostOperationLog(session.host.id, { operation: "执行终端命令", status: "started" });
  }, [appendHostOperationLog, terminalSessions]);

  const reconnectTerminal = (clientKey: string) => {
    updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, attempt: session.attempt + 1, status: "connecting", message: "正在重新连接 SSH 终端…" }
      : session));
  };

  const beginTerminalRename = (session: TerminalSessionEntry) => {
    requestTerminalFocus("");
    cancelTerminalRenameRef.current = false;
    setTerminalLabelDraft(getTerminalLabel(session));
    setRenamingTerminalKey(session.clientKey);
  };

  const saveTerminalRename = () => {
    if (cancelTerminalRenameRef.current) {
      cancelTerminalRenameRef.current = false;
      return;
    }
    const label = terminalLabelDraft.trim();
    updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === renamingTerminalKey
      ? { ...session, label: label || session.host.name }
      : session));
    setRenamingTerminalKey("");
  };

  const cancelTerminalRename = () => {
    cancelTerminalRenameRef.current = true;
    setRenamingTerminalKey("");
  };

  const closeTerminal = useCallback(async (clientKey: string, closeButton: HTMLButtonElement) => {
    let session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
    if (!session) return;

    const focusSession = () => {
      setSettingsOpen(false);
      setSessionPickerOpen(false);
      setActiveTerminalKey(clientKey);
    };
    const warnPendingTransfers = (currentSession: TerminalSessionEntry) => {
      const pendingTransfers = pendingTransfersForSession(fileTransfersRef.current, clientKey, currentSession.host.id);
      if (pendingTransfers.length === 0) return null;
      focusSession();
      return alert({
        title: t("关闭会话"),
        message: t("此会话仍有 {count} 项未完成文件传输。请先在传输面板等待完成或取消，再关闭会话。")
          .replace("{count}", String(pendingTransfers.length)),
        kind: "warning",
      });
    };
    const getOpenPreviewCount = async () => {
      if (!isTauri()) return 0;
      try {
        const previewWindowPrefix = `file-preview-${clientKey}-`;
        return (await getAllWebviewWindows())
          .filter((window) => window.label.startsWith(previewWindowPrefix))
          .length;
      } catch (reason) {
        void alert({
          title: t("关闭会话"),
          message: `${t("检查远程文件窗口失败：")}${String(reason)}`,
          kind: "error",
        });
        return null;
      }
    };
    const ensureCanClose = async () => {
      let currentSession = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
      if (!currentSession) return false;
      const initialPendingWarning = warnPendingTransfers(currentSession);
      if (initialPendingWarning) {
        await initialPendingWarning;
        return false;
      }

      const openPreviewCount = await getOpenPreviewCount();
      if (openPreviewCount === null) return false;

      currentSession = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
      if (!currentSession) return false;
      const latestPendingWarning = warnPendingTransfers(currentSession);
      if (latestPendingWarning) {
        await latestPendingWarning;
        return false;
      }
      if (openPreviewCount > 0) {
        focusSession();
        void alert({
          title: t("关闭会话"),
          message: t("此会话仍有 {count} 个远程文件窗口打开。请先关闭文件窗口，再关闭会话。")
            .replace("{count}", String(openPreviewCount)),
          kind: "warning",
        });
        return false;
      }
      return true;
    };

    if (!(await ensureCanClose())) return;

    session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
    if (!session) return;
    if (session.hasRunningTask) {
      if (!(await confirm({ title: t("关闭会话"), message: t("会话关闭确认").replace("{name}", getTerminalLabel(session)), kind: "warning" }))) return;
      if (!(await ensureCanClose())) return;
    }

    session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
    if (!session) return;
    const finalPendingWarning = warnPendingTransfers(session);
    if (finalPendingWarning) {
      await finalPendingWarning;
      return;
    }
    const remaining = terminalSessionsRef.current.filter((item) => item.clientKey !== clientKey);
    if (remaining.length === 0) {
      setCommandSnippetDialogOpen(false);
    }
    if (activeTerminalKeyRef.current === clientKey) setCommandHistoryDialogOpen(false);
    setActivePaneBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    setVisitedFilePaneBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    setStartingLocalForwardBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    setLocalForwardFeedbackBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    setSftpReloadCountsBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    setRemoteFileClipboardsBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    setSelectedRemotePathsBySession((current) => {
      const next = { ...current };
      delete next[clientKey];
      return next;
    });
    appendHostOperationLog(session.host.id, { operation: "关闭 SSH 会话", status: "success" });
    setTerminalCommandHistory((history) => {
      const next = { ...history };
      delete next[clientKey];
      return next;
    });
    const closeButtonOwnsFocus = document.activeElement === closeButton;
    restoreConnectionFocusAfterCloseRef.current = closeButtonOwnsFocus && remaining.length === 0;
    updateTerminalSessions((sessions) => sessions.filter((item) => item.clientKey !== clientKey));
    const activeKey = activeTerminalKeyRef.current;
    const nextFocusKey = activeKey === clientKey ? remaining.at(-1)?.clientKey : activeKey;
    if (closeButtonOwnsFocus && !settingsOpen && !sessionPickerOpen && nextFocusKey) requestTerminalFocus(nextFocusKey);
    setActiveTerminalKey((currentKey) => currentKey === clientKey
      ? terminalSessionsRef.current.filter((item) => item.clientKey !== clientKey).at(-1)?.clientKey ?? ""
      : currentKey);
  }, [alert, appendHostOperationLog, confirm, getTerminalLabel, requestTerminalFocus, sessionPickerOpen, settingsOpen, t, updateTerminalSessions]);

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
    <main className={`app-shell theme-${terminalPreferences.theme}${applicationPreferences.theme === "dark" ? " app-theme-dark" : ""}${appThemeTransitioning ? " app-theme-transitioning" : ""}`} style={appShellStyle}>
      <header className="app-toolbar">
        <nav className="app-toolbar-main" aria-label={t("应用操作")}>
          <button ref={workspaceSwitcherButtonRef} type="button" className="toolbar-button" aria-keyshortcuts="Control+Shift+O" aria-haspopup="dialog" aria-label={t("查找会话或服务器")} data-tooltip={t("查找会话或服务器（Ctrl+Shift+O）")} onClick={openWorkspaceSwitcher}><Search size={16} aria-hidden="true" />{t("查找会话")}</button>
          <button type="button" className="toolbar-button app-toolbar-action--connect" onClick={() => openConnectionDialog()}><Plus size={16} aria-hidden="true" />{t("新建连接")}</button>
          {isTauri() && <button type="button" className="toolbar-button app-toolbar-action--import" onClick={() => setSshConfigImportOpen(true)}><FileInput size={16} aria-hidden="true" />{t("导入配置")}</button>}
          <button type="button" className="toolbar-button app-toolbar-action--group" onClick={() => { setEditingGroup(null); setGroupDialogOpen(true); }}><FolderPlus size={16} aria-hidden="true" />{t("新建分组")}</button>
          <button ref={settingsButtonRef} type="button" className={`toolbar-button app-toolbar-action--settings${settingsOpen ? " active" : ""}`} aria-label={t("设置")} aria-pressed={settingsOpen} onClick={() => settingsOpen ? closeSettings() : showSettings()}><Settings2 size={16} aria-hidden="true" />{t("设置")}</button>
        </nav>
        <div className="app-toolbar-spacer" data-tauri-drag-region="" />
        <button type="button" className="icon-button" aria-label={t(applicationPreferences.theme === "dark" ? "切换到浅色主题" : "切换到深色主题")} data-tooltip={t(applicationPreferences.theme === "dark" ? "切换到浅色主题" : "切换到深色主题")} onClick={() => transitionApplicationTheme(applicationPreferences.theme === "dark" ? "light" : "dark")}>{applicationPreferences.theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}</button>
        {isTauri() && <div className="app-window-controls" role="group" aria-label={t("窗口控制")}>
          <button type="button" className="icon-button app-window-control" aria-label={t("最小化窗口")} onClick={() => { void getCurrentWindow().minimize(); }}><span className="window-control-glyph window-control-minimize" aria-hidden="true" /></button>
          <button type="button" className="icon-button app-window-control" aria-label={t(appWindowMaximized ? "还原窗口" : "最大化窗口")} onClick={() => { void toggleAppWindowMaximize(); }}><span className={`window-control-glyph ${appWindowMaximized ? "window-control-restore" : "window-control-maximize"}`} aria-hidden="true" /></button>
          <button type="button" className="icon-button app-window-control app-window-control-close" aria-label={t("关闭窗口")} onClick={() => { void getCurrentWindow().close(); }}><span className="window-control-glyph window-control-close" aria-hidden="true" /></button>
        </div>}
      </header>

      <div id="workspace-panel" role="region" aria-label={t("工作区")} className={`desktop-layout${settingsOpen ? " settings-open" : ""}${showMonitor ? " has-monitor" : ""}${showConnectionPicker || settingsOpen ? "" : " without-connection-picker"}${resizingWorkspaceSidebar ? " is-resizing-sidebar" : ""}`} style={{gridTemplateColumns:`${showWorkspaceSidebar ? "var(--workspace-sidebar-width) " : ""}minmax(0, 1fr)`}}>
        <aside ref={workspaceSidebarRef} className="workspace-sidebar" style={{ display: showWorkspaceSidebar ? undefined : "none" }}>
        {(showConnectionPicker || settingsOpen) && <ConnectionPicker
          hosts={hosts}
          groups={groups}
          collapsedGroupIds={collapsedConnectionGroupIds}
          filteredHosts={filteredHosts}
          sessions={terminalSessions}
          loading={loadingConnections}
          error={connectionError}
          search={search}
          actionMessage={connectionActionMessage}
          searchInputRef={searchInputRef}
          sshConfigImportOpen={sshConfigImportOpen}
          importedSshConfigAliases={importedSshConfigAliases}
          importedSshConnections={importedSshConnections}
          onSearchChange={setSearch}
          onConnect={openOrSelectHost}
          onSshConfigImportOpenChange={setSshConfigImportOpen}
          onUseImportedSshHost={startImportedSshConnection}
          onManageGroup={(group) => { setEditingGroup(group); setGroupDialogOpen(true); }}
          onToggleGroup={toggleConnectionGroup}
          onToggleFavorite={(host) => void toggleFavorite(host)}
          onEditConnection={(host) => openConnectionDialog(host)}
          onMoveConnection={(host) => setMovingConnection(host)}
          onDeleteConnection={(host) => void removeConnection(host)}
          onRetryLoad={retryConnectionList}
          onClearSearch={() => {
            setSearch("");
            focusConnectionSearchOrSwitcher(hosts.length > 0);
          }}
        />}
        {hasActiveServer && selectedHost && activeTerminal && <section id="monitor-details" className="monitor-details" aria-label={t("服务器状态")} hidden={!showMonitor}>
          <div className="monitor-close">
            <span>{t("服务器状态")}</span>
            <button className="icon-button" type="button" aria-label={t("关闭服务器状态")} onClick={() => {
              setMonitorDetailsOpen(false);
              monitorToggleRef.current?.focus();
            }}><X size={16} aria-hidden="true" /></button>
          </div>
          <Monitor host={selectedHost} sessionStatus={activeTerminal.status} samplingEnabled={sampleSelectedHostMetrics} cacheKey={selectedHostMonitorCacheKey} cachedSample={selectedHostMonitorSample} reloadKey={monitorReloadCount + reloadCount} preferences={monitorPreferences} onMetricsCollected={saveMonitorSample} onSampleInvalidated={invalidateMonitorSample} onHostKeyRequired={onMonitorHostKeyRequired} />
        </section>}
        </aside>
        {showWorkspaceSidebar && !compactSidebarViewport && <div
          className="workspace-sidebar-resizer"
          role="separator"
          aria-label={t("调整侧边栏宽度")}
          aria-orientation="vertical"
          aria-valuemin={minWorkspaceSidebarWidth}
          aria-valuemax={maxResizableSidebarWidth}
          aria-valuenow={effectiveWorkspaceSidebarWidth}
          tabIndex={0}
          onPointerDown={beginWorkspaceSidebarResize}
          onPointerMove={moveWorkspaceSidebarResize}
          onPointerUp={endWorkspaceSidebarResize}
          onPointerCancel={endWorkspaceSidebarResize}
          onKeyDown={handleWorkspaceSidebarResizeKeyDown}
        />}
      <section ref={workbenchRef} className={`workbench${terminalExpanded ? " terminal-expanded" : ""}`} aria-label={t("服务器工作区")} style={{ gridTemplateRows: workbenchRows }}>
          {showSessionBar && <div className={`session-bar${settingsOpen ? " settings-open" : ""}`}>
            <div ref={sessionTabsRef} className="session-tabs" role="tablist" aria-label={t("应用页面")}>
              <div className="session-tabs-scroll" role="presentation">
                {terminalSessions.map((session) => <div key={session.clientKey} className={`session-tab${!settingsOpen && !sessionPickerOpen && activeTerminalKey === session.clientKey ? " active" : ""}`} onContextMenu={(event) => {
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
                      if (isCompositionKey(event.nativeEvent)) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        saveTerminalRename();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        cancelTerminalRename();
                      }
                    }} />
                    : <button id={`session-${session.clientKey}`} role="tab" className="session-tab-select" aria-selected={!settingsOpen && !sessionPickerOpen && activeTerminalKey === session.clientKey} aria-controls="session-panel" tabIndex={!settingsOpen && !sessionPickerOpen && activeTerminalKey === session.clientKey ? 0 : -1} onClick={(event) => selectTerminalSession(session.clientKey, event.detail > 0)} onDoubleClick={() => beginTerminalRename(session)} onKeyDown={handleSessionTabKeyDown}><ConnectionState status={session.status} /><span className="session-tab-label" title={getTerminalLabel(session)}>{getTerminalLabel(session)}</span></button>}
                  <button className="session-tab-close" aria-label={`${t("关闭")} ${getTerminalLabel(session)} ${t("终端会话")}`} onClick={(event) => void closeTerminal(session.clientKey, event.currentTarget)}><X size={13} /></button>
                </div>)}
                {settingsOpen && <div className="session-tab session-tab-settings active">
                  <button id="settings-tab" type="button" role="tab" className="session-tab-select" aria-selected="true" aria-controls="settings-panel" tabIndex={0} onClick={() => showSettings(settingsTab)} onKeyDown={handleSessionTabKeyDown}><Settings2 size={15} aria-hidden="true" /><span className="session-tab-label">{t("设置")}</span></button>
                  <button type="button" className="session-tab-close" aria-label={t("关闭设置")} onClick={closeSettings}><X size={13} aria-hidden="true" /></button>
                </div>}
              </div>
              {terminalSessions.length > 0 && <button id="session-picker-tab" type="button" role="tab" className={`session-tab-add${!settingsOpen && sessionPickerOpen ? " active" : ""}`} aria-label={t("打开会话管理")} aria-selected={!settingsOpen && sessionPickerOpen} aria-controls="session-panel" tabIndex={!settingsOpen && sessionPickerOpen ? 0 : -1} onClick={openSessionPicker} onKeyDown={handleSessionTabKeyDown}><Plus size={16} aria-hidden="true" /></button>}
            </div>
            {!settingsOpen && <div className="session-bar-spacer" />}
            {!settingsOpen && activeTerminal && !sessionPickerOpen && <button className="icon-button terminal-search-trigger" aria-label={t("查找终端输出")} data-tooltip={!terminalSearchOpenByClient[activeTerminal.clientKey] ? t("查找终端输出（Ctrl+F）") : undefined} onClick={() => requestTerminalSearch(activeTerminal.clientKey)}><Search size={16} aria-hidden="true" /></button>}
            {!settingsOpen && hasActiveServer && <button ref={monitorToggleRef} className="icon-button session-monitor-toggle" type="button" aria-label={monitorToggleLabel} data-tooltip={monitorToggleLabel} aria-expanded={showMonitor} aria-controls="monitor-details" onClick={() => setMonitorDetailsOpen(!showMonitor)}><Activity size={16} aria-hidden="true" /></button>}
            {activeTerminal && <div className="terminal-history-anchor" hidden={settingsOpen || sessionPickerOpen || activeTerminal.status !== "connected"}>
              {!settingsOpen && !sessionPickerOpen && activeTerminal.status === "connected" && <button type="button" className="icon-button terminal-history-trigger" aria-label={t("历史命令")} aria-expanded={commandHistoryDialogOpen} aria-controls={commandHistoryDialogOpen ? "command-history-popover" : undefined} data-tooltip={!commandHistoryDialogOpen ? t("历史命令") : undefined} onClick={() => {
                setCommandHistoryDialogOpen((open) => !open);
              }}><Clock3 size={16} aria-hidden="true" /></button>}
              {commandHistoryDialogOpen && <CommandHistoryDialog
                commands={terminalCommandHistory[activeTerminal.clientKey] ?? []}
                onClose={closeCommandHistoryDialog}
                onInsert={(command) => {
                  const requestId = terminalTextInsertRequestIdRef.current + 1;
                  terminalTextInsertRequestIdRef.current = requestId;
                  setTerminalTextInsertRequest({ requestId, clientKey: activeTerminal.clientKey, text: command });
                }}
              />}
            </div>}
            {activeTerminal && <div className="terminal-snippet-anchor" hidden={!commandSnippetsVisible}>
              {commandSnippetsVisible && <button type="button" className="icon-button terminal-snippet-trigger" aria-label={t("快捷命令")} aria-expanded={commandSnippetDialogOpen} aria-controls={commandSnippetDialogOpen ? "command-snippet-popover" : undefined} data-tooltip={!commandSnippetDialogOpen ? t("快捷命令") : undefined} onClick={() => {
                setCommandHistoryDialogOpen(false);
                if (commandSnippetDialogOpen) setCommandSnippetCloseRequest((request) => request + 1);
                else setCommandSnippetDialogOpen(true);
              }}><Zap size={16} aria-hidden="true" /></button>}
              {commandSnippetDialogOpen && <CommandSnippetDialog
                visible={commandSnippetsVisible}
                closeRequest={commandSnippetCloseRequest}
                onClose={closeCommandSnippetDialog}
                onInsert={(command) => {
                  const requestId = terminalTextInsertRequestIdRef.current + 1;
                  terminalTextInsertRequestIdRef.current = requestId;
                  setTerminalTextInsertRequest({ requestId, clientKey: activeTerminal.clientKey, text: command });
                }}
              />}
            </div>}
            {!settingsOpen && activeTerminal && (activeTerminal.status === "disconnected"
              || (activeTerminal.status === "connecting" && activeTerminal.attempt > 0)) && <button
                key={activeTerminal.clientKey}
                type="button"
                className="toolbar-button session-reconnect-button"
                aria-label={t("重新连接当前终端")}
                aria-disabled={activeTerminal.status === "connecting" || undefined}
                disabled={Boolean(hostKeyPrompt)}
                onClick={() => {
                  if (activeTerminal.status === "disconnected") reconnectTerminal(activeTerminal.clientKey);
                }}
              ><RotateCcw size={15} aria-hidden="true" />{t("重连")}</button>}
            {!settingsOpen && terminalSessions.length > 0 && !sessionPickerOpen && selectedHost && !selectedHostConnected && <button className="toolbar-button" aria-label={t("连接到所选服务器")} disabled={Boolean(hostKeyPrompt) || terminalSessions.some((session) => session.host.id === selectedHost.id && session.status === "connecting")} onClick={() => openTerminal(selectedHost)}><SquareTerminal size={15} aria-hidden="true" />{t("连接")}</button>}
            {!settingsOpen && !showSessionPicker && <button className="icon-button" aria-label={terminalExpanded ? t("还原终端") : t("展开终端")} data-tooltip={terminalExpanded ? t("还原终端") : t("展开终端")}
              onPointerDown={(event) => {
                if (event.isPrimary && event.button === 0 && document.activeElement?.closest(".terminal-session-slot:not([hidden]) .terminal-session-screen")) {
                  event.preventDefault();
                }
              }}
              onClick={() => setWorkspaceLayoutEdits((current) => ({ ...current, terminalExpanded: !(current.terminalExpanded ?? terminalExpanded) }))}>{terminalExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>}
          </div>}

          <section id="session-panel" className={`terminal-panel${!activeTerminal && showSessionPicker ? " terminal-panel--dashboard" : ""}`} role="tabpanel" aria-labelledby={activeTerminal ? `session-${activeTerminal.clientKey}` : sessionPickerOpen && terminalSessions.length > 0 ? "session-picker-tab" : undefined} aria-label={activeTerminal ? undefined : showSessionPicker ? t("选择服务器") : t("终端会话")}>
            {terminalSessions.map((session) => {
              const isVisible = !settingsOpen && !sessionPickerOpen && activeTerminalKey === session.clientKey;
              return <div key={session.clientKey} className="terminal-session-slot" hidden={!isVisible}>
                <div className="terminal-session-body">
                  <Suspense fallback={<div className="terminal-loading">{t("正在加载终端…")}</div>}>
                    <TerminalSession
                      clientKey={session.clientKey}
                      host={session.host}
                      attempt={session.attempt}
                      autoReconnect={session.host.autoReconnect}
                      active={isVisible}
                      connected={session.status === "connected"}
                      focusRequest={terminalFocusRequest.clientKey === session.clientKey ? terminalFocusRequest.requestId : 0}
                      fontSize={terminalPreferences.fontSize}
                      fontFamily={terminalFontFamilies[terminalPreferences.fontFamily].css}
                      theme={terminalPreferences.theme}
                      cursorStyle={terminalPreferences.cursorStyle}
                      cursorBlink={terminalPreferences.cursorBlink}
                      scrollbackLines={terminalScrollbackLines}
                      message={session.message}
                      searchRequest={terminalSearchRequest.clientKey === session.clientKey ? terminalSearchRequest.requestId : 0}
                      insertTextRequest={terminalTextInsertRequest}
                      onSearchOpenChange={handleTerminalSearchOpenChange}
                      onStarted={onTerminalStarted}
                      onClosed={onTerminalClosed}
                      onReconnect={reconnectTerminal}
                      onTaskActivityChange={onTerminalTaskActivityChange}
                      onCommandExecuted={onTerminalCommandExecuted}
                    />
                  </Suspense>
                </div>
              </div>;
            })}
            {!activeTerminal && showSessionPicker && <HomeDashboard hosts={hosts} sessions={terminalSessions} loading={loadingConnections} error={connectionError} onConnect={openOrSelectHost} onRetryLoad={retryConnectionList} />}
            {!activeTerminal && terminalSessions.length > 0 && !sessionPickerOpen && <div className="terminal-offline"><SquareTerminal size={29} /><strong>{t("没有可显示的终端")}</strong><p>{t("请从上方标签中选择会话，或关闭断开的标签后重新连接。")}</p></div>}
          </section>

          <div className="pane-splitter" style={{ display: workspaceToolsVisible ? undefined : "none" }} role="separator" aria-label={t("调整文件区高度")} aria-orientation="horizontal" aria-valuemin={24} aria-valuemax={55} aria-valuenow={fileShare} tabIndex={0}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                // 拖动时保留当前焦点，键盘仍可通过 Tab 聚焦分隔条
                event.preventDefault();
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const rect = workbenchRef.current?.getBoundingClientRect();
                if (!rect) return;
                const share = Math.round(Math.max(24, Math.min(55, (rect.bottom - event.clientY) / rect.height * 100)));
                setWorkspaceLayoutEdits((current) => current.filePaneSharePercent === share ? current : { ...current, filePaneSharePercent: share });
              }}
              onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                event.preventDefault();
                const step = event.key === "ArrowUp" ? 2 : -2;
                setWorkspaceLayoutEdits((current) => {
                  const share = Math.max(24, Math.min(55, (current.filePaneSharePercent ?? fileShare) + step));
                  return current.filePaneSharePercent === share ? current : { ...current, filePaneSharePercent: share };
                });
              }}><span /></div>
          {terminalSessions.map((session) => {
            const sessionHost = hosts.find((host) => host.id === session.host.id) ?? session.host;
            const sessionPane = activePaneBySession[session.clientKey] ?? defaultActivePane;
            const sessionIsActive = workspaceToolsVisible && activeTerminalKey === session.clientKey;
            const sessionConnectionKey = session.status === "connected" ? session.clientKey : null;
            const sessionSshSessionId = session.status === "connected" ? session.sessionId : null;
            const sessionSelectedPaths = selectedRemotePathsBySession[session.clientKey] ?? emptySelectedRemotePaths;
            const sessionClipboard = remoteFileClipboardsBySession[session.clientKey] ?? null;
            const sessionTransfers = fileTransfers.filter((item) => item.sessionKey === session.clientKey);
            const sessionForwardFeedback = localForwardFeedbackBySession[session.clientKey] ?? { error: "", message: "" };
            const sessionForwardListError = forwardListFailure?.sessionKey === session.clientKey ? forwardListFailure.message : "";
            const operationLogEntries = hostOperationLogs[sessionHost.id] ?? [];
            const shouldMountFilePane = sessionIsActive && sessionPane === "文件" || Boolean(visitedFilePaneBySession[session.clientKey]);
            return <section key={session.clientKey} className="utility-panel" style={{ display: sessionIsActive ? undefined : "none" }} aria-label={`${getTerminalLabel(session)} ${t("会话工具")}`}>
              <div className="utility-heading"><div className="utility-tabs" role="tablist" aria-label={`${getTerminalLabel(session)} ${t("工作区面板")}`}>
                {panes.map((pane, index) => {
                  const paneTabId = `workspace-tab-${session.clientKey}-${index}`;
                  const selectPane = (nextPane: UtilityPane) => {
                    setActivePaneBySession((current) => ({ ...current, [session.clientKey]: nextPane }));
                    if (nextPane === "文件") setVisitedFilePaneBySession((current) => current[session.clientKey] ? current : { ...current, [session.clientKey]: true });
                  };
                  return <button key={pane} id={paneTabId} role="tab" aria-selected={sessionPane === pane} aria-controls={`utility-content-${session.clientKey}`} tabIndex={sessionPane === pane ? 0 : -1} className={`utility-tab${sessionPane === pane ? " active" : ""}`} onClick={() => {
                    selectPane(pane);
                  }} onKeyDown={(event) => {
                    const nextIndex = event.key === "ArrowRight" ? (index + 1) % panes.length : event.key === "ArrowLeft" ? (index - 1 + panes.length) % panes.length : event.key === "Home" ? 0 : event.key === "End" ? panes.length - 1 : -1;
                    const next = panes[nextIndex];
                    if (next) { event.preventDefault(); selectPane(next); document.getElementById(`workspace-tab-${session.clientKey}-${nextIndex}`)?.focus(); }
                  }}>{t(pane)}</button>;
                })}
              </div></div>
              <div id={`utility-content-${session.clientKey}`} className="utility-content" role="tabpanel" aria-labelledby={`workspace-tab-${session.clientKey}-${panes.indexOf(sessionPane)}`}>
                <div className="file-manager-split" hidden={sessionPane !== "文件"}>
                  {shouldMountFilePane && <RemoteDirectoryPane key={`tab:${session.clientKey}:host:${sessionHost.id}`} host={sessionHost} sessionClientKey={session.clientKey} appTheme={applicationPreferences.theme} connectionKey={sessionConnectionKey} sessionId={sessionSshSessionId} connectionContextVersion={sftpConnectionContextVersionsByHost[sessionHost.id] ?? 0} reloadKey={sftpReloadCountsBySession[session.clientKey] ?? 0} selectedPaths={sessionSelectedPaths} clipboard={sessionClipboard} onSelectEntries={(entries) => {
                    const paths = entries.map((entry) => entry.path);
                    setSelectedRemotePathsBySession((current) => {
                      if (paths.length > 0) return { ...current, [session.clientKey]: paths };
                      if (!current[session.clientKey]) return current;
                      const next = { ...current };
                      delete next[session.clientKey];
                      return next;
                    });
                  }} onClipboardChange={(clipboard) => setRemoteFileClipboardsBySession((current) => ({ ...current, [session.clientKey]: clipboard }))} onUpload={(request) => enqueueFileTransfer(session, "upload", request)} onDownload={(request) => enqueueFileTransfer(session, "download", request)} onRemoteCopy={(request) => enqueueFileTransfer(session, "remote_copy", request)} onOperation={appendHostOperationLog} onHostKeyRequired={(result) => onSftpHostKeyRequired(session.clientKey, result)} />}
                </div>
                <div className="transfer-panel-wrapper" hidden={sessionPane !== "传输"}><TransferQueuePane items={sessionTransfers} onCancel={cancelFileTransfer} onRetry={retryFileTransfer} onClearFinished={() => clearFinishedFileTransfers(session.clientKey)} /></div>
                <div hidden={sessionPane !== "转发"}>
                  <ForwardPane
                    host={sessionHost}
                    forwards={portForwards.filter((forward) => forward.connectionId === sessionHost.id)}
                    savedRules={savedForwardRules}
                    onSaveRule={saveForwardRule}
                    onRemoveRule={removeForwardRule}
                    isTauri={isTauri()}
                    starting={Boolean(startingLocalForwardBySession[session.clientKey])}
                    error={sessionForwardFeedback.error || sessionForwardListError}
                    message={sessionForwardFeedback.message}
                    onStart={(request) => void startPortForward(request, session.clientKey)}
                    onStop={(forwardId) => void stopPortForward(forwardId, session.clientKey)}
                  />
                </div>
                {sessionPane === "日志" && <section className="log-pane" aria-label={t("服务器操作记录")}>
                  <div className="log-pane-heading"><div><h2>{t("服务器操作记录")}</h2><p>{sessionHost.name}</p></div></div>
                  {operationLogEntries.length === 0
                    ? <div className="log-pane-empty"><History size={23} aria-hidden="true" /><strong>{t("此服务器暂无操作记录")}</strong><span>{t("通过此服务器标签执行的文件操作、传输和终端命令会显示在这里。")}</span></div>
                    : <div className="log-list">{operationLogEntries.map((entry) => <article className="log-row" key={entry.id}>
                      <div className="log-event-content"><div className="log-event-heading"><strong>{t(entry.operation)}</strong><span className={`log-event-status ${entry.status === "success" ? "success" : entry.status === "failure" ? "failed" : "pending"}`}>{t(entry.status === "success" ? "已完成" : entry.status === "failure" ? "失败" : entry.status === "cancelled" ? "已取消" : "已发起")}</span></div>
                        <div className="log-event-meta"><time dateTime={new Date(entry.timestamp).toISOString()}>{new Date(entry.timestamp).toLocaleString(applicationPreferences.locale === "en_us" ? "en-US" : "zh-CN")}</time>{entry.detail && <span>{entry.detail}</span>}</div>
                      </div>
                    </article>)}</div>}
                </section>}
              </div>
            </section>;
          })}
      {settingsOpen && <section id="settings-panel" className={`settings-page settings-page-${settingsTab}`} role="tabpanel" aria-labelledby="settings-tab" aria-label={t("设置")}>
        <div className="settings-tabs"><button aria-pressed={settingsTab === "preferences"} className={settingsTab === "preferences" ? "active" : ""} onClick={() => selectSettingsTab("preferences")}>{t("工作区偏好")}</button><button aria-pressed={settingsTab === "application-info"} className={settingsTab === "application-info" ? "active" : ""} onClick={() => selectSettingsTab("application-info")}>{t("应用信息")}</button><button aria-pressed={settingsTab === "mcp"} className={settingsTab === "mcp" ? "active" : ""} onClick={() => selectSettingsTab("mcp")}>{t("MCP 访问")}</button></div>
        {settingsTab === "preferences" ? <div className="settings-content settings-preferences-content">
          <section className="settings-preferences-group" aria-label={t("界面")}>
          <h3 className="settings-section-heading">{t("界面")}</h3>
          <label className="setting-row"><span>{t("应用语言")}</span><select aria-label={t("应用语言")} value={applicationPreferences.locale} disabled={!applicationPreferencesLoaded} onChange={(event) => { applicationPreferencesDirtyRef.current = true; setApplicationPreferencesError(""); setApplicationPreferences((current) => ({ ...current, locale: event.target.value as AppLocale })); }}><option value="zh_cn">{t("中文")}</option><option value="en_us">{t("英文")}</option></select></label>
          <label className="setting-row"><span>{t("应用主题")}</span><select aria-label={t("应用主题")} value={applicationPreferences.theme} disabled={!applicationPreferencesLoaded} onChange={(event) => transitionApplicationTheme(event.target.value as ApplicationPreferences["theme"])}><option value="light">{t("浅色")}</option><option value="dark">{t("深色")}</option></select></label>
          {!applicationPreferencesLoaded && !applicationPreferencesError && <p className="dialog-note">{t("正在读取应用主题…")}</p>}
          {applicationPreferencesError && <p className="settings-error" role="alert">{t(applicationPreferencesError)}</p>}
          {!applicationPreferencesLoaded && applicationPreferencesError && <button className="secondary-button" type="button" onClick={() => { setApplicationPreferencesError(""); void loadApplicationPreferences(); }}>{t("重新读取应用主题")}</button>}
          {applicationPreferencesLoaded && applicationPreferencesError && <button className="secondary-button" type="button" onClick={() => { applicationPreferencesDirtyRef.current = true; setApplicationPreferencesError(""); setApplicationPreferences((current) => ({ ...current })); }}>{t("重试保存应用主题")}</button>}
          </section>
          <section className="settings-preferences-group" aria-label={t("终端")}>
          <h3 className="settings-section-heading">{t("终端")}</h3>
          <label className="setting-row"><span>{t("终端字号")}</span><select aria-label={t("终端字号")} value={terminalPreferences.fontSize} disabled={!terminalPreferencesLoaded} onChange={(event) => { setTerminalPreferencesDirty(true); setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, fontSize: Number(event.target.value) })); }}>{[12,13,14,15,16].map((size) => <option key={size} value={size}>{size} px</option>)}</select></label>
          <label className="setting-row"><span>{t("终端字体")}</span><select aria-label={t("终端字体")} value={terminalPreferences.fontFamily} disabled={!terminalPreferencesLoaded} onChange={(event) => { setTerminalPreferencesDirty(true); setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, fontFamily: event.target.value as TerminalPreferences["fontFamily"] })); }}>{Object.entries(terminalFontFamilies).map(([value, family]) => <option key={value} value={value}>{family.label}</option>)}</select></label>
          <label className="setting-row"><span>{t("终端配色")}</span><select aria-label={t("终端配色")} value={terminalPreferences.theme} disabled={!terminalPreferencesLoaded} onChange={(event) => { setTerminalPreferencesDirty(true); setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, theme: event.target.value as TerminalPreferences["theme"] })); }}><option value="light">{t("浅色")}</option><option value="dark">{t("深色")}</option></select></label>
          <label className="setting-row"><span>{t("终端光标")}</span><select aria-label={t("终端光标")} value={terminalPreferences.cursorStyle} disabled={!terminalPreferencesLoaded} onChange={(event) => { setTerminalPreferencesDirty(true); setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, cursorStyle: event.target.value as TerminalPreferences["cursorStyle"] })); }}><option value="block">{t("方块")}</option><option value="bar">{t("细竖线")}</option><option value="underline">{t("下划线")}</option></select></label>
          <label className="setting-row settings-toggle-row"><span>{t("光标闪烁")}</span><span className="settings-switch-control"><input className="settings-switch-input" type="checkbox" checked={terminalPreferences.cursorBlink} disabled={!terminalPreferencesLoaded} onChange={(event) => { setTerminalPreferencesDirty(true); setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, cursorBlink: event.target.checked })); }} /><span className="settings-switch" aria-hidden="true"><span /></span></span></label>
          <label className="setting-row"><span>{t("滚动缓冲")}</span><select aria-label={t("终端滚动缓冲")} value={terminalScrollbackLines} disabled={!terminalPreferencesLoaded} onChange={(event) => { setTerminalPreferencesDirty(true); setTerminalPreferencesError(""); setTerminalPreferences((current) => ({ ...current, scrollbackLines: Number(event.target.value) })); }}>{terminalScrollbackOptions.map((lines) => <option key={lines} value={lines}>{lines.toLocaleString(applicationPreferences.locale === "en_us" ? "en-US" : "zh-CN")} {t("行")}</option>)}</select></label>
          {!terminalPreferencesLoaded && !terminalPreferencesError && <p className="dialog-note">{t("正在读取终端设置…")}</p>}
          {terminalPreferencesError && <p className="settings-error" role="alert">{t(terminalPreferencesError)}</p>}
          {!terminalPreferencesLoaded && terminalPreferencesError && <button className="secondary-button" type="button" onClick={() => { setTerminalPreferencesLoaded(false); setTerminalPreferencesError(""); void loadTerminalPreferences(); }}>{t("重新读取终端设置")}</button>}
          </section>
          <form className="monitor-preferences-content settings-preferences-group" onSubmit={(event) => void saveConnectionPreferences(event)}>
            <h3>{t("新建连接")}</h3>
            <label className="setting-row"><span>{t("默认连接超时")}</span><div className="setting-number-input"><input aria-label={t("默认连接超时")} type="number" min="1" max="120" step="1" value={connectionPreferencesDraft} disabled={!connectionPreferencesReady} onChange={(event) => { setConnectionPreferencesError(""); setConnectionPreferencesDraft(event.target.value); }} /><b>{t("秒")}</b></div></label>
            <label className="setting-row settings-toggle-row"><span>{t("默认启用断线自动重连")}</span><span className="settings-switch-control"><input className="settings-switch-input" type="checkbox" aria-label={t("新建连接默认启用断线自动重连")} checked={connectionAutoReconnectDraft} disabled={!connectionPreferencesReady} onChange={(event) => { setConnectionPreferencesError(""); setConnectionAutoReconnectDraft(event.target.checked); }} /><span className="settings-switch" aria-hidden="true"><span /></span></span></label>
            {(connectionPreferencesLoadStatus === "loading" || connectionPreferencesRetrying) && <p className="dialog-note" role="status">{t("正在读取连接默认设置…")}</p>}
            {connectionPreferencesError && <p className="settings-error" role="alert">{t(connectionPreferencesError)}</p>}
            <button
              className={showConnectionPreferencesRetry ? "secondary-button" : "primary-button"}
              type={showConnectionPreferencesRetry ? "button" : "submit"}
              aria-disabled={connectionPreferencesRetrying || undefined}
              disabled={!showConnectionPreferencesRetry && (!isTauri() || !connectionPreferencesReady || savingConnectionPreferences || !Number.isInteger(Number(connectionPreferencesDraft)) || Number(connectionPreferencesDraft) < 1 || Number(connectionPreferencesDraft) > 120)}
              onClick={connectionPreferencesLoadStatus === "failed" ? () => {
                setConnectionPreferencesError("");
                setConnectionPreferencesLoadStatus("retrying");
              } : undefined}
            >
              {t(showConnectionPreferencesRetry ? "重新读取连接默认设置" : savingConnectionPreferences ? "正在保存…" : "保存默认值")}
            </button>
          </form>
          <form className="monitor-preferences-content settings-preferences-group" onSubmit={(event) => void saveMonitorPreferences(event)}>
            <h3>{t("服务器监控")}</h3>
            <label className="setting-row"><span>{t("刷新间隔")}</span><select aria-label={t("监控刷新间隔")} value={monitorPreferencesDraft.refreshIntervalSecs} disabled={!monitorPreferencesReady} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, refreshIntervalSecs: Number(event.target.value) })); }}>
              {[5, 10, 15, 30, 60].map((seconds) => <option key={seconds} value={seconds}>{seconds} {t("秒")}</option>)}
            </select></label>
            <label className="setting-row"><span>{t("趋势保留时间")}</span><select aria-label={t("趋势保留时间")} value={monitorPreferencesDraft.historyRetentionDays} disabled={!monitorPreferencesReady} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, historyRetentionDays: Number(event.target.value) })); }}>
              {[1, 7, 30].map((days) => <option key={days} value={days}>{days === 1 ? t("1 天") : `${days} ${t("天")}`}</option>)}
            </select></label>
            <div className="monitor-threshold-grid">
              <label><span>{t("CPU 告警")}</span><div><input aria-label={t("CPU 告警阈值")} type="number" min="1" max="100" step="1" value={Number.isNaN(monitorPreferencesDraft.cpuAlertPercent) ? "" : monitorPreferencesDraft.cpuAlertPercent} disabled={!monitorPreferencesReady} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, cpuAlertPercent: event.target.valueAsNumber })); }} /><b>%</b></div></label>
              <label><span>{t("内存告警")}</span><div><input aria-label={t("内存告警阈值")} type="number" min="1" max="100" step="1" value={Number.isNaN(monitorPreferencesDraft.memoryAlertPercent) ? "" : monitorPreferencesDraft.memoryAlertPercent} disabled={!monitorPreferencesReady} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, memoryAlertPercent: event.target.valueAsNumber })); }} /><b>%</b></div></label>
              <label><span>{t("磁盘告警")}</span><div><input aria-label={t("磁盘告警阈值")} type="number" min="1" max="100" step="1" value={Number.isNaN(monitorPreferencesDraft.diskAlertPercent) ? "" : monitorPreferencesDraft.diskAlertPercent} disabled={!monitorPreferencesReady} onChange={(event) => { setMonitorPreferencesSaved(false); setMonitorPreferencesDraft((current) => ({ ...current, diskAlertPercent: event.target.valueAsNumber })); }} /><b>%</b></div></label>
            </div>
            {(monitorPreferencesLoadStatus === "loading" || monitorPreferencesRetrying) && <p className="dialog-note" role="status">{t("正在读取已保存的监控设置…")}</p>}
            {monitorPreferencesError && <p className="settings-error" role="alert">{t(monitorPreferencesError)}</p>}
            {monitorPreferencesSaved && monitorPreferencesDraft === monitorPreferences && <p className="settings-saved" role="status">{t("监控设置已保存到本机")}</p>}
            {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中保存监控设置。")}</p>}
            <button
              className={showMonitorPreferencesRetry ? "secondary-button" : "primary-button"}
              type={showMonitorPreferencesRetry ? "button" : "submit"}
              aria-disabled={monitorPreferencesRetrying || undefined}
              disabled={!showMonitorPreferencesRetry && (!isTauri() || !monitorPreferencesReady || savingMonitorPreferences || !isValidMonitorPreferences(monitorPreferencesDraft))}
              onClick={monitorPreferencesLoadStatus === "failed" ? () => {
                setMonitorPreferencesError("");
                setMonitorPreferencesLoadStatus("retrying");
              } : undefined}
            >
              {t(showMonitorPreferencesRetry ? "重新读取监控设置" : savingMonitorPreferences ? "正在保存…" : "保存监控设置")}
            </button>
          </form>
          <section className="settings-preferences-group settings-layout-preferences" aria-label={t("工作区布局")}>
            <h3>{t("工作区布局")}</h3>
          <button className="secondary-button" onClick={restoreDefaultWorkspaceLayout}>{t("恢复默认布局")}</button>
          {workspaceLayoutError && <p className="settings-error" role="alert">{t(workspaceLayoutError)}</p>}
          </section>
        </div> : settingsTab === "application-info" ? <div className="settings-content settings-application-info-content">
          <ApplicationInfoCard info={applicationInfo} error={applicationInfoError} />
        </div> : <form className="settings-content mcp-settings" onSubmit={(event) => void saveMcpAccessSettings(event)}>
          <div className="mcp-settings-tabs" role="tablist" aria-label={t("MCP 设置")}>
            <button type="button" role="tab" aria-selected={mcpSettingsSection === "connection"} className={mcpSettingsSection === "connection" ? "active" : ""} onClick={() => setMcpSettingsSection("connection")}>{t("接入方式")}</button>
            <button type="button" role="tab" aria-selected={mcpSettingsSection === "permissions"} className={mcpSettingsSection === "permissions" ? "active" : ""} onClick={() => setMcpSettingsSection("permissions")}>{t("权限管理")}</button>
          </div>
          {mcpSettingsSection === "connection" ? <section className="mcp-connection-settings" aria-label={t("MCP 接入方式")}>
            <div className={`mcp-closed${mcpAccessSettings.enabled ? " enabled" : ""}`}><ShieldCheck size={19} /><div><strong>{!isTauri() ? t("桌面端设置预览") : loadingMcpAccessSettings ? t("正在读取 MCP 状态…") : mcpAccessSettingsError ? t("MCP 状态未知") : mcpAccessSettings.enabled ? t("MCP 访问已开启") : t("MCP 访问已关闭")}</strong><p>{!isTauri() ? t("运行状态和授权数据请在 LiteShell 桌面应用中查看。") : loadingMcpAccessSettings ? t("正在读取本机保存的 MCP 授权。") : mcpAccessSettingsError ? t("读取失败，无法确认当前状态；设置暂不可更改。") : mcpAccessSettings.enabled ? t("外部客户端仅能访问已授权的服务器和操作。") : t("独立 MCP Server 当前会拒绝所有工具调用。")}</p></div></div>
            <div className="mcp-transport-tabs" role="tablist" aria-label={t("接入类型")}>
              <button type="button" role="tab" aria-selected="true" className="active">{t("本地 stdio")}</button>
              <button type="button" role="tab" aria-selected="false" disabled>{t("HTTP 服务")} <span>{t("暂未提供")}</span></button>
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
          <label className="setting-row settings-toggle-row mcp-global-toggle"><span className="mcp-global-label"><strong>{t("启用 MCP 访问")}</strong><small>{t("关闭后，外部客户端的所有工具调用都会被拒绝")}</small></span><span className="settings-switch-control"><input className="settings-switch-input" type="checkbox" checked={mcpAccessSettingsDraft.enabled} disabled={!isTauri() || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)} onChange={(event) => { setMcpAccessSettingsSaved(false); setMcpAccessSettingsDraft((current) => ({ ...current, enabled: event.target.checked })); }} /><span className="settings-switch" aria-hidden="true"><span /></span></span></label>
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
                <label className="mcp-command-action settings-toggle-row"><span>{t("允许逐次审批的 Shell 命令")}</span><span className="settings-switch-control"><input className="settings-switch-input" type="checkbox" aria-label={t("允许 MCP 为 {name} 请求执行 Shell 命令").replace("{name}", host.name)} checked={host.shellCommandEnabled} disabled={!isTauri() || loadingMcpAccessSettings || savingMcpAccessSettings || Boolean(mcpAccessSettingsError)} onChange={(event) => { setMcpAccessSettingsSaved(false); setMcpAccessSettingsDraft((current) => ({ ...current, hosts: current.hosts.map((item) => item.hostId === host.hostId ? { ...item, shellCommandEnabled: event.target.checked } : item) })); }} /><span className="settings-switch" aria-hidden="true"><span /></span></span></label>
              </details>}
            </div>)}
          </div>
          <div className="mcp-audit-link">
            <div><strong>{t("调用审计")}</strong><span>{t("集中查看最近 50 条 MCP 工具调用记录")}</span></div>
            <button className="secondary-button" type="button" onClick={() => { if (mcpAuditExpanded) setMcpAuditExpanded(false); else openMcpAuditLog(); }}><History size={14} />{t(mcpAuditExpanded ? "收起调用记录" : "查看调用记录")}</button>
          </div>
          {mcpAuditExpanded && <section className="log-pane mcp-audit-settings" aria-label={t("MCP 调用记录")}>
            <div className="log-pane-heading"><div><h2>{t("MCP 调用记录")}</h2><p>{t("最近 50 条工具调用；远程文件内容和命令输出不会显示在审计中。")}</p></div><div className="log-pane-actions"><label className="log-audit-search"><Search size={14} aria-hidden="true" /><input type="search" aria-label={t("筛选 MCP 调用")} placeholder={t("搜索主机、工具、客户端或操作")} value={mcpAuditSearch} onChange={(event) => setMcpAuditSearch(event.target.value)} /></label><button className="secondary-button" type="button" onClick={() => void loadMcpAuditEvents()} disabled={!isTauri() || loadingMcpAudit}><RotateCcw size={14} />{loadingMcpAudit ? t("正在读取…") : t("刷新")}</button></div></div>
            {loadingMcpAudit && mcpAuditEvents.length === 0 && <p className="log-pane-state" role="status">{t("正在读取本机审计记录…")}</p>}
            {mcpAuditError && <p className="log-pane-error" role="alert">{t(mcpAuditError)}</p>}
            {!loadingMcpAudit && !mcpAuditError && mcpAuditEvents.length === 0 && <div className="log-pane-empty"><History size={23} aria-hidden="true" /><strong>{t("还没有 MCP 调用记录")}</strong><span>{t("外部客户端调用 LiteShell MCP 工具后，记录会显示在这里。")}</span></div>}
            {mcpAuditEvents.length > 0 && visibleMcpAuditEvents.length === 0 && <div className="log-pane-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有匹配的 MCP 记录")}</strong><span>{t("尝试更换关键词，或清空搜索。")}</span></div>}
            {visibleMcpAuditEvents.length > 0 && <div className="log-list">{visibleMcpAuditEvents.map((event) => <article className="log-row" key={event.id}>
              <div className="log-event-content"><div className="log-event-heading"><strong>{event.toolName}</strong><span className={mcpAuditStatusClass(event)}>{t(formatMcpAuditDecision(event.authorizationDecision))} · {t(formatMcpAuditResult(event.executionResult))}</span></div>
                <p className="log-event-summary"><strong>{event.hostName ?? event.hostId ?? t("无目标主机")}</strong><span>{t(event.operationSummary)}</span></p>
                <div className="log-event-meta"><time dateTime={normalizeAuditTime(event.recordedAt)}>{formatAuditTime(event.recordedAt, applicationPreferences.locale)}</time><span>{event.clientId ?? t("客户端未提供名称")}</span><span>{event.durationMs} ms</span>{event.errorKind && <span>{t("错误：")}{event.errorKind}</span>}</div>
              </div>
            </article>)}</div>}
          </section>}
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
      </section>}
        </section>
      </div>

      {sessionContextMenu && contextMenuSession && <div ref={sessionContextMenuRef} className="session-context-menu" role="menu" aria-label={`${getTerminalLabel(contextMenuSession)} ${t("标签操作")}`} style={{ left: sessionContextMenu.x, top: sessionContextMenu.y }} onContextMenu={(event) => event.preventDefault()}>
        <button type="button" role="menuitem" onClick={() => {
          setSessionContextMenu(null);
          duplicateTerminal(contextMenuSession);
        }}><Copy size={15} aria-hidden="true" />{t("复制标签")}</button>
      </div>}

      {mcpApprovalError && mcpApprovalRequests.length === 0 && <div className="mcp-approval-error-banner" role="alert">{t(mcpApprovalError)}</div>}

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

      {workspaceSwitcherOpen && <WorkspaceSwitcher
        targets={getSwitcherTargets()}
        loading={loadingConnections}
        error={connectionError}
        onActivate={activateSwitcherTarget}
        onNewConnection={() => openConnectionDialog()}
        onClose={() => setWorkspaceSwitcherOpen(false)}
      />}
      {connectionDialogOpen && <ConnectionDialog key={editingConnection?.id ?? "new"} connection={editingConnection} initialValues={connectionDialogInitialValues} groups={groups} defaultConnectTimeoutSecs={connectionPreferences.defaultConnectTimeoutSecs} defaultAutoReconnect={connectionPreferences.defaultAutoReconnect} onClose={closeConnectionDialog} onSaved={onConnectionSaved} />}
      {movingConnection && <MoveGroupDialog key={movingConnection.id} connection={movingConnection} groups={groups} onClose={() => setMovingConnection(null)} onMove={(groupId) => moveConnectionToGroup(movingConnection, groupId)} />}
      {groupDialogOpen && <GroupDialog key={editingGroup?.id ?? "new"} group={editingGroup} onClose={() => setGroupDialogOpen(false)} onSaved={onGroupSaved} onNotify={notifyToast} />}
      <ToastViewport notices={toastNotices} onDismiss={dismissToast} />
      <MessageDialogHost />
      <TooltipLayer />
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
  return <span className={`state-dot ${stateClass}`} role="img" aria-label={label} data-tooltip={label} />;
}

type ServerMetrics = {
  hostname: string | null;
  osName: string | null;
  kernelRelease: string | null;
  architecture: string | null;
  cpuModel: string | null;
  cpuCoreCount: number | null;
  uptimeSeconds: number | null;
  loadAverage: [number, number, number] | null;
  cpuUsagePercent: number | null;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryUsagePercent: number | null;
  swapTotalBytes: number | null;
  swapUsedBytes: number | null;
  swapUsagePercent: number | null;
  networkReceiveBytesPerSecond: number | null;
  networkTransmitBytesPerSecond: number | null;
  networkInterfaces: { name: string; receiveBytesPerSecond: number | null; transmitBytesPerSecond: number | null }[];
  processes?: { pid: number; name: string; cpuUsagePercent: number; memoryUsedBytes: number }[] | null;
  disks: { mountPoint: string; totalBytes: number; usedBytes: number; usagePercent: number | null }[];
};
type ServerMetricsResult =
  | { status: "collected"; metrics: ServerMetrics; sampledAtUnixMs?: number }
  | { status: "authentication_rejected" }
  | SftpHostKeyEvent;

function Monitor({ host, sessionStatus, samplingEnabled, cacheKey, cachedSample, reloadKey, preferences, onMetricsCollected, onSampleInvalidated, onHostKeyRequired }: {
  host: Connection;
  sessionStatus: MonitorSessionStatus;
  samplingEnabled: boolean;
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
  const [processSort, setProcessSort] = useState<"cpu" | "memory">("cpu");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [networkInterface, setNetworkInterface] = useState("");
  const [refreshCount, setRefreshCount] = useState(0);
  const [copiedAddress, setCopiedAddress] = useState("");
  const [copyError, setCopyError] = useState("");
  const refreshIntervalMs = preferences.refreshIntervalSecs * 1000;
  const error = samplingEnabled && monitorError?.hostId === host.id ? monitorError.message : "";

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    let shouldRetry = true;
    if (!isTauri() || !samplingEnabled) {
      return () => { cancelled = true; };
    }
    const loadMetrics = async () => {
      setLoading(true);
      try {
        const result = await invoke<ServerMetricsResult>("get_server_metrics", { id: host.id });
        if (cancelled) return;
        switch (result.status) {
          case "collected":
            onMetricsCollected(cacheKey, { metrics: result.metrics, updatedAt: result.sampledAtUnixMs ?? Date.now() });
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
  }, [cacheKey, host.id, host.hostname, host.port, host.username, host.connectTimeoutSecs, host.authKind, onHostKeyRequired, onMetricsCollected, onSampleInvalidated, refreshIntervalMs, refreshCount, reloadKey, samplingEnabled]);

  const metrics = samplingEnabled ? cachedSample?.metrics ?? null : null;
  const updatedAt = cachedSample ? new Date(cachedSample.updatedAt) : null;
  const isLoading = samplingEnabled && loading;
  const alerts = metrics ? getMonitorAlerts(metrics, preferences, t) : [];
  const selectedInterface = metrics?.networkInterfaces.find((value) => value.name === networkInterface);
  const activeInterfaceName = selectedInterface?.name ?? "";
  const receiveRate = selectedInterface ? selectedInterface.receiveBytesPerSecond : metrics?.networkReceiveBytesPerSecond ?? null;
  const transmitRate = selectedInterface ? selectedInterface.transmitBytesPerSecond : metrics?.networkTransmitBytesPerSecond ?? null;
  const processes = [...(metrics?.processes ?? [])]
    .sort((left, right) => (processSort === "cpu"
      ? right.cpuUsagePercent - left.cpuUsagePercent
      : right.memoryUsedBytes - left.memoryUsedBytes) || left.pid - right.pid)
    .slice(0, 5);
  const copyAddress = async () => {
    setCopyError("");
    try {
      await navigator.clipboard.writeText(host.hostname);
      setCopiedAddress(host.hostname);
    } catch {
      setCopyError(t("无法复制服务器地址"));
    }
  };
  const monitorStatus = error ? { label: t("采集异常"), state: "error" }
    : sessionStatus === "connecting" ? { label: t("连接中"), state: "connecting" }
      : sessionStatus !== "connected" ? { label: t("已断开"), state: "offline" }
        : isLoading ? { label: t(metrics ? "更新中" : "采集中"), state: "connecting" }
          : alerts.length > 0 ? { label: t("资源告警"), state: "warning" }
            : metrics ? { label: t("采集正常"), state: "online" }
            : { label: t("等待采集"), state: "offline" };
  return <aside className="monitor" aria-label={t("服务器监控")}>
    <div className="monitor-host"><strong>{host.name}</strong>
      <div className="monitor-address"><span>{t("地址")}</span><b>{host.hostname}</b><button type="button" onClick={() => void copyAddress()} aria-label={t("复制服务器地址")}>{copiedAddress === host.hostname ? t("已复制") : t("复制")}</button></div>
    </div>
    {copyError && <div className="monitor-error" role="alert">{copyError}</div>}
    {!isTauri()
      ? <div className="monitor-offline"><Server size={26} /><span>{t("请在 LiteShell 桌面应用中查看实时监控")}</span></div>
      : <div className="monitor-content">
          {error && <div className="monitor-error" role="alert">{t(error)}</div>}
          {alerts.length > 0 && <div className="monitor-alert" role="alert"><strong>{t("资源告警")}</strong><ul>{alerts.map((alert) => <li key={alert}>{alert}</li>)}</ul></div>}
          {sessionStatus === "connecting" && <div className="monitor-loading" role="status">{t("连接后开始采集监控指标")}</div>}
          {sessionStatus === "disconnected" && <div className="monitor-loading" role="status">{t("终端已断开，监控采集已暂停")}</div>}
          {sessionStatus === "connected" && isLoading && !metrics && <div className="monitor-loading" role="status">{t("正在读取服务器指标…")}</div>}
          {cachedSample && metrics && <>
            <details className="monitor-block" open>
              <summary>{t("资源占用")}</summary>
              <MonitorMeter label={t("CPU 使用率")} percent={metrics.cpuUsagePercent} threshold={preferences.cpuAlertPercent} tone="cpu" />
              <MonitorMeter label={t("内存")} percent={metrics.memoryUsagePercent} threshold={preferences.memoryAlertPercent} tone="memory" detail={`${formatMetricBytes(metrics.memoryUsedBytes)} / ${formatMetricBytes(metrics.memoryTotalBytes)}`} />
              <MonitorMeter label="Swap" percent={metrics.swapUsagePercent} tone="swap" detail={metrics.swapTotalBytes === 0 ? t("未启用") : `${formatMetricBytes(metrics.swapUsedBytes)} / ${formatMetricBytes(metrics.swapTotalBytes)}`} emptyLabel={metrics.swapTotalBytes === 0 ? "—" : t("不可用")} />
            </details>
            <details className="monitor-block monitor-system">
              <summary>{t("系统信息")}</summary>
              <dl>
                <div><dt>{t("系统")}</dt><dd>{metrics.osName ?? "—"}</dd></div>
                <div><dt>{t("内核")}</dt><dd>{metrics.kernelRelease ?? "—"}</dd></div>
                <div><dt>{t("架构")}</dt><dd>{metrics.architecture ?? "—"}</dd></div>
                <div><dt>CPU</dt><dd className="monitor-cpu-info"><span>{metrics.cpuModel ?? "—"}</span>{metrics.cpuCoreCount !== null && <b>{t("{count} 核").replace("{count}", String(metrics.cpuCoreCount))}</b>}</dd></div>
                <div><dt>{t("运行")}</dt><dd>{formatMonitorUptime(metrics.uptimeSeconds, t)}</dd></div>
                <div><dt>{t("负载")}</dt><dd>{metrics.loadAverage?.map((value) => value.toFixed(2)).join(" / ") ?? "—"}</dd></div>
              </dl>
            </details>
            <details className="monitor-block monitor-processes" open>
              <summary>{t("进程排行")}</summary>
              <div className="monitor-block-controls">
                <select aria-label={t("进程排序")} value={processSort} onChange={(event) => setProcessSort(event.target.value === "memory" ? "memory" : "cpu")}><option value="cpu">{t("CPU 占用")}</option><option value="memory">{t("内存占用")}</option></select>
                <button type="button" className="icon-button" aria-label={t("刷新进程")} data-tooltip={t("刷新进程")} disabled={loading || !samplingEnabled} onClick={() => setRefreshCount((value) => value + 1)}><RotateCcw size={13} /></button>
              </div>
              {processes.length > 0 ? <table className="monitor-process-table"><thead><tr><th scope="col">CPU</th><th scope="col">{t("内存")}</th><th scope="col">PID</th><th scope="col">{t("进程")}</th></tr></thead><tbody>
                {processes.map((process) => <tr key={process.pid}><td>{process.cpuUsagePercent.toFixed(1)}%</td><td>{formatMetricBytes(process.memoryUsedBytes)}</td><td>{process.pid}</td><td>{process.name}</td></tr>)}
              </tbody></table> : <p className="monitor-empty">{t("进程信息不可用")}</p>}
            </details>
            <details className="monitor-block" open>
              <summary>{t("网络流量")}</summary>
              <div className="monitor-block-controls"><select aria-label={t("选择网卡")} value={activeInterfaceName} onChange={(event) => setNetworkInterface(event.target.value)}><option value="">{t("全部网卡")}</option>{metrics.networkInterfaces.map((network) => <option key={network.name} value={network.name}>{network.name}</option>)}</select></div>
              <div className="monitor-network-row receive"><span>{t("接收")}</span><strong>{formatMetricRate(receiveRate, t)}</strong></div>
              <div className="monitor-network-row send"><span>{t("发送")}</span><strong>{formatMetricRate(transmitRate, t)}</strong></div>
              <MonitorNetworkTrend samples={cachedSample.recentSamples ?? [cachedSample]} interfaceName={activeInterfaceName} t={t} formatRate={(value) => formatMetricRate(value, t)} />
            </details>
            <details className="monitor-block" open>
              <summary>{t("磁盘空间")}</summary>
              {metrics.disks.length > 0 ? metrics.disks.map((disk) => <MonitorMeter key={disk.mountPoint} label={disk.mountPoint} percent={disk.usagePercent} threshold={preferences.diskAlertPercent} tone="disk" detail={`${formatMetricBytes(disk.usedBytes)} / ${formatMetricBytes(disk.totalBytes)}`} />) : <p className="monitor-empty">{t("磁盘信息不可用")}</p>}
            </details>
          </>}
          {sessionStatus === "connected" && !metrics && !isLoading && !error && <div className="monitor-loading">{t("等待服务器指标")}</div>}
          <details className="monitor-block monitor-history-disclosure" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
            <summary>{t("历史趋势")}</summary>
            {historyOpen && <MonitorTrend hostId={host.id} retentionDays={preferences.historyRetentionDays} currentSample={cachedSample} t={t} />}
          </details>
        </div>}
    <div className="monitor-updated" role="status">
      <div><span className={`state-dot ${monitorStatus.state}`} /><span>{monitorStatus.label}</span>{samplingEnabled && <span className="monitor-refresh-interval">{t("每 {seconds} 秒刷新").replace("{seconds}", String(preferences.refreshIntervalSecs))}</span>}</div>
      {(updatedAt || samplingEnabled) && <span>{updatedAt ? `${t("更新于")} ${updatedAt.toLocaleTimeString(locale === "en_us" ? "en-US" : "zh-CN")}` : t("等待首次采样")}</span>}
    </div>
  </aside>;
}

function MonitorMeter({ label, percent, detail, threshold = 90, tone, emptyLabel }: {
  label: string;
  percent: number | null;
  detail?: string;
  threshold?: number;
  tone: string;
  emptyLabel?: string;
}) {
  const t = useLocaleText();
  const value = percent !== null && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
  return <div className={`monitor-resource ${tone}${value !== null && value >= threshold ? " is-alert" : ""}`}>
    <div className="monitor-resource-label"><span>{label}</span><strong>{value === null ? emptyLabel ?? t("采集中") : `${value.toFixed(1)}%`}</strong></div>
    <div className="monitor-meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value ?? undefined}><span style={{ width: `${value ?? 0}%` }} /></div>
    {detail && <div className="monitor-resource-capacity">{detail}</div>}
  </div>;
}

function formatMonitorUptime(seconds: number | null, t: (text: string) => string): string {
  if (seconds === null) return "—";
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  return days > 0
    ? t("{days} 天 {hours} 小时").replace("{days}", String(days)).replace("{hours}", String(hours))
    : t("{hours} 小时 {minutes} 分钟").replace("{hours}", String(hours)).replace("{minutes}", String(minutes));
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
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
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
  collapsedGroupIds,
  filteredHosts,
  loading,
  error,
  search,
  actionMessage,
  sshConfigImportOpen,
  importedSshConfigAliases,
  importedSshConnections,
  searchInputRef,
  sessions,
  onSearchChange,
  onConnect,
  onSshConfigImportOpenChange,
  onUseImportedSshHost,
  onManageGroup,
  onToggleGroup,
  onToggleFavorite,
  onEditConnection,
  onMoveConnection,
  onDeleteConnection,
  onRetryLoad,
  onClearSearch,
}: {
  hosts: Connection[];
  groups: ConnectionGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  filteredHosts: Connection[];
  sessions: TerminalSessionEntry[];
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
  onSshConfigImportOpenChange: (open: boolean) => void;
  onUseImportedSshHost: (host: OpenSshConfigHost) => void;
  onManageGroup: (group: ConnectionGroup) => void;
  onToggleGroup: (groupId: string) => void;
  onToggleFavorite: (host: Connection) => void;
  onEditConnection: (host: Connection) => void;
  onMoveConnection: (host: Connection) => void;
  onDeleteConnection: (host: Connection) => void;
  onRetryLoad: () => void;
  onClearSearch: () => void;
}) {
  const t = useLocaleText();
  const visibleHosts = filteredHosts;
  const searching = search.trim().length > 0;
  const knownGroupIds = new Set(groups.map((group) => group.id));
  const orphanGroupIds = [...new Set(visibleHosts.map((host) => host.groupId).filter((id): id is string => id !== null && id !== "" && !knownGroupIds.has(id)))];
  const unassignedHosts = visibleHosts.filter((host) => !host.groupId);
  const pickerGroups = [
    ...groups.map((group) => ({ id: group.id, name: group.name, group })),
    ...orphanGroupIds.map((id) => ({ id, name: visibleHosts.find((host) => host.groupId === id)?.groupName ?? "其他分组", group: null })),
  ];
  const closeConnectionMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const menu = event.currentTarget.closest("details");
    if (menu instanceof HTMLDetailsElement) menu.open = false;
  };
  const renderHost = (host: Connection) => <div className="quick-connect-item" key={host.id}>
    <button type="button" className="quick-connect-entry" aria-label={t("连接到 {name}").replace("{name}", host.name)} onClick={() => onConnect(host)}>
      <span className="quick-connect-icon"><Server size={17} aria-hidden="true" /></span>
      <span className="quick-connect-copy"><strong><span title={host.name}>{host.name}</span>{host.favorite && <Star size={13} fill="currentColor" aria-label={t("已收藏")} />}</strong><small title={`${host.hostname}:${host.port}`}>{host.hostname}:{host.port}</small></span>
      <ConnectionState sessions={sessions} hostId={host.id} />
      <span className="quick-connect-action"><SquareTerminal size={15} aria-hidden="true" />{t("连接")}</span>
    </button>
    <details className="quick-connect-menu">
      <summary aria-label={t("管理连接 {name}").replace("{name}", host.name)} data-tooltip={t("连接选项")}><MoreHorizontal size={17} /></summary>
      <div className="quick-connect-menu-items">
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onToggleFavorite(host); }}><Star size={14} />{host.favorite ? t("取消收藏") : t("收藏")}</button>
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onEditConnection(host); }}><Pencil size={14} />{t("编辑连接")}</button>
        {(groups.length > 0 || host.groupId) && <button type="button" onClick={(event) => { closeConnectionMenu(event); onMoveConnection(host); }}><Folder size={14} />{t("移动到分组")}</button>}
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onDeleteConnection(host); }}><Trash2 size={14} />{t("删除连接")}</button>
      </div>
    </details>
    {actionMessage?.hostId === host.id && <p className="quick-connect-error" role="alert">{t(actionMessage.message)}</p>}
  </div>;

  return <aside className="connection-picker">
    <section className="connection-picker-content" aria-label={t("服务器列表")}>
      <header className="connection-picker-heading">
        <div><h2>{t("服务器列表")}</h2><p>{t("连接已保存的服务器，开始远程工作")}</p></div>
      </header>
        {(loading || hosts.length > 0 || searching) && <div className="connection-picker-toolbar">
          <label className="connection-picker-search"><Search size={17} /><input ref={searchInputRef} aria-label={t("搜索服务器")} placeholder={t("搜索名称、地址或分组…")} value={search} onChange={(event) => onSearchChange(event.target.value)} /></label>
        </div>}
      {loading && <p className="connection-picker-message" role="status">{t("正在读取已保存的服务器…")}</p>}
      {error && <>
        <p className="connection-picker-message connection-picker-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>
        <button className="secondary-button connection-list-retry" type="button" aria-disabled={loading || undefined} onClick={onRetryLoad}>{t("重新读取连接列表")}</button>
      </>}
      {!loading && !error && searching && visibleHosts.length === 0 && <div className="connection-picker-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有匹配的服务器")}</strong><button type="button" className="text-tool" onClick={onClearSearch}>{t("清除搜索")}</button></div>}
      {!loading && !error && !searching && hosts.length === 0 && groups.length === 0 && <div className="connection-picker-empty connection-picker-empty-onboarding"><span className="connection-picker-empty-icon"><Server size={22} aria-hidden="true" /></span><strong>{t("暂无服务器")}</strong></div>}
      {!loading && !error && (pickerGroups.length > 0 || unassignedHosts.length > 0) && <div className="quick-connect-list">
        {pickerGroups.map(({ id, name, group }) => {
          const groupHosts = visibleHosts.filter((host) => host.groupId === id);
          if (searching && groupHosts.length === 0) return null;
          const collapsed = !searching && collapsedGroupIds.has(id);
          const groupTitle = <>
            {collapsed ? <Folder size={16} aria-hidden="true" /> : <FolderOpen size={16} aria-hidden="true" />}
            <strong>{name}</strong><span>{groupHosts.length}</span>
          </>;
          return <section className="quick-connect-section" key={id}>
            <header className="quick-connect-section-heading">
              {searching
                ? <div className="quick-connect-section-title">{groupTitle}</div>
                : <button type="button" className="quick-connect-section-title quick-connect-group-toggle" aria-label={t(collapsed ? "展开分组 {name}" : "收起分组 {name}").replace("{name}", name)} aria-expanded={!collapsed} onClick={() => onToggleGroup(id)}>{groupTitle}</button>}
              {group && <button type="button" className="quick-connect-group-manage" aria-label={t("管理分组 {name}").replace("{name}", name)} data-tooltip={t("管理分组")} onClick={() => onManageGroup(group)}><MoreHorizontal size={17} /></button>}
            </header>
            {!collapsed && <div className="quick-connect-section-hosts">
              {groupHosts.length === 0
                ? <p className="quick-connect-empty-group">{t("分组为空")}</p>
                : groupHosts.map(renderHost)}
            </div>}
          </section>;
        })}
        {unassignedHosts.length > 0 && <div className={`quick-connect-unassigned-list${pickerGroups.length > 0 ? " quick-connect-unassigned-list-separated" : ""}`}>
          {unassignedHosts.map(renderHost)}
        </div>}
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
  </aside>;
}

function HomeDashboard({ hosts, sessions, loading, error, onConnect, onRetryLoad }: {
  hosts: Connection[];
  sessions: TerminalSessionEntry[];
  loading: boolean;
  error: string;
  onConnect: (host: Connection) => void;
  onRetryLoad: () => void;
}) {
  const t = useLocaleText();
  const recentHosts = hosts.filter((host) => host.lastConnectedAt).sort((left, right) => (right.lastConnectedAt ?? "").localeCompare(left.lastConnectedAt ?? ""));
  const quickHosts = (recentHosts.length > 0 ? recentHosts : hosts).slice(0, 5);
  const connectedSessions = sessions.filter((session) => session.status === "connected").length;
  return <section className="home-dashboard" aria-labelledby="home-dashboard-title">
    <header className="home-dashboard-header">
      <h2 id="home-dashboard-title">{t(recentHosts.length > 0 ? "最近连接" : "快速连接")}</h2>
      <dl className="home-dashboard-stats">
        <div><dt>{t("已保存服务器")}</dt><dd>{hosts.length}</dd></div>
        <div><dt>{t("打开的终端")}</dt><dd>{sessions.length}</dd></div>
        <div><dt>{t("已连接")}</dt><dd>{connectedSessions}</dd></div>
      </dl>
    </header>
    <div className="home-dashboard-list">
        {loading && <p className="home-dashboard-message" role="status">{t("正在读取已保存的服务器…")}</p>}
        {error && <>
          <p className="home-dashboard-message home-dashboard-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>
          <button className="secondary-button connection-list-retry" type="button" aria-disabled={loading || undefined} onClick={onRetryLoad}>{t("重新读取连接列表")}</button>
        </>}
        {!loading && !error && quickHosts.length === 0 && <div className="home-dashboard-empty"><Server size={21} aria-hidden="true" /><strong>{t("暂无服务器")}</strong></div>}
        {!loading && !error && quickHosts.map((host) => {
          const address = `${host.hostname}:${host.port}`;
          const details = host.groupName ? `${address} · ${host.groupName}` : address;
          return <button key={host.id} type="button" className="home-dashboard-host" onClick={() => onConnect(host)}>
            <span className="home-dashboard-host-icon"><Server size={16} aria-hidden="true" /></span>
            <span className="home-dashboard-host-copy">
              <strong><span>{host.name}</span>{host.favorite && <Star size={12} fill="currentColor" aria-label={t("已收藏")} />}</strong>
              <small title={details}>{details}</small>
            </span>
            <span className="home-dashboard-host-action"><SquareTerminal size={14} aria-hidden="true" />{t("连接")}</span>
          </button>;
        })}
    </div>
  </section>;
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

const connectionSaveFields = ["name", "hostname", "port", "username", "authSecret", "connectTimeoutSecs"] as const;
type ConnectionSaveField = typeof connectionSaveFields[number];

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
  const saveFieldIdPrefix = useId();
  const saveValidationId = `${saveFieldIdPrefix}-error`;
  const authSecretInputId = `${saveFieldIdPrefix}-authSecret`;
  const passphraseInputId = useId();
  const [name, setName] = useState(connection?.name ?? initialValues?.name ?? '');
  const [hostname, setHostname] = useState(connection?.hostname ?? initialValues?.hostname ?? '');
  const [port, setPort] = useState(String(connection?.port ?? initialValues?.port ?? 22));
  const [username, setUsername] = useState(connection?.username ?? initialValues?.username ?? '');
  const [groupId, setGroupId] = useState(connection?.groupId ?? '');
  const [authKind, setAuthKind] = useState<AuthKind>(connection?.authKind ?? initialValues?.authKind ?? 'password');
  const [authSecret, setAuthSecret] = useState('');
  const [authSecretEdited, setAuthSecretEdited] = useState(false);
  const authSecretEditedRef = useRef(false);
  const [privateKeyReadStatus, setPrivateKeyReadStatus] = useState<"idle" | "reading" | "failed">("idle");
  const privateKeyReadRevisionRef = useRef(0);
  const [savedPasswordStatus, setSavedPasswordStatus] = useState<"not-applicable" | "loading" | "available" | "missing" | "error">(
    () => connection?.authKind === "password" && isTauri() ? "loading" : "not-applicable",
  );
  const [passphrase, setPassphrase] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [connectTimeoutSecs, setConnectTimeoutSecs] = useState(String(connection?.connectTimeoutSecs ?? defaultConnectTimeoutSecs));
  const [autoReconnect, setAutoReconnect] = useState(connection?.autoReconnect ?? defaultAutoReconnect);
  const [saving, setSaving] = useState(false);
  const [saveErrorField, setSaveErrorField] = useState<ConnectionSaveField | null>(null);
  const [error, setError] = useState('');
  const [testId] = useState(() => crypto.randomUUID());
  const testDraftRevisionRef = useRef(0);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestMessage, setConnectionTestMessage] = useState<{ kind: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const testFeedbackRef = useRef<HTMLDivElement>(null);
  const testButtonRef = useRef<HTMLButtonElement>(null);
  const connectionActionsRef = useRef<HTMLDivElement>(null);
  const [pendingTestHostKey, setPendingTestHostKey] = useState<{
    hostname: string;
    port: number;
    algorithm: string;
    fingerprint: string;
    previousFingerprint?: string;
  } | null>(null);
  const connectionId = connection?.id;
  const connectionAuthKind = connection?.authKind;
  const secretVisibilityLabel = t(showSecret ? "隐藏密码" : "显示密码");
  const secretVisibilityButton = <button type="button" className="icon-button secret-visibility-toggle" aria-label={secretVisibilityLabel} aria-pressed={showSecret} onClick={() => setShowSecret((visible) => !visible)}>
    {showSecret ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
  </button>;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const feedback = testFeedbackRef.current;
    const actions = connectionActionsRef.current;
    const focused = document.activeElement;
    if (!connectionTestMessage || !dialog?.open || !feedback || !actions
      || (focused !== testButtonRef.current && !feedback.contains(focused))) return;

    const feedbackBounds = feedback.getBoundingClientRect();
    const topOffset = feedbackBounds.top - dialog.getBoundingClientRect().top - 8;
    const bottomOffset = feedbackBounds.bottom - actions.getBoundingClientRect().top + 8;
    if (topOffset < 0) dialog.scrollTop += topOffset;
    else if (bottomOffset > 0) dialog.scrollTop += Math.min(topOffset, bottomOffset);
  }, [connectionTestMessage]);

  const needsSecret = !connection
    || authKind !== connection.authKind
    || (connectionAuthKind === "password" && authKind === "password" && savedPasswordStatus !== "available");
  const portNumber = Number(port);
  const timeoutSeconds = Number(connectTimeoutSecs);
  const fieldErrors: Record<ConnectionSaveField, string> = {
    name: name.trim() ? "" : "请填写连接名称",
    hostname: hostname.trim() ? "" : "请填写主机地址",
    port: Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? "" : "端口需在 1 到 65535 之间",
    username: username.trim() ? "" : "请填写用户名",
    authSecret: needsSecret && !authSecret && privateKeyReadStatus === "idle"
      ? authKind === "password" ? "请填写密码" : "请选择私钥文件"
      : "",
    connectTimeoutSecs: Number.isInteger(timeoutSeconds) && timeoutSeconds >= 1 && timeoutSeconds <= 120
      ? ""
      : "连接超时需在 1 到 120 秒之间",
  };
  const invalidSaveField = saveErrorField && fieldErrors[saveErrorField] ? saveErrorField : null;
  const saveFieldAttributes = (field: ConnectionSaveField) => ({
    id: `${saveFieldIdPrefix}-${field}`,
    name: field,
    "aria-invalid": invalidSaveField === field || undefined,
    "aria-describedby": invalidSaveField === field ? saveValidationId : undefined,
  });
  const saveFieldHint = (field: ConnectionSaveField) => invalidSaveField === field
    ? <small id={saveValidationId} className="connection-save-hint" role="alert">{t(fieldErrors[field])}</small>
    : null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector<HTMLInputElement>('input:not([type=file])')?.focus());
  }, []);

  useEffect(() => {
    if (!connectionId || connectionAuthKind !== 'password' || authKind !== 'password' || !isTauri()) return;
    let cancelled = false;
    void invoke<boolean>('has_connection_password_for_edit', { id: connectionId })
      .then((hasSavedPassword) => {
        if (cancelled) return;
        setSavedPasswordStatus(hasSavedPassword ? "available" : "missing");
        if (authSecretEditedRef.current) return;
        if (!hasSavedPassword) {
          setAuthSecret('');
          setError('无法读取已保存密码，请重新输入');
        } else {
          setError((current) => current === '无法读取已保存密码，请重新输入' ? '' : current);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSavedPasswordStatus("error");
        if (!authSecretEditedRef.current) setError('无法读取已保存密码，请重新输入');
      });
    return () => {
      cancelled = true;
    };
  }, [authKind, connectionAuthKind, connectionId]);

  useEffect(() => () => {
    if (isTauri()) {
      void invoke('clear_connection_test_draft', { testId }).catch(() => undefined);
    }
  }, [testId]);

  const buildDraft = () => ({
    name,
    hostname,
    port: portNumber,
    username,
    groupId: groupId || null,
    jumpHostId: connection?.jumpHostId ?? null,
    authKind,
    authSecret: connection?.authKind === 'password' && authKind === 'password' && !authSecretEdited
      ? null
      : authSecret || null,
    passphrase: passphrase || null,
    connectTimeoutSecs: timeoutSeconds,
    autoReconnect,
  });

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || testingConnection || privateKeyReadStatus !== "idle"
      || (savedPasswordStatus === "loading" && !authSecretEdited)) return;
    const firstInvalidField = connectionSaveFields.find((field) => fieldErrors[field]);
    if (firstInvalidField) {
      const field = event.currentTarget.elements.namedItem(firstInvalidField);
      flushSync(() => setSaveErrorField(firstInvalidField));
      if (field instanceof HTMLInputElement) {
        field.focus({ preventScroll: true });
        const fieldRegion = field.closest(firstInvalidField === "port" ? ".connection-address-fields" : ".form-field");
        fieldRegion?.scrollIntoView({ block: "center", inline: "nearest" });
      }
      return;
    }
    if (!isTauri()) {
      setError('请在 LiteShell 桌面应用中保存连接');
      return;
    }
    setError('');
    setSaveErrorField(null);
    setSaving(true);
    const draft = buildDraft();
    try {
      const saved = connection
        ? await invoke<Connection>('update_connection', { id: connection.id, draft })
        : await invoke<Connection>('create_connection', { draft, draftTestId: testId });
      setAuthSecret('');
      authSecretEditedRef.current = false;
      setAuthSecretEdited(false);
      setPassphrase('');
      setShowSecret(false);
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
    : fieldErrors.hostname
      ? '请先填写主机地址'
      : fieldErrors.username
        ? '请先填写用户名'
        : fieldErrors.port || fieldErrors.connectTimeoutSecs
          || (privateKeyReadStatus !== "idle" || (!connection && !authSecret) ? '请先填写密码或选择私钥文件' : '');

  const invalidateDraftTest = () => {
    testDraftRevisionRef.current += 1;
    setPendingTestHostKey(null);
    setConnectionTestMessage((current) => current ? { kind: 'warning', text: '连接参数已修改，请重新测试' } : null);
  };

  const isCurrentDraftTest = (revision: number) => testDraftRevisionRef.current === revision && dialogRef.current?.open === true;

  const preventRepeatedTestActivation = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.repeat && event.key === "Enter") event.preventDefault();
  };

  const showDraftTestResult = (result: ConnectionTestResult) => {
    switch (result.status) {
      case 'authenticated':
        setPendingTestHostKey(null);
        setConnectionTestMessage({ kind: 'success', text: 'SSH 连接和身份验证成功' });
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

  const performDraftTest = async (revision: number) => {
    const result = await invoke<ConnectionTestResult>('test_connection_draft', { testId, draft: buildDraft() });
    if (isCurrentDraftTest(revision)) showDraftTestResult(result);
  };

  const testDraftConnection = async () => {
    if (testingConnection || saving) return;
    if (testBlockReason) {
      setConnectionTestMessage({ kind: 'error', text: testBlockReason });
      return;
    }
    const revision = testDraftRevisionRef.current;
    setTestingConnection(true);
    setPendingTestHostKey(null);
    setConnectionTestMessage({ kind: 'warning', text: '正在测试 SSH 连接…' });
    try {
      await performDraftTest(revision);
    } catch (testError) {
      if (isCurrentDraftTest(revision)) {
        setConnectionTestMessage({ kind: 'error', text: `SSH 连接测试失败：${String(testError)}` });
      }
    } finally {
      setTestingConnection(false);
    }
  };

  const confirmTestHostKey = async () => {
    if (!pendingTestHostKey || testingConnection || saving) return;
    if (pendingTestHostKey.hostname !== hostname.trim() || pendingTestHostKey.port !== Number(port)) {
      setPendingTestHostKey(null);
      setConnectionTestMessage({ kind: 'error', text: '主机地址或端口已变化，请重新测试并核对指纹' });
      return;
    }
    const revision = testDraftRevisionRef.current;
    setTestingConnection(true);
    try {
      await invoke('confirm_connection_test_host_key', {
        testId,
        hostname: pendingTestHostKey.hostname,
        port: pendingTestHostKey.port,
        algorithm: pendingTestHostKey.algorithm,
        fingerprint: pendingTestHostKey.fingerprint,
      });
      if (!isCurrentDraftTest(revision)) return;
      if (testFeedbackRef.current?.contains(document.activeElement)) {
        testButtonRef.current?.focus({ preventScroll: true });
      }
      setPendingTestHostKey(null);
      setConnectionTestMessage({ kind: 'warning', text: '正在使用已确认的主机密钥重新测试…' });
      await performDraftTest(revision);
    } catch (confirmationError) {
      if (isCurrentDraftTest(revision)) {
        setConnectionTestMessage({ kind: 'error', text: `主机密钥确认失败：${String(confirmationError)}` });
      }
    } finally {
      setTestingConnection(false);
    }
  };

  const changeAuthKind = (nextAuthKind: AuthKind) => {
    invalidateDraftTest();
    privateKeyReadRevisionRef.current += 1;
    setPrivateKeyReadStatus("idle");
    authSecretEditedRef.current = false;
    setAuthSecretEdited(false);
    setSavedPasswordStatus(nextAuthKind === "password" && connectionAuthKind === "password" && isTauri() ? "loading" : "not-applicable");
    setError("");
    setAuthKind(nextAuthKind);
    setAuthSecret('');
    setPassphrase('');
    setShowSecret(false);
  };

  const keepSavedPrivateKey = () => {
    privateKeyReadRevisionRef.current += 1;
    setPrivateKeyReadStatus("idle");
    setError('');
    setAuthSecret('');
    setPassphrase('');
    authSecretEditedRef.current = false;
    setAuthSecretEdited(false);
    const input = fileInputRef.current;
    if (input) {
      input.value = '';
      input.focus({ preventScroll: true });
    }
  };

  const choosePrivateKey = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    const revision = ++privateKeyReadRevisionRef.current;
    const isCurrentRead = () => privateKeyReadRevisionRef.current === revision && dialogRef.current?.open === true;
    invalidateDraftTest();
    authSecretEditedRef.current = true;
    setAuthSecretEdited(true);
    setPrivateKeyReadStatus("reading");
    setAuthSecret('');
    setError('');
    try {
      const contents = await file.text();
      if (!isCurrentRead()) return;
      if (!contents.trim()) {
        input.value = '';
        setPrivateKeyReadStatus("failed");
        setError('私钥文件为空，请重新选择');
        return;
      }
      setAuthSecret(contents);
      setPrivateKeyReadStatus("idle");
    } catch (readError) {
      if (!isCurrentRead()) return;
      input.value = '';
      setPrivateKeyReadStatus("failed");
      setError('无法读取私钥文件：' + String(readError));
    }
  };

  return <dialog ref={dialogRef} className="connection-dialog connection-form-dialog" aria-labelledby="connection-dialog-title" onClose={onClose}>
    <form noValidate onSubmit={handleSubmit}>
      <div className="dialog-heading"><h2 id="connection-dialog-title">{connection ? t("编辑连接") : t("新建连接")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={onClose}><X size={17} /></button></div>
      <div className="form-grid connection-form-grid">
        <div className="form-field">
          <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-name`}>{t("连接名称")}</label>
          <input {...saveFieldAttributes("name")} required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
          {saveFieldHint("name")}
        </div>
        <label className="form-field"><span>{t("分组")}</span><select value={groupId} onChange={(event) => setGroupId(event.target.value)}><option value="">{t("未分组")}</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
        <div className="connection-address-fields">
          <div className="form-field">
            <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-hostname`}>{t("主机地址")}</label>
            <input {...saveFieldAttributes("hostname")} required maxLength={253} value={hostname} onChange={(event) => { setHostname(event.target.value); invalidateDraftTest(); }} autoCapitalize="none" />
            {saveFieldHint("hostname")}
          </div>
          <div className="form-field">
            <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-port`}>{t("端口")}</label>
            <input {...saveFieldAttributes("port")} required type="text" inputMode="numeric" maxLength={5} value={port} onChange={(event) => { setPort(event.target.value); invalidateDraftTest(); }} />
          </div>
          {saveFieldHint("port")}
        </div>
        <div className="form-field">
          <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-username`}>{t("用户名")}</label>
          <input {...saveFieldAttributes("username")} required maxLength={255} value={username} onChange={(event) => { setUsername(event.target.value); invalidateDraftTest(); }} autoCapitalize="none" />
          {saveFieldHint("username")}
        </div>
        <label className="form-field"><span>{t("认证方式")}</span><select value={authKind} onChange={(event) => changeAuthKind(event.target.value as AuthKind)}><option value="password">{t("密码")}</option><option value="private_key">{t("SSH 私钥")}</option></select></label>
      </div>
      {authKind === 'password' ? <div className="form-field">
        <label className="form-field-label" htmlFor={authSecretInputId}>{t("密码")}{!needsSecret && t("（留空表示不更改）")}</label>
        <div className="secret-input-control"><input {...saveFieldAttributes("authSecret")} type={showSecret ? "text" : "password"} autoComplete="new-password" value={authSecret} onChange={(event) => { invalidateDraftTest(); authSecretEditedRef.current = true; setAuthSecretEdited(true); setAuthSecret(event.target.value); setError(""); }} required={needsSecret} />{secretVisibilityButton}</div>
        {saveFieldHint("authSecret")}
      </div> : <>
        <div className="form-field">
          <label className="form-field-label" htmlFor={authSecretInputId}>{t("OpenSSH 私钥文件")}{!needsSecret && t("（留空表示不更改）")}</label>
          <input {...saveFieldAttributes("authSecret")} key={authKind} ref={fileInputRef} type="file" accept=".pem,.key,id_rsa,id_ed25519,id_ecdsa" onChange={(event) => void choosePrivateKey(event)} required={needsSecret} />
          {saveFieldHint("authSecret")}
          {privateKeyReadStatus === "reading" ? <small className="field-status" role="status">{t("正在读取私钥文件…")}</small>
            : privateKeyReadStatus === "idle" && <small className="field-status">{authSecret ? t("已读取私钥文件，保存后内容只写入 Windows 凭据管理器") : connectionAuthKind === "private_key" ? t("不读取或显示已保存的私钥") : t("支持常见 OpenSSH 私钥格式")}</small>}
        </div>
        {connectionAuthKind === "private_key" && privateKeyReadStatus !== "idle" && <button type="button" className="secondary-button" onClick={keepSavedPrivateKey}>{t("保留已保存的私钥")}</button>}
        <div className="form-field"><label className="form-field-label" htmlFor={passphraseInputId}>{t("私钥口令")}</label><div className="secret-input-control"><input id={passphraseInputId} type={showSecret ? "text" : "password"} autoComplete="new-password" value={passphrase} onChange={(event) => { setPassphrase(event.target.value); invalidateDraftTest(); }} />{secretVisibilityButton}</div></div>
      </>}
      <div className="form-grid connection-advanced">
        <div className="form-field">
          <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-connectTimeoutSecs`}>{t("连接超时（秒）")}</label>
          <input {...saveFieldAttributes("connectTimeoutSecs")} required type="number" min="1" max="120" value={connectTimeoutSecs} onChange={(event) => { setConnectTimeoutSecs(event.target.value); invalidateDraftTest(); }} />
          {saveFieldHint("connectTimeoutSecs")}
        </div>
        <label className="setting-row form-checkbox"><span>{t("断线后自动重连")}</span><input type="checkbox" checked={autoReconnect} onChange={(event) => setAutoReconnect(event.target.checked)} /></label>
      </div>
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {!connection && connectionTestMessage && <div ref={testFeedbackRef} className={`connection-test-status ${connectionTestMessage.kind}`} role={connectionTestMessage.kind === 'error' ? 'alert' : 'status'}>
        <p>{t(connectionTestMessage.text)}</p>
        {pendingTestHostKey && <>
          {pendingTestHostKey.previousFingerprint && <div><strong>{t("上次确认的指纹")}</strong><code>{pendingTestHostKey.previousFingerprint}</code></div>}
          <div><strong>{pendingTestHostKey.previousFingerprint ? t("当前指纹") : t("服务器指纹")} · {pendingTestHostKey.algorithm}</strong><code>{pendingTestHostKey.fingerprint}</code></div>
          <button type="button" className="secondary-button connection-test-button" aria-disabled={testingConnection || undefined} onKeyDown={preventRepeatedTestActivation} onClick={() => void confirmTestHostKey()}>
            {testingConnection ? t("正在确认…") : pendingTestHostKey.previousFingerprint ? t("核对新指纹并继续测试") : t("核对指纹并继续测试")}
          </button>
        </>}
      </div>}
      {!isTauri() && <p className="dialog-note">{t("连接配置只能在 LiteShell 桌面应用中保存。")}</p>}
      <div ref={connectionActionsRef} className="dialog-actions">
        {!connection && <button ref={testButtonRef} type="button" className="secondary-button connection-test-button" disabled={Boolean(testBlockReason) || saving} aria-disabled={testingConnection || undefined} onKeyDown={preventRepeatedTestActivation} onClick={() => void testDraftConnection()}>{testingConnection ? t("正在测试…") : t("测试连接")}</button>}
        <span className="statusbar-spacer" />
        <button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={!isTauri() || saving || testingConnection || privateKeyReadStatus !== "idle" || (savedPasswordStatus === "loading" && !authSecretEdited)}>{saving ? t("正在保存…") : connection ? t("保存更改") : t("保存连接")}</button>
      </div>
    </form>
  </dialog>;
}

function GroupDialog({ group, onClose, onSaved, onNotify }: {
  group: ConnectionGroup | null;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (notice: ToastNoticeInput) => void;
}) {
  const { confirm } = useMessageDialogs();
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(group?.name ?? '');
  const [nameError, setNameError] = useState('');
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
    setNameError('');
    try {
      if (group) await invoke('rename_group', { groupId: group.id, name });
      else await invoke('create_group', { name });
      if (group) onNotify({ kind: "success", title: t("分组已更新"), message: name.trim() });
      onSaved();
    } catch (saveError) {
      if (isDuplicateGroupNameError(saveError)) setNameError("分组已存在");
      else setError(String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!group || !(await confirm({ title: t("删除分组"), message: t("分组删除确认").replace("{name}", group.name).replace("{count}", String(group.connectionCount)), kind: "warning" }))) return;
    setSaving(true);
    setError('');
    setNameError('');
    try {
      await invoke('delete_group', { groupId: group.id });
      onNotify({ kind: "success", title: t("分组已删除"), message: group.name });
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
      <label className="form-field"><span>{t("分组名称")}</span><input required maxLength={64} value={name} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? "group-name-error" : undefined} onChange={(event) => { setName(event.target.value); setNameError(''); setError(''); }} /></label>
      {nameError && <p id="group-name-error" className="form-error group-dialog-field-error" role="alert">{t(nameError)}</p>}
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中管理分组。")}</p>}
      <div className="dialog-actions group-dialog-actions">{group && <button type="button" className="danger-button" disabled={saving || !isTauri()} onClick={() => void remove()}>{t("删除分组")}</button>}<span className="statusbar-spacer" /><button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button><button type="submit" className="primary-button" disabled={saving || !isTauri() || !name.trim()}>{saving ? t("正在保存…") : t("保存")}</button></div>
    </form>
  </dialog>;
}

export default App;
