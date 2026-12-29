// 仅用于展示，传给文件操作和断点校验的原路径需保留 Windows 扩展前缀
export function formatLocalPathForDisplay(path: string): string {
  const extendedUncPrefix = "\\\\?\\UNC\\";
  if (path.toUpperCase().startsWith(extendedUncPrefix)) return `\\\\${path.slice(extendedUncPrefix.length)}`;
  const extendedPathPrefix = "\\\\?\\";
  return path.startsWith(extendedPathPrefix) ? path.slice(extendedPathPrefix.length) : path;
}
