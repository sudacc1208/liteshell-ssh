import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { ArrowDownToLine, ArrowUpFromLine, FolderSync, LoaderCircle, RefreshCw, X } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import type { RemoteDirectoryEntry, RemoteDirectoryResult, ServerOperationLogInput, SftpHostKeyEvent } from "./RemoteDirectoryPane";
import {
  canSync,
  collectDirectoriesToCreate,
  compareDirectoryTrees,
  createDirectoriesWithCancellation,
  joinLocalPath,
  joinRemotePath,
  selectedRows,
  type ComparisonStatus,
  type DirectorySyncRow,
  type LocalDirectoryEntry,
  type SyncDirection,
} from "./directorySync";

type LocalDirectoryResult = { path: string; entries: LocalDirectoryEntry[] };
type RemoteHost = { id: string; name: string };
type RemoteMutationResult =
  | { status: "completed" }
  | { status: "completed_with_warning" }
  | { status: "destination_exists"; path: string }
  | { status: "authentication_rejected" }
  | SftpHostKeyEvent;
type Props = {
  host: RemoteHost;
  sessionId: string;
  remotePath: string;
  onClose: () => void;
  onUpload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onDownload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
  onHostKeyRequired: (result: SftpHostKeyEvent) => void;
  onOperation: (entry: ServerOperationLogInput) => void;
  onRemoteDirectoryChanged: () => void;
  initialLocalItems?: LocalDirectoryEntry[];
  initialLocalRoot?: string;
  directionOnly?: SyncDirection;
};
const maximumComparedEntries = 5000;
const maximumDirectoryDepth = 64;
const directorySyncPageSize = 500;

