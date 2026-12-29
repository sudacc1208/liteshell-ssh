import { ArrowRight, Circle, LoaderCircle, Network, Play, Server, ShieldAlert, Square, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useLocaleText } from "../../lib/localization";
import { isForwardPort, isPortForwardDraft, isSafeForwardText, type PortForwardDraft, type SavedPortForwardRule } from "./savedForwardRules";

export type PortForwardMode = "local" | "dynamic_socks" | "remote";

export type PortForwardInfo = {
  id: string;
  connectionId: string;
  connectionName: string;
  listenAddress: string;
  mode: PortForwardMode;
  targetAddress: string | null;
  status: "running" | "stopped";
};

type ForwardPaneProps = {
  visible: boolean;
  host: { id: string; name: string } | null;
  forwards: PortForwardInfo[];
  savedRules: SavedPortForwardRule[];
  onSaveRule: (request: PortForwardDraft, connectionName: string) => void;
  onRemoveRule: (ruleId: string) => void;
  isTauri: boolean;
  starting: boolean;
  error: string;
  message: string;
  onStart: (request: PortForwardDraft) => void;
  onStop: (forwardId: string) => void;
};

export function ForwardPane({
  visible, host, forwards, savedRules, onSaveRule, onRemoveRule, isTauri, starting, error, message, onStart, onStop,
}: ForwardPaneProps) {
  const t = useLocaleText();
  const routeIdPrefix = useId();
  const paneRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<PortForwardMode>("local");
  const [localPort, setLocalPort] = useState(0);
  const [remoteHost, setRemoteHost] = useState("127.0.0.1");
  const [remotePort, setRemotePort] = useState(22);
  const [remoteBindAddress, setRemoteBindAddress] = useState("127.0.0.1");
  const [remoteListenPort, setRemoteListenPort] = useState(0);
  const [localTargetHost, setLocalTargetHost] = useState("127.0.0.1");
  const [localTargetPort, setLocalTargetPort] = useState(8080);
  const [savedRuleFeedback, setSavedRuleFeedback] = useState<{ kind: "error" | "success"; message: string } | null>(null);
  const setupHeadingRef = useRef<HTMLHeadingElement>(null);
  const saveRuleButtonRef = useRef<HTMLButtonElement>(null);
  const forwardListHeadingRef = useRef<HTMLHeadingElement>(null);
  const pendingStopFocusRef = useRef<{ button: HTMLButtonElement; adjacent: HTMLButtonElement | null } | null>(null);

  useLayoutEffect(() => {
    const pendingFocus = pendingStopFocusRef.current;
    if (!pendingFocus || pendingFocus.button.isConnected) return;
    pendingStopFocusRef.current = null;
    const heading = forwardListHeadingRef.current;
    if (document.activeElement !== document.body || !heading?.getClientRects().length) return;
    (pendingFocus.adjacent?.isConnected ? pendingFocus.adjacent : heading).focus();
  }, [forwards]);

  const buildCurrentDraft = (): PortForwardDraft | null => {
    if (!host) return null;
    if (mode === "local") return { mode, connectionId: host.id, localPort, remoteHost, remotePort };
    if (mode === "dynamic_socks") return { mode, connectionId: host.id, localPort };
    return { mode, connectionId: host.id, remoteBindAddress, remotePort: remoteListenPort, localHost: localTargetHost, localPort: localTargetPort };
  };
  const request = buildCurrentDraft();
  const canStart = isTauri && !starting && isPortForwardDraft(request);
  const canSave = canStart && host && isSafeForwardText(host.name, 200);
  const visibleSavedRules = host ? savedRules.filter((rule) => rule.request.connectionId === host.id) : [];
  const listedForwards = [...forwards].sort((left, right) => Number(right.status === "running") - Number(left.status === "running"));
  const hasRunningForwards = listedForwards[0]?.status === "running";

  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && paneRef.current?.contains(focused)) {
      focused.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [hasRunningForwards]);

  // 未打开的转发面板保留表单状态，无需构造列表和控件
  if (!visible) return null;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canStart) return;
    setSavedRuleFeedback(null);
    onStart(request);
  };

  const saveCurrentRule = () => {
    if (!canSave || !host || !request) return;
    try {
      onSaveRule(request, host.name);
      setSavedRuleFeedback({ kind: "success", message: "常用转发规则已保存" });
    } catch {
      setSavedRuleFeedback({ kind: "error", message: "保存转发规则失败" });
    }
  };

  const removeSavedRule = (ruleId: string, button: HTMLButtonElement) => {
    try {
      onRemoveRule(ruleId);
      setSavedRuleFeedback({ kind: "success", message: "常用转发规则已删除" });
    } catch {
      setSavedRuleFeedback({ kind: "error", message: "删除转发规则失败" });
      return;
    }

    if (document.activeElement !== button) return;
    const saveButton = saveRuleButtonRef.current;
    const fallback = saveButton && !saveButton.disabled ? saveButton : setupHeadingRef.current;
    (adjacentForwardingAction(button) ?? fallback)?.focus();
  };

  const stopForward = (forwardId: string, button: HTMLButtonElement) => {
    if (document.activeElement === button) {
      pendingStopFocusRef.current = { button, adjacent: adjacentForwardingAction(button) };
    }
    setSavedRuleFeedback(null);
    onStop(forwardId);
  };
  const { title, description } = forwardingModes[mode];
  const exposed = mode === "remote" && remoteBindAddress === "0.0.0.0";
  const safetyNote = exposed
    ? "0.0.0.0 会尝试让服务器在所有 IPv4 网卡监听，实际可见范围受 sshd GatewayPorts 和防火墙策略控制。"
    : forwardingModes[mode].note;

  const forwardList = <section key="forward-list" className="forwarding-list-section" aria-label={t("转发规则")}>
    <div className="forwarding-list-heading"><h2 ref={forwardListHeadingRef} tabIndex={-1}>{t("转发列表")}</h2><span>{forwards.length} {t("条")}</span></div>
    {listedForwards.length === 0
      ? <div className="forwarding-empty"><Network size={24} aria-hidden="true" /><strong>{t("当前没有端口转发")}</strong><span>{t("启动转发后，监听地址和运行状态会显示在这里。")}</span></div>
      : <div className="forwarding-list">
        {listedForwards.map((forward) => {
          const listenId = `${routeIdPrefix}-${forward.id}-listen`;
          const targetId = `${routeIdPrefix}-${forward.id}-target`;
          const target = forward.mode === "dynamic_socks" ? t("SOCKS5 动态目标") : forward.targetAddress ?? t("目标未指定");
          return <article className="forwarding-row" key={forward.id}>
            <span className={`forwarding-state${forward.status === "running" ? " active" : ""}`} aria-label={forward.status === "running" ? t("运行中") : t("已停止")}>
              {forward.status === "running" ? <Circle size={9} fill="currentColor" /> : <Circle size={9} />}
            </span>
            <ForwardRoute name={forward.connectionName} source={forward.listenAddress} target={target} listenId={listenId} targetId={targetId} />
            <span className="forwarding-mode-label">{t(forwardingModes[forward.mode].label)}</span>
            <span className={forward.status === "running" ? "forwarding-status-label active" : "forwarding-status-label"}>{forward.status === "running" ? t("运行中") : t("已停止")}</span>
            <button className="icon-button forwarding-stop-button" type="button" aria-label={forward.status === "running" ? t("停止转发") : t("移除记录")} aria-describedby={`${listenId} ${targetId}`} data-tooltip={forward.status === "running" ? t("停止转发") : undefined} onClick={(event) => stopForward(forward.id, event.currentTarget)} onBlur={(event) => {
              const button = event.currentTarget;
              // 正常离开控件时取消焦点恢复，行卸载后由布局效果承接
              if (pendingStopFocusRef.current?.button === button && button.isConnected) pendingStopFocusRef.current = null;
            }}>
              {forward.status === "running" ? <Square size={14} /> : <span>{t("移除")}</span>}
            </button>
          </article>;
        })}
      </div>}
  </section>;

  return (
    <div className="forwarding-pane" ref={paneRef}>
      {hasRunningForwards && forwardList}
      <section className="forwarding-setup">
        <div className="forwarding-section-heading">
          <div>
            <h2 ref={setupHeadingRef} tabIndex={-1}>{t(title)}</h2>
            <p title={t(description)}>{t(description)}</p>
          </div>
          <div className="forwarding-host-value">
            <Server size={15} aria-hidden="true" />
            <span>{t("SSH 连接")}</span>
            <strong title={host?.name}>{host?.name ?? t("请先选择服务器")}</strong>
          </div>
        </div>
        <form className={`forwarding-form forwarding-form--${mode}`} onSubmit={submit} onChange={() => setSavedRuleFeedback(null)}>
          <label className="forwarding-field">
            <span>{t("转发类型")}</span>
            <select aria-label={t("转发类型")} value={mode} onChange={(event) => setMode(event.target.value as PortForwardMode)} disabled={starting}>
              {Object.entries(forwardingModes).map(([value, item]) => <option key={value} value={value}>{t(item.label)}</option>)}
            </select>
          </label>
          {mode === "remote" ? <>
            <label className="forwarding-field forwarding-bind">
              <span>{t("服务器监听地址")}</span>
              <select aria-label={t("服务器监听地址")} value={remoteBindAddress} onChange={(event) => setRemoteBindAddress(event.target.value)} disabled={starting}>
                <option value="127.0.0.1">{t("127.0.0.1（仅服务器本机）")}</option>
                <option value="0.0.0.0">{t("0.0.0.0（所有 IPv4 网卡）")}</option>
              </select>
            </label>
            <PortField label="服务器监听端口" value={remoteListenPort} onChange={setRemoteListenPort} disabled={starting} automaticHint="0 表示由服务器分配" />
            <TargetField label="本机目标地址" value={localTargetHost} onChange={setLocalTargetHost} disabled={starting} hint="从运行 LiteShell 的电脑访问" />
            <PortField label="本机目标端口" value={localTargetPort} onChange={setLocalTargetPort} disabled={starting} />
          </> : <>
            <PortField label="本机监听端口" value={localPort} onChange={setLocalPort} disabled={starting} automaticHint="0 表示自动分配" />
            {mode === "local" && <>
              <TargetField label="远程目标地址" value={remoteHost} onChange={setRemoteHost} disabled={starting} hint="从 SSH 服务器一侧访问" />
              <PortField label="远程目标端口" value={remotePort} onChange={setRemotePort} disabled={starting} />
            </>}
          </>}
          <div className="forwarding-form-actions">
            <p id={`${routeIdPrefix}-note`} className={`forwarding-safety-note${exposed ? " warning" : ""}`}>
              {exposed && <ShieldAlert size={16} aria-hidden="true" />}
              {t(safetyNote)}
            </p>
            <button ref={saveRuleButtonRef} className="secondary-button forwarding-save-rule-button" type="button" disabled={!canSave} onClick={saveCurrentRule}>{t("保存常用规则")}</button>
            <button className="primary-button forwarding-start-button" type="submit" aria-describedby={`${routeIdPrefix}-note`} disabled={!canStart}>
              {starting ? <LoaderCircle className="loading-icon-bounce" size={15} /> : <Play size={14} />}
              {starting ? t("正在连接…") : t("启动转发")}
            </button>
          </div>
        </form>
        {!isTauri && <p className="forwarding-error" role="status">{t("请在 LiteShell 桌面应用中启动 SSH 端口转发。")}</p>}
        {error && <p className="forwarding-error" role="alert">{t(error)}</p>}
        {message && <p className="forwarding-success" role="status">{t(message)}</p>}
        {savedRuleFeedback && <p className={`forwarding-${savedRuleFeedback.kind}`} role={savedRuleFeedback.kind === "error" ? "alert" : "status"}>{t(savedRuleFeedback.message)}</p>}
      </section>

      {visibleSavedRules.length > 0 && <section className="forwarding-list-section" aria-label={t("常用转发规则")}>
        <div className="forwarding-list-heading"><h2>{t("常用转发规则")}</h2><span>{visibleSavedRules.length} {t("条")}</span></div>
        <div className="forwarding-list forwarding-saved-rules-list">
          {visibleSavedRules.map((rule) => {
            const [source, target] = formatSavedForwardRoute(rule.request, t);
            const listenId = `${routeIdPrefix}-saved-${rule.id}-listen`;
            const targetId = `${routeIdPrefix}-saved-${rule.id}-target`;
            return (
              <article className="forwarding-row forwarding-saved-row" key={rule.id}>
                <ForwardRoute name={rule.connectionName} source={source} target={target} listenId={listenId} targetId={targetId} />
                <span className="forwarding-mode-label">{t(forwardingModes[rule.request.mode].label)}</span>
                <button className="secondary-button forwarding-saved-start-button" type="button" aria-describedby={`${listenId} ${targetId}`} disabled={!isTauri || starting} onClick={() => { setSavedRuleFeedback(null); onStart(rule.request); }}><Play size={13} />{t("启动")}</button>
                <button className="icon-button forwarding-stop-button" type="button" aria-label={`${t("删除规则")} ${rule.connectionName}`} aria-describedby={`${listenId} ${targetId}`} data-tooltip={t("删除规则")} onClick={(event) => removeSavedRule(rule.id, event.currentTarget)}><Trash2 size={15} /></button>
              </article>
            );
          })}
        </div>
      </section>}

      {!hasRunningForwards && forwardList}
    </div>
  );
}

