import { useRef, useState } from "react";
import { Send, Terminal } from "lucide-react";
import { isCompositionKey } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";
import { CommandHistoryButton, type CommandHistory } from "./CommandHistoryDialog";
import { validateCommandLine } from "./commandSnippets";

type Props = {
  history: CommandHistory | null;
  onSend: (command: string) => string;
  onFocusTerminal: () => void;
};

export function TerminalCommandBar({ history, onSend, onFocusTerminal }: Props) {
  const t = useLocaleText();
  const input = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState("");
  const [browsing, setBrowsing] = useState<{ commands: string[]; index: number } | null>(null);
  const [error, setError] = useState("");
  // 切换标签和放大终端时保留当前会话的草稿
  if (!history) return null;
  const value = browsing ? browsing.commands[browsing.index] ?? draft : draft;
  const updateDraft = (text: string) => {
    setDraft(text);
    setBrowsing(null);
    setError("");
  };
  const submit = () => {
    const message = validateCommandLine(value, t) || onSend(value);
    if (message) setError(message);
    else updateDraft("");
    input.current?.focus();
  };

  return <div className="terminal-command-bar" onPointerDown={(event) => {
    if (event.isPrimary && event.button === 0 && event.target === event.currentTarget) {
      event.preventDefault();
      input.current?.focus();
    }
  }}>
    <Terminal size={17} aria-hidden="true" />
    <input ref={input} value={value} aria-label={t("命令输入栏")} placeholder={t("输入命令，按 Enter 发送")}
      autoComplete="off" spellCheck={false} autoCapitalize="off" onChange={(event) => updateDraft(event.target.value)}
      onPaste={(event) => {
        // 单行 input 会自动移除换行符，先检查剪贴板原文，避免拼接多条命令
        const message = validateCommandLine(event.clipboardData.getData("text/plain"), t);
        if (message) {
          event.preventDefault();
          setError(message);
        }
      }}
      onKeyDown={(event) => {
        if (isCompositionKey(event.nativeEvent)) return;
        if (event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat && value.trim()) submit();
        } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          setError("");
          // 浏览期间固定历史列表，终端里新执行的命令不应替换已选文本
          const commands = browsing?.commands ?? history.commands;
          const next = (browsing?.index ?? -1) + (event.key === "ArrowUp" ? 1 : -1);
          if (next < 0) setBrowsing(null);
          else if (next < commands.length) setBrowsing({ commands, index: next });
        } else if (event.key === "Escape") {
          event.preventDefault();
          setError("");
          if (browsing) setBrowsing(null);
          else onFocusTerminal();
        }
      }} />
    <CommandHistoryButton history={history} onInsert={(command) => {
      updateDraft(command);
      input.current?.focus();
    }} />
    <button type="button" className="terminal-command-send" disabled={!value.trim()} onClick={submit} data-tooltip={t("发送到当前终端并回车")}>
      <Send size={15} aria-hidden="true" />{t("发送")}
    </button>
    {error && <span className="terminal-command-error" role="alert">{error}</span>}
  </div>;
}
