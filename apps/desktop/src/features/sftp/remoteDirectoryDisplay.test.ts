import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRemotePermissions, remoteDirectoryWindow, remotePathSegments, remotePermissionBits, remoteScrollAnchor } from "./remoteDirectoryDisplay.ts";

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

test("文件列表小幅滚动沿用同一批行，短目录不虚拟化", () => {
  assert.equal(remoteScrollAnchor(640), remoteScrollAnchor(698));
  assert.deepEqual(remoteDirectoryWindow(40, 18, 96), { start: 0, end: 40 });
  assert.deepEqual(remoteDirectoryWindow(0, 0, 0), { start: 0, end: 0 });
});

test("文件列表在快速滚动、窗口缩放和列表缩短后覆盖可见行", () => {
  for (const height of [96, 231, 600]) {
    for (const count of [41, 500, 1200]) {
      for (let top = 0; top < count * 32 - height; top += 13) {
        const { start, end } = remoteDirectoryWindow(count, remoteScrollAnchor(top), height);
        assert.ok(start >= 0 && start <= Math.floor(top / 32));
        assert.ok(end >= Math.ceil((top + height) / 32) && end <= count);
        assert.ok(end - start <= Math.ceil(height / 32) + 22);
      }
      const bottom = remoteDirectoryWindow(count, remoteScrollAnchor(1200 * 32), height);
      assert.equal(bottom.end, count);
      assert.ok(bottom.start <= count - Math.ceil(height / 32));
    }
  }
});
