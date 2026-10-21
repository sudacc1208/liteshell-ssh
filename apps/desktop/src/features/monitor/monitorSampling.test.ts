import assert from "node:assert/strict";
import { test } from "node:test";
import { shouldSampleSelectedHostMetrics } from "./monitorSampling.ts";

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
