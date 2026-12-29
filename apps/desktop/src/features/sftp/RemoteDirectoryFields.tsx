import { useImperativeHandle, useLayoutEffect, useMemo, useRef, type Ref, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ArrowRight, Pencil, Search, X } from "lucide-react";
import { isCompositionKey } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";
import { remotePathSegments } from "./remoteDirectoryDisplay";

type PathFieldProps = {
  ref: Ref<{ edit: () => void }>;
  value: string;
  editing: boolean;
  onChange: (draft: string | null) => void;
  onOpen: (path: string) => void;
};

/** 路径草稿仍由面板持有，编辑时终端跟随不得抢走当前目录 */
export function RemotePathField({ ref, value, editing, onChange, onOpen }: PathFieldProps) {
  const t = useLocaleText();
  const input = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const trail = useRef<HTMLDivElement>(null);
  const segments = useMemo(() => editing ? [] : remotePathSegments(value), [editing, value]);

  useLayoutEffect(() => {
    const container = trail.current;
    if (!container) return;
    const showEnd = () => {
      if (!container.contains(document.activeElement)) container.scrollLeft = container.scrollWidth;
    };
    const observer = new ResizeObserver(showEnd);
    observer.observe(container);
    showEnd();
    return () => observer.disconnect();
  }, [segments]);

  const edit = () => {
    if (!editing) flushSync(() => onChange(value));
    input.current?.select();
  };
  useImperativeHandle(ref, () => ({ edit }));

  return (
    <form className="remote-directory-path-form" onSubmit={(event) => { event.preventDefault(); onOpen(value); }}>
      {segments.length > 0 ? <div className="remote-breadcrumbs" role="group" aria-label={t("远程目录路径")}>
        <div className="remote-path-segments" ref={trail}>
          {segments.map((segment, index) => (
            <button key={segment.path} type="button" title={segment.path} aria-current={index === segments.length - 1 ? "location" : undefined}
              onClick={() => onOpen(segment.path)}>{segment.label}</button>
          ))}
        </div>
        <button type="button" ref={editButton} className="remote-path-edit" title={value} aria-label={t("编辑远程目录路径")}
          aria-keyshortcuts="Control+L" data-tooltip={`${t("编辑远程目录路径")} (Ctrl+L)`} onClick={edit}>
          <Pencil size={14} aria-hidden="true" />
        </button>
      </div> : <>
        <input ref={input} aria-label={t("远程目录路径")} aria-keyshortcuts="Control+L" title={value} value={value}
          autoComplete="off" spellCheck={false} onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || isCompositionKey(event.nativeEvent)) return;
            event.preventDefault();
            flushSync(() => onChange(null));
            editButton.current?.focus({ preventScroll: true });
          }} />
        <button type="submit" className="remote-directory-button remote-path-go" aria-label={t("前往")} data-tooltip={t("前往")}>
          <ArrowRight size={16} aria-hidden="true" />
        </button>
      </>}
    </form>
  );
}

type FilterProps = {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  matchSummary: string;
  matchCount: number;
  onChange: (query: string) => void;
  onClear: () => void;
  onExit: () => void;
  onFirstMatch: () => void;
};

export function RemoteFileFilter({ inputRef, value, matchSummary, matchCount, onChange, onClear, onExit, onFirstMatch }: FilterProps) {
  const t = useLocaleText();
  return (
    <div className="remote-directory-search">
      <label title={`${t("筛选已加载文件")} (Ctrl+F)`}>
        <Search size={15} aria-hidden="true" />
        <input ref={inputRef} aria-label={t("筛选已加载文件")} aria-keyshortcuts="Control+F"
          placeholder={t("筛选文件")} value={value} onChange={(event) => onChange(event.target.value)}
          autoComplete="off" spellCheck={false}
          onKeyDown={(event) => {
            if (isCompositionKey(event.nativeEvent) || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (event.key === "Escape") {
              event.preventDefault();
              if (value) onClear();
              else onExit();
            } else if (event.key === "ArrowDown" || event.key === "Enter") {
              event.preventDefault();
              if (!event.repeat) onFirstMatch();
            }
          }} />
      </label>
      {matchSummary && <span className="remote-filter-count" title={matchSummary} aria-label={matchSummary}>{matchCount}</span>}
      {value && <button className="remote-filter-clear" type="button" aria-label={t("清除筛选")}
        aria-keyshortcuts="Escape" data-tooltip={`${t("清除筛选")} (Esc)`} onClick={onClear}>
        <X size={14} aria-hidden="true" />
      </button>}
    </div>
  );
}
