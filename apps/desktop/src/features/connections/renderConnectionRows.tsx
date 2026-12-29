import type { ReactElement } from "react";
import type { Connection } from "./connection";

const batchSize = 8;

// 长列表按段保留滚动高度，所有行仍可用方向键和 Tab 直接访问
export function renderConnectionRows(hosts: Connection[], rowHeight: number, renderRow: (host: Connection) => ReactElement) {
  if (hosts.length <= 24) return hosts.map(renderRow);

  const batches = [];
  for (let start = 0; start < hosts.length; start += batchSize) {
    const rows = hosts.slice(start, start + batchSize);
    batches.push(<div key={start} className="connection-rows" style={{ containIntrinsicBlockSize: `auto ${rows.length * rowHeight}px` }}>
      {rows.map(renderRow)}
    </div>);
  }
  return batches;
}
