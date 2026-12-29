import assert from "node:assert/strict";
import test from "node:test";
import { canConfirmOverwrite, isTransferSessionCurrent, prepareTransferRetry, type TransferSession } from "./transferSession.ts";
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
