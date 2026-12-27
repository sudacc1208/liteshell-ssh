import assert from "node:assert/strict";
import { test } from "node:test";
import { formatMetricBytes, formatMetricRate, isValidMonitorPreferences, type MonitorPreferences } from "./monitorMetrics.ts";

const preferences: MonitorPreferences = {
  refreshIntervalSecs: 5, historyRetentionDays: 7, cpuAlertPercent: 1, memoryAlertPercent: 85, diskAlertPercent: 100,
};

test("监控允许阈值端点，拒绝空值、小数以及范围外选项", () => {
  assert.ok(isValidMonitorPreferences(preferences));
  for (const value of [NaN, 0, 0.5, 50.2, 101]) {
    for (const key of ["cpuAlertPercent", "memoryAlertPercent", "diskAlertPercent"]) {
      assert.equal(isValidMonitorPreferences({ ...preferences, [key]: value }), false);
    }
  }
  assert.equal(isValidMonitorPreferences({ ...preferences, historyRetentionDays: 2 }), false);
  assert.equal(isValidMonitorPreferences({ ...preferences, refreshIntervalSecs: 1 }), false);
});

test("容量按二进制单位换算，零流量与尚未采集分开显示", () => {
  const identity = (value: string) => value;
  assert.equal(formatMetricBytes(1536), "1.5 KiB");
  assert.equal(formatMetricBytes(10 * 1024 ** 3), "10 GiB");
  assert.equal(formatMetricBytes(null), "—");
  assert.equal(formatMetricRate(0, identity), "0.0 B/s");
  assert.equal(formatMetricRate(null, identity), "采集中");
});
