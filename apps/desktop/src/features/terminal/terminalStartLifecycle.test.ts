import assert from "node:assert/strict";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { deferTerminalStart, resetTerminalDisplayForReconnect } from "./terminalStartLifecycle.ts";

const { Terminal } = xterm;

function writeTerminal(terminal: InstanceType<typeof Terminal>, text: string): Promise<void> {
  return new Promise((resolve) => terminal.write(text, resolve));
}

test("StrictMode 清理旧效果后只启动仍有效的终端", async () => {
  const starts: string[] = [];
  const cancelFirst = deferTerminalStart(() => starts.push("stale"));

  cancelFirst();
  deferTerminalStart(() => starts.push("active"));
  await Promise.resolve();

  assert.deepEqual(starts, ["active"]);
});

test("重连在旧输出处理完后退出全屏并恢复光标，保留正常屏幕的文字", async () => {
  const terminal = new Terminal({ cols: 40, rows: 8 });
  try {
    await writeTerminal(terminal, "已保留的输出");
    terminal.write("\u001b[?1049h\u001b[?25l\u001b[H全屏界面\u001b[?25");
    await new Promise<void>((resolve) => resetTerminalDisplayForReconnect(terminal, () => true, resolve));

    await writeTerminal(terminal, "新会话");
    assert.equal(terminal.buffer.active.type, "normal");
    assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "已保留的输出");
    assert.equal(terminal.buffer.active.getLine(1)?.translateToString(true), "新会话");

    const replies: string[] = [];
    terminal.onData((data) => replies.push(data));
    await writeTerminal(terminal, "\u001b[?25$p");
    assert.deepEqual(replies, ["\u001b[?25;1$y"]);
  } finally {
    terminal.dispose();
  }
});

test("重连准备过期后跳过屏幕重置和启动回调", async () => {
  const terminal = new Terminal({ cols: 40, rows: 8 });
  try {
    let isCurrent = true;
    let started = false;
    await writeTerminal(terminal, "\u001b[?1049h");
    resetTerminalDisplayForReconnect(terminal, () => isCurrent, () => { started = true; });
    isCurrent = false;
    await writeTerminal(terminal, "");

    assert.equal(terminal.buffer.active.type, "alternate");
    assert.equal(started, false);
  } finally {
    terminal.dispose();
  }
});
