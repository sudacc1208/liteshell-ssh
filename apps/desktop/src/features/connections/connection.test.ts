import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeSqliteTime } from "../../lib/sqliteTime.ts";
import {
  connectionAddress, groupConnections, homeConnections, isValidConnectionTimeout, matchesAddress, parseQuickConnect,
  preferredSessionsByHost, type Connection, type SessionStatus,
} from "./connection.ts";

const example: Connection = {
  id: "a", name: "订单", hostname: "host", username: "dev", port: 22,
  groupId: "ops", groupName: "运维", jumpHostId: null, authKind: "password",
  connectTimeoutSecs: 15, autoReconnect: false, favorite: false, lastConnectedAt: null,
};

test("新建连接和默认设置允许相同的超时范围", () => {
  for (const seconds of [1, 15, 120]) assert.ok(isValidConnectionTimeout(seconds));
  for (const seconds of [0, 121, 1.5, NaN, Infinity]) assert.equal(isValidConnectionTimeout(seconds), false);
});

test("同一主机优先切回在线终端，其次连接中，状态相同时保留当前标签", () => {
  const session = (clientKey: string, status: SessionStatus, id = "a") => ({ clientKey, status, host: { id } });
  const offline = session("copy", "disconnected");
  const pending = session("retry", "connecting");
  const online = session("first", "connected");
  const another = session("second", "connected");
  const otherHost = session("other", "disconnected", "b");
  const sessions = [offline, pending, online, another, otherHost];
  assert.equal(preferredSessionsByHost(sessions, "copy").get("a"), online);
  assert.equal(preferredSessionsByHost(sessions, "second").get("a"), another);
  assert.equal(preferredSessionsByHost(sessions, "second").get("b"), otherHost);
  assert.equal(preferredSessionsByHost([pending, offline], "copy").get("a"), pending);
  assert.equal(preferredSessionsByHost([], null).size, 0);
});

test("侧栏能搜完整登录地址、IPv6、自定义端口以及分组，保留空组与失去分组记录的主机", () => {
  const groups = [
    { id: "empty", name: "空", sortOrder: 0, connectionCount: 0 },
    { id: "ops", name: "运维", sortOrder: 1, connectionCount: 1 },
  ];
  const ipv6 = { ...example, id: "b", groupId: null, groupName: null, hostname: "2001:db8::2", port: 2222 };
  const orphan = { ...example, id: "c", hostname: "other", groupId: "missing", groupName: "归档" };
  const search = (term: string) => groupConnections([orphan, example, ipv6], groups, term);
  assert.deepEqual(search("").sections.map(({ id }) => id), ["empty", "ops", "missing"]);
  assert.equal(search("").visibleCount, 3);
  assert.equal(search("dev@host").visibleCount, 1);
  assert.equal(search("no results").visibleCount, 0);
  assert.deepEqual(search("").sections[2]?.hosts, [orphan]);
  assert.equal(search("").sections[2]?.group, null);
  for (const input of [" DEV@HOST ", "dev@host:22", "ssh://dev@host", "运维", "hos"]) {
    assert.deepEqual(search(input).sections.map(({ hosts }) => hosts), [[example]], input);
  }
  assert.deepEqual(search("dev@[2001:db8::2]:2222").unassigned, [ipv6]);
  assert.equal(search("no results").sections.length, 0);
});

test("最近连接对 SQLite 和带时区的时间按同一时间线排序", () => {
  const earlier = { ...example, lastConnectedAt: "2026-12-12T16:00:00+08:00" };
  const later = { ...example, id: "b", lastConnectedAt: "2026-12-12 09:00:00" };
  const invalid = { ...example, id: "c", lastConnectedAt: "invalid" };
  assert.deepEqual(homeConnections([invalid, earlier, later], false), [later, earlier, invalid]);
});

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
