import assert from "node:assert/strict";
import { test } from "node:test";
import { getMonitorHistoryWindow, monitorSeriesPath, type MonitorHistoryPoint } from "./monitorHistory.ts";

const oneHourMs = 3_600_000;

function point(sampledAtUnixMs: number, cpuUsagePercent: number | null): MonitorHistoryPoint {
  return {
    sampledAtUnixMs,
    cpuUsagePercent,
    memoryUsagePercent: null,
    networkReceiveBytesPerSecond: cpuUsagePercent,
    networkTransmitBytesPerSecond: null,
  };
}

test("同一分钟内的历史记录和实时采样只绘制一次", () => {
  const live = point(Date.UTC(2026, 10, 24, 12, 0, 12, 450), 25);
  const stored = point(Date.UTC(2026, 10, 24, 12, 0, 12, 400), 10);
  const { points, rangeStart, rangeEnd } = getMonitorHistoryWindow([stored], live, oneHourMs);
  assert.deepEqual(points, [live]);
  assert.equal(monitorSeriesPath(points, "cpuUsagePercent", 100, rangeStart, rangeEnd), "");
});

test("使用实际采样时间合并整分钟前采样的历史副本", () => {
  const live = point(Date.UTC(2026, 10, 24, 12, 0, 59, 980), 25);
  const previous = point(Date.UTC(2026, 10, 24, 11, 59, 23), 10);
  const { points, rangeEnd } = getMonitorHistoryWindow([previous, { ...live }], live, oneHourMs);
  assert.equal(rangeEnd, live.sampledAtUnixMs);
  assert.deepEqual(points, [previous, live]);
});

test("较新的持久化采样决定同一分钟的显示和时间范围", () => {
  const live = point(Date.UTC(2026, 10, 24, 12, 0, 12, 450), 25);
  const newer = point(Date.UTC(2026, 10, 24, 12, 0, 12, 980), null);
  const start = newer.sampledAtUnixMs - oneHourMs;
  const first = point(start, 10);
  const middle = point(start + 120_000, 20);
  const result = getMonitorHistoryWindow([middle, newer, point(start - 1, 0), first], live, oneHourMs);
  assert.deepEqual(result, { points: [first, middle, newer], rangeStart: start, rangeEnd: newer.sampledAtUnixMs });
});

test("离线历史以查询时刻作为横轴终点并排除过期样本", () => {
  const queryEnd = Date.UTC(2026, 10, 25, 12, 0);
  const rangeStart = queryEnd - oneHourMs;
  const inside = point(queryEnd - 600_000, 20);
  const outside = point(rangeStart - 60_000, 10);
  assert.deepEqual(getMonitorHistoryWindow([outside, inside], null, oneHourMs, queryEnd), {
    points: [inside], rangeStart, rangeEnd: queryEnd,
  });
});

test("有效点之间有缺测时不产生趋势线", () => {
  const points = [point(10_000, 0), point(20_000, null), point(30_000, 20)];
  assert.equal(monitorSeriesPath(points, "cpuUsagePercent", 100, 0, 60_000), "");
});

test("历史趋势跨过空时间桶时断开线段", () => {
  const points = [point(10_000, 10), point(70_000, 20), point(290_000, 60), point(320_000, 80)];
  assert.equal(
    monitorSeriesPath(points, "cpuUsagePercent", 100, 0, 360_000, 60_000),
    "M8.6,47.2 L47.9,42.4 M192.1,23.2 L211.8,13.6",
  );
});

test("长时间范围按聚合间隔判断缺测，连续时间桶内的样本保持连线", () => {
  const points = [point(1_000, 0), point(359_000, 50), point(720_000, 100)];
  assert.equal(
    monitorSeriesPath(points, "cpuUsagePercent", 100, 0, 720_000, 180_000),
    "M2.3,52.0 L119.7,28.0",
  );
});

test("只绘制连续有效的线段，保留零值和缺测间隔", () => {
  const points = [
    point(0, 0),
    point(10_000, 10),
    point(20_000, null),
    point(30_000, 20),
    point(40_000, Number.NaN),
    point(50_000, 30),
    point(60_000, 50),
  ];
  assert.equal(
    monitorSeriesPath(points, "cpuUsagePercent", 100, 0, 60_000),
    "M2.0,52.0 L41.3,47.2 M198.7,37.6 L238.0,28.0",
  );
  assert.equal(monitorSeriesPath(points, "memoryUsagePercent", 100, 0, 60_000), "");
});

test("最近一分钟的网络趋势可以绘制同一分钟内的不同采样", () => {
  const points = [point(10_000, 10), point(30_000, 20)];
  assert.equal(
    monitorSeriesPath(points, "networkReceiveBytesPerSecond", 100, 0, 60_000),
    "M41.3,47.2 L120.0,42.4",
  );
});
