import type { SessionStatus } from "../connections/connection.ts";
import { canRetryFileTransfer, isSavedFileResume, type QueuedFileTransfer } from "./transferTypes.ts";

export type TransferSession = {
  clientKey: string;
  host: { id: string; name: string };
  sessionId: string;
  status: SessionStatus;
};

type SavedTransfer = {
  resumeId: string;
  connectionId: string;
  interrupted?: boolean;
  direction: "upload" | "download";
  localPath: string;
  remotePath: string;
  transferredBytes: number;
  totalBytes: number;
};

export type FileResumeList = {
  items: SavedTransfer[];
  unavailableCount: number;
};

/** 从本机记录建立暂停行，SSH 会话和覆盖许可都要等用户手动继续后重新取得 */
export function restorePausedTransfers(
  session: TransferSession,
  records: readonly SavedTransfer[],
  ignored: ReadonlySet<string>,
): QueuedFileTransfer[] {
  const seen = new Set(ignored);
  const restored: QueuedFileTransfer[] = [];
  for (const record of records) {
    const { resumeId, connectionId, direction, localPath, remotePath, transferredBytes, totalBytes } = record;
    if (connectionId !== session.host.id || !resumeId || seen.has(resumeId)) continue;
    seen.add(resumeId);
    const id = crypto.randomUUID();
    const name = direction === "upload" ? localPath.split(/[\\/]/).at(-1) : remotePath.split("/").at(-1);
    restored.push({
      id, direction, sessionKey: session.clientKey, hostName: session.host.name, fileName: name || remotePath,
      status: "paused", persisted: true, interrupted: record.interrupted === true, transferredBytes, totalBytes, error: "",
      request: { transferId: id, resumeId, connectionId, sessionId: "", direction, localPath, remotePath, overwrite: false },
    });
  }
  return restored;
}

/** 关闭标签时交给同一主机的另一个标签，最后一个标签关闭后只保留本机记录 */
export function releasePausedTransfers(
  transfers: readonly QueuedFileTransfer[],
  clientKey: string,
  remaining: readonly TransferSession[],
): QueuedFileTransfer[] {
  return transfers.flatMap((task) => {
    if (task.sessionKey !== clientKey || !isSavedFileResume(task)) return [task];
    const owner = remaining.find((session) => session.host.id === task.request.connectionId);
    if (!owner) return [];
    return [{
      ...task, sessionKey: owner.clientKey, hostName: owner.host.name,
      request: { ...task.request, sessionId: "", overwrite: false },
    }];
  });
}

export function connectedSession(task: QueuedFileTransfer, sessions: readonly TransferSession[]) {
  return sessions.find((session) =>
    session.clientKey === task.sessionKey && session.host.id === task.request.connectionId
    && session.status === "connected" && session.sessionId);
}

/** 等待期间可能断线或重连，入队时的 SSH 会话必须仍然有效 */
export function isTransferSessionCurrent(task: QueuedFileTransfer, sessions: readonly TransferSession[]): boolean {
  return connectedSession(task, sessions)?.sessionId === task.request.sessionId;
}

/** 只有手动重试才允许重新绑定到原标签的新会话，旧的覆盖确认不随之转移 */
export function prepareTransferRetry(
  task: QueuedFileTransfer,
  sessions: readonly TransferSession[],
): QueuedFileTransfer | null {
  if (!canRetryFileTransfer(task.status, task.retryable)) return null;
  const resuming = task.status === "paused";
  if (resuming && !task.request.resumeId) return null;
  const session = connectedSession(task, sessions);
  if (!session) return null;
  return {
    ...task,
    status: "queued",
    interrupted: false,
    transferredBytes: resuming ? task.transferredBytes : 0,
    totalBytes: resuming ? task.totalBytes : null,
    waitingForData: false,
    speedBytesPerSecond: null,
    error: "",
    confirmOverwriteOnConflict: resuming || task.request.overwrite || task.confirmOverwriteOnConflict,
    request: { ...task.request, transferId: crypto.randomUUID(), sessionId: session.sessionId, overwrite: false },
  };
}

/** 目标冲突只有在当前尝试尚未允许覆盖时才能发起一次确认 */
export function canConfirmOverwrite(task: QueuedFileTransfer): boolean {
  return !task.request.overwrite && (task.direction === "remote_copy" || task.confirmOverwriteOnConflict === true);
}
