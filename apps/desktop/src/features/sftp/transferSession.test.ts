import assert from "node:assert/strict";
import test from "node:test";
import {
  canConfirmOverwrite, isTransferSessionCurrent, prepareTransferRetry, releasePausedTransfers,
  restorePausedTransfers, type TransferSession,
} from "./transferSession.ts";
import type { QueuedFileTransfer } from "./transferTypes.ts";

const original: TransferSession = {
  clientKey: "first", sessionId: "ssh-1", status: "connected", host: { id: "host", name: "连接" },
};
const reconnected = { ...original, sessionId: "ssh-2" };
const otherTab = { ...original, clientKey: "second", sessionId: "ssh-3" };
const failed: QueuedFileTransfer = {
  id: "row", sessionKey: original.clientKey, hostName: original.host.name, fileName: "example.txt",
  direction: "upload", status: "failed", error: "中断", transferredBytes: 20, totalBytes: 40, speedBytesPerSecond: 5,
  request: {
    transferId: "attempt", connectionId: original.host.id, sessionId: original.sessionId,
    direction: "upload", localPath: "C:/example.txt", remotePath: "/tmp/example.txt", overwrite: true,
  },
};

const savedUpload = {
  resumeId: "resume-upload", connectionId: original.host.id, direction: "upload" as const,
  localPath: "C:\\demo\\report.txt", remotePath: "/tmp/report.txt", transferredBytes: 23, totalBytes: 40,
};

test("仅异常中断的记录显示恢复提示，手动续传时清除标记并重新确认覆盖", () => {
  const [interrupted, paused, legacy] = restorePausedTransfers(original, [
    { ...savedUpload, interrupted: true },
    { ...savedUpload, resumeId: "manual", interrupted: false },
    { ...savedUpload, resumeId: "legacy" },
  ], new Set());
  assert.ok(interrupted);
  assert.equal(interrupted.interrupted, true);
  assert.equal(interrupted.status, "paused");
  assert.equal(interrupted.error, "");
  assert.equal(paused?.interrupted, false);
  assert.equal(legacy?.interrupted, false);
  const [moved] = releasePausedTransfers([interrupted], original.clientKey, [otherTab]);
  assert.ok(moved?.interrupted);
  const retry = prepareTransferRetry(moved, [otherTab]);
  assert.ok(retry);
  assert.equal(retry.interrupted, false);
  assert.equal(retry.request.sessionId, otherTab.sessionId);
  assert.equal(retry.request.resumeId, savedUpload.resumeId);
  assert.equal(retry.request.localPath, savedUpload.localPath);
  assert.equal(retry.request.remotePath, savedUpload.remotePath);
  assert.equal(retry.request.overwrite, false);
  assert.equal(canConfirmOverwrite(retry), true);
  assert.equal("interrupted" in retry.request, false);
});

test("离线读取只建立本机暂停行，按主机、断点编号过滤重复项和查询期间已处理的任务", () => {
  const offline = { ...original, status: "connecting" as const, sessionId: "" };
  const rows = restorePausedTransfers(offline, [
    savedUpload, savedUpload,
    { ...savedUpload, connectionId: "elsewhere", resumeId: "other" },
    { ...savedUpload, resumeId: "" },
    { ...savedUpload, resumeId: "discarded" },
    { ...savedUpload, direction: "download", resumeId: "download", remotePath: "/tmp/log.txt" },
  ], new Set(["discarded"]));
  assert.deepEqual(rows.map((row) => row.fileName), ["report.txt", "log.txt"]);
  for (const row of rows) {
    assert.equal(row.status, "paused");
    assert.equal(row.persisted, true);
    assert.equal(row.sessionKey, original.clientKey);
    assert.equal(row.request.sessionId, "");
    assert.equal(row.request.overwrite, false);
    assert.equal(row.transferredBytes, 23);
    assert.equal(row.totalBytes, 40);
    assert.equal(prepareTransferRetry(row, [offline, otherTab]), null);
  }
  const retry = prepareTransferRetry(rows[0]!, [reconnected]);
  assert.ok(retry);
  assert.equal(retry.request.sessionId, reconnected.sessionId);
  assert.equal(retry.request.resumeId, savedUpload.resumeId);
  assert.equal(retry.request.localPath, savedUpload.localPath);
  assert.equal(retry.request.remotePath, savedUpload.remotePath);
  assert.equal(retry.request.overwrite, false);
  assert.equal(canConfirmOverwrite(retry), true);
});

