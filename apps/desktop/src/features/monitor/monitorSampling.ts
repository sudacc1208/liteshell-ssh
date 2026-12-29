export type MonitorSessionStatus = "connecting" | "connected" | "disconnected" | null;

export type MonitorSamplingState = {
  hostId: string | null;
  sessionStatus: MonitorSessionStatus;
  sessionPickerOpen: boolean;
};

export function shouldSampleSelectedHostMetrics(state: MonitorSamplingState): boolean {
  return Boolean(state.hostId)
    && state.sessionStatus === "connected"
    && !state.sessionPickerOpen;
}

// 已有的采样周期跨标签延续。没有可用样本时略过快速路过的会话
export function monitorStartDelayMs(sampledAt: number | undefined, now: number, intervalMs: number, forced: boolean) {
  if (forced) return 0;
  if (sampledAt !== undefined && sampledAt <= now && now - sampledAt < intervalMs) {
    return intervalMs - (now - sampledAt);
  }
  return 120;
}
