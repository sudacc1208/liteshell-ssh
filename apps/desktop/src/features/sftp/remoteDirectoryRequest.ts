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
