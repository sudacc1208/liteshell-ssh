import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { open } from "@tauri-apps/plugin-dialog";
import { ArrowLeft, ArrowLeftRight, ArrowRight, Bookmark, ChevronUp, ClipboardPaste, Copy, Download, Eye, FolderOpen, FolderPlus, Link2, Pencil, Pin, RefreshCw, Scissors, Search, Trash2, Upload, X } from "lucide-react";
import { isCompositionKey } from "../../lib/keyboard";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import { FileEntryIcon } from "./FileEntryIcon";
import { formatRemotePermissions, remotePathSegments, remotePermissionBits } from "./remoteDirectoryDisplay";
import { RemoteDirectoryTree } from "./RemoteDirectoryTree";
import { DirectorySyncDialog } from "./DirectorySyncDialog";
import { buildRemoteTextFilePreviewUrl } from "./remoteTextFilePreviewUrl";
import { appendRemoteDirectoryPage, createRemoteDirectoryCacheKey, createRemoteDirectoryPageRequest, createRemoteDirectoryRequestKey, type RemoteDirectoryListing } from "./remoteDirectoryRequest";
import type { RemoteTextFilePreviewRequest } from "./RemoteTextFileWindow";
import { isWindowsCompatibleRelativePath, type LocalDirectoryEntry, type SyncDirection } from "./directorySync";

export type RemoteEntryKind = "directory" | "file" | "symlink" | "other";
export type RemoteDirectoryEntry = {
  name: string;
  path: string;
  kind: RemoteEntryKind;
  size: number | null;
  permissions: number | null;
  modifiedAt: number | null;
};
export type RemoteDirectoryResult =
  | { status: "listed"; path: string; entries: RemoteDirectoryEntry[]; truncated: boolean; nextOffset: number | null }
  | { status: "invalid_pagination" }
  | { status: "path_not_allowed" }
  | { status: "authentication_rejected" }
  | SftpHostKeyEvent;
type RemoteDirectoryFailure = Exclude<RemoteDirectoryResult, RemoteDirectoryListing>;
type RemoteDirectoryView = { requestKey: string } & (
  | { status: "cached" | "ready"; listing: RemoteDirectoryListing }
  | { status: "failed"; error: string }
);
type RemoteNavigationHistory = { paths: string[]; index: number; sessionId: string | null; followTerminal: boolean };
const initialNavigationHistory: RemoteNavigationHistory = { paths: ["."], index: 0, sessionId: null, followTerminal: true };
type SavedRemotePath = { connectionId: string; path: string };
type RemoteFileOperationResult =
  | { status: "completed" }
  | { status: "completed_with_warning" }
  | { status: "destination_exists"; path: string }
  | { status: "authentication_rejected" }
  | SftpHostKeyEvent;

export type SftpHostKeyEvent =
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string };

