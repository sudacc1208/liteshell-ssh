import assert from "node:assert/strict";
import { test } from "node:test";
import { formatLocalPathForDisplay } from "./localPath.ts";

test("传输和本机文件面板展示普通路径，保留共享目录的双反斜杠", () => {
  for (const path of ["C:\\导出\\file", "\\\\host\\share\\文件", "/var/data"]) {
    assert.equal(formatLocalPathForDisplay(path), path);
  }
  assert.equal(formatLocalPathForDisplay("\\\\?\\C:\\导出\\file"), "C:\\导出\\file");
  assert.equal(formatLocalPathForDisplay("\\\\?\\UNC\\host\\share\\文件"), "\\\\host\\share\\文件");
});
