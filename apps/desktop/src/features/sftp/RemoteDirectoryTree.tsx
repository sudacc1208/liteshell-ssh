import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { FileEntryIcon } from "./FileEntryIcon";
import { isRemoteDirectoryBranchOnPath } from "./remoteDirectoryTreePath";
import type { RemoteDirectoryEntry, RemoteDirectoryResult, SftpHostKeyEvent } from "./RemoteDirectoryPane";

type Props = {
  hostId: string;
  sessionId: string;
  currentPath: string;
  connectionContextVersion: number;
  reloadKey: number;
  onOpenPath: (path: string) => void;
  onHostKeyRequired: (result: SftpHostKeyEvent) => void;
};

export function RemoteDirectoryTree({ hostId, sessionId, currentPath, connectionContextVersion, reloadKey, onOpenPath, onHostKeyRequired }: Props) {
  const t = useLocaleText();
  return (
    <aside className="remote-directory-tree" aria-label={t("远程目录树")}>
      <div className="remote-directory-tree-heading">{t("目录")}</div>
      <div className="remote-directory-tree-scroll">
        <DirectoryBranch
          key={JSON.stringify([hostId, sessionId, connectionContextVersion])}
          hostId={hostId}
          sessionId={sessionId}
          path="/"
          name="/"
          currentPath={currentPath}
          connectionContextVersion={connectionContextVersion}
          reloadKey={reloadKey}
          initiallyExpanded
          onOpenPath={onOpenPath}
          onHostKeyRequired={onHostKeyRequired}
        />
      </div>
    </aside>
  );
}

