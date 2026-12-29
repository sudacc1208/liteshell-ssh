export type FileTransferDirection = "upload" | "download" | "remote_copy";
export type FileTransferStatus = "queued" | "running" | "pausing" | "paused" | "cancelling" | "completed" | "cancelled" | "failed";

export type FileTransferRequest = {
  transferId: string;
  resumeId?: string;
  connectionId: string;
  sessionId: string;
  direction: FileTransferDirection;
  localPath?: string;
  sourceRemotePath?: string;
  remotePath: string;
  overwrite: boolean;
};

export type FileTransferResult =
  | { status: "completed"; warning?: string }
  | { status: "paused"; resumeId: string; persisted: boolean; transferredBytes: number; totalBytes: number; error: string | null }
  | { status: "failed"; error: string }
  | { status: "cancelled"; warning?: string }
  | { status: "authentication_rejected" }
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string }
  | { status: "destination_exists"; path: string };

export type FileTransferStreamMessage = {
  type: "progress";
  transferredBytes: number;
  totalBytes: number | null;
};

export type FileTransferQueueItem = {
  id: string;
  direction: FileTransferDirection;
  hostName: string;
  fileName: string;
  status: FileTransferStatus;
  transferredBytes: number;
  totalBytes: number | null;
  speedBytesPerSecond?: number | null;
  waitingForData?: boolean;
  verifying?: boolean;
  error: string;
  retryable?: boolean;
  persisted?: boolean;
  interrupted?: boolean;
};

export type QueuedFileTransfer = FileTransferQueueItem & {
  sessionKey?: string;
  request: FileTransferRequest;
  confirmOverwriteOnConflict?: boolean;
};

export function canRetryFileTransfer(status: FileTransferStatus, retryable = true, retryPending = false): boolean {
  return (status === "failed" || status === "paused") && retryable && !retryPending;
}

export function canCancelFileTransfer(status: FileTransferStatus): boolean {
  return status === "queued" || status === "running" || status === "paused";
}

export function canPauseFileTransfer(item: FileTransferQueueItem): boolean {
  return item.direction !== "remote_copy" && item.status === "running" && !item.verifying
    && item.totalBytes !== null && item.transferredBytes > 0 && item.transferredBytes < item.totalBytes;
}

export function isFinishedFileTransfer(status: FileTransferStatus): boolean {
  return status === "completed" || status === "cancelled" || status === "failed";
}

/** 只有 Core 已写入本机的暂停任务能随标签或应用关闭，仍不能从队列清除 */
export function isSavedFileResume(item: QueuedFileTransfer): boolean {
  return item.status === "paused" && item.persisted === true && Boolean(item.request.resumeId);
}

export function transferBlocksClose(item: QueuedFileTransfer): boolean {
  return !isFinishedFileTransfer(item.status) && !isSavedFileResume(item);
}

/** 完成状态优先于可能延迟或缺失的最后一次进度消息。 */
export function fileTransferProgress(item: Pick<FileTransferQueueItem, "status" | "totalBytes" | "transferredBytes">): number {
  if (item.status === "completed") return 100;
  if (item.totalBytes === null || !Number.isFinite(item.totalBytes) || item.totalBytes <= 0) return 0;
  if (!Number.isFinite(item.transferredBytes)) return 0;
  return Math.max(0, Math.min(100, item.transferredBytes / item.totalBytes * 100));
}

/** 查询归属于指定 SSH 会话且尚未结束的文件传输 */
export function pendingTransfersForSession(
  transfers: readonly QueuedFileTransfer[],
  sessionKey: string,
  connectionId: string,
): QueuedFileTransfer[] {
  return transfers.filter((item) =>
    (item.sessionKey === sessionKey || (!item.sessionKey && item.request.connectionId === connectionId))
    && transferBlocksClose(item));
}
