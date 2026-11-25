export type MonitorHistoryPoint = {
  sampledAtUnixMs: number;
  cpuUsagePercent: number | null;
  memoryUsagePercent: number | null;
  networkReceiveBytesPerSecond: number | null;
  networkTransmitBytesPerSecond: number | null;
};

export const chartWidth = 240;
export const chartHeight = 56;
const chartPadding = { left: 2, right: 2, top: 4, bottom: 4 };

/** 按分钟保留最后一次完整采样，并按查询终点和最新采样裁剪时间范围 */
export function getMonitorHistoryWindow(
  history: readonly MonitorHistoryPoint[],
  live: MonitorHistoryPoint | null,
  rangeMs: number,
  queryEnd = 0,
) {
  const newestByMinute = new Map<number, MonitorHistoryPoint>();
  let rangeEnd = queryEnd;
  for (const sample of live ? [...history, live] : history) {
    const minute = Math.floor(sample.sampledAtUnixMs / 60_000);
    const previous = newestByMinute.get(minute);
    if (!previous || sample.sampledAtUnixMs >= previous.sampledAtUnixMs) newestByMinute.set(minute, sample);
    rangeEnd = Math.max(rangeEnd, sample.sampledAtUnixMs);
  }
  const rangeStart = rangeEnd - rangeMs;
  const points = [...newestByMinute.values()]
    .filter((point) => point.sampledAtUnixMs >= rangeStart)
    .sort((left, right) => left.sampledAtUnixMs - right.sampledAtUnixMs);
  return { points, rangeStart, rangeEnd };
}

/** 生成连续有效采样之间的趋势线段 */
export function monitorSeriesPath(
  points: readonly MonitorHistoryPoint[],
  metricName: keyof Omit<MonitorHistoryPoint, "sampledAtUnixMs">,
  maximum: number,
  rangeStart: number,
  rangeEnd: number,
  bucketDurationMs?: number,
): string {
  const timeRange = Math.max(1, rangeEnd - rangeStart);
  const width = chartWidth - chartPadding.left - chartPadding.right;
  const height = chartHeight - chartPadding.top - chartPadding.bottom;
  const commands: string[] = [];
  let previousBucket: number | null = null;
  let previousCoordinate: string | null = null;
  let connected = false;
  for (const point of points) {
    const metric = point[metricName];
    const bucket = bucketDurationMs ? Math.floor(point.sampledAtUnixMs / bucketDurationMs) : 0;
    if (previousBucket !== null && bucket > previousBucket + 1) {
      previousCoordinate = null;
      connected = false;
    }
    previousBucket = bucket;
    if (metric === null || !Number.isFinite(metric)) {
      previousCoordinate = null;
      connected = false;
      continue;
    }
    const x = chartPadding.left + ((point.sampledAtUnixMs - rangeStart) / timeRange) * width;
    const y = chartHeight - chartPadding.bottom - (Math.max(0, Math.min(maximum, metric)) / maximum) * height;
    const coordinate = `${x.toFixed(1)},${y.toFixed(1)}`;
    if (previousCoordinate !== null) {
      if (!connected) commands.push(`M${previousCoordinate}`);
      commands.push(`L${coordinate}`);
      connected = true;
    }
    previousCoordinate = coordinate;
  }
  return commands.join(" ");
}
