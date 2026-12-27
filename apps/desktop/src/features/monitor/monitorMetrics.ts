import type { Connection } from "../connections/connection";
import type { SftpHostKeyEvent } from "../sftp/RemoteDirectoryPane";

export type MonitorPreferences = {
  refreshIntervalSecs: number;
  cpuAlertPercent: number;
  memoryAlertPercent: number;
  diskAlertPercent: number;
  historyRetentionDays: number;
};
export type MonitorSample = {
  metrics: ServerMetrics;
  updatedAt: number;
  recentSamples?: { metrics: ServerMetrics; updatedAt: number }[];
};

export function getMonitorCacheKey(host: Connection): string {
  return JSON.stringify([host.id, host.hostname.toLowerCase(), host.port, host.username, host.authKind]);
}

type ServerMetrics = {
  hostname: string | null;
  osName: string | null;
  kernelRelease: string | null;
  architecture: string | null;
  cpuModel: string | null;
  cpuCoreCount: number | null;
  uptimeSeconds: number | null;
  loadAverage: [number, number, number] | null;
  cpuUsagePercent: number | null;
  memoryTotalBytes: number;
  memoryUsedBytes: number;
  memoryUsagePercent: number | null;
  swapTotalBytes: number | null;
  swapUsedBytes: number | null;
  swapUsagePercent: number | null;
  networkReceiveBytesPerSecond: number | null;
  networkTransmitBytesPerSecond: number | null;
  networkInterfaces: { name: string; receiveBytesPerSecond: number | null; transmitBytesPerSecond: number | null }[];
  processes?: { pid: number; name: string; cpuUsagePercent: number; memoryUsedBytes: number }[] | null;
  disks: { mountPoint: string; totalBytes: number; usedBytes: number; usagePercent: number | null }[];
};
export type ServerMetricsResult =
  | { status: "collected"; metrics: ServerMetrics; sampledAtUnixMs?: number }
  | { status: "authentication_rejected" }
  | SftpHostKeyEvent;

export function formatMonitorUptime(seconds: number | null, t: (text: string) => string): string {
  if (seconds === null) return "—";
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor(seconds / 3600) % 24;
  const minutes = Math.floor(seconds / 60) % 60;
  return days > 0
    ? t("{days} 天 {hours} 小时").replace("{days}", String(days)).replace("{hours}", String(hours))
    : t("{hours} 小时 {minutes} 分钟").replace("{hours}", String(hours)).replace("{minutes}", String(minutes));
}

export function getMonitorAlerts(metrics: ServerMetrics, preferences: MonitorPreferences, t: (text: string) => string): string[] {
  const alerts: string[] = [];
  if (metrics.cpuUsagePercent !== null && metrics.cpuUsagePercent >= preferences.cpuAlertPercent) {
    alerts.push(`${t("CPU 使用率")} ${formatPercent(metrics.cpuUsagePercent, t)}${t("，阈值")} ${preferences.cpuAlertPercent}%`);
  }
  if (metrics.memoryUsagePercent !== null && metrics.memoryUsagePercent >= preferences.memoryAlertPercent) {
    alerts.push(`${t("内存使用率")} ${formatPercent(metrics.memoryUsagePercent, t)}${t("，阈值")} ${preferences.memoryAlertPercent}%`);
  }
  for (const disk of metrics.disks) {
    if (disk.usagePercent !== null && disk.usagePercent >= preferences.diskAlertPercent) {
      alerts.push(`${t("磁盘")} ${disk.mountPoint} ${t("使用率")} ${formatPercent(disk.usagePercent, t)}${t("，阈值")} ${preferences.diskAlertPercent}%`);
    }
  }
  return alerts;
}

export const monitorIntervals = [5, 10, 15, 30, 60];
export const monitorRetentionDays = [1, 7, 30];

export function isValidMonitorPreferences(preferences: MonitorPreferences): boolean {
  return monitorIntervals.includes(preferences.refreshIntervalSecs)
    && monitorRetentionDays.includes(preferences.historyRetentionDays)
    && [preferences.cpuAlertPercent, preferences.memoryAlertPercent, preferences.diskAlertPercent]
      .every((value) => Number.isInteger(value) && value >= 1 && value <= 100);
}

function formatPercent(value: number | null | undefined, t: (text: string) => string): string {
  return value === null || value === undefined ? t("采集中") : `${value.toFixed(1)}%`;
}

export function formatMetricBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = units[0];
  for (const next of units.slice(1)) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

export function formatMetricRate(bytesPerSecond: number | null, t: (text: string) => string): string {
  return bytesPerSecond === null ? t("采集中") : `${formatMetricBytes(bytesPerSecond)}/s`;
}
