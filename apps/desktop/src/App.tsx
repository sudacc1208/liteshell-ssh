import {
  lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties,
  type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getAllWebviewWindows } from "@tauri-apps/api/webviewWindow";
import { resolveTerminalDirectory, type TerminalDirectory } from "./features/terminal/terminalDirectory";
import type { TerminalSessionResult } from "./features/terminal/TerminalSession";
import { shouldSampleSelectedHostMetrics } from "./features/monitor/monitorSampling";
import { CommandSnippetDialog } from "./features/terminal/CommandSnippetDialog";
import { CommandHistoryButton } from "./features/terminal/CommandHistoryDialog";
import { SshConfigImportDialog } from "./features/connections/SshConfigImportDialog";
import { WorkspaceSwitcher, type SwitcherTarget } from "./features/connections/WorkspaceSwitcher";
import { HomeDashboard } from "./features/connections/HomeDashboard";
import { type Connection, type SshAddress, type ConnectionGroup, type SessionStatus, preferredSessionsByHost } from "./features/connections/connection";
import { ConnectionState } from "./features/connections/ConnectionState";
import { ConnectionDialog, type ConnectionDialogInitialValues } from "./features/connections/ConnectionDialog";
import { ConnectionPicker } from "./features/connections/ConnectionPicker";
import { MoveGroupDialog, GroupDialog } from "./features/connections/GroupDialogs";
import { getMonitorCacheKey, type MonitorSample } from "./features/monitor/monitorMetrics";
import { Monitor } from "./features/monitor/Monitor";
import { useServerPreferences } from "./features/settings/useServerPreferences";
import { ServerPreferenceForms } from "./features/settings/ServerPreferenceForms";
import { normalizeSqliteTime } from "./lib/sqliteTime";
import type { OpenSshConfigHost } from "./features/connections/openSshConfig";
import { RemoteDirectoryPane, type RemoteFileClipboard, type SftpHostKeyEvent } from "./features/sftp/RemoteDirectoryPane";
import { sftpSessionKeysForHostKeyConfirmation } from "./features/sftp/sftpHostKeyRefresh";
import { TransferQueuePane } from "./features/sftp/TransferQueuePane";
import {
  canCancelFileTransfer, canRetryFileTransfer, isFinishedFileTransfer, pendingTransfersForSession,
  type FileTransferQueueItem, type FileTransferRequest, type FileTransferResult,
  type FileTransferStreamMessage, type QueuedFileTransfer,
} from "./features/sftp/transferTypes";
import { ForwardPane, type PortForwardInfo } from "./features/forwarding/ForwardPane";
import { useSavedForwardRules, type PortForwardDraft } from "./features/forwarding/savedForwardRules";
import { defaultApplicationPreferences, resolveLoadedApplicationPreferences, type ApplicationPreferences } from "./lib/applicationPreferences";
import { isCompositionKey } from "./lib/keyboard";
import { LocaleContext, translateText, type AppLocale } from "./lib/localization";
import { TooltipLayer } from "./components/TooltipLayer";
import { ApplicationInfoCard, type ApplicationInfo } from "./components/ApplicationInfoCard";
import { MessageDialogHost } from "./components/MessageDialogProvider";
import { useMessageDialogs } from "./components/messageDialogContext";
import { ToastViewport, type ToastNotice, type ToastNoticeInput } from "./components/ToastViewport";
import {
  Activity, Copy, History, House, Maximize2, Minimize2, Moon, Plus, RotateCcw, Search,
  Server, Settings2, ShieldCheck, SquareTerminal, Sun, X, Zap,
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

type ImportedSshConnection = { alias: string; connection: Connection };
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
  status: SessionStatus;
  hasRunningTask: boolean;
  directory: TerminalDirectory | null;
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
const TerminalSession = lazy(() => import("./features/terminal/TerminalSession").then((module) => ({ default: module.TerminalSession })));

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

function formatAuditTime(value: string, locale: AppLocale) {
  const date = new Date(normalizeSqliteTime(value));
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN");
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
  const serverPreferences = useServerPreferences();
  const connectionPreferences = serverPreferences.connectionForm.value;
  const [mcpAccessSettings, setMcpAccessSettings] = useState<McpAccessSettings>({ enabled: false, hosts: [] });
  const [mcpAccessSettingsDraft, setMcpAccessSettingsDraft] = useState<McpAccessSettings>({ enabled: false, hosts: [] });
  const [workspaceLayoutError, setWorkspaceLayoutError] = useState("");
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
  const [connectionListRevision, setConnectionListRevision] = useState(0);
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
  const selectedHostConnectionKey = activeTerminal?.status === "connected" ? activeTerminal.clientKey : null;
  const selectedHostConnected = Boolean(selectedHostConnectionKey);
  const hasActiveServer = !showSessionPicker && Boolean(activeTerminal && selectedHost);
  const workspaceToolsVisible = hasActiveServer && !terminalExpanded && !settingsOpen;
  const workbenchRows = workspaceToolsVisible
    ? `minmax(140px, 1fr) 5px minmax(180px, ${fileShare}%)`
    : "minmax(0, 1fr)";
  const commandSnippetsVisible = hasActiveServer && selectedHostConnected && !settingsOpen;
  const commandHistory = activeTerminal && commandSnippetsVisible ? {
    commands: terminalCommandHistory[activeTerminal.clientKey] ?? [],
    open: commandHistoryDialogOpen,
    onOpenChange: setCommandHistoryDialogOpen,
  } : null;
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
  const sessionsByHost = useMemo(
    () => preferredSessionsByHost(terminalSessions, activeTerminalKey),
    [terminalSessions, activeTerminalKey],
  );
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
  }, [reloadCount, connectionListRevision, focusConnectionSearchOrSwitcher]);

  const retryConnectionList = () => {
    if (!isTauri() || loadingConnections) return;
    setLoadingConnections(true);
    setConnectionListRevision((count) => count + 1);
  };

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
    const strip = sessionTabsRef.current?.querySelector(".session-tabs-scroll");
    const active = strip?.querySelector(".session-tab.active");
    if (!strip || !active) return;
    // 窗口缩小或右侧工具变化后，当前标签和关闭按钮都要留在视野内
    const reveal = () => active.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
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

  const createHomeConnection = (address?: SshAddress) => {
    openConnectionDialog(null, address ? {
      ...address,
      name: address.hostname.slice(0, 64),
      authKind: "password",
      connectAfterSave: true,
    } : null);
  };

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
    if (connectionDialogInitialValues?.connectAfterSave) openTerminal(connection);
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

  const toggleFavorite = useCallback(async (connection: Connection) => {
    try {
      await invoke("set_favorite", { id: connection.id, favorite: !connection.favorite });
      setConnectionActionMessage((current) => current?.hostId === connection.id && current.operation === "favorite" ? null : current);
      setReloadCount((value) => value + 1);
    } catch (error) {
      setConnectionActionMessage({ hostId: connection.id, operation: "favorite", message: `更新收藏失败：${String(error)}` });
    }
  }, []);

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
    setCommandHistoryDialogOpen(false);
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
      directory: null,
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
    const existing = sessionsByHost.get(host.id);
    if (existing) selectTerminalSession(existing.clientKey);
    else openTerminal(host);
  }, [openTerminal, selectTerminalSession, sessionsByHost]);

  const getSwitcherTargets = (): SwitcherTarget[] => {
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
      ...hosts.filter((host) => !sessionsByHost.has(host.id))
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
      setConnectionListRevision((value) => value + 1);
    }
    updateTerminalSessions((sessions) => sessions.map((session) => {
      if (session.clientKey !== clientKey) return session;
      switch (result.status) {
        case "connected":
          return { ...session, sessionId: result.sessionId, status: "connected", hasRunningTask: false, directory: null, message: "" };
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
      ? { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, directory: null, message: reason ? `SSH 会话已断开：${reason}` : "SSH 会话已断开" }
      : session));
  };

  const onTerminalDirectoryChange = useCallback((clientKey: string, sessionId: string, directory: TerminalDirectory | null) => {
    updateTerminalSessions((sessions) => {
      const session = sessions.find((item) => item.clientKey === clientKey);
      if (!session || session.status !== "connected" || session.sessionId !== sessionId) return sessions;
      if (session.directory?.hostname === directory?.hostname && session.directory?.username === directory?.username
        && session.directory?.path === directory?.path) return sessions;
      return sessions.map((item) => item === session ? { ...session, directory } : item);
    });
  }, [updateTerminalSessions]);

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
          <strong className="app-brand" data-tauri-drag-region=""><img src={new URL("../src-tauri/icons/icon.svg", import.meta.url).href} alt="" draggable={false} />LiteShell</strong>
          <button ref={workspaceSwitcherButtonRef} type="button" className="toolbar-button" aria-keyshortcuts="Control+Shift+O" aria-haspopup="dialog" aria-label={t("查找会话或服务器")} data-tooltip={t("查找会话或服务器（Ctrl+Shift+O）")} onClick={openWorkspaceSwitcher}><Search size={16} aria-hidden="true" />{t("查找会话")}</button>
        </nav>
        <div ref={sessionTabsRef} className="session-tabs" role="tablist" aria-label={t("应用页面")}>
          <div className={`session-tab session-tab-home${!settingsOpen && showSessionPicker ? " active" : ""}`}>
            <button id="session-picker-tab" type="button" role="tab" className="session-tab-select" aria-selected={!settingsOpen && showSessionPicker} aria-controls="session-panel" tabIndex={!settingsOpen && showSessionPicker ? 0 : -1} onClick={openSessionPicker} onKeyDown={handleSessionTabKeyDown}>
              <House size={16} aria-hidden="true" />{t("主页")}
            </button>
          </div>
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
        </div>
        <button type="button" className="session-tab-add" aria-label={t("新建连接")} data-tooltip={t("新建连接")} onClick={() => openConnectionDialog()}><Plus size={17} aria-hidden="true" /></button>
        <div className="app-toolbar-spacer" data-tauri-drag-region="" />
        {terminalSessions.length > 0 && <div className="session-bar" hidden={settingsOpen || !hasActiveServer}>
          {!settingsOpen && activeTerminal && !sessionPickerOpen && <button className="icon-button terminal-search-trigger" aria-label={t("查找终端输出")} data-tooltip={!terminalSearchOpenByClient[activeTerminal.clientKey] ? t("查找终端输出（Ctrl+F）") : undefined} onClick={() => requestTerminalSearch(activeTerminal.clientKey)}><Search size={16} aria-hidden="true" /></button>}
          {!settingsOpen && hasActiveServer && <button ref={monitorToggleRef} className="icon-button session-monitor-toggle" type="button" aria-label={monitorToggleLabel} data-tooltip={monitorToggleLabel} aria-expanded={showMonitor} aria-controls="monitor-details" onClick={() => setMonitorDetailsOpen(!showMonitor)}><Activity size={16} aria-hidden="true" /></button>}
          {terminalExpanded && activeTerminal && commandHistory && <CommandHistoryButton history={commandHistory} onInsert={(command) => {
            const requestId = ++terminalTextInsertRequestIdRef.current;
            setTerminalTextInsertRequest({ requestId, clientKey: activeTerminal.clientKey, text: command });
          }} />}
          <div className="terminal-snippet-anchor" hidden={!commandSnippetsVisible}>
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
                if (!activeTerminal || !commandSnippetsVisible) return;
                const requestId = terminalTextInsertRequestIdRef.current + 1;
                terminalTextInsertRequestIdRef.current = requestId;
                setTerminalTextInsertRequest({ requestId, clientKey: activeTerminal.clientKey, text: command });
              }}
            />}
          </div>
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
        <button type="button" className="icon-button" aria-label={t(applicationPreferences.theme === "dark" ? "切换到浅色主题" : "切换到深色主题")} data-tooltip={t(applicationPreferences.theme === "dark" ? "切换到浅色主题" : "切换到深色主题")} onClick={() => transitionApplicationTheme(applicationPreferences.theme === "dark" ? "light" : "dark")}>{applicationPreferences.theme === "dark" ? <Sun size={16} aria-hidden="true" /> : <Moon size={16} aria-hidden="true" />}</button>
        <button ref={settingsButtonRef} type="button" className="icon-button app-settings" aria-label={t("设置")} data-tooltip={t("设置")} aria-pressed={settingsOpen} onClick={() => settingsOpen ? closeSettings() : showSettings()}><Settings2 size={16} aria-hidden="true" /></button>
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
          sessionsByHost={sessionsByHost}
          loading={loadingConnections}
          error={connectionError}
          search={search}
          actionMessage={connectionActionMessage}
          searchInputRef={searchInputRef}
          onSearchChange={setSearch}
          onConnect={openOrSelectHost}
          onNewGroup={() => { setEditingGroup(null); setGroupDialogOpen(true); }}
          onNewConnection={() => openConnectionDialog()}
          onManageGroup={(group) => { setEditingGroup(group); setGroupDialogOpen(true); }}
          onToggleGroup={toggleConnectionGroup}
          onToggleFavorite={toggleFavorite}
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
            <Server size={17} aria-hidden="true" />
            <strong title={selectedHost.name}>{selectedHost.name}</strong>
            <button className="icon-button" type="button" aria-label={t("关闭服务器状态")} onClick={() => {
              setMonitorDetailsOpen(false);
              monitorToggleRef.current?.focus();
            }}><X size={16} aria-hidden="true" /></button>
          </div>
          <Monitor
            key={selectedHostMonitorCacheKey}
            host={selectedHost}
            sessionStatus={activeTerminal.status}
            samplingEnabled={sampleSelectedHostMetrics}
            cacheKey={selectedHostMonitorCacheKey}
            cachedSample={selectedHostMonitorSample}
            reloadKey={monitorReloadCount + reloadCount}
            preferences={serverPreferences.monitorForm.value}
            onMetricsCollected={saveMonitorSample}
            onSampleInvalidated={invalidateMonitorSample}
            onHostKeyRequired={onMonitorHostKeyRequired}
          />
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
          <section id="session-panel" className={`terminal-panel${!activeTerminal && showSessionPicker ? " terminal-panel--dashboard" : ""}`} role="tabpanel" aria-labelledby={activeTerminal ? `session-${activeTerminal.clientKey}` : showSessionPicker ? "session-picker-tab" : undefined} aria-label={activeTerminal ? undefined : showSessionPicker ? t("选择服务器") : t("终端会话")}>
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
                      sessionId={session.status === "connected" ? session.sessionId : null}
                      commandBarHistory={isVisible && !terminalExpanded ? commandHistory : null}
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
                      onDirectoryChange={onTerminalDirectoryChange}
                      onCommandExecuted={onTerminalCommandExecuted}
                    />
                  </Suspense>
                </div>
              </div>;
            })}
            <div className="home-panel" hidden={!showSessionPicker}>
              <HomeDashboard
                hosts={hosts}
                sessionsByHost={sessionsByHost}
                sessionCount={terminalSessions.length}
                connectedCount={terminalSessions.filter((session) => session.status === "connected").length}
                loading={loadingConnections}
                error={connectionError}
                favoriteError={connectionActionMessage?.operation === "favorite" ? connectionActionMessage : null}
                onConnect={openOrSelectHost}
                onCreate={createHomeConnection}
                onImport={isTauri() ? () => setSshConfigImportOpen(true) : undefined}
                onToggleFavorite={toggleFavorite}
                onRetryLoad={retryConnectionList}
              />
            </div>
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
            const monitorKey = getMonitorCacheKey(session.host);
            const terminalDirectory = sessionIsActive && sessionPane === "文件" && sessionSshSessionId && monitorKey === getMonitorCacheKey(sessionHost)
              ? resolveTerminalDirectory(session.directory, session.host, monitorSamples[monitorKey]?.metrics.hostname)
              : null;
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
                  {shouldMountFilePane && <RemoteDirectoryPane key={`tab:${session.clientKey}:host:${sessionHost.id}`} host={sessionHost} terminalDirectory={terminalDirectory} sessionClientKey={session.clientKey} appTheme={applicationPreferences.theme} connectionKey={sessionConnectionKey} sessionId={sessionSshSessionId} connectionContextVersion={sftpConnectionContextVersionsByHost[sessionHost.id] ?? 0} reloadKey={sftpReloadCountsBySession[session.clientKey] ?? 0} selectedPaths={sessionSelectedPaths} clipboard={sessionClipboard} onSelectEntries={(entries) => {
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
          <ServerPreferenceForms {...serverPreferences} />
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
                <div className="log-event-meta"><time dateTime={normalizeSqliteTime(event.recordedAt)}>{formatAuditTime(event.recordedAt, applicationPreferences.locale)}</time><span>{event.clientId ?? t("客户端未提供名称")}</span><span>{event.durationMs} ms</span>{event.errorKind && <span>{t("错误：")}{event.errorKind}</span>}</div>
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
      {(showConnectionPicker || settingsOpen) && <SshConfigImportDialog
        open={sshConfigImportOpen}
        connections={hosts}
        importedAliases={importedSshConfigAliases}
        importedConnections={importedSshConnections}
        onOpenChange={setSshConfigImportOpen}
        onUseHost={startImportedSshConnection}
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

export default App;
