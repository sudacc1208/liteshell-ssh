import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { ChevronLeft, ChevronRight, Copy, House, Pencil, Settings2, X } from "lucide-react";
import { isCompositionKey, preserveInputFocus } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";
import { ConnectionState } from "../connections/ConnectionState";
import type { TerminalSessionEntry } from "./sessionEntry";

type Props = {
  sessions: TerminalSessionEntry[];
  activeKey: string;
  settingsOpen: boolean;
  labelOf: (session: TerminalSessionEntry) => string;
  onHome: () => void;
  onCloseSettings: () => void;
  onSelect: (key: string, focusTerminal?: boolean) => void;
  onClose: (key: string, button: HTMLButtonElement) => void;
  onDuplicate: (session: TerminalSessionEntry) => void;
  onStartRename: () => void;
  onRename: (key: string, label: string) => void;
};

type TabMenu = { key: string; x: number; y: number };

function stepIndex(key: string, index: number, count: number) {
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowLeft" || key === "ArrowUp") return (index + count - 1) % count;
  if (key === "ArrowRight" || key === "ArrowDown") return (index + 1) % count;
  return -1;
}

// 左键按下就切换，键盘和辅助功能触发的 click 没有对应的鼠标按下事件
function tabActivation(select: () => void, focusTerminal = false) {
  return {
    onMouseDown(event: MouseEvent<HTMLButtonElement>) {
      if (event.button !== 0) return;
      // 防止浏览器随后把焦点从终端抢回标签
      if (focusTerminal) event.preventDefault();
      select();
    },
    onClick(event: MouseEvent<HTMLButtonElement>) {
      if (event.detail === 0) select();
    },
  };
}

