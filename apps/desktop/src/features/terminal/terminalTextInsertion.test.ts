import assert from "node:assert/strict";
import test from "node:test";
import { insertTerminalText } from "./terminalTextInsertion.ts";

test("插入弹窗命令前先恢复终端焦点", () => {
  const calls: string[] = [];
  insertTerminalText({
    focus: () => calls.push("focus"),
    paste: (text) => calls.push(`paste:${text}`),
  }, "systemctl status");

  assert.deepEqual(calls, ["focus", "paste:systemctl status"]);
});
