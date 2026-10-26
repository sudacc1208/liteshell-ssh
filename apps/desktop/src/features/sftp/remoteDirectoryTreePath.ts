/** 判断目录是否位于当前远程路径上 */
export function isRemoteDirectoryBranchOnPath(branchPath: string, currentPath: string): boolean {
  const branch = trimTrailingSlashes(branchPath);
  const current = trimTrailingSlashes(currentPath);

  if (!branch.startsWith("/") || !current.startsWith("/")) return false;
  return branch === "/" || current === branch || current.startsWith(`${branch}/`);
}

function trimTrailingSlashes(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}
