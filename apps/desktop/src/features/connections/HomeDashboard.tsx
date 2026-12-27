import { memo, useCallback, useContext, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowRight, FileInput, Plus, SquareTerminal, Star } from "lucide-react";
import { isCompositionKey } from "../../lib/keyboard";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { normalizeSqliteTime } from "../../lib/sqliteTime";
import { ConnectionState } from "./ConnectionState";
import {
  connectionAddress, homeConnections, matchesAddress, parseQuickConnect,
  type Connection, type HostSessions, type SessionStatus, type SshAddress,
} from "./connection";

type HomeDashboardProps = {
  hosts: Connection[];
  sessionsByHost: HostSessions;
  sessionCount: number;
  connectedCount: number;
  loading: boolean;
  error: string;
  favoriteError: { hostId: string; message: string } | null;
  onConnect: (host: Connection) => void;
  onCreate: (address?: SshAddress) => void;
  onImport?: () => void;
  onToggleFavorite: (host: Connection) => void;
  onRetryLoad: () => void;
};

export function HomeDashboard({
  hosts, sessionsByHost, sessionCount, connectedCount, loading, error, favoriteError,
  onConnect, onCreate, onImport, onToggleFavorite, onRetryLoad,
}: HomeDashboardProps) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const [input, setInput] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [favorites, setFavorites] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const favoritesRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const address = submitted ? parseQuickConnect(input) : null;
  const invalid = submitted && !address;
  const entries = useMemo(() => homeConnections(hosts, favorites), [hosts, favorites]);
  const showSaved = !favorites && entries.length === 0 && hosts.length > 0;
  const matches = address ? hosts.filter((host) => matchesAddress(host, address)) : [];
  const choosing = matches.length > 1;
  const rows = choosing ? matches : showSaved ? hosts : entries;
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(locale === "en_us" ? "en-US" : "zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }), [locale]);
  const showingFavorites = favorites && !choosing;
  const toggleFavorite = useCallback((host: Connection) => {
    if (showingFavorites) favoritesRef.current?.focus();
    onToggleFavorite(host);
  }, [showingFavorites, onToggleFavorite]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (loading || error) return;
    const target = parseQuickConnect(input);
    if (!target) {
      setSubmitted(true);
      inputRef.current?.focus();
      return;
    }
    const matches = hosts.filter((host) => matchesAddress(host, target));
    if (matches.length > 1) {
      setSubmitted(true);
      listRef.current?.scrollTo(0, 0);
      return;
    }
    setSubmitted(false);
    if (matches[0]) onConnect(matches[0]);
    else onCreate(target);
  };

  const showList = (next: boolean) => {
    setSubmitted(false);
    setFavorites(next);
    listRef.current?.scrollTo(0, 0);
  };

  return <section className="home-dashboard" aria-labelledby="home-dashboard-title">
    <header className="home-dashboard-header">
      <h2 id="home-dashboard-title">{t("快速连接")}</h2>
      <button type="button" className="text-tool" onClick={() => onCreate()}><Plus size={16} />{t("新建连接")}</button>
      {onImport && <button type="button" className="text-tool" onClick={onImport}><FileInput size={16} />{t("导入配置")}</button>}
    </header>
    <form className="home-connect" onSubmit={submit}>
      <label className="home-address">
        <SquareTerminal size={18} aria-hidden="true" /><span>SSH</span>
        <input ref={inputRef} value={input} aria-label={t("快速连接")} placeholder={t("用户名@主机地址:端口")}
          autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={invalid} aria-describedby={invalid ? "quick-connect-error" : undefined}
          onChange={(event) => { setInput(event.target.value); setSubmitted(false); }}
          onKeyDown={(event) => { if (event.key === "Escape" && !isCompositionKey(event.nativeEvent)) { setSubmitted(false); setInput(""); } }} />
      </label>
      <button className="primary-button" type="submit" disabled={loading || Boolean(error)}>{t("连接")}<ArrowRight size={16} /></button>
    </form>
    {invalid && <p className="home-dashboard-error" id="quick-connect-error" role="alert">{t("请输入主机地址，或使用 用户名@主机地址:端口")}</p>}
    <div className="home-filters">
      <button type="button" aria-pressed={!choosing && !favorites} onClick={() => showList(false)}>{t(showSaved ? "已保存的服务器" : "最近连接")}</button>
      <button type="button" ref={favoritesRef} aria-pressed={showingFavorites} onClick={() => showList(true)}>{t("我的收藏")}</button>
      {sessionCount > 0 && <span>{t("打开的终端")} {sessionCount} · {t("已连接")} {connectedCount}</span>}
    </div>
    {choosing && <p className="home-dashboard-message" role="status">{t("匹配到多个连接，请选择一个")}</p>}
    <div className="home-dashboard-list" ref={listRef}>
      {loading && hosts.length === 0 && <p className="home-dashboard-message" role="status">{t("正在读取已保存的服务器…")}</p>}
      {error && <>
        <p className="home-dashboard-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>
        <button className="secondary-button connection-list-retry" type="button" aria-disabled={loading || undefined} onClick={onRetryLoad}>{t("重新读取连接列表")}</button>
      </>}
      {!error && !loading && rows.length === 0 && <div className="home-dashboard-empty">
        {favorites ? <Star size={28} /> : <SquareTerminal size={32} />}
        <strong>{t(favorites ? "还没有收藏的服务器" : "连接第一台服务器")}</strong>
        <p>{t(favorites ? "选择服务器名称旁的星标，即可加入收藏。" : "在上方输入 SSH 地址，或新建连接并保存登录信息。")}</p>
      </div>}
      {!error && rows.length > 0 && <>
        <div className="home-columns home-list-heading" aria-hidden="true">
          <span>{t("连接名称")}</span><span>{t("主机地址")}</span><span className="home-group">{t("分组")}</span>
          <span className="home-time">{t("上次连接")}</span><span>{t("操作")}</span>
        </div>
        {rows.map((host) => <HomeConnectionRow
          key={host.id}
          host={host}
          status={sessionsByHost.get(host.id)?.status}
          dateFormat={dateFormat}
          error={favoriteError?.hostId === host.id ? favoriteError.message : undefined}
          onConnect={onConnect}
          onToggleFavorite={toggleFavorite}
        />)}
      </>}
    </div>
  </section>;
}

