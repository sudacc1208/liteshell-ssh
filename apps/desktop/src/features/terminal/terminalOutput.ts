import type { Terminal } from "@xterm/xterm";

type TerminalOutputTarget = Pick<Terminal, "buffer" | "refresh" | "rows" | "write">;

const terminalEscapeCharacter = String.fromCharCode(27);
const terminalCursorVisibleSequence = `${terminalEscapeCharacter}[?25h`;
const terminalBellCharacter = String.fromCharCode(7);
const outputFlushDelayMs = 16;
const maxBufferedTextLength = 8192;
const printablePromptEnd = new RegExp(`[#$][ \t]*(?:${terminalEscapeCharacter}\\[[0-9;:]*m[ \t]*)*$`);

export function refreshTerminalCursor(terminal: Pick<Terminal, "buffer" | "refresh" | "rows">) {
  const { baseY, cursorY, viewportY } = terminal.buffer.active;
  const cursorRow = baseY + cursorY - viewportY;
  if (cursorRow >= 0 && cursorRow < terminal.rows) terminal.refresh(cursorRow, cursorRow);
}

function showTerminalCursor(terminal: TerminalOutputTarget) {
  terminal.write(terminalCursorVisibleSequence, () => refreshTerminalCursor(terminal));
}

const harmlessShellPromptPrefix = new RegExp(`^(?:(?:${terminalEscapeCharacter}\\[\\?[0-9;]*[hl])|(?:${terminalEscapeCharacter}\\[0?m))*`);
const shellPromptControlSequences = new RegExp(
  `${terminalEscapeCharacter}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${terminalBellCharacter}]*(?:${terminalBellCharacter}|${terminalEscapeCharacter}\\\\))`,
  "g",
);
const sgrSequence = new RegExp(`${terminalEscapeCharacter}\\[([0-9;:]*)m`, "g");
const incompleteSgrSequence = new RegExp(`^${terminalEscapeCharacter}\\[[0-9;:]*$`);

/** 保持远端输出顺序，在短时间内合并可着色的片段 */
export class TerminalOutput {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private pending = "";
  private linePrefix = "";
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private awaitingEcho = false;
  private writeRevision = 0;
  private readonly activeAnsiStyles = new Set<string>();
  private pendingSgrSequence = "";
  private readonly terminal: TerminalOutputTarget;
  private readonly getTheme: () => "light" | "dark";
  private readonly onPromptDetected: (prompt: string) => void;

  private get ansiStyleMayBeActive() {
    return this.activeAnsiStyles.size > 0 || this.pendingSgrSequence.length > 0;
  }

  constructor(
    terminal: TerminalOutputTarget,
    getTheme: () => "light" | "dark",
    onPromptDetected: (prompt: string) => void,
  ) {
    this.terminal = terminal;
    this.getTheme = getTheme;
    this.onPromptDetected = onPromptDetected;
  }

  // 不保留输入内容，仅让下一段实际收到的回显跳过合并等待
  expectEcho() {
    this.awaitingEcho = true;
  }

  push(data: Uint8Array) {
    if (this.closed) return;
    const decoded = this.decoder.decode(data, { stream: true });
    if (!decoded) return;
    const echo = this.awaitingEcho && !/[\r\n]/.test(decoded);
    this.awaitingEcho = false;
    this.pending += decoded;
    this.writeCompleteLines();
    if (!this.pending) {
      this.clearFlushTimer();
      return;
    }

    if (this.writePrompt()) return;
    if (echo || this.pending.length > maxBufferedTextLength) {
      this.writePending();
      return;
    }

    // 从首个片段计时，后续的键盘回显不能延长等待
    this.flushTimer ??= setTimeout(() => this.writePending(), outputFlushDelayMs);
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.pending += this.decoder.decode();
    this.writeCompleteLines();
    if (!this.writePrompt()) this.writePending();
  }

