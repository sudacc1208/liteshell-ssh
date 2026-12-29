import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { connectionAddress, type Connection, type ConnectionGroup, type HostSessions, type SessionStatus, groupConnections } from "./connection";
import { isCompositionKey } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";
import {
  ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Folder, FolderOpen, MoreHorizontal, Pencil, Search, Server,
  Star, Trash2, X,
} from "lucide-react";
import { renderConnectionRows } from "./renderConnectionRows";
import { ConnectionState } from "./ConnectionState";
import { moveConnectionFocus } from "./moveConnectionFocus";

type ConnectionPickerProps = {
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
};

export const ConnectionPicker = memo(function ConnectionPicker({
  hosts, groups, collapsedGroupIds, loading, error, search, actionMessage, searchInputRef, sessionsByHost,
  onSearchChange, onConnect, onManageGroup, onToggleGroup, onSetCollapsedGroups, onToggleFavorite,
  onEditConnection, onMoveConnection, onDeleteConnection, onRetryLoad, onClearSearch,
}: ConnectionPickerProps) {
  const t = useLocaleText();
  const searching = search.trim().length > 0;
  const { sections, unassigned, visibleCount } = useMemo(() => groupConnections(hosts, groups, search), [hosts, groups, search]);
  const empty = sections.length === 0 && unassigned.length === 0;
  const listRef = useRef<HTMLDivElement>(null);
  const expanded = sections.some(section => !collapsedGroupIds.has(section.id));
  const groupAction = t(expanded ? "收起全部分组" : "展开全部分组");

  const renderHost = (host: Connection) => <ServerRow
    key={host.id}
    host={host}
    status={sessionsByHost.get(host.id)?.status}
    error={actionMessage?.hostId === host.id ? actionMessage.message : undefined}
    canMove={groups.length > 0 || Boolean(host.groupId)}
    onConnect={onConnect}
    onToggleFavorite={onToggleFavorite}
    onEditConnection={onEditConnection}
    onMoveConnection={onMoveConnection}
    onDeleteConnection={onDeleteConnection}
  />;

  return <aside className="connection-picker">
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
                : renderConnectionRows(groupHosts, 34, renderHost)}
            </div>}
          </section>;
        })}
        {unassigned.length > 0 && <div className={`quick-connect-unassigned-list${sections.length > 0 ? " quick-connect-unassigned-list-separated" : ""}`}>
          {renderConnectionRows(unassigned, 34, renderHost)}
        </div>}
      </div>}
      {!error && <footer className="connection-picker-count">
        {t("{groups} 个分组 · {hosts} 台服务器").replace("{groups}", String(sections.length)).replace("{hosts}", String(visibleCount))}
      </footer>}
    </section>
  </aside>;
});

type ServerRowProps = Pick<ConnectionPickerProps,
  "onConnect" | "onEditConnection" | "onToggleFavorite" | "onMoveConnection" | "onDeleteConnection"
> & {
  host: Connection;
  status?: SessionStatus;
  canMove: boolean;
  error?: string;
};

const ServerRow = memo(function ServerRow({
  host, status, canMove, error, onConnect, onEditConnection, onToggleFavorite, onMoveConnection, onDeleteConnection,
}: ServerRowProps) {
  const t = useLocaleText();
  const menuRef = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);

  // 只在菜单展开时挂载操作项和全局事件，切换终端时无需遍历整棵服务器树
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu?.open) return;
    const items = menu.querySelector<HTMLElement>(".quick-connect-menu-items");
    const bounds = menu.closest(".quick-connect-list")?.getBoundingClientRect();
    if (items && bounds) {
      const anchor = menu.getBoundingClientRect();
      const height = items.offsetHeight + 8;
      const above = bounds.bottom - anchor.bottom < height && anchor.top - bounds.top >= height;
      items.classList.toggle("opens-above", above);
      if (!above && bounds.bottom - anchor.bottom < height) items.scrollIntoView({ block: "nearest" });
    }

    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isCompositionKey(event) || !menu.open) return;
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
  }, [open]);

  const runAction = (action: (host: Connection) => void) => {
    if (menuRef.current) menuRef.current.open = false;
    action(host);
  };
  return <div className="quick-connect-item">
    <button type="button" className="quick-connect-entry" title={`${host.name}\n${connectionAddress(host)}`}
      aria-label={t(status ? "切换到 {name}" : "连接到 {name}").replace("{name}", host.name)}
      onClick={() => onConnect(host)}
      onContextMenu={(event) => {
        event.preventDefault();
        const menu = menuRef.current;
        if (menu) {
          menu.open = true;
          menu.querySelector("summary")?.focus({ preventScroll: true });
        }
      }}>
      <span className="quick-connect-icon"><Server size={15} aria-hidden="true" /></span>
      <span className="quick-connect-copy"><strong><span>{host.name}</span>{host.favorite && <Star size={12} fill="currentColor" aria-label={t("已收藏")} />}</strong></span>
      <ConnectionState status={status} />
    </button>
    <details ref={menuRef} className="quick-connect-menu" name="connection-options" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary aria-label={t("管理连接 {name}").replace("{name}", host.name)} data-tooltip={open ? undefined : t("连接选项")}><MoreHorizontal size={17} /></summary>
      {open && <div className="quick-connect-menu-items">
        <button type="button" onClick={() => runAction(onToggleFavorite)}><Star size={14} />{host.favorite ? t("取消收藏") : t("收藏")}</button>
        <button type="button" onClick={() => runAction(onEditConnection)}><Pencil size={14} />{t("编辑连接")}</button>
        {canMove && <button type="button" onClick={() => runAction(onMoveConnection)}><Folder size={14} />{t("移动到分组")}</button>}
        <button type="button" onClick={() => runAction(onDeleteConnection)}><Trash2 size={14} />{t("删除连接")}</button>
      </div>}
    </details>
    {error && <p className="quick-connect-error" role="alert">{t(error)}</p>}
  </div>;
});
