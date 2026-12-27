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
