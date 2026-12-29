import { useContext, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { History, RotateCcw, Search } from "lucide-react";
import { LocaleContext, useLocaleText, type AppLocale } from "../../lib/localization";
import { normalizeSqliteTime } from "../../lib/sqliteTime";

type McpAuditEvent = {
  id: string;
  recordedAt: string;
  clientId: string | null;
  hostId: string | null;
  hostName: string | null;
  toolName: string;
  operationSummary: string;
  authorizationDecision: string;
  executionResult: string;
  durationMs: number;
  errorKind: string | null;
};

function formatMcpAuditDecision(value: string) {
  if (value === "allowed") return "已授权";
  if (value === "pending") return "等待确认";
  if (value === "denied") return "已拒绝";
  return value;
}

function formatMcpAuditResult(value: string) {
  const labels: Record<string, string> = {
    success: "成功",
    failure: "失败",
    awaiting_approval: "等待桌面批准",
    in_progress: "执行中或结果待确认",
    cancelled: "已取消",
    remote_exit: "远程命令失败",
  };
  return labels[value] ?? value;
}

function mcpAuditStatusClass(event: McpAuditEvent) {
  if (event.authorizationDecision === "denied" || event.executionResult === "failure" || event.executionResult === "remote_exit") {
    return "log-event-status failed";
  }
  if (event.authorizationDecision === "pending" || event.executionResult === "awaiting_approval" || event.executionResult === "in_progress") {
    return "log-event-status pending";
  }
  if (event.executionResult === "success") return "log-event-status success";
  return "log-event-status";
}

function formatAuditTime(value: string, locale: AppLocale) {
  const date = new Date(normalizeSqliteTime(value));
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN");
}

export function McpAuditLog() {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const [events, setEvents] = useState<McpAuditEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState(false);

  const refresh = async () => {
    if (loading) return;
    if (!isTauri()) {
      setErrorMessage("请在 LiteShell 桌面端查看 MCP 调用记录");
      return;
    }
    setLoading(true);
    setErrorMessage("");
    try {
      const events = await invoke<McpAuditEvent[]>("list_recent_mcp_audit_events");
      setEvents(events);
    } catch (error) {
      setErrorMessage(`读取 MCP 调用记录失败：${String(error)}`);
    } finally {
      setLoading(false);
    }
  };

  const term = search.trim().toLowerCase();
  const visibleEvents = term
    ? events.filter((event) => [
      event.recordedAt,
      event.clientId ?? "",
      event.hostId ?? "",
      event.hostName ?? "",
      event.toolName,
      event.operationSummary,
      t(event.operationSummary),
      event.authorizationDecision,
      t(formatMcpAuditDecision(event.authorizationDecision)),
      event.executionResult,
      t(formatMcpAuditResult(event.executionResult)),
      event.errorKind ?? "",
      String(event.durationMs),
    ].some((value) => value.toLowerCase().includes(term)))
    : events;

  return <>
    <div className="mcp-audit-link">
      <div><strong>{t("调用审计")}</strong><span>{t("集中查看最近 50 条 MCP 工具调用记录")}</span></div>
      <button className="secondary-button" type="button" aria-expanded={expanded} onClick={() => {
        if (!expanded) void refresh();
        setExpanded(!expanded);
      }}>
        <History size={14} />{t(expanded ? "收起调用记录" : "查看调用记录")}
      </button>
    </div>
    {expanded && <section className="log-pane mcp-audit-settings" aria-label={t("MCP 调用记录")}>
      <div className="log-pane-heading">
        <div><h2>{t("MCP 调用记录")}</h2><p>{t("最近 50 条工具调用；远程文件内容和命令输出不会显示在审计中。")}</p></div>
        <div className="log-pane-actions">
          <label className="log-audit-search">
            <Search size={14} aria-hidden="true" />
            <input type="search" aria-label={t("筛选 MCP 调用")} placeholder={t("搜索主机、工具、客户端或操作")}
              value={search} onChange={event => setSearch(event.target.value)} />
          </label>
          <button className="secondary-button" type="button" onClick={() => void refresh()} disabled={!isTauri() || loading}>
            <RotateCcw size={14} />{loading ? t("正在读取…") : t("刷新")}
          </button>
        </div>
      </div>
      {loading && events.length === 0 && <p className="log-pane-state" role="status">{t("正在读取本机审计记录…")}</p>}
      {errorMessage && <p className="log-pane-error" role="alert">{t(errorMessage)}</p>}
      {!loading && !errorMessage && events.length === 0 && <div className="log-pane-empty"><History size={23} aria-hidden="true" /><strong>{t("还没有 MCP 调用记录")}</strong><span>{t("外部客户端调用 LiteShell MCP 工具后，记录会显示在这里。")}</span></div>}
      {events.length > 0 && visibleEvents.length === 0 && <div className="log-pane-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有匹配的 MCP 记录")}</strong><span>{t("尝试更换关键词，或清空搜索。")}</span></div>}
      {visibleEvents.length > 0 && <div className="log-list">
        {visibleEvents.map(event => <article className="log-row" key={event.id}>
          <div className="log-event-content">
            <div className="log-event-heading">
              <strong>{event.toolName}</strong>
              <span className={mcpAuditStatusClass(event)}>
                {t(formatMcpAuditDecision(event.authorizationDecision))} · {t(formatMcpAuditResult(event.executionResult))}
              </span>
            </div>
            <p className="log-event-summary">
              <strong>{event.hostName ?? event.hostId ?? t("无目标主机")}</strong>
              <span>{t(event.operationSummary)}</span>
            </p>
            <div className="log-event-meta">
              <time dateTime={normalizeSqliteTime(event.recordedAt)}>{formatAuditTime(event.recordedAt, locale)}</time>
              <span>{event.clientId ?? t("客户端未提供名称")}</span>
              <span>{event.durationMs} ms</span>
              {event.errorKind && <span>{t("错误：")}{event.errorKind}</span>}
            </div>
          </div>
        </article>)}
      </div>}
    </section>}
  </>;
}
