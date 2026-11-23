import type { Terminal } from "@xterm/xterm";

export const terminalNormalScreenSequence = "\u001b[?47l";

export type TerminalStartScheduler = (callback: () => void) => void;

export function deferTerminalStart(
  start: () => void,
  schedule: TerminalStartScheduler = queueMicrotask,
): () => void {
  let active = true;
  schedule(() => {
    if (active) start();
  });
  return () => {
    active = false;
  };
}

/** 重连前恢复正常屏幕和默认终端状态，并保留原有输出 */
export function resetTerminalDisplayForReconnect(
  terminal: Pick<Terminal, "buffer" | "write">,
  isCurrent: () => boolean,
  onReady: () => void,
): void {
  // 等待旧输出处理完，再取消断线时未传完的控制序列
  terminal.write("\u0018", () => {
    if (!isCurrent()) return;
    const { active, normal } = terminal.buffer;
    const alternate = active.type === "alternate";
    const normalScreen = alternate ? terminalNormalScreenSequence : "";
    const restorePosition = alternate ? `\u001b[${normal.cursorY + 1};${normal.cursorX + 1}H` : "";
    const lineBreak = normal.cursorX > 0 ? "\r\n" : "";
    terminal.write(`${normalScreen}\u001b[!p${restorePosition}${lineBreak}`, () => {
      if (isCurrent()) onReady();
    });
  });
}
