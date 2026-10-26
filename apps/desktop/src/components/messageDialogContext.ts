import { createContext, useContext } from "react";
import { MessageDialogQueue } from "./messageDialogQueue";

export const MessageDialogContext = createContext<MessageDialogQueue | null>(null);

/** 读取当前 WebView 的确认、提示和输入弹窗接口 */
export function useMessageDialogs() {
  const queue = useContext(MessageDialogContext);
  if (!queue) throw new Error("消息弹窗需要在 MessageDialogProvider 内使用");
  return queue;
}
