import assert from "node:assert/strict";
import test from "node:test";
import { insertSnippetAndClose } from "./commandSnippetInsertion.ts";

test("快捷命令插入后关闭弹窗时不恢复焦点到触发按钮", async () => {
  const calls: string[] = [];
  await insertSnippetAndClose(
    "systemctl status",
    (command) => calls.push(`insert:${command}`),
    async (restoreFocusOnClose) => {
      calls.push(`close:${String(restoreFocusOnClose)}`);
    },
  );

  assert.deepEqual(calls, ["insert:systemctl status", "close:false"]);
});
