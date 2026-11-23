import assert from "node:assert/strict";
import { test } from "node:test";
import { appendRemoteDirectoryPage, createRemoteDirectoryCacheKey, createRemoteDirectoryPageRequest, createRemoteDirectoryRequestKey, type RemoteDirectoryListing } from "./remoteDirectoryRequest.ts";

const request = {
  hostId: "host-1",
  connectionKey: "tab-1",
  sessionId: "ssh-session-1",
  requestedPath: "/srv/app",
  reloadKey: 0,
  refreshVersion: 0,
  connectionContextVersion: 0,
};

test("SSH 重连会使旧目录分页请求失效", () => {
  assert.notEqual(
    createRemoteDirectoryRequestKey(request),
    createRemoteDirectoryRequestKey({ ...request, sessionId: "ssh-session-2" }),
  );
});

test("连接上下文变化会使旧目录请求和缓存失效", () => {
  assert.notEqual(
    createRemoteDirectoryRequestKey(request),
    createRemoteDirectoryRequestKey({ ...request, connectionContextVersion: 1 }),
  );

  assert.notEqual(
    createRemoteDirectoryCacheKey("host-1", "ssh-session-1", "/srv/app", 0),
    createRemoteDirectoryCacheKey("host-1", "ssh-session-1", "/srv/app", 1),
  );
});

test("目录续页保持首屏请求的原始路径和页大小", () => {
  const first = createRemoteDirectoryPageRequest(request.hostId, request.sessionId, ".");
  const next = createRemoteDirectoryPageRequest(request.hostId, request.sessionId, ".", 40);
  assert.equal(first.offset, 0);
  assert.equal(first.path, ".");
  assert.deepEqual(next, { ...first, offset: 40 });
});

const firstPage: RemoteDirectoryListing = {
  status: "listed",
  path: "/srv/app",
  entries: [{ name: "app.log", path: "/srv/app/app.log", kind: "file", size: 10, permissions: null, modifiedAt: null }],
  truncated: true,
  nextOffset: 1,
};

test("同一目录的续页按路径去重并更新分页位置", () => {
  const originalEntry = firstPage.entries[0];
  assert.ok(originalEntry);
  const retainedEntry = { ...originalEntry, name: "config.toml", path: "/srv/app/config.toml" };
  const updatedEntry = { ...originalEntry, size: 12 };
  const newEntry = { ...updatedEntry, name: "next.log", path: "/srv/app/next.log" };
  const current = { ...firstPage, entries: [originalEntry, retainedEntry], nextOffset: 2 };
  const page = { ...firstPage, entries: [updatedEntry, newEntry], truncated: false, nextOffset: null };
  assert.deepEqual(appendRemoteDirectoryPage(current, page), { ...page, entries: [updatedEntry, retainedEntry, newEntry] });
});

test("续页解析到不同目录时拒绝合并", () => {
  const page = { ...firstPage, path: "/srv/other", entries: [], truncated: false, nextOffset: null };
  assert.equal(appendRemoteDirectoryPage(firstPage, page), null);
});
