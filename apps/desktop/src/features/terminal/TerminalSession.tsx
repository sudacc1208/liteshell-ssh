import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Search, X } from "lucide-react";
import { MAX_AUTO_RECONNECT_ATTEMPTS, ReconnectScheduler } from "./reconnectPolicy";
import { deferTerminalStart, resetTerminalDisplayForReconnect } from "./terminalStartLifecycle";
import { consumeTerminalCommandHistoryInput } from "./terminalCommandHistory";
import { insertTerminalText } from "./terminalTextInsertion";
import { useLocaleText } from "../../lib/localization";

type TerminalStartResult =
  | { status: "connected"; sessionId: string }
  | { status: "authentication_rejected" }
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string };

type TerminalStreamMessage =
  | { type: "data"; data: number[] }
  | { type: "closed"; reason: string | null; retryable: boolean };

type TerminalTextInsertRequest = { requestId: number; clientKey: string; text: string };
type TerminalHost = { id: string };

export type TerminalSessionResult =
  | { status: "connected"; sessionId: string }
  | { status: "authentication_rejected" }
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string }
  | { status: "failed"; message: string };

export function TerminalSession({
  clientKey,
  host,
  attempt,
  autoReconnect,
  active,
  fontSize,
  fontFamily,
  theme,
  cursorStyle,
  cursorBlink,
  scrollbackLines,
  message,
  searchRequest,
  onSearchOpenChange,
  insertTextRequest,
  onStarted,
  onClosed,
  onReconnect,
    onTaskActivityChange,
    onCommandExecuted,
}: {
  clientKey: string;
  host: TerminalHost;
  attempt: number;
  autoReconnect: boolean;
  active: boolean;
  fontSize: number;
  fontFamily: string;
  theme: "light" | "dark";
  cursorStyle: "block" | "underline" | "bar";
  cursorBlink: boolean;
  scrollbackLines: number;
  message: string;
  searchRequest: number;
  onSearchOpenChange: (clientKey: string, open: boolean) => void;
  insertTextRequest: TerminalTextInsertRequest | null;
  onStarted: (clientKey: string, result: TerminalSessionResult) => void;
  onClosed: (clientKey: string, reason: string | null) => void;
  onReconnect: (clientKey: string) => void;
    onTaskActivityChange: (clientKey: string, hasRunningTask: boolean) => void;
    onCommandExecuted: (clientKey: string, command: string) => void;
}) {
  const t = useLocaleText();
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastSearchRequestRef = useRef(0);
  const lastInsertTextRequestRef = useRef(0);
  const promptColorizerRef = useRef<ShellPromptColorizer | null>(null);
  const shellPromptDetectedRef = useRef(false);
  const commandHistoryDraftRef = useRef("");
  const commandHistoryCaptureRef = useRef(false);
  const sessionIdRef = useRef("");
  const fontFamilyRef = useRef(fontFamily);
  const themeRef = useRef(theme);
  const cursorStyleRef = useRef(cursorStyle);
  const cursorBlinkRef = useRef(cursorBlink);
  const scrollbackLinesRef = useRef(scrollbackLines);
  const inputQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [reconnectScheduler] = useState(
    () => new ReconnectScheduler({
      setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
      clearTimeout: (timerId) => window.clearTimeout(timerId),
    }),
  );
  useLayoutEffect(() => {
    themeRef.current = theme;
    const terminal = terminalRef.current;
    if (terminal) terminal.options.theme = terminalTheme(theme);
  }, [theme]);
  useLayoutEffect(() => {
    cursorStyleRef.current = cursorStyle;
    cursorBlinkRef.current = cursorBlink;
    const terminal = terminalRef.current;
    if (!terminal) return;
    applyTerminalCursorPreferences(terminal, cursorStyle, cursorBlink);
  }, [cursorBlink, cursorStyle]);
  const resizeRequestRef = useRef(0);
  const [resizeError, setResizeError] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{ resultIndex: number; resultCount: number } | null>(null);
  const automaticAttemptRef = useRef(false);
  const autoReconnectRef = useRef(autoReconnect);
  const onStartedRef = useRef(onStarted);
  const onClosedRef = useRef(onClosed);
  const onReconnectRef = useRef(onReconnect);
  const onTaskActivityChangeRef = useRef(onTaskActivityChange);
  const onCommandExecutedRef = useRef(onCommandExecuted);

  const fitTerminal = useCallback((fitAddon: FitAddon) => {
    try {
      fitAddon.fit();
      return true;
    } catch (error) {
      setResizeError(`终端显示尺寸调整失败：${String(error)}`);
      return false;
    }
  }, []);

  const syncTerminalSize = useCallback((sessionId: string, columns: number, rows: number) => {
    const requestId = ++resizeRequestRef.current;
    void invoke<void>("resize_terminal", { sessionId, columns, rows })
      .then(() => {
        if (resizeRequestRef.current === requestId) setResizeError("");
      })
      .catch((error: unknown) => {
        if (resizeRequestRef.current === requestId) setResizeError(`终端尺寸同步失败：${String(error)}`);
      });
  }, []);

  const findMatch = useCallback((term: string, direction: "next" | "previous") => {
    const searchAddon = searchAddonRef.current;
    if (!searchAddon || !term) return;
    const found = direction === "next"
      ? searchAddon.findNext(term, terminalSearchOptions(theme))
      : searchAddon.findPrevious(term, terminalSearchOptions(theme));
    if (!found) setSearchResult({ resultIndex: -1, resultCount: 0 });
  }, [theme]);

  useEffect(() => {
    onStartedRef.current = onStarted;
    onClosedRef.current = onClosed;
    onReconnectRef.current = onReconnect;
    onTaskActivityChangeRef.current = onTaskActivityChange;
    onCommandExecutedRef.current = onCommandExecuted;
    autoReconnectRef.current = autoReconnect;
    if (!autoReconnect) reconnectScheduler.cancelRetry(true);
  }, [autoReconnect, onClosed, onCommandExecuted, onReconnect, onStarted, onTaskActivityChange, reconnectScheduler]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const terminal = new Terminal({
      cursorBlink: cursorBlinkRef.current,
      cursorStyle: cursorStyleRef.current,
      cursorInactiveStyle: cursorStyleRef.current,
      convertEol: false,
      fontFamily: fontFamilyRef.current,
      fontSize: 14,
      scrollback: scrollbackLinesRef.current,
      theme: terminalTheme(themeRef.current),
    });
    const fitAddon = new FitAddon();
    const searchAddon = new SearchAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(searchAddon);
    terminal.open(container);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;
    const searchResultsListener = searchAddon.onDidChangeResults((result) => setSearchResult(result));

    const sendInput = (value: string) => {
      const sessionId = sessionIdRef.current;
      if (!sessionId) return;
        trackCommandHistoryInput(value);
      if (shellPromptDetectedRef.current && !/[\r\n]/.test(value)) {
        terminal.focus();
        showTerminalCursor(terminal);
      }
      if (shellPromptDetectedRef.current && /[\r\n]/.test(value)) {
        shellPromptDetectedRef.current = false;
        onTaskActivityChangeRef.current(clientKey, true);
      }
      const bytes = new TextEncoder().encode(value);
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        const chunk = Array.from(bytes.subarray(offset, offset + 64 * 1024));
        inputQueueRef.current = inputQueueRef.current
          .then(() => invoke<void>("write_terminal", { sessionId, data: chunk }))
          .catch((error: unknown) => terminal.write(`\r\n[${tRef.current("发送终端输入失败：")}${String(error)}]\r\n`));
      }
    };

      const trackCommandHistoryInput = (value: string) => {
        const activeBuffer = terminal.buffer.active;
        const promptLine = activeBuffer.getLine(activeBuffer.baseY + activeBuffer.cursorY)?.translateToString(true) ?? "";
        if (!shellPromptDetectedRef.current && isRecognizedShellPrompt(promptLine)) {
          shellPromptDetectedRef.current = true;
          commandHistoryDraftRef.current = "";
          commandHistoryCaptureRef.current = true;
        }
        const update = consumeTerminalCommandHistoryInput({
          shellPromptDetected: shellPromptDetectedRef.current,
          capture: commandHistoryCaptureRef.current,
          draft: commandHistoryDraftRef.current,
        }, value);
        shellPromptDetectedRef.current = update.state.shellPromptDetected;
        commandHistoryCaptureRef.current = update.state.capture;
        commandHistoryDraftRef.current = update.state.draft;
        update.commands.forEach((command) => onCommandExecutedRef.current(clientKey, command));
      };

    terminal.onData(sendInput);
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.type === "keydown" && (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        return true;
      }
      if (event.type === "keydown" && event.ctrlKey && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setSearchOpen(true);
        searchInputRef.current?.focus();
        return false;
      }
      if (event.type !== "keydown" || !event.ctrlKey || !event.shiftKey) return true;
      if (event.key.toLowerCase() === "c" && terminal.hasSelection()) {
        event.preventDefault();
        void navigator.clipboard?.writeText(terminal.getSelection()).catch(() => {});
        return false;
      }
      if (event.key.toLowerCase() === "v") {
        event.preventDefault();
        void navigator.clipboard?.readText().then((text) => sendInput(text)).catch(() => {});
        return false;
      }
      return true;
    });

    const fitAndResize = () => {
      if (!container.clientWidth || !container.clientHeight) return;
      if (!fitTerminal(fitAddon)) return;
      const sessionId = sessionIdRef.current;
      if (sessionId && terminal.cols > 1 && terminal.rows > 1) {
        syncTerminalSize(sessionId, terminal.cols, terminal.rows);
      }
    };
    const resizeObserver = new ResizeObserver(fitAndResize);
    resizeObserver.observe(container);
    requestAnimationFrame(fitAndResize);

    return () => {
      resizeObserver.disconnect();
      reconnectScheduler.dispose();
      searchResultsListener.dispose();
      promptColorizerRef.current?.dispose();
      promptColorizerRef.current = null;
      const sessionId = sessionIdRef.current;
      sessionIdRef.current = "";
      resizeRequestRef.current += 1;
      if (sessionId) void invoke("close_terminal", { sessionId }).catch(() => {});
      searchAddon.dispose();
      searchAddonRef.current = null;
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [clientKey, fitTerminal, reconnectScheduler, syncTerminalSize]);

  useEffect(() => {
    const request = insertTextRequest;
    if (!active || !request || request.clientKey !== clientKey || lastInsertTextRequestRef.current === request.requestId) return;
    lastInsertTextRequestRef.current = request.requestId;
    const terminal = terminalRef.current;
    if (sessionIdRef.current && terminal) insertTerminalText(terminal, request.text);
  }, [active, clientKey, insertTextRequest]);

  useEffect(() => {
    if (!active || searchRequest === 0 || lastSearchRequestRef.current === searchRequest) return;
    lastSearchRequestRef.current = searchRequest;
    setSearchOpen(true);
  }, [active, searchRequest]);

  useEffect(() => {
    onSearchOpenChange(clientKey, searchOpen);
  }, [clientKey, onSearchOpenChange, searchOpen]);

  useEffect(() => () => onSearchOpenChange(clientKey, false), [clientKey, onSearchOpenChange]);

  useEffect(() => {
    if (searchQuery) findMatch(searchQuery, "next");
    else searchAddonRef.current?.clearDecorations();
  }, [findMatch, searchQuery]);

  useEffect(() => {
    if (!searchOpen || !active) return;
    const focusFrame = requestAnimationFrame(() => {
      if (active) searchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(focusFrame);
  }, [active, searchOpen]);

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    searchAddonRef.current?.clearDecorations();
    setSearchResult(null);
    terminalRef.current?.focus();
  };

  const searchResultLabel = !searchQuery
    ? ""
    : !searchResult
      ? t("查找中")
      : searchResult.resultCount === 0
        ? t("无匹配")
        : searchResult.resultIndex < 0
          ? `${searchResult.resultCount} ${t("条以上")}`
          : `${searchResult.resultIndex + 1} / ${searchResult.resultCount}`;

  useEffect(() => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    if (!terminal || !fitAddon) return;
    fontFamilyRef.current = fontFamily;
    scrollbackLinesRef.current = scrollbackLines;
    terminal.options.fontSize = fontSize;
    terminal.options.fontFamily = fontFamily;
    terminal.options.scrollback = scrollbackLines;
    requestAnimationFrame(() => {
      if (containerRef.current?.clientWidth && containerRef.current.clientHeight) {
        if (!fitTerminal(fitAddon)) return;
        if (sessionIdRef.current) {
          syncTerminalSize(sessionIdRef.current, terminal.cols, terminal.rows);
        }
      }
    });
  }, [fitTerminal, fontFamily, fontSize, scrollbackLines, syncTerminalSize]);

  useEffect(() => {
    if (!active) return;
    const fitAddon = fitAddonRef.current;
    const terminal = terminalRef.current;
    if (!fitAddon || !terminal) return;
    const focusFrame = requestAnimationFrame(() => {
      if (!active) return;
      if (containerRef.current?.clientWidth && containerRef.current.clientHeight) {
        if (!fitTerminal(fitAddon)) return;
        if (sessionIdRef.current) {
          syncTerminalSize(sessionIdRef.current, terminal.cols, terminal.rows);
        }
        if (!searchOpen) terminal.focus();
      }
    });
    return () => cancelAnimationFrame(focusFrame);
  }, [active, fitTerminal, searchOpen, syncTerminalSize]);

  useEffect(() => {
    let disposed = false;
    const terminal = terminalRef.current;
    if (!terminal) return;
    shellPromptDetectedRef.current = false;
      commandHistoryDraftRef.current = "";
      commandHistoryCaptureRef.current = false;
    onTaskActivityChangeRef.current(clientKey, false);
    const isAutomaticAttempt = automaticAttemptRef.current;
    automaticAttemptRef.current = false;
    if (!isAutomaticAttempt) reconnectScheduler.resetAttempts();

    const scheduleReconnect = () => {
      reconnectScheduler.schedule(autoReconnectRef.current, disposed, {
        onScheduled: (attempt, delayMs) => onStartedRef.current(clientKey, {
          status: "failed",
          message: `连接中断，将在 ${Math.ceil(delayMs / 1000)} 秒后自动重连（${attempt}/${MAX_AUTO_RECONNECT_ATTEMPTS}）`,
        }),
        onRetry: () => {
          automaticAttemptRef.current = true;
          onReconnectRef.current(clientKey);
        },
        onExhausted: () => onStartedRef.current(clientKey, {
          status: "failed",
          message: `自动重连失败 ${MAX_AUTO_RECONNECT_ATTEMPTS} 次，请手动重连`,
        }),
      });
    };

    let channelClosed = false;
    const output = new Channel<TerminalStreamMessage>();
    const promptColorizer = new ShellPromptColorizer(terminal, () => themeRef.current, () => {
      shellPromptDetectedRef.current = true;
        commandHistoryDraftRef.current = "";
        commandHistoryCaptureRef.current = true;
      onTaskActivityChangeRef.current(clientKey, false);
    });
    promptColorizerRef.current = promptColorizer;
    output.onmessage = (event) => {
      if (disposed) return;
      if (event.type === "data") promptColorizer.push(Uint8Array.from(event.data));
      else {
        promptColorizer.flush();
        channelClosed = true;
        resizeRequestRef.current += 1;
        shellPromptDetectedRef.current = false;
          commandHistoryDraftRef.current = "";
          commandHistoryCaptureRef.current = false;
        onTaskActivityChangeRef.current(clientKey, false);
        reconnectScheduler.cancelStableReset();
        sessionIdRef.current = "";
        onClosedRef.current(clientKey, event.reason);
        if (event.retryable) scheduleReconnect();
      }
    };

    const startTerminal = () => {
      void invoke<TerminalStartResult>("start_terminal", {
        id: host.id,
        columns: Math.max(2, terminal.cols),
        rows: Math.max(2, terminal.rows),
        outputChannel: output,
      }).then((result) => {
        if (disposed) {
          if (result.status === "connected") void invoke("close_terminal", { sessionId: result.sessionId }).catch(() => {});
          return;
        }
        if (result.status === "connected") {
          if (channelClosed) {
            void invoke("close_terminal", { sessionId: result.sessionId }).catch(() => {});
            return;
          }
          sessionIdRef.current = result.sessionId;
          resizeRequestRef.current += 1;
          setResizeError("");
          reconnectScheduler.resetAttemptsAfter(30000);
          const fitAddon = fitAddonRef.current;
          if (fitAddon && terminal.cols > 1 && terminal.rows > 1) {
            if (fitTerminal(fitAddon)) syncTerminalSize(result.sessionId, terminal.cols, terminal.rows);
          }
          onStartedRef.current(clientKey, result);
        } else onStartedRef.current(clientKey, result);
      }).catch((error: unknown) => {
        if (!disposed) {
          if (isAutomaticAttempt && autoReconnectRef.current) scheduleReconnect();
          else onStartedRef.current(clientKey, { status: "failed", message: String(error) });
        }
      });
    };

    const cancelScheduledStart = deferTerminalStart(() => {
      if (attempt === 0) {
        startTerminal();
        return;
      }
      resetTerminalDisplayForReconnect(terminal, () => !disposed, () => {
        applyTerminalCursorPreferences(terminal, cursorStyleRef.current, cursorBlinkRef.current);
        refreshTerminalCursor(terminal);
        startTerminal();
      });
    });

    return () => {
      disposed = true;
      cancelScheduledStart();
      reconnectScheduler.cancelRetry(false);
      promptColorizer.dispose();
      if (promptColorizerRef.current === promptColorizer) promptColorizerRef.current = null;
    };
  }, [attempt, clientKey, fitTerminal, host.id, reconnectScheduler, syncTerminalSize]);

  return <div className="terminal-session-view">
    <div ref={containerRef} className="terminal-session-screen" aria-label={t("SSH 交互终端")} />
    {searchOpen && <div className="terminal-search-bar" role="search" aria-label={t("搜索终端输出")}>
      <Search size={16} aria-hidden="true" />
      <input ref={searchInputRef} type="text" autoComplete="off" spellCheck={false} value={searchQuery} aria-label={t("搜索终端输出")} placeholder={t("查找终端输出")} onChange={(event) => {
        setSearchQuery(event.target.value);
        if (!event.target.value) setSearchResult(null);
      }} onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          findMatch(searchQuery, event.shiftKey ? "previous" : "next");
        } else if (event.ctrlKey && event.key.toLowerCase() === "f") {
          event.preventDefault();
        }
      }} />
      <span className={`terminal-search-count${searchResult?.resultCount === 0 && searchQuery ? " empty" : ""}`} aria-live="polite">{searchResultLabel}</span>
      <button type="button" className="terminal-search-action" aria-label={t("上一个匹配项")} data-tooltip={t("上一个匹配项（Shift+Enter）")} disabled={!searchQuery} onClick={() => findMatch(searchQuery, "previous")}><ArrowUp size={16} /></button>
      <button type="button" className="terminal-search-action" aria-label={t("下一个匹配项")} data-tooltip={t("下一个匹配项（Enter）")} disabled={!searchQuery} onClick={() => findMatch(searchQuery, "next")}><ArrowDown size={16} /></button>
      <button type="button" className="terminal-search-close" aria-label={t("关闭搜索")} onClick={closeSearch}><X size={16} /></button>
    </div>}
    {message && <div className="terminal-session-message" role="status"><span>{t(message)}</span></div>}
    {!message && resizeError && <div className="terminal-session-warning" role="alert">{t(resizeError)}</div>}
  </div>;
}