  private writeCompleteLines() {
    const end = Math.max(this.pending.lastIndexOf("\r"), this.pending.lastIndexOf("\n")) + 1;
    if (!end) return;

    // 无跨包前缀和控制序列时，整批普通日志只做一次高亮替换，半行留给下一包
    if (!this.linePrefix && !this.ansiStyleMayBeActive) {
      const lines = this.pending.slice(0, end);
      if (!hasUnsupportedTerminalControl(lines)) {
        this.write(colorizeTerminalSeverityKeywords(lines));
        this.pending = this.pending.slice(end);
        return;
      }
    }

    const lineBreak = /\r\n|\r|\n/g;
    let consumed = 0;
    let batch = "";
    let match: RegExpExecArray | null;
    while ((match = lineBreak.exec(this.pending))) {
      const lineEnd = match.index + match[0].length;
      const text = this.pending.slice(consumed, lineEnd);
      const canHighlight = !this.linePrefix && !this.ansiStyleMayBeActive
        && !text.includes(terminalEscapeCharacter) && !hasUnsupportedTerminalControl(text);
      // 逐行判断远端样式，整批只编码和提交一次
      batch += canHighlight ? colorizeTerminalSeverityKeywords(text) : text;
      if (!canHighlight) this.trackAnsiStyles(text);
      this.linePrefix = "";
      consumed = lineEnd;
    }
    if (consumed > 0) {
      this.write(batch);
      this.pending = this.pending.slice(consumed);
    }
  }

  private writePending() {
    const line = this.linePrefix + this.pending;
    this.linePrefix = line.length <= maxBufferedTextLength ? line : "";
    this.trackAnsiStyles(this.pending);
    this.write(this.pending);
    this.pending = "";
    this.clearFlushTimer();
  }

  private write(text: string, onParsed?: () => void) {
    if (!text) return;
    this.writeRevision += 1;
    this.terminal.write(this.encoder.encode(text), onParsed);
  }

  private writePrompt(): boolean {
    const candidate = this.linePrefix + this.pending;
    if (!this.pending) return false;
    const prompt = recognizedShellPrompt(candidate);
    if (!prompt) return false;
    const canRestoreCursor = printablePromptEnd.test(candidate);
    const text = this.linePrefix ? this.pending : (colorizeShellPrompt(this.pending, this.getTheme()) ?? this.pending);
    this.linePrefix = "";
    this.pending = "";
    this.clearFlushTimer();
    this.trackAnsiStyles(text);
    const revision = this.writeRevision + 1;
    this.write(text, () => {
      if (this.closed || this.terminal.buffer.active.type !== "normal" || terminalInputLine(this.terminal) !== prompt) return;
      this.onPromptDetected(prompt);
      // 后续远端输出可能已经开始新的控制序列
      if (canRestoreCursor && this.writeRevision === revision) showTerminalCursor(this.terminal);
    });
    return true;
  }

  private trackAnsiStyles(text: string) {
    if (!this.pendingSgrSequence && !text.includes(terminalEscapeCharacter)) return;
    const combined = this.pendingSgrSequence + text;
    for (const match of combined.matchAll(sgrSequence)) {
      applySgrParameters(this.activeAnsiStyles, match[1] ?? "");
    }

    const escapeIndex = combined.lastIndexOf(terminalEscapeCharacter);
    const trailingSequence = escapeIndex < 0 ? "" : combined.slice(escapeIndex);
    if (incompleteSgrSequence.test(trailingSequence)) {
      if (trailingSequence.length <= 128) this.pendingSgrSequence = trailingSequence;
      else {
        this.pendingSgrSequence = "";
        this.activeAnsiStyles.add("other");
      }
    } else {
      this.pendingSgrSequence = "";
    }
  }

  private clearFlushTimer() {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }
}

export function terminalInputLine(terminal: Pick<Terminal, "buffer">): string {
  const { active } = terminal.buffer;
  let index = active.baseY + active.cursorY;
  let line = active.getLine(index);
  let text = line?.translateToString(false, 0, active.cursorX) ?? "";
  while (line?.isWrapped && index > 0 && text.length < maxBufferedTextLength) {
    line = active.getLine(--index);
    text = (line?.translateToString(false) ?? "") + text;
  }
  return text.trimEnd();
}

function applySgrParameters(activeStyles: Set<string>, parameters: string) {
  const parts = parameters === "" ? ["0"] : parameters.split(";");
  for (let index = 0; index < parts.length; index += 1) {
    const fields = (parts[index] ?? "").split(":");
    const code = Number(fields[0] || 0);
    if (code === 38 || code === 48 || code === 58) {
      activeStyles.add(code === 38 ? "foreground" : code === 48 ? "background" : "underlineColor");
      if (fields.length === 1) {
        const mode = Number(parts[index + 1] ?? 0);
        index += mode === 2 ? 4 : mode === 5 ? 2 : 0;
      }
      continue;
    }

    if (code === 4 && Number(fields[1]) === 0) {
      activeStyles.delete("underline");
      continue;
    }
    applySgrStyleCode(activeStyles, code);
  }
}

