import { useEffect, useMemo, useRef, useState } from "react";
import { confirm as confirmDialog } from "@tauri-apps/plugin-dialog";
import { BookmarkPlus, Plus, Save, Trash2, X } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { maximumCommandLength, maximumSnippetCount, validateCommandSnippetDraft, type CommandSnippet, type CommandSnippetDraft } from "./commandSnippets";

type Props = {
  sessionLabel: string;
  onClose: () => void;
  onInsert: (command: string) => void;
};

const storageKey = "termarc.command-snippets.v1";

export function CommandSnippetDialog({ sessionLabel, onClose, onInsert }: Props) {
  const t = useLocaleText();
  const [initialSnippets] = useState(readCommandSnippets);
  const [snippets, setSnippets] = useState(initialSnippets);
  const [selectedId, setSelectedId] = useState(initialSnippets[0]?.id ?? "");
  const [editingId, setEditingId] = useState<string | null>(initialSnippets[0]?.id ?? null);
  const [draft, setDraft] = useState<CommandSnippetDraft>({
    name: initialSnippets[0]?.name ?? "",
    command: initialSnippets[0]?.command ?? "",
  });
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLElement | null>(null);
  const selectedSnippet = snippets.find((snippet) => snippet.id === selectedId) ?? null;
  const isDirty = selectedSnippet
    ? draft.name !== selectedSnippet.name || draft.command !== selectedSnippet.command
    : draft.name.length > 0 || draft.command.length > 0;
  const draftError = useMemo(() => validateCommandSnippetDraft(draft, t), [draft, t]);
  const canSave = !draftError && isDirty && (editingId !== null || snippets.length < maximumSnippetCount);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  const leaveDraft = async (): Promise<boolean> => {
    if (!isDirty) return true;
    return confirmDialog(t("放弃未保存的快捷命令修改吗？"), { title: t("放弃修改"), kind: "warning" });
  };

  const selectSnippet = async (snippet: CommandSnippet) => {
    if (!(await leaveDraft())) return;
    setSelectedId(snippet.id);
    setEditingId(snippet.id);
    setDraft({ name: snippet.name, command: snippet.command });
    setError("");
  };

  const startNewSnippet = async () => {
    if (snippets.length >= maximumSnippetCount) {
      setError("最多保存 100 条快捷命令");
      return;
    }
    if (!(await leaveDraft())) return;
    setSelectedId("");
    setEditingId(null);
    setDraft({ name: "", command: "" });
    setError("");
  };

  const close = async () => {
    if (await leaveDraft()) onClose();
  };

  const saveSnippet = () => {
    if (!canSave) return;
    const snippet: CommandSnippet = {
      id: editingId ?? crypto.randomUUID(),
      name: draft.name.trim(),
      command: draft.command,
    };
    const next = editingId
      ? snippets.map((item) => item.id === editingId ? snippet : item)
      : [snippet, ...snippets];
    if (!persistCommandSnippets(next)) {
      setError("无法保存快捷命令");
      return;
    }
    setSnippets(next);
    setSelectedId(snippet.id);
    setEditingId(snippet.id);
    setDraft({ name: snippet.name, command: snippet.command });
    setError("");
  };

  const deleteSnippet = async () => {
    if (!selectedSnippet || !(await confirmDialog(t("快捷命令删除确认").replace("{name}", selectedSnippet.name), { title: t("删除"), kind: "warning" }))) return;
    const next = snippets.filter((snippet) => snippet.id !== selectedSnippet.id);
    if (!persistCommandSnippets(next)) {
      setError("无法保存快捷命令");
      return;
    }
    const nextSelected = next[0] ?? null;
    setSnippets(next);
    setSelectedId(nextSelected?.id ?? "");
    setEditingId(nextSelected?.id ?? null);
    setDraft({ name: nextSelected?.name ?? "", command: nextSelected?.command ?? "" });
    setError("");
  };

  const insertSnippet = async () => {
    if (!selectedSnippet || isDirty) return;
    const confirmation = t("快捷命令插入确认").replace("{session}", sessionLabel);
    if (!(await confirmDialog(`${confirmation}\n\n${selectedSnippet.command}`, { title: t("确认插入快捷命令"), kind: "warning" }))) return;
    onInsert(selectedSnippet.command);
    onClose();
  };

  return (
    <div className="command-snippet-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) void close(); }}>
      <section ref={dialogRef} className="command-snippet-dialog" role="dialog" aria-modal="true" aria-labelledby="command-snippet-title" tabIndex={-1} onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void close();
        }
      }}>
        <header className="command-snippet-header">
          <div><BookmarkPlus size={18} /><h2 id="command-snippet-title">{t("快捷命令")}</h2></div>
          <button type="button" className="icon-button" aria-label={t("关闭")} onClick={() => void close()}><X size={17} /></button>
        </header>
        <div className="command-snippet-content">
          <aside className="command-snippet-list" aria-label={t("已保存的快捷命令")}>
            <div className="command-snippet-list-heading"><strong>{t("已保存的快捷命令")}</strong><button type="button" className="icon-button" aria-label={t("新建快捷命令")} title={t("新建快捷命令")} onClick={() => void startNewSnippet()}><Plus size={16} /></button></div>
            {snippets.map((snippet) => <button key={snippet.id} type="button" className={`command-snippet-item${selectedId === snippet.id ? " active" : ""}`} onClick={() => void selectSnippet(snippet)}>
              <strong>{snippet.name}</strong><code>{snippet.command}</code>
            </button>)}
            {snippets.length === 0 && <p className="command-snippet-empty">{t("还没有快捷命令")}</p>}
          </aside>
          <div className="command-snippet-editor">
            <label><span>{t("快捷命令名称")}</span><input maxLength={80} value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label>
            <label><span>{t("命令内容")}</span><textarea rows={7} maxLength={maximumCommandLength} spellCheck={false} value={draft.command} onChange={(event) => setDraft((current) => ({ ...current, command: event.target.value }))} /></label>
              <p className="command-snippet-note">{t("快捷命令以纯文本保存在本机，请勿写入密码或令牌。插入前会要求确认，并且不会自动按回车。")}</p>
            {draftError && <p className="command-snippet-error" role="alert">{draftError}</p>}
            {error && <p className="command-snippet-error" role="alert">{t(error)}</p>}
            <div className="command-snippet-editor-actions">
              {selectedSnippet && <button type="button" className="remote-directory-button command-snippet-delete" disabled={isDirty} onClick={() => void deleteSnippet()}><Trash2 size={15} />{t("删除")}</button>}
              <button type="button" className="remote-directory-button" disabled={!canSave} onClick={saveSnippet}><Save size={15} />{t("保存快捷命令")}</button>
            </div>
          </div>
        </div>
        <footer className="command-snippet-footer">
          <span>{sessionLabel}</span>
          <div>
            <button type="button" className="remote-directory-button" onClick={() => void close()}>{t("关闭")}</button>
            <button type="button" className="remote-directory-button command-snippet-insert" disabled={!selectedSnippet || isDirty} onClick={() => void insertSnippet()}>{t("插入终端")}</button>
          </div>
        </footer>
      </section>
    </div>
  );
}

function readCommandSnippets(): CommandSnippet[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.slice(0, maximumSnippetCount).filter(isCommandSnippet);
  } catch {
    return [];
  }
}

function persistCommandSnippets(snippets: CommandSnippet[]): boolean {
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(snippets));
    return true;
  } catch {
    return false;
  }
}

function isCommandSnippet(value: unknown): value is CommandSnippet {
  if (typeof value !== "object" || value === null) return false;
  const snippet = value as Record<string, unknown>;
  return typeof snippet.id === "string"
    && typeof snippet.name === "string"
    && typeof snippet.command === "string"
    && snippet.name.trim().length > 0
    && snippet.name.length <= 80
    && snippet.command.length > 0
    && snippet.command.length <= maximumCommandLength
    && !/[\r\n]/.test(snippet.command)
    && ![...snippet.command].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

