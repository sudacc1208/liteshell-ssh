import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRemotePermissions, remotePathSegments, remotePermissionBits } from "./remoteDirectoryDisplay.ts";

test("路径导航保留目录前缀中的空格、中文、重复斜杠和特殊字符", () => {
  assert.deepEqual(remotePathSegments("/服务 //a#b/%2F/"), [
    { label: "/", path: "/" },
    { label: "服务 ", path: "/服务 " },
    { label: "a#b", path: "/服务 //a#b" },
    { label: "%2F", path: "/服务 //a#b/%2F" },
  ]);
  assert.deepEqual(remotePathSegments("/"), [{ label: "/", path: "/" }]);
  assert.deepEqual(remotePathSegments("../server"), []);
});

test("正常显示普通文件、目录和未知权限，排序忽略文件类型", () => {
  assert.equal(formatRemotePermissions(null), "—");
  assert.equal(formatRemotePermissions(0), "---------");
  assert.equal(formatRemotePermissions(0o100644), "rw-r--r--");
  assert.equal(formatRemotePermissions(0o40755), "rwxr-xr-x");
  assert.equal(remotePermissionBits(0o100600), 0o600);
  assert.equal(remotePermissionBits(null), null);
});

test("区分特殊权限位与相应的执行权限", () => {
  assert.equal(formatRemotePermissions(0o7777), "rwsrwsrwt");
  assert.equal(formatRemotePermissions(0o7644), "rwSr-Sr-T");
  assert.equal(formatRemotePermissions(0o1777), "rwxrwxrwt");
});
