import { ArrowRight, Circle, LoaderCircle, Network, Play, Square, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { useLocaleText } from "../../lib/localization";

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

export type PortForwardDraft = {
  connectionId: string;
} & (
  | { mode: "local"; localPort: number; remoteHost: string; remotePort: number }
  | { mode: "dynamic_socks"; localPort: number }
  | { mode: "remote"; remoteBindAddress: string; remotePort: number; localHost: string; localPort: number }
);

type SavedPortForwardRule = {
  id: string;
  connectionName: string;
  request: PortForwardDraft;
};

const savedForwardRulesStorageKey = "termarc.saved-port-forward-rules.v1";
const maxSavedForwardRules = 100;

type ForwardPaneProps = {
  host: { id: string; name: string } | null;
  forwards: PortForwardInfo[];
  isTauri: boolean;
  starting: boolean;
  error: string;
  message: string;
  onStart: (request: PortForwardDraft) => void;
  onStop: (forwardId: string) => void;
};

export function ForwardPane({ host, forwards, isTauri, starting, error, message, onStart, onStop }: ForwardPaneProps) {
  const t = useLocaleText();
  const [mode, setMode] = useState<PortForwardMode>("local");
  const [localPort, setLocalPort] = useState(0);
  const [remoteHost, setRemoteHost] = useState("127.0.0.1");
  const [remotePort, setRemotePort] = useState(22);
  const [remoteBindAddress, setRemoteBindAddress] = useState("127.0.0.1");
  const [remoteListenPort, setRemoteListenPort] = useState(0);
  const [localTargetHost, setLocalTargetHost] = useState("127.0.0.1");
  const [localTargetPort, setLocalTargetPort] = useState(8080);
  const [savedRules, setSavedRules] = useState<SavedPortForwardRule[]>(readSavedForwardRules);
  const [savedRuleFeedback, setSavedRuleFeedback] = useState("");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!host) return;
    if (mode === "local") {
      onStart({ mode, connectionId: host.id, localPort, remoteHost, remotePort });
    } else if (mode === "dynamic_socks") {
      onStart({ mode, connectionId: host.id, localPort });
    } else {
      onStart({ mode, connectionId: host.id, remoteBindAddress, remotePort: remoteListenPort, localHost: localTargetHost, localPort: localTargetPort });
    }
  };

  const validLocalPort = Number.isInteger(localPort) && localPort >= 0 && localPort <= 65535;
  const validRemoteTarget = mode === "dynamic_socks"
    || (mode === "local"
      ? Number.isInteger(remotePort) && remotePort >= 1 && remotePort <= 65535 && Boolean(remoteHost.trim())
      : Number.isInteger(remoteListenPort) && remoteListenPort >= 0 && remoteListenPort <= 65535
        && Number.isInteger(localTargetPort) && localTargetPort >= 1 && localTargetPort <= 65535 && Boolean(localTargetHost.trim()));
  const buildCurrentDraft = (): PortForwardDraft | null => {
    if (!host) return null;
    if (mode === "local") return { mode, connectionId: host.id, localPort, remoteHost, remotePort };
    if (mode === "dynamic_socks") return { mode, connectionId: host.id, localPort };
    return { mode, connectionId: host.id, remoteBindAddress, remotePort: remoteListenPort, localHost: localTargetHost, localPort: localTargetPort };
  };
  const validCurrentDraft = (mode === "remote" ? validRemoteTarget : validLocalPort && validRemoteTarget)
    && isPortForwardDraft(buildCurrentDraft())
    && Boolean(host && isSafeForwardText(host.name, 200));
  const visibleSavedRules = host ? savedRules.filter((rule) => rule.request.connectionId === host.id) : [];
  const saveCurrentRule = () => {
    const request = buildCurrentDraft();
    if (!host || !request || !isTauri || starting || !validCurrentDraft) return;
    const existingRule = savedRules.find((rule) => JSON.stringify(rule.request) === JSON.stringify(request));
    const nextRules = existingRule
      ? savedRules.map((rule) => rule.id === existingRule.id ? { ...rule, connectionName: host.name } : rule)
      : [...savedRules, { id: crypto.randomUUID(), connectionName: host.name, request }].slice(-maxSavedForwardRules);
    try {
      localStorage.setItem(savedForwardRulesStorageKey, JSON.stringify(nextRules));
      setSavedRules(nextRules);
      setSavedRuleFeedback("常用转发规则已保存");
    } catch {
      setSavedRuleFeedback("保存转发规则失败");
    }
  };
  const removeSavedRule = (ruleId: string) => {
    const nextRules = savedRules.filter((rule) => rule.id !== ruleId);
    try {
      localStorage.setItem(savedForwardRulesStorageKey, JSON.stringify(nextRules));
      setSavedRules(nextRules);
      setSavedRuleFeedback("常用转发规则已删除");
    } catch {
      setSavedRuleFeedback("删除转发规则失败");
    }
  };
  const title = t(mode === "local" ? "本地端口转发" : mode === "dynamic_socks" ? "动态 SOCKS5 转发" : "远程端口转发");
  const description = t(mode === "local"
    ? "通过 SSH 隧道访问服务器可达的 TCP 服务"
    : mode === "dynamic_socks"
      ? "让本机应用通过 SSH 服务器访问 TCP 服务"
      : "让服务器上的连接通过 SSH 隧道访问本机服务");

  return (
    <div className="forwarding-pane">
      <section className="forwarding-setup">
        <div className="forwarding-section-heading">
          <div>
            <h2>{title}</h2>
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
            <button className="primary-button forwarding-start-button" type="submit" disabled={!isTauri || !host || starting || (mode !== "remote" && !validLocalPort) || !validRemoteTarget}>
              {starting ? <LoaderCircle className="loading-icon-bounce" size={15} /> : <Play size={14} />}
              {starting ? t("正在连接…") : t("启动转发")}
            </button>
            <button className="secondary-button forwarding-save-rule-button" type="button" disabled={!isTauri || !host || starting || !validCurrentDraft} onClick={saveCurrentRule}>{t("保存常用规则")}</button>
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
        {savedRuleFeedback && <p className="forwarding-success" role="status">{t(savedRuleFeedback)}</p>}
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
                  <div className="forwarding-route"><code>{source}</code><ArrowRight size={14} /><code>{target}</code></div>
                </div>
                <span className="forwarding-mode-label">{t(rule.request.mode === "dynamic_socks" ? "动态 SOCKS5" : rule.request.mode === "remote" ? "远程端口" : "本地端口")}</span>
                <button className="secondary-button forwarding-saved-start-button" type="button" disabled={!isTauri || starting} onClick={() => { setSavedRuleFeedback(""); onStart(rule.request); }}><Play size={13} />{t("启动")}</button>
                <button className="icon-button forwarding-stop-button" type="button" aria-label={`${t("删除规则")} ${rule.connectionName}`} data-tooltip={t("删除规则")} onClick={() => removeSavedRule(rule.id)}><Trash2 size={15} /></button>
              </article>
            );
          })}
        </div>
      </section>}

      <section className="forwarding-list-section" aria-label={t("转发规则")}>
        <div className="forwarding-list-heading"><h2>{t("转发列表")}</h2><span>{forwards.length} {t("条")}</span></div>
        {forwards.length === 0
          ? <div className="forwarding-empty"><Network size={24} aria-hidden="true" /><strong>{t("当前没有端口转发")}</strong><span>{t("启动转发后，监听地址和运行状态会显示在这里。")}</span></div>
          : <div className="forwarding-list">
            {forwards.map((forward) => (
              <article className="forwarding-row" key={forward.id}>
                <span className={`forwarding-state${forward.status === "running" ? " active" : ""}`} aria-label={forward.status === "running" ? t("运行中") : t("已停止")}>
                  {forward.status === "running" ? <Circle size={9} fill="currentColor" /> : <Circle size={9} />}
                </span>
                <div className="forwarding-route-copy">
                  <strong>{forward.connectionName}</strong>
                  <div className="forwarding-route">
                    <code>{forward.listenAddress}</code><ArrowRight size={14} />
                    <code>{forward.mode === "dynamic_socks" ? t("SOCKS5 动态目标") : forward.targetAddress ?? t("目标未指定")}</code>
                  </div>
                </div>
                <span className="forwarding-mode-label">{forward.mode === "dynamic_socks" ? t("动态 SOCKS5") : forward.mode === "remote" ? t("远程端口") : t("本地端口")}</span>
                <span className={forward.status === "running" ? "forwarding-status-label active" : "forwarding-status-label"}>{forward.status === "running" ? t("运行中") : t("已停止")}</span>
                <button className="icon-button forwarding-stop-button" type="button" aria-label={forward.status === "running" ? t("停止转发") : t("移除记录")} data-tooltip={forward.status === "running" ? t("停止转发") : undefined} onClick={() => onStop(forward.id)}>
                  {forward.status === "running" ? <Square size={14} /> : <span>{t("移除")}</span>}
                </button>
              </article>
            ))}
          </div>}
      </section>
    </div>
  );
}

