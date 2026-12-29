import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { useMessageDialogs } from "../../components/messageDialogContext";
import type { ServerOperationLogInput, SftpHostKeyEvent } from "./RemoteDirectoryPane";
import { transferErrorText, transferFailureNotice, type TransferNoticeInput } from "./transferNotices";
import {
  canConfirmOverwrite, connectedSession, isTransferSessionCurrent, prepareTransferRetry,
  releasePausedTransfers, restorePausedTransfers, type FileResumeList, type TransferSession,
} from "./transferSession";
import {
  canCancelFileTransfer, canPauseFileTransfer, canRetryFileTransfer, isFinishedFileTransfer,
  type FileTransferDirection, type FileTransferResult, type FileTransferStreamMessage, type QueuedFileTransfer,
} from "./transferTypes";

type TransferOptions = {
  sessions: RefObject<readonly TransferSession[]>;
  t: (text: string) => string;
  notifyToast: (notice: TransferNoticeInput) => void;
  dismissFailures: (ids: string[]) => void;
  onOperation: (hostId: string, entry: ServerOperationLogInput) => void;
  onEnqueue: (sessionKey: string) => void;
  onRemoteChange: (hostIds: ReadonlySet<string>) => void;
  onHostKeyRequired: (task: QueuedFileTransfer, event: SftpHostKeyEvent) => void;
  removeHostKeyPrompt: (id: string) => void;
};

type TransferSelection = {
  localPath?: string;
  sourceRemotePath?: string;
  remotePath: string;
  fileName: string;
  overwrite: boolean;
};

const expiredSession = "原连接已断开，已停止本次传输。";
const progressIdleMs = 3000;

