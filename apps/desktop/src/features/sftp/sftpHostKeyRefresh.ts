export type SftpSessionHostReference = { clientKey: string; hostId: string };

/** 获取确认服务器主机密钥后需要刷新的 SFTP 会话 */
export function sftpSessionKeysForHostKeyConfirmation(
  sessions: readonly SftpSessionHostReference[],
  hostId: string,
): string[] {
  return [...new Set(sessions.filter((session) => session.hostId === hostId).map((session) => session.clientKey))];
}
