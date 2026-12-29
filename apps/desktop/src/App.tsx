import {
  lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
} from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { useWorkspaceClose } from "./features/terminal/useWorkspaceClose";
import { resolveTerminalDirectory, type TerminalDirectory } from "./features/terminal/terminalDirectory";
import type { TerminalSessionResult } from "./features/terminal/TerminalSession";
import { shouldSampleSelectedHostMetrics } from "./features/monitor/monitorSampling";
import { CommandSnippetDialog } from "./features/terminal/CommandSnippetDialog";
import { CommandHistoryButton } from "./features/terminal/CommandHistoryDialog";
import { SshConfigImportDialog } from "./features/connections/SshConfigImportDialog";
import { WorkspaceSwitcher, type SwitcherTarget } from "./features/connections/WorkspaceSwitcher";
import { HomeDashboard } from "./features/connections/HomeDashboard";
import { type Connection, type SshAddress, type ConnectionGroup, preferredSessionsByHost } from "./features/connections/connection";
import { SessionTabs } from "./features/terminal/SessionTabs";
import { UtilityTabs, utilityTabId, type UtilityPane } from "./features/terminal/UtilityTabs";
import { SessionLog, type SessionOperationLogEntry, type SessionOperationLogInput } from "./features/terminal/SessionLog";
import type { TerminalSessionEntry } from "./features/terminal/sessionEntry";
import { ConnectionDialog, type ConnectionDialogInitialValues } from "./features/connections/ConnectionDialog";
import { ConnectionPicker } from "./features/connections/ConnectionPicker";
import { MoveGroupDialog, GroupDialog } from "./features/connections/GroupDialogs";
import { getMonitorCacheKey, type MonitorSample } from "./features/monitor/monitorMetrics";
import { Monitor } from "./features/monitor/Monitor";
import { useServerPreferences } from "./features/settings/useServerPreferences";
import { ServerPreferenceForms } from "./features/settings/ServerPreferenceForms";
import { WorkspacePreferences } from "./features/settings/WorkspacePreferences";
import { McpSettings, type McpView } from "./features/settings/McpSettings";
import { completeTerminalPreferences, defaultTerminalPreferences, terminalFontFamilies, type TerminalPreferences } from "./features/terminal/terminalPreferences";
import type { OpenSshConfigHost } from "./features/connections/openSshConfig";
import type { RemoteFileClipboard, SftpHostKeyEvent } from "./features/sftp/RemoteDirectoryPane";
import { SessionFiles } from "./features/sftp/SessionFiles";
import { sftpSessionKeysForHostKeyConfirmation } from "./features/sftp/sftpHostKeyRefresh";
import { TransferQueuePane } from "./features/sftp/TransferQueuePane";
import { dismissTransferFailures, type TransferNotice, type TransferNoticeInput } from "./features/sftp/transferNotices";
import { useFileTransfers } from "./features/sftp/useFileTransfers";
import { ForwardPane, type PortForwardInfo } from "./features/forwarding/ForwardPane";
import { useSavedForwardRules, type PortForwardDraft } from "./features/forwarding/savedForwardRules";
import { defaultApplicationPreferences, resolveLoadedApplicationPreferences, type ApplicationPreferences } from "./lib/applicationPreferences";
import { isCompositionKey, preserveInputFocus } from "./lib/keyboard";
import { LocaleContext, translateText } from "./lib/localization";
import { AppToolbar } from "./components/AppToolbar";
import { TooltipLayer } from "./components/TooltipLayer";
import { ApplicationInfoCard, type ApplicationInfo } from "./components/ApplicationInfoCard";
import { MessageDialogHost } from "./components/MessageDialogProvider";
import { useMessageDialogs } from "./components/messageDialogContext";
import { ToastViewport } from "./components/ToastViewport";
import {
  Activity, Info, Maximize2, Minimize2,
  Plus, RotateCcw, Search,
  Server, Settings2, ShieldCheck, SquareTerminal, X, Zap,
} from "lucide-react";

const terminalCopySuffixPattern = /(?:（副本(?:\s+(\d+))?）|\s+\(copy(?:\s+(\d+))?\)|\s*\((\d+)\))$/i;
const workspaceSidebarWidthStorageKey = "termarc.workspace-sidebar-width.v1";
const minWorkspaceSidebarWidth = 220;
const maxWorkspaceSidebarWidth = 420;
const compactWorkspaceQuery = "(width < 1160px)";
const emptySelectedRemotePaths: string[] = [];
const emptyApprovalRequests: McpApprovalRequest[] = [];
const emptyForwards: PortForwardInfo[] = [];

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

