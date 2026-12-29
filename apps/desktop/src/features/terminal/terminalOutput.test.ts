import assert from "node:assert/strict";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { TerminalOutput } from "./terminalOutput.ts";

const { Terminal } = xterm;
const encoder = new TextEncoder();

function writeTerminal(terminal: InstanceType<typeof Terminal>, text: string): Promise<void> {
  return new Promise((resolve) => terminal.write(text, resolve));
}

async function isCursorVisible(terminal: InstanceType<typeof Terminal>): Promise<boolean> {
  // 等待输出回调有机会写入提示符的光标恢复序列
  await writeTerminal(terminal, "");
  const replies: string[] = [];
  const subscription = terminal.onData((data) => replies.push(data));
  try {
    await writeTerminal(terminal, "\u001b[?25$p");
    assert.equal(replies.length, 1);
    return replies[0] === "\u001b[?25;1$y";
  } finally {
    subscription.dispose();
  }
}

test("连续回显在后续字节仍到达时写入 xterm", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const terminal = new Terminal({ cols: 40, rows: 8 });
  const write = context.mock.method(terminal, "write");
  const output = new TerminalOutput(terminal, () => "light", () => {});
  try {
    for (let index = 0; index < 6; index += 1) {
      output.push(encoder.encode("a"));
      context.mock.timers.tick(10);
    }
    assert.ok(write.mock.callCount() >= 2);
  } finally {
    output.dispose();
    terminal.dispose();
  }
});

test("输入后首个完整字符立即回显，中文分包不丢字，之后的普通片段仍合并", (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const terminal = new Terminal({ cols: 40, rows: 8 });
  const writes: string[] = [];
  context.mock.method(terminal, "write", (data: Uint8Array) => writes.push(new TextDecoder().decode(data)));
  const output = new TerminalOutput(terminal, () => "light", () => {});
  try {
    output.expectEcho();
    const encoded = encoder.encode("你");
    output.push(encoded.subarray(0, 2));
    assert.equal(writes.length, 0);
    output.push(encoded.subarray(2));
    assert.deepEqual(writes, ["你"]);
    output.push(encoder.encode("好"));
    assert.equal(writes.length, 1);
    context.mock.timers.tick(16);
    assert.deepEqual(writes, ["你", "好"]);
  } finally {
    output.dispose();
    terminal.dispose();
  }
});

test("多行一次写入，远端跨行样式保留，重置后恢复日志高亮", (context) => {
  const terminal = new Terminal({ cols: 40, rows: 8 });
  const writes: string[] = [];
  context.mock.method(terminal, "write", (data: Uint8Array) => writes.push(new TextDecoder().decode(data)));
  const output = new TerminalOutput(terminal, () => "light", () => {});
  try {
    const remote = "\x1b[32mINFO\r\nERROR\n\x1b[0m\r";
    output.push(encoder.encode(remote + "ERROR 消息\r\n"));
    assert.deepEqual(writes, [remote + "\x1b[31;1mERROR\x1b[0m 消息\r\n"]);
  } finally {
    output.dispose();
    terminal.dispose();
  }
});

test("批量日志保留混合换行和分包的中文字符，控制符只影响所在行", (context) => {
  const terminal = new Terminal({ cols: 40, rows: 8 });
  const writes: string[] = [];
  context.mock.method(terminal, "write", (data: Uint8Array) => writes.push(new TextDecoder().decode(data)));
  const output = new TerminalOutput(terminal, () => "light", () => {});
  try {
    const first = encoder.encode("INFO 请求\r\n\t完成\r\n普通行\nWARN 继续");
    output.push(first.subarray(0, first.length - 1));
    assert.deepEqual(writes, ["\x1b[36;1mINFO\x1b[0m 请求\r\n\t完成\r\n普通行\n"]);
    output.push(first.subarray(first.length - 1));
    output.push(encoder.encode("\r进度\bERROR\nDEBUG 好\n"));
    assert.equal(writes[1], "\x1b[33;1mWARN\x1b[0m 继续\r进度\bERROR\n\x1b[90mDEBUG\x1b[0m 好\n");
    assert.equal(writes.length, 2);
  } finally {
    output.dispose();
    terminal.dispose();
  }
});

test("正常屏幕识别提示符后恢复隐藏的光标", async () => {
  const terminal = new Terminal({ cols: 40, rows: 8 });
  let prompts = 0;
  const output = new TerminalOutput(terminal, () => "light", () => { prompts += 1; });
  try {
    output.push(encoder.encode("\u001b[?25ltester@local:~$ "));
    assert.equal(await isCursorVisible(terminal), true);
    assert.equal(prompts, 1);
  } finally {
    output.dispose();
    terminal.dispose();
  }
});

test("保留全屏程序和提示符之后的光标隐藏指令", async () => {
  for (const data of [
    "\u001b[?1049h\u001b[?25ltester@local:~$ ",
    "tester@local:~$ \u001b[?25l",
  ]) {
    const terminal = new Terminal({ cols: 40, rows: 8 });
    const output = new TerminalOutput(terminal, () => "light", () => {});
    try {
      output.push(encoder.encode(data));
      assert.equal(await isCursorVisible(terminal), false);
    } finally {
      output.dispose();
      terminal.dispose();
    }
  }
});

test("提示符随后排队的远端光标指令保持原序", async () => {
  const terminal = new Terminal({ cols: 40, rows: 8 });
  const output = new TerminalOutput(terminal, () => "light", () => {});
  try {
    output.push(encoder.encode("tester@local:~$ "));
    output.push(encoder.encode("\r\n\u001b[?25l\r"));
    assert.equal(await isCursorVisible(terminal), false);
  } finally {
    output.dispose();
    terminal.dispose();
  }
});
