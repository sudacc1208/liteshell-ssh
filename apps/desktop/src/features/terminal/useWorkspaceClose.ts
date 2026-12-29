import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useMessageDialogs } from "../../components/messageDialogContext";
import { countRemoteTextFilePreviews } from "../sftp/remoteTextFilePreviews";
import type { QueuedFileTransfer } from "../sftp/transferTypes";
import { listenForMainWindowClose } from "./mainWindowClose";
import { checkWorkspaceClose, type CloseSession } from "./workspaceClose";

type WorkspaceCloseOptions<S extends CloseSession> = {
  sessions: RefObject<S[]>;
  transfers: RefObject<QueuedFileTransfer[]>;
  getLabel: (session: S) => string;
  showSession: (key: string, showTransfers: boolean) => void;
  t: (text: string) => string;
};

/** 标签和主窗口共用关闭检查，一次只显示一个关闭提示 */
export function useWorkspaceClose<S extends CloseSession>({
  sessions, transfers, getLabel, showSession, t,
}: WorkspaceCloseOptions<S>) {
  const dialogs = useMessageDialogs();
  const checking = useRef(false);

  async function canClose(clientKey?: string) {
    if (checking.current || dialogs.getSnapshot().active) return false;
    checking.current = true;
    const title = t(clientKey ? "关闭会话" : "退出 LiteShell");
    try {
      const result = await checkWorkspaceClose({
        sessions,
        transfers,
        countPreviews: isTauri() ? countRemoteTextFilePreviews : async () => 0,
        confirmTasks: (running) => dialogs.confirm({
          title,
          kind: "warning",
          message: clientKey
            ? t("关闭「{name}」可能中断正在运行的命令。确定关闭吗？").replace("{name}", () => getLabel(running[0]!))
            : t("退出可能中断 {count} 个会话中正在运行的命令。确定退出吗？").replace("{count}", String(running.length)),
        }),
      }, clientKey);
      if (result.kind === "allowed") return true;
      if (result.kind === "cancelled") return false;
      let message = t("会话状态已变化，请检查后再试。");
      if (result.kind === "transfers") {
        if (result.sessionKey) showSession(result.sessionKey, true);
        message = result.unsavedResume
          ? t("暂停的传输尚未保存，请先继续传输或放弃续传，再关闭会话或退出。")
          : t(clientKey
            ? "此会话仍有 {count} 项未完成文件传输。请先在传输面板等待完成或取消，再关闭会话。"
            : "还有 {count} 项文件传输未完成。请在传输面板等待完成或取消后再退出。").replace("{count}", String(result.count));
      } else if (result.kind === "previews") {
        if (clientKey) showSession(clientKey, false);
        message = t(clientKey
          ? "此会话仍有 {count} 个远程文件窗口打开。请先关闭文件窗口，再关闭会话。"
          : "还有 {count} 个远程文件窗口。请先保存修改并关闭文件窗口，再退出。").replace("{count}", String(result.count));
      }
      await dialogs.alert({ title, message, kind: "warning" });
      return false;
    } catch (reason) {
      await dialogs.alert({ title, message: t("检查远程文件窗口失败：") + String(reason), kind: "error" });
      return false;
    } finally {
      checking.current = false;
    }
  }

  const canQuit = useEffectEvent(() => canClose());
  const reportError = useEffectEvent((reason: unknown) => {
    void dialogs.alert({ title: t("退出 LiteShell"), message: t("无法处理窗口关闭请求：") + String(reason), kind: "error" });
  });
  useEffect(() => {
    if (isTauri()) return listenForMainWindowClose(getCurrentWindow(), () => canQuit(), (reason) => reportError(reason));
  }, []);

  return canClose;
}
