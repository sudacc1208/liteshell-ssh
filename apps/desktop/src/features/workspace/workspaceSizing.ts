const workspaceSidebarWidthStorageKey = "termarc.workspace-sidebar-width.v1";
export const minWorkspaceSidebarWidth = 220;
const maxWorkspaceSidebarWidth = 420;
export const minFileShare = 24;
export const maxFileShare = 55;

// 保留主工作区至少 300 像素，超窄窗口使用固定的紧凑侧栏
export function sidebarSize(stored: number | null, viewport: number) {
  const max = Math.max(minWorkspaceSidebarWidth, Math.min(maxWorkspaceSidebarWidth, viewport - 300));
  const compact = viewport <= 520;
  const width = compact ? 58 : Math.min(stored ?? (viewport <= 760 ? 222 : 300), max);
  return { width, max, compact };
}

export function clampSplit(value: number, min: number, max: number) {
  return Math.round(Math.max(min, Math.min(max, value)));
}

export function readWorkspaceSidebarWidth() {
  try {
    const stored = window.localStorage.getItem(workspaceSidebarWidthStorageKey);
    if (stored === null) return null;
    const width = Number(stored);
    return Number.isFinite(width)
      ? clampSplit(width, minWorkspaceSidebarWidth, maxWorkspaceSidebarWidth)
      : null;
  } catch {
    return null;
  }
}

export function persistWorkspaceSidebarWidth(width: number | null) {
  try {
    if (width === null) window.localStorage.removeItem(workspaceSidebarWidthStorageKey);
    else window.localStorage.setItem(workspaceSidebarWidthStorageKey, String(width));
  } catch {
    // 浏览器存储不可用时保留本次运行的宽度
  }
}
