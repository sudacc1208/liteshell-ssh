import assert from "node:assert/strict";
import test from "node:test";
import { sftpSessionKeysForHostKeyConfirmation } from "./sftpHostKeyRefresh.ts";

test("确认主机密钥后刷新该服务器所有会话的文件区", () => {
  const sessions = [
    { clientKey: "session-1", hostId: "host-1" },
    { clientKey: "session-2", hostId: "host-1" },
    { clientKey: "session-3", hostId: "host-2" },
  ];

  assert.deepEqual(sftpSessionKeysForHostKeyConfirmation(sessions, "host-1"), ["session-1", "session-2"]);
});

test("无关服务器的会话和重复会话不会加入刷新列表", () => {
  const sessions = [
    { clientKey: "session-1", hostId: "host-1" },
    { clientKey: "session-1", hostId: "host-1" },
    { clientKey: "session-2", hostId: "host-2" },
  ];

  assert.deepEqual(sftpSessionKeysForHostKeyConfirmation(sessions, "host-1"), ["session-1"]);
});
