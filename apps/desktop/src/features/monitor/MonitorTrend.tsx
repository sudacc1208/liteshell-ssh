import { useEffect, useMemo, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import { formatMetricRate } from "./monitorMetrics";
import { chartHeight, chartWidth, getMonitorHistoryWindow, monitorSeriesPath, type MonitorHistoryPoint } from "./monitorHistory";

type MonitorTrendSample = {
  metrics: Omit<MonitorHistoryPoint, "sampledAtUnixMs">;
  updatedAt: number;
};

type MonitorTrendProps = {
  hostId: string;
  retentionDays: number;
  currentSample: MonitorTrendSample | null;
  t: (text: string) => string;
};

type MonitorHistory = {
  bucketDurationMs: number;
  rangeEndUnixMs: number;
  points: MonitorHistoryPoint[];
};

type MonitorHistoryQueryResult = {
  key: string;
  requestKey: string;
  data?: MonitorHistory;
  error?: string;
};

const monitorTrendRanges = [
  { hours: 1, label: "1 小时", startLabel: "1 小时前" },
  { hours: 24, label: "24 小时", startLabel: "24 小时前" },
  { hours: 168, label: "7 天", startLabel: "7 天前" },
  { hours: 720, label: "30 天", startLabel: "30 天前" },
] as const;

type NetworkSample = {
  updatedAt: number;
  metrics: {
    networkReceiveBytesPerSecond: number | null;
    networkTransmitBytesPerSecond: number | null;
    networkInterfaces: { name: string; receiveBytesPerSecond: number | null; transmitBytesPerSecond: number | null }[];
  };
};

export function MonitorNetworkTrend({ samples, interfaceName, t }: {
  samples: NetworkSample[];
  interfaceName: string;
  t: (text: string) => string;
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
  const maximum = getNetworkScale(points);
  const receivePath = monitorSeriesPath(points, "networkReceiveBytesPerSecond", maximum, rangeStart, now);
  const sendPath = monitorSeriesPath(points, "networkTransmitBytesPerSecond", maximum, rangeStart, now);
  return <div className="monitor-live-network">
    <TrendChart
      label={t("最近一分钟网络趋势")}
      emptyLabel={t("趋势数据积累中")}
      primary={receivePath}
      secondary={sendPath}
      network
    />
    <div className="monitor-history-time-axis">
      <span>{t("60 秒前")}</span>
      {(receivePath || sendPath) && <span>0 – {formatMetricRate(maximum, t)}</span>}
      <span>{t("现在")}</span>
    </div>
  </div>;
}

function TrendChart({ label, emptyLabel, primary, secondary, network = false }: {
  label: string;
  emptyLabel: string;
  primary: string;
  secondary: string;
  network?: boolean;
}) {
  const className = network ? "monitor-history-chart network" : "monitor-history-chart";
  if (!primary && !secondary) {
    return <div className={`${className} monitor-history-empty`} role="img" aria-label={`${label} · ${emptyLabel}`}>{emptyLabel}</div>;
  }
  return <svg className={className} preserveAspectRatio="none" viewBox={`0 0 ${chartWidth} ${chartHeight}`} role="img" aria-label={label}>
    <path className="monitor-history-grid" d={`M0 4H${chartWidth} M0 ${chartHeight / 2}H${chartWidth} M0 ${chartHeight - 4}H${chartWidth}`} />
    {primary && <path className={network ? "receive" : "cpu"} d={primary} />}
    {secondary && <path className={network ? "send" : "memory"} d={secondary} />}
  </svg>;
}

export function MonitorTrend({ hostId, retentionDays, currentSample, t }: MonitorTrendProps) {
  const availableRanges = monitorTrendRanges.filter(({ hours }) => hours <= retentionDays * 24);
  const [rangeHours, setRangeHours] = useState<number>(1);
  const [historyResult, setHistoryResult] = useState<MonitorHistoryQueryResult | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const selectedRangeHours = availableRanges.some((range) => range.hours === rangeHours) ? rangeHours : 1;
  const selectedRangeStartLabel = availableRanges.find((range) => range.hours === selectedRangeHours)?.startLabel ?? "1 小时前";
  const historyKey = JSON.stringify([hostId, selectedRangeHours]);
  const refreshMinute = currentSample ? Math.floor(currentSample.updatedAt / 60_000) : -1;
  const requestKey = `${refreshMinute}:${refreshCount}`;

  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    void invoke<MonitorHistory>("get_monitor_history", { id: hostId, rangeHours: selectedRangeHours })
      .then((data) => {
        if (!cancelled) setHistoryResult({ key: historyKey, requestKey, data });
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setHistoryResult((previous) => ({
            key: historyKey,
            requestKey,
            data: previous?.key === historyKey ? previous.data : undefined,
            error: `读取监控历史失败：${String(reason)}`,
          }));
        }
      });
    return () => { cancelled = true; };
  }, [hostId, selectedRangeHours, historyKey, requestKey]);

  const history = historyResult?.key === historyKey ? historyResult : null;
  const historyPending = isTauri() && history?.requestKey !== requestKey;
  const historyError = history?.error ?? "";
  const historyData = history?.data;
  const bucketDurationMs = historyData?.bucketDurationMs;
  const { points, rangeStart, rangeEnd } = useMemo(() => getMonitorHistoryWindow(
    historyData?.points ?? [],
    currentSample ? { ...currentSample.metrics, sampledAtUnixMs: currentSample.updatedAt } : null,
    selectedRangeHours * 3_600_000,
    historyData?.rangeEndUnixMs,
  ), [historyData, currentSample, selectedRangeHours]);

  const networkScale = getNetworkScale(points);
  const cpuPath = monitorSeriesPath(points, "cpuUsagePercent", 100, rangeStart, rangeEnd, bucketDurationMs);
  const memoryPath = monitorSeriesPath(points, "memoryUsagePercent", 100, rangeStart, rangeEnd, bucketDurationMs);
  const receivePath = monitorSeriesPath(points, "networkReceiveBytesPerSecond", networkScale, rangeStart, rangeEnd, bucketDurationMs);
  const sendPath = monitorSeriesPath(points, "networkTransmitBytesPerSecond", networkScale, rangeStart, rangeEnd, bucketDurationMs);
  const hasResourceTrend = Boolean(cpuPath || memoryPath);
  const hasNetworkTrend = Boolean(receivePath || sendPath);
  const emptyTrendLabel = t(historyError ? "历史趋势暂不可用" : historyPending ? "正在读取…" : "趋势数据积累中");

  return <section className="monitor-history" aria-label={t("监控趋势")} aria-busy={historyPending}>
    <div className="monitor-history-heading">
      <div className="monitor-history-ranges" role="group" aria-label={t("监控趋势范围")}>
        {availableRanges.map((range) => <button
          key={range.hours}
          type="button"
          className={selectedRangeHours === range.hours ? "active" : ""}
          aria-pressed={selectedRangeHours === range.hours}
          onClick={() => setRangeHours(range.hours)}
        >{t(range.label)}</button>)}
      </div>
      <button type="button" className="icon-button monitor-history-refresh" aria-label={t("刷新监控历史")} data-tooltip={t("刷新监控历史")}
        aria-disabled={historyPending || undefined} onClick={() => { if (!historyPending) setRefreshCount((count) => count + 1); }}>
        <RefreshCw size={14} aria-hidden="true" />
      </button>
    </div>
    <div className="monitor-history-legend">
      <span className="cpu"><i />CPU</span>
      <span className="memory"><i />{t("内存")}</span>
      {hasResourceTrend && <span className="monitor-history-scale">0 – 100%</span>}
    </div>
    <TrendChart label={t("CPU 与内存趋势")} emptyLabel={emptyTrendLabel} primary={cpuPath} secondary={memoryPath} />
    <div className="monitor-history-legend network">
      <span className="receive"><i />{t("接收")}</span>
      <span className="send"><i />{t("发送")}</span>
      {hasNetworkTrend && <span className="monitor-history-scale">0 – {formatMetricRate(networkScale, t)}</span>}
    </div>
    <TrendChart label={t("网络趋势")} emptyLabel={emptyTrendLabel} primary={receivePath} secondary={sendPath} network />
    <div className="monitor-history-time-axis">
      <span>{t(selectedRangeStartLabel)}</span>
      <span>{t("现在")}</span>
    </div>
    {historyError && <div className="monitor-history-error" role="alert">{t(historyError)}{historyData && <div>{t("当前显示上次读取的历史数据")}</div>}</div>}
  </section>;
}

function getNetworkScale(points: readonly MonitorHistoryPoint[]): number {
  const rates = points.flatMap((point) => [point.networkReceiveBytesPerSecond, point.networkTransmitBytesPerSecond]);
  return Math.max(1, ...rates.filter((rate): rate is number => rate !== null && Number.isFinite(rate)));
}
