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
