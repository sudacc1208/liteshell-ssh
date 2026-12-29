import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accessSettingsFromDraft, changeAccessLevel, changeWriteRoots, createAccessDraft, type McpAccessSettings,
} from "./mcpAccessDraft.ts";

const original: McpAccessSettings = {
  enabled: false,
  hosts: [{
    hostId: "example", name: "Example", username: "example", hostname: "example.test", port: 22, accessLevel: 3,
    directoryCreateEnabled: true, fileWriteEnabled: true, deleteEnabled: false, writeRoots: ["/srv/a"],
    commandActionIds: ["list_services"], shellCommandEnabled: false,
  }],
};

test("进入权限页不修改已有的权限和目录，未编辑的字段原样保留", () => {
  assert.deepEqual(accessSettingsFromDraft(createAccessDraft(original)), original);
});

test("逐字输入多行目录时保留换行和空格，保存只包含整理后的目录列表", () => {
  const draft = createAccessDraft(original);
  let host = draft.hosts[0]!;
  for (const char of "\n/srv/b c\n  \n") host = changeWriteRoots(host, host.rootsText + char);
  assert.equal(host.rootsText, "/srv/a\n/srv/b c\n  \n");
  assert.deepEqual(accessSettingsFromDraft({ ...draft, hosts: [host] }), {
    enabled: false, hosts: [{ ...original.hosts[0], writeRoots: ["/srv/a", "/srv/b c"] }],
  });
  assert.deepEqual(original.hosts[0]?.writeRoots, ["/srv/a"]);
});

test("清空目录或调低权限后移除写入选项，再次切换不会恢复已移除的授权", () => {
  const host = createAccessDraft(original).hosts[0]!;
  const level4 = changeAccessLevel(host, 4);
  assert.equal(level4.permission.deleteEnabled, true);
  assert.equal(changeAccessLevel(level4, 3).permission.deleteEnabled, false);
  const off = changeAccessLevel({ ...level4, permission: { ...level4.permission, shellCommandEnabled: true } }, 0);
  assert.deepEqual(off.permission.commandActionIds, []);
  assert.equal(off.rootsText, "");
  for (const updated of [off, changeAccessLevel(off, 4), changeWriteRoots(level4, "  \n")]) {
    assert.deepEqual(updated.permission.writeRoots, []);
    assert.equal(updated.permission.directoryCreateEnabled, false);
    assert.equal(updated.permission.fileWriteEnabled, false);
    assert.equal(updated.permission.deleteEnabled, false);
    assert.equal(updated.permission.shellCommandEnabled, false);
  }
});
