import assert from "node:assert/strict";
import { test } from "node:test";
import { canRetryFileTransfer, isFinishedFileTransfer } from "./transferTypes.ts";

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
});