const forwardingModes = {
  local: {
    label: "本地端口",
    title: "本地端口转发",
    description: "通过 SSH 隧道访问服务器可达的 TCP 服务",
    note: "本地转发仅监听 127.0.0.1；未固定的主机密钥会阻止转发。",
  },
  dynamic_socks: {
    label: "动态 SOCKS5",
    title: "动态 SOCKS5 转发",
    description: "让本机应用通过 SSH 服务器访问 TCP 服务",
    note: "SOCKS5 仅监听本机 127.0.0.1，未启用本机密码认证；请仅允许可信的本机应用使用。",
  },
  remote: {
    label: "远程端口",
    title: "远程端口转发",
    description: "让服务器上的连接通过 SSH 隧道访问本机服务",
    note: "远程监听默认仅允许服务器本机访问。未确认主机密钥时无法转发。",
  },
};

type ForwardFieldProps<T> = {
  label: string;
  value: T;
  onChange: (value: T) => void;
  disabled: boolean;
};

function PortField({ label, value, onChange, disabled, automaticHint }: ForwardFieldProps<number> & { automaticHint?: string }) {
  const t = useLocaleText();
  const hintId = useId();
  const automatic = Boolean(automaticHint);
  const invalid = !isForwardPort(value, automatic);
  const hint = invalid ? (automatic ? "端口需在 0 到 65535 之间" : "端口需在 1 到 65535 之间") : automaticHint;
  return <label className="forwarding-field">
    <span>{t(label)}</span>
    <input type="number" required min={automatic ? 0 : 1} max={65535} value={Number.isNaN(value) ? "" : value}
      aria-label={t(label)} aria-invalid={invalid || undefined} aria-describedby={hint ? hintId : undefined}
      onChange={(event) => onChange(event.target.valueAsNumber)} disabled={disabled} />
    {hint && <small id={hintId}>{t(hint)}</small>}
  </label>;
}

