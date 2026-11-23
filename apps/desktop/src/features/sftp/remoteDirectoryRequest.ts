import type { RemoteDirectoryResult } from "./RemoteDirectoryPane";

export type RemoteDirectoryListing = Extract<RemoteDirectoryResult, { status: "listed" }>;

export type RemoteDirectoryRequestIdentity = {
  hostId: string | undefined;
  connectionKey: string | null;
  sessionId: string | null;
  connectionContextVersion: number;
  requestedPath: string;
  reloadKey: number;
  refreshVersion: number;
};

export function createRemoteDirectoryRequestKey(identity: RemoteDirectoryRequestIdentity): string {
  return JSON.stringify([
    identity.hostId,
    identity.connectionKey,
    identity.sessionId,
    identity.connectionContextVersion,
    identity.requestedPath,
    identity.reloadKey,
    identity.refreshVersion,
  ]);
}

export function createRemoteDirectoryCacheKey(
  hostId: string,
  sessionId: string,
  path: string,
  connectionContextVersion: number,
): string {
  return JSON.stringify([hostId, sessionId, path, connectionContextVersion]);
}

/** 使用首屏请求的路径续读目录游标 */
export function createRemoteDirectoryPageRequest(id: string, sessionId: string, requestedPath: string, offset = 0) {
  return { id, sessionId, path: requestedPath, offset, limit: 100 };
}

/** 只合并同一规范目录的分页条目 */
export function appendRemoteDirectoryPage(current: RemoteDirectoryListing, page: RemoteDirectoryListing): RemoteDirectoryListing | null {
  if (current.path !== page.path) return null;
  const entries = new Map(current.entries.map((entry) => [entry.path, entry]));
  for (const entry of page.entries) entries.set(entry.path, entry);
  return { ...page, entries: [...entries.values()] };
}