function DirectoryBranch({ hostId, sessionId, path, name, currentPath, connectionContextVersion, reloadKey, initiallyExpanded = false, onOpenPath, onHostKeyRequired }: Props & { path: string; name: string; initiallyExpanded?: boolean }) {
  const t = useLocaleText();
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const [collapsedForPath, setCollapsedForPath] = useState<string | null>(null);
  const followsCurrentPath = isRemoteDirectoryBranchOnPath(path, currentPath);
  const [entries, setEntries] = useState<RemoteDirectoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasAttempted, setHasAttempted] = useState(false);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [loadMoreError, setLoadMoreError] = useState("");
  const hasNoSubdirectories = hasAttempted && !loading && !error && entries.length === 0 && nextOffset === null;
  const isExpanded = !hasNoSubdirectories && (expanded || (followsCurrentPath && collapsedForPath !== currentPath));
  const requestIdRef = useRef(0);
  const previousReloadKeyRef = useRef(reloadKey);

  const loadDirectory = useCallback(async (offset = 0, append = false) => {
    const requestId = ++requestIdRef.current;
    if (append) {
      setLoadingMore(true);
      setLoadMoreError("");
    } else {
      setLoading(true);
      setLoadingMore(false);
      setLoadMoreError("");
      setError("");
    }
    try {
      const result = await invoke<RemoteDirectoryResult>("list_remote_directory", {
        id: hostId,
        path,
        sessionId,
        offset,
        limit: 200,
      });
      if (requestId !== requestIdRef.current) return;
      switch (result.status) {
        case "listed":
          {
            const folders = result.entries
            .filter((entry) => entry.kind === "directory")
              .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
            setEntries((current) => append
              ? appendRemoteDirectoryEntries(current, folders)
              : folders);
            setNextOffset(result.nextOffset);
          }
          break;
        case "authentication_rejected":
          if (append) setLoadMoreError("服务器拒绝了当前认证方式");
          else {
            setEntries([]);
            setNextOffset(null);
            setError("服务器拒绝了当前认证方式");
          }
          break;
        case "path_not_allowed":
          if (append) setLoadMoreError("远程路径超出了允许范围");
          else {
            setEntries([]);
            setNextOffset(null);
            setError("远程路径超出了允许范围");
          }
          break;
        case "invalid_pagination":
          if (append) setLoadMoreError("远程目录分页参数无效");
          else {
            setEntries([]);
            setNextOffset(null);
            setError("远程目录分页参数无效");
          }
          break;
        case "host_key_confirmation_required":
          if (append) setLoadMoreError("需要先确认服务器主机密钥");
          else {
            setEntries([]);
            setNextOffset(null);
            setError("需要先确认服务器主机密钥");
          }
          onHostKeyRequired(result);
          break;
        case "host_key_changed":
          if (append) setLoadMoreError("服务器主机密钥已变化，目录读取已阻止");
          else {
            setEntries([]);
            setNextOffset(null);
            setError("服务器主机密钥已变化，目录读取已阻止");
          }
          onHostKeyRequired(result);
          break;
      }
    } catch (reason) {
      if (requestId === requestIdRef.current) {
        if (append) setLoadMoreError(`读取目录失败：${String(reason)}`);
        else {
          setEntries([]);
          setNextOffset(null);
          setError(`读取目录失败：${String(reason)}`);
        }
      }
    } finally {
      if (requestId === requestIdRef.current) {
        if (append) setLoadingMore(false);
        else {
          setLoading(false);
          setHasAttempted(true);
        }
      }
    }
  }, [hostId, onHostKeyRequired, path, sessionId]);

  useEffect(() => () => { requestIdRef.current += 1; }, []);

  useEffect(() => {
    if (!isExpanded || hasAttempted || loading) return;
    const timeoutId = window.setTimeout(() => { void loadDirectory(); }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [hasAttempted, isExpanded, loadDirectory, loading]);

  useEffect(() => {
    if (previousReloadKeyRef.current === reloadKey) return;
    previousReloadKeyRef.current = reloadKey;
    if (!isExpanded || !hasAttempted) return;
    const timeoutId = window.setTimeout(() => { void loadDirectory(); }, 0);
    return () => window.clearTimeout(timeoutId);
  }, [hasAttempted, isExpanded, loadDirectory, reloadKey]);

  const toggleExpanded = () => {
    const nextExpanded = !isExpanded;
    setExpanded(nextExpanded);
    if (followsCurrentPath) setCollapsedForPath(nextExpanded ? null : currentPath);
    if (nextExpanded && !hasAttempted && !loading) void loadDirectory();
  };

  return (
    <>
      <div className={`remote-directory-tree-row${currentPath === path ? " selected" : ""}`}>
        {hasNoSubdirectories
          ? <span className="remote-directory-tree-toggle-placeholder" aria-hidden="true" />
          : <button
              type="button"
              className="remote-directory-tree-toggle"
              aria-label={`${isExpanded ? t("折叠") : t("展开")} ${name}`}
              aria-expanded={isExpanded}
              onClick={toggleExpanded}
            >
              {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>}
        <button
          type="button"
          className="remote-directory-tree-label"
          aria-current={currentPath === path ? "location" : undefined}
          onClick={() => onOpenPath(path)}
        >
          <FileEntryIcon name={name} kind="directory" />
          <span>{name}</span>
        </button>
      </div>
      {isExpanded && (
        <div className="remote-directory-tree-children">
          {loading && <div className="remote-directory-tree-note" role="status">{t("正在读取…")}</div>}
          {!loading && error && (
            <div className="remote-directory-tree-error" role="alert">
              <span>{t(error)}</span>
              <button type="button" onClick={() => void loadDirectory()}>{t("重试")}</button>
            </div>
          )}
          {!loading && !error && entries.map((entry) => (
            <DirectoryBranch
              key={entry.path}
              hostId={hostId}
              sessionId={sessionId}
              path={entry.path}
              name={entry.name}
              currentPath={currentPath}
              connectionContextVersion={connectionContextVersion}
              reloadKey={reloadKey}
              onOpenPath={onOpenPath}
              onHostKeyRequired={onHostKeyRequired}
            />
          ))}
          {!loading && !error && loadMoreError && <div className="remote-directory-tree-error" role="alert">
            <span>{t(loadMoreError)}</span>
            <button type="button" onClick={() => nextOffset !== null && void loadDirectory(nextOffset, true)}>{t("重试")}</button>
          </div>}
          {!loading && !error && nextOffset !== null && <button
            type="button"
            className="remote-directory-tree-load-more"
            disabled={loadingMore}
            onClick={() => void loadDirectory(nextOffset, true)}
          >{loadingMore ? t("正在加载更多…") : t("加载更多")}</button>}
        </div>
      )}
    </>
  );
}

function appendRemoteDirectoryEntries(
  current: RemoteDirectoryEntry[],
  nextPage: RemoteDirectoryEntry[],
): RemoteDirectoryEntry[] {
  const entriesByPath = new Map(current.map((entry) => [entry.path, entry]));
  for (const entry of nextPage) entriesByPath.set(entry.path, entry);
  return [...entriesByPath.values()]
    .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
}