function TargetField({ label, value, onChange, disabled, hint }: ForwardFieldProps<string> & { hint: string }) {
  const t = useLocaleText();
  const hintId = useId();
  const invalid = !isSafeForwardText(value, 253);
  return <label className="forwarding-field forwarding-target-host">
    <span>{t(label)}</span>
    <input type="text" required maxLength={253} value={value} aria-label={t(label)}
      aria-invalid={invalid || undefined} aria-describedby={hintId} onChange={(event) => onChange(event.target.value)} disabled={disabled} />
    <small id={hintId}>{t(invalid ? "请输入有效的目标地址" : hint)}</small>
  </label>;
}

function ForwardRoute({ name, source, target, listenId, targetId }: {
  name: string;
  source: string;
  target: string;
  listenId: string;
  targetId: string;
}) {
  return <div className="forwarding-route-copy">
    <strong title={name}>{name}</strong>
    <div className="forwarding-route">
      <code id={listenId} title={source}>{source}</code>
      <ArrowRight size={14} aria-hidden="true" />
      <code id={targetId} title={target}>{target}</code>
    </div>
  </div>;
}

function adjacentForwardingAction(button: HTMLButtonElement): HTMLButtonElement | null {
  const row = button.closest(".forwarding-row");
  const adjacent = row?.nextElementSibling ?? row?.previousElementSibling;
  return adjacent?.querySelector<HTMLButtonElement>(".forwarding-stop-button") ?? null;
}

function formatSavedForwardRoute(request: PortForwardDraft, t: (text: string) => string): [string, string] {
  const formatPort = (port: number) => port === 0 ? t("自动分配") : String(port);
  const formatEndpoint = (host: string, port: number) => `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${formatPort(port)}`;
  if (request.mode === "local") {
    return [`127.0.0.1:${formatPort(request.localPort)}`, formatEndpoint(request.remoteHost, request.remotePort)];
  }
  if (request.mode === "dynamic_socks") {
    return [`127.0.0.1:${formatPort(request.localPort)}`, t("SOCKS5 动态目标")];
  }
  return [formatEndpoint(request.remoteBindAddress, request.remotePort), formatEndpoint(request.localHost, request.localPort)];
}