function terminalSearchOptions(theme: "light" | "dark") {
  return {
    caseSensitive: false,
    incremental: true,
    decorations: theme === "dark"
      ? {
          matchBackground: "#6b5500",
          matchBorder: "#fbbf24",
          matchOverviewRuler: "#fbbf24",
          activeMatchBackground: "#1d4ed8",
          activeMatchBorder: "#93c5fd",
          activeMatchColorOverviewRuler: "#60a5fa",
        }
      : {
          matchBackground: "#fef08a",
          matchBorder: "#d97706",
          matchOverviewRuler: "#d97706",
          activeMatchBackground: "#bfdbfe",
          activeMatchBorder: "#2563eb",
          activeMatchColorOverviewRuler: "#1d4ed8",
        },
  };
}

function terminalTheme(theme: "light" | "dark") {
  return theme === "dark"
    ? { background: "#202a38", foreground: "#ffffff", cursor: "#ffffff", selectionBackground: "#4979ad", selectionInactiveBackground: "#4979ad" }
    : { background: "#ffffff", foreground: "#000000", cursor: "#000000", selectionBackground: "#6f9fd6", selectionInactiveBackground: "#6f9fd6" };
}

/** 给常见 Shell 提示符和纯文本状态词着色 */
const terminalEscapeCharacter = String.fromCharCode(27);
const terminalCursorVisibleSequence = `${terminalEscapeCharacter}[?25h`;
const terminalBellCharacter = String.fromCharCode(7);

