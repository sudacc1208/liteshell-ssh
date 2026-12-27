import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Check, Copy, Pencil, Plus, Save, Trash2, X, Zap } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import { maximumCommandLength, maximumSnippetCount, validateCommandSnippetDraft, type CommandSnippet, type CommandSnippetDraft } from "./commandSnippets";
import { insertSnippetAndClose } from "./commandSnippetInsertion";

type Props = {
  visible: boolean;
  closeRequest: number;
  onClose: () => void;
  onInsert: (command: string) => void;
};

const storageKey = "termarc.command-snippets.v1";

export function CommandSnippetDialog({ visible, closeRequest, onClose, onInsert }: Props) {
  const t = useLocaleText();
  const { confirm } = useMessageDialogs();
  const [initialSnippets] = useState(readCommandSnippets);
  const [snippets, setSnippets] = useState(initialSnippets);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CommandSnippetDraft>({ name: "", command: "" });
  const [error, setError] = useState("");
  const [copiedSnippetId, setCopiedSnippetId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const lastFocusedControlRef = useRef<HTMLElement | null>(null);
  const confirmOpenRef = useRef(false);
  const closeRequestRef = useRef(closeRequest);
  const copyFeedbackTimeoutRef = useRef<number | null>(null);
  const editingSnippet = editingId ? snippets.find((snippet) => snippet.id === editingId) ?? null : null;
  const isDirty = editorOpen && (editingSnippet
    ? draft.name !== editingSnippet.name || draft.command !== editingSnippet.command
    : draft.name.length > 0 || draft.command.length > 0);
  const draftError = useMemo(() => validateCommandSnippetDraft(draft, t), [draft, t]);
  const visibleDraftError = draftError === t("请填写快捷命令名称") ? "" : draftError;
  const canSave = editorOpen && !draftError && isDirty && (editingId !== null || snippets.length < maximumSnippetCount);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useLayoutEffect(() => {
    if (!visible || document.activeElement !== document.body) return;
    const dialog = dialogRef.current;
    const lastFocusedControl = lastFocusedControlRef.current;
    // 重连恢复弹层时先接续原编辑控件，再由终端判断是否需要补焦点
    if (lastFocusedControl && dialog?.contains(lastFocusedControl)) lastFocusedControl.focus();
    if (document.activeElement === document.body) dialog?.focus();
  }, [visible]);

  useLayoutEffect(() => {
    if (editorOpen) nameInputRef.current?.focus();
    else if (document.activeElement === document.body) dialogRef.current?.focus();
  }, [editorOpen]);

  useEffect(() => () => {
    if (copyFeedbackTimeoutRef.current !== null) window.clearTimeout(copyFeedbackTimeoutRef.current);
  }, []);

  const askConfirm = useCallback(async (title: string, message: string) => {
    confirmOpenRef.current = true;
    try {
      return await confirm({ title, message, kind: "warning" });
    } finally {
      confirmOpenRef.current = false;
    }
  }, [confirm]);

  const leaveDraft = useCallback(async (): Promise<boolean> => {
    if (!isDirty) return true;
    return askConfirm(t("放弃修改"), t("放弃未保存的快捷命令修改吗？"));
  }, [askConfirm, isDirty, t]);

  const close = useCallback(async (restoreFocusOnClose = true) => {
    if (!(await leaveDraft())) return;
    const restoreFocus = restoreFocusOnClose && (dialogRef.current?.contains(document.activeElement) ?? false);
    onClose();
    if (restoreFocus) window.requestAnimationFrame(() => {
      const trigger = document.querySelector<HTMLButtonElement>(".terminal-snippet-trigger");
      if (trigger && !trigger.closest(".terminal-snippet-anchor[hidden]")) trigger.focus();
    });
  }, [leaveDraft, onClose]);
  const closeRef = useRef(close);

  useEffect(() => {
    closeRef.current = close;
  }, [close]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      if (confirmOpenRef.current) return;
      if (dialogRef.current?.closest(".terminal-snippet-anchor[hidden]")) return;
      const target = event.target;
      if (!(target instanceof Node) || dialogRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".terminal-snippet-anchor")) return;
      void closeRef.current(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, []);

  useEffect(() => {
    if (closeRequestRef.current === closeRequest) return;
    closeRequestRef.current = closeRequest;
    void closeRef.current();
  }, [closeRequest]);

  const openNewSnippet = async () => {
    if (snippets.length >= maximumSnippetCount) {
      setError("最多保存 100 条快捷命令");
      return;
    }
    if (!(await leaveDraft())) return;
    setEditingId(null);
    setDraft({ name: "", command: "" });
    setEditorOpen(true);
    setError("");
  };

  const editSnippet = (snippet: CommandSnippet) => {
    setEditingId(snippet.id);
    setDraft({ name: snippet.name, command: snippet.command });
    setEditorOpen(true);
    setError("");
  };

  const backToList = async () => {
    if (!(await leaveDraft())) return;
    setEditorOpen(false);
    setEditingId(null);
    setDraft({ name: "", command: "" });
    setError("");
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
    setEditorOpen(false);
    setEditingId(null);
    setDraft({ name: "", command: "" });
    setError("");
  };

  const copySnippet = async (snippet: CommandSnippet) => {
    try {
      await navigator.clipboard.writeText(snippet.command);
      setError("");
      setCopiedSnippetId(snippet.id);
      if (copyFeedbackTimeoutRef.current !== null) window.clearTimeout(copyFeedbackTimeoutRef.current);
      copyFeedbackTimeoutRef.current = window.setTimeout(() => {
        setCopiedSnippetId((current) => current === snippet.id ? null : current);
        copyFeedbackTimeoutRef.current = null;
      }, 1400);
    } catch {
      setCopiedSnippetId(null);
      setError("无法访问剪贴板，快捷命令未复制");
    }
  };

  const deleteSnippet = async () => {
    if (!editingSnippet || isDirty || !(await askConfirm(t("删除"), t("快捷命令删除确认").replace("{name}", () => editingSnippet.name)))) return;
    const next = snippets.filter((snippet) => snippet.id !== editingSnippet.id);
    if (!persistCommandSnippets(next)) {
      setError("无法保存快捷命令");
      return;
    }
    setSnippets(next);
    setEditorOpen(false);
    setEditingId(null);
    setDraft({ name: "", command: "" });
    setError("");
  };

  const insertSnippet = async (snippet: CommandSnippet) => {
    if (editorOpen) return;
    const confirmation = t("确认后将命令插入当前终端。终端程序可能会立即处理输入：");
    if (!(await askConfirm(t("确认插入快捷命令"), `${confirmation}\n\n${snippet.command}`))) return;
    await insertSnippetAndClose(snippet.command, onInsert, close);
  };

  return (
    <section ref={dialogRef} id="command-snippet-popover" className="command-snippet-popover" role="dialog" aria-labelledby="command-snippet-title" tabIndex={-1} onFocusCapture={(event) => {
        lastFocusedControlRef.current = event.target;
      }} onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          if (editorOpen) void backToList();
          else void close();
        }
      }}>
        <header className="command-snippet-popover-header">
          <div className="command-snippet-heading">
            {editorOpen && <button type="button" className="icon-button" aria-label={t("返回")} data-tooltip={t("返回")} onClick={() => void backToList()}><ArrowLeft size={15} aria-hidden="true" /></button>}
            <Zap size={16} aria-hidden="true" />
            <h2 id="command-snippet-title">{editorOpen ? t(editingId ? "编辑" : "新建快捷命令") : t("快捷命令")}</h2>
          </div>
          <div className="command-snippet-header-actions">
            {!editorOpen && <button type="button" className="icon-button" aria-label={t("新建快捷命令")} data-tooltip={t("新建快捷命令")} onClick={() => void openNewSnippet()}><Plus size={16} aria-hidden="true" /></button>}
            <button type="button" className="icon-button" aria-label={t("关闭")} onClick={() => void close()}><X size={16} aria-hidden="true" /></button>
          </div>
        </header>
        {editorOpen ? <div className="command-snippet-editor">
          <label><span>{t("快捷命令名称")}</span><input ref={nameInputRef} maxLength={80} value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} /></label>
          <label><span>{t("命令内容")}</span><textarea rows={4} maxLength={maximumCommandLength} spellCheck={false} value={draft.command} onChange={(event) => setDraft((current) => ({ ...current, command: event.target.value }))} /></label>
          {visibleDraftError && <p className="command-snippet-error" role="alert">{visibleDraftError}</p>}
          {error && <p className="command-snippet-error" role="alert">{t(error)}</p>}
          <div className="command-snippet-editor-actions">
            {editingSnippet && <button type="button" className="remote-directory-button command-snippet-delete" disabled={isDirty} onClick={() => void deleteSnippet()}><Trash2 size={15} aria-hidden="true" />{t("删除")}</button>}
            <button type="button" className="remote-directory-button" disabled={!canSave} onClick={saveSnippet}><Save size={15} aria-hidden="true" />{t("保存快捷命令")}</button>
          </div>
        </div> : <>
          {error && <p className="command-snippet-error command-snippet-list-error" role="alert">{t(error)}</p>}
          <div className="command-snippet-list" aria-label={t("已保存的快捷命令")}>
            {snippets.map((snippet) => <div key={snippet.id} className="command-snippet-item-row">
              <button type="button" className="command-snippet-item" onClick={() => void insertSnippet(snippet)}>
                <strong>{snippet.name}</strong><code>{snippet.command}</code>
              </button>
              <button type="button" className={`icon-button command-snippet-copy${copiedSnippetId === snippet.id ? " is-copied" : ""}`} aria-label={`${t(copiedSnippetId === snippet.id ? "已复制" : "复制")} ${snippet.name}`} data-tooltip={t(copiedSnippetId === snippet.id ? "已复制" : "复制")} onClick={() => void copySnippet(snippet)}>
                {copiedSnippetId === snippet.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
              </button>
              <button type="button" className="icon-button command-snippet-edit" aria-label={`${t("编辑")} ${snippet.name}`} data-tooltip={t("编辑")} onClick={() => editSnippet(snippet)}><Pencil size={14} aria-hidden="true" /></button>
            </div>)}
            {snippets.length === 0 && <p className="command-snippet-empty">{t("还没有快捷命令")}</p>}
          </div>
        </>}
    </section>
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

