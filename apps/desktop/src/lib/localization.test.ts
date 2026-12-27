import assert from "node:assert/strict";
import test from "node:test";
import { translateText } from "./localization.ts";

test("中英文确认提示都保留完整的操作对象和数量", () => {
  const fields = {
    快捷命令删除确认: ["name"],
    同步确认摘要: ["directories", "files", "overwrites"],
    连接删除确认: ["name"],
    分组删除确认: ["count", "name"],
    覆盖冲突确认: ["count", "location"],
    删除所选项目确认: ["count"],
    主机密钥变更警告: ["name"],
    首次连接主机密钥警告: ["name"],
  };
  for (const locale of ["zh_cn", "en_us"] as const) {
    for (const [key, expected] of Object.entries(fields)) {
      const template = translateText(locale, key);
      assert.notEqual(template, key);
      const actual = Array.from(template.matchAll(/\{(\w+)\}/g), (match) => match[1]).sort();
      assert.deepEqual(actual, expected, `${locale} ${key}`);
    }
  }
});

test("中文确认提示说明连接和文件操作的影响", () => {
  assert.match(translateText("zh_cn", "首次连接主机密钥警告"), /核对.*指纹/);
  assert.match(translateText("zh_cn", "主机密钥变更警告"), /已变化.*核实新指纹/);
  assert.match(translateText("zh_cn", "连接删除确认"), /端口转发.*凭据/);
  assert.match(translateText("zh_cn", "分组删除确认"), /移至「未分组」/);
  assert.match(translateText("zh_cn", "同步确认摘要"), /覆盖 \{overwrites\} 个文件。不会删除文件/);
});

test("旧格式的覆盖提示仍按实际位置翻译并保留文件清单", () => {
  const original = "远程已有 2 个同名文件，确认覆盖吗？\na.txt\nb.txt";
  assert.equal(translateText("zh_cn", original), original);
  assert.equal(translateText("en_us", original), "There are 2 files with the same name in the remote folder. Overwrite?\na.txt\nb.txt");
});
