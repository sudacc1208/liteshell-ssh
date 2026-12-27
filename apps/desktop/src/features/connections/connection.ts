export type AuthKind = "password" | "private_key";
export type SshAddress = { hostname: string; port: number; username: string };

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

export function homeConnections(hosts: Connection[], favorites: boolean) {
  return hosts.filter((host) => favorites ? host.favorite : host.lastConnectedAt)
    .sort((left, right) => (right.lastConnectedAt ?? "").localeCompare(left.lastConnectedAt ?? ""));
}
