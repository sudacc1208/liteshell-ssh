import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import type { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { Channel, invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Search, X } from "lucide-react";
import { MAX_AUTO_RECONNECT_ATTEMPTS, ReconnectScheduler } from "./reconnectPolicy";
import { deferTerminalStart, resetTerminalDisplayForReconnect, terminalNormalScreenSequence } from "./terminalStartLifecycle";
import { consumeTerminalCommandHistoryInput } from "./terminalCommandHistory";
import { TerminalCommandBar } from "./TerminalCommandBar";
import { watchTerminalDirectory, type TerminalDirectory } from "./terminalDirectory";
import type { CommandHistory } from "./CommandHistoryDialog";
import { isRecognizedShellPrompt, refreshTerminalCursor, terminalInputLine, TerminalOutput } from "./terminalOutput";
import { fitTerminalToPty, matchesTerminalPixelRatio, TerminalResizeQueue } from "./terminalResize";
import { insertTerminalText } from "./terminalTextInsertion";
import { isCompositionKey } from "../../lib/keyboard";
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
  sessionId,
  commandBarHistory,
  focusRequest,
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
  onDirectoryChange,
  onCommandExecuted,
}: {
  clientKey: string;
  host: TerminalHost;
  attempt: number;
  autoReconnect: boolean;
  active: boolean;
  sessionId: string | null;
  commandBarHistory: CommandHistory | null;
  focusRequest: number;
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
  onDirectoryChange: (clientKey: string, sessionId: string, directory: TerminalDirectory | null) => void;
  onCommandExecuted: (clientKey: string, command: string) => void;
}) {
  const t = useLocaleText();
  const connected = sessionId !== null;
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const [pixelRatioMatches, setPixelRatioMatches] = useState(false);
  const webglUnavailableRef = useRef(false);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchOwnsSelectionRef = useRef(false);
  const lastFocusRequestRef = useRef(0);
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
  const [resizeError, setResizeError] = useState("");
  const [resizeQueue] = useState(() => new TerminalResizeQueue(
    (sessionId, size) => invoke<void>("resize_terminal", { sessionId, columns: size.cols, rows: size.rows }),
    setResizeError,
  ));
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

  const fitAndResize = useCallback(() => {
    const terminal = terminalRef.current;
    const fitAddon = fitAddonRef.current;
    const container = containerRef.current;
    if (!terminal || !fitAddon || !container?.clientWidth || !container.clientHeight) return;
    try {
      const size = fitTerminalToPty(terminal, fitAddon.proposeDimensions());
      if (size) resizeQueue.update(size);
    } catch (error) {
      setResizeError("终端显示尺寸调整失败：" + String(error));
    }
  }, [resizeQueue]);

  const openSearch = useCallback(() => {
    setSearchOpen(true);
    searchInputRef.current?.focus();
  }, []);

  const findMatch = useCallback((term: string, direction: "next" | "previous") => {
    const terminal = terminalRef.current;
    if (!terminal || !term) return;
    let searchAddon = searchAddonRef.current;
    if (!searchAddon) {
      searchAddon = new SearchAddon();
      terminal.loadAddon(searchAddon);
      searchAddon.onDidChangeResults((result) => {
        searchOwnsSelectionRef.current = terminal.hasSelection();
        setSearchResult(result);
      });
      searchAddonRef.current = searchAddon;
    }
    const found = direction === "next"
      ? searchAddon.findNext(term, terminalSearchOptions(theme))
      : searchAddon.findPrevious(term, terminalSearchOptions(theme));
    if (!found) setSearchResult({ resultIndex: -1, resultCount: 0 });
  }, [theme]);

  const clearSearchHighlights = useCallback(() => {
    // 清理插件时同时取消尚未运行的输出刷新
    searchAddonRef.current?.dispose();
    searchAddonRef.current = null;
    if (searchOwnsSelectionRef.current) {
      searchOwnsSelectionRef.current = false;
      terminalRef.current?.clearSelection();
    }
  }, []);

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
      cursorInactiveStyle: "outline",
      convertEol: false,
      fontFamily: fontFamilyRef.current,
      fontSize: 14,
      lineHeight: 1.1,
      scrollback: scrollbackLinesRef.current,
      theme: terminalTheme(themeRef.current),
    });
    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(container);
    // 在远端输出到达前初始化原生光标，服务器后续仍可控制显隐
    terminal.write(terminalNormalScreenSequence);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    // 搜索插件先改选区再发出结果，用户之后手动改变选区时不再由搜索清理
    const selectionListener = terminal.onSelectionChange(() => { searchOwnsSelectionRef.current = false; });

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
    const terminalTextarea = terminal.textarea;
    let pasteFocusRevision = 0;
    const invalidateClipboardRead = () => { pasteFocusRevision += 1; };
    terminalTextarea?.addEventListener("blur", invalidateClipboardRead);
    terminal.attachCustomKeyEventHandler((event) => {
      // xterm 的输入法处理识别 229，其他组词键由浏览器处理
      if (isCompositionKey(event)) return event.keyCode === 229;
      if (event.key === "Tab" && !sessionIdRef.current) return false;
      if (event.type === "keydown" && (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "a") {
        event.preventDefault();
        return true;
      }
      if (event.type === "keydown" && event.ctrlKey && !event.altKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        openSearch();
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
        const focusRevision = pasteFocusRevision;
        if (sessionId && document.activeElement === terminalTextarea) {
          void navigator.clipboard?.readText().then((text) => {
            // 切离后即使回到同一终端，旧剪贴板读取也已过期
            if (sessionIdRef.current === sessionId && focusRevision === pasteFocusRevision && document.activeElement === terminalTextarea) {
              terminal.paste(text);
            }
          }).catch(() => {});
        }
        return false;
      }
      return true;
    });

    const resizeObserver = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setPixelRatioMatches(matchesTerminalPixelRatio(
        entry.contentRect, entry.devicePixelContentBoxSize?.[0], window.devicePixelRatio,
      ));
      fitAndResize();
    });
    resizeObserver.observe(container, {
      box: "devicePixelContentBoxSize" in ResizeObserverEntry.prototype ? "device-pixel-content-box" : "content-box",
    });
    const fitFrame = requestAnimationFrame(fitAndResize);

    return () => {
      cancelAnimationFrame(fitFrame);
      resizeObserver.disconnect();
      terminalTextarea?.removeEventListener("blur", invalidateClipboardRead);
      reconnectScheduler.dispose();
      selectionListener.dispose();
      terminalOutputRef.current?.dispose();
      terminalOutputRef.current = null;
      const sessionId = sessionIdRef.current;
      sessionIdRef.current = "";
      resizeQueue.disconnect();
      if (sessionId) void invoke("close_terminal", { sessionId }).catch(() => {});
      searchAddonRef.current?.dispose();
      searchOwnsSelectionRef.current = false;
      searchAddonRef.current = null;
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, [clientKey, fitAndResize, openSearch, reconnectScheduler, resizeQueue]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!active || !terminal || !pixelRatioMatches || webglUnavailableRef.current) return;

    // 仅可见会话使用 GPU，切换或销毁期间到达的异步加载结果直接丢弃
    let cancelled = false;
    let renderer: WebglAddon | undefined;
    const release = () => {
      if (!renderer) return;
      renderer.dispose();
      renderer = undefined;
      fitAndResize();
    };
    const fallback = () => {
      if (cancelled) return;
      webglUnavailableRef.current = true;
      // xterm 卸载插件时恢复 DOM 渲染器，保留原有 PTY、历史和选区
      release();
    };
    void import("@xterm/addon-webgl").then(({ WebglAddon }) => {
      if (cancelled || terminalRef.current !== terminal) return;
      renderer = new WebglAddon();
      renderer.onContextLoss(fallback);
      terminal.loadAddon(renderer);
      fitAndResize();
    }).catch(fallback);
    return () => {
      cancelled = true;
      // 整个会话关闭时终端已统一释放所有插件
      if (terminalRef.current === terminal) release();
    };
  }, [active, fitAndResize, pixelRatioMatches]);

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
    openSearch();
  }, [active, openSearch, searchRequest]);

  useEffect(() => {
    onSearchOpenChange(clientKey, searchOpen);
  }, [clientKey, onSearchOpenChange, searchOpen]);

  useEffect(() => () => onSearchOpenChange(clientKey, false), [clientKey, onSearchOpenChange]);

  useEffect(() => {
    if (searchQuery) findMatch(searchQuery, "next");
    else clearSearchHighlights();
  }, [clearSearchHighlights, findMatch, searchQuery]);

  useLayoutEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen]);

  const closeSearch = () => {
    setSearchOpen(false);
    setSearchQuery("");
    clearSearchHighlights();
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
    const fitFrame = requestAnimationFrame(fitAndResize);
    return () => cancelAnimationFrame(fitFrame);
  }, [fitAndResize, fontFamily, fontSize, scrollbackLines]);

  useEffect(() => {
    if (!active || focusRequest === 0 || lastFocusRequestRef.current === focusRequest) return;
    const focusFrame = requestAnimationFrame(() => {
      lastFocusRequestRef.current = focusRequest;
      if (searchOpen) searchInputRef.current?.focus();
      else terminalRef.current?.focus();
    });
    return () => cancelAnimationFrame(focusFrame);
  }, [active, focusRequest, searchOpen]);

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
    let directoryWatcher: ReturnType<typeof watchTerminalDirectory> | undefined;
    const terminalOutput = new TerminalOutput(terminal, () => themeRef.current, (prompt) => {
      shellPromptDetectedRef.current = true;
      commandHistoryDraftRef.current = "";
      commandHistoryCaptureRef.current = true;
      directoryWatcher?.onPrompt(prompt);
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
        directoryWatcher?.dispose();
        directoryWatcher = undefined;
        resizeQueue.disconnect();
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
      fitAndResize();
      const size = { cols: terminal.cols, rows: terminal.rows };
      void invoke<TerminalStartResult>("start_terminal", {
        id: host.id,
        clientKey,
        columns: size.cols,
        rows: size.rows,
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
          directoryWatcher = watchTerminalDirectory(terminal, (directory) => {
            if (!disposed && !channelClosed) onDirectoryChange(clientKey, result.sessionId, directory);
          });
          resizeQueue.connect(result.sessionId, size);
          flushStartupOutput();
          setResizeError("");
          setInputError("");
          reconnectScheduler.resetAttemptsAfter(30000);
          fitAndResize();
          resizeQueue.update({ cols: terminal.cols, rows: terminal.rows });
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
        // 手动重连时回到最新输出，直接显示新会话的提示符和光标
        if (!isAutomaticAttempt) terminal.scrollToBottom();
        refreshTerminalCursor(terminal);
        startTerminal();
      });
    });

    return () => {
      disposed = true;
      cancelScheduledStart();
      reconnectScheduler.cancelRetry(false);
      startupOutput = undefined;
      directoryWatcher?.dispose();
      terminalOutput.dispose();
      if (terminalOutputRef.current === terminalOutput) terminalOutputRef.current = null;
    };
  }, [attempt, clientKey, fitAndResize, host.id, onDirectoryChange, reconnectScheduler, resizeQueue]);

  const warning = inputError || resizeError;
  const view = <div className="terminal-session-view" onPointerDown={(event) => {
    // xterm 只接管字符网格，外边距和末行下方也应能点回终端
    if (!event.isPrimary || event.button !== 0) return;
    if (event.target !== event.currentTarget && event.target !== containerRef.current) return;
    event.preventDefault();
    terminalRef.current?.focus();
  }}>
    <div ref={containerRef} className="terminal-session-screen" aria-label={t("SSH 交互终端")} />
    {searchOpen && <div className="terminal-search-bar" role="search" aria-label={t("搜索终端输出")} onKeyDown={(event) => {
      if (event.key !== "Escape" || isCompositionKey(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
    }}>
      <Search size={16} aria-hidden="true" />
      <input ref={searchInputRef} type="text" autoComplete="off" spellCheck={false} value={searchQuery} aria-label={t("搜索终端输出")} placeholder={t("查找终端输出")} onChange={(event) => {
        setSearchQuery(event.target.value);
        if (!event.target.value) setSearchResult(null);
      }} onKeyDown={(event) => {
        if (isCompositionKey(event.nativeEvent)) return;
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
  return <>
    {view}
    {connected && <TerminalCommandBar key={sessionId} history={commandBarHistory}
      onFocusTerminal={() => terminalRef.current?.focus()}
      onSend={(command) => {
        const terminal = terminalRef.current;
        if (!active || !terminal || !sessionId || sessionIdRef.current !== sessionId) return t("已断开");
        if (commandHistoryDraftRef.current) return t("终端中已有输入，请先处理后再发送");
        // 与键盘共用 xterm 输入队列、会话校验与历史记录
        terminal.input(command + "\r", true);
        return "";
      }} />}
  </>;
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
  if (theme === "dark") {
    return {
      background: "#202a38", foreground: "#e8eff9", cursor: "#e8eff9", cursorAccent: "#202a38",
      selectionBackground: "#425e86", selectionInactiveBackground: "#394e6b",
      black: "#101824", red: "#ff828b", green: "#58d9a4", yellow: "#eebd6c",
      blue: "#83b5ff", magenta: "#c2a3fa", cyan: "#63cedf", white: "#dae3ef",
      brightBlack: "#96a5bb", brightRed: "#ffa3a8", brightGreen: "#7be6b9", brightYellow: "#ffda8f",
      brightBlue: "#a3caff", brightMagenta: "#ddbdff", brightCyan: "#80e2ed", brightWhite: "#ffffff",
    };
  }
  return {
    background: "#ffffff", foreground: "#192638", cursor: "#203044", cursorAccent: "#ffffff",
    selectionBackground: "#bfd7fa", selectionInactiveBackground: "#dae6f6",
    black: "#121c2b", red: "#ae2d42", green: "#08664e", yellow: "#88540b",
    blue: "#1746a0", magenta: "#7637a4", cyan: "#096779", white: "#d6deea",
    brightBlack: "#62728a", brightRed: "#ce3043", brightGreen: "#007a50", brightYellow: "#a35c00",
    brightBlue: "#235dd0", brightMagenta: "#9145bc", brightCyan: "#007887", brightWhite: "#ffffff",
  };
}

function applyTerminalCursorPreferences(terminal: Terminal, style: NonNullable<Terminal["options"]["cursorStyle"]>, blink: boolean) {
  terminal.options.cursorStyle = style;
  terminal.options.cursorBlink = blink;
}
