import { memo, useCallback, useContext, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowRight, FileInput, History, List, Plus, Server, SquareTerminal, Star, X } from "lucide-react";
import { isCompositionKey } from "../../lib/keyboard";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { normalizeSqliteTime } from "../../lib/sqliteTime";
import { renderConnectionRows } from "./renderConnectionRows";
import { ConnectionState } from "./ConnectionState";
import { moveConnectionFocus } from "./moveConnectionFocus";
import {
  connectionAddress, homeConnections, matchesAddress, parseQuickConnect,
  type Connection, type HostSessions, type SessionStatus, type SshAddress,
} from "./connection";

type HomeView = "recent" | "favorites" | "all";

type HomeDashboardProps = {
  onImport?: () => void;
  onFind: () => void;
  firstConnection: boolean;
  hosts: Connection[];
  sessionsByHost: HostSessions;
  sessionCount: number;
  connectedCount: number;
  loading: boolean;
  error: string;
  favoriteError: { hostId: string; message: string } | null;
  onConnect: (host: Connection) => void;
  onCreate: (address?: SshAddress) => void;
  onToggleFavorite: (host: Connection) => void;
  onRetryLoad: () => void;
};

export const HomeDashboard = memo(function HomeDashboard({
  firstConnection, hosts, sessionsByHost, sessionCount, connectedCount, loading, error, favoriteError,
  onConnect, onCreate, onToggleFavorite, onRetryLoad, onImport, onFind,
}: HomeDashboardProps) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const [input, setInput] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [view, setView] = useState<HomeView | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const favoritesRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const address = submitted ? parseQuickConnect(input) : null;
  const invalid = submitted && !address;
  const recent = useMemo(() => homeConnections(hosts, false), [hosts]);
  const favorites = useMemo(() => homeConnections(hosts, true), [hosts]);
  const current = view ?? (recent.length ? "recent" : "all");
  const matches = address ? hosts.filter((host) => matchesAddress(host, address)) : [];
  const choosing = matches.length > 1;
  const rows = choosing ? matches : current === "all" ? hosts : current === "favorites" ? favorites : recent;
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(locale === "en_us" ? "en-US" : "zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }), [locale]);
  const showingFavorites = current === "favorites" && !choosing;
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
      // 有多个同地址账号时由用户选择，不能默认连接第一个
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>(".home-dashboard-host")?.focus());
      return;
    }
    setSubmitted(false);
    if (matches[0]) onConnect(matches[0]);
    else onCreate(target);
  };

  const showList = (next: HomeView) => {
    setSubmitted(false);
    setView(next);
    listRef.current?.scrollTo(0, 0);
  };

  const clearInput = () => {
    setSubmitted(false);
    setInput("");
    inputRef.current?.focus();
  };

  return <section className={`home-dashboard${firstConnection ? " is-first-connection" : ""}`} aria-labelledby="home-dashboard-title">
    <header className="home-dashboard-header">
      {firstConnection && <img src={new URL("../../../src-tauri/icons/icon.svg", import.meta.url).href} alt="LiteShell" />}
      <h2 id="home-dashboard-title">{t(firstConnection ? "连接第一台服务器" : "快速连接")}</h2>
      {firstConnection && <p>{t("输入 SSH 地址，或从 OpenSSH 配置导入服务器。")}</p>}
      {!error && sessionCount > 0 && <button className="home-summary" type="button" onClick={onFind}
        aria-haspopup="dialog" data-tooltip={t("查找会话或服务器（Ctrl+Shift+O）")}>
        <span>{t("打开的终端")} <b>{sessionCount}</b></span>
        <span>{t("已连接")} <b>{connectedCount}</b></span>
        <ArrowRight size={14} aria-hidden="true" />
      </button>}
    </header>
    <form className="home-connect" onSubmit={submit}>
      <label className="home-address">
        <SquareTerminal size={18} aria-hidden="true" /><span>SSH</span>
        <input ref={inputRef} value={input} aria-label={t("快速连接")} placeholder={t("用户名@主机地址:端口")}
          autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={invalid} aria-describedby={invalid ? "quick-connect-error" : undefined}
          onChange={(event) => { setInput(event.target.value); setSubmitted(false); }}
          onKeyDown={(event) => {
            if (isCompositionKey(event.nativeEvent)) return;
            if (event.key === "Escape") clearInput();
            if (event.key === "ArrowDown" && listRef.current) {
              moveConnectionFocus(event, listRef.current, ".home-dashboard-host", inputRef.current);
            }
          }} />
      </label>
      {input && <button type="button" className="icon-button home-address-clear" aria-label={t("清除地址")} data-tooltip={t("清除地址")} onClick={clearInput}><X size={15} /></button>}
      <button className="primary-button" type="submit" disabled={loading || Boolean(error)}>{t("连接")}<ArrowRight size={16} /></button>
    </form>
    {invalid && <p className="home-dashboard-error" id="quick-connect-error" role="alert">{t("请输入主机地址，或使用 用户名@主机地址:端口")}</p>}
    {firstConnection ? <div className="home-start-actions">
      <button type="button" onClick={() => onCreate()}><Plus size={16} />{t("新建连接")}</button>
      {onImport && <button type="button" onClick={onImport}><FileInput size={16} />{t("导入配置")}</button>}
    </div> : <>
      <div className="home-filters">
        <button type="button" aria-pressed={!choosing && current === "recent"} onClick={() => showList("recent")}><History size={16} aria-hidden="true" />{t("最近连接")}</button>
        <button type="button" ref={favoritesRef} aria-pressed={showingFavorites} onClick={() => showList("favorites")}><Star size={16} aria-hidden="true" />{t("我的收藏")}</button>
        <button type="button" aria-pressed={!choosing && current === "all"} onClick={() => showList("all")}><List size={16} aria-hidden="true" />{t("全部服务器")}</button>
      </div>
      {choosing && <p className="home-dashboard-message" role="status">{t("匹配到多个连接，请选择一个")}</p>}
      <div className="home-dashboard-list" ref={listRef} onKeyDown={event => {
        if (event.target instanceof Element && event.target.matches(".home-dashboard-host")) {
          moveConnectionFocus(event, event.currentTarget, ".home-dashboard-host", inputRef.current);
        }
      }}>
        {loading && hosts.length === 0 && <p className="home-dashboard-message" role="status">{t("正在读取已保存的服务器…")}</p>}
        {error && <>
          <p className="home-dashboard-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>
          <button className="secondary-button connection-list-retry" type="button" aria-disabled={loading || undefined} onClick={onRetryLoad}>{t("重新读取连接列表")}</button>
        </>}
        {!error && !loading && rows.length === 0 && <div className="home-dashboard-empty">
          {showingFavorites ? <Star size={28} /> : <History size={28} />}
          <strong>{t(showingFavorites ? "还没有收藏的服务器" : "还没有最近连接的服务器")}</strong>
          {showingFavorites && <p>{t("点击服务器右侧的星标，即可加入收藏。")}</p>}
          <button type="button" className="secondary-button" onClick={() => showList("all")}>{t("查看全部服务器")}</button>
        </div>}
        {!error && rows.length > 0 && <>
          <div className="home-columns home-list-heading" aria-hidden="true">
            <span>{t("服务器")}</span><span className="home-group">{t("分组")}</span>
            <span className="home-time">{t("上次连接")}</span><span className="home-action">{t("操作")}</span>
          </div>
          {renderConnectionRows(rows, 59, (host) => <HomeConnectionRow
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
    </>}
  </section>;
});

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

  return <div className="home-columns home-row">
    <button type="button" className="home-dashboard-host" onClick={() => onConnect(host)} title={`${host.name}\n${endpoint} · ${group}`}>
      <span className="home-identity">
        <span className="home-server-icon"><Server size={17} aria-hidden="true" /><ConnectionState status={status} /></span>
        <span className="home-details">
          <strong className="home-name">{host.name}</strong>
          <span className="home-endpoint">{endpoint}</span>
        </span>
      </span>
      <span className="home-group">{group}</span>
      {date && !Number.isNaN(date.getTime())
        ? <time className="home-time" dateTime={date.toISOString()} title={date.toLocaleString(locale === "en_us" ? "en-US" : "zh-CN")}>{dateFormat.format(date)}</time>
        : <span className="home-time">—</span>}
      <span className="home-action"><SquareTerminal size={15} aria-hidden="true" />{t(status ? "切换" : "连接")}</span>
    </button>
    <button type="button" className="icon-button home-star" aria-label={favoriteLabel} data-tooltip={favoriteLabel} aria-pressed={host.favorite} onClick={() => onToggleFavorite(host)}>
      <Star size={16} fill={host.favorite ? "currentColor" : "none"} />
    </button>
    {error && <p className="home-dashboard-error" role="alert">{t(error)}</p>}
  </div>;
});
