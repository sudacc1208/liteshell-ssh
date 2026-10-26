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
  { hours: 1, label: "1 小时", startLabel: "1 小时前" },
  { hours: 24, label: "24 小时", startLabel: "24 小时前" },
  { hours: 168, label: "7 天", startLabel: "7 天前" },
  { hours: 720, label: "30 天", startLabel: "30 天前" },
] as const;

const chartWidth = 240;
const chartHeight = 56;
const chartPadding = { left: 2, right: 2, top: 4, bottom: 4 };

type NetworkSample = {
  updatedAt: number;
  metrics: {
    networkReceiveBytesPerSecond: number | null;
    networkTransmitBytesPerSecond: number | null;
    networkInterfaces: { name: string; receiveBytesPerSecond: number | null; transmitBytesPerSecond: number | null }[];
  };
};

export function MonitorNetworkTrend({ samples, interfaceName, t, formatRate }: {
  samples: NetworkSample[];
  interfaceName: string;
  t: (text: string) => string;
  formatRate: (value: number) => string;
}) {
  const now = samples.at(-1)?.updatedAt ?? 0;
  const rangeStart = now - 60_000;
  const points: MonitorHistoryPoint[] = samples.filter((sample) => sample.updatedAt >= rangeStart).map((sample) => {
    const network = sample.metrics.networkInterfaces.find((value) => value.name === interfaceName);
    return {
      sampledAtUnixMs: sample.updatedAt,
      cpuUsagePercent: null,
      memoryUsagePercent: null,
      networkReceiveBytesPerSecond: interfaceName ? network?.receiveBytesPerSecond ?? null : sample.metrics.networkReceiveBytesPerSecond,
      networkTransmitBytesPerSecond: interfaceName ? network?.transmitBytesPerSecond ?? null : sample.metrics.networkTransmitBytesPerSecond,
    };
  });
  const maximum = Math.max(1, ...points.flatMap((point) => [point.networkReceiveBytesPerSecond ?? 0, point.networkTransmitBytesPerSecond ?? 0]));
  const hasTrend = points.filter((point) => point.networkReceiveBytesPerSecond !== null || point.networkTransmitBytesPerSecond !== null).length > 1;
  return <div className="monitor-live-network">
    <div className="monitor-history-legend network"><span className="receive"><i />{t("接收")}</span><span className="send"><i />{t("发送")}</span><small>{formatRate(maximum)}</small></div>
    <svg className="monitor-history-chart network" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label={t("最近一分钟网络趋势")}>
      <path className="monitor-history-grid" d={`M0 5H${chartWidth} M0 ${chartHeight / 2}H${chartWidth} M0 ${chartHeight - 5}H${chartWidth}`} />
      {hasTrend ? <>
        <path className="receive" d={linePath(points, (point) => point.networkReceiveBytesPerSecond, maximum, rangeStart, now)} />
        <path className="send" d={linePath(points, (point) => point.networkTransmitBytesPerSecond, maximum, rangeStart, now)} />
      </> : <text className="monitor-history-empty" x={chartWidth / 2} y={chartHeight / 2 + 4} textAnchor="middle">{t("趋势数据积累中")}</text>}
    </svg>
    <div className="monitor-history-time-axis"><span>{t("60 秒前")}</span><span>{t("现在")}</span></div>
  </div>;
}

export function MonitorTrend({ hostId, retentionDays, currentSample, t }: MonitorTrendProps) {
  const availableRanges = monitorTrendRanges.filter(({ hours }) => hours <= retentionDays * 24);
  const [rangeHours, setRangeHours] = useState<number>(1);
  const [historyResult, setHistoryResult] = useState<MonitorHistoryQueryResult | null>(null);
  const selectedRangeHours = availableRanges.some((range) => range.hours === rangeHours) ? rangeHours : 1;
  const selectedRangeStartLabel = availableRanges.find((range) => range.hours === selectedRangeHours)?.startLabel ?? "1 小时前";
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

  const hasResourceTrend = points.filter((point) => point.cpuUsagePercent !== null).length > 1
    || points.filter((point) => point.memoryUsagePercent !== null).length > 1;
  const hasNetworkTrend = points.filter((point) => point.networkReceiveBytesPerSecond !== null).length > 1
    || points.filter((point) => point.networkTransmitBytesPerSecond !== null).length > 1;
  const emptyTrendLabel = historyError ? t("历史趋势暂不可用") : t("趋势数据积累中");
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
    <svg className="monitor-history-chart" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label={t(hasResourceTrend ? "CPU 与内存趋势" : emptyTrendLabel)}>
      {hasResourceTrend
        ? <>
            <path className="monitor-history-grid" d={`M0 5H${chartWidth} M0 ${chartHeight / 2}H${chartWidth} M0 ${chartHeight - 5}H${chartWidth}`} />
            <path className="cpu" d={linePath(points, (point) => point.cpuUsagePercent, 100, rangeStart, now)} />
            <path className="memory" d={linePath(points, (point) => point.memoryUsagePercent, 100, rangeStart, now)} />
          </>
        : <text className="monitor-history-empty" x={chartWidth / 2} y={chartHeight / 2 + 4} textAnchor="middle">{emptyTrendLabel}</text>}
    </svg>
    <div className="monitor-history-legend network">
      <span className="receive"><i />{t("接收")}</span>
      <span className="send"><i />{t("发送")}</span>
    </div>
    <svg className="monitor-history-chart network" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label={t(hasNetworkTrend ? "网络趋势" : emptyTrendLabel)}>
      {hasNetworkTrend
        ? <>
            <path className="monitor-history-grid" d={`M0 5H${chartWidth} M0 ${chartHeight / 2}H${chartWidth} M0 ${chartHeight - 5}H${chartWidth}`} />
            <path className="receive" d={linePath(points, (point) => point.networkReceiveBytesPerSecond, networkScale, rangeStart, now)} />
            <path className="send" d={linePath(points, (point) => point.networkTransmitBytesPerSecond, networkScale, rangeStart, now)} />
          </>
        : <text className="monitor-history-empty" x={chartWidth / 2} y={chartHeight / 2 + 4} textAnchor="middle">{emptyTrendLabel}</text>}
    </svg>
    <div className="monitor-history-time-axis">
      <span>{t(selectedRangeStartLabel)}</span>
      <span>{t("现在")}</span>
    </div>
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
  let connected = false;
  const drawable = points.flatMap((point) => {
    const metric = value(point);
    if (metric === null || !Number.isFinite(metric)) {
      connected = false;
      return [];
    }
    const timeRange = Math.max(1, rangeEnd - rangeStart);
    const width = chartWidth - chartPadding.left - chartPadding.right;
    const height = chartHeight - chartPadding.top - chartPadding.bottom;
    const x = chartPadding.left + ((point.sampledAtUnixMs - rangeStart) / timeRange) * width;
    const y = chartHeight - chartPadding.bottom - (Math.max(0, Math.min(maximum, metric)) / maximum) * height;
    const command = connected ? "L" : "M";
    connected = true;
    return [`${command}${x.toFixed(1)},${y.toFixed(1)}`];
  });
  return drawable.join(" ");
}