function applyTerminalCursorPreferences(terminal: Terminal, style: NonNullable<Terminal["options"]["cursorStyle"]>, blink: boolean) {
  terminal.options.cursorStyle = style;
  terminal.options.cursorInactiveStyle = style;
  terminal.options.cursorBlink = blink;
}

function refreshTerminalCursor(terminal: Terminal) {
  const { baseY, cursorY, viewportY } = terminal.buffer.active;
  const cursorRow = baseY + cursorY - viewportY;
  if (cursorRow >= 0 && cursorRow < terminal.rows) terminal.refresh(cursorRow, cursorRow);
}

function showTerminalCursor(terminal: Terminal) {
  terminal.write(terminalCursorVisibleSequence, () => refreshTerminalCursor(terminal));
}

const harmlessShellPromptPrefix = new RegExp(`^(?:(?:${terminalEscapeCharacter}\\[\\?[0-9;]*[hl])|(?:${terminalEscapeCharacter}\\[0?m))*`);
const shellPromptControlSequences = new RegExp(
  `${terminalEscapeCharacter}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${terminalBellCharacter}]*(?:${terminalBellCharacter}|${terminalEscapeCharacter}\\\\))`,
  "g",
);

class ShellPromptColorizer {
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private pending = "";
  private flushTimer: number | null = null;
  private readonly activeAnsiStyles = new Set<string>();
  private pendingSgrSequence = "";

