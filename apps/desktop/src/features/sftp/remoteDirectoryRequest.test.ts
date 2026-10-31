import assert from "node:assert/strict";
import { test } from "node:test";
import { createRemoteDirectoryRequestKey } from "./remoteDirectoryRequest.ts";

test("SSH 重连会使旧目录分页请求失效", () => {
  const request = {
    hostId: "host-1",
    connectionKey: "tab-1",
    sessionId: "ssh-session-1",
    requestedPath: "/srv/app",
    reloadKey: 0,
    refreshVersion: 0,
  };

  assert.notEqual(
    createRemoteDirectoryRequestKey(request),
    createRemoteDirectoryRequestKey({ ...request, sessionId: "ssh-session-2" }),
  );
});
