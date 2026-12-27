import assert from "node:assert/strict";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { directoryFromOsc, directoryFromPrompt, resolveTerminalDirectory, watchTerminalDirectory } from "./terminalDirectory.ts";
import { TerminalOutput } from "./terminalOutput.ts";

const host = { hostname: "192.0.2.13", username: "dev" };
const resolve = (report: ReturnType<typeof directoryFromPrompt>) => resolveTerminalDirectory(report, host, "orders.example");

test("只跟随登录账号和当前主机的完整提示符，主目录交给 SFTP 解析", () => {
  assert.equal(resolve(directoryFromPrompt("dev@orders:/srv/日志 备份$")), "/srv/日志 备份");
  assert.equal(resolve(directoryFromPrompt("[dev@orders ~]$")), ".");
  assert.equal(resolve(directoryFromPrompt("dev@ORDERS.EXAMPLE:~/test$")), "./test");
  assert.equal(resolve(directoryFromPrompt("[dev@192.0.2.13 /]#")), "/");
  for (const prompt of [
    "cd /tmp", "dev@orders:/srv$ cd /tmp", "dev@orders:/srv$ echo $", "dev@foreign:/srv$",
    "root@orders:/root#", "dev@orders.example.net:/tmp$", "[dev@orders logs]$", "dev@orders:~other$",
    "dev@orders:/srv/../logs$", "dev@orders:/srv/.../logs$", "dev@orders:/bad\u0000name$",
  ]) assert.equal(resolve(directoryFromPrompt(prompt)), null, prompt);
});

test("OSC 7 只接受同一主机的文件 URI，百分号解码一次", () => {
  assert.equal(resolve(directoryFromOsc("file://orders.example/srv/a%20b/%E4%B8%AD%23%3F%2520")), "/srv/a b/中#?%20");
  assert.equal(resolve(directoryFromOsc("file://192.0.2.13/")), "/");
  assert.equal(resolveTerminalDirectory(directoryFromOsc("file://[2001:db8::2]/tmp"), { ...host, hostname: "2001:db8::2" }), "/tmp");
  for (const value of [
    "file:///unknown", "file://other/data", "file://192.0.2.99/data", "file://user@orders/data",
    "https://orders/x", "file://orders:22/x", "file://orders/x#y", "file://orders/%ZZ", "file://orders/%00",
    "file://orders/%2E%2E/var", "file://orders/a%2Fb", "file://orders/x%0a", "file://orders/" + "x".repeat(4096),
  ]) assert.equal(resolve(directoryFromOsc(value)), null, value.slice(0, 40));
});

test("xterm 处理分包 OSC、着色提示符和备用屏幕，销毁后不再上报", async () => {
  const terminal = new xterm.Terminal({ cols: 100, rows: 8 });
  const reports: (string | null)[] = [];
  const watcher = watchTerminalDirectory(terminal, (directory) => reports.push(resolve(directory)));
  const output = new TerminalOutput(terminal, () => "light", watcher.onPrompt);
  const write = (text: string) => new Promise<void>((done) => terminal.write(text, done));
  try {
    output.push(new TextEncoder().encode("\x1b[32mdev@orders\x1b[0m:/srv/orders$ "));
    await write("");
    assert.deepEqual(reports, ["/srv/orders"]);
    await write("\r\n\x1b]7;file://orders/srv/log%");
    assert.equal(reports.length, 1);
    await write("20files\x1b\\");
    assert.equal(reports.at(-1), "/srv/log files");
    await write("\r\n\x1b]7;file:///home/dev\x07");
    watcher.onPrompt("dev@orders:~$");
    assert.equal(reports.at(-1), "/home/dev");
    terminal.input("echo test\r", true);
    assert.equal(reports.at(-1), null);
    await write("\x1b[?1049h\x1b]7;file://orders/ignored\x07\x1b[?1049l");
    assert.equal(reports.at(-1), null);
    assert.equal(reports.includes("/ignored"), false);
    watcher.dispose();
    await write("\x1b]7;file://orders/closed\x07");
    assert.equal(reports.at(-1), null);
  } finally {
    watcher.dispose();
    output.dispose();
    terminal.dispose();
  }
});
