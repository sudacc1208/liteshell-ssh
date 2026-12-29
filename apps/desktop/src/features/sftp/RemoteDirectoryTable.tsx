import { useEffect, useRef, useState, type ComponentProps } from "react";
import { useLocaleText } from "../../lib/localization";
import { useSplitter } from "../workspace/useSplitter";
import { RemoteDirectoryRows } from "./RemoteDirectoryRows";

const remoteDirectoryColumns = [
  { key: "name", label: "文件名" },
  { key: "size", label: "大小", width: 80 },
  { key: "kind", label: "类型", width: 88 },
  { key: "permissions", label: "权限", width: 112 },
  { key: "modifiedAt", label: "修改时间", width: 160 },
] as const;
export type RemoteDirectorySortColumn = typeof remoteDirectoryColumns[number]["key"];
const remoteDirectoryFixedColumnWidth = remoteDirectoryColumns.reduce((width, column) => width + ("width" in column ? column.width : 0), 0);
const remoteDirectoryNameColumnMinWidth = 180;
const remoteDirectoryNameColumnMaxWidth = 1600;

type Props = Omit<ComponentProps<typeof RemoteDirectoryRows>, "columnCount"> & {
  sortColumn: RemoteDirectorySortColumn;
  sortDirection: "asc" | "desc";
  onSort: (column: RemoteDirectorySortColumn) => void;
};

// 表头与列宽独立于目录请求，过滤到空列表时保留手动选择的宽度
export function RemoteDirectoryTable({ sortColumn, sortDirection, onSort, ...rows }: Props) {
  const t = useLocaleText();
  const [width, setWidth] = useState<number | null>(null);
  const [naturalWidth, setNaturalWidth] = useState(remoteDirectoryNameColumnMinWidth);
  const header = useRef<HTMLTableCellElement>(null);
  const empty = rows.entries.length === 0;
  const { amount, props } = useSplitter("width", width ?? naturalWidth, remoteDirectoryNameColumnMinWidth, remoteDirectoryNameColumnMaxWidth, setWidth);
  const dragging = props["data-dragging"];
  useEffect(() => {
    const cell = header.current;
    if (!cell || dragging || width !== null) return;
    const observer = new ResizeObserver(([entry]) => {
      const measured = entry?.borderBoxSize[0]?.inlineSize ?? cell.offsetWidth;
      if (measured) setNaturalWidth(Math.round(measured));
    });
    observer.observe(cell);
    return () => observer.disconnect();
  }, [empty, dragging, width]);
  if (empty) return null;
  const fixed = width !== null || dragging;

  return <div className="remote-directory-table-layout" style={{ minWidth: remoteDirectoryNameColumnMinWidth + remoteDirectoryFixedColumnWidth }}>
    <table className="remote-directory-table" data-read-only={rows.disabled || undefined}
      style={fixed ? { width: amount + remoteDirectoryFixedColumnWidth } : undefined}>
      <colgroup>
        {remoteDirectoryColumns.map(column => <col key={column.key}
          style={{ width: column.key === "name" ? (fixed ? amount : undefined) : column.width }} />)}
      </colgroup>
      <thead><tr>{remoteDirectoryColumns.map(column => {
        const active = sortColumn === column.key;
        const ascending = sortDirection === "asc";
        return <th key={column.key} ref={column.key === "name" ? header : undefined} scope="col"
          aria-sort={active ? (ascending ? "ascending" : "descending") : "none"}>
          <button type="button" className="remote-sort-header" onClick={() => onSort(column.key)}>
            {t(column.label)} {active && (ascending ? "↑" : "↓")}
          </button>
          {column.key === "name" && <div className="remote-directory-column-resizer" aria-label={t("调整列宽")} {...props} />}
        </th>;
      })}</tr></thead>
      <RemoteDirectoryRows {...rows} columnCount={remoteDirectoryColumns.length} />
    </table>
  </div>;
}
