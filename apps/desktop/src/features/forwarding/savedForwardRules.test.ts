import assert from "node:assert/strict";
import { test } from "node:test";
import { isForwardPort, isPortForwardDraft } from "./savedForwardRules.ts";

test("只有监听端口允许 0，拒绝非整数和越界端口", () => {
  for (const automatic of [true, false]) {
    assert.equal(isForwardPort(0, automatic), automatic);
    for (const value of [1, 65535]) assert.ok(isForwardPort(value, automatic));
    for (const value of [NaN, "", "22", null, 0.5, -1, 65536]) assert.equal(isForwardPort(value, automatic), false);
  }
});

test("表单各方向的自动端口和目标端口与规则保存校验一致", () => {
  const local = { mode: "local", connectionId: "sample", localPort: 0, remoteHost: "localhost", remotePort: 22 };
  const remote = { mode: "remote", connectionId: "sample", remoteBindAddress: "127.0.0.1", remotePort: 0, localHost: "localhost", localPort: 8080 };
  assert.ok(isPortForwardDraft(local));
  assert.ok(isPortForwardDraft(remote));
  assert.ok(isPortForwardDraft({ mode: "dynamic_socks", connectionId: "sample", localPort: 0 }));
  assert.equal(isPortForwardDraft({ ...local, remotePort: 0 }), false);
  assert.equal(isPortForwardDraft({ ...remote, localPort: 0 }), false);
  assert.equal(isPortForwardDraft({ ...local, remoteHost: "  " }), false);
  assert.equal(isPortForwardDraft({ ...remote, localHost: "" }), false);
});
