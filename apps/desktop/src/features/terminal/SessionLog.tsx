import { useContext, useRef, useState } from "react";
import { History, Search, X } from "lucide-react";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { isCompositionKey } from "../../lib/keyboard";

const statusLabels = { success: "已完成", failure: "失败", cancelled: "已取消", started: "已发起" };
export type SessionOperationLogInput = {
  operation: string;
  detail?: string;
  status: keyof typeof statusLabels;
};
export type SessionOperationLogEntry = SessionOperationLogInput & {
  id: string;
  timestamp: number;
};

type Props = {
  hostName: string;
  entries: SessionOperationLogEntry[];
  visible: boolean;
};

export function SessionLog({ hostName, entries, visible }: Props) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  if (!visible) return null;

  const clear = () => {
    setQuery("");
    search.current?.focus();
  };
  const term = query.trim().toLowerCase();
  const filtered = term ? entries.filter(entry => [t(entry.operation), t(statusLabels[entry.status]), entry.detail]
    .some(value => value?.toLowerCase().includes(term))) : entries;
  const dateFormat = new Intl.DateTimeFormat(locale === "en_us" ? "en-US" : "zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  return <section className="log-pane session-log" aria-label={t("服务器操作记录")}>
    <header className="log-pane-heading">
      <div><h2>{t("服务器操作记录")}</h2><p title={hostName}>{hostName}</p></div>
      <div className="log-audit-search">
        <Search size={15} aria-hidden="true" />
        <input ref={search} value={query} placeholder={t("筛选操作、状态或路径")} aria-label={t("筛选操作、状态或路径")}
          autoComplete="off" spellCheck={false} onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape" && !isCompositionKey(event.nativeEvent)) clear(); }} />
        {query && <button type="button" className="icon-button" aria-label={t("清除筛选")} onClick={clear}><X size={14} /></button>}
      </div>
    </header>
    {!entries.length ? <div className="log-pane-empty">
      <History size={20} aria-hidden="true" /><strong>{t("此服务器暂无操作记录")}</strong>
      <span>{t("通过此服务器标签执行的文件操作、传输和终端命令会显示在这里。")}</span>
    </div> : !filtered.length ? <div className="session-log-no-match" role="status">
      <span>{t("没有匹配的操作记录")}</span><button type="button" className="text-tool" onClick={clear}>{t("清除筛选")}</button>
    </div> : <div className="log-list" key={term}>
      {filtered.map(entry => {
        const date = new Date(entry.timestamp);
        const status = entry.status === "failure" ? "failed" : entry.status === "started" ? "pending" : entry.status;
        return <article key={entry.id} className="session-log-row">
          <time dateTime={date.toISOString()} title={date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN")}>{dateFormat.format(date)}</time>
          <div><strong>{t(entry.operation)}</strong>{entry.detail && <span title={entry.detail}>{entry.detail}</span>}</div>
          <span className={`log-event-status ${status}`}>{t(statusLabels[entry.status])}</span>
        </article>;
      })}
    </div>}
  </section>;
}
