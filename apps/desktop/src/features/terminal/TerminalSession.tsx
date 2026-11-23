import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal } from "@xterm/xterm";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Search, X } from "lucide-react";
import { MAX_AUTO_RECONNECT_ATTEMPTS, ReconnectScheduler } from "./reconnectPolicy";
import { deferTerminalStart, resetTerminalDisplayForReconnect } from "./terminalStartLifecycle";
import { consumeTerminalCommandHistoryInput } from "./terminalCommandHistory";
import { isRecognizedShellPrompt, refreshTerminalCursor, terminalInputLine, TerminalOutput } from "./terminalOutput";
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
  connected,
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
  connected: boolean;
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
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const lastSearchRequestRef = useRef(0);
  const lastInsertTextRequestRef = useRef(0);
  const terminalOutputRef = useRef<TerminalOutput | null>(null);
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
  const [inputError, setInputError] = useState("");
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
      // SearchAddon 需要使用 xterm 的搜索结果高亮接口
      allowProposedApi: true,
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

    const trackCommandHistoryInput = (value: string) => {
      if (!shellPromptDetectedRef.current && terminal.buffer.active.type === "normal"
        && isRecognizedShellPrompt(terminalInputLine(terminal))) {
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

    const sendInput = (value: string) => {
      const sessionId = sessionIdRef.current;
      if (!sessionId || !value) return;
      trackCommandHistoryInput(value);
      if (shellPromptDetectedRef.current && !value.startsWith("\u001b[200~") && /[\r\n]/.test(value)) {
        shellPromptDetectedRef.current = false;
        onTaskActivityChangeRef.current(clientKey, true);
      }
      setInputError("");
      const bytes = new TextEncoder().encode(value);
      for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
        const chunk = Array.from(bytes.subarray(offset, offset + 64 * 1024));
        inputQueueRef.current = inputQueueRef.current
          .then(() => {
            if (sessionIdRef.current === sessionId) return invoke<void>("write_terminal", { sessionId, data: chunk });
          })
          .catch((error: unknown) => {
            if (sessionIdRef.current === sessionId) setInputError(`发送终端输入失败：${String(error)}`);
          });
      }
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
        const sessionId = sessionIdRef.current;
        if (sessionId) {
          void navigator.clipboard?.readText().then((text) => {
            if (sessionIdRef.current === sessionId) terminal.paste(text);
          }).catch(() => {});
        }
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
    const fitFrame = requestAnimationFrame(fitAndResize);

    return () => {
      cancelAnimationFrame(fitFrame);
      resizeObserver.disconnect();
      reconnectScheduler.dispose();
      searchResultsListener.dispose();
      terminalOutputRef.current?.dispose();
      terminalOutputRef.current = null;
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
    const fitFrame = requestAnimationFrame(() => {
      if (containerRef.current?.clientWidth && containerRef.current.clientHeight) {
        if (!fitTerminal(fitAddon)) return;
        if (sessionIdRef.current) {
          syncTerminalSize(sessionIdRef.current, terminal.cols, terminal.rows);
        }
      }
    });
    return () => cancelAnimationFrame(fitFrame);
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
    // 重连按钮退出后浏览器可能将焦点留在页面主体
    if (!active || !connected || document.activeElement !== document.body) return;
    if (searchOpen) searchInputRef.current?.focus();
    else terminalRef.current?.focus();
  }, [active, connected, searchOpen]);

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
    let startupOutput: Uint8Array[] | undefined = [];
    const output = new Channel<TerminalStreamMessage>();
    const terminalOutput = new TerminalOutput(terminal, () => themeRef.current, () => {
      shellPromptDetectedRef.current = true;
        commandHistoryDraftRef.current = "";
        commandHistoryCaptureRef.current = true;
      onTaskActivityChangeRef.current(clientKey, false);
    });
    terminalOutputRef.current = terminalOutput;
    const flushStartupOutput = () => {
      startupOutput?.forEach((chunk) => terminalOutput.push(chunk));
      startupOutput = undefined;
    };
    output.onmessage = (event) => {
      if (disposed || channelClosed) return;
      if (event.type === "data") {
        const chunk = Uint8Array.from(event.data);
        // 输出可能先于启动命令返回，等到有会话 ID 后才能回送光标位置等答复
        if (startupOutput) startupOutput.push(chunk);
        else terminalOutput.push(chunk);
      } else {
        flushStartupOutput();
        terminalOutput.dispose();
        channelClosed = true;
        resizeRequestRef.current += 1;
        shellPromptDetectedRef.current = false;
          commandHistoryDraftRef.current = "";
          commandHistoryCaptureRef.current = false;
        onTaskActivityChangeRef.current(clientKey, false);
        reconnectScheduler.cancelStableReset();
        sessionIdRef.current = "";
        inputQueueRef.current = Promise.resolve();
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
          flushStartupOutput();
          resizeRequestRef.current += 1;
          setResizeError("");
          setInputError("");
          reconnectScheduler.resetAttemptsAfter(30000);
          const fitAddon = fitAddonRef.current;
          if (fitAddon && terminal.cols > 1 && terminal.rows > 1) {
            if (fitTerminal(fitAddon)) syncTerminalSize(result.sessionId, terminal.cols, terminal.rows);
          }
          onStartedRef.current(clientKey, result);
        } else onStartedRef.current(clientKey, result);
      }).catch((error: unknown) => {
        if (!disposed && !channelClosed) {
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
      startupOutput = undefined;
      terminalOutput.dispose();
      if (terminalOutputRef.current === terminalOutput) terminalOutputRef.current = null;
    };
  }, [attempt, clientKey, fitTerminal, host.id, reconnectScheduler, syncTerminalSize]);

  const warning = inputError || resizeError;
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
    {!message && warning && <div className="terminal-session-warning" role="alert">{t(warning)}</div>}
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
    ? { background: "#202a38", foreground: "#ffffff", cursor: "#ffffff", cursorAccent: "#202a38", selectionBackground: "#4979ad", selectionInactiveBackground: "#4979ad" }
    : { background: "#ffffff", foreground: "#000000", cursor: "#000000", cursorAccent: "#ffffff", selectionBackground: "#6f9fd6", selectionInactiveBackground: "#6f9fd6" };
}

function applyTerminalCursorPreferences(terminal: Terminal, style: NonNullable<Terminal["options"]["cursorStyle"]>, blink: boolean) {
  terminal.options.cursorStyle = style;
  terminal.options.cursorInactiveStyle = style;
  terminal.options.cursorBlink = blink;
}
