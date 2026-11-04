import assert from "node:assert/strict";
import test from "node:test";
import { consumeTerminalCommandHistoryInput } from "./terminalCommandHistory.ts";

test("多行粘贴不会把 Here-Document 正文拆成命令历史", () => {
  const escape = String.fromCharCode(27);
  const update = consumeTerminalCommandHistoryInput(
    { shellPromptDetected: true, capture: true, draft: "" },
    `${escape}[200~cat <<'EOF'\nsecret content\nEOF\n${escape}[201~`,
  );

  assert.deepEqual(update.commands, []);
  assert.deepEqual(update.state, { shellPromptDetected: true, capture: false, draft: "" });
});

test("单行括号粘贴仍在按下回车后记录命令", () => {
  const escape = String.fromCharCode(27);
  const pasted = consumeTerminalCommandHistoryInput(
    { shellPromptDetected: true, capture: true, draft: "" },
    `${escape}[200~systemctl status${escape}[201~`,
  );
  const submitted = consumeTerminalCommandHistoryInput(pasted.state, "\r");

  assert.deepEqual(pasted.commands, []);
  assert.deepEqual(submitted.commands, ["systemctl status"]);
});