  private get ansiStyleMayBeActive() {
    return this.activeAnsiStyles.size > 0 || this.pendingSgrSequence.length > 0;
  }

  constructor(
    private readonly terminal: Terminal,
    private readonly getTheme: () => "light" | "dark",
    private readonly onPromptDetected: () => void,
  ) {}

  push(data: Uint8Array) {
    this.pending += this.decoder.decode(data, { stream: true });
    this.writeCompleteLines();
    if (!this.pending) return;

    const prompt = colorizeShellPrompt(this.pending, this.getTheme());
    if (prompt || isRecognizedShellPrompt(this.pending)) {
      this.clearFlushTimer();
      this.onPromptDetected();
      this.writeShellPrompt(prompt ?? this.pending);
      this.pending = "";
      return;
    }

    if (this.pending.length > 8192) {
      this.writePending();
      return;
    }
    this.scheduleFlush();
  }

  flush() {
    this.pending += this.decoder.decode();
    this.writeCompleteLines();
    const prompt = colorizeShellPrompt(this.pending, this.getTheme());
    const isPrompt = Boolean(prompt) || isRecognizedShellPrompt(this.pending);
    if (isPrompt) this.onPromptDetected();
    if (isPrompt) this.writeShellPrompt(prompt ?? this.pending);
    else this.writeCompleteLine(this.pending);
    this.pending = "";
    this.clearFlushTimer();
  }