function readSavedForwardRules(): SavedPortForwardRule[] {
  try {
    const stored = localStorage.getItem(savedForwardRulesStorageKey);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    const rules = new Map<string, SavedPortForwardRule>();
    for (const value of parsed) {
      if (isSavedForwardRule(value)) rules.set(value.id, value);
    }
    return [...rules.values()].slice(-maxSavedForwardRules);
  } catch {
    return [];
  }
}

function isSavedForwardRule(value: unknown): value is SavedPortForwardRule {
  if (!isRecord(value)) return false;
  return isSafeForwardText(value.id, 128)
    && isSafeForwardText(value.connectionName, 200)
    && isPortForwardDraft(value.request);
}

function isPortForwardDraft(value: unknown): value is PortForwardDraft {
  if (!isRecord(value) || !isSafeForwardText(value.connectionId, 128)) return false;
  if (value.mode === "local") {
    return isPort(value.localPort, true)
      && isSafeForwardText(value.remoteHost, 253)
      && isPort(value.remotePort, false);
  }
  if (value.mode === "dynamic_socks") return isPort(value.localPort, true);
  if (value.mode === "remote") {
    return (value.remoteBindAddress === "127.0.0.1" || value.remoteBindAddress === "0.0.0.0")
      && isPort(value.remotePort, true)
      && isSafeForwardText(value.localHost, 253)
      && isPort(value.localPort, false);
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeForwardText(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.trim().length > 0
    && value.length <= maxLength
    && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

function isPort(value: unknown, allowAutomatic: boolean): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= (allowAutomatic ? 0 : 1)
    && value <= 65535;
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
