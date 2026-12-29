import { memo, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type Ref, type RefObject } from "react";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { FileEntryIcon } from "./FileEntryIcon";
import { findRemoteDirectoryRowButton, formatRemotePermissions, remoteDirectoryRowHeight, remoteDirectoryWindow, remoteScrollAnchor } from "./remoteDirectoryDisplay";
import type { RemoteDirectoryEntry } from "./RemoteDirectoryPane";

export type DirectoryRowFocus = { focusRow: (index: number) => void };

type Props = {
  ref: Ref<DirectoryRowFocus>;
  scrollRef: RefObject<HTMLDivElement | null>;
  entries: readonly RemoteDirectoryEntry[];
  selectedPaths: ReadonlySet<string>;
  columnCount: number;
  disabled: boolean;
  onSelect: (entry: RemoteDirectoryEntry, event: MouseEvent<HTMLTableRowElement>) => void;
  onContextMenu: (entry: RemoteDirectoryEntry, event: MouseEvent<HTMLTableRowElement>) => void;
  onOpen: (entry: RemoteDirectoryEntry) => void;
  onFocusList: () => void;
};

// 滚动和视口变化只更新表体，不触发目录树、工具栏和搜索框重绘
export const RemoteDirectoryRows = memo(function RemoteDirectoryRows({
  ref, scrollRef, entries, selectedPaths, columnCount, disabled, onSelect, onContextMenu, onOpen, onFocusList,
}: Props) {
  const locale = useContext(LocaleContext);
  const modifiedTimeFormatter = useMemo(() => new Intl.DateTimeFormat(locale === "en_us" ? "en-US" : "zh-CN", {
    year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }), [locale]);
  const [anchor, setAnchor] = useState(0);
  const [height, setHeight] = useState(0);
  const pendingFocus = useRef<{ index: number; path: string } | null>(null);
  const { start, end } = remoteDirectoryWindow(entries.length, anchor, height);

  useEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    const onScroll = () => setAnchor(remoteScrollAnchor(scroll.scrollTop));
    // 隐藏的工作区沿用原来的视口，切回来时再按实际高度更新
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.height) setHeight(scroll.clientHeight);
    });
    observer.observe(scroll);
    scroll.addEventListener("scroll", onScroll);
    onScroll();
    if (scroll.clientHeight) setHeight(scroll.clientHeight);
    return () => {
      observer.disconnect();
      scroll.removeEventListener("scroll", onScroll);
    };
  }, [scrollRef]);

  // 键盘跨屏跳转时同步移动渲染范围，目标行挂载后再移交焦点
  useImperativeHandle(ref, () => ({
    focusRow(index) {
      const scroll = scrollRef.current;
      const entry = entries[index];
      if (!scroll || !entry || disabled) return;
      const button = findRemoteDirectoryRowButton(scroll, index);
      pendingFocus.current = button ? null : { index, path: entry.path };
      setAnchor(remoteScrollAnchor(scroll.scrollTop));
      button?.focus({ preventScroll: true });
    },
  }), [scrollRef, entries, disabled]);

  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    pendingFocus.current = null;
    if (disabled || entries[pending.index]?.path !== pending.path) return;
    const button = findRemoteDirectoryRowButton(scrollRef.current, pending.index);
    if (button) button.focus({ preventScroll: true });
    else onFocusList();
  }, [anchor, entries, disabled, scrollRef, onFocusList]);

  return <tbody>
    {start > 0 && <tr className="remote-directory-virtual-spacer" aria-hidden="true"><td colSpan={columnCount} style={{ height: start * remoteDirectoryRowHeight }} /></tr>}
    {entries.slice(start, end).map((entry, index) => {
      const selected = selectedPaths.has(entry.path);
      return <tr key={entry.path} className={selected ? "selected" : ""} aria-selected={selected}
        onClick={event => onSelect(entry, event)}
        onContextMenu={event => onContextMenu(entry, event)}
        onDoubleClick={event => {
          if (event.target instanceof Element && event.target.closest("button")) onOpen(entry);
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.key !== "Enter" || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
          if (entry.kind !== "directory" && entry.kind !== "file") return;
          event.preventDefault();
          if (!event.repeat) onOpen(entry);
        }}>
        <RemoteDirectoryCells entry={entry} index={start + index} selected={selected}
          disabled={disabled} dateFormat={modifiedTimeFormatter} />
      </tr>;
    })}
    {end < entries.length && <tr className="remote-directory-virtual-spacer" aria-hidden="true"><td colSpan={columnCount} style={{ height: (entries.length - end) * remoteDirectoryRowHeight }} /></tr>}
  </tbody>;
});

type CellsProps = {
  entry: RemoteDirectoryEntry;
  index: number;
  selected: boolean;
  disabled: boolean;
  dateFormat: Intl.DateTimeFormat;
};

// 滚动窗口重叠时，保留已有行的图标和格式化结果。行上的操作由父表格处理
const RemoteDirectoryCells = memo(function RemoteDirectoryCells({ entry, index, selected, disabled, dateFormat }: CellsProps) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  return <>
    <td>
      <div className="remote-directory-name-cell">
        <button type="button" className="remote-directory-entry-name"
          data-remote-row-index={index} title={entry.name} disabled={disabled} aria-pressed={selected}
          aria-keyshortcuts={entry.kind === "directory" || entry.kind === "file" ? "Enter" : undefined}>
          <FileEntryIcon name={entry.name} kind={entry.kind} /><span>{entry.name}</span>
        </button>
      </div>
    </td>
    <td>{entry.kind === "directory" ? "—" : formatSize(entry.size)}</td>
    <td>{t(entryKindLabel(entry, locale))}</td>
    <td className="remote-permissions">{formatRemotePermissions(entry.permissions)}</td>
    <td>{formatModifiedTime(entry.modifiedAt, dateFormat)}</td>
  </>;
});

function entryKindLabel(entry: RemoteDirectoryEntry, locale: "zh_cn" | "en_us"): string {
  switch (entry.kind) {
    case "directory": return "文件夹";
    case "file": {
      const normalizedName = entry.name.toLowerCase();
      const extensionStart = normalizedName.lastIndexOf(".");
      const extension = normalizedName.startsWith(".env.")
        ? "env"
        : extensionStart > 0 && extensionStart < normalizedName.length - 1
          ? normalizedName.slice(extensionStart + 1)
          : "";
      if (!extension) return "普通文件";
      return locale === "en_us" ? `${extension.toUpperCase()} file` : `${extension.toUpperCase()} 文件`;
    }
    case "symlink": return "符号链接";
    case "other": return "其他";
  }
}

function formatSize(size: number | null): string {
  if (size === null) return "—";
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size;
  let unit = "B";
  for (const nextUnit of units) {
    value /= 1024;
    unit = nextUnit;
    if (value < 1024 || nextUnit === "TB") break;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function formatModifiedTime(timestamp: number | null, formatter: Intl.DateTimeFormat): string {
  if (timestamp === null) return "—";
  const date = new Date(timestamp * 1000);
  return Number.isNaN(date.getTime()) ? "—" : formatter.format(date);
}
