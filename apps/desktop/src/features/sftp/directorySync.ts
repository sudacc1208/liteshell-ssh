import type { RemoteDirectoryEntry } from "./RemoteDirectoryPane";

export type LocalEntryKind = "directory" | "file" | "symlink" | "other";
export type LocalDirectoryEntry = {
  name: string;
  path: string;
  kind: LocalEntryKind;
  size: number | null;
  modifiedAt: number | null;
};
export type ComparisonStatus = "local_only" | "remote_only" | "changed" | "same" | "uncertain" | "conflict" | "unsupported";
export type DirectorySyncRow = {
  relativePath: string;
  local?: LocalDirectoryEntry;
  remote?: RemoteDirectoryEntry;
  status: ComparisonStatus;
  detail: string;
};
export type SyncDirection = "upload" | "download";

/** 比较本机与远程目录项的路径和元数据 */
export function compareDirectoryTrees(
  localEntries: Map<string, LocalDirectoryEntry>,
  remoteEntries: Map<string, RemoteDirectoryEntry>,
): DirectorySyncRow[] {
  const allPaths = new Set([...localEntries.keys(), ...remoteEntries.keys()]);
  const rows = [...allPaths].sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }))
    .map((relativePath): DirectorySyncRow => {
      const local = localEntries.get(relativePath);
      const remote = remoteEntries.get(relativePath);
      const result = compareEntry(local, remote);
      return { relativePath, local, remote, status: result.status, detail: result.detail };
    });

  const caseInsensitivePaths = new Map<string, string[]>();
  for (const relativePath of [...localEntries.keys(), ...remoteEntries.keys()]) {
    const key = relativePath.toLowerCase();
    const paths = caseInsensitivePaths.get(key) ?? [];
    if (!paths.includes(relativePath)) paths.push(relativePath);
    caseInsensitivePaths.set(key, paths);
  }
  const collisionPaths = new Set([...caseInsensitivePaths.values()].filter((paths) => paths.length > 1).flat());
  const rowByPath = new Map(rows.map((row) => [row.relativePath, row]));

  for (const row of rows) {
    if (collisionPaths.has(row.relativePath)) {
      row.status = "conflict";
      row.detail = "路径仅大小写不同，Windows 无法安全区分";
    } else if (row.remote && !isWindowsCompatibleRelativePath(row.relativePath)) {
      row.status = "conflict";
      row.detail = "远程名称不能安全保存到 Windows 文件夹";
    }

    const parentSegments = row.relativePath.split("/");
    parentSegments.pop();
    for (let length = 1; length <= parentSegments.length; length += 1) {
      const parent = rowByPath.get(parentSegments.slice(0, length).join("/"));
      if (parent?.status === "conflict" || parent?.status === "unsupported") {
        row.status = "conflict";
        row.detail = "上级路径存在冲突";
        break;
      }
    }
  }
  return rows;
}

/** 判断比较结果是否可以安全传输 */
export function canSync(row: DirectorySyncRow): boolean {
  return row.status === "local_only" || row.status === "remote_only" || row.status === "changed" || row.status === "uncertain";
}

/** 按方向筛出用户勾选且可以传输的项目 */
export function selectedRows(rows: DirectorySyncRow[] | null, checkedPaths: Set<string>, direction: SyncDirection): DirectorySyncRow[] {
  if (!rows) return [];
  return rows.filter((row) => checkedPaths.has(row.relativePath)
    && (direction === "upload" ? Boolean(row.local && (row.status === "local_only" || row.status === "changed" || row.status === "uncertain"))
      : Boolean(row.remote && (row.status === "remote_only" || row.status === "changed" || row.status === "uncertain"))));
}

