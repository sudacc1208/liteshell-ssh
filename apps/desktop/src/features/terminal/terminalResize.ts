import type { Terminal } from "@xterm/xterm";

type TerminalSize = { cols: number; rows: number };
type ResizeSession = {
  id: string;
  applied: TerminalSize;
  latest: TerminalSize;
  sending: boolean;
};

/** 画布与字形网格必须使用相同的像素比例，允许边缘取整相差一个像素 */
export function matchesTerminalPixelRatio(
  css: Pick<DOMRectReadOnly, "width" | "height">,
  pixels: ResizeObserverSize | undefined,
  ratio: number,
): boolean {
  if (css.width <= 0 || css.height <= 0) return false;
  // 不提供物理像素尺寸时，xterm 直接使用 CSS 尺寸和设备比例
  if (!pixels) return true;
  return Math.abs(pixels.inlineSize - css.width * ratio) <= 1
    && Math.abs(pixels.blockSize - css.height * ratio) <= 1;
}

/** 以 SSH PTY 支持的尺寸排布终端 */
export function fitTerminalToPty(
  terminal: Pick<Terminal, "cols" | "rows" | "resize">,
  measured: TerminalSize | undefined,
): TerminalSize | undefined {
  if (!measured || !Number.isFinite(measured.cols) || !Number.isFinite(measured.rows)) return;
  const cols = Math.max(2, Math.min(500, Math.floor(measured.cols)));
  const rows = Math.max(2, Math.min(300, Math.floor(measured.rows)));
  if (terminal.cols !== cols || terminal.rows !== rows) terminal.resize(cols, rows);
  return { cols, rows };
}

function sameSize(left: TerminalSize, right: TerminalSize): boolean {
  return left.cols === right.cols && left.rows === right.rows;
}

/** 当前 SSH 会话只发送最新尺寸，每次等待上一个请求完成 */
export class TerminalResizeQueue {
  private session: ResizeSession | null = null;
  private readonly send: (sessionId: string, size: TerminalSize) => Promise<void>;
  private readonly report: (message: string) => void;

  constructor(send: (sessionId: string, size: TerminalSize) => Promise<void>, report: (message: string) => void) {
    this.send = send;
    this.report = report;
  }

  connect(id: string, initialSize: TerminalSize) {
    this.session = { id, applied: initialSize, latest: initialSize, sending: false };
  }

  disconnect() {
    this.session = null;
  }

  update(size: TerminalSize) {
    const session = this.session;
    if (!session) return;
    session.latest = size;
    if (!session.sending) void this.flush(session);
  }

  private async flush(session: ResizeSession) {
    session.sending = true;
    try {
      while (this.session === session && !sameSize(session.applied, session.latest)) {
        const size = session.latest;
        try {
          await this.send(session.id, size);
          session.applied = size;
        } catch (error) {
          if (this.session === session && sameSize(session.latest, size)) {
            this.report("终端尺寸同步失败：" + String(error));
            return;
          }
        }
      }
      if (this.session === session) this.report("");
    } finally {
      session.sending = false;
    }
  }
}
