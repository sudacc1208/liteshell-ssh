import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeSqliteTime } from "../../lib/sqliteTime.ts";
import { connectionAddress, homeConnections, matchesAddress, parseQuickConnect, type Connection } from "./connection.ts";

test("快速连接保留用户名、主机和 SSH 端口", () => {
  assert.deepEqual(parseQuickConnect("  demo.example  "), { hostname: "demo.example", username: "", port: 22 });
  assert.deepEqual(parseQuickConnect("ssh://Dev@Demo:2222"), { hostname: "Demo", username: "Dev", port: 2222 });
  assert.deepEqual(parseQuickConnect("192.0.2.13:65535"), { hostname: "192.0.2.13", username: "", port: 65535 });
  assert.deepEqual(parseQuickConnect("dev@2001:db8::2"), { hostname: "2001:db8::2", username: "dev", port: 22 });
  const ipv6 = { hostname: "2001:db8::2", username: "dev", port: 2200 };
  assert.equal(connectionAddress(ipv6), "dev@[2001:db8::2]:2200");
  assert.deepEqual(parseQuickConnect(connectionAddress(ipv6)), ipv6);
});

test("无效输入不会被改写成可连接的主机", () => {
  for (const input of ["", "@host", "dev@", "dev@@host", "dev:secret@host", "ssh host", "host/path", "https://host",
    "host:0", "host:65536", "host:2e1", "host:-1", "host:", "host:22:22", "[2001:db8::2", "[host]:22",
    "host?user=demo", "host#test", "a".repeat(254), "a".repeat(256) + "@host"]) {
    assert.equal(parseQuickConnect(input), null, input);
  }
});

test("未指定账号时保留全部候选，显式账号区分大小写并精确匹配端口", () => {
  const hosts = [
    { hostname: "Host", port: 22, username: "dev" },
    { hostname: "HOST", port: 22, username: "Dev" },
    { hostname: "host", port: 2222, username: "dev" },
  ];
  const matching = (input: string) => hosts.filter((host) => matchesAddress(host, parseQuickConnect(input)!));
  assert.deepEqual(matching("host"), hosts.slice(0, 2));
  assert.deepEqual(matching("dev@host"), [hosts[0]]);
  assert.deepEqual(matching("dev@host:2222"), [hosts[2]]);
  assert.deepEqual(matching("other@host"), []);
});

test("最近连接按主机最后连接时间倒序显示，收藏包括未连接的主机", () => {
  const hosts: Connection[] = Array.from({ length: 8 }, (_, index) => ({
    id: String(index), name: "demo", hostname: "host", username: "dev", port: 22, groupId: null, groupName: null,
    jumpHostId: null, authKind: "password", connectTimeoutSecs: 15, autoReconnect: false,
    favorite: index % 3 === 0, lastConnectedAt: index ? `2026-10-01 10:0${index}:00` : null,
  }));
  assert.deepEqual(homeConnections(hosts, false).map((host) => host.id), ["7", "6", "5", "4", "3", "2", "1"]);
  assert.deepEqual(homeConnections(hosts, true).map((host) => host.id), ["6", "3", "0"]);
  assert.equal(hosts[0]?.id, "0");
});

test("连接时间按 SQLite 的 UTC 时区解析，已带时区的时间不重复转换", () => {
  assert.equal(normalizeSqliteTime("2026-12-31 23:36:12"), "2026-12-31T23:36:12Z");
  assert.equal(normalizeSqliteTime("2026-12-31T23:36:12+08:00"), "2026-12-31T23:36:12+08:00");
});
