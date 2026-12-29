// 与文件表格的固定行高一致，滚动时每跨过一组才移动渲染范围
export const remoteDirectoryRowHeight = 32;
const scrollStepRows = 4;

export function remoteScrollAnchor(scrollTop: number) {
  const step = remoteDirectoryRowHeight * scrollStepRows;
  return Math.floor(Math.max(0, scrollTop) / step) * scrollStepRows;
}

export function remoteDirectoryWindow(count: number, anchor: number, viewportHeight: number) {
  if (count <= 40) return { start: 0, end: count };
  const visible = Math.ceil(viewportHeight / remoteDirectoryRowHeight);
  // 向下预留下一组和缓冲行，列表缩短时把锚点限制在最后一屏
  const first = Math.max(0, Math.min(anchor, count - visible));
  return {
    start: Math.max(0, first - 8),
    end: Math.min(count, first + visible + scrollStepRows + 6),
  };
}

export function findRemoteDirectoryRowButton(scroll: HTMLDivElement | null, index: number) {
  return scroll?.querySelector<HTMLButtonElement>(`button[data-remote-row-index="${index}"]`);
}

/** 从服务器返回的绝对路径截取各级目录，保留原始分隔符和文件名 */
export function remotePathSegments(path: string) {
  if (!path.startsWith("/")) return [];
  const segments = [{ label: "/", path: "/" }];
  for (const match of path.matchAll(/[^/]+/g)) {
    const label = match[0];
    segments.push({ label, path: path.slice(0, match.index + label.length) });
  }
  return segments;
}

/** SFTP 的模式可能包含文件类型，排序和显示只取权限位 */
export function remotePermissionBits(mode: number | null) {
  return mode === null ? null : mode & 0o7777;
}

export function formatRemotePermissions(mode: number | null): string {
  const bits = remotePermissionBits(mode);
  if (bits === null) return "—";
  return [6, 3, 0].map((shift) => {
    const group = bits >> shift;
    const special = shift === 6 ? 0o4000 : shift === 3 ? 0o2000 : 0o1000;
    const flag = shift === 0 ? "t" : "s";
    const execute = bits & special ? (group & 1 ? flag : flag.toUpperCase()) : (group & 1 ? "x" : "-");
    return (group & 4 ? "r" : "-") + (group & 2 ? "w" : "-") + execute;
  }).join("");
}