type HomeConnectionRowProps = Pick<HomeDashboardProps, "onConnect" | "onToggleFavorite"> & {
  host: Connection;
  status?: SessionStatus;
  dateFormat: Intl.DateTimeFormat;
  error?: string;
};

const HomeConnectionRow = memo(function HomeConnectionRow({ host, status, dateFormat, error, onConnect, onToggleFavorite }: HomeConnectionRowProps) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const endpoint = connectionAddress(host);
  const group = host.groupName || t("未分组");
  const date = host.lastConnectedAt ? new Date(normalizeSqliteTime(host.lastConnectedAt)) : null;
  const favoriteLabel = t(host.favorite ? "取消收藏 {name}" : "收藏 {name}").replace("{name}", host.name);

  return <div className="home-row">
    <button type="button" className="icon-button home-star" aria-label={favoriteLabel} data-tooltip={favoriteLabel} aria-pressed={host.favorite} onClick={() => onToggleFavorite(host)}>
      <Star size={16} fill={host.favorite ? "currentColor" : "none"} />
    </button>
    <button type="button" className="home-columns home-dashboard-host" onClick={() => onConnect(host)} title={`${host.name}\n${endpoint} · ${group}`}>
      <span className="home-name">{host.name}</span>
      <span className="home-endpoint">{endpoint}</span><span className="home-group">{group}</span>
      {date && !Number.isNaN(date.getTime())
        ? <time className="home-time" dateTime={date.toISOString()} title={date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN")}>{dateFormat.format(date)}</time>
        : <span className="home-time">—</span>}
      <span className="home-action"><ConnectionState status={status} />{t(status ? "切换" : "连接")}</span>
    </button>
    {error && <p className="home-dashboard-error" role="alert">{t(error)}</p>}
  </div>;
});
