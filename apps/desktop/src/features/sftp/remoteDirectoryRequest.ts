export type RemoteDirectoryRequestIdentity = {
  hostId: string | undefined;
  connectionKey: string | null;
  sessionId: string | null;
  requestedPath: string;
  reloadKey: number;
  refreshVersion: number;
};

export function createRemoteDirectoryRequestKey(identity: RemoteDirectoryRequestIdentity): string {
  return JSON.stringify([
    identity.hostId,
    identity.connectionKey,
    identity.sessionId,
    identity.requestedPath,
    identity.reloadKey,
    identity.refreshVersion,
  ]);
}
