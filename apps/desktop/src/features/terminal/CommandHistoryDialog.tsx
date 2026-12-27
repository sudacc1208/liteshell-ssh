import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Clock3, Search, X } from "lucide-react";
import { useLocaleText } from "../../lib/localization";

type Props = {
  commands: string[];
  onClose: () => void;
  onInsert: (command: string) => void;
};

export type CommandHistory = {
  commands: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export function CommandHistoryButton({ history, onInsert }: { history: CommandHistory; onInsert: Props["onInsert"] }) {
  const t = useLocaleText();
  const { commands, open, onOpenChange } = history;
  return <div className="terminal-history-anchor">
    <button type="button" className="icon-button terminal-history-trigger" aria-label={t("历史命令")} aria-expanded={open}
      aria-controls={open ? "command-history-popover" : undefined} data-tooltip={!open ? t("历史命令") : undefined}
      onClick={() => onOpenChange(!open)}><Clock3 size={16} aria-hidden="true" /></button>
    {open && <CommandHistoryDialog commands={commands} onClose={() => onOpenChange(false)} onInsert={onInsert} />}
  </div>;
}

function CommandHistoryDialog({ commands, onClose, onInsert }: Props) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const closeRef = useRef(onClose);
  const [query, setQuery] = useState("");
  const filteredCommands = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase();
    return commands
      .map((command, index) => ({ command, index }))
      .filter(({ command }) => !normalizedQuery || command.toLocaleLowerCase().includes(normalizedQuery));
  }, [commands, query]);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    searchInputRef.current?.focus();
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || dialogRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".terminal-history-anchor")) return;
      closeRef.current();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, []);

  const insertCommand = useCallback((command: string) => {
    onInsert(command);
    onClose();
  }, [onClose, onInsert]);

  const dismiss = () => {
    const dialog = dialogRef.current;
    if (dialog?.contains(document.activeElement)) {
      dialog.closest(".terminal-history-anchor")?.querySelector<HTMLButtonElement>(".terminal-history-trigger")?.focus();
    }
    onClose();
  };

  return <section ref={dialogRef} id="command-history-popover" className="command-history-popover" role="dialog" aria-labelledby="command-history-title" tabIndex={-1} onKeyDown={(event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    }
  }}>
    <header className="command-snippet-popover-header command-history-popover-header">
      <div className="command-snippet-heading">
        <Clock3 size={16} aria-hidden="true" />
        <h2 id="command-history-title">{t("历史命令")}</h2>
      </div>
      <button type="button" className="icon-button" aria-label={t("关闭")} onClick={dismiss}><X size={16} aria-hidden="true" /></button>
    </header>
    <label className="command-history-search">
      <Search size={15} aria-hidden="true" />
      <input ref={searchInputRef} type="search" autoComplete="off" spellCheck={false} value={query} placeholder={t("搜索历史命令")} aria-label={t("搜索历史命令")} onChange={(event) => setQuery(event.target.value)} />
    </label>
    <div className="command-history-list" aria-label={t("历史命令")}>
      {filteredCommands.map(({ command, index }) => <button type="button" className="command-history-item" key={`${index}:${command}`} onClick={() => insertCommand(command)}>
        <code>{command}</code>
      </button>)}
      {filteredCommands.length === 0 && <p className="command-snippet-empty">{commands.length === 0 ? t("暂无历史命令") : t("没有匹配的命令")}</p>}
    </div>
  </section>;
}
