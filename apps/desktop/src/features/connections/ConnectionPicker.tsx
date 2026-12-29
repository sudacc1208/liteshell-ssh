import { useEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent } from "react";
import { connectionAddress, type Connection, type ConnectionGroup, type HostSessions, groupConnections } from "./connection";
import { isCompositionKey } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";
import {
  ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, MoreHorizontal, Pencil, Search, Server,
  Star, Trash2, X,
} from "lucide-react";
import { ConnectionState } from "./ConnectionState";
import { moveConnectionFocus } from "./moveConnectionFocus";

export function ConnectionPicker({
  hosts,
  groups,
  collapsedGroupIds,
  loading,
  error,
  search,
  actionMessage,
  searchInputRef,
  sessionsByHost,
  onSearchChange,
  onConnect,
  onManageGroup,
  onToggleGroup,
  onSetCollapsedGroups,
  onToggleFavorite,
  onEditConnection,
  onMoveConnection,
  onDeleteConnection,
  onRetryLoad,
  onClearSearch,
}: {
  hosts: Connection[];
  groups: ConnectionGroup[];
  collapsedGroupIds: ReadonlySet<string>;
  sessionsByHost: HostSessions;
  loading: boolean;
  error: string;
  search: string;
  actionMessage: { hostId: string; message: string } | null;
  searchInputRef: { current: HTMLInputElement | null };
  onSearchChange: (value: string) => void;
  onConnect: (host: Connection) => void;
  onManageGroup: (group: ConnectionGroup) => void;
  onToggleGroup: (groupId: string) => void;
  onSetCollapsedGroups: (ids: Set<string>) => void;
  onToggleFavorite: (host: Connection) => void;
  onEditConnection: (host: Connection) => void;
  onMoveConnection: (host: Connection) => void;
  onDeleteConnection: (host: Connection) => void;
  onRetryLoad: () => void;
  onClearSearch: () => void;
}) {
  const t = useLocaleText();
  const searching = search.trim().length > 0;
  const { sections, unassigned, visibleCount } = useMemo(() => groupConnections(hosts, groups, search), [hosts, groups, search]);
  const empty = sections.length === 0 && unassigned.length === 0;
  const pickerRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const expanded = sections.some(section => !collapsedGroupIds.has(section.id));
  const groupAction = t(expanded ? "收起全部分组" : "展开全部分组");

  useEffect(() => {
    const openMenu = () => pickerRef.current?.querySelector<HTMLDetailsElement>(".quick-connect-menu[open]");
    const closeOutside = (event: Event) => {
      const menu = openMenu();
      if (menu && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isCompositionKey(event)) return;
      const menu = openMenu();
      if (!menu) return;
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, []);

  const closeConnectionMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    const menu = event.currentTarget.closest("details");
    if (menu instanceof HTMLDetailsElement) menu.open = false;
  };
  const renderHost = (host: Connection) => <div className="quick-connect-item" key={host.id}>
    <button type="button" className="quick-connect-entry" title={`${host.name}\n${connectionAddress(host)}`}
      aria-label={t(sessionsByHost.has(host.id) ? "切换到 {name}" : "连接到 {name}").replace("{name}", host.name)}
      onClick={() => onConnect(host)}
      onContextMenu={(event) => {
        event.preventDefault();
        const menu = event.currentTarget.parentElement?.querySelector("details");
        if (menu) {
          menu.open = true;
          menu.querySelector("summary")?.focus({ preventScroll: true });
        }
      }}>
      <span className="quick-connect-icon"><Server size={15} aria-hidden="true" /></span>
      <span className="quick-connect-copy"><strong><span>{host.name}</span>{host.favorite && <Star size={12} fill="currentColor" aria-label={t("已收藏")} />}</strong></span>
      <ConnectionState status={sessionsByHost.get(host.id)?.status} />
    </button>
    <details className="quick-connect-menu" name="connection-options" onToggle={(event) => {
      if (event.currentTarget.open) event.currentTarget.querySelector(".quick-connect-menu-items")?.scrollIntoView({ block: "nearest" });
    }}>
      <summary aria-label={t("管理连接 {name}").replace("{name}", host.name)} data-tooltip={t("连接选项")}><MoreHorizontal size={17} /></summary>
      <div className="quick-connect-menu-items">
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onToggleFavorite(host); }}><Star size={14} />{host.favorite ? t("取消收藏") : t("收藏")}</button>
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onEditConnection(host); }}><Pencil size={14} />{t("编辑连接")}</button>
        {(groups.length > 0 || host.groupId) && <button type="button" onClick={(event) => { closeConnectionMenu(event); onMoveConnection(host); }}><Folder size={14} />{t("移动到分组")}</button>}
        <button type="button" onClick={(event) => { closeConnectionMenu(event); onDeleteConnection(host); }}><Trash2 size={14} />{t("删除连接")}</button>
      </div>
    </details>
    {actionMessage?.hostId === host.id && <p className="quick-connect-error" role="alert">{t(actionMessage.message)}</p>}
  </div>;

  return <aside ref={pickerRef} className="connection-picker">
    <section className="connection-picker-content" aria-label={t("服务器列表")}>
      <header className="connection-picker-heading">
        <h2>{t("服务器列表")}</h2>
        {!error && !searching && sections.length > 1 && <button
          type="button" className="icon-button" aria-label={groupAction} data-tooltip={groupAction}
          onClick={() => onSetCollapsedGroups(new Set(expanded ? sections.map(group => group.id) : []))}>
          {expanded ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
        </button>}
      </header>
      <div className="connection-picker-toolbar">
        <div className="connection-picker-search">
          <Search size={15} aria-hidden="true" />
          <input ref={searchInputRef} aria-label={t("搜索服务器")} placeholder={t("搜索名称、地址或分组…")} value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={(event) => {
              if (isCompositionKey(event.nativeEvent)) return;
              if (event.key === "Escape" && search) onClearSearch();
              const list = listRef.current;
              if (!list) return;
              if (event.key === "Enter" && searching && !event.repeat) {
                event.preventDefault();
                const first = list.querySelector<HTMLButtonElement>(".quick-connect-entry");
                if (visibleCount === 1) first?.click();
                else first?.focus();
              } else moveConnectionFocus(event, list, ".quick-connect-entry", searchInputRef.current);
            }} />
          {search && <button type="button" className="icon-button" aria-label={t("清除搜索")} onClick={onClearSearch}><X size={14} /></button>}
        </div>
      </div>
      {loading && hosts.length === 0 && <p className="connection-picker-message" role="status">{t("正在读取已保存的服务器…")}</p>}
      {error && <>
        <p className="connection-picker-message connection-picker-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>
        <button className="secondary-button connection-list-retry" type="button" aria-disabled={loading || undefined} onClick={onRetryLoad}>{t("重新读取连接列表")}</button>
      </>}
      {!loading && !error && searching && empty && <div className="connection-picker-empty"><Search size={23} aria-hidden="true" /><strong>{t("没有匹配的服务器")}</strong><button type="button" className="text-tool" onClick={onClearSearch}>{t("清除搜索")}</button></div>}
      {!loading && !error && !searching && hosts.length === 0 && groups.length === 0 && <div className="connection-picker-empty connection-picker-empty-onboarding"><p className="connection-picker-message">{t("暂无服务器")}</p></div>}
      {!error && !empty && <div className="quick-connect-list" ref={listRef} onKeyDown={event => {
        if (event.target instanceof Element && event.target.matches(".quick-connect-entry")) {
          moveConnectionFocus(event, event.currentTarget, ".quick-connect-entry", searchInputRef.current);
        }
      }}>
        {sections.map(({ id, name, group, hosts: groupHosts }) => {
          const collapsed = !searching && collapsedGroupIds.has(id);
          const groupTitle = <>
            {collapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
            {collapsed ? <Folder size={16} aria-hidden="true" /> : <FolderOpen size={16} aria-hidden="true" />}
            <strong title={name}>{name}</strong><span>{groupHosts.length}</span>
          </>;
          return <section className="quick-connect-section" key={id}>
            <header className="quick-connect-section-heading">
              {searching
                ? <div className="quick-connect-section-title">{groupTitle}</div>
                : <button type="button" className="quick-connect-section-title quick-connect-group-toggle" aria-label={t(collapsed ? "展开分组 {name}" : "收起分组 {name}").replace("{name}", name)} aria-expanded={!collapsed} onClick={() => onToggleGroup(id)}>{groupTitle}</button>}
              {group && <button type="button" className="quick-connect-group-manage" aria-label={t("管理分组 {name}").replace("{name}", name)} data-tooltip={t("管理分组")} onClick={() => onManageGroup(group)}><MoreHorizontal size={17} /></button>}
            </header>
            {!collapsed && <div className="quick-connect-section-hosts">
              {groupHosts.length === 0
                ? <p className="quick-connect-empty-group">{t("分组为空")}</p>
                : groupHosts.map(renderHost)}
            </div>}
          </section>;
        })}
        {unassigned.length > 0 && <div className={`quick-connect-unassigned-list${sections.length > 0 ? " quick-connect-unassigned-list-separated" : ""}`}>
          {unassigned.map(renderHost)}
        </div>}
      </div>}
      {!error && <footer className="connection-picker-count">
        {t("{groups} 个分组 · {hosts} 台服务器").replace("{groups}", String(sections.length)).replace("{hosts}", String(visibleCount))}
      </footer>}
    </section>
  </aside>;
}
