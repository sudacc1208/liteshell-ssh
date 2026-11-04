import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteDirectoryCacheKey, createRemoteDirectoryRequestKey } from "./remoteDirectoryRequest.ts";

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
