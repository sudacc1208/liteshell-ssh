import { ArrowRight, Circle, LoaderCircle, Network, Play, Square, Trash2 } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { useLocaleText } from "../../lib/localization";
import { isPortForwardDraft, isSafeForwardText, type PortForwardDraft, type SavedPortForwardRule } from "./savedForwardRules";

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
  host, forwards, savedRules, onSaveRule, onRemoveRule, isTauri, starting, error, message, onStart, onStop,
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

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canStart) onStart(request);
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
    onStop(forwardId);
  };
  const title = t(mode === "local" ? "本地端口转发" : mode === "dynamic_socks" ? "动态 SOCKS5 转发" : "远程端口转发");
  const description = t(mode === "local"
    ? "通过 SSH 隧道访问服务器可达的 TCP 服务"
    : mode === "dynamic_socks"
      ? "让本机应用通过 SSH 服务器访问 TCP 服务"
      : "让服务器上的连接通过 SSH 隧道访问本机服务");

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
            <div className="forwarding-route-copy">
              <strong>{forward.connectionName}</strong>
              <div className="forwarding-route">
                <code id={listenId} title={forward.listenAddress}>{forward.listenAddress}</code><ArrowRight size={14} aria-hidden="true" />
                <code id={targetId} title={target}>{target}</code>
              </div>
            </div>
            <span className="forwarding-mode-label">{forward.mode === "dynamic_socks" ? t("动态 SOCKS5") : forward.mode === "remote" ? t("远程端口") : t("本地端口")}</span>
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
            <h2 ref={setupHeadingRef} tabIndex={-1}>{title}</h2>
            <p>{description}</p>
          </div>
          <span className="forwarding-loopback-note"><Circle size={8} fill="currentColor" />{mode === "remote" ? t("服务器监听") : t("监听 127.0.0.1")}</span>
        </div>
        <form className={`forwarding-form forwarding-form--${mode}`} onSubmit={submit}>
          <label className="forwarding-field forwarding-host-field">
            <span>{t("SSH 连接")}</span>
            <div className="forwarding-host-value">{host?.name ?? t("请先选择服务器")}</div>
          </label>
          <label className="forwarding-field">
            <span>{t("转发类型")}</span>
            <select aria-label={t("转发类型")} value={mode} onChange={(event) => setMode(event.target.value as PortForwardMode)} disabled={starting}>
              <option value="local">{t("本地端口")}</option>
              <option value="dynamic_socks">{t("动态 SOCKS5")}</option>
              <option value="remote">{t("远程端口")}</option>
            </select>
          </label>
          {mode === "local" && <>
            <label className="forwarding-field">
              <span>{t("本机监听端口")}</span>
              <input aria-label={t("本机监听端口")} type="number" min="0" max="65535" value={Number.isNaN(localPort) ? "" : localPort} onChange={(event) => setLocalPort(event.target.valueAsNumber)} disabled={starting} />
              <small>{t("0 表示自动分配")}</small>
            </label>
            <label className="forwarding-field forwarding-target-host">
              <span>{t("远程目标地址")}</span>
              <input aria-label={t("远程目标地址")} type="text" maxLength={253} value={remoteHost} onChange={(event) => setRemoteHost(event.target.value)} disabled={starting} required />
              <small>{t("从 SSH 服务器一侧访问")}</small>
            </label>
            <label className="forwarding-field">
              <span>{t("远程目标端口")}</span>
              <input aria-label={t("远程目标端口")} type="number" min="1" max="65535" value={Number.isNaN(remotePort) ? "" : remotePort} onChange={(event) => setRemotePort(event.target.valueAsNumber)} disabled={starting} required />
            </label>
          </>}
          {mode === "dynamic_socks" && <label className="forwarding-field">
            <span>{t("本机监听端口")}</span>
            <input aria-label={t("本机监听端口")} type="number" min="0" max="65535" value={Number.isNaN(localPort) ? "" : localPort} onChange={(event) => setLocalPort(event.target.valueAsNumber)} disabled={starting} />
            <small>{t("0 表示自动分配")}</small>
          </label>}
          {mode === "remote" && <>
            <label className="forwarding-field">
              <span>{t("服务器监听地址")}</span>
              <select aria-label={t("服务器监听地址")} value={remoteBindAddress} onChange={(event) => setRemoteBindAddress(event.target.value)} disabled={starting}>
                <option value="127.0.0.1">{t("127.0.0.1（仅服务器本机）")}</option>
                <option value="0.0.0.0">{t("0.0.0.0（所有 IPv4 网卡）")}</option>
              </select>
            </label>
            <label className="forwarding-field">
              <span>{t("服务器监听端口")}</span>
              <input aria-label={t("服务器监听端口")} type="number" min="0" max="65535" value={Number.isNaN(remoteListenPort) ? "" : remoteListenPort} onChange={(event) => setRemoteListenPort(event.target.valueAsNumber)} disabled={starting} />
              <small>{t("0 表示由服务器分配")}</small>
            </label>
            <label className="forwarding-field forwarding-target-host">
              <span>{t("本机目标地址")}</span>
              <input aria-label={t("本机目标地址")} type="text" maxLength={253} value={localTargetHost} onChange={(event) => setLocalTargetHost(event.target.value)} disabled={starting} required />
              <small>{t("从运行 LiteShell 的电脑访问")}</small>
            </label>
            <label className="forwarding-field">
              <span>{t("本机目标端口")}</span>
              <input aria-label={t("本机目标端口")} type="number" min="1" max="65535" value={Number.isNaN(localTargetPort) ? "" : localTargetPort} onChange={(event) => setLocalTargetPort(event.target.valueAsNumber)} disabled={starting} required />
            </label>
          </>}
          <div className="forwarding-form-actions">
            <button className="primary-button forwarding-start-button" type="submit" disabled={!canStart}>
              {starting ? <LoaderCircle className="loading-icon-bounce" size={15} /> : <Play size={14} />}
              {starting ? t("正在连接…") : t("启动转发")}
            </button>
            <button ref={saveRuleButtonRef} className="secondary-button forwarding-save-rule-button" type="button" disabled={!canSave} onClick={saveCurrentRule}>{t("保存常用规则")}</button>
          </div>
        </form>
        <p className="forwarding-safety-note">
          {mode === "remote"
            ? remoteBindAddress === "0.0.0.0"
              ? t("0.0.0.0 会尝试让服务器在所有 IPv4 网卡监听，实际可见范围受 sshd GatewayPorts 和防火墙策略控制。")
              : t("远程监听默认限制在 SSH 服务器本机；未 pin 的主机密钥会阻止转发。")
            : mode === "dynamic_socks"
              ? t("SOCKS5 仅监听本机 127.0.0.1，未启用本机密码认证；请仅允许可信的本机应用使用。")
              : t("本地转发仅监听 127.0.0.1；未固定的主机密钥会阻止转发。")}
        </p>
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
            return (
              <article className="forwarding-row forwarding-saved-row" key={rule.id}>
                <div className="forwarding-route-copy">
                  <strong>{rule.connectionName}</strong>
                  <div className="forwarding-route"><code title={source}>{source}</code><ArrowRight size={14} aria-hidden="true" /><code title={target}>{target}</code></div>
                </div>
                <span className="forwarding-mode-label">{t(rule.request.mode === "dynamic_socks" ? "动态 SOCKS5" : rule.request.mode === "remote" ? "远程端口" : "本地端口")}</span>
                <button className="secondary-button forwarding-saved-start-button" type="button" disabled={!isTauri || starting} onClick={() => { setSavedRuleFeedback(null); onStart(rule.request); }}><Play size={13} />{t("启动")}</button>
                <button className="icon-button forwarding-stop-button" type="button" aria-label={`${t("删除规则")} ${rule.connectionName}`} data-tooltip={t("删除规则")} onClick={(event) => removeSavedRule(rule.id, event.currentTarget)}><Trash2 size={15} /></button>
              </article>
            );
          })}
        </div>
      </section>}

      {!hasRunningForwards && forwardList}
    </div>
  );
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
