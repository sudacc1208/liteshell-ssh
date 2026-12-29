import { memo, useContext, useEffect, useEffectEvent, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { monitorStartDelayMs, type MonitorSessionStatus } from "./monitorSampling";
import { MonitorNetworkTrend, MonitorTrend } from "./MonitorTrend";
import { connectionAddress, type Connection } from "../connections/connection";
import type { SftpHostKeyEvent } from "../sftp/RemoteDirectoryPane";
import { LocaleContext, useLocaleText } from "../../lib/localization";
import { Activity, ArrowDown, ArrowUp, Check, Copy, RefreshCw, Server } from "lucide-react";
import {
  getMonitorAlerts, formatMetricBytes, formatMetricRate, formatMonitorUptime, type MonitorPreferences,
  type MonitorSample, type ServerMetricsResult,
} from "./monitorMetrics";

export const Monitor = memo(function Monitor({ host, sessionStatus, samplingEnabled, cacheKey, cachedSample, reloadKey, preferences, onMetricsCollected, onSampleInvalidated, onHostKeyRequired }: {
  host: Connection;
  sessionStatus: MonitorSessionStatus;
  samplingEnabled: boolean;
  cacheKey: string;
  cachedSample: MonitorSample | null;
  reloadKey: number;
  preferences: MonitorPreferences;
  onMetricsCollected: (cacheKey: string, sample: MonitorSample) => void;
  onSampleInvalidated: (cacheKey: string) => void;
  onHostKeyRequired: (result: SftpHostKeyEvent) => void;
}) {
  const t = useLocaleText();
  const locale = useContext(LocaleContext);
  const [monitorError, setMonitorError] = useState<{ hostId: string; message: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [processSort, setProcessSort] = useState<ProcessSort>("cpu");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [networkInterface, setNetworkInterface] = useState("");
  const [refreshCount, setRefreshCount] = useState(0);
  const lastRequest = useRef({ refreshCount, reloadKey });
  // 样本更新由当前轮询处理，不因每次收到数据而重启计时器
  const readSampleTime = useEffectEvent(() => cachedSample?.updatedAt);
  const [copiedAddress, setCopiedAddress] = useState("");
  const [copyError, setCopyError] = useState("");
  const refreshIntervalMs = preferences.refreshIntervalSecs * 1000;
  const error = samplingEnabled && monitorError?.hostId === host.id ? monitorError.message : "";

  useEffect(() => {
    if (!copiedAddress) return;
    const timer = window.setTimeout(() => setCopiedAddress(""), 1600);
    return () => window.clearTimeout(timer);
  }, [copiedAddress]);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    let shouldRetry = true;
    if (!isTauri() || !samplingEnabled) {
      return () => { cancelled = true; };
    }
    const loadMetrics = async () => {
      setLoading(true);
      try {
        const result = await invoke<ServerMetricsResult>("get_server_metrics", { id: host.id });
        if (cancelled) return;
        switch (result.status) {
          case "collected":
            onMetricsCollected(cacheKey, { metrics: result.metrics, updatedAt: result.sampledAtUnixMs ?? Date.now() });
            setMonitorError(null);
            break;
          case "authentication_rejected":
            setMonitorError({ hostId: host.id, message: "SSH 服务器拒绝了此认证方式或凭据，请检查连接设置" });
            shouldRetry = false;
            break;
          case "host_key_confirmation_required":
            onSampleInvalidated(cacheKey);
            setMonitorError({ hostId: host.id, message: "首次连接需要确认服务器主机密钥" });
            onHostKeyRequired(result);
            shouldRetry = false;
            break;
          case "host_key_changed":
            onSampleInvalidated(cacheKey);
            setMonitorError({ hostId: host.id, message: "服务器主机密钥已变化，监控采集已阻止" });
            onHostKeyRequired(result);
            shouldRetry = false;
            break;
        }
      } catch (reason) {
        if (!cancelled) setMonitorError({ hostId: host.id, message: `监控采集失败：${reason instanceof Error ? reason.message : String(reason)}` });
      } finally {
        if (!cancelled) {
          setLoading(false);
          if (shouldRetry) timer = window.setTimeout(() => void loadMetrics(), refreshIntervalMs);
        }
      }
    };
    const forced = lastRequest.current.refreshCount !== refreshCount || lastRequest.current.reloadKey !== reloadKey;
    lastRequest.current = { refreshCount, reloadKey };
    const delay = monitorStartDelayMs(readSampleTime(), Date.now(), refreshIntervalMs, forced);
    if (delay) timer = window.setTimeout(loadMetrics, delay);
    else void loadMetrics();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [cacheKey, host.id, host.hostname, host.port, host.username, host.connectTimeoutSecs, host.authKind, onHostKeyRequired, onMetricsCollected, onSampleInvalidated, refreshIntervalMs, refreshCount, reloadKey, samplingEnabled]);

  const metrics = samplingEnabled ? cachedSample?.metrics ?? null : null;
  const updatedAt = cachedSample ? new Date(cachedSample.updatedAt) : null;
  const timeLocale = locale === "en_us" ? "en-US" : "zh-CN";
  const isLoading = samplingEnabled && loading;
  const alerts = metrics ? getMonitorAlerts(metrics, preferences, t) : [];
  const selectedInterface = metrics?.networkInterfaces.find((value) => value.name === networkInterface);
  const activeInterfaceName = selectedInterface?.name ?? "";
  const receiveRate = selectedInterface ? selectedInterface.receiveBytesPerSecond : metrics?.networkReceiveBytesPerSecond ?? null;
  const transmitRate = selectedInterface ? selectedInterface.transmitBytesPerSecond : metrics?.networkTransmitBytesPerSecond ?? null;
  const address = connectionAddress(host);
  const copyAddress = async () => {
    setCopyError("");
    setCopiedAddress("");
    try {
      await navigator.clipboard.writeText(host.hostname);
      setCopiedAddress(host.hostname);
    } catch {
      setCopyError(t("无法复制服务器地址"));
    }
  };
  const waitingMessage = sessionStatus === "connecting" ? "连接后开始采集监控指标"
    : sessionStatus === "disconnected" ? "终端已断开，监控采集已暂停"
      : sessionStatus === "connected" && !metrics && !error ? (isLoading ? "正在读取服务器指标…" : "等待服务器指标") : "";
  const monitorStatus = error ? { label: t("采集异常"), state: "error" }
    : sessionStatus === "connecting" ? { label: t("连接中"), state: "connecting" }
      : sessionStatus !== "connected" ? { label: t("已断开"), state: "offline" }
        : isLoading ? { label: t(metrics ? "更新中" : "采集中"), state: "connecting" }
          : alerts.length > 0 ? { label: t("资源告警"), state: "warning" }
            : metrics ? { label: t("采集正常"), state: "online" }
            : { label: t("等待采集"), state: "offline" };
  return <aside className="monitor" aria-label={t("服务器监控")}>
    <div className="monitor-scroll">
      <div className="monitor-host">
        <div className="monitor-address">
          <b title={address}>{address}</b>
          <button type="button" onClick={() => void copyAddress()} aria-label={t("复制服务器地址")} data-tooltip={t(copiedAddress === host.hostname ? "已复制" : "复制服务器地址")}>
            {copiedAddress === host.hostname ? <Check size={14} aria-label={t("已复制")} /> : <Copy size={14} aria-hidden="true" />}
          </button>
        </div>
        {metrics?.osName && <span title={metrics.osName}>{metrics.osName}</span>}
      </div>
      {copyError && <div className="monitor-error" role="alert">{copyError}</div>}
      {!isTauri()
        ? <div className="monitor-offline"><Server size={26} /><span>{t("请在 LiteShell 桌面应用中查看实时监控")}</span></div>
        : <div className="monitor-content">
            {error && <div className="monitor-error" role="alert">{t(error)}</div>}
            {alerts.length > 0 && <div className="monitor-alert" role="alert"><strong>{t("资源告警")}</strong><ul>{alerts.map((alert) => <li key={alert}>{alert}</li>)}</ul></div>}
            {waitingMessage && <div className="monitor-loading" role="status">
              <Activity size={20} aria-hidden="true" />
              {t(waitingMessage)}
            </div>}
            {cachedSample && metrics && <>
              <details className="monitor-block" open>
                <summary>{t("资源占用")}</summary>
                <MonitorMeter label="CPU" percent={metrics.cpuUsagePercent} threshold={preferences.cpuAlertPercent} tone="cpu" />
                <MonitorMeter label={t("内存")} percent={metrics.memoryUsagePercent} threshold={preferences.memoryAlertPercent} tone="memory" detail={formatCapacity(metrics.memoryUsedBytes, metrics.memoryTotalBytes)} />
                <MonitorMeter label="Swap" percent={metrics.swapTotalBytes === 0 ? null : metrics.swapUsagePercent} tone="swap" detail={formatCapacity(metrics.swapUsedBytes, metrics.swapTotalBytes)} emptyLabel={metrics.swapTotalBytes === 0 ? t("未启用") : t("不可用")} />
              </details>
              <details className="monitor-block monitor-network" open>
                <summary>{t("网络流量")}</summary>
                <div className="monitor-block-controls">
                  <select aria-label={t("选择网卡")} title={activeInterfaceName || t("全部网卡")} value={activeInterfaceName} onChange={(event) => setNetworkInterface(event.target.value)}>
                    <option value="">{t("全部网卡")}</option>
                    {metrics.networkInterfaces.map((network) => <option key={network.name} value={network.name}>{network.name}</option>)}
                  </select>
                </div>
                <div className="monitor-network-row">
                  <strong className="receive" title={t("接收")}><ArrowDown size={15} aria-label={t("接收")} />{formatMetricRate(receiveRate, t)}</strong>
                  <strong className="send" title={t("发送")}><ArrowUp size={15} aria-label={t("发送")} />{formatMetricRate(transmitRate, t)}</strong>
                </div>
                <MonitorNetworkTrend samples={cachedSample.recentSamples ?? [cachedSample]} interfaceName={activeInterfaceName} t={t} />
              </details>
              <MonitorProcesses
                processes={metrics.processes}
                sort={processSort}
                onSort={setProcessSort}
                refreshing={isLoading}
                onRefresh={() => setRefreshCount((value) => value + 1)}
              />
              <details className="monitor-block" open>
                <summary>{t("磁盘空间")}</summary>
                {metrics.disks.length > 0 ? metrics.disks.map((disk) => <MonitorMeter key={disk.mountPoint} label={disk.mountPoint} percent={disk.usagePercent} threshold={preferences.diskAlertPercent} tone="disk" detail={formatCapacity(disk.usedBytes, disk.totalBytes)} />) : <p className="monitor-empty">{t("磁盘信息不可用")}</p>}
              </details>
              <details className="monitor-block monitor-system">
                <summary>{t("系统信息")}</summary>
                <dl>
                  <div><dt>{t("系统")}</dt><dd>{metrics.osName ?? "—"}</dd></div>
                  <div><dt>{t("内核")}</dt><dd>{metrics.kernelRelease ?? "—"}</dd></div>
                  <div><dt>{t("架构")}</dt><dd>{metrics.architecture ?? "—"}</dd></div>
                  <div><dt>CPU</dt><dd className="monitor-cpu-info"><span>{metrics.cpuModel ?? "—"}</span>{metrics.cpuCoreCount !== null && <b>{t("{count} 核").replace("{count}", String(metrics.cpuCoreCount))}</b>}</dd></div>
                  <div><dt>{t("运行")}</dt><dd>{formatMonitorUptime(metrics.uptimeSeconds, t)}</dd></div>
                  <div><dt>{t("负载")}</dt><dd>{metrics.loadAverage?.map((value) => value.toFixed(2)).join(" / ") ?? "—"}</dd></div>
                </dl>
              </details>
            </>}
            <details className="monitor-block monitor-history-disclosure" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
              <summary>{t("历史趋势")}</summary>
              {historyOpen && <MonitorTrend hostId={host.id} retentionDays={preferences.historyRetentionDays} currentSample={cachedSample} t={t} />}
            </details>
          </div>}
    </div>
    <div className="monitor-updated" role="status">
      <div><span className={`state-dot ${monitorStatus.state}`} /><span>{monitorStatus.label}</span></div>
      {samplingEnabled && !error && <span className="monitor-refresh-interval">{t("每 {seconds} 秒刷新").replace("{seconds}", String(preferences.refreshIntervalSecs))}</span>}
      {updatedAt && <time title={`${t("更新于")} ${updatedAt.toLocaleString(timeLocale)}`}>
        {(error || !samplingEnabled) && `${t("更新于")} `}
        {updatedAt.toLocaleTimeString(timeLocale, { hourCycle: "h23" })}
      </time>}
    </div>
  </aside>;
});

type ProcessSort = "cpu" | "memory";

function MonitorProcesses({ processes, sort, onSort, refreshing, onRefresh }: {
  processes: MonitorSample["metrics"]["processes"];
  sort: ProcessSort;
  onSort: (value: ProcessSort) => void;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const t = useLocaleText();
  const top = [...(processes ?? [])]
    .sort((left, right) => (sort === "cpu"
      ? right.cpuUsagePercent - left.cpuUsagePercent
      : right.memoryUsedBytes - left.memoryUsedBytes) || left.pid - right.pid)
    .slice(0, 5);

  return <details className="monitor-block monitor-processes" open>
    <summary>{t("进程排行")}</summary>
    <div className="monitor-block-controls">
      <select aria-label={t("进程排序")} value={sort} onChange={(event) => onSort(event.target.value === "memory" ? "memory" : "cpu")}>
        <option value="cpu">{t("CPU 占用")}</option>
        <option value="memory">{t("内存占用")}</option>
      </select>
      <button type="button" className="icon-button" aria-label={t("刷新进程")} data-tooltip={t("刷新进程")}
        aria-disabled={refreshing || undefined} onClick={() => { if (!refreshing) onRefresh(); }}>
        <RefreshCw size={14} aria-hidden="true" />
      </button>
    </div>
    {top.length ? <table className="monitor-process-table">
      <thead><tr>
        <th scope="col">{t("进程")}</th>
        <th scope="col">PID</th>
        <th scope="col" aria-sort={sort === "cpu" ? "descending" : undefined} title={t("进程 CPU 为运行期间的平均占用，多核进程可能超过 100%")}>CPU</th>
        <th scope="col" aria-sort={sort === "memory" ? "descending" : undefined}>{t("内存")}</th>
      </tr></thead>
      <tbody>{top.map((process) => <tr key={process.pid}>
        <td>
          <span title={process.name}>{process.name}</span>
          <small>PID {process.pid}</small>
        </td>
        <td>{process.pid}</td>
        <td>{process.cpuUsagePercent.toFixed(1)}%</td>
        <td>{formatMetricBytes(process.memoryUsedBytes)}</td>
      </tr>)}</tbody>
    </table> : <p className="monitor-empty">{t("进程信息不可用")}</p>}
  </details>;
}

function formatCapacity(used: number | null, total: number | null) {
  return used !== null && total !== null && total > 0 ? `${formatMetricBytes(used)} / ${formatMetricBytes(total)}` : undefined;
}

function MonitorMeter({ label, percent, detail, threshold = 90, tone, emptyLabel }: {
  label: string;
  percent: number | null;
  detail?: string;
  threshold?: number;
  tone: string;
  emptyLabel?: string;
}) {
  const t = useLocaleText();
  const value = percent !== null && Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : null;
  return <div className={`monitor-resource ${tone}${value !== null && value >= threshold ? " is-alert" : ""}`}>
    <div className="monitor-resource-label">
      <span title={label}>{label}</span>
      {detail && <small title={detail}>{detail}</small>}
      <strong>{value === null ? emptyLabel ?? t(tone === "cpu" ? "采集中" : "不可用") : `${value.toFixed(1)}%`}</strong>
    </div>
    {value !== null && <div className="monitor-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
      <span style={{ width: `${value}%` }} />
    </div>}
  </div>;
}