function applySgrStyleCode(activeStyles: Set<string>, code: number) {
  if (code === 0) {
    activeStyles.clear();
    return;
  }

  const activeStyle = activeSgrStyle(code);
  if (activeStyle) {
    activeStyles.add(activeStyle);
    return;
  }

  const resetStyle = resetSgrStyle(code);
  if (resetStyle) {
    activeStyles.delete(resetStyle);
    if (code === 23) activeStyles.delete("fraktur");
    return;
  }

  if (code !== 0) activeStyles.add("other");
}

function activeSgrStyle(code: number): string | null {
  if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) return "foreground";
  if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) return "background";

  switch (code) {
    case 1:
    case 2:
      return "intensity";
    case 3:
      return "italic";
    case 4:
    case 21:
      return "underline";
    case 5:
    case 6:
      return "blink";
    case 7:
      return "inverse";
    case 8:
      return "conceal";
    case 9:
      return "strike";
    default:
      return null;
  }
}

function resetSgrStyle(code: number): string | null {
  switch (code) {
    case 22:
      return "intensity";
    case 23:
      return "italic";
    case 24:
      return "underline";
    case 25:
      return "blink";
    case 27:
      return "inverse";
    case 28:
      return "conceal";
    case 29:
      return "strike";
    case 39:
      return "foreground";
    case 49:
      return "background";
    case 59:
      return "underlineColor";
    default:
      return null;
  }
}

function colorizeTerminalSeverityKeywords(text: string): string {
  return text.replace(/\b(CRITICAL|FATAL|ERROR|WARNING|WARN|INFO|DEBUG)\b/gi, (keyword) => {
    const normalized = keyword.toUpperCase();
    const color = normalized === "CRITICAL" || normalized === "FATAL" || normalized === "ERROR"
      ? "31;1"
      : normalized === "WARNING" || normalized === "WARN"
        ? "33;1"
        : normalized === "INFO" ? "36;1" : "90";
    return `${terminalEscapeCharacter}[${color}m${keyword}${terminalEscapeCharacter}[0m`;
  });
}

function hasUnsupportedTerminalControl(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 8 || (code >= 11 && code <= 12) || (code >= 14 && code <= 31) || (code >= 127 && code <= 159)) return true;
  }
  return false;
}

function colorizeShellPrompt(text: string, theme: "light" | "dark"): string | null {
  const prefix = harmlessShellPromptPrefix.exec(text)?.[0] ?? "";
  const originalPrompt = text.slice(prefix.length);
  const promptText = originalPrompt.replace(shellPromptControlSequences, "");
  if (promptText.includes(terminalEscapeCharacter)) return null;

  const match = /^([^@\s:]+@[^:\s]+)(:[^\r\n]*?)([#$])([ \t]*)$/.exec(promptText);
  if (!match) return null;
  const identity = match[1] ?? "";
  const path = match[2] ?? "";
  const marker = match[3] ?? "";
  const trailingSpace = match[4] ?? "";

  // 已有颜色或标题控制序列时保留服务器原始提示符
  if (originalPrompt !== promptText) return text;

  const colors = theme === "dark"
    ? { identity: "#67e8f9", path: "#93c5fd", root: "#f87171", user: "#4ade80" }
    : { identity: "#0f766e", path: "#2563eb", root: "#dc2626", user: "#15803d" };
  const colorize = (value: string, color: string) => {
    const red = Number.parseInt(color.slice(1, 3), 16);
    const green = Number.parseInt(color.slice(3, 5), 16);
    const blue = Number.parseInt(color.slice(5, 7), 16);
    return `\u001b[38;2;${red};${green};${blue}m${value}\u001b[39m`;
  };

  return `${prefix}${colorize(identity, colors.identity)}${colorize(path, colors.path)}${colorize(marker, marker === "#" ? colors.root : colors.user)}${trailingSpace}`;
}

function recognizedShellPrompt(text: string): string | null {
  const prefix = harmlessShellPromptPrefix.exec(text)?.[0] ?? "";
  const promptText = text.slice(prefix.length).replace(shellPromptControlSequences, "");
  if (hasUnsupportedTerminalControl(promptText)) return null;
  const recognized = /^([^@\s:]+@[^:\s]+):[^\r\n]*?[#$][ \t]*$/.test(promptText)
    || /^\[[^@\s\]]+@[^\s\]]+\s+[^\]\r\n]*\][#$][ \t]*$/.test(promptText);
  return recognized ? promptText.trimEnd() : null;
}

export function isRecognizedShellPrompt(text: string): boolean {
  return recognizedShellPrompt(text) !== null;
}
