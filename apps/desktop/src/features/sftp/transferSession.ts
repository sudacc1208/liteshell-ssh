import type { SessionStatus } from "../connections/connection.ts";
import { canRetryFileTransfer, type QueuedFileTransfer } from "./transferTypes.ts";

export type TransferSession = {
  clientKey: string;
  host: { id: string; name: string };
  sessionId: string;
  status: SessionStatus;
};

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
