import { lazy, Suspense, useContext, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirm as confirmDialog, open } from "@tauri-apps/plugin-dialog";
import { ArrowLeft, ArrowLeftRight, ArrowRight, Bookmark, ChevronUp, ClipboardPaste, Copy, Download, Eye, FolderOpen, FolderPlus, Pencil, RefreshCw, Save, Scissors, Search, Trash2, Upload, X } from "lucide-react";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { FileEntryIcon } from "./FileEntryIcon";
import { RemoteDirectoryTree } from "./RemoteDirectoryTree";
import { DirectorySyncDialog } from "./DirectorySyncDialog";
import { isWindowsCompatibleRelativePath, type LocalDirectoryEntry, type SyncDirection } from "./directorySync";

const RemoteCodeEditor = lazy(() => import("./RemoteCodeEditor"));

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
type CachedRemoteDirectory = Extract<RemoteDirectoryResult, { status: "listed" }>;
type RemoteNavigationHistory = { paths: string[]; index: number };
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
type Props = {
  host: RemoteHost | null;
  connectionKey: string | null;
  sessionId: string | null;
  reloadKey: number;
  selectedPaths: string[];
  clipboard: RemoteFileClipboard | null;
  onSelectEntries: (entries: RemoteDirectoryEntry[]) => void;
  onClipboardChange: (clipboard: RemoteFileClipboard | null) => void;
  onUpload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onDownload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onRemoteCopy: (request: { sourceRemotePath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onHostKeyRequired: (result: SftpHostKeyEvent) => void;
};
type RemoteFileContextMenu =
  | { kind: "entry"; entry: RemoteDirectoryEntry; x: number; y: number }
  | { kind: "directory"; x: number; y: number };
type RemoteTextEditorState = {
  entry: RemoteDirectoryEntry;
  content: string;
  originalContents: string;
  isLoading: boolean;
  loadFailed: boolean;
  isEditing: boolean;
  isSaving: boolean;
  error: string;
};
const maxRemoteTextFileBytes = 1024 * 1024;
const remoteDirectoryPageSize = 500;
const remoteDirectoryRowHeight = 35;
const remoteDirectoryVirtualizationThreshold = 250;
const savedRemotePathsStorageKey = "termarc.sftp.saved-paths.v1";
const maximumSavedRemotePathsPerHost = 30;
const maximumSavedRemotePathsTotal = 500;

export function RemoteDirectoryPane({ host, connectionKey, sessionId, reloadKey, selectedPaths, clipboard, onSelectEntries, onClipboardChange, onUpload, onDownload, onRemoteCopy, onHostKeyRequired }: Props) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const [requestedPath, setRequestedPath] = useState(".");
  const [pathInput, setPathInput] = useState(".");
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<RemoteDirectoryEntry[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [pageLoading, setPageLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [fileContextMenu, setFileContextMenu] = useState<RemoteFileContextMenu | null>(null);
  const [textEditor, setTextEditor] = useState<RemoteTextEditorState | null>(null);
  const [directorySyncOpen, setDirectorySyncOpen] = useState(false);
  const [directorySyncInitialItems, setDirectorySyncInitialItems] = useState<LocalDirectoryEntry[] | null>(null);
  const [directorySyncInitialRoot, setDirectorySyncInitialRoot] = useState<string | null>(null);
  const [directorySyncDirectionOnly, setDirectorySyncDirectionOnly] = useState<SyncDirection | null>(null);
  const [directorySyncRemotePath, setDirectorySyncRemotePath] = useState("");
  const [error, setError] = useState("");
  const [operationMessage, setOperationMessage] = useState("");
  const [operationLoading, setOperationLoading] = useState(false);
  const [fileDropTarget, setFileDropTarget] = useState(false);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [sortColumn, setSortColumn] = useState<"name" | "kind" | "size" | "permissions" | "modifiedAt">("name");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const [savedRemotePaths, setSavedRemotePaths] = useState<SavedRemotePath[]>(readSavedRemotePaths);
  const [savedRemotePathsOpen, setSavedRemotePathsOpen] = useState(false);
  const [savedRemotePathsError, setSavedRemotePathsError] = useState("");
  const [cachedDirectoryKey, setCachedDirectoryKey] = useState("");
  const navigationHistoryRef = useRef<RemoteNavigationHistory>({ paths: ["."], index: 0 });
  const [navigationHistory, setNavigationHistory] = useState(navigationHistoryRef.current);
  const fileContextMenuRef = useRef<HTMLDivElement>(null);
  const tableScrollRef = useRef<HTMLDivElement>(null);
  const tableScrollFrameRef = useRef(0);
  const textEditorRequestRef = useRef(0);
  const tableRegionRef = useRef<HTMLDivElement>(null);
  const uploadDroppedFilesRef = useRef<(paths: string[]) => void>(() => {});
  const uploadDropBusyRef = useRef(false);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const savedRemotePathsRef = useRef<HTMLDivElement>(null);
  const directoryCacheRef = useRef(new Map<string, CachedRemoteDirectory>());
  const loadingMoreRef = useRef(false);
  const hostId = host?.id;
  const connected = Boolean(connectionKey && sessionId);
  const remoteClipboard = clipboard?.connectionId === hostId ? clipboard : null;
  const requestKey = JSON.stringify([hostId, connectionKey, requestedPath, reloadKey, refreshVersion]);
  const currentRequestKeyRef = useRef(requestKey);
  currentRequestKeyRef.current = requestKey;
  const currentDirectoryCacheKey = hostId && sessionId
    ? remoteDirectoryCacheKey(hostId, sessionId, requestedPath)
    : "";
  const [completedRequestKey, setCompletedRequestKey] = useState("");
  const [tableScrollTop, setTableScrollTop] = useState(0);
  const [tableViewportHeight, setTableViewportHeight] = useState(0);
  const loading = Boolean(connected && hostId && isTauri() && cachedDirectoryKey !== currentDirectoryCacheKey && completedRequestKey !== requestKey);
  const selectedEntries = selectedPaths
    .map((path) => entries.find((entry) => entry.path === path))
    .filter((entry): entry is RemoteDirectoryEntry => Boolean(entry));
  const selectedEntry = selectedPaths.length === 1 ? entries.find((entry) => entry.path === selectedPaths[0]) ?? null : null;
  const hostSavedRemotePaths = savedRemotePaths.filter((item) => item.connectionId === hostId);
  const currentRemotePathIsSaved = hostSavedRemotePaths.some((item) => item.path === currentPath);

  const filesForClipboard = (entry?: RemoteDirectoryEntry) => {
    if (entry && !selectedEntries.some((selected) => selected.path === entry.path)) {
      return entry.kind === "file" ? [entry] : [];
    }
    return selectedEntries.filter((selected) => selected.kind === "file");
  };

  const setRemoteClipboardFromSelection = (mode: "copy" | "cut", entry?: RemoteDirectoryEntry) => {
    if (!hostId) return;
    const files = filesForClipboard(entry).map((file) => ({ sourcePath: file.path, fileName: file.name }));
    if (files.length > 0) onClipboardChange({ connectionId: hostId, files, mode });
  };

  useEffect(() => {
    if (!savedRemotePathsOpen) return;
    requestAnimationFrame(() => savedRemotePathsRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!savedRemotePathsRef.current?.contains(event.target as Node)) setSavedRemotePathsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSavedRemotePathsOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [savedRemotePathsOpen]);

  useEffect(() => {
    if (!fileContextMenu) return;
    requestAnimationFrame(() => fileContextMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!fileContextMenuRef.current?.contains(event.target as Node)) setFileContextMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setFileContextMenu(null);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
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
  }, []);

  useEffect(() => {
    const element = tableScrollRef.current;
    if (element) element.scrollTop = 0;
    setTableScrollTop(0);
  }, [refreshVersion, requestedPath, search, sortColumn, sortDirection]);

  const visibleEntries = useMemo(() => entries
    .filter((entry) => entry.name.toLocaleLowerCase().includes(search.toLocaleLowerCase()))
    .slice()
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
          : compareOptionalNumber(left[sortColumn], right[sortColumn]);
      return comparison * direction || left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    }), [entries, search, sortColumn, sortDirection]);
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

  const sortBy = (column: "name" | "kind" | "size" | "permissions" | "modifiedAt") => {
    if (column === sortColumn) setSortDirection((direction) => direction === "asc" ? "desc" : "asc");
    else {
      setSortColumn(column);
      setSortDirection("asc");
    }
  };
  const sortIndicator = (column: "name" | "kind" | "size" | "permissions" | "modifiedAt") => column === sortColumn ? (sortDirection === "asc" ? "↑" : "↓") : "";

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

  const removeSavedRemotePath = (path: string) => {
    if (!hostId) return;
    persistSavedRemotePaths(savedRemotePaths.filter((item) => !(item.connectionId === hostId && item.path === path)));
  };

  useEffect(() => {
    let cancelled = false;
    if (!connectionKey || !sessionId || !hostId || !isTauri()) return () => { cancelled = true; };

    void invoke<RemoteDirectoryResult>("list_remote_directory", {
      id: hostId,
      path: requestedPath,
      sessionId,
      offset: 0,
      limit: remoteDirectoryPageSize,
    })
      .then((result) => {
        if (cancelled) return;
        switch (result.status) {
          case "listed":
            {
              const cachedResult: CachedRemoteDirectory = {
                status: "listed",
                path: result.path,
                entries: result.entries,
                truncated: result.truncated,
                nextOffset: result.nextOffset,
              };
              cacheRemoteDirectory(directoryCacheRef.current, remoteDirectoryCacheKey(hostId, sessionId, requestedPath), cachedResult);
              cacheRemoteDirectory(directoryCacheRef.current, remoteDirectoryCacheKey(hostId, sessionId, result.path), cachedResult);
              setCachedDirectoryKey(remoteDirectoryCacheKey(hostId, sessionId, requestedPath));
            }
            setCurrentPath(result.path);
            setPathInput(result.path);
            setEntries(result.entries);
            setNextOffset(result.nextOffset);
            setError("");
            onSelectEntries([]);
            break;
          case "invalid_pagination":
            setEntries([]);
            setNextOffset(null);
            setError("远程目录分页参数无效");
            break;
          case "authentication_rejected":
            directoryCacheRef.current.clear();
            setCachedDirectoryKey("");
            setEntries([]);
            setNextOffset(null);
            setError("SSH 服务器拒绝了此认证方式或凭据，请检查连接设置");
            break;
          case "path_not_allowed":
            directoryCacheRef.current.clear();
            setCachedDirectoryKey("");
            setEntries([]);
            setNextOffset(null);
            setError("远程路径超出了允许范围");
            break;
          case "host_key_confirmation_required":
            directoryCacheRef.current.clear();
            setCachedDirectoryKey("");
            setEntries([]);
            setNextOffset(null);
            setError("首次连接需要确认服务器主机密钥");
            onHostKeyRequired(result);
            break;
          case "host_key_changed":
            directoryCacheRef.current.clear();
            setCachedDirectoryKey("");
            setEntries([]);
            setNextOffset(null);
            setError("服务器主机密钥已变化，目录读取已阻止");
            onHostKeyRequired(result);
            break;
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(`读取远程目录失败：${String(reason)}`);
      })
      .finally(() => {
        if (!cancelled) setCompletedRequestKey(requestKey);
      });

    return () => { cancelled = true; };
  }, [connectionKey, hostId, onHostKeyRequired, onSelectEntries, reloadKey, refreshVersion, requestedPath, requestKey, sessionId]);

  const openPath = (path: string, recordHistory = true) => {
    onSelectEntries([]);
    const nextPath = path === "" ? "." : path;
    if (recordHistory) {
      const paths = navigationHistoryRef.current.paths.slice(0, navigationHistoryRef.current.index + 1);
      if (paths.at(-1) !== nextPath) paths.push(nextPath);
      if (paths.length > 50) paths.splice(0, paths.length - 50);
      const nextHistory = { paths, index: Math.max(0, paths.length - 1) };
      navigationHistoryRef.current = nextHistory;
      setNavigationHistory(nextHistory);
    }
    const cached = hostId && sessionId
      ? directoryCacheRef.current.get(remoteDirectoryCacheKey(hostId, sessionId, nextPath))
      : undefined;
    if (cached && hostId && sessionId) {
      setCurrentPath(cached.path);
      setEntries(cached.entries);
      setNextOffset(cached.nextOffset);
      setError("");
      setCachedDirectoryKey(remoteDirectoryCacheKey(hostId, sessionId, nextPath));
      setCompletedRequestKey(JSON.stringify([hostId, connectionKey, nextPath, reloadKey, refreshVersion]));
    }
    setPathInput(cached?.path ?? nextPath);
    setRequestedPath(nextPath);
  };

  const navigateHistory = (direction: -1 | 1) => {
    const history = navigationHistoryRef.current;
    const nextIndex = history.index + direction;
    if (nextIndex < 0 || nextIndex >= history.paths.length) return;
    const nextPath = history.paths[nextIndex];
    if (nextPath === undefined) return;
    navigationHistoryRef.current = { ...history, index: nextIndex };
    setNavigationHistory(navigationHistoryRef.current);
    openPath(nextPath, false);
  };

  const loadMore = async () => {
    if (!hostId || !sessionId || nextOffset === null || pageLoading || loadingMoreRef.current || !isTauri()) return;
    const pageRequestKey = requestKey;
    loadingMoreRef.current = true;
    setPageLoading(true);
    setOperationMessage("");
    try {
      const result = await invoke<RemoteDirectoryResult>("list_remote_directory", {
        id: hostId,
        path: currentPath || requestedPath,
        sessionId,
        offset: nextOffset,
        limit: remoteDirectoryPageSize,
      });
      if (currentRequestKeyRef.current !== pageRequestKey) return;
      if (result.status === "listed") {
        const combinedEntries = appendRemoteDirectoryEntries(entries, result.entries);
        const cachedResult: CachedRemoteDirectory = {
          status: "listed",
          path: result.path,
          entries: combinedEntries,
          truncated: result.truncated,
          nextOffset: result.nextOffset,
        };
        cacheRemoteDirectory(directoryCacheRef.current, remoteDirectoryCacheKey(hostId, sessionId, requestedPath), cachedResult);
        cacheRemoteDirectory(directoryCacheRef.current, remoteDirectoryCacheKey(hostId, sessionId, result.path), cachedResult);
        setCurrentPath(result.path);
        setEntries(combinedEntries);
        setNextOffset(result.nextOffset);
        setOperationMessage("");
      } else if (result.status === "host_key_confirmation_required" || result.status === "host_key_changed") {
        onHostKeyRequired(result);
        setOperationMessage(result.status === "host_key_changed" ? "服务器主机密钥已变化，目录读取已阻止" : "首次连接需要确认服务器主机密钥");
      } else {
        const message = result.status === "authentication_rejected"
          ? "SSH 服务器拒绝了此认证方式或凭据，请检查连接设置"
          : result.status === "path_not_allowed"
            ? "远程路径超出了允许范围"
            : "远程目录分页参数无效";
        setOperationMessage(message);
      }
    } catch (reason) {
      if (currentRequestKeyRef.current === pageRequestKey) {
        setOperationMessage(`加载更多失败：${String(reason)}`);
      }
    } finally {
      loadingMoreRef.current = false;
      setPageLoading(false);
    }
  };

  const selectEntry = (entry: RemoteDirectoryEntry, event: MouseEvent<HTMLButtonElement>) => {
    const paths = new Set(event.ctrlKey || event.metaKey ? selectedPaths : []);
    if (event.ctrlKey || event.metaKey) {
      if (paths.has(entry.path)) paths.delete(entry.path);
      else paths.add(entry.path);
    } else {
      paths.add(entry.path);
    }
    onSelectEntries(entries.filter((candidate) => paths.has(candidate.path)));
  };

  const openEntryContextMenu = (entry: RemoteDirectoryEntry, event: MouseEvent<HTMLTableRowElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (!selectedPaths.includes(entry.path)) onSelectEntries([entry]);
    const menuWidth = 192;
    const menuItemCount = entry.kind === "file"
      ? 7
      : entry.kind === "directory" ? 5 + Number(Boolean(remoteClipboard)) : entry.kind === "symlink" ? 3 : 2;
    const menuHeight = menuItemCount * 34 + 10;
    setFileContextMenu({
      kind: "entry",
      entry,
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
    if (!remoteClipboard) {
      setFileContextMenu(null);
      return;
    }
    const menuWidth = 192;
    const menuHeight = 42;
    setFileContextMenu({
      kind: "directory",
      x: Math.min(event.clientX, Math.max(8, window.innerWidth - menuWidth - 8)),
      y: Math.min(event.clientY, Math.max(8, window.innerHeight - menuHeight - 8)),
    });
  };

  const uploadLocalFiles = async (files: Array<{ path: string; name: string }>) => {
    if (!currentPath || files.length === 0) return;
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
      window.alert(`${t("无法覆盖，目标已存在：")}${blocked.existing.path}`);
      return;
    }
    const conflicts = plans.filter((plan) => plan.existing);
    if (conflicts.length > 0) {
      const names = conflicts.slice(0, 4).map((plan) => plan.file.name).join("\n");
      const more = conflicts.length > 4 ? "\n…" : "";
      const message = t("覆盖冲突确认").replace("{count}", String(conflicts.length)).replace("{location}", t("远程"));
      const approved = await confirmDialog(`${message}\n${names}${more}`, { title: t("确认覆盖"), kind: "warning" });
      if (!approved) return;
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
  uploadDroppedFilesRef.current = (paths) => { void inspectDroppedPaths(paths); };

  useEffect(() => {
    if (!connected || !currentPath || loading || operationLoading || directorySyncOpen || !isTauri()) {
      setFileDropTarget(false);
      return;
    }
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent((event) => {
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
      setFileDropTarget(false);
    };
  }, [connected, currentPath, directorySyncOpen, loading, operationLoading, t]);

  const downloadSelectedRemoteFiles = async () => {
    const files = selectedEntries.filter((entry) => entry.kind === "file");
    if (!connected || files.length === 0 || !currentPath || !isTauri()) return;
    setOperationLoading(true);
    setOperationMessage("");
    try {
      const selection = await open({ directory: true, multiple: false, title: t("选择下载到本机的文件夹") });
      if (typeof selection !== "string") return;
      const localDirectory = await invoke<LocalDirectoryResult>("list_local_directory", { path: selection });
      const plans = files.map((file) => ({
        file,
        existing: localDirectory.entries.find((entry) => entry.name.toLocaleLowerCase() === file.name.toLocaleLowerCase()),
      }));
      const blocked = plans.find((plan) => plan.existing && plan.existing.kind !== "file");
      if (blocked?.existing) {
        window.alert(`${t("无法覆盖，目标已存在：")}${blocked.existing.path}`);
        return;
      }
      const conflicts = plans.filter((plan) => plan.existing);
      if (conflicts.length > 0) {
        const names = conflicts.slice(0, 4).map((plan) => plan.file.name).join("\n");
        const more = conflicts.length > 4 ? "\n…" : "";
        const message = t("覆盖冲突确认").replace("{count}", String(conflicts.length)).replace("{location}", t("本地"));
        const approved = await confirmDialog(`${message}\n${names}${more}`, { title: t("确认覆盖"), kind: "warning" });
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
    if (!connected || !isTauri() || operationLoading) return;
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
          setOperationMessage("操作完成");
          setRefreshVersion((version) => version + 1);
          break;
        case "completed_with_warning":
          setOperationMessage("移动完成，但旧文件的临时备份无法自动清理，请检查远程目录");
          setRefreshVersion((version) => version + 1);
          break;
        case "destination_exists":
          setOperationMessage(`同名目标已存在：${result.path}`);
          break;
        case "authentication_rejected":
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
      setOperationMessage(`文件操作失败：${String(reason)}`);
      return null;
    } finally {
      if (manageLoading) setOperationLoading(false);
    }
  };

  const pasteRemoteClipboard = async (targetDirectory: string) => {
    if (!remoteClipboard || remoteClipboard.files.length === 0 || !connected || !hostId || !sessionId || !targetDirectory || !isTauri()) return;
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
            limit: remoteDirectoryPageSize,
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
        if (!(await confirmDialog(`${message}\n${names}${more}`, { title: t("确认覆盖"), kind: "warning" }))) return;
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
          && await confirmDialog(`${t("目标文件已存在，确认覆盖吗？")}\n${JSON.stringify(result.path)}`, { title: t("确认覆盖"), kind: "warning" })) {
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

  const createDirectory = () => {
    if (!currentPath) return;
    const name = window.prompt(t("新文件夹名称"));
    if (name === null || name.length === 0) return;
    void runRemoteOperation("create_directory", currentPath, name);
  };

  const renameSelectedEntry = () => {
    if (!selectedEntry) return;
    const name = window.prompt(t("重命名"), selectedEntry.name);
    if (name === null || name.length === 0 || name === selectedEntry.name) return;
    void runRemoteOperation("rename", selectedEntry.path, name);
  };

  const deleteSelectedEntries = async () => {
    if (!connected || !hostId || selectedEntries.length === 0 || selectedEntries.some((entry) => entry.kind === "other")) return;
    const directoryCount = selectedEntries.filter((entry) => entry.kind === "directory").length;
    const names = selectedEntries.slice(0, 6).map((entry) => `• ${JSON.stringify(entry.name)}`).join("\n");
    const remaining = selectedEntries.length > 6 ? `\n${t("还有 {count} 项").replace("{count}", String(selectedEntries.length - 6))}` : "";
    const directoryNote = directoryCount > 0 ? `\n${t("文件夹必须为空，LiteShell 不会递归删除其中内容。")}` : "";
    let approved: boolean;
    try {
      approved = await confirmDialog(`${t("删除所选项目确认").replace("{count}", String(selectedEntries.length))}\n${names}${remaining}${directoryNote}`, { title: t("确认删除"), kind: "warning" });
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
    if (!hostId || !sessionId || entry.kind !== "file") return;
    setFileContextMenu(null);
    const requestId = ++textEditorRequestRef.current;
    if (entry.size !== null && entry.size > maxRemoteTextFileBytes) {
      setTextEditor({
        entry,
        content: "",
        originalContents: "",
        isLoading: false,
        loadFailed: true,
        isEditing: false,
        isSaving: false,
        error: "文本预览最多支持 1 MiB 的文件",
      });
      return;
    }
    setTextEditor({
      entry,
      content: "",
      originalContents: "",
      isLoading: true,
      loadFailed: false,
      isEditing: false,
      isSaving: false,
      error: "",
    });
    try {
      const content = await invoke<string>("read_remote_text_file", {
        id: hostId,
        path: entry.path,
        sessionId,
      });
      if (requestId !== textEditorRequestRef.current) return;
      setTextEditor({
        entry,
        content,
        originalContents: content,
        isLoading: false,
        loadFailed: false,
        isEditing: false,
        isSaving: false,
        error: "",
      });
    } catch (reason) {
      if (requestId !== textEditorRequestRef.current) return;
      setTextEditor((current) => current ? {
        ...current,
        isLoading: false,
        loadFailed: true,
        error: `无法预览文件：${String(reason)}`,
      } : current);
    }
  };

  const closeTextEditor = async () => {
    if (!textEditor || textEditor.isSaving) return;
    if (textEditor.isEditing && textEditor.content !== textEditor.originalContents) {
      try {
        if (!(await confirmDialog(t("修改尚未保存，确定关闭吗？"), { title: t("关闭文件"), kind: "warning" }))) return;
      } catch (reason) {
        setTextEditor((current) => current ? { ...current, error: `无法打开确认框：${String(reason)}` } : current);
        return;
      }
    }
    textEditorRequestRef.current += 1;
    setTextEditor(null);
  };

  const saveTextFile = async () => {
    if (!textEditor || !hostId || !sessionId || !textEditor.isEditing || textEditor.isSaving) return;
    if (new TextEncoder().encode(textEditor.content).length > maxRemoteTextFileBytes) {
      setTextEditor((current) => current ? { ...current, error: "文本编辑最多支持 1 MiB 的文件" } : current);
      return;
    }
    let approved: boolean;
    try {
      approved = await confirmDialog(`${t("确认覆盖远程文件吗？")}\n${textEditor.entry.path}`, { title: t("确认覆盖"), kind: "warning" });
    } catch (reason) {
      setTextEditor((current) => current ? { ...current, error: `无法确认文件覆盖：${String(reason)}` } : current);
      return;
    }
    if (!approved) return;
    const { entry, content, originalContents } = textEditor;
    setTextEditor((current) => current ? { ...current, isSaving: true, error: "" } : current);
    try {
      await invoke("write_remote_text_file", {
        id: hostId,
        path: entry.path,
        expectedContents: originalContents,
        contents: content,
        sessionId,
      });
      setTextEditor((current) => current ? {
        ...current,
        originalContents: content,
        isEditing: false,
        isSaving: false,
        error: "",
      } : current);
      setRefreshVersion((version) => version + 1);
    } catch (reason) {
      setTextEditor((current) => current ? {
        ...current,
        isSaving: false,
        error: `保存失败：${String(reason)}`,
      } : current);
    }
  };

  if (!isTauri()) {
    return null;
  }

  if (!host) {
    return null;
  }

  if (!connected) {
    return null;
  }

  return (
    <div className="remote-directory-pane">
      <div className="remote-directory-toolbar">
        <div className="remote-directory-host"><strong>{host.name}</strong><span>{t("远程目录")}</span></div>
        <div className="remote-directory-navigation" role="group" aria-label={t("目录导航")}>
          <button type="button" className="remote-directory-button" title={t("后退（Alt+←）")} aria-label={t("后退")} aria-keyshortcuts="Alt+ArrowLeft" disabled={navigationHistory.index <= 0 || loading} onClick={() => navigateHistory(-1)}><ArrowLeft size={15} /></button>
          <button type="button" className="remote-directory-button" title={t("前进（Alt+→）")} aria-label={t("前进")} aria-keyshortcuts="Alt+ArrowRight" disabled={navigationHistory.index >= navigationHistory.paths.length - 1 || loading} onClick={() => navigateHistory(1)}><ArrowRight size={15} /></button>
          <button type="button" className="remote-directory-button" title={t("上一级目录（Backspace）")} aria-label={t("上一级目录")} aria-keyshortcuts="Backspace" disabled={!currentPath || currentPath === "/" || loading} onClick={goToParent}><ChevronUp size={16} /></button>
          <button type="button" className="remote-directory-button" title={t("刷新目录（F5）")} aria-label={t("刷新目录")} aria-keyshortcuts="F5" disabled={loading} onClick={() => setRefreshVersion((version) => version + 1)}><RefreshCw size={15} /></button>
        </div>
        <form className="remote-directory-path-form" onSubmit={(event) => { event.preventDefault(); openPath(pathInput); }}>
          <input ref={pathInputRef} aria-label={t("远程目录路径")} aria-keyshortcuts="Control+L" title={t("定位远程路径（Ctrl+L）")} value={pathInput} onChange={(event) => setPathInput(event.target.value)} />
          <button type="submit" className="remote-directory-button" disabled={loading}>{t("前往")}</button>
        </form>
        <div ref={savedRemotePathsRef} className="remote-directory-saved-paths">
          <button type="button" className={`remote-directory-button remote-directory-saved-paths-trigger${currentRemotePathIsSaved ? " is-saved" : ""}`} aria-label={t("常用目录")} aria-expanded={savedRemotePathsOpen} aria-haspopup="dialog" title={t("常用目录")} disabled={!hostId || !currentPath} onClick={() => { setSavedRemotePathsError(""); setSavedRemotePathsOpen((open) => !open); }}><Bookmark size={15} fill={currentRemotePathIsSaved ? "currentColor" : "none"} /></button>
          {savedRemotePathsOpen && <div className="remote-directory-saved-paths-menu" role="dialog" aria-label={t("常用目录")}>
            <div className="remote-directory-saved-paths-heading"><strong>{t("常用目录")}</strong><span>{hostSavedRemotePaths.length}/{maximumSavedRemotePathsPerHost}</span></div>
            <button type="button" className="remote-directory-saved-path-current" onClick={toggleCurrentRemotePathSaved} disabled={!currentPath}><Bookmark size={14} fill={currentRemotePathIsSaved ? "currentColor" : "none"} />{t(currentRemotePathIsSaved ? "取消收藏当前目录" : "收藏当前目录")}</button>
            {savedRemotePathsError && <p className="remote-directory-saved-paths-error" role="alert">{t(savedRemotePathsError)}</p>}
            {hostSavedRemotePaths.length > 0 && <div className="remote-directory-saved-paths-list">
              {hostSavedRemotePaths.map(({ path }) => <div className="remote-directory-saved-path-row" key={path}>
                <button type="button" className="remote-directory-saved-path-open" title={path} onClick={() => { setSavedRemotePathsOpen(false); openPath(path); }}><FolderOpen size={14} aria-hidden="true" /><span>{path}</span></button>
                <button type="button" className="remote-directory-saved-path-remove" aria-label={t("删除常用目录")} title={t("删除常用目录")} onClick={() => removeSavedRemotePath(path)}><X size={14} aria-hidden="true" /></button>
              </div>)}
            </div>}
          </div>}
        </div>
        <label className="remote-directory-search"><Search size={15} /><input ref={searchInputRef} aria-label={t("筛选远程文件")} aria-keyshortcuts="Control+F" title={t("筛选文件（Ctrl+F）")} placeholder={t("筛选文件")} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <div className="remote-directory-actions" aria-label={t("文件操作")}>
          <button type="button" className="remote-directory-button remote-create-button" title={t("新建文件夹")} aria-label={t("新建远程文件夹")} disabled={!currentPath || loading || operationLoading} onClick={createDirectory}><FolderPlus size={15} /></button>
          <button type="button" className="remote-directory-button remote-download-button" title={t("下载所选文件")} disabled={selectedEntries.every((entry) => entry.kind !== "file") || !currentPath || loading || operationLoading} onClick={() => void downloadSelectedRemoteFiles()}><Download size={15} /><span>{t("下载")}</span></button>
          <button type="button" className="remote-directory-button directory-sync-start-button" title={t("比较并同步文件夹")} disabled={!currentPath || loading || operationLoading} onClick={() => { setDirectorySyncInitialItems(null); setDirectorySyncInitialRoot(null); setDirectorySyncDirectionOnly(null); setDirectorySyncRemotePath(currentPath); setDirectorySyncOpen(true); }}><ArrowLeftRight size={15} /><span>{t("比较")}</span></button>
          {remoteClipboard && <button type="button" className="remote-directory-button" title={`${t(remoteClipboard.mode === "copy" ? "复制" : "剪切")} ${remoteClipboard.files.length === 1 ? remoteClipboard.files[0]?.fileName : `${remoteClipboard.files.length} ${t("项")}`} ${t("粘贴到当前目录")}`} disabled={!currentPath || loading || operationLoading} onClick={() => void pasteRemoteClipboard(currentPath)}><ClipboardPaste size={15} /><span>{t("粘贴")}{remoteClipboard.files.length > 1 ? ` (${remoteClipboard.files.length})` : ""}</span></button>}
          <button type="button" className="remote-directory-button remote-upload-button transfer-start-button" title={t("上传文件")} disabled={!hostId || !currentPath || loading || operationLoading} onClick={() => void uploadSelectedLocalFiles()}><Upload size={15} /><span>{t("上传")}</span></button>
        </div>
      </div>

      <div className="remote-directory-workspace">
        <RemoteDirectoryTree hostId={host.id} sessionId={sessionId ?? ""} currentPath={currentPath} reloadKey={reloadKey + refreshVersion} onOpenPath={openPath} onHostKeyRequired={onHostKeyRequired} />
        <div
          ref={tableRegionRef}
          className={`remote-directory-table-region${fileDropTarget ? " is-file-drop-target" : ""}`}
          tabIndex={0}
          aria-label={t("远程文件列表")}
          aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight Backspace F5 F2 Delete Control+L Control+F Control+C Control+X Control+V"
          onKeyDown={(event) => {
            if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
              event.preventDefault();
              if (!event.repeat && !loading && !operationLoading) navigateHistory(event.key === "ArrowLeft" ? -1 : 1);
              return;
            }
            if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
              const key = event.key.toLowerCase();
              if (key === "l" || key === "f") {
                event.preventDefault();
                if (key === "l") {
                  pathInputRef.current?.focus();
                  pathInputRef.current?.select();
                } else {
                  searchInputRef.current?.focus();
                  searchInputRef.current?.select();
                }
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
                if (!loading && !operationLoading && !event.repeat) void pasteRemoteClipboard(currentPath);
                return;
              }
            }
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key === "Backspace") {
              event.preventDefault();
              if (!event.repeat && currentPath && currentPath !== "/" && !loading && !operationLoading) goToParent();
            } else if (event.key === "F5") {
              event.preventDefault();
              if (!event.repeat && connected && !loading && !operationLoading) setRefreshVersion((version) => version + 1);
            } else if (event.key === "F2" && selectedEntry && selectedEntry.kind !== "other" && !loading && !operationLoading) {
              event.preventDefault();
              if (!event.repeat) renameSelectedEntry();
            } else if (event.key === "Delete" && selectedEntries.length > 0 && selectedEntries.every((entry) => entry.kind !== "other") && !loading && !operationLoading) {
              event.preventDefault();
              if (!event.repeat) void deleteSelectedEntries();
            }
          }}
        >
          {fileDropTarget && <div className="remote-directory-drop-overlay" role="status" aria-live="polite">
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
            {loading && <div className="remote-directory-message" role="status">{t("正在读取")} {requestedPath} …</div>}
            {!loading && error && <div className="remote-directory-error" role="alert">{t(error)}</div>}
            {!loading && !error && nextOffset === null && entries.length > 0 && visibleEntries.length === 0 && <div className="remote-directory-message">{t("没有匹配的文件")}</div>}
            {!loading && !error && visibleEntries.length > 0 && (
              <table className="remote-directory-table">
                <thead><tr>
                  <th scope="col" aria-sort={sortColumn === "name" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("name")}>{t("文件名")} {sortIndicator("name")}</button></th>
                  <th scope="col" aria-sort={sortColumn === "size" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("size")}>{t("大小")} {sortIndicator("size")}</button></th>
                  <th scope="col" aria-sort={sortColumn === "kind" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("kind")}>{t("类型")} {sortIndicator("kind")}</button></th>
                  <th scope="col" aria-sort={sortColumn === "modifiedAt" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("modifiedAt")}>{t("修改时间")} {sortIndicator("modifiedAt")}</button></th>
                  <th scope="col" aria-sort={sortColumn === "permissions" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("permissions")}>{t("权限")} {sortIndicator("permissions")}</button></th>
                </tr></thead>
                <tbody>
                  {firstVisibleRow > 0 && <tr className="remote-directory-virtual-spacer" aria-hidden="true"><td colSpan={5} style={{ height: firstVisibleRow * remoteDirectoryRowHeight }} /></tr>}
                  {visibleEntries.slice(firstVisibleRow, lastVisibleRow).map((entry) => (
                    <tr key={entry.path} className={selectedPaths.includes(entry.path) ? "selected" : ""} onContextMenu={(event) => openEntryContextMenu(entry, event)}>
                      <td>
                        <div className="remote-directory-name-cell">
                          <button type="button" className="remote-directory-entry-name" aria-pressed={selectedPaths.includes(entry.path)} onClick={(event) => selectEntry(entry, event)} onDoubleClick={() => { if (entry.kind === "directory") openPath(entry.path); else if (entry.kind === "file") void openTextFile(entry); }}>
                            <FileEntryIcon name={entry.name} kind={entry.kind} /><span>{entry.name}</span>
                          </button>
                        </div>
                      </td>
                      <td>{entry.kind === "directory" ? "—" : formatSize(entry.size)}</td>
                      <td>{t(entryKindLabel(entry.kind))}</td>
                      <td>{formatModifiedTime(entry.modifiedAt, locale)}</td>
                      <td>{formatPermissions(entry.permissions)}</td>
                    </tr>
                  ))}
                  {lastVisibleRow < visibleEntries.length && <tr className="remote-directory-virtual-spacer" aria-hidden="true"><td colSpan={5} style={{ height: (visibleEntries.length - lastVisibleRow) * remoteDirectoryRowHeight }} /></tr>}
                </tbody>
              </table>
            )}
            {!loading && !error && nextOffset !== null && <div className="remote-directory-load-more">
              <span>{entries.length} {t("项已加载")}</span>
              <button type="button" className="remote-directory-button" disabled={pageLoading} onClick={() => void loadMore()}>
                {pageLoading ? t("正在加载更多…") : t("加载更多")}
              </button>
            </div>}
          </div>
        </div>
      </div>
      {fileContextMenu && <div ref={fileContextMenuRef} className="remote-file-context-menu" role="menu" aria-label={fileContextMenu.kind === "entry" ? `${fileContextMenu.entry.name} ${t("文件操作")}` : t("远程目录操作")} style={{ left: fileContextMenu.x, top: fileContextMenu.y }} onContextMenu={(event) => event.preventDefault()}>
        {fileContextMenu.kind === "directory" && remoteClipboard && <button type="button" role="menuitem" disabled={loading || operationLoading || !currentPath} onClick={() => { setFileContextMenu(null); void pasteRemoteClipboard(currentPath); }}><ClipboardPaste size={15} aria-hidden="true" />{t("粘贴到当前目录")}{remoteClipboard.files.length > 1 ? ` (${remoteClipboard.files.length})` : ""}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "directory" && <button type="button" role="menuitem" onClick={() => { setFileContextMenu(null); openPath(fileContextMenu.entry.path); }}><FolderOpen size={15} aria-hidden="true" />{t("打开文件夹")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "directory" && <button type="button" role="menuitem" disabled={operationLoading} onClick={() => { const entry = fileContextMenu.entry; setFileContextMenu(null); void downloadRemoteDirectory(entry); }}><Download size={15} aria-hidden="true" />{t("下载文件夹")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "directory" && remoteClipboard && <button type="button" role="menuitem" disabled={loading || operationLoading} onClick={() => { setFileContextMenu(null); void pasteRemoteClipboard(fileContextMenu.entry.path); }}><ClipboardPaste size={15} aria-hidden="true" />{t("粘贴到此文件夹")}{remoteClipboard.files.length > 1 ? ` (${remoteClipboard.files.length})` : ""}</button>}
        {fileContextMenu.kind === "entry" && <button type="button" role="menuitem" onClick={() => void copyRemotePath(fileContextMenu.entry)}><Copy size={15} aria-hidden="true" />{t("复制路径")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" className="remote-file-preview-action" role="menuitem" disabled={loading || operationLoading} onClick={() => void openTextFile(fileContextMenu.entry)}><Eye size={15} aria-hidden="true" />{t("预览/编辑")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" role="menuitem" disabled={loading || operationLoading || selectedEntries.every((entry) => entry.kind !== "file")} onClick={() => { setFileContextMenu(null); void downloadSelectedRemoteFiles(); }}><Download size={15} aria-hidden="true" />{t("下载")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" role="menuitem" title={t("复制文件（Ctrl+C）")} aria-keyshortcuts="Control+C" disabled={operationLoading || !hostId} onClick={() => { const entry = fileContextMenu.entry; setFileContextMenu(null); setRemoteClipboardFromSelection("copy", entry); requestAnimationFrame(() => tableRegionRef.current?.focus()); }}><Copy size={15} aria-hidden="true" />{t("复制")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "file" && <button type="button" role="menuitem" title={t("剪切文件（Ctrl+X）")} aria-keyshortcuts="Control+X" disabled={operationLoading || !hostId} onClick={() => { const entry = fileContextMenu.entry; setFileContextMenu(null); setRemoteClipboardFromSelection("cut", entry); requestAnimationFrame(() => tableRegionRef.current?.focus()); }}><Scissors size={15} aria-hidden="true" />{t("剪切")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind !== "other" && <button type="button" role="menuitem" title={t("重命名（F2）")} aria-keyshortcuts="F2" disabled={loading || operationLoading || !selectedEntry || selectedEntry.kind === "other"} onClick={() => { setFileContextMenu(null); renameSelectedEntry(); }}><Pencil size={15} aria-hidden="true" />{t("重命名")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind !== "other" && <button type="button" role="menuitem" title={t("删除所选项目（Delete）")} aria-keyshortcuts="Delete" disabled={loading || operationLoading || selectedEntries.length === 0 || selectedEntries.some((entry) => entry.kind === "other")} onClick={() => { setFileContextMenu(null); void deleteSelectedEntries(); }}><Trash2 size={15} aria-hidden="true" />{t("删除")}</button>}
        {fileContextMenu.kind === "entry" && fileContextMenu.entry.kind === "other" && <span className="remote-file-context-menu-note" role="menuitem" aria-disabled="true">{t("此文件类型暂不支持操作")}</span>}
      </div>}
      {textEditor && <div className="remote-text-editor-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeTextEditor(); }}>
        <section className="remote-text-editor" role="dialog" aria-modal="true" aria-labelledby="remote-text-editor-title" onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            void closeTextEditor();
            return;
          }
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            event.stopPropagation();
            if (textEditor.isEditing && !textEditor.isSaving && textEditor.content !== textEditor.originalContents) {
              void saveTextFile();
            }
          }
        }}>
          <header className="remote-text-editor-header">
            <div><strong id="remote-text-editor-title">{textEditor.entry.name}</strong><span>{textEditor.entry.path}</span></div>
            <button type="button" className="icon-button" aria-label={t("关闭预览")} disabled={textEditor.isSaving} onClick={closeTextEditor}><X size={16} /></button>
          </header>
          {textEditor.isLoading
            ? <div className="remote-text-editor-message" role="status">{t("正在读取文件…")}</div>
            : <>
                {textEditor.loadFailed
                  ? <div className="remote-text-editor-error" role="alert">{t(textEditor.error)}</div>
                  : <>
                      {textEditor.error && <div className="remote-text-editor-error" role="alert">{t(textEditor.error)}</div>}
                      <Suspense fallback={<div className="remote-text-editor-message" role="status">{t("正在加载编辑器…")}</div>}>
                        <RemoteCodeEditor
                          fileName={textEditor.entry.name}
                          value={textEditor.content}
                          readOnly={!textEditor.isEditing || textEditor.isSaving}
                          onChange={(value) => setTextEditor((current) => current ? { ...current, content: value, error: "" } : current)}
                        />
                      </Suspense>
                    </>}
                <footer className="remote-text-editor-footer">
                  <span>{textEditor.isEditing ? textEditor.content === textEditor.originalContents ? t("编辑中") : t("有未保存修改") : textEditor.loadFailed ? "" : t("预览模式")}</span>
                  <div>
                    {!textEditor.loadFailed && (textEditor.isEditing
                      ? <>
                          <button type="button" className="remote-directory-button" disabled={textEditor.isSaving} onClick={() => setTextEditor((current) => current ? { ...current, content: current.originalContents, isEditing: false, error: "" } : current)}>{t("取消编辑")}</button>
                          <button type="button" className="remote-directory-button remote-text-editor-save" title={t("保存（Ctrl+S）")} aria-keyshortcuts="Control+S Meta+S" disabled={textEditor.isSaving || textEditor.content === textEditor.originalContents} onClick={() => void saveTextFile()}><Save size={15} />{textEditor.isSaving ? t("保存中…") : t("保存")}</button>
                        </>
                      : <button type="button" className="remote-directory-button" onClick={() => setTextEditor((current) => current ? { ...current, isEditing: true } : current)}><Pencil size={15} />{t("编辑")}</button>)}
                    <button type="button" className="remote-directory-button" disabled={textEditor.isSaving} onClick={closeTextEditor}>{t("关闭")}</button>
                  </div>
                </footer>
              </>}
        </section>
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
        onRemoteDirectoryChanged={() => setRefreshVersion((version) => version + 1)}
      />}
      <div className="remote-directory-footer"><span>{currentPath || requestedPath}</span><span>{selectedPaths.length > 0 ? `${selectedPaths.length} ${t("项已选 · Ctrl 多选")}` : `${visibleEntries.length} ${t("项")}`}</span></div>
    </div>
  );
}

function joinRemotePath(directory: string, name: string): string {
  return directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
}

function remoteDirectoryCacheKey(hostId: string, sessionId: string, path: string): string {
  return JSON.stringify([hostId, sessionId, path]);
}

function cacheRemoteDirectory(
  cache: Map<string, CachedRemoteDirectory>,
  key: string,
  directory: CachedRemoteDirectory,
): void {
  cache.delete(key);
  cache.set(key, directory);
  while (cache.size > 32) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
}

function appendRemoteDirectoryEntries(
  current: RemoteDirectoryEntry[],
  nextPage: RemoteDirectoryEntry[],
): RemoteDirectoryEntry[] {
  const entriesByPath = new Map(current.map((entry) => [entry.path, entry]));
  for (const entry of nextPage) entriesByPath.set(entry.path, entry);
  return [...entriesByPath.values()];
}

function localFileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

function joinLocalPath(directory: string, name: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  return directory.endsWith(separator) ? directory + name : directory + separator + name;
}

function entryKindLabel(kind: RemoteEntryKind): string {
  switch (kind) {
    case "directory": return "文件夹";
    case "file": return "普通文件";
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

function formatPermissions(permissions: number | null): string {
  return permissions === null ? "—" : (permissions & 0o7777).toString(8).padStart(4, "0");
}

function formatModifiedTime(timestamp: number | null, locale: "zh_cn" | "en_us"): string {
  if (timestamp === null) return "—";
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN");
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