type LocalDirectoryResult = { path: string; entries: LocalDirectoryEntry[] };
type RemoteHost = { id: string; name: string };
export type RemoteFileClipboard = {
  connectionId: string;
  files: Array<{ sourcePath: string; fileName: string }>;
  mode: "copy" | "cut";
};
export type ServerOperationLogInput = {
  operation: string;
  detail?: string;
  status: "success" | "failure" | "cancelled" | "started";
};
type Props = {
  host: RemoteHost | null;
  sessionClientKey: string;
  appTheme: "light" | "dark";
  connectionKey: string | null;
  sessionId: string | null;
  terminalDirectory: string | null;
  connectionContextVersion: number;
  reloadKey: number;
  selectedPaths: string[];
  clipboard: RemoteFileClipboard | null;
  onSelectEntries: (entries: RemoteDirectoryEntry[]) => void;
  onClipboardChange: (clipboard: RemoteFileClipboard | null) => void;
  onUpload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onDownload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onRemoteCopy: (request: { sourceRemotePath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onOperation: (hostId: string, entry: ServerOperationLogInput) => void;
  onHostKeyRequired: (result: SftpHostKeyEvent) => void;
};
type RemoteFileContextMenu =
  | { kind: "entry"; entry: RemoteDirectoryEntry; anchor: HTMLButtonElement | null; x: number; y: number }
  | { kind: "directory"; x: number; y: number };
const emptyRemoteDirectoryEntries: RemoteDirectoryEntry[] = [];
const remoteDirectoryReadErrors: Record<RemoteDirectoryFailure["status"], string> = {
  invalid_pagination: "远程目录分页参数无效",
  authentication_rejected: "SSH 服务器拒绝了此认证方式或凭据，请检查连接设置",
  path_not_allowed: "远程路径超出了允许范围",
  host_key_confirmation_required: "首次连接需要确认服务器主机密钥",
  host_key_changed: "服务器主机密钥已变化，目录读取已阻止",
};
const remoteDirectoryScanPageSize = 500;
const remoteDirectoryRowHeight = 32;
const remoteDirectoryVirtualizationThreshold = 250;
const remoteDirectoryNavigationKeys = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"];
const remoteDirectoryColumns = [
  { key: "name", label: "文件名" },
  { key: "size", label: "大小", width: 80 },
  { key: "kind", label: "类型", width: 88 },
  { key: "permissions", label: "权限", width: 112 },
  { key: "modifiedAt", label: "修改时间", width: 160 },
] as const;
type RemoteDirectorySortColumn = typeof remoteDirectoryColumns[number]["key"];
const remoteDirectoryFixedColumnWidth = remoteDirectoryColumns.reduce((width, column) => width + ("width" in column ? column.width : 0), 0);
const remoteDirectoryNameColumnMinWidth = 180;
const remoteDirectoryNameColumnMaxWidth = 1600;
const savedRemotePathsStorageKey = "termarc.sftp.saved-paths.v1";
const maximumSavedRemotePathsPerHost = 30;
const maximumSavedRemotePathsTotal = 500;

function readRemoteDirectoryPage(hostId: string, sessionId: string, path: string, offset = 0) {
  return invoke<RemoteDirectoryResult>("list_remote_directory", createRemoteDirectoryPageRequest(hostId, sessionId, path, offset));
}

function remoteOperationLabel(operation: "create_directory" | "rename" | "move" | "delete") {
  const labels = {
    create_directory: "创建远程目录",
    rename: "重命名远程项目",
    move: "移动远程项目",
    delete: "删除远程项目",
  };
  return labels[operation];
}

export function RemoteDirectoryPane({ host, terminalDirectory, sessionClientKey, appTheme, connectionKey, sessionId, connectionContextVersion, reloadKey, selectedPaths, clipboard, onSelectEntries, onClipboardChange, onUpload, onDownload, onRemoteCopy, onOperation, onHostKeyRequired }: Props) {
  const t = useLocaleText();
  const { alert, confirm, prompt } = useMessageDialogs();
  const locale = useContext(LocaleContext);
  const modifiedTimeFormatter = useMemo(() => new Intl.DateTimeFormat(locale === "en_us" ? "en-US" : "zh-CN", {
    year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }), [locale]);
  const [navigation, setNavigation] = useState(initialNavigationHistory);
  // 重连时只保留手动固定的目录，旧终端报告的路径不能用于新会话的首次读取
  const navigationHistory = navigation.followTerminal && navigation.sessionId !== sessionId ? initialNavigationHistory : navigation;
  const { followTerminal, paths, index: historyIndex } = navigationHistory;
  const requestedPath = paths[historyIndex] ?? ".";
  const setFollowTerminal = useCallback((enabled: boolean) => {
    setNavigation({ ...navigationHistory, sessionId, followTerminal: enabled });
  }, [navigationHistory, sessionId]);
  const preparedDirectoryRef = useRef<{ key: string; listing: RemoteDirectoryListing } | null>(null);
  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const pathEditorRef = useRef<HTMLInputElement>(null);
  const pathEditButtonRef = useRef<HTMLButtonElement>(null);
  const pathSegmentsRef = useRef<HTMLDivElement>(null);
  const [directoryView, setDirectoryView] = useState<RemoteDirectoryView | null>(null);
  const [pageLoadingRequest, setPageLoadingRequest] = useState<{ requestKey: string; generation: number } | null>(null);
  const [pageError, setPageError] = useState("");
  const [search, setSearch] = useState("");
  const [fileContextMenu, setFileContextMenu] = useState<RemoteFileContextMenu | null>(null);
  const [directorySyncOpen, setDirectorySyncOpen] = useState(false);
  const [directorySyncInitialItems, setDirectorySyncInitialItems] = useState<LocalDirectoryEntry[] | null>(null);
  const [directorySyncInitialRoot, setDirectorySyncInitialRoot] = useState<string | null>(null);
  const [directorySyncDirectionOnly, setDirectorySyncDirectionOnly] = useState<SyncDirection | null>(null);
  const [directorySyncRemotePath, setDirectorySyncRemotePath] = useState("");
  const [operationMessage, setOperationMessage] = useState("");
  const [operationLoading, setOperationLoading] = useState(false);
  const [fileDropTarget, setFileDropTarget] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [sortColumn, setSortColumn] = useState<RemoteDirectorySortColumn>("name");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [nameColumnWidth, setNameColumnWidth] = useState<number | null>(null);
  const [isResizingNameColumn, setIsResizingNameColumn] = useState(false);
  const [savedRemotePaths, setSavedRemotePaths] = useState<SavedRemotePath[]>(readSavedRemotePaths);
  const [savedRemotePathsOpen, setSavedRemotePathsOpen] = useState(false);
  const [savedRemotePathsError, setSavedRemotePathsError] = useState("");
  const fileContextMenuRef = useRef<HTMLDivElement>(null);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const tableScrollFrameRef = useRef(0);
  const tableRegionRef = useRef<HTMLDivElement>(null);
  const pendingRowFocusRef = useRef<{ index: number; path: string } | null>(null);
  const selectionAnchorRef = useRef<string | null>(null);
  const nameColumnHeaderRef = useRef<HTMLTableCellElement>(null);
  const nameColumnResizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const uploadDroppedFilesRef = useRef<(paths: string[]) => void>(() => {});
  const uploadDropBusyRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const savedRemotePathsTriggerRef = useRef<HTMLButtonElement>(null);
  const savedRemotePathsMenuRef = useRef<HTMLDivElement>(null);
  const directoryCacheRef = useRef(new Map<string, RemoteDirectoryListing>());
  const loadingMoreRequestRef = useRef<{ requestKey: string; generation: number } | null>(null);
  const hostId = host?.id;
  // 父组件监控采样会重建内联回调，目录请求只更新回调引用，不因回调变化重启
  const onSelectEntriesRef = useRef(onSelectEntries);
  const onHostKeyRequiredRef = useRef(onHostKeyRequired);

  useEffect(() => {
    if (!hostId || !sessionId || !isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<{ connectionId: string; sessionId: string; clientKey?: string; path: string }>("remote-file-preview-saved", (event) => {
      const saved = event.payload;
      if (disposed || saved.connectionId !== hostId) return;
      const sameTab = saved.clientKey ? saved.clientKey === sessionClientKey : saved.sessionId === sessionId;
      if (!sameTab) return;
      setRefreshVersion((version) => version + 1);
      onOperation(hostId, { operation: "编辑远程文件", detail: saved.path, status: "success" });
    }).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [hostId, onOperation, sessionClientKey, sessionId]);

  const connected = Boolean(connectionKey && sessionId);
  const remoteClipboard = clipboard?.connectionId === hostId ? clipboard : null;
  const requestKey = createRemoteDirectoryRequestKey({ hostId, connectionKey, sessionId, connectionContextVersion, requestedPath, reloadKey, refreshVersion });
  const cacheKey = hostId && sessionId ? createRemoteDirectoryCacheKey(hostId, sessionId, requestedPath, connectionContextVersion) : "";
  const currentRequestKeyRef = useRef(requestKey);
  const requestGenerationRef = useRef(0);
  const connectionContextVersionRef = useRef(connectionContextVersion);
  const uploadContextRef = useRef<{ cacheKey: string; sessionId: string | null } | null>(null);
  const pageLoading = pageLoadingRequest?.requestKey === requestKey;
  useLayoutEffect(() => {
    onSelectEntriesRef.current = onSelectEntries;
    onHostKeyRequiredRef.current = onHostKeyRequired;
    const sessionChanged = uploadContextRef.current !== null && uploadContextRef.current.sessionId !== sessionId;
    if (sessionChanged) {
      setDirectorySyncOpen(false);
      preparedDirectoryRef.current = null;
    }
    if (!connected || sessionChanged) setSavedRemotePathsOpen(false);
    uploadContextRef.current = { cacheKey, sessionId };
    if (connectionContextVersionRef.current !== connectionContextVersion) {
      connectionContextVersionRef.current = connectionContextVersion;
      directoryCacheRef.current.clear();
      setDirectorySyncOpen(false);
      setSavedRemotePathsOpen(false);
      onClipboardChange(null);
    }
    if (currentRequestKeyRef.current === requestKey) return;
    currentRequestKeyRef.current = requestKey;
    requestGenerationRef.current += 1;
    loadingMoreRequestRef.current = null;
    setPageLoadingRequest(null);
    setPageError("");
    selectionAnchorRef.current = null;
    onSelectEntries([]);
    setFileContextMenu(null);
    setFileDropTarget(false);
    // 缓存页的位置只用于展示，等首屏刷新后才能继续翻页
    const cached = directoryCacheRef.current.get(cacheKey);
    setDirectoryView(cached ? { requestKey, status: "cached", listing: cached } : null);
  }, [cacheKey, connected, connectionContextVersion, onClipboardChange, onHostKeyRequired, onSelectEntries, requestKey, sessionId]);
  useLayoutEffect(() => () => { uploadContextRef.current = null; }, []);
  const view = directoryView?.requestKey === requestKey ? directoryView : null;
  const directory = view?.status === "ready" ? view.listing : null;
  const visibleDirectory = view?.status === "cached" ? view.listing : directory;
  const currentPath = directory?.path ?? "";
  const pathInput = pathDraft ?? visibleDirectory?.path ?? requestedPath;
  const breadcrumbPath = pathDraft === null ? visibleDirectory?.path ?? "" : "";
  const pathSegments = useMemo(() => remotePathSegments(breadcrumbPath), [breadcrumbPath]);
  useLayoutEffect(() => {
    const container = pathSegmentsRef.current;
    if (container) container.scrollLeft = container.scrollWidth;
  }, [pathSegments]);
  const entries = visibleDirectory?.entries ?? emptyRemoteDirectoryEntries;
  const nextOffset = directory?.nextOffset ?? null;
  const error = view?.status === "failed" ? view.error : "";
  const reading = !view || view.status === "cached";
  const fileActionsDisabled = !directory || operationLoading;
  const [tableScrollTop, setTableScrollTop] = useState(0);
  const [tableViewportHeight, setTableViewportHeight] = useState(0);
  const canShowFileDropTarget = !fileActionsDisabled && !directorySyncOpen && isTauri();
  const isFileDropTargetActive = fileDropTarget && canShowFileDropTarget;
  const hostSavedRemotePaths = savedRemotePaths.filter((item) => item.connectionId === hostId);
  const currentRemotePathIsSaved = hostSavedRemotePaths.some((item) => item.path === currentPath);

  useLayoutEffect(() => {
    const trigger = savedRemotePathsTriggerRef.current;
    const menu = savedRemotePathsMenuRef.current;
    if (!connected || !savedRemotePathsOpen || !trigger || !menu) return;

    const positionMenu = () => {
      const anchor = trigger.getBoundingClientRect();
      const viewportInset = 16;
      const gap = 6;
      const below = window.innerHeight - anchor.bottom - gap - viewportInset;
      const above = anchor.top - gap - viewportInset;
      // 用未受剩余空间限制的高度决定展开方向
      menu.style.removeProperty("--saved-paths-available-height");
      const openAbove = menu.offsetHeight > below && above > below;
      menu.style.setProperty("--saved-paths-available-height", `${Math.max(0, Math.floor(openAbove ? above : below))}px`);
      const left = Math.min(anchor.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - viewportInset);
      menu.style.left = `${Math.max(viewportInset, left)}px`;
      menu.style.top = openAbove ? "auto" : `${anchor.bottom + gap}px`;
      menu.style.bottom = openAbove ? `${window.innerHeight - anchor.top + gap}px` : "auto";
    };

    const isInsideMenu = (target: EventTarget | null) => target instanceof Node && (trigger.contains(target) || menu.contains(target));
    const closeOnOutsideInteraction = (event: Event) => {
      if (!isInsideMenu(event.target)) setSavedRemotePathsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !isInsideMenu(event.target)) return;
      event.preventDefault();
      setSavedRemotePathsOpen(false);
      (trigger.disabled ? tableRegionRef.current : trigger)?.focus({ preventScroll: true });
    };
    const repositionOnScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(trigger)) positionMenu();
    };
    const resizeObserver = new ResizeObserver(() => {
      if (trigger.getClientRects().length === 0) setSavedRemotePathsOpen(false);
      else positionMenu();
    });
    positionMenu();
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    resizeObserver.observe(trigger.closest(".remote-directory-pane") ?? trigger);
    resizeObserver.observe(menu);
    window.addEventListener("resize", positionMenu);
    window.addEventListener("scroll", repositionOnScroll, true);
    document.addEventListener("pointerdown", closeOnOutsideInteraction);
    document.addEventListener("focusin", closeOnOutsideInteraction);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", positionMenu);
      window.removeEventListener("scroll", repositionOnScroll, true);
      document.removeEventListener("pointerdown", closeOnOutsideInteraction);
      document.removeEventListener("focusin", closeOnOutsideInteraction);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [connected, savedRemotePathsOpen]);

  useLayoutEffect(() => {
    const menu = fileContextMenuRef.current;
    if (!fileContextMenu || !menu) return;

    const isInsideMenu = (target: EventTarget | null) => target instanceof Node && menu.contains(target);
    const closeOnOutsideInteraction = (event: Event) => {
      if (!isInsideMenu(event.target)) setFileContextMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !isInsideMenu(event.target)) return;
      event.preventDefault();
      setFileContextMenu(null);
      const anchor = fileContextMenu.kind === "entry" ? fileContextMenu.anchor : null;
      const target = anchor?.isConnected && !anchor.disabled && anchor.getClientRects().length > 0
        ? anchor
        : tableRegionRef.current;
      target?.focus({ preventScroll: true });
    };
    const resizeObserver = new ResizeObserver(() => {
      if (menu.getClientRects().length === 0) setFileContextMenu(null);
    });
    (menu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menu).focus({ preventScroll: true });
    resizeObserver.observe(menu);
    document.addEventListener("pointerdown", closeOnOutsideInteraction);
    document.addEventListener("focusin", closeOnOutsideInteraction);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      resizeObserver.disconnect();
      document.removeEventListener("pointerdown", closeOnOutsideInteraction);
      document.removeEventListener("focusin", closeOnOutsideInteraction);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [fileContextMenu]);

  useEffect(() => {
    const element = tableScrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setTableViewportHeight(element.clientHeight));
    observer.observe(element);
    setTableViewportHeight(element.clientHeight);
    return () => {
      observer.disconnect();
      if (tableScrollFrameRef.current) cancelAnimationFrame(tableScrollFrameRef.current);
    };
  }, [connected]);

  useEffect(() => {
    const element = tableScrollRef.current;
    if (element) element.scrollTop = 0;
  }, [refreshVersion, requestedPath, search, sortColumn, sortDirection]);

  const searchQuery = search.toLocaleLowerCase();
  const visibleEntries = useMemo(() => entries
    .filter((entry) => entry.name.toLocaleLowerCase().includes(searchQuery))
    .sort((left, right) => {
      const direction = sortDirection === "asc" ? 1 : -1;
      if (sortColumn === "name") {
        const directoryOrder = Number(right.kind === "directory") - Number(left.kind === "directory");
        if (directoryOrder !== 0) return directoryOrder;
      }
      const comparison = sortColumn === "name"
        ? left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
        : sortColumn === "kind"
          ? left.kind.localeCompare(right.kind)
          : sortColumn === "permissions"
            ? compareOptionalNumber(remotePermissionBits(left.permissions), remotePermissionBits(right.permissions))
            : compareOptionalNumber(left[sortColumn], right[sortColumn]);
      return comparison * direction || left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    }), [entries, searchQuery, sortColumn, sortDirection]);
  const selectedPathSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const selectedEntries = useMemo(() => directory && selectedPathSet.size > 0
    ? visibleEntries.filter((entry) => selectedPathSet.has(entry.path))
    : emptyRemoteDirectoryEntries, [directory, selectedPathSet, visibleEntries]);
  const hasSelectedFiles = useMemo(() => selectedEntries.some((entry) => entry.kind === "file"), [selectedEntries]);
  const selectedEntry = selectedEntries.length === 1 ? selectedEntries[0] : null;
  const virtualizeRows = visibleEntries.length > remoteDirectoryVirtualizationThreshold;
  const firstVisibleRow = virtualizeRows
    ? Math.max(0, Math.floor(Math.max(0, tableScrollTop - remoteDirectoryRowHeight) / remoteDirectoryRowHeight) - 10)
    : 0;
  const lastVisibleRow = virtualizeRows
    ? Math.min(visibleEntries.length, Math.max(
      firstVisibleRow + 40,
      Math.ceil((tableScrollTop + tableViewportHeight - remoteDirectoryRowHeight) / remoteDirectoryRowHeight) + 10,
    ))
    : visibleEntries.length;

  useLayoutEffect(() => {
    const pending = pendingRowFocusRef.current;
    if (!pending) return;
    pendingRowFocusRef.current = null;
    if (!directory || visibleEntries[pending.index]?.path !== pending.path) return;
    const button = findRemoteDirectoryRowButton(tableScrollRef.current, pending.index);
    (button ?? tableRegionRef.current)?.focus({ preventScroll: true });
  }, [directory, tableScrollTop, visibleEntries]);

  const navigateFileRows = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!directory || visibleEntries.length === 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || !remoteDirectoryNavigationKeys.includes(event.key)) return false;
    const target = event.target;
    const fromList = target === event.currentTarget;
    const rowIndex = target instanceof HTMLButtonElement ? target.dataset.remoteRowIndex : undefined;
    if (!fromList && rowIndex === undefined) return false;

    const scroll = tableScrollRef.current;
    const table = scroll?.querySelector("table");
    const body = table?.tBodies[0];
    if (!scroll || !body || scroll.clientHeight === 0) return false;
    const scrollBounds = scroll.getBoundingClientRect();
    const viewportTop = scroll.scrollTop;
    const headerHeight = table?.tHead?.getBoundingClientRect().height ?? remoteDirectoryRowHeight;
    const bodyTop = body.getBoundingClientRect().top - scrollBounds.top + viewportTop;
    const firstViewportIndex = Math.max(0, Math.floor((viewportTop + headerHeight - bodyTop) / remoteDirectoryRowHeight));
    const pageRows = Math.max(1, Math.floor((scroll.clientHeight - headerHeight) / remoteDirectoryRowHeight));
    const currentIndex = fromList
      ? visibleEntries.findIndex((entry) => entry.path === selectionAnchorRef.current)
      : Number(rowIndex);
    let nextIndex = currentIndex < 0 ? firstViewportIndex : currentIndex;
    switch (event.key) {
      case "ArrowUp": if (currentIndex >= 0) nextIndex -= 1; break;
      case "ArrowDown": if (currentIndex >= 0) nextIndex += 1; break;
      case "PageUp": nextIndex -= pageRows; break;
      case "PageDown": nextIndex += pageRows; break;
      case "Home": nextIndex = 0; break;
      case "End": nextIndex = visibleEntries.length - 1; break;
    }
    nextIndex = Math.min(visibleEntries.length - 1, Math.max(0, nextIndex));
    const entry = visibleEntries[nextIndex];
    if (!entry) return false;
    event.preventDefault();

    const button = findRemoteDirectoryRowButton(scroll, nextIndex);
    const rowBounds = button?.closest("tr")?.getBoundingClientRect();
    const rowTop = rowBounds ? rowBounds.top - scrollBounds.top + viewportTop : bodyTop + nextIndex * remoteDirectoryRowHeight;
    const rowBottom = rowTop + (rowBounds?.height ?? remoteDirectoryRowHeight);
    // 滚到目标行后，等虚拟列表挂载对应按钮再移交焦点
    pendingRowFocusRef.current = button ? null : { index: nextIndex, path: entry.path };
    if (rowTop < viewportTop + headerHeight) scroll.scrollTop = rowTop - headerHeight;
    else if (rowBottom > viewportTop + scroll.clientHeight) scroll.scrollTop = rowBottom - scroll.clientHeight;
    setTableScrollTop(scroll.scrollTop);
    button?.focus({ preventScroll: true });
    return true;
  };

  const changeSearch = (value: string) => {
    const query = value.toLocaleLowerCase();
    const matchesSearch = (entry: RemoteDirectoryEntry) => entry.name.toLocaleLowerCase().includes(query);
    setSearch(value);
    setFileContextMenu(null);
    if (selectionAnchorRef.current && !visibleEntries.some((entry) => entry.path === selectionAnchorRef.current && matchesSearch(entry))) {
      selectionAnchorRef.current = null;
    }
    const nextSelection = selectedEntries.filter(matchesSearch);
    if (nextSelection.length !== selectedPaths.length) onSelectEntries(nextSelection);
  };

  const setRemoteClipboardFromSelection = (mode: "copy" | "cut", entry?: RemoteDirectoryEntry) => {
    if (!hostId || !directory) return;
    const selection = entry && !selectedPathSet.has(entry.path) ? [entry] : selectedEntries;
    const files = selection.filter((file) => file.kind === "file").map((file) => ({ sourcePath: file.path, fileName: file.name }));
    if (files.length > 0) onClipboardChange({ connectionId: hostId, files, mode });
  };

  const sortBy = (column: RemoteDirectorySortColumn) => {
    if (column === sortColumn) setSortDirection((direction) => direction === "asc" ? "desc" : "asc");
    else {
      setSortColumn(column);
      setSortDirection("asc");
    }
  };
  const sortIndicator = (column: RemoteDirectorySortColumn) => column === sortColumn ? (sortDirection === "asc" ? "↑" : "↓") : "";
  const setBoundedNameColumnWidth = (width: number) => {
    setNameColumnWidth(Math.round(Math.min(remoteDirectoryNameColumnMaxWidth, Math.max(remoteDirectoryNameColumnMinWidth, width))));
  };
  const startNameColumnResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const startWidth = nameColumnHeaderRef.current?.getBoundingClientRect().width;
    if (!startWidth) return;
    event.preventDefault();
    event.stopPropagation();
    nameColumnResizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth };
    setIsResizingNameColumn(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveNameColumnResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const resize = nameColumnResizeRef.current;
    if (!resize || resize.pointerId !== event.pointerId) return;
    event.preventDefault();
    setBoundedNameColumnWidth(resize.startWidth + event.clientX - resize.startX);
  };
  const endNameColumnResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (nameColumnResizeRef.current?.pointerId !== event.pointerId) return;
    nameColumnResizeRef.current = null;
    setIsResizingNameColumn(false);
  };
  const handleNameColumnResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const currentWidth = nameColumnWidth ?? nameColumnHeaderRef.current?.getBoundingClientRect().width ?? 320;
    const step = event.shiftKey ? 48 : 16;
    const nextWidth = event.key === "ArrowLeft"
      ? currentWidth - step
      : event.key === "ArrowRight"
        ? currentWidth + step
        : event.key === "Home"
          ? remoteDirectoryNameColumnMinWidth
          : event.key === "End"
            ? remoteDirectoryNameColumnMaxWidth
            : null;
    if (nextWidth === null) return;
    event.preventDefault();
    event.stopPropagation();
    setBoundedNameColumnWidth(nextWidth);
  };

  const persistSavedRemotePaths = (nextPaths: SavedRemotePath[]) => {
    try {
      window.localStorage.setItem(savedRemotePathsStorageKey, JSON.stringify(nextPaths));
      setSavedRemotePaths(nextPaths);
      setSavedRemotePathsError("");
      return true;
    } catch {
      setSavedRemotePathsError("无法保存常用目录");
      return false;
    }
  };

  const toggleCurrentRemotePathSaved = () => {
    if (!hostId || !currentPath.startsWith("/")) return;
    if (currentRemotePathIsSaved) {
      persistSavedRemotePaths(savedRemotePaths.filter((item) => !(item.connectionId === hostId && item.path === currentPath)));
      return;
    }
    if (hostSavedRemotePaths.length >= maximumSavedRemotePathsPerHost) {
      setSavedRemotePathsError("每台服务器最多保存 30 个常用目录");
      return;
    }
    if (savedRemotePaths.length >= maximumSavedRemotePathsTotal) {
      setSavedRemotePathsError("常用目录数量已达到上限");
      return;
    }
    persistSavedRemotePaths([...savedRemotePaths, { connectionId: hostId, path: currentPath }]);
  };

  const removeSavedRemotePath = (path: string, button: HTMLButtonElement) => {
    if (!hostId) return;
    const nextPaths = savedRemotePaths.filter((item) => !(item.connectionId === hostId && item.path === path));
    if (!persistSavedRemotePaths(nextPaths) || button !== document.activeElement) return;
    const row = button.closest(".remote-directory-saved-path-row");
    const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
    const nextButton = adjacent?.querySelector<HTMLButtonElement>(".remote-directory-saved-path-open")
      ?? savedRemotePathsMenuRef.current?.querySelector<HTMLButtonElement>(".remote-directory-saved-path-current:not(:disabled)");
    if (nextButton) nextButton.focus();
    else {
      setSavedRemotePathsOpen(false);
      tableRegionRef.current?.focus({ preventScroll: true });
    }
  };

  const showDirectoryListing = useCallback((listing: RemoteDirectoryListing) => {
    if (hostId && sessionId) {
      cacheRemoteDirectory(directoryCacheRef.current, cacheKey, listing);
      if (listing.path !== requestedPath) {
        const canonicalKey = createRemoteDirectoryCacheKey(hostId, sessionId, listing.path, connectionContextVersion);
        cacheRemoteDirectory(directoryCacheRef.current, canonicalKey, listing);
      }
    }
    setDirectoryView({ requestKey, status: "ready", listing });
  }, [cacheKey, connectionContextVersion, hostId, requestedPath, requestKey, sessionId]);

  const failDirectoryRead = useCallback((failure: string | RemoteDirectoryFailure) => {
    const message = typeof failure === "string" ? failure : remoteDirectoryReadErrors[failure.status];
    directoryCacheRef.current.clear();
    setDirectoryView({ requestKey, status: "failed", error: message });
    selectionAnchorRef.current = null;
    onSelectEntriesRef.current([]);
    setFileContextMenu(null);
    setFileDropTarget(false);
    if (typeof failure !== "string" && (failure.status === "host_key_confirmation_required" || failure.status === "host_key_changed")) {
      onHostKeyRequiredRef.current(failure);
    }
  }, [requestKey]);

  useEffect(() => {
    if (!connectionKey || !sessionId || !hostId || !isTauri()) return;
    let cancelled = false;
    const requestGeneration = requestGenerationRef.current;
    const isCurrentRequest = () => !cancelled
      && currentRequestKeyRef.current === requestKey
      && requestGenerationRef.current === requestGeneration;

    // 跟随切换前已经读到首屏，复用这次结果，后续刷新仍按原路径请求
    const prepared = preparedDirectoryRef.current;
    preparedDirectoryRef.current = null;
    if (prepared?.key === cacheKey) {
      showDirectoryListing(prepared.listing);
      return;
    }
    void readRemoteDirectoryPage(hostId, sessionId, requestedPath)
      .then((result) => {
        if (!isCurrentRequest()) return;
        if (result.status === "listed") showDirectoryListing(result);
        else failDirectoryRead(result);
      })
      .catch((reason: unknown) => {
        if (isCurrentRequest()) failDirectoryRead(`读取远程目录失败：${String(reason)}`);
      });

    return () => { cancelled = true; };
  }, [cacheKey, connectionKey, failDirectoryRead, hostId, requestedPath, requestKey, sessionId, showDirectoryListing]);

  useLayoutEffect(() => () => { loadingMoreRequestRef.current = null; }, []);

  const openPath = useCallback((path: string, source: "manual" | "terminal" = "manual", index?: number) => {
    const nextPath = path === "" ? "." : path;
    const nextPaths = index === undefined ? paths.slice(0, historyIndex + 1) : paths;
    if (index === undefined) {
      if (nextPaths.at(-1) !== nextPath) nextPaths.push(nextPath);
      if (nextPaths.length > 50) nextPaths.shift();
    }
    setNavigation({ paths: nextPaths, index: index ?? nextPaths.length - 1, sessionId, followTerminal: source === "terminal" });
    if (source === "terminal") setSearch("");
    setPathDraft(null);
    if (nextPath === requestedPath) {
      if (!reading) setRefreshVersion((version) => version + 1);
      return;
    }
    setOperationMessage("");
  }, [historyIndex, paths, reading, requestedPath, sessionId]);

  // 编辑路径、拖放和文件操作期间不变更用户的操作目标
  const canFollow = connected && followTerminal && pathDraft === null && !operationLoading
    && !directorySyncOpen && !fileContextMenu && !savedRemotePathsOpen && !fileDropTarget;
  useLayoutEffect(() => {
    if (!canFollow || !hostId || !sessionId || !terminalDirectory || !isTauri()
      || terminalDirectory === requestedPath || terminalDirectory === currentPath) return;
    let cancelled = false;
    // 只在新目录可读时切换，快速连续切换时仅接收最后一次请求
    const timer = window.setTimeout(async () => {
      try {
        const result = await readRemoteDirectoryPage(hostId, sessionId, terminalDirectory);
        if (cancelled) return;
        if (result.status === "listed") {
          const key = createRemoteDirectoryCacheKey(hostId, sessionId, terminalDirectory, connectionContextVersion);
          preparedDirectoryRef.current = { key, listing: result };
          openPath(terminalDirectory, "terminal");
        } else {
          setFollowTerminal(false);
          if (result.status === "path_not_allowed") setOperationMessage(remoteDirectoryReadErrors[result.status]);
          else failDirectoryRead(result);
        }
      } catch (reason) {
        if (cancelled) return;
        setFollowTerminal(false);
        setOperationMessage(`读取远程目录失败：${String(reason)}`);
      }
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [canFollow, connectionContextVersion, currentPath, failDirectoryRead, hostId, openPath, requestedPath, sessionId, setFollowTerminal, terminalDirectory]);

  const navigateHistory = (direction: -1 | 1) => {
    const nextIndex = historyIndex + direction;
    const nextPath = paths[nextIndex];
    if (nextPath !== undefined) openPath(nextPath, "manual", nextIndex);
  };

  const loadMore = async () => {
    if (!hostId || !sessionId || !directory || nextOffset === null || pageLoading || loadingMoreRequestRef.current || !isTauri()) return;
    const pageRequest = { requestKey, generation: requestGenerationRef.current };
    loadingMoreRequestRef.current = pageRequest;
    setPageLoadingRequest(pageRequest);
    setPageError("");
    const isCurrentPage = () => currentRequestKeyRef.current === pageRequest.requestKey
      && requestGenerationRef.current === pageRequest.generation
      && loadingMoreRequestRef.current === pageRequest;
    try {
      const result = await readRemoteDirectoryPage(hostId, sessionId, requestedPath, nextOffset);
      if (!isCurrentPage()) return;
      if (result.status === "listed") {
        const listing = appendRemoteDirectoryPage(directory, result);
        if (listing) showDirectoryListing(listing);
        else failDirectoryRead("远程目录已变化，请刷新目录");
      } else if (result.status === "invalid_pagination") {
        setPageError(remoteDirectoryReadErrors.invalid_pagination);
      } else {
        failDirectoryRead(result);
      }
    } catch (reason) {
      if (isCurrentPage()) setPageError(`加载更多失败：${String(reason)}`);
    } finally {
      if (loadingMoreRequestRef.current === pageRequest) {
        loadingMoreRequestRef.current = null;
        setPageLoadingRequest(null);
      }
    }
  };

  const selectEntry = (entry: RemoteDirectoryEntry, event: MouseEvent<HTMLElement>) => {
    if (!directory) return;
    if (event.detail > 0) tableRegionRef.current?.focus({ preventScroll: true });
    const isAdditive = event.ctrlKey || event.metaKey;
    const targetIndex = visibleEntries.findIndex((candidate) => candidate.path === entry.path);
    const anchorPath = selectionAnchorRef.current
      ?? selectedEntries.at(-1)?.path
      ?? entry.path;
    const anchorIndex = visibleEntries.findIndex((candidate) => candidate.path === anchorPath);
    const paths = new Set(isAdditive ? selectedEntries.map((candidate) => candidate.path) : []);
    if (event.shiftKey && anchorIndex >= 0 && targetIndex >= 0) {
      const first = Math.min(anchorIndex, targetIndex);
      const last = Math.max(anchorIndex, targetIndex);
      for (const candidate of visibleEntries.slice(first, last + 1)) paths.add(candidate.path);
      selectionAnchorRef.current = anchorPath;
      onSelectEntries(visibleEntries.filter((candidate) => paths.has(candidate.path)));
      return;
    }

    if (isAdditive) {
      if (paths.has(entry.path)) paths.delete(entry.path);
      else paths.add(entry.path);
    } else {
      paths.add(entry.path);
    }
    selectionAnchorRef.current = entry.path;
    onSelectEntries(visibleEntries.filter((candidate) => paths.has(candidate.path)));
  };

  const openEntryContextMenu = (entry: RemoteDirectoryEntry, event: MouseEvent<HTMLTableRowElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!directory) return;
    if (!selectedPathSet.has(entry.path)) {
      selectionAnchorRef.current = entry.path;
      onSelectEntries([entry]);
    }
    const menuWidth = 220;
    const menuItemCount = entry.kind === "file"
      ? 7
      : entry.kind === "directory" ? 5 + Number(Boolean(remoteClipboard)) : entry.kind === "symlink" ? 3 : 2;
    const menuHeight = menuItemCount * 34 + 10;
    setFileContextMenu({
      kind: "entry",
      entry,
      anchor: event.currentTarget.querySelector<HTMLButtonElement>(".remote-directory-entry-name"),
      x: Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8)),
      y: Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8)),
    });
  };

  const copyRemotePath = async (entry: RemoteDirectoryEntry) => {
    setFileContextMenu(null);
    try {
      await navigator.clipboard.writeText(entry.path);
      setOperationMessage("远程路径已复制");
      window.setTimeout(() => setOperationMessage((message) => message === "远程路径已复制" ? "" : message), 1800);
    } catch {
      setOperationMessage("无法访问系统剪贴板，远程路径未复制");
    }
  };

  const openDirectoryContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest("tbody tr")) return;
    event.preventDefault();
    if (!directory || !remoteClipboard) {
      setFileContextMenu(null);
      return;
    }
    const menuWidth = 220;
    const menuHeight = 44;
    setFileContextMenu({
      kind: "directory",
      x: Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8)),
      y: Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8)),
    });
  };

  const uploadLocalFiles = async (files: Array<{ path: string; name: string }>) => {
    if (!currentPath || files.length === 0 || uploadContextRef.current?.cacheKey !== cacheKey) return;
    if (new Set(files.map((file) => file.name)).size !== files.length) {
      setOperationMessage(t("所选文件包含同名文件，无法上传到同一目录"));
      return;
    }
    const plans = files.map((file) => ({
      file,
      existing: entries.find((entry) => entry.name === file.name),
    }));
    const blocked = plans.find((plan) => plan.existing && plan.existing.kind !== "file" && plan.existing.kind !== "symlink");
    if (blocked?.existing) {
      await alert({ title: t("无法覆盖"), message: `${t("无法覆盖，目标已存在：")}${blocked.existing.path}`, kind: "error" });
      return;
    }
    const conflicts = plans.filter((plan) => plan.existing);
    if (conflicts.length > 0) {
      const names = conflicts.slice(0, 4).map((plan) => plan.file.name).join("\n");
      const more = conflicts.length > 4 ? "\n…" : "";
      const message = t("覆盖冲突确认").replace("{count}", String(conflicts.length)).replace("{location}", t("远程"));
      const approved = await confirm({ title: t("确认覆盖"), message: `${message}\n${names}${more}`, kind: "warning" });
      if (!approved || uploadContextRef.current?.cacheKey !== cacheKey) return;
    }
    for (const { file, existing } of plans) {
      onUpload({
        localPath: file.path,
        remotePath: joinRemotePath(currentPath, file.name),
        fileName: file.name,
        overwrite: Boolean(existing),
      });
    }
  };

  const runLocalUpload = async (getPaths: () => Promise<string[] | null>) => {
    if (!connected || !hostId || !currentPath || !isTauri() || operationLoading) return;
    setOperationLoading(true);
    setOperationMessage("");
    try {
      const paths = await getPaths();
      if (!paths) return;
      const files = paths
        .map((path) => ({ path, name: localFileName(path) }))
        .filter((file) => file.name.length > 0);
      await uploadLocalFiles(files);
    } catch (reason) {
      setOperationMessage(`${t("上传文件失败：")}${String(reason)}`);
    } finally {
      setOperationLoading(false);
    }
  };

  const inspectDroppedPaths = async (paths: string[]) => {
    if (!connected || !hostId || !currentPath || !isTauri() || operationLoading || uploadDropBusyRef.current) return;
    uploadDropBusyRef.current = true;
    setOperationLoading(true);
    setOperationMessage("");
    try {
      const items = await invoke<LocalDirectoryEntry[]>("inspect_local_paths", { paths });
      if (uploadContextRef.current?.cacheKey !== cacheKey) return;
      if (items.some((item) => item.kind !== "file" && item.kind !== "directory")) {
        setOperationMessage(t("符号链接或特殊文件不支持上传"));
        return;
      }
      if (items.some((item) => item.kind === "directory")) {
        setDirectorySyncInitialItems(items);
        setDirectorySyncInitialRoot(null);
        setDirectorySyncDirectionOnly("upload");
        setDirectorySyncRemotePath(currentPath);
        setDirectorySyncOpen(true);
      } else {
        await uploadLocalFiles(items.map((item) => ({ path: item.path, name: item.name })));
      }
    } catch (reason) {
      setOperationMessage(`${t("读取拖放项目失败：")}${String(reason)}`);
    } finally {
      setOperationLoading(false);
      uploadDropBusyRef.current = false;
    }
  };

  const uploadSelectedLocalFiles = () => runLocalUpload(async () => {
    const selection = await open({ multiple: true, title: t("选择要上传的文件") });
    if (!selection) return null;
    return Array.isArray(selection) ? selection : [selection];
  });
  useEffect(() => {
    uploadDroppedFilesRef.current = (paths) => { void inspectDroppedPaths(paths); };
  });

  useEffect(() => {
    if (!canShowFileDropTarget) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent((event) => {
      if (disposed) return;
      const payload = event.payload;
      if (payload.type === "leave") {
        setFileDropTarget(false);
        return;
      }
      const rectangle = tableRegionRef.current?.getBoundingClientRect();
      const scale = window.devicePixelRatio || 1;
      const x = payload.position.x / scale;
      const y = payload.position.y / scale;
      const isInsideTable = Boolean(rectangle && x >= rectangle.left && x <= rectangle.right && y >= rectangle.top && y <= rectangle.bottom);
      setFileDropTarget(isInsideTable && payload.type !== "drop");
      if (payload.type === "drop" && isInsideTable && payload.paths.length > 0) {
        uploadDroppedFilesRef.current(payload.paths);
      }
    }).then((stopListening) => {
      if (disposed) stopListening();
      else unlisten = stopListening;
    }).catch((reason: unknown) => {
      if (!disposed) setOperationMessage(`${t("启用文件拖放失败：")}${String(reason)}`);
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [canShowFileDropTarget, t]);

  const downloadSelectedRemoteFiles = async () => {
    const files = selectedEntries.filter((entry) => entry.kind === "file");
    if (!connected || files.length === 0 || !currentPath || !isTauri()) return;
    const invalidFile = files.find(({ name }) => name.includes("/") || !isWindowsCompatibleRelativePath(name));
    if (invalidFile) {
      setOperationMessage(`${t("远程名称不能安全保存到 Windows 文件夹")} ${JSON.stringify(invalidFile.name)}`);
      return;
    }
    if (new Set(files.map(({ name }) => name.toLowerCase())).size !== files.length) {
      setOperationMessage(t("所选文件在 Windows 上存在同名冲突，请分批下载到不同文件夹"));
      return;
    }

    setOperationLoading(true);
    setOperationMessage("");
    try {
      const selection = await open({ directory: true, multiple: false, title: t("选择下载到本机的文件夹") });
      if (typeof selection !== "string") return;
      const localDirectory = await invoke<LocalDirectoryResult>("list_local_directory", { path: selection });
      const plans = files.map((file) => ({
        file,
        existing: localDirectory.entries.find((entry) => entry.name.toLowerCase() === file.name.toLowerCase()),
      }));
      const blocked = plans.find((plan) => plan.existing && plan.existing.kind !== "file");
      if (blocked?.existing) {
        await alert({ title: t("无法覆盖"), message: `${t("无法覆盖，目标已存在：")}${blocked.existing.path}`, kind: "error" });
        return;
      }
      const conflicts = plans.filter((plan) => plan.existing);
      if (conflicts.length > 0) {
        const names = conflicts.slice(0, 4).map((plan) => plan.file.name).join("\n");
        const more = conflicts.length > 4 ? "\n…" : "";
        const message = t("覆盖冲突确认").replace("{count}", String(conflicts.length)).replace("{location}", t("本地"));
        const approved = await confirm({ title: t("确认覆盖"), message: `${message}\n${names}${more}`, kind: "warning" });
        if (!approved) return;
      }
      for (const { file, existing } of plans) {
        onDownload({
          localPath: joinLocalPath(localDirectory.path, file.name),
          remotePath: file.path,
          fileName: file.name,
          overwrite: Boolean(existing),
        });
      }
    } catch (reason) {
      setOperationMessage("选择下载文件夹失败：" + String(reason));
    } finally {
      setOperationLoading(false);
    }
  };

  const downloadRemoteDirectory = async (entry: RemoteDirectoryEntry) => {
    if (fileActionsDisabled || !isTauri()) return;
    if (!isWindowsCompatibleRelativePath(entry.name)) {
      setOperationMessage(t("远程名称不能安全保存到 Windows 文件夹"));
      return;
    }

    setOperationLoading(true);
    setOperationMessage("");
    try {
      const selection = await open({ directory: true, multiple: false, title: t("选择下载文件夹") });
      if (typeof selection !== "string") return;
      const parent = await invoke<LocalDirectoryResult>("list_local_directory", { path: selection });
      const existing = parent.entries.find((item) => item.name.toLowerCase() === entry.name.toLowerCase());
      if (existing && existing.kind !== "directory") {
        setOperationMessage(`${t("无法覆盖，目标已存在：")}${existing.path}`);
        return;
      }

      let localRoot = existing?.path;
      if (!localRoot) {
        await invoke<void>("create_local_directories", { root: parent.path, relativePaths: [entry.name] });
        localRoot = joinLocalPath(parent.path, entry.name);
      }

      setDirectorySyncInitialItems(null);
      setDirectorySyncInitialRoot(localRoot);
      setDirectorySyncDirectionOnly("download");
      setDirectorySyncRemotePath(entry.path);
      setDirectorySyncOpen(true);
    } catch (reason) {
      setOperationMessage(`${t("下载文件夹失败：")}${String(reason)}`);
    } finally {
      setOperationLoading(false);
    }
  };

  const runRemoteOperation = async (
    operation: "create_directory" | "rename" | "move" | "delete",
    path: string,
    name?: string,
    options?: { destinationPath?: string; overwrite?: boolean; manageLoading?: boolean },
  ): Promise<RemoteFileOperationResult | null> => {
    if (!connected || !hostId || !isTauri()) return null;
    const manageLoading = options?.manageLoading !== false;
    if (manageLoading) setOperationLoading(true);
    setOperationMessage("");
    try {
      const result = await invoke<RemoteFileOperationResult>("mutate_remote_path", {
        sessionId,
        request: {
          connectionId: hostId,
          operation,
          path,
          ...(name === undefined ? {} : { name }),
          ...(options?.destinationPath === undefined ? {} : { destinationPath: options.destinationPath }),
          ...(options?.overwrite === undefined ? {} : { overwrite: options.overwrite }),
        },
      });
      switch (result.status) {
        case "completed":
          if (hostId) onOperation(hostId, { operation: remoteOperationLabel(operation), detail: path, status: "success" });
          setOperationMessage("操作完成");
          setRefreshVersion((version) => version + 1);
          break;
        case "completed_with_warning":
          if (hostId) onOperation(hostId, { operation: remoteOperationLabel(operation), detail: path, status: "success" });
          setOperationMessage("移动完成，但旧文件的临时备份无法自动清理，请检查远程目录");
          setRefreshVersion((version) => version + 1);
          break;
        case "destination_exists":
          if (hostId) onOperation(hostId, { operation: remoteOperationLabel(operation), detail: path, status: "failure" });
          setOperationMessage(`同名目标已存在：${result.path}`);
          break;
        case "authentication_rejected":
          if (hostId) onOperation(hostId, { operation: remoteOperationLabel(operation), detail: path, status: "failure" });
          setOperationMessage("SSH 服务器拒绝了此认证方式或凭据，请检查连接设置");
          break;
        case "host_key_confirmation_required":
          setOperationMessage("首次连接需要确认服务器主机密钥；确认后请重新执行文件操作");
          onHostKeyRequired(result);
          break;
        case "host_key_changed":
          setOperationMessage("服务器主机密钥已变化，文件操作已阻止；确认新密钥后请重新执行");
          onHostKeyRequired(result);
          break;
      }
      return result;
    } catch (reason) {
      if (hostId) onOperation(hostId, { operation: remoteOperationLabel(operation), detail: path, status: "failure" });
      setOperationMessage(`文件操作失败：${String(reason)}`);
      return null;
    } finally {
      if (manageLoading) setOperationLoading(false);
    }
  };

  const pasteRemoteClipboard = async (targetDirectory: string) => {
    if (!remoteClipboard || remoteClipboard.files.length === 0 || fileActionsDisabled || !hostId || !sessionId || !targetDirectory || !isTauri()) return;
    const files = Array.from(new Map(remoteClipboard.files.map((file) => [file.sourcePath, file])).values());
    if (new Set(files.map((file) => file.fileName)).size !== files.length) {
      setOperationMessage(t("所选文件包含同名文件，无法粘贴到同一目录"));
      return;
    }

    setOperationLoading(true);
    setOperationMessage("");
    try {
      const requestedNames = new Set(files.map((file) => file.fileName));
      const destinationEntriesByName = new Map<string, RemoteDirectoryEntry>();
      let canonicalTargetDirectory = targetDirectory;
      if (targetDirectory === currentPath && nextOffset === null) {
        canonicalTargetDirectory = currentPath;
        for (const entry of entries) {
          if (requestedNames.has(entry.name)) destinationEntriesByName.set(entry.name, entry);
        }
      } else {
        let offset = 0;
        while (true) {
          const directory = await invoke<RemoteDirectoryResult>("list_remote_directory", {
            id: hostId,
            path: targetDirectory,
            sessionId,
            offset,
            limit: remoteDirectoryScanPageSize,
          });
          if (directory.status !== "listed") {
            if (directory.status === "invalid_pagination") {
              setOperationMessage(t("远程目录分页参数无效"));
            } else if (directory.status === "authentication_rejected") {
              setOperationMessage(t("SSH 服务器拒绝了此认证方式或凭据，请检查连接设置"));
            } else if (directory.status === "path_not_allowed") {
              setOperationMessage(t("远程路径超出了允许范围"));
            } else if (directory.status === "host_key_confirmation_required") {
              setOperationMessage(t("首次连接需要确认服务器主机密钥；确认后请重新粘贴"));
              onHostKeyRequired(directory);
            } else {
              setOperationMessage(t("服务器主机密钥已变化，文件操作已阻止；确认新密钥后请重新粘贴"));
              onHostKeyRequired(directory);
            }
            return;
          }
          if (offset > 0 && canonicalTargetDirectory !== directory.path) {
            setOperationMessage(t("远程目录已变化，请刷新目录"));
            return;
          }
          canonicalTargetDirectory = directory.path;
          for (const entry of directory.entries) {
            if (requestedNames.has(entry.name)) destinationEntriesByName.set(entry.name, entry);
          }
          if (destinationEntriesByName.size === requestedNames.size || directory.nextOffset === null) break;
          if (directory.nextOffset <= offset) {
            setOperationMessage(t("无法继续读取目标目录以确认覆盖"));
            return;
          }
          offset = directory.nextOffset;
        }
      }

      const plans = files.map((file) => {
        const destinationPath = joinRemotePath(canonicalTargetDirectory, file.fileName);
        return { file, destinationPath, existing: destinationEntriesByName.get(file.fileName) };
      }).filter((plan) => plan.destinationPath !== plan.file.sourcePath);
      if (plans.length === 0) {
        if (remoteClipboard.mode === "cut") onClipboardChange(null);
        setOperationMessage("源文件已位于目标目录");
        return;
      }
      const blocked = plans.find((plan) => plan.existing && plan.existing.kind !== "file");
      if (blocked?.existing) {
        setOperationMessage(`${t("无法覆盖，目标已存在：")}${blocked.existing.path}`);
        return;
      }
      const conflicts = plans.filter((plan) => plan.existing);
      if (conflicts.length > 0) {
        const names = conflicts.slice(0, 4).map((plan) => plan.file.fileName).join("\n");
        const more = conflicts.length > 4 ? "\n…" : "";
        const message = t("覆盖冲突确认").replace("{count}", String(conflicts.length)).replace("{location}", t("远程"));
        if (!(await confirm({ title: t("确认覆盖"), message: `${message}\n${names}${more}`, kind: "warning" }))) return;
      }

      if (remoteClipboard.mode === "copy") {
        for (const plan of plans) onRemoteCopy({
          sourceRemotePath: plan.file.sourcePath,
          remotePath: plan.destinationPath,
          fileName: plan.file.fileName,
          overwrite: Boolean(plan.existing),
        });
        setOperationMessage(t("操作完成"));
        return;
      }

      let remainingFiles = plans.map((plan) => plan.file);
      onClipboardChange({ ...remoteClipboard, files: remainingFiles });
      let warningCount = 0;
      for (const plan of plans) {
        let result = await runRemoteOperation("move", plan.file.sourcePath, undefined, {
          destinationPath: plan.destinationPath,
          overwrite: Boolean(plan.existing),
          manageLoading: false,
        });
        if (result?.status === "destination_exists" && !plan.existing
          && await confirm({ title: t("确认覆盖"), message: `${t("目标文件已存在，确认覆盖吗？")}\n${JSON.stringify(result.path)}`, kind: "warning" })) {
          result = await runRemoteOperation("move", plan.file.sourcePath, undefined, {
            destinationPath: plan.destinationPath,
            overwrite: true,
            manageLoading: false,
          });
        }
        if (result?.status !== "completed" && result?.status !== "completed_with_warning") return;
        if (result.status === "completed_with_warning") warningCount += 1;
        remainingFiles = remainingFiles.filter((file) => file.sourcePath !== plan.file.sourcePath);
        onClipboardChange(remainingFiles.length > 0 ? { ...remoteClipboard, files: remainingFiles } : null);
      }
      if (remainingFiles.length === 0) onClipboardChange(null);
      if (warningCount > 0) {
        setOperationMessage(t("移动完成，但旧文件的临时备份无法自动清理，请检查远程目录"));
      } else {
        setOperationMessage(t("操作完成"));
      }
    } catch (reason) {
      setOperationMessage(`${t("粘贴失败：")}${String(reason)}`);
    } finally {
      setOperationLoading(false);
    }
  };

  const createDirectory = async () => {
    if (!currentPath) return;
    const name = await prompt({ title: t("新建文件夹"), message: t("新文件夹名称") });
    if (name === null || name.length === 0) return;
    void runRemoteOperation("create_directory", currentPath, name);
  };

  const renameSelectedEntry = async () => {
    if (!selectedEntry) return;
    const name = await prompt({ title: t("重命名"), message: t("请输入新的名称"), defaultValue: selectedEntry.name });
    if (name === null || name.length === 0 || name === selectedEntry.name) return;
    void runRemoteOperation("rename", selectedEntry.path, name);
  };

  const deleteSelectedEntries = async () => {
    if (!connected || !hostId || selectedEntries.length === 0 || selectedEntries.some((entry) => entry.kind === "other")) return;
    const directoryCount = selectedEntries.filter((entry) => entry.kind === "directory").length;
    const names = selectedEntries.slice(0, 6).map((entry) => `• ${JSON.stringify(entry.name)}`).join("\n");
    const remaining = selectedEntries.length > 6 ? `\n${t("还有 {count} 项").replace("{count}", String(selectedEntries.length - 6))}` : "";
    const directoryNote = directoryCount > 0
      ? `\n${t("文件夹及其中所有内容都会被递归删除，此操作无法撤销。")}`
      : `\n${t("此操作无法撤销。")}`;
    let approved: boolean;
    try {
      approved = await confirm({ title: t("确认删除"), message: `${t("删除所选项目确认").replace("{count}", String(selectedEntries.length))}\n${names}${remaining}${directoryNote}`, kind: "warning" });
    } catch (reason) {
      setOperationMessage(`无法打开删除确认框：${String(reason)}`);
      return;
    }
    if (!approved) return;

    setOperationLoading(true);
    setOperationMessage("正在准备批量删除…");
    let deletedCount = 0;
    let failure = "";
    try {
      for (const entry of selectedEntries) {
        setOperationMessage(`正在删除第 ${deletedCount + 1}/${selectedEntries.length} 项：${JSON.stringify(entry.name)}`);
        try {
          const result = await invoke<RemoteFileOperationResult>("mutate_remote_path", {
            sessionId,
            request: { connectionId: hostId, operation: "delete", path: entry.path },
          });
          switch (result.status) {
            case "completed":
              deletedCount += 1;
              break;
            case "destination_exists":
              failure = `删除 ${entry.name} 失败：目标状态发生变化（${result.path}）`;
              break;
            case "authentication_rejected":
              failure = `删除 ${entry.name} 失败：SSH 服务器拒绝了此认证方式或凭据`;
              break;
            case "host_key_confirmation_required":
              failure = `删除已暂停：请先确认 ${host?.name ?? "当前服务器"} 的服务器主机密钥`;
              onHostKeyRequired(result);
              break;
            case "host_key_changed":
              failure = `删除已阻止：${host?.name ?? "当前服务器"} 的服务器主机密钥已变化`;
              onHostKeyRequired(result);
              break;
          }
        } catch (reason) {
          failure = `删除 ${entry.name} 失败：${String(reason)}`;
        }
        if (failure) break;
      }
    } finally {
      if (deletedCount > 0) setRefreshVersion((version) => version + 1);
      if (hostId && deletedCount > 0) onOperation(hostId, { operation: "删除远程项目", detail: `${deletedCount} 项`, status: "success" });
      if (hostId && failure) onOperation(hostId, { operation: "删除远程项目", detail: failure, status: "failure" });
      setOperationMessage(failure
        ? deletedCount > 0 ? `已删除 ${deletedCount} 项，后续操作已停止：${failure}` : failure
        : `删除完成：${deletedCount} 项`);
      setOperationLoading(false);
    }
  };

  const goToParent = () => {
    if (!currentPath || currentPath === "/") return;
    const separator = currentPath.lastIndexOf("/");
    openPath(separator <= 0 ? "/" : currentPath.slice(0, separator));
  };

  const openTextFile = async (entry: RemoteDirectoryEntry) => {
    if (!directory || !hostId || !sessionId || entry.kind !== "file") return;
    setFileContextMenu(null);
    setOperationMessage("");
    const sourceIsCurrent = () => uploadContextRef.current?.cacheKey === cacheKey;
    try {
      const previewBinding = await invoke<RemoteTextFilePreviewRequest["previewBinding"] | null>(
        "get_remote_text_file_preview_binding", { id: hostId, sessionId },
      );
      if (!sourceIsCurrent()) return;
      if (previewBinding && previewBinding.clientKey !== sessionClientKey) {
        setOperationMessage("连接配置已发生变化或终端会话已断开，请重新连接后重试");
        return;
      }
      const request: RemoteTextFilePreviewRequest = {
        connectionId: hostId,
        sessionId,
        ...(previewBinding ? { previewBinding } : {}),
        entry: { name: entry.name, path: entry.path, kind: "file", size: entry.size },
        locale,
        theme: appTheme,
      };
      const previewWindow = new WebviewWindow(`file-preview-${sessionClientKey}-${crypto.randomUUID().replaceAll("-", "")}`, {
        url: buildRemoteTextFilePreviewUrl(request),
        title: `${entry.name} - LiteShell`,
        width: 1120,
        height: 780,
        minWidth: 640,
        minHeight: 420,
        center: true,
        resizable: true,
        minimizable: true,
        maximizable: true,
      });
      await previewWindow.once("tauri://error", () => {
        if (sourceIsCurrent()) setOperationMessage("无法打开文件预览窗口");
      });
    } catch (reason) {
      if (sourceIsCurrent()) setOperationMessage(`无法预览文件：${String(reason)}`);
    }
  };

  const openEntry = (entry: RemoteDirectoryEntry) => {
    if (!directory) return;
    if (entry.kind === "directory") {
      tableRegionRef.current?.focus({ preventScroll: true });
      openPath(entry.path);
    } else if (entry.kind === "file") {
      void openTextFile(entry);
    }
  };

  if (!isTauri()) {
    return null;
  }

  if (!host || !connected) {
    return (
      <div className="remote-directory-empty-state" role="status">
        <FolderOpen size={28} aria-hidden="true" />
        <strong>{t(host ? "服务器尚未连接" : "尚未选择服务器")}</strong>
        <p>{t(host ? "连接或重新连接后即可浏览远程目录。" : "选择并连接服务器后即可浏览远程目录。")}</p>
      </div>
    );
  }

  const followHint = !followTerminal ? "已固定当前目录，点击恢复跟随终端"
    : !terminalDirectory ? "等待终端报告当前主机的目录，点击固定当前目录" : "自动跟随终端，点击固定当前目录";
  const savedRemotePathsLayer = savedRemotePathsOpen ? document.querySelector(".app-shell") ?? document.body : null;
  return (
    <div className="remote-directory-pane">
      <div className="remote-directory-toolbar">
        <div className="remote-directory-toolbar-path">
          <div className="remote-directory-navigation" role="group" aria-label={t("目录导航")}>
            <button type="button" className="remote-directory-button" data-tooltip={t("后退")} aria-label={t("后退")} disabled={navigationHistory.index <= 0} onClick={() => navigateHistory(-1)}><ArrowLeft size={15} /></button>
            <button type="button" className="remote-directory-button" data-tooltip={t("前进")} aria-label={t("前进")} disabled={navigationHistory.index >= navigationHistory.paths.length - 1} onClick={() => navigateHistory(1)}><ArrowRight size={15} /></button>
            <button type="button" className="remote-directory-button" data-tooltip={t("上一级目录")} aria-label={t("上一级目录")} disabled={!currentPath || currentPath === "/"} onClick={goToParent}><ChevronUp size={16} /></button>
            <button type="button" className="remote-directory-button" data-tooltip={t("刷新目录（F5）")} aria-label={t("刷新目录")} aria-keyshortcuts="F5" disabled={reading || operationLoading} onClick={() => setRefreshVersion((version) => version + 1)}><RefreshCw size={15} /></button>
          </div>
          <form className="remote-directory-path-form" onSubmit={(event) => { event.preventDefault(); openPath(pathInput); }}>
            {pathSegments.length > 0 ? <div className="remote-breadcrumbs" role="group" aria-label={t("远程目录路径")}>
              <div className="remote-path-segments" ref={pathSegmentsRef}>
                {pathSegments.map((segment, index) => (
                  <button key={segment.path} type="button" title={segment.path} aria-current={index === pathSegments.length - 1 ? "location" : undefined}
                    onClick={() => openPath(segment.path)}>{segment.label}</button>
                ))}
              </div>
              <button type="button" ref={pathEditButtonRef} className="remote-path-edit" title={pathInput} aria-label={t("编辑远程目录路径")} onClick={() => {
                flushSync(() => setPathDraft(pathInput));
                pathEditorRef.current?.select();
              }}><Pencil size={13} aria-hidden="true" /></button>
            </div> : <>
              <input ref={pathEditorRef} aria-label={t("远程目录路径")} title={pathInput} value={pathInput}
                onChange={(event) => setPathDraft(event.target.value)} onKeyDown={(event) => {
                  if (event.key !== "Escape" || isCompositionKey(event.nativeEvent)) return;
                  event.preventDefault();
                  flushSync(() => setPathDraft(null));
                  pathEditButtonRef.current?.focus();
                }} />
              <button type="submit" className="remote-directory-button">{t("前往")}</button>
            </>}
          </form>
          <div className="remote-directory-saved-paths">
            <button ref={savedRemotePathsTriggerRef} type="button" className={`remote-directory-button remote-directory-saved-paths-trigger${currentRemotePathIsSaved ? " is-saved" : ""}`} aria-label={t("常用目录")} aria-expanded={savedRemotePathsOpen} aria-haspopup="dialog" data-tooltip={!savedRemotePathsOpen ? t("常用目录") : undefined} disabled={!currentPath && hostSavedRemotePaths.length === 0} onClick={() => { setSavedRemotePathsError(""); setFileContextMenu(null); setSavedRemotePathsOpen((open) => !open); }}><Bookmark size={15} fill={currentRemotePathIsSaved ? "currentColor" : "none"} /></button>
            {savedRemotePathsLayer && createPortal(<div ref={savedRemotePathsMenuRef} className="remote-directory-saved-paths-menu" role="dialog" aria-label={t("常用目录")}>
              <div className="remote-directory-saved-paths-heading"><strong>{t("常用目录")}</strong><span>{hostSavedRemotePaths.length}/{maximumSavedRemotePathsPerHost}</span></div>
              <button type="button" className="remote-directory-saved-path-current" onClick={toggleCurrentRemotePathSaved} disabled={!currentPath}><Bookmark size={14} fill={currentRemotePathIsSaved ? "currentColor" : "none"} />{t(currentRemotePathIsSaved ? "取消收藏当前目录" : "收藏当前目录")}</button>
              {savedRemotePathsError && <p className="remote-directory-saved-paths-error" role="alert">{t(savedRemotePathsError)}</p>}
              {hostSavedRemotePaths.length > 0 && <div className="remote-directory-saved-paths-list">
                {hostSavedRemotePaths.map(({ path }) => <div className="remote-directory-saved-path-row" key={path}>
                  <button type="button" className="remote-directory-saved-path-open" onClick={() => { setSavedRemotePathsOpen(false); tableRegionRef.current?.focus({ preventScroll: true }); openPath(path); }}><FolderOpen size={14} aria-hidden="true" /><span>{path}</span></button>
                  <button type="button" className="remote-directory-saved-path-remove" aria-label={t("删除常用目录")} data-tooltip={t("删除常用目录")} onClick={(event) => removeSavedRemotePath(path, event.currentTarget)}><X size={14} aria-hidden="true" /></button>
                </div>)}
              </div>}
            </div>, savedRemotePathsLayer)}
          </div>
          <button type="button" className="remote-directory-button remote-follow-toggle" aria-label={t("跟随终端")}
            aria-pressed={followTerminal} data-tooltip={t(followHint)}
            onClick={() => setFollowTerminal(!followTerminal)}>
            {followTerminal ? <Link2 size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
            <span>{t(followTerminal ? "跟随终端" : "已固定")}</span>
          </button>
        </div>
        <div className="remote-directory-toolbar-tools">
          <label className="remote-directory-search"><Search size={15} aria-hidden="true" /><input ref={searchInputRef} aria-label={t("筛选已加载文件")} aria-keyshortcuts="Control+F" placeholder={t("筛选已加载文件")} value={search} onChange={(event) => changeSearch(event.target.value)} /></label>
          <div className="remote-directory-actions" role="group" aria-label={t("文件操作")}>
            <button type="button" className="remote-directory-button remote-create-button" data-tooltip={t("新建文件夹")} aria-label={t("新建远程文件夹")} disabled={fileActionsDisabled} onClick={createDirectory}><FolderPlus size={15} /></button>
            <button type="button" className="remote-directory-button directory-sync-start-button" aria-label={t("比较")} data-tooltip={t("比较")} disabled={fileActionsDisabled} onClick={() => { setDirectorySyncInitialItems(null); setDirectorySyncInitialRoot(null); setDirectorySyncDirectionOnly(null); setDirectorySyncRemotePath(currentPath); setDirectorySyncOpen(true); }}><ArrowLeftRight size={15} /><span>{t("比较")}</span></button>
            {remoteClipboard && <button type="button" className="remote-directory-button" aria-label={t("粘贴到当前目录")} data-tooltip={t("粘贴到当前目录")} disabled={fileActionsDisabled} onClick={() => void pasteRemoteClipboard(currentPath)}><ClipboardPaste size={15} /><span>{t("粘贴")}{remoteClipboard.files.length > 1 ? ` (${remoteClipboard.files.length})` : ""}</span></button>}
            <button type="button" className="remote-directory-button remote-upload-button transfer-start-button" aria-label={t("上传")} data-tooltip={t("上传")} disabled={fileActionsDisabled} onClick={() => void uploadSelectedLocalFiles()}><Upload size={15} /><span>{t("上传")}</span></button>
            <button type="button" className="remote-directory-button remote-download-button" aria-label={t("下载")} data-tooltip={t("下载")} disabled={fileActionsDisabled || !hasSelectedFiles} onClick={() => void downloadSelectedRemoteFiles()}><Download size={15} /><span>{t("下载")}</span></button>
          </div>
        </div>
      </div>

      <div className="remote-directory-workspace">
        <RemoteDirectoryTree hostId={host.id} sessionId={sessionId ?? ""} currentPath={visibleDirectory?.path ?? ""} connectionContextVersion={connectionContextVersion} reloadKey={reloadKey + refreshVersion} onOpenPath={openPath} onHostKeyRequired={onHostKeyRequired} />
        <div
          ref={tableRegionRef}
          className={`remote-directory-table-region${isFileDropTargetActive ? " is-file-drop-target" : ""}`}
          tabIndex={0}
          role="region"
          aria-label={t("远程文件列表")}
          aria-keyshortcuts={`${remoteDirectoryNavigationKeys.join(" ")} F5 F2 Delete Control+A Meta+A Control+F Control+C Control+X Control+V`}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || navigateFileRows(event)) return;
            if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
              const key = event.key.toLowerCase();
              if (key === "a") {
                event.preventDefault();
                if (directory && !event.repeat) {
                  selectionAnchorRef.current = visibleEntries[0]?.path ?? null;
                  onSelectEntries(visibleEntries);
                }
                return;
              }
              if (key === "f") {
                event.preventDefault();
                searchInputRef.current?.focus();
                searchInputRef.current?.select();
                return;
              }
              const selectedFiles = selectedEntries.filter((entry) => entry.kind === "file");
              if ((key === "c" || key === "x") && selectedFiles.length > 0 && hostId && !operationLoading) {
                event.preventDefault();
                if (!event.repeat) setRemoteClipboardFromSelection(key === "c" ? "copy" : "cut");
                return;
              }
              if (key === "v" && remoteClipboard) {
                event.preventDefault();
                if (!fileActionsDisabled && !event.repeat) void pasteRemoteClipboard(currentPath);
                return;
              }
            }
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key === "F5") {
              event.preventDefault();
              if (!event.repeat && !reading && !operationLoading) setRefreshVersion((version) => version + 1);
            } else if (event.key === "F2" && selectedEntry && selectedEntry.kind !== "other" && !fileActionsDisabled) {
              event.preventDefault();
              if (!event.repeat) void renameSelectedEntry();
            } else if (event.key === "Delete" && selectedEntries.length > 0 && selectedEntries.every((entry) => entry.kind !== "other") && !fileActionsDisabled) {
              event.preventDefault();
              if (!event.repeat) void deleteSelectedEntries();
            }
          }}
        >
          {isFileDropTargetActive && <div className="remote-directory-drop-overlay" role="status" aria-live="polite">
            <Upload size={24} aria-hidden="true" />
            <strong>{t("松开以上传到当前目录")}</strong>
            <span>{t("支持多个文件和文件夹")}</span>
          </div>}
          <div
            ref={tableScrollRef}
            className="remote-directory-table-wrap"
            onScroll={(event) => {
              if (tableScrollFrameRef.current) cancelAnimationFrame(tableScrollFrameRef.current);
              const element = event.currentTarget;
              tableScrollFrameRef.current = requestAnimationFrame(() => {
                setTableScrollTop(element.scrollTop);
                tableScrollFrameRef.current = 0;
              });
            }}
            onContextMenu={openDirectoryContextMenu}
          >
            {operationMessage && <div className="remote-operation-message" role={operationMessage === "操作完成" || operationMessage === "远程路径已复制" || operationMessage.startsWith("移动完成") || operationMessage.startsWith("删除完成：") || operationMessage.startsWith("正在准备批量删除") || operationMessage.startsWith("正在删除第 ") || operationMessage === "源文件已位于目标目录" ? "status" : "alert"}>{t(operationMessage)}</div>}
            {operationLoading && !operationMessage && <div className="remote-operation-message" role="status">{t("正在执行文件操作…")}</div>}
            {reading && <div className="remote-directory-message remote-directory-reading" role="status">{visibleDirectory ? t("正在刷新目录…") : `${t("正在读取")} ${requestedPath} …`}</div>}
            {error && <div className="remote-directory-error">
              <span role="alert">{t(error)}</span>
              <button type="button" className="remote-directory-button" disabled={operationLoading} onClick={(event) => {
                if (document.activeElement === event.currentTarget) tableRegionRef.current?.focus({ preventScroll: true });
                setRefreshVersion((version) => version + 1);
              }}>{t("重试")}</button>
            </div>}
            {directory && nextOffset === null && entries.length === 0 && <div className="remote-directory-empty-state remote-directory-table-empty" role="status"><FolderOpen size={28} aria-hidden="true" /><strong>{t("此目录为空")}</strong></div>}
            {entries.length > 0 && visibleEntries.length === 0 && <div className="remote-directory-message" role="status">{t("已加载项中没有匹配的文件")}</div>}
            {visibleEntries.length > 0 && (
              <div className="remote-directory-table-layout" style={{ minWidth: remoteDirectoryNameColumnMinWidth + remoteDirectoryFixedColumnWidth }}>
                <table className={`remote-directory-table${isResizingNameColumn ? " is-resizing-name-column" : ""}`} data-read-only={directory ? undefined : true} style={nameColumnWidth === null ? undefined : { width: nameColumnWidth + remoteDirectoryFixedColumnWidth }}>
                  <colgroup>
                    {remoteDirectoryColumns.map((column) => <col key={column.key} style={column.key === "name" ? (nameColumnWidth === null ? undefined : { width: `${nameColumnWidth}px` }) : "width" in column ? { width: `${column.width}px` } : undefined} />)}
                  </colgroup>
                  <thead><tr>{remoteDirectoryColumns.map((column) => (
                    <th key={column.key} ref={column.key === "name" ? nameColumnHeaderRef : undefined} scope="col" aria-sort={sortColumn === column.key ? sortDirection === "asc" ? "ascending" : "descending" : "none"}>
                      <button type="button" className="remote-sort-header" onClick={() => sortBy(column.key)}>{t(column.label)} {sortIndicator(column.key)}</button>
                      {column.key === "name" && <div
                        className="remote-directory-column-resizer"
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={t("调整列宽")}
                        aria-valuemin={remoteDirectoryNameColumnMinWidth}
                        aria-valuemax={remoteDirectoryNameColumnMaxWidth}
                        aria-valuenow={nameColumnWidth ?? undefined}
                        tabIndex={0}
                        onPointerDown={startNameColumnResize}
                        onPointerMove={moveNameColumnResize}
                        onPointerUp={endNameColumnResize}
                        onPointerCancel={endNameColumnResize}
                        onLostPointerCapture={endNameColumnResize}
                        onKeyDown={handleNameColumnResizeKeyDown}
                      />}
                    </th>
                  ))}</tr></thead>
                  <tbody>
                    {firstVisibleRow > 0 && <tr className="remote-directory-virtual-spacer" aria-hidden="true"><td colSpan={remoteDirectoryColumns.length} style={{ height: firstVisibleRow * remoteDirectoryRowHeight }} /></tr>}
                    {visibleEntries.slice(firstVisibleRow, lastVisibleRow).map((entry, index) => (
                      <tr
                        key={entry.path}
                        className={selectedPathSet.has(entry.path) ? "selected" : ""}
                        aria-selected={selectedPathSet.has(entry.path)}
                        onClick={(event) => {
                          if (event.target instanceof Element && event.target.closest("button")) return;
                          selectEntry(entry, event);
                        }}
                        onContextMenu={(event) => openEntryContextMenu(entry, event)}
                      >
                        <td>
                          <div className="remote-directory-name-cell">
                            <button
                              type="button"
                              className="remote-directory-entry-name"
                              data-remote-row-index={firstVisibleRow + index}
                              title={entry.name}
                              disabled={!directory}
                              aria-pressed={selectedPathSet.has(entry.path)}
                              aria-keyshortcuts={entry.kind === "directory" || entry.kind === "file" ? "Enter" : undefined}
                              onClick={(event) => selectEntry(entry, event)}
                              onDoubleClick={() => openEntry(entry)}
                              onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing) return;
                                if (event.key !== "Enter" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                                if (entry.kind !== "directory" && entry.kind !== "file") return;
                                event.preventDefault();
                                if (!event.repeat) openEntry(entry);
                              }}
                            >
                              <FileEntryIcon name={entry.name} kind={entry.kind} /><span>{entry.name}</span>
                            </button>
                          </div>
                        </td>
                        <td>{entry.kind === "directory" ? "—" : formatSize(entry.size)}</td>
                        <td>{t(entryKindLabel(entry, locale))}</td>
                        <td className="remote-permissions">{formatRemotePermissions(entry.permissions)}</td>
                        <td>{formatModifiedTime(entry.modifiedAt, modifiedTimeFormatter)}</td>
                      </tr>
                    ))}
                    {lastVisibleRow < visibleEntries.length && <tr className="remote-directory-virtual-spacer" aria-hidden="true"><td colSpan={remoteDirectoryColumns.length} style={{ height: (visibleEntries.length - lastVisibleRow) * remoteDirectoryRowHeight }} /></tr>}
                  </tbody>
                </table>
              </div>
            )}
            {directory && (nextOffset !== null || entries.length > 0) && <div className="remote-directory-load-more">
              <div>
                <span role="status">{entries.length} {t("项已加载")}</span>
                {nextOffset !== null && <button type="button" className="remote-directory-button" disabled={pageLoading} onClick={() => void loadMore()}>
                  {t(pageLoading ? "正在加载更多…" : pageError ? "重试" : "加载更多")}
                </button>}
              </div>
              {pageError && <p role="alert">{t(pageError)}</p>}
            </div>}
          </div>
        </div>
      </div>
      {fileContextMenu && directory && <div ref={fileContextMenuRef} className="remote-file-context-menu" role="menu" tabIndex={-1} aria-label={fileContextMenu.kind === "entry" ? `${fileContextMenu.entry.name} ${t("文件操作")}` : t("远程目录操作")} style={{ left: fileContextMenu.x, top: fileContextMenu.y }} onContextMenu={(event) => event.preventDefault()}>
        {fileContextMenu.kind === "directory" && remoteClipboard && <button type="button" role="menuitem" disabled={operationLoading} onClick={() => { setFileContextMenu(null); void pasteRemoteClipboard(currentPath); }}><ClipboardPaste size={15} aria-hidden="true" />{t("粘贴到当前目录")}{remoteClipboard.files.length > 1 ? ` (${remoteClipboard.files.length})` : ""}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "directory" && <button type="button" role="menuitem" onClick={() => { setFileContextMenu(null); openPath(fileContextMenu.entry.path); }}><FolderOpen size={15} aria-hidden="true" />{t("打开文件夹")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "directory" && <button type="button" role="menuitem" disabled={operationLoading} onClick={() => { const entry = fileContextMenu.entry; setFileContextMenu(null); void downloadRemoteDirectory(entry); }}><Download size={15} aria-hidden="true" />{t("下载文件夹")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "directory" && remoteClipboard && <button type="button" role="menuitem" disabled={operationLoading} onClick={() => { setFileContextMenu(null); void pasteRemoteClipboard(fileContextMenu.entry.path); }}><ClipboardPaste size={15} aria-hidden="true" />{t("粘贴到此文件夹")}{remoteClipboard.files.length > 1 ? ` (${remoteClipboard.files.length})` : ""}</button>}
        {fileContextMenu.kind === "entry" && <button type="button" role="menuitem" onClick={() => void copyRemotePath(fileContextMenu.entry)}><Copy size={15} aria-hidden="true" />{t("复制路径")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" className="remote-file-preview-action" role="menuitem" disabled={operationLoading} onClick={() => void openTextFile(fileContextMenu.entry)}><Eye size={15} aria-hidden="true" />{t("预览/编辑")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" role="menuitem" disabled={operationLoading || !hasSelectedFiles} onClick={() => { setFileContextMenu(null); void downloadSelectedRemoteFiles(); }}><Download size={15} aria-hidden="true" />{t("下载")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" role="menuitem" aria-keyshortcuts="Control+C" disabled={operationLoading || !hostId} onClick={() => { const entry = fileContextMenu.entry; setFileContextMenu(null); setRemoteClipboardFromSelection("copy", entry); requestAnimationFrame(() => tableRegionRef.current?.focus()); }}><Copy size={15} aria-hidden="true" />{t("复制")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" role="menuitem" aria-keyshortcuts="Control+X" disabled={operationLoading || !hostId} onClick={() => { const entry = fileContextMenu.entry; setFileContextMenu(null); setRemoteClipboardFromSelection("cut", entry); requestAnimationFrame(() => tableRegionRef.current?.focus()); }}><Scissors size={15} aria-hidden="true" />{t("剪切")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind !== "other" && <button type="button" role="menuitem" aria-keyshortcuts="F2" disabled={operationLoading || !selectedEntry || selectedEntry.kind === "other"} onClick={() => { setFileContextMenu(null); void renameSelectedEntry(); }}><Pencil size={15} aria-hidden="true" />{t("重命名")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind !== "other" && <button type="button" role="menuitem" aria-keyshortcuts="Delete" disabled={operationLoading || selectedEntries.length === 0 || selectedEntries.some((entry) => entry.kind === "other")} onClick={() => { setFileContextMenu(null); void deleteSelectedEntries(); }}><Trash2 size={15} aria-hidden="true" />{t("删除")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "other" && <span className="remote-file-context-menu-note" role="menuitem" aria-disabled="true">{t("此文件类型暂不支持操作")}</span>}
      </div>}
      {directorySyncOpen && hostId && sessionId && (directorySyncRemotePath || currentPath) && <DirectorySyncDialog
        host={host}
        sessionId={sessionId}
        remotePath={directorySyncRemotePath || currentPath}
        initialLocalItems={directorySyncInitialItems ?? undefined}
        initialLocalRoot={directorySyncInitialRoot ?? undefined}
        directionOnly={directorySyncDirectionOnly ?? undefined}
        onClose={() => { setDirectorySyncOpen(false); setDirectorySyncInitialItems(null); setDirectorySyncInitialRoot(null); setDirectorySyncDirectionOnly(null); setDirectorySyncRemotePath(""); }}
        onUpload={onUpload}
        onDownload={onDownload}
        onHostKeyRequired={onHostKeyRequired}
        onOperation={(entry) => { if (hostId) onOperation(hostId, entry); }}
        onRemoteDirectoryChanged={() => setRefreshVersion((version) => version + 1)}
      />}
    </div>
  );
}

function findRemoteDirectoryRowButton(scroll: HTMLDivElement | null, index: number) {
  return scroll?.querySelector<HTMLButtonElement>(`button[data-remote-row-index="${index}"]`);
}

function joinRemotePath(directory: string, name: string): string {
  return directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
}

function cacheRemoteDirectory(
  cache: Map<string, RemoteDirectoryListing>,
  key: string,
  directory: RemoteDirectoryListing,
): void {
  cache.delete(key);
  cache.set(key, directory);
  while (cache.size > 32) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function localFileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

function joinLocalPath(directory: string, name: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  return directory.endsWith(separator) ? directory + name : directory + separator + name;
}

function entryKindLabel(entry: RemoteDirectoryEntry, locale: "zh_cn" | "en_us"): string {
  switch (entry.kind) {
    case "directory": return "文件夹";
    case "file": {
      const normalizedName = entry.name.toLowerCase();
      const extensionStart = normalizedName.lastIndexOf(".");
      const extension = normalizedName.startsWith(".env.")
        ? "env"
        : extensionStart > 0 && extensionStart < normalizedName.length - 1
          ? normalizedName.slice(extensionStart + 1)
          : "";
      if (!extension) return "普通文件";
      return locale === "en_us" ? `${extension.toUpperCase()} file` : `${extension.toUpperCase()} 文件`;
    }
    case "symlink": return "符号链接";
    case "other": return "其他";
  }
}

function formatSize(size: number | null): string {
  if (size === null) return "—";
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size;
  let unit = "B";
  for (const nextUnit of units) {
    value /= 1024;
    unit = nextUnit;
    if (value < 1024 || nextUnit === "TB") break;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function formatModifiedTime(timestamp: number | null, formatter: Intl.DateTimeFormat): string {
  if (timestamp === null) return "—";
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? "—" : formatter.format(date);
}

function readSavedRemotePaths(): SavedRemotePath[] {
  try {
    const raw = window.localStorage.getItem(savedRemotePathsStorageKey);
    if (!raw || raw.length > 2_500_000) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value.slice(-maximumSavedRemotePathsTotal).filter((item): item is SavedRemotePath => {
      if (typeof item !== "object" || item === null) return false;
      const candidate = item as Record<string, unknown>;
      if (typeof candidate.connectionId !== "string" || candidate.connectionId.length === 0 || candidate.connectionId.length > 256) return false;
      if (typeof candidate.path !== "string" || !candidate.path.startsWith("/") || candidate.path.length > 4096) return false;
      const key = JSON.stringify([candidate.connectionId, candidate.path]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch {
    return [];
  }
}

function compareOptionalNumber(left: number | null, right: number | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return left - right;
}
