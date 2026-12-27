import type { ToastNoticeInput } from "../../components/ToastViewport";
import type { FileTransferQueueItem } from "./transferTypes.ts";

type Translate = (text: string) => string;
type FailedFile = Pick<FileTransferQueueItem, "id" | "fileName">;
export type TransferNoticeInput = ToastNoticeInput & { failedTransfers?: readonly FailedFile[] };
export type TransferNotice = TransferNoticeInput & { id: number };

/** 只替换完整匹配的常见错误，保留路径和临时文件清理失败等附加信息 */
export function transferErrorText(error: string): string {
  const match = /^(?:读取|写入|刷新)传输数据失败：(Timeout|session closed)$/.exec(error);
  if (!match) return error;
  return match[1] === "Timeout"
    ? "传输超时，请检查网络后重试。"
    : "文件传输连接已断开，请重试。";
}

export function transferFailureNotice(
  t: Translate, failed: readonly FailedFile[], completed = 0,
): TransferNoticeInput {
  const message = completed > 0
    ? t("已完成 {completed} 个文件，{failed} 个失败。详情请查看传输队列。")
      .replace("{completed}", String(completed)).replace("{failed}", String(failed.length))
    : failed.length === 1
      ? t("失败文件：{name}。详情请查看传输队列。").replace("{name}", () => failed[0]!.fileName)
      : t("{count} 个文件传输失败，详情请查看传输队列。").replace("{count}", String(failed.length));
  return {
    kind: "error",
    title: t(completed > 0 ? "部分文件传输失败" : "文件传输失败"),
    message,
    failedTransfers: failed,
  };
}

/** 重试或清除部分记录后只提示剩下的失败项，保留原通知的关闭计时 */
export function dismissTransferFailures(notices: readonly TransferNotice[], ids: readonly string[], t: Translate): TransferNotice[] {
  const removed = new Set(ids);
  return notices.flatMap((notice) => {
    if (!notice.failedTransfers) return [notice];
    const remaining = notice.failedTransfers.filter((file) => !removed.has(file.id));
    if (remaining.length === notice.failedTransfers.length) return [notice];
    return remaining.length ? [{ ...notice, ...transferFailureNotice(t, remaining) }] : [];
  });
}
