import { useContext, useEffect, useMemo, useState, type MouseEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ChevronUp, Download, FolderOpen, RefreshCw, Search } from "lucide-react";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import { FileEntryIcon } from "./FileEntryIcon";
import type { RemoteDirectoryEntry } from "./RemoteDirectoryPane";

export type LocalEntryKind = "directory" | "file" | "symlink" | "other";
export type LocalDirectoryEntry = {
  name: string;
  path: string;
  kind: LocalEntryKind;
  size: number | null;
  modifiedAt: number | null;
};
type LocalDirectoryResult = { path: string; entries: LocalDirectoryEntry[] };
type Props = {
  reloadKey: number;
  selectedPaths: string[];
  selectedRemoteFiles: RemoteDirectoryEntry[];
  onSelectEntries: (entries: LocalDirectoryEntry[]) => void;
  onDownload: (request: { localPath: string; remotePath: string; fileName: string; overwrite: boolean }) => void;
};

export function LocalDirectoryPane({ reloadKey, selectedPaths, selectedRemoteFiles, onSelectEntries, onDownload }: Props) {
  const t = useLocaleText();
  const { alert, confirm } = useMessageDialogs();
  const locale = useContext(LocaleContext);
  const [requestedPath, setRequestedPath] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState("");
  const [currentPath, setCurrentPath] = useState("");
  const [entries, setEntries] = useState<LocalDirectoryEntry[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [sortColumn, setSortColumn] = useState<"name" | "kind" | "size" | "modifiedAt">("name");
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("asc");
  const requestKey = JSON.stringify([requestedPath, refreshVersion, reloadKey]);
  const [completedRequestKey, setCompletedRequestKey] = useState("");
  const loading = isTauri() && completedRequestKey !== requestKey;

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

  const sortBy = (column: "name" | "kind" | "size" | "modifiedAt") => {
    if (column === sortColumn) setSortDirection((direction) => direction === "asc" ? "desc" : "asc");
    else {
      setSortColumn(column);
      setSortDirection("asc");
    }
  };
  const sortIndicator = (column: "name" | "kind" | "size" | "modifiedAt") => column === sortColumn ? (sortDirection === "asc" ? "↑" : "↓") : "";

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;

    void invoke<LocalDirectoryResult>("list_local_directory", { path: requestedPath })
      .then((result) => {
        if (cancelled) return;
        setCurrentPath(result.path);
        setPathInput(formatLocalPathForDisplay(result.path));
        setEntries(result.entries);
        setError("");
        onSelectEntries([]);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(`读取本地目录失败：${String(reason)}`);
      })
      .finally(() => {
        if (!cancelled) setCompletedRequestKey(requestKey);
      });

    return () => { cancelled = true; };
  }, [onSelectEntries, requestedPath, refreshVersion, reloadKey, requestKey]);

  const openPath = (path: string) => {
    onSelectEntries([]);
    setPathInput(formatLocalPathForDisplay(path));
    setRequestedPath(path === "" ? null : path);
  };

  const selectFile = (entry: LocalDirectoryEntry, event: MouseEvent<HTMLButtonElement>) => {
    if (entry.kind !== "file") {
      onSelectEntries([]);
      return;
    }
    const paths = new Set(event.ctrlKey || event.metaKey ? selectedPaths : []);
    if (event.ctrlKey || event.metaKey) {
      if (paths.has(entry.path)) paths.delete(entry.path);
      else paths.add(entry.path);
    } else {
      paths.add(entry.path);
    }
    onSelectEntries(entries.filter((candidate) => candidate.kind === "file" && paths.has(candidate.path)));
  };

  const downloadSelectedRemoteFiles = async () => {
    const files = selectedRemoteFiles.filter((entry) => entry.kind === "file");
    if (files.length === 0 || !currentPath) return;
    const plans = files.map((file) => ({
      file,
      existing: entries.find((entry) => entry.name.toLowerCase() === file.name.toLowerCase()),
    }));
    const blocked = plans.find((plan) => plan.existing && plan.existing.kind !== "file");
    if (blocked?.existing) {
      await alert({ title: t("无法覆盖"), message: `${t("无法覆盖，目标已存在：")}${blocked.existing.path}`, kind: "error" });
      return;
    }
    const conflicts = plans.filter((plan) => plan.existing);
    if (conflicts.length > 0) {
      let approved: boolean;
      try {
        const message = t("覆盖冲突确认").replace("{count}", String(conflicts.length)).replace("{location}", t("本地"));
        approved = await confirm({ title: t("确认覆盖"), message: `${message}\n${conflicts.slice(0, 4).map((plan) => plan.file.name).join("\n")}${conflicts.length > 4 ? "\n…" : ""}`, kind: "warning" });
      } catch (reason) {
        setError(`无法确认文件覆盖：${String(reason)}`);
        return;
      }
      if (!approved) return;
    }
    for (const { file, existing } of plans) {
      onDownload({
        localPath: joinLocalPath(currentPath, file.name),
        remotePath: file.path,
        fileName: file.name,
        overwrite: Boolean(existing),
      });
    }
  };

  const selectedRemoteFileCount = selectedRemoteFiles.filter((entry) => entry.kind === "file").length;

  const parent = parentPath(currentPath);

  if (!isTauri()) {
    return <div className="remote-directory-pane"><div className="remote-directory-message">{t("请在 LiteShell 桌面应用中浏览本地文件")}</div></div>;
  }

  return (
    <div className="remote-directory-pane local-directory-pane">
      <div className="remote-directory-toolbar">
        <div className="remote-directory-host"><strong>{t("本机")}</strong><span>{t("本地目录")}</span></div>
        <div className="remote-directory-navigation" role="group" aria-label={t("本地目录导航")}>
          <button type="button" className="remote-directory-button" data-tooltip={t("上一级目录")} aria-label={t("本地上一级目录")} disabled={!parent || loading} onClick={() => parent && openPath(parent)}><ChevronUp size={16} /></button>
          <button type="button" className="remote-directory-button" data-tooltip={t("刷新本地目录")} aria-label={t("刷新本地目录")} disabled={loading} onClick={() => setRefreshVersion((version) => version + 1)}><RefreshCw size={15} /></button>
        </div>
        <form className="remote-directory-path-form" onSubmit={(event) => { event.preventDefault(); openPath(pathInput); }}>
          <input aria-label={t("本地目录路径")} value={pathInput} onChange={(event) => setPathInput(event.target.value)} />
          <button type="submit" className="remote-directory-button" disabled={loading}>{t("前往")}</button>
        </form>
        <label className="remote-directory-search"><Search size={15} /><input aria-label={t("筛选本地文件")} placeholder={t("筛选文件")} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        <button type="button" className="remote-directory-button remote-download-button transfer-start-button" disabled={selectedRemoteFileCount === 0 || !currentPath || loading} onClick={() => void downloadSelectedRemoteFiles()}><Download size={15} />{t("下载")}{selectedRemoteFileCount > 1 ? ` (${selectedRemoteFileCount})` : ""}</button>
      </div>

      <div className="remote-directory-table-wrap">
        {loading && <div className="remote-directory-message" role="status">{t("正在读取本地目录…")}</div>}
        {!loading && error && <div className="remote-directory-error" role="alert">{t(error)}</div>}
        {!loading && !error && entries.length === 0 && <div className="remote-directory-empty-state remote-directory-table-empty" role="status"><FolderOpen size={28} aria-hidden="true" /><strong>{t("此目录为空")}</strong></div>}
        {!loading && !error && entries.length > 0 && visibleEntries.length === 0 && <div className="remote-directory-message">{t("没有匹配的文件")}</div>}
        {!loading && !error && visibleEntries.length > 0 && (
          <table className="remote-directory-table local-directory-table">
            <thead><tr>
              <th scope="col" aria-sort={sortColumn === "name" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("name")}>{t("名称")} {sortIndicator("name")}</button></th>
              <th scope="col" aria-sort={sortColumn === "size" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("size")}>{t("大小")} {sortIndicator("size")}</button></th>
              <th scope="col" aria-sort={sortColumn === "kind" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("kind")}>{t("类型")} {sortIndicator("kind")}</button></th>
              <th scope="col" aria-sort={sortColumn === "modifiedAt" ? sortDirection === "asc" ? "ascending" : "descending" : "none"}><button type="button" className="remote-sort-header" onClick={() => sortBy("modifiedAt")}>{t("修改时间")} {sortIndicator("modifiedAt")}</button></th>
            </tr></thead>
            <tbody>
              {visibleEntries.map((entry) => (
                <tr key={entry.path} className={selectedPaths.includes(entry.path) ? "selected" : ""}>
                  <td>
                    {entry.kind === "directory"
                      ? <button className="remote-directory-entry-name" onClick={() => openPath(entry.path)}><FileEntryIcon name={entry.name} kind={entry.kind} /><span>{entry.name}</span></button>
                      : <button type="button" className="remote-directory-entry-name" aria-pressed={selectedPaths.includes(entry.path)} onClick={(event) => selectFile(entry, event)}><FileEntryIcon name={entry.name} kind={entry.kind} /><span>{entry.name}</span></button>}
                  </td>
                  <td>{entry.kind === "directory" ? "—" : formatSize(entry.size)}</td>
                  <td>{t(entryKindLabel(entry.kind))}</td>
                  <td>{formatModifiedTime(entry.modifiedAt, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="remote-directory-footer"><span>{formatLocalPathForDisplay(currentPath) || t("用户目录")}</span><span>{selectedPaths.length > 0 ? `${selectedPaths.length} ${t("项已选 · Ctrl 多选")}` : `${visibleEntries.length} ${t("项")}`}</span></div>
    </div>
  );
}

function parentPath(path: string): string | null {
  if (!path || path === "/" || /^[a-zA-Z]:[\\/]?$/.test(path)) return null;
  const normalized = path.replace(/[\\/]+$/, "");
  const separator = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  if (separator < 0) return null;
  if (separator === 0) return normalized.slice(0, 1);
  if (separator === 2 && /^[a-zA-Z]:/.test(normalized)) return normalized.slice(0, 3);
  return normalized.slice(0, separator);
}

function joinLocalPath(directory: string, name: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  return directory.endsWith(separator) ? `${directory}${name}` : `${directory}${separator}${name}`;
}

function formatLocalPathForDisplay(path: string): string {
  const extendedUncPrefix = "\\\\?\\UNC\\";
  if (path.toUpperCase().startsWith(extendedUncPrefix)) return `\\\\${path.slice(extendedUncPrefix.length)}`;
  const extendedPathPrefix = "\\\\?\\";
  return path.startsWith(extendedPathPrefix) ? path.slice(extendedPathPrefix.length) : path;
}

function entryKindLabel(kind: LocalEntryKind): string {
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

function compareOptionalNumber(left: number | null, right: number | null): number {
  if (left === null) return right === null ? 0 : 1;
  if (right === null) return -1;
  return left - right;
}

function formatModifiedTime(timestamp: number | null, locale: "zh_cn" | "en_us"): string {
  if (timestamp === null) return "—";
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN");
}
