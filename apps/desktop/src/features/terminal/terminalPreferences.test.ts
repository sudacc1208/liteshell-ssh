import { test } from "node:test";
import assert from "node:assert/strict";
import { completeTerminalPreferences, defaultTerminalPreferences, terminalTheme } from "./terminalPreferences.ts";

test("旧偏好缺少字段或包含不支持的值时，预览和终端使用相同的默认值", () => {
  assert.deepEqual(completeTerminalPreferences({}), defaultTerminalPreferences);
  const mixed = JSON.parse('{"theme":"old","fontFamily":"toString","cursorStyle":"beam","fontSize":18,"cursorBlink":1,"scrollbackLines":800}');
  assert.deepEqual(completeTerminalPreferences(mixed), defaultTerminalPreferences);
});

test("保留用户设置的终端字体、光标、配色和缓冲行数", () => {
  const stored = { fontSize: 16, fontFamily: "consolas", cursorStyle: "bar", cursorBlink: true, scrollbackLines: 20000, theme: "dark" } as const;
  assert.deepEqual(completeTerminalPreferences(stored), stored);
  assert.notEqual(terminalTheme("dark").background, terminalTheme("light").background);
});
