import { useCallback, useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { ShieldCheck } from "lucide-react";
import { navigateTabList, tabActivation } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";
import { McpAuditLog } from "./McpAuditLog";
import { McpPermissions } from "./McpPermissions";
import { accessSettingsFromDraft, createAccessDraft, type McpAccessDraft, type McpAccessSettings } from "./mcpAccessDraft";

type McpClientKey = "codex" | "claudeCode" | "cursor";
type McpClientConfiguration = {
  executablePath: string | null;
  codexToml: string | null;
  claudeCodeJson: string | null;
  cursorJson: string | null;
};
type McpServerCheck = { ready: boolean; message: string };
const clientOptions: Record<McpClientKey, { label: string; target: string }> = {
  codex: { label: "Codex", target: "%USERPROFILE%\\.codex\\config.toml" },
  claudeCode: { label: "Claude Code", target: "项目根目录 .mcp.json" },
  cursor: { label: "Cursor", target: "项目目录 .cursor\\mcp.json" },
};

export type McpView = { section: "connection" | "permissions"; client: McpClientKey };

type Props = { view: McpView; onView: (next: McpView) => void };

export function McpSettings({ view, onView }: Props) {
  const t = useLocaleText();
  const { client, section } = view;
  const [draft, setDraft] = useState<McpAccessDraft | null>(() => isTauri() ? null : { enabled: false, hosts: [] });
  const [enabled, setEnabled] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const loading = isTauri() && !draft && !error;
  const disabled = !isTauri() || !draft || saving || Boolean(error);
  const [config, setConfig] = useState<McpClientConfiguration | null>(null);
  const [configError, setConfigError] = useState("");
  const [serverCheck, setServerCheck] = useState<McpServerCheck | null>(null);
  const [checkingServer, setCheckingServer] = useState(false);
  const [actionMessage, setActionMessage] = useState("");

  const changeDraft = useCallback((update: (current: McpAccessDraft) => McpAccessDraft) => {
    setSaved(false);
    setDraft(current => current && update(current));
  }, []);

  const applySettings = (settings: McpAccessSettings) => {
    setEnabled(settings.enabled);
    setDraft(createAccessDraft(settings));
  };

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<McpAccessSettings>("get_mcp_access_settings")
      .then(settings => { if (!cancelled) applySettings(settings); })
      .catch(reason => { if (!cancelled) setError(`读取 MCP 授权失败：${String(reason)}`); });
    return () => { cancelled = true; };
  }, [retry]);

  const reload = () => {
    setError("");
    setDraft(null);
    setSaved(false);
    setRetry(count => count + 1);
  };

  // 搜索框回车不能隐式提交授权，只有保存按钮会调用此操作
  const save = async () => {
    if (disabled || !draft) return;
    setSaving(true);
    setSaved(false);
    try {
      const settings = await invoke<McpAccessSettings>("save_mcp_access_settings", { settings: accessSettingsFromDraft(draft) });
      applySettings(settings);
      setSaved(true);
    } catch (reason) {
      setError(`保存 MCP 授权失败：${String(reason)}`);
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<McpClientConfiguration>("get_mcp_client_configuration")
      .then((configuration) => {
        if (!cancelled) {
          setConfig(configuration);
          setConfigError("");
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) setConfigError(`读取 MCP 客户端配置失败：${String(error)}`);
      });
    return () => { cancelled = true; };
  }, []);

  const checkServer = async () => {
    setCheckingServer(true);
    setActionMessage("");
    try {
      const result = await invoke<McpServerCheck>("check_mcp_server");
      setServerCheck(result);
    } catch (error) {
      setServerCheck({ ready: false, message: `MCP Server 检查失败：${String(error)}` });
    } finally {
      setCheckingServer(false);
    }
  };

  const configText = client === "codex"
    ? config?.codexToml
    : client === "claudeCode"
      ? config?.claudeCodeJson
      : config?.cursorJson;
  const loadingConfig = isTauri() && !config && !configError;
  const copyConfiguration = async () => {
    if (!configText) return;
    try {
      await navigator.clipboard.writeText(configText);
      setActionMessage("配置片段已复制");
    } catch {
      setActionMessage("无法访问剪贴板，请手动复制配置片段");
    }
  };

  const retryAction = error && <button type="button" className="secondary-button" onClick={reload}>
    {t(draft ? "放弃修改并重新读取" : "重新读取授权")}
  </button>;

  return <div className="settings-content mcp-settings">
    <div className="mcp-settings-tabs" role="tablist" aria-label={t("MCP 设置")} onKeyDown={navigateTabList}>
      {(["connection", "permissions"] as const).map(key => <button key={key}
        id={`mcp-tab-${key}`} type="button" role="tab" aria-selected={section === key}
        aria-controls={`mcp-section-${key}`} tabIndex={section === key ? 0 : -1}
        className={section === key ? "active" : ""} {...tabActivation(() => onView({ ...view, section: key }))}>
        {t(key === "connection" ? "接入方式" : "权限管理")}
      </button>)}
    </div>
    <section id="mcp-section-connection" hidden={section !== "connection"} role="tabpanel"
      aria-labelledby="mcp-tab-connection" className="mcp-connection-settings">
      <div className={`mcp-closed${enabled && !error ? " enabled" : ""}`}>
        <ShieldCheck size={19} aria-hidden="true" />
        <div>
          <strong>{t(!isTauri() ? "桌面端设置预览" : loading ? "正在读取 MCP 状态…" : error ? "MCP 状态未知"
            : enabled ? "MCP 访问已开启" : "MCP 访问已关闭")}</strong>
          <p>{t(!isTauri() ? "运行状态和授权数据请在 LiteShell 桌面应用中查看。"
            : loading ? "正在读取本机保存的 MCP 授权。" : error ? "无法确认当前授权，请重新读取后再修改。"
              : enabled ? "外部客户端仅能访问已授权的服务器和操作。" : "独立 MCP Server 当前会拒绝所有工具调用。")}</p>
        </div>
        {retryAction}
      </div>
      <div className="mcp-runtime-card">
        <div className="mcp-runtime-heading"><div><strong>MCP Server · {t("本地 stdio")}</strong><span>{t("由 AI 客户端按需启动的本地独立进程")}</span><span>{t("HTTP 服务暂未提供")}</span></div><button className="secondary-button" type="button" onClick={() => void checkServer()} disabled={!isTauri() || checkingServer || loadingConfig}>{checkingServer ? t("正在检查…") : t("检查可启动")}</button></div>
        <div className="mcp-executable-path"><span>{t("程序路径")}</span><code>{!isTauri() ? t("请在桌面应用中查看") : loadingConfig ? t("正在定位可执行文件…") : config?.executablePath ?? t("未找到可执行文件")}</code></div>
        {serverCheck && <p className={serverCheck.ready ? "settings-saved" : "settings-error"} role="status">{t(serverCheck.message)}</p>}
        {configError && <p className="settings-error" role="alert">{t(configError)}</p>}
      </div>
      <div className="mcp-client-config-panel">
        <div className="mcp-client-config-heading"><div><h3>{t("客户端配置")}</h3><p>{t("选择 AI 客户端并复制对应配置")}</p></div></div>
        <div className="mcp-client-tabs" role="tablist" aria-label={t("AI 客户端")} onKeyDown={navigateTabList}>
          {(["codex", "claudeCode", "cursor"] as const).map(key => <button key={key} id={`mcp-client-${key}`}
            type="button" role="tab" aria-selected={client === key} tabIndex={client === key ? 0 : -1}
            aria-controls="mcp-client-config" className={client === key ? "active" : ""}
            onClick={() => { onView({ ...view, client: key }); setActionMessage(""); }}>
            {clientOptions[key].label}
          </button>)}
        </div>
        <div id="mcp-client-config" className="mcp-client-config-body" role="tabpanel" aria-labelledby={`mcp-client-${client}`}>
          <p className="mcp-config-target">{t("配置位置：")}{t(clientOptions[client].target)}{t("。如果文件已有其他 MCP 配置，请保留原有内容。")}</p>
          {configText
            ? <pre className="mcp-client-config-code"><code>{configText}</code></pre>
            : <p className="dialog-note">{!isTauri() ? t("请在 LiteShell 桌面应用中查看并复制客户端配置。") : loadingConfig ? t("正在生成配置…") : t("当前运行目录中没有 MCP Server；开发版启动时会自动构建。")}</p>}
        </div>
        <div className="mcp-client-config-actions">
          <button className="secondary-button" type="button" onClick={() => void copyConfiguration()} disabled={!configText}>{t("复制配置")}</button>
          {actionMessage && <span role="status">{t(actionMessage)}</span>}
        </div>
      </div>
      <p className="mcp-connection-note">{t("保存授权后，客户端启动的 MCP Server 会立即读取最新设置。")}</p>
    </section>
    <section id="mcp-section-permissions" hidden={section !== "permissions"} role="tabpanel"
      aria-labelledby="mcp-tab-permissions" className="mcp-permissions-settings">
      {draft && <McpPermissions draft={draft} disabled={disabled} onChange={changeDraft} />}
      <McpAuditLog />
    </section>
    {section === "permissions" && <div className="mcp-permissions-actions">
      <div className="mcp-permissions-feedback">
        {loading && <p className="dialog-note" role="status">{t("正在读取 MCP 授权设置…")}</p>}
        {error && <p className="settings-error" role="alert">{t(error)}</p>}
        {saved && <p className="settings-saved" role="status">{t("MCP 授权已保存")}</p>}
        {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中配置 MCP 授权。")}</p>}
      </div>
      {retryAction}
      <button className="primary-button" type="button" disabled={disabled} onClick={() => void save()}>
        {t(saving ? "正在保存…" : "保存 MCP 设置")}
      </button>
    </div>}
  </div>;
}
