import { normalizeSqliteTime } from "../../lib/sqliteTime.ts";

export type AuthKind = "password" | "private_key";
export type SshAddress = { hostname: string; port: number; username: string };
export type ConnectionGroup = { id: string; name: string; sortOrder: number; connectionCount: number };
export type SessionStatus = "connecting" | "connected" | "disconnected";
type HostSession = { clientKey: string; host: { id: string }; status: SessionStatus };
export type HostSessions = ReadonlyMap<string, HostSession>;

export type Connection = SshAddress & {
  id: string;
  name: string;
  groupId: string | null;
  groupName: string | null;
  jumpHostId: string | null;
  authKind: AuthKind;
  connectTimeoutSecs: number;
  autoReconnect: boolean;
  favorite: boolean;
  lastConnectedAt: string | null;
};

export function connectionAddress({ hostname, port, username }: SshAddress) {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? "[" + hostname + "]" : hostname;
  return (username ? username + "@" : "") + host + (port === 22 ? "" : ":" + port);
}

export function isValidConnectionTimeout(seconds: number) {
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 120;
}

// 只解析地址，不接收命令、密码、路径或其他 URL 参数
export function parseQuickConnect(input: string): SshAddress | null {
  const address = input.trim().replace(/^ssh:\/\//i, "");
  if (!address || /[\s/?#\\]/.test(address)) return null;
  const separator = address.lastIndexOf("@");
  const username = separator < 0 ? "" : address.slice(0, separator);
  if (separator === 0 || username.length > 255 || /[:@]/.test(username)) return null;

  const endpoint = address.slice(separator + 1);
  const ipv6 = endpoint.startsWith("[") || endpoint.indexOf(":") !== endpoint.lastIndexOf(":");
  const match = ipv6
    ? /^(?:\[([a-f\d:.]+)\](?::(\d{1,5}))?|([a-f\d:.]+))$/i.exec(endpoint)
    : /^([\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*\.?)(?::(\d{1,5}))?$/u.exec(endpoint);
  if (!match) return null;
  const hostname = match[1] ?? match[3];
  const port = Number(match[2] ?? "22");
  if (!hostname || hostname.length > 253 || port < 1 || port > 65535) return null;
  if (ipv6 && !URL.canParse("ssh://[" + hostname + "]")) return null;
  return { username, hostname, port };
}

export function matchesAddress(connection: SshAddress, address: SshAddress) {
  return connection.hostname.toLowerCase() === address.hostname.toLowerCase()
    && connection.port === address.port
    && (!address.username || connection.username === address.username);
}

// 服务器列表显示的状态与点击后选中的会话保持一致
export function preferredSessionsByHost(sessions: HostSession[], activeKey: string | null): HostSessions {
  const priority = { disconnected: 0, connecting: 1, connected: 2 };
  const preferred = new Map<string, HostSession>();
  for (const session of sessions) {
    const current = preferred.get(session.host.id);
    if (!current || priority[session.status] > priority[current.status]
      || (session.status === current.status && session.clientKey === activeKey)) {
      preferred.set(session.host.id, session);
    }
  }
  return preferred;
}

type ConnectionSection = {
  id: string;
  name: string;
  group: ConnectionGroup | null;
  hosts: Connection[];
};

export function groupConnections(hosts: Connection[], groups: ConnectionGroup[], search: string) {
  const term = search.trim().toLowerCase().replace(/^ssh:\/\//, "");
  const byId = new Map<string, ConnectionSection>();
  const unassigned: Connection[] = [];
  for (const group of groups) {
    byId.set(group.id, { id: group.id, name: group.name, group, hosts: [] });
  }
  for (const host of hosts) {
    if (term) {
      const endpoint = connectionAddress(host) + (host.port === 22 ? ":22" : "");
      const fields = [host.name, host.hostname, host.username, host.groupName, endpoint];
      if (!fields.some((value) => value?.toLowerCase().includes(term))) continue;
    }
    if (!host.groupId) {
      unassigned.push(host);
      continue;
    }
    const section = byId.get(host.groupId);
    if (section) section.hosts.push(host);
    else byId.set(host.groupId, {
      id: host.groupId, name: host.groupName ?? "其他分组", group: null, hosts: [host],
    });
  }
  const sections = [...byId.values()].filter((section) => !term || section.hosts.length > 0);
  const visibleCount = sections.reduce((count, section) => count + section.hosts.length, unassigned.length);
  return { sections, unassigned, visibleCount };
}

function lastConnectionTime(host: Connection) {
  const time = host.lastConnectedAt ? Date.parse(normalizeSqliteTime(host.lastConnectedAt)) : NaN;
  return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
}

export function homeConnections(hosts: Connection[], favorites: boolean) {
  return hosts.filter((host) => favorites ? host.favorite : host.lastConnectedAt)
    .map((host) => ({ host, time: lastConnectionTime(host) }))
    .sort((a, b) => b.time - a.time)
    .map(({ host }) => host);
}
