import { Search, Server, SquareTerminal, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useLocaleText } from "../../lib/localization";

type SwitcherTargetDetails = {
  id: string;
  label: string;
  address: string;
  groupName: string | null;
};

export type SwitcherTarget = SwitcherTargetDetails & (
  | { kind: "session"; hostName: string; status: "connecting" | "connected" | "disconnected"; current: boolean }
  | { kind: "host" }
);

const statusText = { connecting: "连接中", connected: "已连接", disconnected: "已断开" };

function isOnBackdrop(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const { left, top, right, bottom } = event.currentTarget.getBoundingClientRect();
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
}

export function WorkspaceSwitcher({ targets, loading, error, onActivate, onNewConnection, onClose }: {
  targets: SwitcherTarget[];
  loading: boolean;
  error: string;
  onActivate: (target: SwitcherTarget) => void;
  onNewConnection: () => void;
  onClose: () => void;
}) {
  const t = useLocaleText();
  const titleId = useId();
  const resultsId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pointerStartedOnBackdrop = useRef(false);
  const [query, setQuery] = useState("");
  const [activeTarget, setActiveTarget] = useState<SwitcherTarget | null>(null);
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const results = targets.filter((target) => {
    const { label, address, groupName } = target;
    const hostName = target.kind === "session" ? target.hostName : "";
    const searchText = `${label}\n${hostName}\n${address}\n${groupName ?? ""}`.toLowerCase();
    return terms.every((term) => searchText.includes(term));
  });
  const activeIndex = Math.max(0, results.findIndex((result) =>
    result.kind === activeTarget?.kind && result.id === activeTarget.id));
  const sessionCount = results.filter(({ kind }) => kind === "session").length;
  const activeOptionId = results.length > 0 ? `${resultsId}-${activeIndex}` : undefined;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    inputRef.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, []);

  useLayoutEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" });
  }, [activeOptionId, query]);

  const close = () => {
    dialogRef.current?.close();
    onClose();
  };

  const activate = (target: SwitcherTarget) => {
    close();
    onActivate(target);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || results.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      setActiveTarget(results[(activeIndex + offset + results.length) % results.length] ?? null);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const target = results[activeIndex];
      if (target && !event.repeat) activate(target);
    }
  };

  const renderTarget = (target: SwitcherTarget, index: number) => {
    const session = target.kind === "session";
    const details = target.groupName ? `${target.address} · ${target.groupName}` : target.address;
    return <div
      id={`${resultsId}-${index}`}
      key={target.id}
      role="option"
      aria-selected={activeIndex === index}
      aria-current={session && target.current ? "true" : undefined}
      className="workspace-switcher-row"
      onClick={() => activate(target)}
    >
      <span className="workspace-switcher-row-icon">
        {session ? <SquareTerminal size={17} aria-hidden="true" /> : <Server size={17} aria-hidden="true" />}
      </span>
      <span className="workspace-switcher-row-copy">
        <strong title={target.label}>{target.label}</strong>
        <small title={details}>{details}</small>
      </span>
      {session && <span className={`workspace-switcher-state is-${target.status}`}>{t(statusText[target.status])}</span>}
      <span className="workspace-switcher-action">
        {t(session ? target.current ? "当前会话" : "切换" : "连接")}
      </span>
    </div>;
  };

  return <dialog
    ref={dialogRef}
    className="connection-dialog workspace-switcher"
    aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); close(); }}
    onPointerDown={(event) => {
      pointerStartedOnBackdrop.current = event.isPrimary && event.button === 0 && isOnBackdrop(event);
    }}
    onPointerCancel={() => { pointerStartedOnBackdrop.current = false; }}
    onClick={(event) => {
      const startedOnBackdrop = pointerStartedOnBackdrop.current;
      pointerStartedOnBackdrop.current = false;
      if (startedOnBackdrop && isOnBackdrop(event)) close();
    }}
  >
    <div className="workspace-switcher-body">
      <header className="workspace-switcher-header">
        <h2 id={titleId}>{t("查找会话或服务器")}</h2>
        <button type="button" className="icon-button" aria-label={t("关闭")} onClick={close}><X size={17} aria-hidden="true" /></button>
      </header>
      <label className="workspace-switcher-search">
        <Search size={18} aria-hidden="true" />
        <input
          ref={inputRef}
          role="combobox"
          aria-label={t("查找会话或服务器")}
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={resultsId}
          aria-activedescendant={activeOptionId}
          placeholder={t("输入会话名、主机地址或分组")}
          value={query}
          onChange={(event) => { setQuery(event.target.value); setActiveTarget(null); }}
          onKeyDown={handleKeyDown}
        />
      </label>
      <div className="workspace-switcher-content">
        {error && <p className="workspace-switcher-message is-error" role="alert">{t(`连接列表读取失败：${error}`)}</p>}
        {loading && <p className="workspace-switcher-message" role="status">{t("正在读取已保存的服务器…")}</p>}
        <div className="workspace-switcher-results" id={resultsId} role="listbox" aria-label={t("会话和服务器")}>
          {sessionCount > 0 && <div role="group" aria-label={t("打开的终端")}>
            <h3 aria-hidden="true">{t("打开的终端")}</h3>
            {results.slice(0, sessionCount).map(renderTarget)}
          </div>}
          {results.length > sessionCount && <div role="group" aria-label={t("已保存的服务器")}>
            <h3 aria-hidden="true">{t("已保存的服务器")}</h3>
            {results.slice(sessionCount).map((target, index) => renderTarget(target, sessionCount + index))}
          </div>}
        </div>
        {!loading && !error && results.length === 0 && <div className="workspace-switcher-empty">
          <p role="status">{t(terms.length > 0 ? "没有匹配的会话或服务器" : "暂无服务器")}</p>
          {targets.length === 0 && <button type="button" className="secondary-button" onClick={() => { close(); onNewConnection(); }}>{t("新建连接")}</button>}
        </div>}
      </div>
      {results.length > 0 && <footer className="workspace-switcher-hints">
        <span><kbd>↑</kbd> <kbd>↓</kbd> {t("选择")}</span>
        <span><kbd>Enter</kbd> {t("打开")}</span>
        <span><kbd>Esc</kbd> {t("关闭")}</span>
      </footer>}
    </div>
  </dialog>;
}
