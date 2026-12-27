import assert from "node:assert/strict";
import { test } from "node:test";
import { maximumCommandLength, validateCommandLine, validateCommandSnippetDraft } from "./commandSnippets.ts";

const translate = (text: string) => text;

test("接受非空、单行且长度受限的快捷命令", () => {
  assert.equal(validateCommandSnippetDraft({ name: "查看磁盘", command: "df -h" }, translate), "");
  assert.equal(validateCommandSnippetDraft({ name: "长命令", command: "x".repeat(maximumCommandLength) }, translate), "");
});

test("拒绝空名称、空命令、超长命令和多行命令", () => {
  assert.equal(validateCommandSnippetDraft({ name: " ", command: "pwd" }, translate), "请填写快捷命令名称");
  assert.equal(validateCommandSnippetDraft({ name: "查看", command: "  " }, translate), "请填写命令内容");
  assert.equal(validateCommandSnippetDraft({ name: "超长", command: "x".repeat(maximumCommandLength + 1) }, translate), "命令长度不能超过 4096 字符");
  assert.equal(validateCommandSnippetDraft({ name: "多行", command: "printf ok\nwhoami" }, translate), "每条快捷命令只能保存一行命令");
});

test("拒绝命令中的控制字符", () => {
  assert.equal(validateCommandSnippetDraft({ name: "控制字符", command: "pwd\u0007" }, translate), "命令不能包含控制字符");
  assert.equal(validateCommandSnippetDraft({ name: "删除符", command: "pwd\u007f" }, translate), "命令不能包含控制字符");
});

test("命令栏仅接受有效的单行输入", () => {
  assert.equal(validateCommandLine("  echo 测试  ", translate), "");
  assert.equal(validateCommandLine(" ", translate), "请填写命令内容");
  assert.equal(validateCommandLine("x".repeat(4097), translate), "命令长度不能超过 4096 字符");
  for (const separator of ["\r", "\n", "\r\n", "\u2028", "\u2029"]) {
    assert.equal(validateCommandLine("first" + separator + "second", translate), "一次只能发送一行命令");
  }
  for (const control of ["\t", "\u001b", "\u007f", "\u0085"]) {
    assert.equal(validateCommandLine("echo " + control, translate), "命令不能包含控制字符");
  }
});
