import assert from "node:assert/strict";
import { test } from "node:test";
import { isRemoteDirectoryBranchOnPath } from "./remoteDirectoryTreePath.ts";

test("当前目录路径会展开所有祖先分支", () => {
  const currentPath = "/data/disk8t/lost+found";
  const branches = ["/", "/data", "/data/disk8t", "/data/disk8t/lost+found"];

  assert.deepEqual(branches.map((path) => isRemoteDirectoryBranchOnPath(path, currentPath)), [true, true, true, true]);
});

test("相似前缀目录不会被误判为当前路径祖先", () => {
  assert.equal(isRemoteDirectoryBranchOnPath("/database", "/data/disk8t/lost+found"), false);
  assert.equal(isRemoteDirectoryBranchOnPath("/data/disk", "/data/disk8t/lost+found"), false);
});

test("兼容根目录与末尾斜杠", () => {
  assert.equal(isRemoteDirectoryBranchOnPath("/", "/data/"), true);
  assert.equal(isRemoteDirectoryBranchOnPath("/data/", "/data/disk8t/"), true);
  assert.equal(isRemoteDirectoryBranchOnPath("/data", "/"), false);
  assert.equal(isRemoteDirectoryBranchOnPath("/data", "."), false);
});
