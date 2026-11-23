import assert from "node:assert/strict";
import { test } from "node:test";
import { canCancelFileTransfer, canRetryFileTransfer, fileTransferProgress, isFinishedFileTransfer, pendingTransfersForSession, type FileTransferStatus } from "./transferTypes.ts";

test("完成状态不受缺失的末次进度消息影响", () => {
  for (const totalBytes of [100, 0, null]) {
    assert.equal(fileTransferProgress({ status: "completed", transferredBytes: 30, totalBytes }), 100);
  }
});

test("进行中和失败的传输保留实际进度并限制非法数值", () => {
  assert.equal(fileTransferProgress({ status: "failed", transferredBytes: 30, totalBytes: 100 }), 30);
  for (const [transferredBytes, totalBytes, expected] of [[150, 100, 100], [-1, 100, 0], [NaN, 100, 0], [10, Infinity, 0], [10, 0, 0]] as const) {
    assert.equal(fileTransferProgress({ status: "running", transferredBytes, totalBytes }), expected);
  }
});

test("只允许可重试且没有进行中重试的失败传输再次入队", () => {
  assert.equal(canRetryFileTransfer("failed"), true);
  assert.equal(canRetryFileTransfer("failed", false), false);
  assert.equal(canRetryFileTransfer("failed", true, true), false);
  assert.equal(canRetryFileTransfer("queued"), false);
  assert.equal(canRetryFileTransfer("running"), false);
  assert.equal(canRetryFileTransfer("completed"), false);
  assert.equal(canRetryFileTransfer("cancelled"), false);
});

test("只把已完成、已取消和失败的传输视为已结束", () => {
  assert.equal(isFinishedFileTransfer("completed"), true);
  assert.equal(isFinishedFileTransfer("cancelled"), true);
  assert.equal(isFinishedFileTransfer("failed"), true);
  assert.equal(isFinishedFileTransfer("queued"), false);
  assert.equal(isFinishedFileTransfer("running"), false);
  assert.equal(isFinishedFileTransfer("cancelling"), false);
});

test("正在取消的传输不能重复取消或重试", () => {
  assert.equal(canCancelFileTransfer("queued"), true);
  assert.equal(canCancelFileTransfer("running"), true);
  assert.equal(canCancelFileTransfer("cancelling"), false);
  assert.equal(canRetryFileTransfer("cancelling"), false);
});

test("关闭会话时只检查该会话未完成的传输和无法归属会话的旧传输", () => {
  const makeTransfer = (id: string, sessionKey: string | undefined, connectionId: string, status: FileTransferStatus) => ({
    id,
    sessionKey,
    direction: "upload" as const,
    hostName: "test",
    fileName: id,
    status,
    transferredBytes: 0,
    totalBytes: null,
    error: "",
    request: { transferId: id, connectionId, sessionId: "ssh-session-1", direction: "upload" as const, remotePath: "/", overwrite: false },
  });
  const transfers = [
    makeTransfer("same-session", "session-1", "host-1", "queued"),
    makeTransfer("cancelling", "session-1", "host-1", "cancelling"),
    makeTransfer("other-session", "session-2", "host-1", "running"),
    makeTransfer("legacy-same-host", undefined, "host-1", "running"),
    makeTransfer("legacy-other-host", undefined, "host-2", "running"),
    makeTransfer("finished", "session-1", "host-1", "completed"),
  ];

  assert.deepEqual(
    pendingTransfersForSession(transfers, "session-1", "host-1").map((item) => item.id),
    ["same-session", "cancelling", "legacy-same-host"],
  );
});
