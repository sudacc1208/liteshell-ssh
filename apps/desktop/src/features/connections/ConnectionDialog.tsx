import {
  useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { isValidConnectionTimeout, type AuthKind, type Connection, type SshAddress, type ConnectionGroup } from "./connection";
import { useLocaleText } from "../../lib/localization";
import { Eye, EyeOff, Pencil, Plus, X } from "lucide-react";

export type ConnectionDialogInitialValues = SshAddress & {
  name: string;
  authKind: AuthKind;
  connectAfterSave?: boolean;
};

type ConnectionTestResult =
  | { status: "authenticated" }
  | { status: "authentication_rejected" }
  | { status: "host_key_confirmation_required"; algorithm: string; fingerprint: string }
  | { status: "host_key_changed"; algorithm: string; previousFingerprint: string; fingerprint: string };

const connectionSaveFields = ["name", "hostname", "port", "username", "authSecret", "connectTimeoutSecs"] as const;
type ConnectionSaveField = typeof connectionSaveFields[number];

export function ConnectionDialog({ connection, initialValues, groups, defaultConnectTimeoutSecs, defaultAutoReconnect, onClose, onSaved }: {
  connection: Connection | null;
  initialValues: ConnectionDialogInitialValues | null;
  groups: ConnectionGroup[];
  defaultConnectTimeoutSecs: number;
  defaultAutoReconnect: boolean;
  onClose: () => void;
  onSaved: (connection: Connection) => void;
}) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const saveFieldIdPrefix = useId();
  const saveValidationId = `${saveFieldIdPrefix}-error`;
  const authSecretInputId = `${saveFieldIdPrefix}-authSecret`;
  const passphraseInputId = useId();
  const [name, setName] = useState(connection?.name ?? initialValues?.name ?? '');
  const [hostname, setHostname] = useState(connection?.hostname ?? initialValues?.hostname ?? '');
  const [port, setPort] = useState(String(connection?.port ?? initialValues?.port ?? 22));
  const [username, setUsername] = useState(connection?.username ?? initialValues?.username ?? '');
  const [groupId, setGroupId] = useState(connection?.groupId ?? '');
  const [authKind, setAuthKind] = useState<AuthKind>(connection?.authKind ?? initialValues?.authKind ?? 'password');
  const [authSecret, setAuthSecret] = useState('');
  const [authSecretEdited, setAuthSecretEdited] = useState(false);
  const authSecretEditedRef = useRef(false);
  const [privateKeyReadStatus, setPrivateKeyReadStatus] = useState<"idle" | "reading" | "failed">("idle");
  const privateKeyReadRevisionRef = useRef(0);
  const [savedPasswordStatus, setSavedPasswordStatus] = useState<"not-applicable" | "loading" | "available" | "missing" | "error">(
    () => connection?.authKind === "password" && isTauri() ? "loading" : "not-applicable",
  );
  const [passphrase, setPassphrase] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [connectTimeoutSecs, setConnectTimeoutSecs] = useState(String(connection?.connectTimeoutSecs ?? defaultConnectTimeoutSecs));
  const [autoReconnect, setAutoReconnect] = useState(connection?.autoReconnect ?? defaultAutoReconnect);
  const [saving, setSaving] = useState(false);
  const [saveErrorField, setSaveErrorField] = useState<ConnectionSaveField | null>(null);
  const [error, setError] = useState('');
  const [testId] = useState(() => crypto.randomUUID());
  const testDraftRevisionRef = useRef(0);
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestMessage, setConnectionTestMessage] = useState<{ kind: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const testFeedbackRef = useRef<HTMLDivElement>(null);
  const testButtonRef = useRef<HTMLButtonElement>(null);
  const connectionActionsRef = useRef<HTMLDivElement>(null);
  const [pendingTestHostKey, setPendingTestHostKey] = useState<{
    hostname: string;
    port: number;
    algorithm: string;
    fingerprint: string;
    previousFingerprint?: string;
  } | null>(null);
  const connectionId = connection?.id;
  const connectionAuthKind = connection?.authKind;
  const secretVisibilityLabel = t(showSecret ? "隐藏密码" : "显示密码");
  const secretVisibilityButton = <button type="button" className="icon-button secret-visibility-toggle" aria-label={secretVisibilityLabel} aria-pressed={showSecret} onClick={() => setShowSecret((visible) => !visible)}>
    {showSecret ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
  </button>;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const feedback = testFeedbackRef.current;
    const actions = connectionActionsRef.current;
    const focused = document.activeElement;
    if (!connectionTestMessage || !dialog?.open || !feedback || !actions
      || (focused !== testButtonRef.current && !feedback.contains(focused))) return;

    const feedbackBounds = feedback.getBoundingClientRect();
    const topOffset = feedbackBounds.top - dialog.getBoundingClientRect().top - 8;
    const bottomOffset = feedbackBounds.bottom - actions.getBoundingClientRect().top + 8;
    if (topOffset < 0) dialog.scrollTop += topOffset;
    else if (bottomOffset > 0) dialog.scrollTop += Math.min(topOffset, bottomOffset);
  }, [connectionTestMessage]);

  const needsSecret = !connection
    || authKind !== connection.authKind
    || (connectionAuthKind === "password" && authKind === "password" && savedPasswordStatus !== "available");
  const portNumber = Number(port);
  const timeoutSeconds = Number(connectTimeoutSecs);
  const fieldErrors: Record<ConnectionSaveField, string> = {
    name: name.trim() ? "" : "请填写连接名称",
    hostname: hostname.trim() ? "" : "请填写主机地址",
    port: Number.isInteger(portNumber) && portNumber > 0 && portNumber <= 65535 ? "" : "端口需在 1 到 65535 之间",
    username: username.trim() ? "" : "请填写用户名",
    authSecret: needsSecret && !authSecret && privateKeyReadStatus === "idle"
      ? authKind === "password" ? "请填写密码" : "请选择私钥文件"
      : "",
    connectTimeoutSecs: isValidConnectionTimeout(timeoutSeconds)
      ? ""
      : "连接超时需在 1 到 120 秒之间",
  };
  const invalidSaveField = saveErrorField && fieldErrors[saveErrorField] ? saveErrorField : null;
  const saveFieldAttributes = (field: ConnectionSaveField) => ({
    id: `${saveFieldIdPrefix}-${field}`,
    name: field,
    "aria-invalid": invalidSaveField === field || undefined,
    "aria-describedby": invalidSaveField === field ? saveValidationId : undefined,
  });
  const saveFieldHint = (field: ConnectionSaveField) => invalidSaveField === field
    ? <small id={saveValidationId} className="connection-save-hint" role="alert">{t(fieldErrors[field])}</small>
    : null;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const field = initialValues?.connectAfterSave ? (initialValues.username ? "authSecret" : "username") : "name";
    const frame = requestAnimationFrame(() => dialog.querySelector<HTMLInputElement>(`input[name="${field}"]`)?.focus());
    return () => cancelAnimationFrame(frame);
  }, [initialValues]);

  useEffect(() => {
    if (!connectionId || connectionAuthKind !== 'password' || authKind !== 'password' || !isTauri()) return;
    let cancelled = false;
    void invoke<boolean>('has_connection_password_for_edit', { id: connectionId })
      .then((hasSavedPassword) => {
        if (cancelled) return;
        setSavedPasswordStatus(hasSavedPassword ? "available" : "missing");
        if (authSecretEditedRef.current) return;
        if (!hasSavedPassword) {
          setAuthSecret('');
          setError('无法读取已保存密码，请重新输入');
        } else {
          setError((current) => current === '无法读取已保存密码，请重新输入' ? '' : current);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSavedPasswordStatus("error");
        if (!authSecretEditedRef.current) setError('无法读取已保存密码，请重新输入');
      });
    return () => {
      cancelled = true;
    };
  }, [authKind, connectionAuthKind, connectionId]);

  useEffect(() => () => {
    if (isTauri()) {
      void invoke('clear_connection_test_draft', { testId }).catch(() => undefined);
    }
  }, [testId]);

  const buildDraft = () => ({
    name,
    hostname,
    port: portNumber,
    username,
    groupId: groupId || null,
    jumpHostId: connection?.jumpHostId ?? null,
    authKind,
    authSecret: connection?.authKind === 'password' && authKind === 'password' && !authSecretEdited
      ? null
      : authSecret || null,
    passphrase: passphrase || null,
    connectTimeoutSecs: timeoutSeconds,
    autoReconnect,
  });

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || testingConnection || privateKeyReadStatus !== "idle"
      || (savedPasswordStatus === "loading" && !authSecretEdited)) return;
    const firstInvalidField = connectionSaveFields.find((field) => fieldErrors[field]);
    if (firstInvalidField) {
      const field = event.currentTarget.elements.namedItem(firstInvalidField);
      flushSync(() => setSaveErrorField(firstInvalidField));
      if (field instanceof HTMLInputElement) {
        field.focus({ preventScroll: true });
        const fieldRegion = field.closest(firstInvalidField === "port" ? ".connection-address-fields" : ".form-field");
        fieldRegion?.scrollIntoView({ block: "center", inline: "nearest" });
      }
      return;
    }
    if (!isTauri()) {
      setError('请在 LiteShell 桌面应用中保存连接');
      return;
    }
    setError('');
    setSaveErrorField(null);
    setSaving(true);
    const draft = buildDraft();
    try {
      const saved = connection
        ? await invoke<Connection>('update_connection', { id: connection.id, draft })
        : await invoke<Connection>('create_connection', { draft, draftTestId: testId });
      setAuthSecret('');
      authSecretEditedRef.current = false;
      setAuthSecretEdited(false);
      setPassphrase('');
      setShowSecret(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      onSaved(saved);
    } catch (saveError) {
      setError(String(saveError));
    } finally {
      setSaving(false);
    }
  };

  const testBlockReason = !isTauri()
    ? '请在 LiteShell 桌面应用中测试连接'
    : fieldErrors.hostname
      ? '请先填写主机地址'
      : fieldErrors.username
        ? '请先填写用户名'
        : fieldErrors.port || fieldErrors.connectTimeoutSecs
          || (privateKeyReadStatus !== "idle" || (!connection && !authSecret) ? '请先填写密码或选择私钥文件' : '');

  const invalidateDraftTest = () => {
    testDraftRevisionRef.current += 1;
    setPendingTestHostKey(null);
    setConnectionTestMessage((current) => current ? { kind: 'warning', text: '连接参数已修改，请重新测试' } : null);
  };

  const isCurrentDraftTest = (revision: number) => testDraftRevisionRef.current === revision && dialogRef.current?.open === true;

  const preventRepeatedTestActivation = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.repeat && event.key === "Enter") event.preventDefault();
  };

  const showDraftTestResult = (result: ConnectionTestResult) => {
    switch (result.status) {
      case 'authenticated':
        setPendingTestHostKey(null);
        setConnectionTestMessage({ kind: 'success', text: 'SSH 连接和身份验证成功' });
        break;
      case 'authentication_rejected':
        setPendingTestHostKey(null);
        setConnectionTestMessage({ kind: 'error', text: '服务器拒绝了此认证方式或凭据，请检查用户名、密码或私钥' });
        break;
      case 'host_key_confirmation_required':
        setPendingTestHostKey({ hostname: hostname.trim(), port: Number(port), algorithm: result.algorithm, fingerprint: result.fingerprint });
        setConnectionTestMessage({ kind: 'warning', text: '首次连接。请先通过可信渠道核对指纹；确认前不会发送登录凭据' });
        break;
      case 'host_key_changed':
        setPendingTestHostKey({ hostname: hostname.trim(), port: Number(port), algorithm: result.algorithm, fingerprint: result.fingerprint, previousFingerprint: result.previousFingerprint });
        setConnectionTestMessage({ kind: 'warning', text: '本次测试观察到的主机密钥与刚才确认的不同，登录凭据尚未发送' });
        break;
    }
  };

  const performDraftTest = async (revision: number) => {
    const result = await invoke<ConnectionTestResult>('test_connection_draft', { testId, draft: buildDraft() });
    if (isCurrentDraftTest(revision)) showDraftTestResult(result);
  };

  const testDraftConnection = async () => {
    if (testingConnection || saving) return;
    if (testBlockReason) {
      setConnectionTestMessage({ kind: 'error', text: testBlockReason });
      return;
    }
    const revision = testDraftRevisionRef.current;
    setTestingConnection(true);
    setPendingTestHostKey(null);
    setConnectionTestMessage({ kind: 'warning', text: '正在测试 SSH 连接…' });
    try {
      await performDraftTest(revision);
    } catch (testError) {
      if (isCurrentDraftTest(revision)) {
        setConnectionTestMessage({ kind: 'error', text: `SSH 连接测试失败：${String(testError)}` });
      }
    } finally {
      setTestingConnection(false);
    }
  };

  const confirmTestHostKey = async () => {
    if (!pendingTestHostKey || testingConnection || saving) return;
    if (pendingTestHostKey.hostname !== hostname.trim() || pendingTestHostKey.port !== Number(port)) {
      setPendingTestHostKey(null);
      setConnectionTestMessage({ kind: 'error', text: '主机地址或端口已变化，请重新测试并核对指纹' });
      return;
    }
    const revision = testDraftRevisionRef.current;
    setTestingConnection(true);
    try {
      await invoke('confirm_connection_test_host_key', {
        testId,
        hostname: pendingTestHostKey.hostname,
        port: pendingTestHostKey.port,
        algorithm: pendingTestHostKey.algorithm,
        fingerprint: pendingTestHostKey.fingerprint,
      });
      if (!isCurrentDraftTest(revision)) return;
      if (testFeedbackRef.current?.contains(document.activeElement)) {
        testButtonRef.current?.focus({ preventScroll: true });
      }
      setPendingTestHostKey(null);
      setConnectionTestMessage({ kind: 'warning', text: '正在使用已确认的主机密钥重新测试…' });
      await performDraftTest(revision);
    } catch (confirmationError) {
      if (isCurrentDraftTest(revision)) {
        setConnectionTestMessage({ kind: 'error', text: `主机密钥确认失败：${String(confirmationError)}` });
      }
    } finally {
      setTestingConnection(false);
    }
  };

  const changeAuthKind = (nextAuthKind: AuthKind) => {
    invalidateDraftTest();
    privateKeyReadRevisionRef.current += 1;
    setPrivateKeyReadStatus("idle");
    authSecretEditedRef.current = false;
    setAuthSecretEdited(false);
    setSavedPasswordStatus(nextAuthKind === "password" && connectionAuthKind === "password" && isTauri() ? "loading" : "not-applicable");
    setError("");
    setAuthKind(nextAuthKind);
    setAuthSecret('');
    setPassphrase('');
    setShowSecret(false);
  };

  const keepSavedPrivateKey = () => {
    privateKeyReadRevisionRef.current += 1;
    setPrivateKeyReadStatus("idle");
    setError('');
    setAuthSecret('');
    setPassphrase('');
    authSecretEditedRef.current = false;
    setAuthSecretEdited(false);
    const input = fileInputRef.current;
    if (input) {
      input.value = '';
      input.focus({ preventScroll: true });
    }
  };

  const choosePrivateKey = async (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    const revision = ++privateKeyReadRevisionRef.current;
    const isCurrentRead = () => privateKeyReadRevisionRef.current === revision && dialogRef.current?.open === true;
    invalidateDraftTest();
    authSecretEditedRef.current = true;
    setAuthSecretEdited(true);
    setPrivateKeyReadStatus("reading");
    setAuthSecret('');
    setError('');
    try {
      const contents = await file.text();
      if (!isCurrentRead()) return;
      if (!contents.trim()) {
        input.value = '';
        setPrivateKeyReadStatus("failed");
        setError('私钥文件为空，请重新选择');
        return;
      }
      setAuthSecret(contents);
      setPrivateKeyReadStatus("idle");
    } catch (readError) {
      if (!isCurrentRead()) return;
      input.value = '';
      setPrivateKeyReadStatus("failed");
      setError('无法读取私钥文件：' + String(readError));
    }
  };

  return <dialog ref={dialogRef} className="connection-dialog connection-form-dialog" aria-labelledby="connection-dialog-title" onClose={onClose} onCancel={(event) => { if (saving) event.preventDefault(); }}>
    <form noValidate onSubmit={handleSubmit}>
      <div className="dialog-heading"><h2 id="connection-dialog-title">
        {connection ? <Pencil size={17} aria-hidden="true" /> : <Plus size={19} aria-hidden="true" />}{connection ? t("编辑连接") : t("新建连接")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} disabled={saving} onClick={onClose}><X size={17} /></button></div>
      <div className="form-grid connection-form-grid">
        <div className="form-field">
          <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-name`}>{t("连接名称")}</label>
          <input {...saveFieldAttributes("name")} required maxLength={64} value={name} onChange={(event) => setName(event.target.value)} />
          {saveFieldHint("name")}
        </div>
        <label className="form-field"><span>{t("分组")}</span><select value={groupId} onChange={(event) => setGroupId(event.target.value)}><option value="">{t("未分组")}</option>{groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>
        <div className="connection-address-fields">
          <div className="form-field">
            <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-hostname`}>{t("主机地址")}</label>
            <input {...saveFieldAttributes("hostname")} required maxLength={253} value={hostname} onChange={(event) => { setHostname(event.target.value); invalidateDraftTest(); }} autoCapitalize="none" />
            {saveFieldHint("hostname")}
          </div>
          <div className="form-field">
            <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-port`}>{t("端口")}</label>
            <input {...saveFieldAttributes("port")} required type="text" inputMode="numeric" maxLength={5} value={port} onChange={(event) => { setPort(event.target.value); invalidateDraftTest(); }} />
          </div>
          {saveFieldHint("port")}
        </div>
        <div className="form-field">
          <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-username`}>{t("用户名")}</label>
          <input {...saveFieldAttributes("username")} required maxLength={255} value={username} onChange={(event) => { setUsername(event.target.value); invalidateDraftTest(); }} autoCapitalize="none" />
          {saveFieldHint("username")}
        </div>
        <label className="form-field"><span>{t("认证方式")}</span><select value={authKind} onChange={(event) => changeAuthKind(event.target.value as AuthKind)}><option value="password">{t("密码")}</option><option value="private_key">{t("SSH 私钥")}</option></select></label>
      </div>
      {authKind === 'password' ? <div className="form-field">
        <label className="form-field-label" htmlFor={authSecretInputId}>{t("密码")}{!needsSecret && t("（留空表示不更改）")}</label>
        <div className="secret-input-control"><input {...saveFieldAttributes("authSecret")} type={showSecret ? "text" : "password"} autoComplete="new-password" value={authSecret} onChange={(event) => { invalidateDraftTest(); authSecretEditedRef.current = true; setAuthSecretEdited(true); setAuthSecret(event.target.value); setError(""); }} required={needsSecret} />{secretVisibilityButton}</div>
        {saveFieldHint("authSecret")}
      </div> : <>
        <div className="form-field">
          <label className="form-field-label" htmlFor={authSecretInputId}>{t("OpenSSH 私钥文件")}{!needsSecret && t("（留空表示不更改）")}</label>
          <input {...saveFieldAttributes("authSecret")} key={authKind} ref={fileInputRef} type="file" accept=".pem,.key,id_rsa,id_ed25519,id_ecdsa" onChange={(event) => void choosePrivateKey(event)} required={needsSecret} />
          {saveFieldHint("authSecret")}
          {privateKeyReadStatus === "reading" ? <small className="field-status" role="status">{t("正在读取私钥文件…")}</small>
            : privateKeyReadStatus === "idle" && <small className="field-status">{authSecret ? t("已读取私钥文件，保存后内容只写入 Windows 凭据管理器") : connectionAuthKind === "private_key" ? t("不读取或显示已保存的私钥") : t("支持常见 OpenSSH 私钥格式")}</small>}
        </div>
        {connectionAuthKind === "private_key" && privateKeyReadStatus !== "idle" && <button type="button" className="secondary-button" onClick={keepSavedPrivateKey}>{t("保留已保存的私钥")}</button>}
        <div className="form-field"><label className="form-field-label" htmlFor={passphraseInputId}>{t("私钥口令")}</label><div className="secret-input-control"><input id={passphraseInputId} type={showSecret ? "text" : "password"} autoComplete="new-password" value={passphrase} onChange={(event) => { setPassphrase(event.target.value); invalidateDraftTest(); }} />{secretVisibilityButton}</div></div>
      </>}
      <div className="form-grid connection-advanced">
        <div className="form-field">
          <label className="form-field-label" htmlFor={`${saveFieldIdPrefix}-connectTimeoutSecs`}>{t("连接超时（秒）")}</label>
          <input {...saveFieldAttributes("connectTimeoutSecs")} required type="number" min="1" max="120" value={connectTimeoutSecs} onChange={(event) => { setConnectTimeoutSecs(event.target.value); invalidateDraftTest(); }} />
          {saveFieldHint("connectTimeoutSecs")}
        </div>
        <label className="setting-row form-checkbox">
          <span>{t("断线后自动重连")}</span>
          <span className="settings-switch-control">
            <input className="settings-switch-input" type="checkbox" checked={autoReconnect} onChange={(event) => setAutoReconnect(event.target.checked)} />
            <span className="settings-switch" aria-hidden="true"><span /></span>
          </span>
        </label>
      </div>
      {error && <p className="form-error" role="alert">{t(error)}</p>}
      {!connection && connectionTestMessage && <div ref={testFeedbackRef} className={`connection-test-status ${connectionTestMessage.kind}`} role={connectionTestMessage.kind === 'error' ? 'alert' : 'status'}>
        <p>{t(connectionTestMessage.text)}</p>
        {pendingTestHostKey && <>
          {pendingTestHostKey.previousFingerprint && <div><strong>{t("上次确认的指纹")}</strong><code>{pendingTestHostKey.previousFingerprint}</code></div>}
          <div><strong>{pendingTestHostKey.previousFingerprint ? t("当前指纹") : t("服务器指纹")} · {pendingTestHostKey.algorithm}</strong><code>{pendingTestHostKey.fingerprint}</code></div>
          <button type="button" className="secondary-button connection-test-button" aria-disabled={testingConnection || undefined} onKeyDown={preventRepeatedTestActivation} onClick={() => void confirmTestHostKey()}>
            {testingConnection ? t("正在确认…") : pendingTestHostKey.previousFingerprint ? t("核对新指纹并继续测试") : t("核对指纹并继续测试")}
          </button>
        </>}
      </div>}
      {!isTauri() && <p className="dialog-note">{t("连接配置只能在 LiteShell 桌面应用中保存。")}</p>}
      <div ref={connectionActionsRef} className="dialog-actions">
        {!connection && <button ref={testButtonRef} type="button" className="secondary-button connection-test-button" disabled={Boolean(testBlockReason) || saving} aria-disabled={testingConnection || undefined} onKeyDown={preventRepeatedTestActivation} onClick={() => void testDraftConnection()}>{testingConnection ? t("正在测试…") : t("测试连接")}</button>}
        <span className="statusbar-spacer" />
        <button type="button" className="secondary-button" disabled={saving} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={!isTauri() || saving || testingConnection || privateKeyReadStatus !== "idle" || (savedPasswordStatus === "loading" && !authSecretEdited)}>{saving ? t("正在保存…") : connection ? t("保存更改") : t(initialValues?.connectAfterSave ? "保存并连接" : "保存连接")}</button>
      </div>
    </form>
  </dialog>;
}
