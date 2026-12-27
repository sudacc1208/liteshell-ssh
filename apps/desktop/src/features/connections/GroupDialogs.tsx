import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Connection, ConnectionGroup } from "./connection";
import { useLocaleText } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import type { ToastNoticeInput } from "../../components/ToastViewport";
import { Folder, FolderPlus, X } from "lucide-react";

function isDuplicateGroupNameError(error: unknown) {
  const message = String(error).toLowerCase();
  return message.includes("unique constraint failed") && message.includes("host_groups.name");
}

export function MoveGroupDialog({ connection, groups, onClose, onMove }: {
  connection: Connection;
  groups: ConnectionGroup[];
  onClose: () => void;
  onMove: (groupId: string | null) => Promise<void>;
}) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [targetGroupId, setTargetGroupId] = useState(connection.groupId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector<HTMLSelectElement>("select")?.focus());
  }, []);

  const targetGroup = targetGroupId === "__unassigned" ? null : targetGroupId || null;
  const unchanged = targetGroup === connection.groupId;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTauri()) {
      setError("请在 LiteShell 桌面应用中移动服务器");
      return;
    }
    if (unchanged) return;
    setSaving(true);
    setError("");
    let moved = false;
    try {
      await onMove(targetGroup);
      moved = true;
    } catch (moveError) {
      setError(String(moveError));
    } finally {
      setSaving(false);
    }
    if (moved) onClose();
  };

  return <dialog ref={dialogRef} className="connection-dialog move-group-dialog" aria-labelledby="move-group-title" onClose={onClose}>
    <form onSubmit={(event) => void submit(event)}>
      <div className="dialog-heading"><h2 id="move-group-title"><Folder size={18} aria-hidden="true" />{t("移动到分组")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={onClose}><X size={17} /></button></div>
      <p className="dialog-note">{connection.name} · {connection.hostname}:{connection.port}</p>
      <label className="form-field"><span>{t("目标分组")}</span><select value={targetGroupId} onChange={(event) => { setTargetGroupId(event.target.value); setError(""); }}>
        {!connection.groupId && <option value="" disabled>{t("请选择分组")}</option>}
        {connection.groupId && !groups.some((group) => group.id === connection.groupId) && <option value={connection.groupId}>{connection.groupName ?? "当前分组"}</option>}
        {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        {connection.groupId && <option value="__unassigned">{t("移出分组")}</option>}
      </select></label>
      {groups.length === 0 && !connection.groupId && <p className="connection-save-hint">{t("请先新建一个分组。")}</p>}
      {error && <p className="form-error" role="alert">{t(`移动失败：${error}`)}</p>}
      <div className="dialog-actions">
        <span className="statusbar-spacer" />
        <button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={saving || unchanged || (targetGroup === null && !connection.groupId)}>{saving ? t("正在移动…") : t("移动")}</button>
      </div>
    </form>
  </dialog>;
}

export function GroupDialog({ group, onClose, onSaved, onNotify }: {
  group: ConnectionGroup | null;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (notice: ToastNoticeInput) => void;
}) {
  const { confirm } = useMessageDialogs();
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(group?.name ?? '');
  const [nameError, setNameError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    requestAnimationFrame(() => dialog.querySelector<HTMLInputElement>('input')?.focus());
  }, []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTauri()) {
      setError('请在 LiteShell 桌面应用中管理分组');
      return;
    }
    setSaving(true);
    setError('');
    setNameError('');
    try {
      if (group) await invoke('rename_group', { groupId: group.id, name });
      else await invoke('create_group', { name });
      if (group) onNotify({ kind: "success", title: t("分组已更新"), message: name.trim() });
      onSaved();
    } catch (saveError) {
      if (isDuplicateGroupNameError(saveError)) setNameError("分组已存在");
      else setError(String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!group) return;
    // 最后填入分组名，保留名称中的占位符和特殊字符
    const message = t("分组删除确认").replace("{count}", String(group.connectionCount)).replace("{name}", () => group.name);
    if (!(await confirm({ title: t("删除分组"), message, kind: "warning" }))) return;
    setSaving(true);
    setError('');
    setNameError('');
    try {
      await invoke('delete_group', { groupId: group.id });
      onNotify({ kind: "success", title: t("分组已删除"), message: group.name });
      onSaved();
    } catch (deleteError) {
      setError(String(deleteError));
    } finally {
      setSaving(false);
    }
  };

  return <dialog ref={dialogRef} className="connection-dialog" aria-labelledby="group-dialog-title" onClose={onClose}>
    <form onSubmit={save}>
      <div className="dialog-heading"><h2 id="group-dialog-title">{group ? <Folder size={18} aria-hidden="true" /> : <FolderPlus size={18} aria-hidden="true" />}{group ? t("管理分组") : t("新建分组")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={onClose}><X size={17} /></button></div>
      <label className="form-field"><span>{t("分组名称")}</span><input required maxLength={64} value={name} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? "group-name-error" : undefined} onChange={(event) => { setName(event.target.value); setNameError(''); setError(''); }} /></label>
      {nameError && <p id="group-name-error" className="form-error group-dialog-field-error" role="alert">{t(nameError)}</p>}
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中管理分组。")}</p>}
      <div className="dialog-actions group-dialog-actions">{group && <button type="button" className="danger-button" disabled={saving || !isTauri()} onClick={() => void remove()}>{t("删除分组")}</button>}<span className="statusbar-spacer" /><button type="button" className="secondary-button" onClick={onClose}>{t("取消")}</button><button type="submit" className="primary-button" disabled={saving || !isTauri() || !name.trim()}>{saving ? t("正在保存…") : t("保存")}</button></div>
    </form>
  </dialog>;
}
