import { test } from "node:test";
import assert from "node:assert/strict";
import { TerminalRendererPool } from "./terminalRendererPool.ts";

test("切回常用标签只更新使用顺序，池满时只释放最久未用的渲染器", () => {
  const pool = new TerminalRendererPool<object>(2);
  const a = {}, b = {}, c = {};
  const released: string[] = [];
  pool.add(a, { dispose: () => released.push("a") });
  assert.equal(pool.full, false);
  pool.add(b, { dispose: () => released.push("b") });
  assert.equal(pool.full, true);
  assert.equal(pool.reuse(c), false);
  for (let i = 0; i < 20; i++) {
    assert.equal(pool.reuse(b), true);
    assert.equal(pool.reuse(a), true);
  }
  assert.equal(released.length, 0);
  pool.add(c, { dispose: () => released.push("c") });
  assert.deepEqual(released, ["b"]);
  assert.equal(pool.reuse(b), false);
  assert.equal(pool.reuse(a), true);
  assert.equal(pool.reuse(c), true);
});

test("上下文丢失仅释放一次，终端关闭交给 xterm 回收插件", () => {
  const pool = new TerminalRendererPool<object>(1);
  const terminal = {};
  let releases = 0;
  pool.add(terminal, { dispose: () => releases++ });
  pool.release(terminal);
  pool.release(terminal);
  assert.equal(releases, 1);
  assert.equal(pool.full, false);
  pool.add(terminal, { dispose: () => releases++ });
  pool.forget(terminal);
  assert.equal(pool.reuse(terminal), false);
  assert.equal(pool.full, false);
  assert.equal(releases, 1);
});
