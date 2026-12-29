import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { UtilityPane } from "../terminal/UtilityTabs";
import { readWorkspaceSidebarWidth, persistWorkspaceSidebarWidth } from "./workspaceSizing";

const compactWorkspaceQuery = "(width < 1160px)";
type WorkspacePaneKey = "files" | "transfers" | "forwards" | "logs";
type WorkspaceLayoutPreferences = {
  filePaneSharePercent: number;
  terminalExpanded: boolean;
  monitorOpen: boolean;
  activePane: WorkspacePaneKey;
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
  monitorOpen: true,
  activePane: "files",
};

/** 合并已保存的布局与读取期间的用户修改，窄窗口的监控开关只在当前窗口生效 */
export function useWorkspaceLayout() {
  const [storedWorkspaceLayout, setStoredWorkspaceLayout] = useState<WorkspaceLayoutPreferences | null>(null);
  const [workspaceLayoutEdits, setWorkspaceLayoutEdits] = useState<Partial<WorkspaceLayoutPreferences>>({});
  const workspaceLayout = useMemo(() => ({
    ...defaultWorkspaceLayoutPreferences,
    ...storedWorkspaceLayout,
    ...workspaceLayoutEdits,
  }), [storedWorkspaceLayout, workspaceLayoutEdits]);
  const { filePaneSharePercent: fileShare, terminalExpanded, monitorOpen } = workspaceLayout;
  const defaultActivePane = workspacePaneLabels[workspaceLayout.activePane];
  const [compactWorkspace, setCompactWorkspace] = useState(() => window.matchMedia(compactWorkspaceQuery).matches);
  const [compactMonitorOpen, setCompactMonitorOpen] = useState(false);
  const [workspaceSidebarWidth, setWorkspaceSidebarWidth] = useState<number | null>(readWorkspaceSidebarWidth);
  const [workspaceLayoutError, setWorkspaceLayoutError] = useState("");
  const workspaceLayoutSaveQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    const query = window.matchMedia(compactWorkspaceQuery);
    const sync = () => {
      setCompactWorkspace(query.matches);
      if (!query.matches) setCompactMonitorOpen(false);
    };
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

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

  const saveSidebarWidth = (width: number | null) => {
    setWorkspaceSidebarWidth(width);
    persistWorkspaceSidebarWidth(width);
  };

  const restoreLayout = () => {
    saveSidebarWidth(null);
    setWorkspaceLayoutEdits({ ...defaultWorkspaceLayoutPreferences });
    setStoredWorkspaceLayout((current) => current ?? defaultWorkspaceLayoutPreferences);
    setCompactMonitorOpen(false);
  };

  const setMonitorDetailsOpen = (open: boolean) => {
    if (compactWorkspace) setCompactMonitorOpen(open);
    else setWorkspaceLayoutEdits(current => current.monitorOpen === open ? current : { ...current, monitorOpen: open });
  };

  return {
    fileShare, terminalExpanded, defaultActivePane, workspaceLayoutError, restoreLayout,
    workspaceSidebarWidth, saveSidebarWidth, setMonitorDetailsOpen,
    monitorVisible: compactWorkspace ? compactMonitorOpen : monitorOpen,
    setTerminalExpanded: (expanded: boolean) => setWorkspaceLayoutEdits(current => ({ ...current, terminalExpanded: expanded })),
    setFileShare: (share: number) => setWorkspaceLayoutEdits(current => ({ ...current, filePaneSharePercent: share })),
  };
}