/** 按入队顺序调度跨标签传输，进度、取消和重试始终对应当前一次请求 */
export function useFileTransfers({
  sessions, t, notifyToast, dismissFailures, onOperation, onEnqueue, onRemoteChange, onHostKeyRequired, removeHostKeyPrompt,
}: TransferOptions) {
  const { confirm } = useMessageDialogs();
  const [fileTransfers, setFileTransfers] = useState<QueuedFileTransfer[]>([]);
  const fileTransfersRef = useRef(fileTransfers);
  const waiting = useRef<string[]>([]);
  const running = useRef(false);
  const pausedFor = useRef<string | null>(null);
  const active = useRef<QueuedFileTransfer | null>(null);
  const resumeLoads = useRef(new Map<string, Set<string>>());

  const publish = useCallback((items: QueuedFileTransfer[]) => {
    fileTransfersRef.current = items;
    setFileTransfers(items);
  }, []);

  const loadFileResumes = useCallback(async (connectionId: string) => {
    // 同主机只在打开首个标签时查询，不依赖连接状态，也不自动发起传输
    if (!isTauri() || sessions.current.filter((session) => session.host.id === connectionId).length !== 1) return;
    const ignored = new Set<string>();
    resumeLoads.current.set(connectionId, ignored);
    try {
      const result = await invoke<FileResumeList>("list_file_resumes", { connectionId });
      if (resumeLoads.current.get(connectionId) !== ignored) return;
      const owner = sessions.current.find((session) => session.host.id === connectionId);
      if (!owner) return;
      const restored = restorePausedTransfers(owner, result.items, ignored);
      if (restored.length) publish([...restored, ...fileTransfersRef.current]);
      if (result.unavailableCount > 0) {
        notifyToast({
          kind: "error", title: t("部分传输记录无法读取"),
          message: t("有 {count} 项暂停记录不可用，其余传输不受影响。").replace("{count}", String(result.unavailableCount)),
        });
      }
    } catch (error) {
      if (resumeLoads.current.get(connectionId) === ignored) {
        notifyToast({ kind: "error", title: t("读取暂停记录失败"), message: t(String(error)) });
      }
    } finally {
      if (resumeLoads.current.get(connectionId) === ignored) resumeLoads.current.delete(connectionId);
    }
  }, [notifyToast, publish, sessions, t]);

  function find(id: string) {
    return fileTransfersRef.current.find((item) => item.id === id);
  }

  function update(id: string, changes: Partial<QueuedFileTransfer>) {
    publish(fileTransfersRef.current.map((item) => item.id === id ? { ...item, ...changes } : item));
  }

  function record(task: QueuedFileTransfer, status: ServerOperationLogInput["status"]) {
    onOperation(task.request.connectionId, {
      operation: task.direction === "upload" ? "上传文件" : task.direction === "download" ? "下载文件" : "远程复制文件",
      detail: task.fileName,
      status,
    });
  }

  function park(task: QueuedFileTransfer, resumeId: string, progress: {
    transferredBytes: number; totalBytes: number | null; persisted?: boolean; error: string | null;
  }) {
    const { transferredBytes, totalBytes, persisted, error } = progress;
    // 列表查询期间新暂停的任务即使随后完成或放弃，也不能被旧响应重新添加
    resumeLoads.current.get(task.request.connectionId)?.add(resumeId);
    update(task.id, {
      status: "paused", transferredBytes, totalBytes, error: error ?? "", persisted: persisted === true, retryable: true,
      waitingForData: false, speedBytesPerSecond: null, verifying: false,
      request: { ...task.request, resumeId, overwrite: false },
    });
    if (error) {
      record(task, "failure");
      notifyToast({
        kind: "error", title: t("传输已暂停"),
        message: `${task.fileName} · ${t(transferErrorText(error, true))}`,
        failedTransfers: [{ id: task.id, fileName: task.fileName }],
      });
    }
  }

  function finish(task: QueuedFileTransfer, status: "completed" | "cancelled" | "failed", error = "", retryable = true) {
    update(task.id, {
      status, error, retryable, persisted: undefined, speedBytesPerSecond: null, waitingForData: false, verifying: false,
      request: { ...task.request, resumeId: undefined },
    });
    record(task, status === "completed" ? "success" : status === "failed" ? "failure" : "cancelled");
  }

  // 握手、会话校验和覆盖确认未通过时，Core 仍保留原断点
  function stopBeforeTransfer(task: QueuedFileTransfer, status: "cancelled" | "failed", error: string, retryable = true) {
    if (task.request.resumeId) {
      park(task, task.request.resumeId, { ...task, error: status === "cancelled" ? "" : error });
    } else {
      finish(task, status, error, retryable);
    }
  }

  function progressChannel(task: QueuedFileTransfer) {
    const channel = new Channel<FileTransferStreamMessage>();
    let bytes = 0;
    let sampledAt: number | null = null;
    let speed: number | null = null;
    function waitForData() {
      if (active.current !== task) return;
      speed = null;
      sampledAt = null;
      update(task.id, { speedBytesPerSecond: null, waitingForData: true });
    }
    let idleTimer = window.setTimeout(waitForData, progressIdleMs);
    channel.onmessage = (message) => {
      if (message.type !== "progress" || active.current !== task) return;
      window.clearTimeout(idleTimer);
      if (message.totalBytes === null || message.transferredBytes < message.totalBytes) {
        idleTimer = window.setTimeout(waitForData, progressIdleMs);
      }
      // 握手和停顿不计入速度，恢复数据后重新采样
      const now = performance.now();
      if (sampledAt === null) {
        sampledAt = now;
        bytes = message.transferredBytes;
      } else if (now - sampledAt >= 500) {
        const sample = Math.max(0, message.transferredBytes - bytes) * 1000 / (now - sampledAt);
        speed = speed === null ? sample : speed * 0.65 + sample * 0.35;
        sampledAt = now;
        bytes = message.transferredBytes;
      }
      update(task.id, {
        transferredBytes: message.transferredBytes,
        totalBytes: message.totalBytes,
        speedBytesPerSecond: speed,
        verifying: false,
        waitingForData: false,
      });
    };
    return { channel, stop: () => window.clearTimeout(idleTimer) };
  }

  function resumeAfterHostKey(id: string, resolution?: { status: "cancelled" | "failed"; error: string }) {
    if (pausedFor.current !== id) return;
    pausedFor.current = null;
    const task = find(id);
    if (resolution) {
      if (task) stopBeforeTransfer(task, resolution.status, resolution.error);
      removeHostKeyPrompt(id);
    } else if (task) {
      update(id, {
        error: "",
        request: { ...task.request, transferId: crypto.randomUUID(), overwrite: !task.request.resumeId && task.request.overwrite },
      });
      waiting.current.unshift(id);
    }
    // 批量取消时先让同一批等待项都移出队列
    window.setTimeout(() => void drainQueue(), 0);
  }

  async function runTransfer(task: QueuedFileTransfer) {
    if (!isTransferSessionCurrent(task, sessions.current)) {
      stopBeforeTransfer(task, "failed", expiredSession);
      return;
    }
    active.current = task;
    update(task.id, {
      status: "running", error: "", speedBytesPerSecond: null, waitingForData: false,
      verifying: Boolean(task.request.resumeId),
    });
    let result: FileTransferResult;
    const progress = progressChannel(task);
    try {
      result = await invoke<FileTransferResult>("transfer_remote_file", {
        request: task.request, progressChannel: progress.channel,
      });
    } finally {
      progress.stop();
      active.current = null;
    }
    switch (result.status) {
      case "completed":
      case "cancelled":
        finish(task, result.status, result.warning ?? "");
        if (result.warning) {
          notifyToast({ kind: "error", title: t("传输清理未完成"), message: t(result.warning) });
        }
        return;
      case "paused":
        park(task, result.resumeId, result);
        return;
      case "failed":
        // Core 仍保有进度时返回 paused，断点已失效时必须重新选择文件
        finish(task, "failed", result.error, !task.request.resumeId);
        return;
      case "authentication_rejected":
        stopBeforeTransfer(task, "failed", "SSH 服务器拒绝了此认证方式或凭据");
        return;
      case "destination_exists":
        if (!canConfirmOverwrite(task)) {
          stopBeforeTransfer(task, "failed", `目标文件已存在，请刷新目录并重新确认覆盖：${result.path}`, false);
          return;
        }
        if (!isTransferSessionCurrent(task, sessions.current)) {
          stopBeforeTransfer(task, "failed", expiredSession);
          return;
        }
        if (!(await confirm({
          title: t("确认覆盖"),
          message: `${t("目标文件已存在，确认覆盖吗？")}\n${JSON.stringify(result.path)}`,
          kind: "warning",
        }))) {
          stopBeforeTransfer(task, "cancelled", "已取消覆盖");
          return;
        }
        // 再次出队时还会检查会话，确认期间发生的重连不能沿用这次确认
        update(task.id, {
          status: "queued", error: "", speedBytesPerSecond: null,
          request: { ...task.request, transferId: crypto.randomUUID(), overwrite: true },
        });
        waiting.current.unshift(task.id);
        return;
      case "host_key_confirmation_required":
      case "host_key_changed":
        pausedFor.current = task.id;
        update(task.id, {
          status: "queued", speedBytesPerSecond: null,
          error: "等待确认服务器主机密钥",
        });
        onHostKeyRequired(task, result);
        return;
      default:
        stopBeforeTransfer(task, "failed", "服务器返回了未知的传输状态");
    }
  }

  async function drainQueue() {
    if (running.current || pausedFor.current) return;
    running.current = true;
    const changedHosts = new Set<string>();
    const failedIds = new Set<string>();
    let completed = 0;
    let cleanupWarning = false;
    let refreshTimer: number | undefined;
    function refresh() {
      window.clearTimeout(refreshTimer);
      if (!changedHosts.size) return;
      onRemoteChange(changedHosts);
      changedHosts.clear();
    }
    try {
      while (waiting.current.length > 0 && !pausedFor.current) {
        const id = waiting.current.shift()!;
        const task = find(id);
        if (task?.status !== "queued") continue;
        try {
          await runTransfer(task);
        } catch (error) {
          stopBeforeTransfer(task, "failed", String(error));
        }
        const row = find(id);
        const status = row?.status;
        if ((status === "completed" || status === "cancelled") && row?.error) cleanupWarning = true;
        if (status === "failed") failedIds.add(id);
        if (status === "completed") {
          completed++;
          if (task.direction !== "download") {
            // 合并同一批写入的目录刷新
            changedHosts.add(task.request.connectionId);
            window.clearTimeout(refreshTimer);
            refreshTimer = window.setTimeout(refresh, 250);
          }
        }
      }
    } finally {
      running.current = false;
      refresh();
    }
    // 同一批传输过程中也可以清除或重试，汇总时只保留仍然失败的任务
    const failed = fileTransfersRef.current
      .filter((task) => failedIds.has(task.id) && task.status === "failed")
      .map(({ id, fileName }) => ({ id, fileName }));
    if (failed.length) {
      notifyToast(transferFailureNotice(t, failed, completed));
    } else if (completed && !cleanupWarning && !pausedFor.current) {
      notifyToast({
        kind: "success",
        title: t("文件传输完成"),
        message: completed === 1 ? t("一个文件已传输完成") : t("{count} 个文件已传输完成").replace("{count}", String(completed)),
      });
    }
  }

  function enqueueFileTransfer(session: TransferSession, direction: FileTransferDirection, selection: TransferSelection) {
    if (!isTauri()) return;
    const current = sessions.current.find((item) => item.clientKey === session.clientKey);
    if (!current) return;
    if (current.status !== "connected" || current.sessionId !== session.sessionId || current.host.id !== session.host.id) {
      notifyToast({ kind: "error", title: t("文件传输失败"), message: t("终端会话已变化，请重新选择要传输的文件。") });
      return;
    }
    const id = crypto.randomUUID();
    const { fileName, ...paths } = selection;
    const task: QueuedFileTransfer = {
      id, sessionKey: session.clientKey, direction, hostName: current.host.name, fileName,
      status: "queued", transferredBytes: 0, totalBytes: null, error: "",
      request: { ...paths, transferId: id, connectionId: current.host.id, sessionId: session.sessionId, direction },
    };
    publish([...fileTransfersRef.current, task]);
    record(task, "started");
    waiting.current.push(id);
    onEnqueue(session.clientKey);
    void drainQueue();
  }

  function cancelFileTransfer(id: string) {
    const task = find(id);
    if (!task || !canCancelFileTransfer(task.status)) return;
    if (task.status === "running") {
      stopActive(id, false);
      return;
    }
    waiting.current = waiting.current.filter((item) => item !== id);
    if (pausedFor.current === id) {
      pausedFor.current = null;
      removeHostKeyPrompt(id);
      window.setTimeout(() => void drainQueue(), 0);
    }
    if (!task.request.resumeId) {
      finish(task, "cancelled");
      return;
    }
    update(id, { status: "cancelling", error: "" });
    dismissFailures([id]);
    void invoke<string | null>("discard_file_resume", {
      connectionId: task.request.connectionId,
      resumeId: task.request.resumeId,
      sessionId: connectedSession(task, sessions.current)?.sessionId ?? null,
    }).then((warning) => {
      finish(task, "cancelled", warning ?? "");
      if (warning) notifyToast({ kind: "error", title: t("临时文件未清理"), message: t(warning) });
    }, (error: unknown) => {
      update(id, { status: "paused", error: String(error), verifying: false, request: { ...task.request, overwrite: false } });
      notifyToast({ kind: "error", title: t("放弃续传失败"), message: t(String(error)) });
    });
  }

  function pauseFileTransfer(id: string) {
    const task = find(id);
    if (task && canPauseFileTransfer(task)) stopActive(id, true);
  }

  function stopActive(id: string, pause: boolean) {
    const attempt = active.current;
    if (attempt?.id !== id) return;
    update(id, { status: pause ? "pausing" : "cancelling", error: "" });
    const showError = (error: string) => {
      if (active.current === attempt) update(id, { status: "running", error });
    };
    void invoke<boolean>(pause ? "pause_file_transfer" : "cancel_file_transfer", { transferId: attempt.request.transferId })
      .then((accepted) => {
        if (!accepted) showError(pause ? "文件正在保存或传输已结束，无法暂停" : "传输已进入文件保存阶段或已经结束，当前无法取消");
      })
      .catch((error: unknown) => showError(pause ? `暂停传输失败：${String(error)}` : `取消传输失败：${String(error)}`));
  }

  function retryFileTransfer(id: string) {
    const task = find(id);
    if (!task || !canRetryFileTransfer(task.status, task.retryable)) return;
    const retry = prepareTransferRetry(task, sessions.current);
    if (!retry) {
      notifyToast({ kind: "error", title: t("无法重试文件传输"), message: t("请先重新连接服务器后再重试") });
      return;
    }
    update(id, retry);
    dismissFailures([id]);
    record(retry, "started");
    waiting.current.push(id);
    void drainQueue();
  }

  function clearFinishedFileTransfers(sessionKey: string) {
    const removed: string[] = [];
    const remaining = fileTransfersRef.current.filter((item) => {
      if (item.sessionKey !== sessionKey || !isFinishedFileTransfer(item.status)) return true;
      removed.push(item.id);
      return false;
    });
    if (!removed.length) return;
    publish(remaining);
    dismissFailures(removed);
  }

  function releaseFileTransfers(session: TransferSession) {
    clearFinishedFileTransfers(session.clientKey);
    const remaining = sessions.current;
    if (!remaining.some((entry) => entry.host.id === session.host.id)) resumeLoads.current.delete(session.host.id);
    const paused = fileTransfersRef.current.filter((task) => task.sessionKey === session.clientKey && task.status === "paused");
    if (!paused.length) return;
    publish(releasePausedTransfers(fileTransfersRef.current, session.clientKey, remaining));
    dismissFailures(paused.map((item) => item.id));
  }

  // 固定文件面板的入队回调，执行时仍使用最新队列逻辑和操作发起时的会话快照
  const enqueueRef = useRef(enqueueFileTransfer);
  useLayoutEffect(() => { enqueueRef.current = enqueueFileTransfer; });
  const enqueue = useCallback((...args: Parameters<typeof enqueueFileTransfer>) => enqueueRef.current(...args), []);

  return {
    fileTransfers, fileTransfersRef, enqueueFileTransfer: enqueue, pauseFileTransfer, cancelFileTransfer, retryFileTransfer,
    clearFinishedFileTransfers, resumeAfterHostKey, loadFileResumes, releaseFileTransfers,
  };
}
