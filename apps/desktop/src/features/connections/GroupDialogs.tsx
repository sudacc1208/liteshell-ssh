import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { Connection, ConnectionGroup } from "./connection";
import { useLocaleText } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import type { ToastNoticeInput } from "../../components/ToastViewport";
import { Folder, FolderPlus } from "lucide-react";
import { ConnectionForm } from "./ConnectionForm";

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
  const [targetGroupId, setTargetGroupId] = useState(connection.groupId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const targetGroup = targetGroupId === "__unassigned" ? null : targetGroupId || null;
  const unchanged = targetGroup === connection.groupId;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || unchanged) return;
    if (!isTauri()) {
      setError("请在 LiteShell 桌面应用中移动服务器");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onMove(targetGroup);
      onClose();
    } catch (moveError) {
      setError(String(moveError));
    } finally {
      setSaving(false);
    }
  };

  return <ConnectionForm
    className="move-group-dialog"
    titleId="move-group-title"
    title={t("移动到分组")}
    icon={Folder}
    initialFocus="select"
    saving={saving}
    onClose={onClose}
    onSubmit={submit}
    submitLabel={t(saving ? "正在移动…" : "移动")}
    submitDisabled={unchanged || (targetGroup === null && !connection.groupId)}
  >
    <p className="dialog-note">{connection.name} · {connection.hostname}:{connection.port}</p>
    <label className="form-field">
      <span>{t("目标分组")}</span>
      <select value={targetGroupId} onChange={(event) => { setTargetGroupId(event.target.value); setError(""); }}>
        {!connection.groupId && <option value="" disabled>{t("请选择分组")}</option>}
        {connection.groupId && !groups.some((group) => group.id === connection.groupId) &&
          <option value={connection.groupId}>{connection.groupName ?? t("当前分组")}</option>}
        {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
        {connection.groupId && <option value="__unassigned">{t("移出分组")}</option>}
      </select>
    </label>
    {groups.length === 0 && !connection.groupId && <p className="connection-save-hint">{t("请先新建一个分组。")}</p>}
    {error && <p className="form-error" role="alert">{t(`移动失败：${error}`)}</p>}
  </ConnectionForm>;
}

export function GroupDialog({ group, onClose, onSaved, onNotify }: {
  group: ConnectionGroup | null;
  onClose: () => void;
  onSaved: () => void;
  onNotify: (notice: ToastNoticeInput) => void;
}) {
  const { confirm } = useMessageDialogs();
  const t = useLocaleText();
  const nameRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(group?.name ?? '');
  const [nameError, setNameError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    if (nameError && !saving) nameRef.current?.focus();
  }, [nameError, saving]);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !name.trim()) return;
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
      if (isDuplicateGroupNameError(saveError)) {
        setNameError("分组已存在");
      } else {
        setError(String(saveError));
      }
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!group || saving) return;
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

  return <ConnectionForm
    className="group-dialog"
    titleId="group-dialog-title"
    title={t(group ? "管理分组" : "新建分组")}
    icon={group ? Folder : FolderPlus}
    initialFocus="input"
    saving={saving}
    onClose={onClose}
    onSubmit={save}
    submitLabel={t(saving ? "正在保存…" : "保存")}
    submitDisabled={!isTauri() || !name.trim()}
    sideAction={group && <button type="button" className="danger-button" disabled={saving || !isTauri()}
      onClick={() => void remove()}>{t("删除分组")}</button>}
  >
    <label className="form-field">
      <span>{t("分组名称")}</span>
      <input ref={nameRef} required maxLength={64} value={name} aria-invalid={Boolean(nameError)}
        aria-describedby={nameError ? "group-name-error" : undefined}
        onChange={(event) => { setName(event.target.value); setNameError(""); setError(""); }} />
      {nameError && <small id="group-name-error" className="connection-save-hint" role="alert">{t(nameError)}</small>}
    </label>
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中管理分组。")}</p>}
  </ConnectionForm>;
}