function persistWorkspaceSidebarWidth(width: number | null) {
  try {
    if (width === null) window.localStorage.removeItem(workspaceSidebarWidthStorageKey);
    else window.localStorage.setItem(workspaceSidebarWidthStorageKey, String(width));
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

const settingsPages = {
  preferences: { label: "工作区偏好", icon: Settings2 },
  servers: { label: "连接与监控", icon: Server },
  mcp: { label: "MCP 访问", icon: ShieldCheck },
  "application-info": { label: "应用信息", icon: Info },
} as const;
type SettingsTab = keyof typeof settingsPages;
const settingsTabs = Object.keys(settingsPages) as SettingsTab[];

type WorkspacePaneKey = "files" | "transfers" | "forwards" | "logs";
type WorkspaceLayoutPreferences = {
  filePaneSharePercent: number;
  terminalExpanded: boolean;
  monitorOpen: boolean;
  activePane: WorkspacePaneKey;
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
function removeSessionKey<T>(state: Record<string, T>, clientKey: string) {
  if (!(clientKey in state)) return state;
  const next = { ...state };
  delete next[clientKey];
  return next;
}

type TerminalTextInsertRequest = { requestId: number; clientKey: string; text: string };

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
const TerminalSession = memo(lazy(() => import("./features/terminal/TerminalSession").then((module) => ({ default: module.TerminalSession }))));

function App() {
  const { confirm } = useMessageDialogs();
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
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("preferences");
  const [applicationInfo, setApplicationInfo] = useState<ApplicationInfo | null>(null);
  const [applicationInfoError, setApplicationInfoError] = useState("");
  const [applicationPreferences, setApplicationPreferences] = useState(defaultApplicationPreferences);
  const [appThemeTransitioning, setAppThemeTransitioning] = useState(false);
  const t = useCallback((text: string) => translateText(applicationPreferences.locale, text), [applicationPreferences.locale]);
  const [toastNotices, setToastNotices] = useState<TransferNotice[]>([]);
  const toastSequenceRef = useRef(0);
  const notifyToast = useCallback((notice: TransferNoticeInput) => {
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
  const [terminalPreferencesError, setTerminalPreferencesError] = useState("");
  const pendingTerminalThemeSyncRef = useRef<{ from: TerminalPreferences["theme"]; to: TerminalPreferences["theme"] } | null>(null);
  const serverPreferences = useServerPreferences();
  const connectionPreferences = serverPreferences.connectionForm.value;
  const [mcpView, setMcpView] = useState<McpView>({ section: "connection", client: "codex" });
  const [workspaceLayoutError, setWorkspaceLayoutError] = useState("");
  const [hostOperationLogs, setHostOperationLogs] = useState<Record<string, SessionOperationLogEntry[]>>({});
  const [mcpApprovalRequests, setMcpApprovalRequests] = useState<McpApprovalRequest[]>(emptyApprovalRequests);
  const [mcpApprovalClock, setMcpApprovalClock] = useState<{ requestId: string; now: number } | null>(null);
  const [resolvingMcpApprovalId, setResolvingMcpApprovalId] = useState("");
  const [mcpApprovalError, setMcpApprovalError] = useState("");
  const [terminalSessions, setTerminalSessions] = useState<TerminalSessionEntry[]>([]);
  const [sftpReloadCountsBySession, setSftpReloadCountsBySession] = useState<Record<string, number>>({});
  const [sftpConnectionContextVersionsByHost, setSftpConnectionContextVersionsByHost] = useState<Record<string, number>>({});
  const [selectedRemotePathsBySession, setSelectedRemotePathsBySession] = useState<Record<string, string[]>>({});
  const [remoteFileClipboardsBySession, setRemoteFileClipboardsBySession] = useState<Record<string, RemoteFileClipboard | null>>({});
  const [portForwards, setPortForwards] = useState<PortForwardInfo[]>(emptyForwards);
  const { savedRules: savedForwardRules, saveRule: saveForwardRule, removeRule: removeForwardRule } = useSavedForwardRules();
  const forwardListRevisionRef = useRef(0);
  const [forwardListFailure, setForwardListFailure] = useState<{ sessionKey: string; message: string } | null>(null);
  const [startingLocalForwardBySession, setStartingLocalForwardBySession] = useState<Record<string, boolean>>({});
  const [localForwardFeedbackBySession, setLocalForwardFeedbackBySession] = useState<Record<string, { error: string; message: string }>>({});
  const [activeTerminalKey, setActiveTerminalKey] = useState("");
  const [terminalFocusRequest, setTerminalFocusRequest] = useState({ clientKey: "", requestId: 0 });
  const settingsButtonRef = useRef<HTMLButtonElement>(null);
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
  const activeTerminalKeyRef = useRef(activeTerminalKey);
  const updateTerminalSessions = useCallback((update: (sessions: TerminalSessionEntry[]) => TerminalSessionEntry[]) => {
    const next = update(terminalSessionsRef.current);
    terminalSessionsRef.current = next;
    setTerminalSessions(next);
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
  const mcpApprovalRefreshVersionRef = useRef(0);
  const terminalTextInsertRequestIdRef = useRef(0);
  const resolvingMcpApprovalRef = useRef(false);
  const hostKeyPromptRef = useRef<HostKeyPrompt | null>(null);
  const hostKeyPromptQueueRef = useRef<HostKeyPrompt[]>([]);
  const workbenchRef = useRef<HTMLElement>(null);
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
    applicationThemeTransitionTimerRef.current = window.setTimeout(() => {
      applicationThemeTransitionTimerRef.current = null;
      setAppThemeTransitioning(false);
    }, 50);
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
  const showSessionTabs = settingsOpen || terminalSessions.length > 0;
  const showSessionPicker = sessionPickerOpen || terminalSessions.length === 0;
  const selectedHostConnectionKey = activeTerminal?.status === "connected" ? activeTerminal.clientKey : null;
  const selectedHostConnected = Boolean(selectedHostConnectionKey);
  const hasActiveServer = !showSessionPicker && Boolean(activeTerminal && selectedHost);
  const workspaceToolsVisible = hasActiveServer && !terminalExpanded && !settingsOpen;
  const workbenchRows = workspaceToolsVisible
    ? `minmax(140px, 1fr) 5px minmax(180px, ${fileShare}%)`
    : "minmax(0, 1fr)";
  const commandSnippetsVisible = hasActiveServer && selectedHostConnected && !settingsOpen;
  const commandHistory = useMemo(() => commandSnippetsVisible ? {
    commands: terminalCommandHistory[activeTerminalKey] ?? [],
    open: commandHistoryDialogOpen,
    onOpenChange: setCommandHistoryDialogOpen,
  } : null, [activeTerminalKey, commandSnippetsVisible, commandHistoryDialogOpen, terminalCommandHistory]);
  const showMonitor = hasActiveServer && !settingsOpen && (compactWorkspace ? compactMonitorOpen : monitorOpen);
  const monitorToggleLabel = t(showMonitor ? "隐藏服务器状态" : "显示服务器状态");
  const setMonitorDetailsOpen = (open: boolean) => {
    if (compactWorkspace) setCompactMonitorOpen(open);
    else setMonitorOpen(open);
  };
  const firstConnection = !loadingConnections && !connectionError && hosts.length === 0 && terminalSessions.length === 0;
  const showConnectionPicker = firstConnection ? groups.length > 0 : showSessionPicker || !selectedHost || !activeTerminal;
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
  // 状态只按连接优先级显示，点击时再按当前标签处理同一服务器的多个会话
  const sessionsByHost = useMemo(() => preferredSessionsByHost(terminalSessions, null), [terminalSessions]);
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

  const selectRemotePaths = useCallback((clientKey: string, paths: string[]) => {
    setSelectedRemotePathsBySession(current => paths.length
      ? { ...current, [clientKey]: paths }
      : removeSessionKey(current, clientKey));
  }, []);
  const changeRemoteClipboard = useCallback((clientKey: string, clipboard: RemoteFileClipboard | null) => {
    setRemoteFileClipboardsBySession(current => ({ ...current, [clientKey]: clipboard }));
  }, []);
  const onSftpHostKeyRequired = useCallback((sessionClientKey: string, result: SftpHostKeyEvent) => {
    const host = terminalSessionsRef.current.find(session => session.clientKey === sessionClientKey)?.host;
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
  }, [queueHostKeyPrompt]);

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

  const {
    fileTransfers, fileTransfersRef, enqueueFileTransfer, pauseFileTransfer, cancelFileTransfer, retryFileTransfer,
    clearFinishedFileTransfers, resumeAfterHostKey, loadFileResumes, releaseFileTransfers,
  } = useFileTransfers({
    sessions: terminalSessionsRef,
    t,
    notifyToast,
    dismissFailures: (ids) => setToastNotices((current) => dismissTransferFailures(current, ids, t)),
    onOperation: appendHostOperationLog,
    onEnqueue: (clientKey) => setActivePaneBySession((current) => ({ ...current, [clientKey]: "传输" })),
    onHostKeyRequired: (task, result) => queueHostKeyPrompt({
      hostId: task.request.connectionId,
      hostName: task.hostName,
      algorithm: result.algorithm,
      fingerprint: result.fingerprint,
      ...(result.status === "host_key_changed" ? { previousFingerprint: result.previousFingerprint } : {}),
      origin: "sftp",
      sessionClientKey: task.sessionKey,
      transferId: task.id,
    }),
    removeHostKeyPrompt: removeQueuedHostKeyPrompt,
    onRemoteChange: (changedRemoteHosts) => {
      const sessionKeys = terminalSessionsRef.current
        .filter((session) => session.status === "connected" && changedRemoteHosts.has(session.host.id))
        .map((session) => session.clientKey);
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
    },
  });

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

  const retryConnectionList = useCallback(() => {
    if (!isTauri() || loadingConnections) return;
    setLoadingConnections(true);
    setConnectionListRevision((count) => count + 1);
  }, [loadingConnections]);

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
    setWorkspaceSidebarWidth(null);
    persistWorkspaceSidebarWidth(null);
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
          setPortForwards(forwards.length ? forwards : emptyForwards);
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

  const loadMcpApprovalRequests = async () => {
    if (!isTauri()) return;
    const refreshVersion = ++mcpApprovalRefreshVersionRef.current;
    try {
      const requests = await invoke<McpApprovalRequest[]>("list_pending_mcp_approval_requests");
      if (refreshVersion !== mcpApprovalRefreshVersionRef.current) return;
      setMcpApprovalRequests(requests.length ? requests : emptyApprovalRequests);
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
          // 保持审批轮询与版本校验，连续空队列无需每 750 毫秒重绘工作区
          setMcpApprovalRequests(requests.length ? requests : emptyApprovalRequests);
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

  useEffect(() => {
    const dialog = hostKeyDialogRef.current;
    if (hostKeyPrompt && !dialog?.open) dialog?.showModal();
    else if (!hostKeyPrompt && dialog?.open) dialog.close();
  }, [hostKeyPrompt]);

  const openConnectionDialog = useCallback((connection: Connection | null = null, initialValues: ConnectionDialogInitialValues | null = null) => {
    setEditingConnection(connection);
    setConnectionDialogInitialValues(initialValues);
    setConnectionDialogOpen(true);
  }, []);

  const createHomeConnection = useCallback((address?: SshAddress) => {
    openConnectionDialog(null, address ? {
      ...address,
      name: address.hostname.slice(0, 64),
      authKind: "password",
      connectAfterSave: true,
    } : null);
  }, [openConnectionDialog]);
  const importConnections = useCallback(() => setSshConfigImportOpen(true), []);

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

  const removeConnection = useCallback(async (connection: Connection) => {
    if (!(await confirm({ title: t("删除连接"), message: t("连接删除确认").replace("{name}", () => connection.name), kind: "warning" }))) return;
    try {
      await invoke("delete_connection", { id: connection.id });
      setConnectionActionMessage((current) => current?.hostId === connection.id ? null : current);
      setReloadCount((value) => value + 1);
    } catch (error) {
      setConnectionActionMessage({ hostId: connection.id, operation: "delete", message: `删除连接失败：${String(error)}` });
    }
  }, [confirm, t]);

  const onGroupSaved = () => {
    setGroupDialogOpen(false);
    setReloadCount((value) => value + 1);
  };

  const manageConnectionGroup = useCallback((group: ConnectionGroup) => {
    setEditingGroup(group);
    setGroupDialogOpen(true);
  }, []);
  const clearConnectionSearch = useCallback(() => {
    setSearch("");
    focusConnectionSearchOrSwitcher(hosts.length > 0);
  }, [focusConnectionSearchOrSwitcher, hosts.length]);
  const toggleConnectionGroup = useCallback((groupId: string) => {
    setCollapsedConnectionGroupIds((current) => {
      const next = new Set(current);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  }, []);

  const showSettings = () => {
    if (commandSnippetDialogOpen) setCommandSnippetCloseRequest((request) => request + 1);
    setCommandHistoryDialogOpen(false);
    setSettingsTab("preferences");
    setSettingsOpen(true);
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
        if (prompt.transferId) resumeAfterHostKey(prompt.transferId);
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
        resumeAfterHostKey(prompt.transferId, { status: "failed", error: message });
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
      resumeAfterHostKey(prompt.transferId, {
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
    void loadFileResumes(host.id);
    selectTerminalSession(clientKey);
  }, [loadFileResumes, selectTerminalSession, updateTerminalSessions]);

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
      return removeSessionKey(current, clientKey);
    });
  }, []);

  const openOrSelectHost = useCallback((host: Connection) => {
    const existing = preferredSessionsByHost(terminalSessionsRef.current, activeTerminalKeyRef.current).get(host.id);
    if (existing) selectTerminalSession(existing.clientKey);
    else openTerminal(host);
  }, [openTerminal, selectTerminalSession]);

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
    if (commandSnippetDialogOpen) setCommandSnippetCloseRequest((request) => request + 1);
    closeCommandHistoryDialog();
    if (target.kind === "session") {
      selectTerminalSession(target.id);
    } else {
      const host = hosts.find((host) => host.id === target.id);
      if (host) openOrSelectHost(host);
    }
  };

  const onTerminalStarted = useCallback((clientKey: string, result: TerminalSessionResult) => {
    if (result.status === "connected") {
      const session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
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
          return { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, message: result.message };
      }
    }));
    if (result.status === "host_key_confirmation_required" || result.status === "host_key_changed") {
      const session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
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
  }, [appendHostOperationLog, queueHostKeyPrompt, updateTerminalSessions]);

  const onTerminalClosed = useCallback((clientKey: string, reason: string | null) => {
    if (activeTerminalKeyRef.current === clientKey) setCommandHistoryDialogOpen(false);
    updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, sessionId: "", status: "disconnected", hasRunningTask: false, directory: null, message: reason ? `SSH 会话已断开：${reason}` : "SSH 会话已断开" }
      : session));
  }, [updateTerminalSessions]);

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
    const session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
    if (session) appendHostOperationLog(session.host.id, { operation: "执行终端命令", status: "started" });
  }, [appendHostOperationLog]);

  const reconnectTerminal = useCallback((clientKey: string) => {
    updateTerminalSessions((sessions) => sessions.map((session) => session.clientKey === clientKey
      ? { ...session, attempt: session.attempt + 1, status: "connecting", message: "正在重新连接 SSH 终端…" }
      : session));
  }, [updateTerminalSessions]);

  const renameTerminal = (clientKey: string, label: string) => {
    updateTerminalSessions(sessions => sessions.map(session => session.clientKey === clientKey
      ? { ...session, label: label || session.host.name }
      : session));
  };

  const canCloseSession = useWorkspaceClose({
    sessions: terminalSessionsRef,
    transfers: fileTransfersRef,
    getLabel: getTerminalLabel,
    t,
    showSession: (clientKey, showTransfers) => {
      if (!terminalSessionsRef.current.some((session) => session.clientKey === clientKey)) return;
      selectTerminalSession(clientKey, false);
      if (showTransfers) {
        setWorkspaceLayoutEdits((current) => ({ ...current, terminalExpanded: false }));
        setActivePaneBySession((current) => ({ ...current, [clientKey]: "传输" }));
      }
    },
  });

  const closeTerminal = async (clientKey: string, closeButton: HTMLButtonElement) => {
    if (!(await canCloseSession(clientKey))) return;
    const session = terminalSessionsRef.current.find((item) => item.clientKey === clientKey);
    if (!session) return;
    const remaining = terminalSessionsRef.current.filter((item) => item.clientKey !== clientKey);
    if (remaining.length === 0) {
      setCommandSnippetDialogOpen(false);
    }
    if (activeTerminalKeyRef.current === clientKey) setCommandHistoryDialogOpen(false);
    setActivePaneBySession((current) => removeSessionKey(current, clientKey));
    setVisitedFilePaneBySession((current) => removeSessionKey(current, clientKey));
    setStartingLocalForwardBySession((current) => removeSessionKey(current, clientKey));
    setLocalForwardFeedbackBySession((current) => removeSessionKey(current, clientKey));
    setSftpReloadCountsBySession((current) => removeSessionKey(current, clientKey));
    setRemoteFileClipboardsBySession((current) => removeSessionKey(current, clientKey));
    setSelectedRemotePathsBySession((current) => removeSessionKey(current, clientKey));
    setTerminalSearchOpenByClient((current) => removeSessionKey(current, clientKey));
    setTerminalCommandHistory((current) => removeSessionKey(current, clientKey));
    appendHostOperationLog(session.host.id, { operation: "关闭 SSH 会话", status: "success" });
    const closeButtonOwnsFocus = document.activeElement === closeButton;
    restoreConnectionFocusAfterCloseRef.current = closeButtonOwnsFocus && remaining.length === 0;
    updateTerminalSessions((sessions) => sessions.filter((item) => item.clientKey !== clientKey));
    releaseFileTransfers(session);
    const activeKey = activeTerminalKeyRef.current;
    const nextFocusKey = activeKey === clientKey ? remaining.at(-1)?.clientKey : activeKey;
    if (closeButtonOwnsFocus && !settingsOpen && !sessionPickerOpen && nextFocusKey) requestTerminalFocus(nextFocusKey);
    setActiveTerminalKey((currentKey) => currentKey === clientKey
      ? terminalSessionsRef.current.filter((item) => item.clientKey !== clientKey).at(-1)?.clientKey ?? ""
      : currentKey);
  };

  return (
    <LocaleContext.Provider value={applicationPreferences.locale}>
    <main className={`app-shell theme-${terminalPreferences.theme}${applicationPreferences.theme === "dark" ? " app-theme-dark" : ""}${appThemeTransitioning ? " app-theme-transitioning" : ""}`} style={appShellStyle}>
      <AppToolbar
        switcherRef={workspaceSwitcherButtonRef}
        settingsRef={settingsButtonRef}
        settingsOpen={settingsOpen}
        dark={applicationPreferences.theme === "dark"}
        onFind={openWorkspaceSwitcher}
        onCreate={() => openConnectionDialog()}
        onImport={() => setSshConfigImportOpen(true)}
        onNewGroup={() => { setEditingGroup(null); setGroupDialogOpen(true); }}
        onSettings={() => settingsOpen ? closeSettings() : showSettings()}
        onToggleTheme={() => transitionApplicationTheme(applicationPreferences.theme === "dark" ? "light" : "dark")}
      />

      <div id="workspace-panel" role="region" aria-label={t("工作区")} className={`desktop-layout${settingsOpen ? " settings-open" : ""}${showMonitor ? " has-monitor" : ""}${showConnectionPicker || settingsOpen ? "" : " without-connection-picker"}${resizingWorkspaceSidebar ? " is-resizing-sidebar" : ""}`} style={{gridTemplateColumns:`${showWorkspaceSidebar ? "var(--workspace-sidebar-width) " : ""}minmax(0, 1fr)`}}>
        <aside ref={workspaceSidebarRef} className="workspace-sidebar" style={{ display: showWorkspaceSidebar ? undefined : "none" }}>
        {settingsOpen && <nav className="settings-navigation" aria-label={t("设置")}>
          <h2>{t("设置")}</h2>
          <div className="settings-tabs">
            {settingsTabs.map((key) => {
              const { label, icon: Icon } = settingsPages[key];
              return <button key={key} type="button" data-section={key} aria-pressed={settingsTab === key}
                aria-controls="settings-panel" onClick={() => setSettingsTab(key)}>
                <Icon aria-hidden="true" />{t(label)}
              </button>;
            })}
          </div>
        </nav>}
        <div className="connection-picker-slot" hidden={!showConnectionPicker || settingsOpen}>
          <ConnectionPicker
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
            onManageGroup={manageConnectionGroup}
            onToggleGroup={toggleConnectionGroup}
            onSetCollapsedGroups={setCollapsedConnectionGroupIds}
            onToggleFavorite={toggleFavorite}
            onEditConnection={openConnectionDialog}
            onMoveConnection={setMovingConnection}
            onDeleteConnection={removeConnection}
            onRetryLoad={retryConnectionList}
            onClearSearch={clearConnectionSearch}
          />
        </div>
        {hasActiveServer && selectedHost && activeTerminal && <section id="monitor-details" className="monitor-details" aria-label={t("服务器状态")} hidden={!showMonitor}>
          <div className="monitor-close">
            <Server size={17} aria-hidden="true" />
            <strong title={selectedHost.name}>{selectedHost.name}</strong>
            <button className="icon-button" type="button" aria-label={t("关闭服务器状态")}
              onPointerDown={preserveInputFocus}
              onClick={(event) => {
                if (document.activeElement === event.currentTarget) monitorToggleRef.current?.focus();
                setMonitorDetailsOpen(false);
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
      <div className="workspace-main">
      {showSessionTabs && <div className="session-strip">
        <SessionTabs
          sessions={terminalSessions}
          activeKey={showSessionPicker ? "" : activeTerminalKey}
          settingsOpen={settingsOpen}
          labelOf={getTerminalLabel}
          onHome={openSessionPicker}
          onCloseSettings={closeSettings}
          onSelect={selectTerminalSession}
          onClose={closeTerminal}
          onDuplicate={duplicateTerminal}
          onStartRename={() => requestTerminalFocus("")}
          onRename={renameTerminal}
        />
        <button type="button" className="session-tab-add" aria-label={t("新建连接")} data-tooltip={t("新建连接")} onClick={() => openConnectionDialog()}><Plus size={17} aria-hidden="true" /></button>
        <div className="session-strip-spacer" />
        {terminalSessions.length > 0 && <div className="session-bar" hidden={settingsOpen || !hasActiveServer}>
          {!settingsOpen && activeTerminal && !sessionPickerOpen && <button className="icon-button terminal-search-trigger" aria-label={t("查找终端输出")} data-tooltip={!terminalSearchOpenByClient[activeTerminal.clientKey] ? t("查找终端输出（Ctrl+F）") : undefined} onClick={() => requestTerminalSearch(activeTerminal.clientKey)}><Search size={16} aria-hidden="true" /></button>}
          {!settingsOpen && hasActiveServer && <button ref={monitorToggleRef} className="icon-button session-monitor-toggle" type="button" aria-label={monitorToggleLabel} data-tooltip={monitorToggleLabel} aria-expanded={showMonitor} aria-controls="monitor-details"
            onPointerDown={preserveInputFocus} onClick={() => setMonitorDetailsOpen(!showMonitor)}><Activity size={16} aria-hidden="true" /></button>}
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
          {!settingsOpen && !showSessionPicker && <button className="icon-button" aria-label={terminalExpanded ? t("还原终端") : t("展开终端")} data-tooltip={terminalExpanded ? t("还原终端") : t("展开终端")}
            onPointerDown={preserveInputFocus}
            onClick={() => {
              // 展开后命令栏会隐藏，草稿留在原会话，输入焦点转回终端
              if (!terminalExpanded && activeTerminal && document.activeElement?.matches(".terminal-command-bar > input")) {
                requestTerminalFocus(activeTerminal.clientKey);
              }
              setWorkspaceLayoutEdits((current) => ({ ...current, terminalExpanded: !(current.terminalExpanded ?? terminalExpanded) }));
            }}>{terminalExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>}
        </div>}
      </div>}
      <section ref={workbenchRef} className={`workbench${terminalExpanded ? " terminal-expanded" : ""}`} aria-label={t("服务器工作区")} style={{ gridTemplateRows: workbenchRows }}>
          <section id="session-panel" className={`terminal-panel${!activeTerminal && showSessionPicker ? " terminal-panel--dashboard" : ""}`} role={showSessionTabs ? "tabpanel" : "region"} aria-labelledby={showSessionTabs ? showSessionPicker ? "session-picker-tab" : `session-${activeTerminalKey}` : undefined} aria-label={activeTerminal ? undefined : showSessionPicker ? t("选择服务器") : t("终端会话")}>
            {terminalSessions.map((session) => {
              const isVisible = !settingsOpen && !sessionPickerOpen && activeTerminalKey === session.clientKey;
              return <div key={session.clientKey} className="terminal-session-slot" inert={!isVisible}>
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
                      scrollbackLines={terminalPreferences.scrollbackLines}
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
                firstConnection={firstConnection}
                hosts={hosts}
                sessionsByHost={sessionsByHost}
                sessionCount={terminalSessions.length}
                connectedCount={terminalSessions.filter((session) => session.status === "connected").length}
                loading={loadingConnections}
                error={connectionError}
                favoriteError={connectionActionMessage?.operation === "favorite" ? connectionActionMessage : null}
                onConnect={openOrSelectHost}
                onCreate={createHomeConnection}
                onImport={isTauri() ? importConnections : undefined}
                onFind={openWorkspaceSwitcher}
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
            const sessionSshSessionId = session.status === "connected" ? session.sessionId : null;
            const sessionSelectedPaths = selectedRemotePathsBySession[session.clientKey] ?? emptySelectedRemotePaths;
            const sessionClipboard = remoteFileClipboardsBySession[session.clientKey] ?? null;
            const sessionTransfers = fileTransfers.filter((item) => item.sessionKey === session.clientKey);
            const pausedCount = sessionTransfers.filter((item) => item.status === "paused").length;
            const sessionForwardFeedback = localForwardFeedbackBySession[session.clientKey] ?? { error: "", message: "" };
            const sessionForwardListError = forwardListFailure?.sessionKey === session.clientKey ? forwardListFailure.message : "";
            const operationLogEntries = hostOperationLogs[sessionHost.id] ?? [];
            const monitorKey = getMonitorCacheKey(session.host);
            const terminalDirectory = sessionIsActive && sessionPane === "文件" && sessionSshSessionId && monitorKey === getMonitorCacheKey(sessionHost)
              ? resolveTerminalDirectory(session.directory, session.host, monitorSamples[monitorKey]?.metrics.hostname)
              : null;
            const shouldMountFilePane = sessionIsActive && sessionPane === "文件" || Boolean(visitedFilePaneBySession[session.clientKey]);
            return <section key={session.clientKey} className="utility-panel" style={{ display: sessionIsActive ? undefined : "none" }} aria-label={`${getTerminalLabel(session)} ${t("会话工具")}`}>
              <UtilityTabs clientKey={session.clientKey} label={getTerminalLabel(session)} active={sessionPane}
                pausedCount={pausedCount} onSelect={next => {
                  setActivePaneBySession(current => ({ ...current, [session.clientKey]: next }));
                  if (next === "文件") {
                    setVisitedFilePaneBySession(current => current[session.clientKey] ? current : { ...current, [session.clientKey]: true });
                  }
                }} />
              <div id={`utility-content-${session.clientKey}`} className="utility-content" role="tabpanel"
                aria-labelledby={utilityTabId(session.clientKey, sessionPane)}>
                <div className="file-manager-split" hidden={sessionPane !== "文件"}>
                  {shouldMountFilePane && <SessionFiles key={sessionHost.id} session={session} host={sessionHost}
                    terminalDirectory={terminalDirectory} appTheme={applicationPreferences.theme}
                    connectionContextVersion={sftpConnectionContextVersionsByHost[sessionHost.id] ?? 0}
                    reloadKey={sftpReloadCountsBySession[session.clientKey] ?? 0}
                    selectedPaths={sessionSelectedPaths} clipboard={sessionClipboard}
                    onSelectPaths={selectRemotePaths} onClipboardChange={changeRemoteClipboard}
                    onTransfer={enqueueFileTransfer} onOperation={appendHostOperationLog}
                    onHostKeyRequired={onSftpHostKeyRequired} />}
                </div>
                <div className="transfer-panel-wrapper" hidden={sessionPane !== "传输"}>
                  {sessionPane === "传输" && <TransferQueuePane
                    items={sessionTransfers}
                    connected={Boolean(sessionSshSessionId)}
                    onPause={pauseFileTransfer}
                    onCancel={cancelFileTransfer}
                    onRetry={retryFileTransfer}
                    onClearFinished={() => clearFinishedFileTransfers(session.clientKey)}
                  />}
                </div>
                <div hidden={sessionPane !== "转发"}>
                  <ForwardPane visible={sessionPane === "转发"}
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
                <SessionLog hostName={sessionHost.name} entries={operationLogEntries} visible={sessionPane === "日志"} />
              </div>
            </section>;
          })}
      {settingsOpen && <section key={settingsTab} id="settings-panel" className={`settings-page settings-page-${settingsTab}`} role="tabpanel" aria-labelledby="settings-tab" aria-label={t("设置")}>
        <h2 className="settings-title">{t(settingsPages[settingsTab].label)}</h2>
        {settingsTab === "preferences" ? <WorkspacePreferences
          application={applicationPreferences}
          applicationLoaded={applicationPreferencesLoaded}
          applicationError={applicationPreferencesError}
          terminal={terminalPreferences}
          terminalLoaded={terminalPreferencesLoaded}
          terminalError={terminalPreferencesError}
          layoutError={workspaceLayoutError}
          onLocale={(locale) => {
            applicationPreferencesDirtyRef.current = true;
            setApplicationPreferencesError("");
            setApplicationPreferences(current => ({ ...current, locale }));
          }}
          onTheme={transitionApplicationTheme}
          onTerminal={(changes) => {
            terminalPreferencesDirtyRef.current = true;
            setTerminalPreferencesError("");
            setTerminalPreferences(current => ({ ...current, ...changes }));
          }}
          onRetryApplication={() => {
            setApplicationPreferencesError("");
            if (applicationPreferencesLoaded) {
              applicationPreferencesDirtyRef.current = true;
              setApplicationPreferences(current => ({ ...current }));
            } else void loadApplicationPreferences();
          }}
          onRetryTerminal={() => {
            setTerminalPreferencesError("");
            if (terminalPreferencesLoaded) {
              terminalPreferencesDirtyRef.current = true;
              setTerminalPreferences(current => ({ ...current }));
            } else void loadTerminalPreferences();
          }}
          onResetLayout={restoreDefaultWorkspaceLayout}
        /> : settingsTab === "servers" ? <div className="settings-content settings-preferences-content">
          <ServerPreferenceForms {...serverPreferences} />
        </div> : settingsTab === "application-info" ? <div className="settings-content settings-application-info-content">
          <ApplicationInfoCard info={applicationInfo} error={applicationInfoError} />
        </div> : <McpSettings key={reloadCount} view={mcpView} onView={setMcpView} />}
        </section>}
      </section>
      </div>
      </div>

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
            ? t("主机密钥变更警告").replace("{name}", () => hostKeyPrompt.hostName)
            : t("首次连接主机密钥警告").replace("{name}", () => hostKeyPrompt.hostName)}</p>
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
      <SshConfigImportDialog
        open={sshConfigImportOpen}
        connections={hosts}
        importedAliases={importedSshConfigAliases}
        importedConnections={importedSshConnections}
        onOpenChange={setSshConfigImportOpen}
        onUseHost={startImportedSshConnection}
      />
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
