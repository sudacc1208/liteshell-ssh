import { isTauri } from "@tauri-apps/api/core";
import { useLocaleText } from "../../lib/localization";
import { monitorIntervals, monitorRetentionDays } from "../monitor/monitorMetrics";
import type { ServerPreferences } from "./useServerPreferences";

const thresholds = [
  { key: "cpuAlertPercent", label: "CPU 告警", input: "CPU 告警阈值" },
  { key: "memoryAlertPercent", label: "内存告警", input: "内存告警阈值" },
  { key: "diskAlertPercent", label: "磁盘告警", input: "磁盘告警阈值" },
] as const;

function PreferenceActions({ form, labels }: {
  form: ServerPreferences[keyof ServerPreferences];
  labels: { loading: string; retry: string; save: string; saved: string };
}) {
  const t = useLocaleText();
  const retrying = form.status === "retrying";
  return <>
    {form.error && <p className="settings-error" role="alert">{t(form.error)}</p>}
    <div className="preference-actions">
      {(form.status === "loading" || retrying) && <p className="dialog-note" role="status">{t(labels.loading)}</p>}
      {form.saved && <p className="settings-saved" role="status">{t(labels.saved)}</p>}
      {/* 重新读取与提交分开渲染，避免读取完成后同一次点击触发提交 */}
      {form.status === "failed" || retrying
        ? <button key="retry" type="button" className="secondary-button" disabled={retrying} onClick={form.retry}>
            {t(labels.retry)}
          </button>
        : <button key="save" type="submit" className="primary-button" disabled={!form.canSave}>
            {t(form.saving ? "正在保存…" : labels.save)}
          </button>}
    </div>
  </>;
}

export function ServerPreferenceForms({ connectionForm, monitorForm }: ServerPreferences) {
  const t = useLocaleText();
  const { defaultConnectTimeoutSecs, defaultAutoReconnect } = connectionForm.draft;
  return <>
    <form className="monitor-preferences-content settings-preferences-group" onSubmit={connectionForm.submit}>
      <h3>{t("新建连接")}</h3>
      <label className="setting-row">
        <span>{t("默认连接超时")}</span>
        <div className="setting-number-input">
          <input aria-label={t("默认连接超时")} type="number" min="1" max="120" step="1"
            value={Number.isNaN(defaultConnectTimeoutSecs) ? "" : defaultConnectTimeoutSecs}
            disabled={!connectionForm.ready}
            onChange={(event) => connectionForm.update({ defaultConnectTimeoutSecs: event.target.valueAsNumber })} />
          <b>{t("秒")}</b>
        </div>
      </label>
      <label className="setting-row settings-toggle-row">
        <span>{t("默认启用断线自动重连")}</span>
        <span className="settings-switch-control">
          <input className="settings-switch-input" type="checkbox" aria-label={t("新建连接默认启用断线自动重连")}
            checked={defaultAutoReconnect} disabled={!connectionForm.ready}
            onChange={(event) => connectionForm.update({ defaultAutoReconnect: event.target.checked })} />
          <span className="settings-switch" aria-hidden="true"><span /></span>
        </span>
      </label>
      <PreferenceActions form={connectionForm} labels={{
        loading: "正在读取连接默认设置…", retry: "重新读取连接默认设置",
        save: "保存默认值", saved: "连接默认设置已保存到本机",
      }} />
    </form>
    <form className="monitor-preferences-content settings-preferences-group" onSubmit={monitorForm.submit}>
      <h3>{t("服务器监控")}</h3>
      <label className="setting-row">
        <span>{t("刷新间隔")}</span>
        <select aria-label={t("监控刷新间隔")} value={monitorForm.draft.refreshIntervalSecs} disabled={!monitorForm.ready}
          onChange={(event) => monitorForm.update({ refreshIntervalSecs: Number(event.target.value) })}>
          {monitorIntervals.map((seconds) => <option key={seconds} value={seconds}>{seconds} {t("秒")}</option>)}
        </select>
      </label>
      <label className="setting-row">
        <span>{t("趋势保留时间")}</span>
        <select aria-label={t("趋势保留时间")} value={monitorForm.draft.historyRetentionDays} disabled={!monitorForm.ready}
          onChange={(event) => monitorForm.update({ historyRetentionDays: Number(event.target.value) })}>
          {monitorRetentionDays.map((days) => <option key={days} value={days}>{days === 1 ? t("1 天") : `${days} ${t("天")}`}</option>)}
        </select>
      </label>
      <div className="monitor-threshold-grid">
        {thresholds.map(({ key, label, input }) => <label key={key}>
          <span>{t(label)}</span>
          <div>
            <input aria-label={t(input)} type="number" min="1" max="100" step="1"
              value={Number.isNaN(monitorForm.draft[key]) ? "" : monitorForm.draft[key]}
              disabled={!monitorForm.ready}
              onChange={(event) => monitorForm.update({ [key]: event.target.valueAsNumber })} />
            <b>%</b>
          </div>
        </label>)}
      </div>
      {!isTauri() && <p className="dialog-note">{t("请在 LiteShell 桌面应用中保存监控设置。")}</p>}
      <PreferenceActions form={monitorForm} labels={{
        loading: "正在读取已保存的监控设置…", retry: "重新读取监控设置",
        save: "保存监控设置", saved: "监控设置已保存到本机",
      }} />
    </form>
  </>;
}
