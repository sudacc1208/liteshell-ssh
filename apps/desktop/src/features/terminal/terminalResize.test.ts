import assert from "node:assert/strict";
import { test } from "node:test";
import { fitTerminalToPty, TerminalResizeQueue } from "./terminalResize.ts";

test("本地终端和发送给 PTY 的尺寸使用相同边界", () => {
  const sizes: number[][] = [];
  const terminal = { cols: 80, rows: 24, resize: (cols: number, rows: number) => sizes.push([cols, rows]) };
  assert.equal(fitTerminalToPty(terminal, undefined), undefined);
  assert.equal(fitTerminalToPty(terminal, { cols: Infinity, rows: 15 }), undefined);
  assert.deepEqual(fitTerminalToPty(terminal, { cols: 80, rows: 24 }), { cols: 80, rows: 24 });
  assert.deepEqual(fitTerminalToPty(terminal, { cols: 677, rows: 310 }), { cols: 500, rows: 300 });
  assert.deepEqual(fitTerminalToPty(terminal, { cols: 1, rows: 1 }), { cols: 2, rows: 2 });
  assert.deepEqual(sizes, [[500, 300], [2, 2]]);
});

test("慢速尺寸请求结束后只同步拖动的最后一帧", async () => {
  let finishFirstResize = () => {};
  const firstResize = new Promise<void>((resolve) => { finishFirstResize = resolve; });
  const sent: number[] = [];
  const queue = new TerminalResizeQueue(async (_, size) => {
    sent.push(size.cols);
    if (size.cols === 81) await firstResize;
  }, () => {});
  queue.connect("terminal", { cols: 80, rows: 24 });
  queue.update({ cols: 80, rows: 24 });
  queue.update({ cols: 81, rows: 24 });
  queue.update({ cols: 82, rows: 24 });
  queue.update({ cols: 83, rows: 24 });
  assert.deepEqual(sent, [81]);
  finishFirstResize();
  await new Promise((resolve) => setImmediate(resolve));
  queue.update({ cols: 83, rows: 24 });
  assert.deepEqual(sent, [81, 83]);
});

test("旧会话的失败和排队尺寸不会影响重连后的会话", async () => {
  let failOldResize: (error: Error) => void = () => {};
  const oldResize = new Promise<void>((_, reject) => { failOldResize = reject; });
  const sent: string[] = [];
  const results: string[] = [];
  const queue = new TerminalResizeQueue(async (id, size) => {
    sent.push(id + ":" + size.cols);
    if (id === "old") await oldResize;
  }, (message) => results.push(message));
  queue.connect("old", { cols: 80, rows: 24 });
  queue.update({ cols: 81, rows: 24 });
  queue.update({ cols: 82, rows: 24 });
  queue.disconnect();
  queue.connect("new", { cols: 90, rows: 24 });
  queue.update({ cols: 91, rows: 24 });
  failOldResize(new Error("old session"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, ["old:81", "new:91"]);
  assert.deepEqual(results, [""]);
});