export function SessionTabs({
  sessions, activeKey, settingsOpen, labelOf, onHome, onCloseSettings, onSelect, onClose, onDuplicate, onStartRename, onRename,
}: Props) {
  const t = useLocaleText();
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<TabMenu | null>(null);
  const [editing, setEditing] = useState("");
  const target = menu && sessions.find(session => session.clientKey === menu.key);
  const home = !activeKey && !settingsOpen;

  // 键盘选择标签时保留标签焦点，点击时把输入焦点交回终端
  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (isCompositionKey(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") return;
    const tabs = Array.from(event.currentTarget.closest(".session-tabs")?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
    const next = tabs[stepIndex(event.key, tabs.indexOf(event.currentTarget), tabs.length)];
    if (!next || next === event.currentTarget) return;
    event.preventDefault();
    next.focus();
    if (next.id === "session-picker-tab") onHome();
    else if (next.dataset.key) onSelect(next.dataset.key, false);
  };

  const startRename = (key: string) => {
    setMenu(null);
    onStartRename();
    setEditing(key);
  };

  const showMenu = (event: MouseEvent, key: string) => {
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({
      key,
      x: Math.max(8, Math.min(event.clientX || rect.left, window.innerWidth - 216)),
      y: Math.max(8, Math.min(event.clientY || rect.bottom, window.innerHeight - 96)),
    });
  };

  useLayoutEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector("button")?.focus();
    const closeOutside = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [menu]);

  return <>
    <div className="session-tabs" role="tablist" aria-label={t("应用页面")}>
      <div className={`session-tab session-tab-home${home ? " active" : ""}`}>
        <button id="session-picker-tab" type="button" role="tab" className="session-tab-select"
          aria-selected={home} aria-controls="session-panel" tabIndex={home ? 0 : -1}
          {...tabActivation(onHome)} onKeyDown={navigate}>
          <House size={16} aria-hidden="true" />{t("主页")}
        </button>
      </div>
      <TabScroller activeKey={settingsOpen ? "settings" : activeKey} editing={editing}>
          {sessions.map(session => {
            const key = session.clientKey;
            const active = !settingsOpen && activeKey === key;
            const label = labelOf(session);
            return <div key={key} className={`session-tab${active ? " active" : ""}`}
              onContextMenu={editing === key ? undefined : event => showMenu(event, key)}>
              {editing === key ? <RenameInput label={label} onFinish={(value, focus) => {
                if (value !== null) onRename(key, value);
                setEditing("");
                if (focus) requestAnimationFrame(() => document.getElementById(`session-${key}`)?.focus());
              }} /> : <button id={`session-${key}`} data-key={key} role="tab" className="session-tab-select"
                type="button" aria-selected={active} aria-controls="session-panel" tabIndex={active ? 0 : -1}
                aria-keyshortcuts="F2" aria-haspopup="menu" {...tabActivation(() => onSelect(key), true)} onDoubleClick={() => startRename(key)}
                onKeyDown={event => {
                  if (event.key === "F2" && !isCompositionKey(event.nativeEvent)) {
                    event.preventDefault();
                    startRename(key);
                  } else navigate(event);
                }}>
                <ConnectionState status={session.status} /><span className="session-tab-label" title={label}>{label}</span>
              </button>}
              <button type="button" className="session-tab-close" aria-label={`${t("关闭")} ${label} ${t("终端会话")}`}
                onClick={event => onClose(key, event.currentTarget)}><X size={13} /></button>
            </div>;
          })}
          {settingsOpen && <div className="session-tab session-tab-settings active">
            <button id="settings-tab" type="button" role="tab" className="session-tab-select" aria-selected="true"
              aria-controls="settings-panel" onKeyDown={navigate}>
              <Settings2 size={15} aria-hidden="true" /><span className="session-tab-label">{t("设置")}</span>
            </button>
            <button type="button" className="session-tab-close" aria-label={t("关闭设置")} onClick={onCloseSettings}>
              <X size={13} aria-hidden="true" />
            </button>
          </div>}
      </TabScroller>
    </div>
    {menu && target && <div ref={menuRef} className="session-context-menu" role="menu"
      aria-label={`${labelOf(target)} ${t("标签操作")}`} style={{ left: menu.x, top: menu.y }}
      onContextMenu={event => event.preventDefault()} onKeyDown={event => {
        if (event.key === "Escape") {
          event.preventDefault();
          setMenu(null);
          document.getElementById(`session-${target.clientKey}`)?.focus();
          return;
        }
        const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
        const next = buttons[stepIndex(event.key, buttons.findIndex(button => button === event.target), buttons.length)];
        if (next) { event.preventDefault(); next.focus(); }
      }}>
      <button type="button" role="menuitem" onClick={() => { setMenu(null); onDuplicate(target); }}>
        <Copy size={15} aria-hidden="true" />{t("复制标签")}
      </button>
      <button type="button" role="menuitem" onClick={() => startRename(menu.key)}>
        <Pencil size={15} aria-hidden="true" />{t("重命名")}<kbd>F2</kbd>
      </button>
    </div>}
  </>;
}

function RenameInput({ label, onFinish }: { label: string; onFinish: (value: string | null, focus: boolean) => void }) {
  const t = useLocaleText();
  const finished = useRef(false);
  return <input className="session-tab-rename-input" aria-label={t("重命名终端标签")} autoFocus maxLength={64}
    defaultValue={label} onFocus={event => event.target.select()}
    onBlur={event => { if (!finished.current) onFinish(event.target.value.trim(), false); }}
    onKeyDown={event => {
      if (isCompositionKey(event.nativeEvent) || (event.key !== "Enter" && event.key !== "Escape")) return;
      event.preventDefault();
      finished.current = true;
      onFinish(event.key === "Enter" ? event.currentTarget.value.trim() : null, true);
    }} />;
}


function revealSelectedTab(view: HTMLDivElement) {
  const tab = view.querySelector<HTMLElement>(".session-tab-rename-input")?.closest(".session-tab")
    ?? view.querySelector(".session-tab.active");
  if (!tab) return;
  const { left, right } = tab.getBoundingClientRect();
  const bounds = view.getBoundingClientRect();
  if (left < bounds.left) view.scrollLeft += left - bounds.left;
  else if (right > bounds.right) view.scrollLeft += right - bounds.right;
}

// 分开测量标签的原始总宽与整个可用区，避免显示滚动按钮后反复触发收缩
function TabScroller({ activeKey, editing, children }: { activeKey: string; editing: string; children: React.ReactNode }) {
  const t = useLocaleText();
  const region = useRef<HTMLDivElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [edges, setEdges] = useState({ left: false, right: false });

  useLayoutEffect(() => {
    const area = region.current;
    const view = viewport.current;
    const row = track.current;
    if (!area || !view || !row) return;
    const measureEdges = () => {
      const left = view.scrollLeft > 1;
      const right = view.scrollWidth - view.clientWidth - view.scrollLeft > 1;
      setEdges(old => old.left === left && old.right === right ? old : { left, right });
    };
    const resize = new ResizeObserver(() => {
      const overflowing = row.scrollWidth > area.clientWidth + 1;
      setOverflow(overflowing);
      if (overflowing) revealSelectedTab(view);
      measureEdges();
    });
    resize.observe(row);
    resize.observe(area);
    resize.observe(view);
    view.addEventListener("scroll", measureEdges);
    return () => {
      resize.disconnect();
      view.removeEventListener("scroll", measureEdges);
    };
  }, []);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view || !overflow) return;
    const frame = requestAnimationFrame(() => revealSelectedTab(view));
    return () => cancelAnimationFrame(frame);
  }, [activeKey, editing, overflow]);

  const scroll = (direction: number) => {
    const view = viewport.current;
    if (view) view.scrollBy({ left: direction * Math.max(140, view.clientWidth * .75) });
  };
  return <div className="session-strip-region" ref={region} role="presentation">
    {overflow && <button className="tab-scroll-step" type="button" tabIndex={-1}
      aria-label={t("向左滚动标签")} data-tooltip={t("向左滚动标签")} disabled={!edges.left}
      onPointerDown={preserveInputFocus} onClick={() => scroll(-1)}><ChevronLeft size={15} /></button>}
    <div ref={viewport} className="session-tabs-scroll" role="presentation" onWheel={event => {
      if (!overflow || event.ctrlKey || event.shiftKey || event.deltaX !== 0) return;
      event.currentTarget.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    }}>
      <div ref={track} className="session-tab-track" role="presentation">{children}</div>
    </div>
    {overflow && <button className="tab-scroll-step" type="button" tabIndex={-1}
      aria-label={t("向右滚动标签")} data-tooltip={t("向右滚动标签")} disabled={!edges.right}
      onPointerDown={preserveInputFocus} onClick={() => scroll(1)}><ChevronRight size={15} /></button>}
  </div>;
}
