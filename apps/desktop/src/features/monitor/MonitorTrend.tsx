import { useEffect, useMemo, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

type MonitorHistoryPoint = {
  sampledAtUnixMs: number;
  cpuUsagePercent: number | null;
  memoryUsagePercent: number | null;
  networkReceiveBytesPerSecond: number | null;
  networkTransmitBytesPerSecond: number | null;
};

type MonitorTrendSample = {
  metrics: Pick<MonitorHistoryPoint, "cpuUsagePercent" | "memoryUsagePercent" | "networkReceiveBytesPerSecond" | "networkTransmitBytesPerSecond">;
  updatedAt: number;
};

type MonitorTrendProps = {
  hostId: string;
  retentionDays: number;
  currentSample: MonitorTrendSample;
  t: (text: string) => string;
};

type MonitorHistoryQueryResult =
  | { key: string; points: MonitorHistoryPoint[]; error?: never }
  | { key: string; points?: never; error: string };

const monitorTrendRanges = [
  { hours: 1, label: "1 小时" },
  { hours: 24, label: "24 小时" },
  { hours: 168, label: "7 天" },
  { hours: 720, label: "30 天" },
] as const;

const chartWidth = 240;
const chartHeight = 56;
const chartPadding = { left: 2, right: 2, top: 4, bottom: 4 };

export function MonitorTrend({ hostId, retentionDays, currentSample, t }: MonitorTrendProps) {
  const availableRanges = monitorTrendRanges.filter(({ hours }) => hours <= retentionDays * 24);
  const [rangeHours, setRangeHours] = useState<number>(1);
  const [historyResult, setHistoryResult] = useState<MonitorHistoryQueryResult | null>(null);
  const selectedRangeHours = availableRanges.some((range) => range.hours === rangeHours) ? rangeHours : 1;
  const historyKey = JSON.stringify([hostId, selectedRangeHours]);
  const refreshMinute = Math.floor(currentSample.updatedAt / 60_000);

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<MonitorHistoryPoint[]>("get_monitor_history", { id: hostId, rangeHours: selectedRangeHours })
      .then((points) => {
        if (!cancelled) setHistoryResult({ key: historyKey, points });
      })
      .catch((reason: unknown) => {
        if (!cancelled) setHistoryResult({ key: historyKey, error: `读取监控历史失败：${String(reason)}` });
      });
    return () => { cancelled = true; };
  }, [hostId, selectedRangeHours, historyKey, refreshMinute]);

  const now = currentSample.updatedAt;
  const rangeStart = now - selectedRangeHours * 60 * 60 * 1000;
  const historyError = historyResult?.key === historyKey ? historyResult.error ?? "" : "";
  const points = useMemo(() => {
    const historyPoints = historyResult?.key === historyKey ? historyResult.points ?? [] : [];
    const currentMinute = Math.floor(currentSample.updatedAt / 60_000) * 60_000;
    const stored = historyPoints.filter((point) => point.sampledAtUnixMs !== currentMinute);
    return [...stored, {
      sampledAtUnixMs: currentSample.updatedAt,
      ...currentSample.metrics,
    }]
      .filter((point) => point.sampledAtUnixMs >= rangeStart && point.sampledAtUnixMs <= now)
      .sort((left, right) => left.sampledAtUnixMs - right.sampledAtUnixMs);
  }, [currentSample, historyKey, historyResult, now, rangeStart]);

  const networkScale = Math.max(1, ...points.flatMap((point) => [
    point.networkReceiveBytesPerSecond ?? 0,
    point.networkTransmitBytesPerSecond ?? 0,
  ]));

  return <section className="monitor-history" aria-label={t("监控趋势")}>
    <div className="monitor-history-heading">
      <strong>{t("趋势")}</strong>
      <div className="monitor-history-ranges" role="group" aria-label={t("监控趋势范围")}>
        {availableRanges.map((range) => <button
          key={range.hours}
          type="button"
          className={selectedRangeHours === range.hours ? "active" : ""}
          aria-pressed={selectedRangeHours === range.hours}
          onClick={() => setRangeHours(range.hours)}
        >{t(range.label)}</button>)}
      </div>
    </div>
    <div className="monitor-history-legend">
      <span className="cpu"><i />CPU</span>
      <span className="memory"><i />{t("内存")}</span>
    </div>
    <svg className="monitor-history-chart" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label={t("CPU 与内存趋势")}>
      <path className="monitor-history-grid" d={`M0 5H${chartWidth} M0 ${chartHeight / 2}H${chartWidth} M0 ${chartHeight - 5}H${chartWidth}`} />
      <path className="cpu" d={linePath(points, (point) => point.cpuUsagePercent, 100, rangeStart, now)} />
      <path className="memory" d={linePath(points, (point) => point.memoryUsagePercent, 100, rangeStart, now)} />
    </svg>
    <div className="monitor-history-legend network">
      <span className="receive"><i />{t("接收")}</span>
      <span className="send"><i />{t("发送")}</span>
    </div>
    <svg className="monitor-history-chart network" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label={t("网络趋势")}>
      <path className="monitor-history-grid" d={`M0 5H${chartWidth} M0 ${chartHeight / 2}H${chartWidth} M0 ${chartHeight - 5}H${chartWidth}`} />
      <path className="receive" d={linePath(points, (point) => point.networkReceiveBytesPerSecond, networkScale, rangeStart, now)} />
      <path className="send" d={linePath(points, (point) => point.networkTransmitBytesPerSecond, networkScale, rangeStart, now)} />
    </svg>
    {historyError && <div className="monitor-history-error" role="alert">{t(historyError)}</div>}
  </section>;
}

function linePath(
  points: MonitorHistoryPoint[],
  value: (point: MonitorHistoryPoint) => number | null,
  maximum: number,
  rangeStart: number,
  rangeEnd: number,
): string {
  const drawable = points.flatMap((point) => {
    const metric = value(point);
    if (metric === null) return [];
    const timeRange = Math.max(1, rangeEnd - rangeStart);
    const width = chartWidth - chartPadding.left - chartPadding.right;
    const height = chartHeight - chartPadding.top - chartPadding.bottom;
    const x = chartPadding.left + ((point.sampledAtUnixMs - rangeStart) / timeRange) * width;
    const y = chartHeight - chartPadding.bottom - (Math.max(0, Math.min(maximum, metric)) / maximum) * height;
    return [`${x.toFixed(1)},${y.toFixed(1)}`];
  });
  return drawable.map((coordinate, index) => `${index === 0 ? "M" : "L"}${coordinate}`).join(" ");
}
