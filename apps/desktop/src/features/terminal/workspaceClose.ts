import { pendingTransfersForSession, transferBlocksClose, type QueuedFileTransfer } from "../sftp/transferTypes.ts";

export type CloseSession = {
  clientKey: string;
  sessionId: string;
  attempt: number;
  host: { id: string };
  hasRunningTask: boolean;
};

type CloseCheck<S extends CloseSession> = {
  sessions: { current: readonly S[] };
  transfers: { current: readonly QueuedFileTransfer[] };
  countPreviews: (clientKey?: string) => Promise<number>;
  confirmTasks: (running: S[]) => Promise<boolean>;
};

type CloseResult =
  | { kind: "allowed" | "cancelled" | "changed" }
  | { kind: "transfers"; count: number; sessionKey?: string; unsavedResume?: boolean }
  | { kind: "previews"; count: number };

/** 不传 clientKey 时检查整个工作区，单个标签只检查自己的传输、文件和任务 */
export async function checkWorkspaceClose<S extends CloseSession>(
  { sessions, transfers, countPreviews, confirmTasks }: CloseCheck<S>,
  clientKey?: string,
): Promise<CloseResult> {
  const targets = () => clientKey ? sessions.current.filter((s) => s.clientKey === clientKey) : sessions.current;
  const initial = targets();
  const target = clientKey ? initial[0] : undefined;
  if (clientKey && !target) return { kind: "cancelled" };

  const checkTransfers = (): CloseResult | null => {
    const pending = target
      ? pendingTransfersForSession(transfers.current, target.clientKey, target.host.id)
      : transfers.current.filter(transferBlocksClose);
    const first = pending.find((item) => item.status === "paused") ?? pending[0];
    if (!first) return null;
    const sessionKey = first.sessionKey ?? initial.find((s) => s.host.id === first.request.connectionId)?.clientKey;
    return { kind: "transfers", count: pending.length, sessionKey, ...(first.status === "paused" && { unsavedResume: true }) };
  };

  const pending = checkTransfers();
  if (pending) return pending;
  let confirmed: Set<string> | undefined;
  for (;;) {
    const previews = await countPreviews(clientKey);
    const current = targets();
    // 枚举窗口和等待确认期间都可能重连，旧确认不能用来关闭新会话
    if (current.length !== initial.length || current.some((session, i) =>
      session.clientKey !== initial[i]?.clientKey || session.sessionId !== initial[i]?.sessionId
      || session.attempt !== initial[i]?.attempt)) return { kind: "changed" };

    const latest = checkTransfers();
    if (latest) return latest;
    if (previews > 0) return { kind: "previews", count: previews };
    const running = current.filter((session) => session.hasRunningTask);
    if (!running.length) return { kind: "allowed" };
    if (confirmed) {
      const approved = confirmed;
      return { kind: running.every((session) => approved.has(session.clientKey)) ? "allowed" : "changed" };
    }
    if (!(await confirmTasks(running))) return { kind: "cancelled" };
    confirmed = new Set(running.map((session) => session.clientKey));
  }
}