/** 收集所选文件和目录需要预先创建的目标目录 */
export function collectDirectoriesToCreate(
  plan: DirectorySyncRow[],
  rows: DirectorySyncRow[],
  direction: SyncDirection,
): string[] {
  const rowsByPath = new Map(rows.map((row) => [row.relativePath, row]));
  const required = new Set<string>();
  for (const row of plan) {
    const parts = row.relativePath.split("/");
    const shouldCreateSelf = (direction === "upload" ? row.local?.kind : row.remote?.kind) === "directory";
    const limit = shouldCreateSelf ? parts.length : parts.length - 1;
    for (let length = 1; length <= limit; length += 1) {
      const path = parts.slice(0, length).join("/");
      const ancestor = rowsByPath.get(path);
      const sourceKind = direction === "upload" ? ancestor?.local?.kind : ancestor?.remote?.kind;
      const targetKind = direction === "upload" ? ancestor?.remote?.kind : ancestor?.local?.kind;
      if (sourceKind === "directory" && targetKind !== "directory") required.add(path);
    }
  }
  return [...required].sort((left, right) => pathDepth(left) - pathDepth(right) || left.localeCompare(right));
}

/** 创建同步目录，并在成功或部分创建后刷新远程文件区 */
export async function createDirectoriesWithCancellation(
  relativePaths: readonly string[],
  isCancelled: () => boolean,
  createDirectory: (relativePath: string) => Promise<boolean>,
  onRemoteDirectoryChanged: () => void,
): Promise<boolean> {
  let createdDirectory = false;
  let completed = false;
  try {
    for (const relativePath of relativePaths) {
      if (isCancelled()) return false;
      createdDirectory = await createDirectory(relativePath) || createdDirectory;
    }
    completed = !isCancelled();
    return completed;
  } finally {
    if (createdDirectory || (completed && relativePaths.length > 0)) {
      onRemoteDirectoryChanged();
    }
  }
}

/** 检查远程相对路径能否安全映射到 Windows */
export function isWindowsCompatibleRelativePath(relativePath: string): boolean {
  const forbiddenCharacters = new Set(["<", ">", ":", '"', "/", "\\", "|", "?", "*"]);
  return relativePath.split("/").every((component) => {
    if (!component || component.endsWith(" ") || component.endsWith(".")
      || [...component].some((character) => character.charCodeAt(0) < 32 || forbiddenCharacters.has(character))) return false;
    const deviceName = component.split(".")[0]?.toUpperCase() ?? component.toUpperCase();
    return !/^(CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])$/.test(deviceName);
  });
}

/** 拼接远程 POSIX 路径 */
export function joinRemotePath(directory: string, name: string): string {
  return directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
}

/** 使用本机目录的分隔符拼接相对路径 */
export function joinLocalPath(directory: string, relativePath: string): string {
  const separator = directory.includes("\\") ? "\\" : "/";
  const parts = relativePath.split("/");
  return parts.reduce((path, part) => path.endsWith(separator) ? path + part : path + separator + part, directory);
}

function compareEntry(local?: LocalDirectoryEntry, remote?: RemoteDirectoryEntry): Pick<DirectorySyncRow, "status" | "detail"> {
  if (local && !remote) {
    if (local.kind === "directory" || local.kind === "file") return { status: "local_only", detail: "" };
    return { status: "unsupported", detail: "不传输符号链接或特殊文件" };
  }
  if (remote && !local) {
    if (remote.kind === "directory" || remote.kind === "file") return { status: "remote_only", detail: "" };
    return { status: "unsupported", detail: "不传输符号链接或特殊文件" };
  }
  if (!local || !remote) return { status: "unsupported", detail: "" };
  if (local.kind !== remote.kind) return { status: "conflict", detail: "两侧项目类型不同" };
  if (local.kind === "directory") return { status: "same", detail: "" };
  if (local.kind !== "file") return { status: "unsupported", detail: "不传输符号链接或特殊文件" };
  if (local.size !== null && remote.size !== null && local.size !== remote.size) {
    return { status: "changed", detail: "文件大小不同" };
  }
  if (local.size === null || remote.size === null || local.modifiedAt === null || remote.modifiedAt === null) {
    return { status: "uncertain", detail: "缺少大小或修改时间" };
  }
  if (local.size === remote.size && local.modifiedAt === remote.modifiedAt) return { status: "same", detail: "" };
  return { status: "changed", detail: "修改时间不同" };
}

function pathDepth(path: string): number {
  return path.split("/").length;
}