test("关闭原标签后仅将已保存的暂停任务交给同主机标签，在手动继续前不绑定新 SSH 会话", () => {
  const [saved] = restorePausedTransfers(original, [savedUpload], new Set());
  assert.ok(saved);
  const unsaved = { ...saved, persisted: false };
  const running = { ...saved, status: "running" as const };
  const otherHost = { ...otherTab, host: { ...otherTab.host, id: "another" } };
  const transfers = [saved, running, unsaved, failed];
  assert.deepEqual(releasePausedTransfers(transfers, original.clientKey, [otherHost]), [running, unsaved, failed]);
  assert.deepEqual(releasePausedTransfers(transfers, otherTab.clientKey, [original]), transfers);
  const rows = releasePausedTransfers(transfers, original.clientKey, [otherHost, otherTab]);
  assert.equal(rows.length, 4);
  assert.equal(rows[0]!.sessionKey, otherTab.clientKey);
  assert.equal(rows[0]!.request.sessionId, "");
  assert.equal(rows[0]!.request.resumeId, savedUpload.resumeId);
  assert.equal(prepareTransferRetry(rows[0]!, [otherTab])?.request.sessionId, otherTab.sessionId);
  assert.deepEqual(rows.slice(1), [running, unsaved, failed]);
});

test("续传保留后端断点和已传进度，重连后重新确认覆盖", () => {
  const paused = { ...failed, status: "paused" as const, request: { ...failed.request, resumeId: "saved" } };
  assert.equal(prepareTransferRetry(paused, [otherTab]), null);
  assert.equal(prepareTransferRetry({ ...failed, status: "paused" }, [original]), null);
  const resumed = prepareTransferRetry(paused, [reconnected]);
  assert.ok(resumed);
  assert.equal(resumed.request.sessionId, reconnected.sessionId);
  assert.notEqual(resumed.request.transferId, paused.request.transferId);
  assert.equal(resumed.request.resumeId, "saved");
  assert.equal(resumed.request.overwrite, false);
  assert.equal(canConfirmOverwrite(resumed), true);
  assert.equal(resumed.speedBytesPerSecond, null);
  assert.equal(resumed.transferredBytes, 20);
  assert.equal(resumed.totalBytes, 40);
});

test("等待中的任务只允许使用入队时的会话", () => {
  const queued = { ...failed, status: "queued" as const };
  assert.equal(isTransferSessionCurrent(queued, [otherTab, original]), true);
  assert.equal(isTransferSessionCurrent(queued, [otherTab, reconnected]), false);
  assert.equal(isTransferSessionCurrent(queued, [{ ...original, status: "disconnected" }]), false);
  assert.equal(isTransferSessionCurrent(queued, []), false);
});

test("不能借用同主机另一标签、其他连接或尚未建立的会话重试", () => {
  for (const session of [
    otherTab, { ...original, host: { ...original.host, id: "elsewhere" } },
    { ...original, status: "connecting" as const }, { ...original, sessionId: "" },
  ]) {
    assert.equal(prepareTransferRetry(failed, [session]), null);
  }
  assert.equal(prepareTransferRetry({ ...failed, sessionKey: undefined }, [original]), null);
  assert.equal(prepareTransferRetry({ ...failed, retryable: false }, [original]), null);
});

test("手动重试保留行和文件路径，重置进度，使用原标签最新会话和独立传输编号", () => {
  const retry = prepareTransferRetry(failed, [otherTab, reconnected]);
  assert.ok(retry);
  assert.equal(retry.id, failed.id);
  assert.notEqual(retry.request.transferId, failed.request.transferId);
  assert.equal(retry.request.sessionId, reconnected.sessionId);
  assert.equal(retry.request.localPath, failed.request.localPath);
  assert.equal(retry.request.remotePath, failed.request.remotePath);
  assert.deepEqual([retry.status, retry.transferredBytes, retry.totalBytes, retry.speedBytesPerSecond, retry.error],
    ["queued", 0, null, null, ""]);
  assert.equal(prepareTransferRetry(retry, [reconnected]), null);
  assert.equal(isTransferSessionCurrent(retry, [reconnected]), true);
  assert.equal(isTransferSessionCurrent(retry, [original]), false);
});

test("上传、下载和远程复制重试都先禁止覆盖，不能复用上一次确认", () => {
  for (const direction of ["upload", "download", "remote_copy"] as const) {
    const task = { ...failed, direction, request: { ...failed.request, direction } };
    const retry = prepareTransferRetry(task, [original]);
    assert.ok(retry);
    assert.equal(task.request.overwrite, true);
    assert.equal(retry.request.overwrite, false);
    assert.equal(canConfirmOverwrite(retry), true);
    const again = prepareTransferRetry({ ...retry, status: "failed" }, [reconnected]);
    assert.ok(again);
    assert.notEqual(again.request.transferId, retry.request.transferId);
    assert.equal(again.request.overwrite, false);
    assert.equal(canConfirmOverwrite(again), true);
    assert.equal(canConfirmOverwrite({ ...again, request: { ...again.request, overwrite: true } }), false);
  }
});

test("首次上传时出现意外同名文件仍需回到目录确认", () => {
  const task = { ...failed, request: { ...failed.request, overwrite: false } };
  assert.equal(canConfirmOverwrite(task), false);
  assert.equal(canConfirmOverwrite({ ...task, direction: "remote_copy" }), true);
});
