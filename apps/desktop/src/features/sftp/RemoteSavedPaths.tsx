import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Bookmark, FolderOpen, X } from "lucide-react";
import { useLocaleText } from "../../lib/localization";

type SavedRemotePath = { connectionId: string; path: string };
const savedRemotePathsStorageKey = "termarc.sftp.saved-paths.v1";
const maximumSavedRemotePathsPerHost = 30;
const maximumSavedRemotePathsTotal = 500;

type Props = {
  hostId: string;
  currentPath: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenPath: (path: string) => void;
  tableRegionRef: RefObject<HTMLDivElement | null>;
};

/** 当前服务器的常用目录，菜单通过应用层渲染以避开文件面板的滚动裁切 */
export function RemoteSavedPaths({ hostId, currentPath, open, onOpenChange, onOpenPath, tableRegionRef }: Props) {
  const t = useLocaleText();
  const [savedRemotePaths, setSavedRemotePaths] = useState<SavedRemotePath[]>(readSavedRemotePaths);
  const [savedRemotePathsError, setSavedRemotePathsError] = useState("");
  const savedRemotePathsTriggerRef = useRef<HTMLButtonElement>(null);
  const savedRemotePathsMenuRef = useRef<HTMLDivElement>(null);
  const hostSavedRemotePaths = savedRemotePaths.filter((item) => item.connectionId === hostId);
  const currentRemotePathIsSaved = hostSavedRemotePaths.some((item) => item.path === currentPath);
  const layer = open ? document.querySelector(".app-shell") ?? document.body : null;

  useLayoutEffect(() => {
    const trigger = savedRemotePathsTriggerRef.current;
    const menu = savedRemotePathsMenuRef.current;
    if (!open || !trigger || !menu) return;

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
      if (!isInsideMenu(event.target)) onOpenChange(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || !isInsideMenu(event.target)) return;
      event.preventDefault();
      onOpenChange(false);
      (trigger.disabled ? tableRegionRef.current : trigger)?.focus({ preventScroll: true });
    };
    const repositionOnScroll = (event: Event) => {
      if (event.target instanceof Node && event.target.contains(trigger)) positionMenu();
    };
    const resizeObserver = new ResizeObserver(() => {
      if (trigger.getClientRects().length === 0) onOpenChange(false);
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
  }, [open, onOpenChange, tableRegionRef]);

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
      onOpenChange(false);
      tableRegionRef.current?.focus({ preventScroll: true });
    }
  };

  const toggleMenu = () => {
    // 其他服务器标签可能已更新本机收藏，打开时取最新列表
    if (!open) setSavedRemotePaths(readSavedRemotePaths());
    setSavedRemotePathsError("");
    onOpenChange(!open);
  };

  const choosePath = (path: string) => {
    onOpenChange(false);
    tableRegionRef.current?.focus({ preventScroll: true });
    onOpenPath(path);
  };

  return (
    <div className="remote-directory-saved-paths">
      <button ref={savedRemotePathsTriggerRef} type="button"
        className={`remote-directory-button remote-directory-saved-paths-trigger${currentRemotePathIsSaved ? " is-saved" : ""}`}
        aria-label={t("常用目录")} aria-expanded={open} aria-haspopup="dialog"
        data-tooltip={!open ? t("常用目录") : undefined} disabled={!currentPath && hostSavedRemotePaths.length === 0} onClick={toggleMenu}>
        <Bookmark size={16} fill={currentRemotePathIsSaved ? "currentColor" : "none"} />
      </button>
      {layer && createPortal(
        <div ref={savedRemotePathsMenuRef} className="remote-directory-saved-paths-menu" role="dialog" aria-label={t("常用目录")}>
          <div className="remote-directory-saved-paths-heading">
            <strong>{t("常用目录")}</strong><span>{hostSavedRemotePaths.length}/{maximumSavedRemotePathsPerHost}</span>
          </div>
          <button type="button" className="remote-directory-saved-path-current" onClick={toggleCurrentRemotePathSaved} disabled={!currentPath}>
            <Bookmark size={14} fill={currentRemotePathIsSaved ? "currentColor" : "none"} />
            {t(currentRemotePathIsSaved ? "取消收藏当前目录" : "收藏当前目录")}
          </button>
          {savedRemotePathsError && <p className="remote-directory-saved-paths-error" role="alert">{t(savedRemotePathsError)}</p>}
          {hostSavedRemotePaths.length > 0 && <div className="remote-directory-saved-paths-list">
            {hostSavedRemotePaths.map(({ path }) => <div className="remote-directory-saved-path-row" key={path}>
              <button type="button" className="remote-directory-saved-path-open" title={path} onClick={() => choosePath(path)}>
                <FolderOpen size={14} aria-hidden="true" /><span>{path}</span>
              </button>
              <button type="button" className="remote-directory-saved-path-remove" aria-label={t("删除常用目录")}
                data-tooltip={t("删除常用目录")} onClick={(event) => removeSavedRemotePath(path, event.currentTarget)}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>)}
          </div>}
        </div>, layer)}
    </div>
  );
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