export function DirectorySyncDialog({ host, sessionId, remotePath, onClose, onUpload, onDownload, onHostKeyRequired, onOperation, onRemoteDirectoryChanged, initialLocalItems, initialLocalRoot, directionOnly }: Props) {
  const t = useLocaleText();
  const { confirm } = useMessageDialogs();
  const [localRoot, setLocalRoot] = useState(initialLocalRoot ?? "");
  const [presetLocalItems, setPresetLocalItems] = useState<LocalDirectoryEntry[] | null>(initialLocalItems?.length ? initialLocalItems : null);
  const [rows, setRows] = useState<DirectorySyncRow[] | null>(null);
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(new Set());
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [scanProgress, setScanProgress] = useState({ count: 0, path: "" });
  const [working, setWorking] = useState<"scan" | "sync" | "stopping" | null>(null);
  const autoCompareStartedRef = useRef(false);
  const operationRef = useRef<AbortController | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const compareButtonRef = useRef<HTMLButtonElement | null>(null);
  const busy = working !== null;
  const localRootLabel = presetLocalItems?.length ? presetLocalItems.map((item) => item.name).join(", ") : localRoot;
  const hasLocalSelection = Boolean(localRootLabel);
  const uploadOnly = Boolean(presetLocalItems?.length);

  useEffect(() => {
    return () => {
      operationRef.current?.abort();
      operationRef.current = null;
    };
  }, []);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing
        && !operationRef.current && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);

  const needsComparison = !busy && !rows && hasLocalSelection && Boolean(message || error);
  useEffect(() => {
    if (document.querySelector("dialog[open]")) return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (needsComparison) compareButtonRef.current?.focus();
    else if (dialog && (!dialog.contains(active) || (active instanceof HTMLButtonElement && active.disabled))) dialog.focus();
  }, [working, needsComparison]);

  const uploadRows = useMemo(() => selectedRows(rows, checkedPaths, "upload"), [rows, checkedPaths]);
  const downloadRows = useMemo(() => selectedRows(rows, checkedPaths, "download"), [rows, checkedPaths]);
  const uploadFileCount = uploadRows.filter((row) => row.local?.kind === "file").length;
  const downloadFileCount = downloadRows.filter((row) => row.remote?.kind === "file").length;
  const uploadDirectoryCount = collectDirectoriesToCreate(uploadRows, rows ?? [], "upload").length;
  const downloadDirectoryCount = collectDirectoriesToCreate(downloadRows, rows ?? [], "download").length;
  const selectedCount = checkedPaths.size;
  const statusCounts = useMemo(() => {
    const counts: Record<ComparisonStatus, number> = {
      local_only: 0,
      remote_only: 0,
      changed: 0,
      same: 0,
      uncertain: 0,
      conflict: 0,
      unsupported: 0,
    };
    rows?.forEach((row) => { counts[row.status] += 1; });
    return counts;
  }, [rows]);

  const cancelCurrentOperation = () => {
    const operation = operationRef.current;
    if (!operation || operation.signal.aborted) return;
    operation.abort();
    if (working === "sync") {
      setWorking("stopping");
      return;
    }
    operationRef.current = null;
    setWorking(null);
    setMessage("操作已取消");
  };

  const chooseLocalFolder = async () => {
    if (!isTauri() || operationRef.current) return;
    setError("");
    try {
      const selection = await open({ directory: true, multiple: false, title: t("选择要比较的本机文件夹") });
      if (typeof selection !== "string" || !dialogRef.current) return;
      setPresetLocalItems(null);
      setLocalRoot(selection);
      setRows(null);
      setCheckedPaths(new Set());
      setMessage("");
    } catch (reason) {
      setError(`选择本机文件夹失败：${String(reason)}`);
    }
  };

  const sync = useCallback(async (
    direction: SyncDirection,
    sourceRows: DirectorySyncRow[] | null = rows,
    sourceCheckedPaths: Set<string> = checkedPaths,
  ) => {
    if (!sourceRows || (!localRoot && !presetLocalItems?.length) || operationRef.current) return;
    const plan = selectedRows(sourceRows, sourceCheckedPaths, direction);
    const files = plan.filter((row) => direction === "upload" ? row.local?.kind === "file" : row.remote?.kind === "file");
    const directoriesToCreate = collectDirectoriesToCreate(plan, sourceRows, direction);
    const overwriteCount = files.filter((row) => row.status === "changed" || row.status === "uncertain").length;
    if (files.length === 0 && directoriesToCreate.length === 0) return;

    const summary = t("同步确认摘要")
      .replace("{files}", String(files.length))
      .replace("{directories}", String(directoriesToCreate.length))
      .replace("{overwrites}", String(overwriteCount));
    const operation = new AbortController();
    operationRef.current = operation;
    const isCancelled = () => operation.signal.aborted || !dialogRef.current;

    try {
      const confirmed = await confirm({ title: t(direction === "upload" ? "确认上传同步" : "确认下载同步"), message: summary, kind: overwriteCount > 0 ? "warning" : "info" });
      if (!confirmed || isCancelled()) return;
      setWorking("sync");
      setRows(null);
      setCheckedPaths(new Set());
      setError("");
      setMessage("");
      setScanProgress({ count: 0, path: "" });

      if (direction === "download") {
        if (directoriesToCreate.length > 0) {
          await invoke<void>("create_local_directories", {
            root: localRoot,
            relativePaths: directoriesToCreate,
          });
        }
      } else {
        const directoriesCompleted = await createDirectoriesWithCancellation(
          directoriesToCreate,
          isCancelled,
          async (relativePath) => {
            setScanProgress({ count: 0, path: relativePath });
            const created = await createRemoteDirectory(host.id, sessionId, remotePath, relativePath);
            if (created) onOperation({ operation: "创建远程目录", detail: joinRemotePath(remotePath, relativePath), status: "success" });
            return created;
          },
          onRemoteDirectoryChanged,
        );
        if (!directoriesCompleted) return;
      }

      if (isCancelled()) return;
      for (const row of files) {
        if (isCancelled()) return;
        if (direction === "upload" && row.local) {
          const local = row.local;
          if (!local) continue;
          onUpload({
            localPath: local.path,
            remotePath: joinRemotePath(remotePath, row.relativePath),
            fileName: local.name,
            overwrite: row.status === "changed" || row.status === "uncertain",
          });
        } else if (direction === "download" && row.remote) {
          onDownload({
            localPath: joinLocalPath(localRoot, row.relativePath),
            remotePath: row.remote.path,
            fileName: row.remote.name,
            overwrite: row.status === "changed" || row.status === "uncertain",
          });
        }
      }
      if (isCancelled()) return;
      onClose();
    } catch (reason) {
      if (!isCancelled()) {
        if (reason instanceof DirectorySyncHostKeyError) onHostKeyRequired(reason.event);
        const detail = reason instanceof Error ? reason.message : String(reason);
        setError(`文件夹同步失败：${detail}`);
      }
    } finally {
      if (operationRef.current === operation) {
        operationRef.current = null;
        setWorking(null);
        if (isCancelled()) setMessage("同步已停止，已完成的修改仍保留");
      }
    }
  }, [checkedPaths, confirm, host.id, localRoot, onClose, onDownload, onHostKeyRequired, onOperation, onRemoteDirectoryChanged, onUpload, presetLocalItems, remotePath, rows, sessionId, t]);

  const compareDirectories = useCallback(async () => {
    if ((!localRoot && !presetLocalItems?.length) || !remotePath || !isTauri() || operationRef.current) return;
    const operation = new AbortController();
    operationRef.current = operation;
    setWorking("scan");
    setError("");
    setMessage("");
    setRows(null);
    setCheckedPaths(new Set());
    setScanProgress({ count: 0, path: "" });
    const isCancelled = () => operation.signal.aborted || !dialogRef.current;
    const reportProgress = (count: number, path: string) => {
      if (!isCancelled()) setScanProgress({ count, path });
    };

    let comparison: DirectorySyncRow[];
    let defaultCheckedPaths: Set<string>;
    try {
      const roots = presetLocalItems;
      const [localEntries, remoteEntries] = await Promise.all([
        roots?.length
          ? scanDroppedLocalItems(roots, isCancelled, reportProgress)
          : scanLocalDirectoryTree(localRoot, isCancelled, reportProgress),
        scanRemoteDirectoryTree(
          host.id,
          sessionId,
          remotePath,
          isCancelled,
          reportProgress,
          roots?.length ? new Set(roots.map((root) => root.name.toLowerCase())) : undefined,
        ),
      ]);
      if (isCancelled()) return;
      comparison = compareDirectoryTrees(localEntries, remoteEntries);
      defaultCheckedPaths = new Set(comparison.filter((row) => canSync(row) && row.status !== "uncertain").map((row) => row.relativePath));
      setRows(comparison);
      setCheckedPaths(defaultCheckedPaths);
      setMessage("目录比较完成");
    } catch (reason) {
      if (isCancelled()) return;
      operation.abort();
      if (reason instanceof DirectorySyncHostKeyError) onHostKeyRequired(reason.event);
      const detail = reason instanceof Error ? reason.message : String(reason);
      setError(`文件夹比较失败：${detail}`);
      return;
    } finally {
      if (operationRef.current === operation) {
        operationRef.current = null;
        setWorking(null);
      }
    }

    const autoSyncDirection = presetLocalItems?.length ? "upload" : directionOnly;
    if (autoSyncDirection) void sync(autoSyncDirection, comparison, defaultCheckedPaths);
  }, [directionOnly, host.id, localRoot, onHostKeyRequired, presetLocalItems, remotePath, sessionId, sync]);

  useEffect(() => {
    if ((!initialLocalItems?.length && !initialLocalRoot) || autoCompareStartedRef.current) return;
    const timeout = window.setTimeout(() => {
      autoCompareStartedRef.current = true;
      void compareDirectories();
    }, 0);
    return () => window.clearTimeout(timeout);
  }, [compareDirectories, initialLocalItems, initialLocalRoot]);

  const togglePath = (path: string) => {
    setCheckedPaths((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className="directory-sync-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
      <section ref={dialogRef} className={`directory-sync-dialog${rows ? "" : " is-empty"}`} role="dialog" aria-modal="true" aria-labelledby="directory-sync-title" tabIndex={-1}>
        <header className="directory-sync-header">
          <div><FolderSync size={19} /><h2 id="directory-sync-title">{t("文件夹比较")}</h2></div>
          <button type="button" className="icon-button" aria-label={t("关闭")} disabled={busy} onClick={onClose}><X size={17} /></button>
        </header>

        <div className="directory-sync-targets">
          <div className="directory-sync-target">
            <span>{t("本机文件夹")}</span>
            <button type="button" className="directory-sync-path" disabled={busy} onClick={() => void chooseLocalFolder()}>
              {localRootLabel || t("选择本机文件夹")}
            </button>
          </div>
          <div className="directory-sync-target">
            <span>{t("远程文件夹")}</span>
            <code>{host.name} / {remotePath}</code>
          </div>
          <div className="directory-sync-target-actions">
            <button ref={compareButtonRef} type="button" className="remote-directory-button" disabled={busy || !hasLocalSelection || !remotePath} onClick={() => void compareDirectories()}>
              {working === "scan" ? <LoaderCircle className="loading-icon-bounce" size={15} /> : <RefreshCw size={15} />}
              {t(working === "scan" ? "比较中…" : "开始比较")}
            </button>
          </div>
        </div>

        <p className="directory-sync-note">{t("按相对路径比较文件名、大小和修改时间；不读取文件内容，同步也不会删除文件。")}</p>
        {message && !busy && <div className="directory-sync-message" role="status">{t(message)}</div>}
        {error && <div className="directory-sync-error" role="alert">{t(error)}</div>}
        {busy && <div className="directory-sync-progress" role="status">
          <LoaderCircle className="loading-icon-bounce" size={16} />
          <span>{t(working === "scan" ? "正在比较目录" : working === "stopping" ? "正在停止同步，等待当前操作结束" : "正在准备同步")}{working === "scan" ? ` · ${scanProgress.count}` : ""}</span>
          {scanProgress.path && <code>{scanProgress.path}</code>}
          <button type="button" className="directory-sync-cancel" disabled={working === "stopping"} onClick={cancelCurrentOperation}>{t("停止")}</button>
        </div>}

        {rows && <>
          <div className="directory-sync-summary" aria-label={t("比较结果统计")}>
            <span className="directory-sync-count directory-sync-count--local">{t("仅本地")} <strong>{statusCounts.local_only}</strong></span>
            <span className="directory-sync-count directory-sync-count--remote">{t("仅远程")} <strong>{statusCounts.remote_only}</strong></span>
            <span className="directory-sync-count directory-sync-count--changed">{t("可能不同")} <strong>{statusCounts.changed + statusCounts.uncertain}</strong></span>
            <span className="directory-sync-count directory-sync-count--conflict">{t("冲突")}{" "}<strong>{statusCounts.conflict + statusCounts.unsupported}</strong></span>
            <span className="directory-sync-selection">{t("已选择")}{" "}{selectedCount}</span>
          </div>
          <div className="directory-sync-table-wrap">
            <table className="directory-sync-table">
              <thead><tr>
                <th scope="col" aria-label={t("选择")}></th>
                <th scope="col">{t("相对路径")}</th>
                <th scope="col">{t("本机")}</th>
                <th scope="col">{t("服务器")}</th>
                <th scope="col">{t("状态")}</th>
              </tr></thead>
              <tbody>
                {rows.map((row) => {
                  const selectable = canSync(row);
                  return <tr key={row.relativePath}>
                    <td><input type="checkbox" aria-label={`${t("选择")} ${row.relativePath}`} disabled={!selectable || busy} checked={checkedPaths.has(row.relativePath)} onChange={() => togglePath(row.relativePath)} /></td>
                    <td className="directory-sync-relative-path">{row.relativePath}</td>
                    <td>{t(formatEntrySummary(row.local))}</td>
                    <td>{t(formatEntrySummary(row.remote))}</td>
                    <td className="directory-sync-status-cell"><span className={`directory-sync-status directory-sync-status--${row.status}`}>{t(statusLabel(row.status))}</span>{row.detail && <span className="directory-sync-detail">{t(row.detail)}</span>}</td>
                  </tr>;
                })}
                {rows.length === 0 && <tr><td colSpan={5} className="directory-sync-empty">{t("两个目录没有文件")}</td></tr>}
              </tbody>
            </table>
          </div>
        </>}

        <footer className="directory-sync-footer">
          {!busy && !hasLocalSelection && <span>{t("选择文件夹后开始比较")}</span>}
          {needsComparison && <span>{t("请重新比较文件夹")}</span>}
          <div>
            <button type="button" className="remote-directory-button" disabled={busy} onClick={onClose}>{t("关闭")}</button>
            {!uploadOnly && directionOnly !== "upload" && <button type="button" className="remote-directory-button directory-sync-download" disabled={busy || downloadRows.length === 0} onClick={() => void sync("download")}>
              <ArrowDownToLine size={15} />{t("下载到本机")} ({downloadFileCount + downloadDirectoryCount} {t("项")})
            </button>}
            {directionOnly !== "download" && <button type="button" className="remote-directory-button directory-sync-upload" disabled={busy || uploadRows.length === 0} onClick={() => void sync("upload")}>
              <ArrowUpFromLine size={15} />{t("上传到服务器")} ({uploadFileCount + uploadDirectoryCount} {t("项")})
            </button>}
          </div>
        </footer>
      </section>
    </div>
  );
}

async function scanLocalDirectoryTree(
  root: string,
  isCancelled: () => boolean,
  reportProgress: (count: number, path: string) => void,
): Promise<Map<string, LocalDirectoryEntry>> {
  const entries = new Map<string, LocalDirectoryEntry>();
  const pending = [{ path: root, relativePath: "", depth: 0 }];
  const visited = new Set<string>();
  while (pending.length > 0) {
    if (isCancelled()) throw new Error("scan_cancelled");
    const directory = pending.pop();
    if (!directory) break;
    if (directory.depth > maximumDirectoryDepth) throw new Error("目录层级超过 64 层，已停止比较");
    const identity = directory.path.toLowerCase();
    if (visited.has(identity)) continue;
    visited.add(identity);
    reportProgress(entries.size, directory.relativePath || root);
    const result = await invoke<LocalDirectoryResult>("list_local_directory", { path: directory.path });
    for (const entry of result.entries) {
      if (isCancelled()) throw new Error("scan_cancelled");
      if (entry.name === "." || entry.name === "..") continue;
      const relativePath = directory.relativePath ? `${directory.relativePath}/${entry.name}` : entry.name;
      entries.set(relativePath, entry);
      if (entries.size > maximumComparedEntries) throw new Error("目录超过 5000 项，已停止比较；请选择更小的目录");
      if (entry.kind === "directory") pending.push({ path: entry.path, relativePath, depth: directory.depth + 1 });
    }
  }
  return entries;
}

async function scanDroppedLocalItems(
  roots: LocalDirectoryEntry[],
  isCancelled: () => boolean,
  reportProgress: (count: number, path: string) => void,
): Promise<Map<string, LocalDirectoryEntry>> {
  const entries = new Map<string, LocalDirectoryEntry>();
  const rootNames = new Set<string>();
  for (const root of roots) {
    if (isCancelled()) throw new Error("scan_cancelled");
    if (!root.name || root.name === "." || root.name === ".." || root.name.includes("/") || root.name.includes("\\")) {
      throw new Error("拖放项目名称无效，已停止上传");
    }
    const normalizedName = root.name.toLowerCase();
    if (rootNames.has(normalizedName)) throw new Error("拖放项目包含同名文件或文件夹，已停止上传");
    rootNames.add(normalizedName);
    if (root.kind !== "file" && root.kind !== "directory") {
      throw new Error("符号链接或特殊文件不支持上传");
    }
    entries.set(root.name, root);
    if (root.kind === "directory") {
      const descendants = await scanLocalDirectoryTree(root.path, isCancelled, (count, path) => {
        reportProgress(entries.size + count, `${root.name}/${path}`);
      });
      for (const [relativePath, entry] of descendants) {
        entries.set(`${root.name}/${relativePath}`, entry);
        if (entries.size > maximumComparedEntries) throw new Error("拖放项目超过 5000 项，已停止上传");
      }
    }
    if (entries.size > maximumComparedEntries) throw new Error("拖放项目超过 5000 项，已停止上传");
  }
  return entries;
}

async function scanRemoteDirectoryTree(
  hostId: string,
  sessionId: string,
  root: string,
  isCancelled: () => boolean,
  reportProgress: (count: number, path: string) => void,
  selectedTopLevelNames?: Set<string>,
): Promise<Map<string, RemoteDirectoryEntry>> {
  const entries = new Map<string, RemoteDirectoryEntry>();
  const pending = [{ path: root, relativePath: "", depth: 0 }];
  const visited = new Set<string>();
  const topLevelNames = selectedTopLevelNames ? new Set(selectedTopLevelNames) : null;
  while (pending.length > 0) {
    if (isCancelled()) throw new Error("scan_cancelled");
    const directory = pending.pop();
    if (!directory) break;
    if (directory.depth > maximumDirectoryDepth) throw new Error("远程目录层级超过 64 层，已停止比较");
    if (visited.has(directory.path)) continue;
    visited.add(directory.path);
    reportProgress(entries.size, directory.relativePath || root);
    let offset = 0;
    let hasNextPage = true;
    while (hasNextPage) {
      if (isCancelled()) throw new Error("scan_cancelled");
      const result = await invoke<RemoteDirectoryResult>("list_remote_directory", {
        id: hostId,
        path: directory.path,
        sessionId,
        offset,
        limit: directorySyncPageSize,
      });
      if (result.status !== "listed") throwRemoteDirectoryError(result);
      if (result.truncated && result.nextOffset === null) throw new Error("远程目录项被截断，无法完整比较；请选择更小的目录");
      for (const entry of result.entries) {
        if (isCancelled()) throw new Error("scan_cancelled");
        if (entry.name === "." || entry.name === "..") continue;
        if (entry.name.length === 0 || entry.name.includes("/")) throw new Error("远程服务器返回了无效文件名，已停止比较");
        const normalizedName = entry.name.toLowerCase();
        if (directory.relativePath === "" && topLevelNames && !topLevelNames.has(normalizedName)) continue;
        const relativePath = directory.relativePath ? `${directory.relativePath}/${entry.name}` : entry.name;
        entries.set(relativePath, entry);
        if (directory.relativePath === "" && topLevelNames) topLevelNames.delete(normalizedName);
        if (entries.size > maximumComparedEntries) throw new Error("远程目录超过 5000 项，已停止比较；请选择更小的目录");
        if (entry.kind === "directory") pending.push({ path: entry.path, relativePath, depth: directory.depth + 1 });
      }
      const foundAllSelectedRoots = directory.relativePath === "" && topLevelNames !== null && topLevelNames.size === 0;
      if (foundAllSelectedRoots || result.nextOffset === null) {
        hasNextPage = false;
        continue;
      }
      if (result.nextOffset <= offset) throw new Error("远程目录分页未前进，已停止比较");
      offset = result.nextOffset;
    }
  }
  return entries;
}

async function createRemoteDirectory(
  hostId: string,
  sessionId: string,
  root: string,
  relativePath: string,
): Promise<boolean> {
  const parts = relativePath.split("/");
  const name = parts.pop();
  if (!name || parts.some((part) => !part || part === "." || part === ".." || part.includes("\\"))) {
    throw new Error("远程文件夹名称无效");
  }
  const parentPath = parts.reduce(joinRemotePath, root);
  const result = await invoke<RemoteMutationResult>("mutate_remote_path", {
    sessionId,
    request: { connectionId: hostId, operation: "create_directory", path: parentPath, name },
  });
  if (result.status === "completed" || result.status === "completed_with_warning") return true;
  if (result.status === "destination_exists") {
    const directory = await invoke<RemoteDirectoryResult>("list_remote_directory", {
      id: hostId,
      path: joinRemotePath(parentPath, name),
      sessionId,
    });
    if (directory.status === "listed") return false;
    throwRemoteDirectoryError(directory);
  }
  if (result.status === "host_key_confirmation_required" || result.status === "host_key_changed") {
    throw new DirectorySyncHostKeyError(result, result.status === "host_key_changed" ? "服务器主机密钥已变化，文件操作已阻止" : undefined);
  }
  if (result.status === "authentication_rejected") throw new Error("SSH 服务器拒绝了此认证方式或凭据");
  throw new Error("创建远程文件夹失败");
}

function throwRemoteDirectoryError(result: Exclude<RemoteDirectoryResult, { status: "listed" }>): never {
  if (result.status === "host_key_confirmation_required" || result.status === "host_key_changed") {
    throw new DirectorySyncHostKeyError(result);
  }
  if (result.status === "authentication_rejected") throw new Error("SSH 服务器拒绝了此认证方式或凭据，请检查连接设置");
  if (result.status === "path_not_allowed") throw new Error("远程路径超出了允许范围");
  if (result.status === "invalid_pagination") throw new Error("远程目录分页参数无效");
  throw new Error("远程目录读取失败");
}

class DirectorySyncHostKeyError extends Error {
  readonly event: SftpHostKeyEvent;

  constructor(event: SftpHostKeyEvent, message?: string) {
    super(message ?? (event.status === "host_key_changed" ? "服务器主机密钥已变化，目录读取已阻止" : "首次连接需要确认服务器主机密钥"));
    this.event = event;
  }
}

function statusLabel(status: ComparisonStatus): string {
  switch (status) {
    case "local_only": return "仅本地";
    case "remote_only": return "仅远程";
    case "changed": return "可能不同";
    case "same": return "大小和时间一致";
    case "uncertain": return "无法确认";
    case "conflict": return "冲突";
    case "unsupported": return "不支持";
  }
}

function formatEntrySummary(entry?: LocalDirectoryEntry | RemoteDirectoryEntry): string {
  if (!entry) return "—";
  if (entry.kind === "directory") return "文件夹";
  if (entry.kind !== "file") return entry.kind === "symlink" ? "符号链接" : "特殊文件";
  return formatSize(entry.size);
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

