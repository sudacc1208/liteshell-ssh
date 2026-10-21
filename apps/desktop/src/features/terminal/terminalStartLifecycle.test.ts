import assert from "node:assert/strict";
import { test } from "node:test";
import { deferTerminalStart } from "./terminalStartLifecycle.ts";

test("StrictMode 清理旧效果后只启动仍有效的终端", async () => {
  const starts: string[] = [];
  const cancelFirst = deferTerminalStart(() => starts.push("stale"));

  cancelFirst();
  deferTerminalStart(() => starts.push("active"));
  await Promise.resolve();

  assert.deepEqual(starts, ["active"]);
});