  dispose() {
    this.flush();
  }

  private writeCompleteLines() {
    const lineBreak = /\r\n|\r|\n/g;
    let consumed = 0;
    let match: RegExpExecArray | null;
    while ((match = lineBreak.exec(this.pending))) {
      const end = match.index + match[0].length;
      this.writeCompleteLine(this.pending.slice(consumed, end));
      consumed = end;
    }
    if (consumed > 0) this.pending = this.pending.slice(consumed);
  }

  private writePending() {
    this.write(this.pending);
    this.pending = "";
    this.clearFlushTimer();
  }

  private write(text: string) {
    if (!text) return;
    this.terminal.write(this.encoder.encode(text));
    this.trackAnsiStyles(text);
  }

  private writeShellPrompt(text: string) {
    this.write(text);
    showTerminalCursor(this.terminal);
  }

  private trackAnsiStyles(text: string) {
    const combined = this.pendingSgrSequence + text;
    const sgrSequence = new RegExp(`${terminalEscapeCharacter}\\[([0-9;:]*)m`, "g");
    for (const match of combined.matchAll(sgrSequence)) {
      applySgrParameters(this.activeAnsiStyles, match[1] ?? "");
    }

    const escapeIndex = combined.lastIndexOf(terminalEscapeCharacter);
    const trailingSequence = escapeIndex < 0 ? "" : combined.slice(escapeIndex);
    if (new RegExp(`^${terminalEscapeCharacter}\\[[0-9;:]*$`).test(trailingSequence)) {
      if (trailingSequence.length <= 128) this.pendingSgrSequence = trailingSequence;
      else {
        this.pendingSgrSequence = "";
        this.activeAnsiStyles.add("other");
      }
    } else {
      this.pendingSgrSequence = "";
    }
  }

