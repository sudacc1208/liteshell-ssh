import assert from "node:assert/strict";
import { test } from "node:test";
import { monitorStartDelayMs, shouldSampleSelectedHostMetrics } from "./monitorSampling.ts";

test("已连接的当前服务器在监控详情关闭时也会采集指标", () => {
  assert.equal(shouldSampleSelectedHostMetrics({
    hostId: "host-1",
    sessionStatus: "connected",
    sessionPickerOpen: false,
  }), true);
});

test("没有已连接的当前服务器或正在选择会话时不采集指标", () => {
  assert.equal(shouldSampleSelectedHostMetrics({
    hostId: "host-1",
    sessionStatus: "connecting",
    sessionPickerOpen: false,
  }), false);
  assert.equal(shouldSampleSelectedHostMetrics({
    hostId: null,
    sessionStatus: "connected",
    sessionPickerOpen: false,
  }), false);
  assert.equal(shouldSampleSelectedHostMetrics({
    hostId: "host-1",
    sessionStatus: "connected",
    sessionPickerOpen: true,
  }), false);
});

test("切回服务器时延续原有采样周期，手动刷新或确认密钥后立即采集", () => {
  assert.equal(monitorStartDelayMs(1000, 2400, 5000, false), 3600);
  assert.equal(monitorStartDelayMs(1000, 5999, 5000, false), 1);
  assert.equal(monitorStartDelayMs(1000, 2400, 5000, true), 0);
  assert.equal(monitorStartDelayMs(undefined, 6000, 5000, true), 0);
});

test("首次、失效或时钟回拨时只短暂等待，避免一直推迟监控", () => {
  for (const stamp of [undefined, 1000, 9000, Number.NaN]) {
    assert.equal(monitorStartDelayMs(stamp, 6000, 5000, false), 120);
  }
});
