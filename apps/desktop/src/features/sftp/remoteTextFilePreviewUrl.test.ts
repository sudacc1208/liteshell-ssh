import assert from "node:assert/strict";
import test from "node:test";
import { buildRemoteTextFilePreviewUrl } from "./remoteTextFilePreviewUrl.ts";

test("文件预览窗口使用应用内路由而不是继承 localhost 地址", () => {
  const request = {
    connectionId: "connection-1",
    sessionId: "session-1",
    entry: { name: "config.txt", path: "/etc/config.txt", kind: "file", size: 12 },
    locale: "zh_cn",
    theme: "light",
  };

  const url = buildRemoteTextFilePreviewUrl(request);
  assert.ok(url.startsWith("/"));
  assert.doesNotMatch(url, /localhost/);

  const parsedUrl = new URL(url, "http://tauri.localhost");
  assert.equal(parsedUrl.searchParams.get("window"), "file-preview");
  assert.deepEqual(JSON.parse(parsedUrl.searchParams.get("request") ?? "null"), request);
});