  private writeCompleteLine(text: string) {
    const containsUnsupportedControl = hasUnsupportedTerminalControl(text);
    const canHighlight = !this.ansiStyleMayBeActive && !text.includes(terminalEscapeCharacter) && !containsUnsupportedControl;
    this.write(canHighlight ? colorizeTerminalSeverityKeywords(text) : text);
  }

  private scheduleFlush() {
    this.clearFlushTimer();
    this.flushTimer = window.setTimeout(() => {
      this.flushTimer = null;
      const prompt = colorizeShellPrompt(this.pending, this.getTheme());
      const isPrompt = Boolean(prompt) || isRecognizedShellPrompt(this.pending);
      if (isPrompt) this.onPromptDetected();
      if (isPrompt) this.writeShellPrompt(prompt ?? this.pending);
      else this.write(this.pending);
      this.pending = "";
    }, 60);
  }

  private clearFlushTimer() {
    if (this.flushTimer !== null) window.clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }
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
    if (code <= 8 || (code >= 11 && code <= 12) || (code >= 14 && code <= 31) || code === 127) return true;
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

function isRecognizedShellPrompt(text: string): boolean {
  const prefix = harmlessShellPromptPrefix.exec(text)?.[0] ?? "";
  const promptText = text.slice(prefix.length).replace(shellPromptControlSequences, "");
  if (promptText.includes(terminalEscapeCharacter)) return false;
  return /^([^@\s:]+@[^:\s]+):[^\r\n]*?[#$][ \t]*$/.test(promptText)
    || /^\[[^@\s\]]+@[^\s\]]+\s+[^\]\r\n]*\][#$][ \t]*$/.test(promptText);
}
