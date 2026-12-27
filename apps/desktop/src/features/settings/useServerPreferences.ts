import { useEffect, useState, type FormEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { isValidConnectionTimeout } from "../connections/connection";
import { isValidMonitorPreferences, type MonitorPreferences } from "../monitor/monitorMetrics";

type ConnectionPreferences = {
  defaultConnectTimeoutSecs: number;
  defaultAutoReconnect: boolean;
};

type PreferenceSource<T> = {
  defaults: T;
  load: () => Promise<T>;
  save: (preferences: T) => Promise<T>;
  validate: (preferences: T) => boolean;
  loadError: string;
  saveError: string;
  validationError: string;
};

const connections: PreferenceSource<ConnectionPreferences> = {
  defaults: { defaultConnectTimeoutSecs: 15, defaultAutoReconnect: false },
  load: () => invoke("get_connection_preferences"),
  save: (preferences) => invoke("save_connection_preferences", { preferences }),
  validate: ({ defaultConnectTimeoutSecs }) => isValidConnectionTimeout(defaultConnectTimeoutSecs),
  loadError: "读取连接默认设置失败：",
  saveError: "保存连接默认设置失败：",
  validationError: "默认连接超时需在 1 到 120 秒之间",
};

const monitor: PreferenceSource<MonitorPreferences> = {
  defaults: {
    refreshIntervalSecs: 5, cpuAlertPercent: 85, memoryAlertPercent: 85, diskAlertPercent: 90, historyRetentionDays: 7,
  },
  load: () => invoke("get_monitor_preferences"),
  save: (preferences) => invoke("save_monitor_preferences", { preferences }),
  validate: isValidMonitorPreferences,
  loadError: "读取监控设置失败：",
  saveError: "保存监控设置失败：",
  validationError: "刷新间隔或告警阈值无效，请检查输入",
};

type LoadStatus = "loading" | "ready" | "failed" | "retrying";

// 表单随应用保留，切换标签或关闭设置时不会丢弃未保存的输入
function usePreferenceForm<T extends object>(source: PreferenceSource<T>) {
  const [value, setValue] = useState(source.defaults);
  const [draft, setDraft] = useState(source.defaults);
  const [status, setStatus] = useState<LoadStatus>(() => isTauri() ? "loading" : "ready");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (status !== "loading" && status !== "retrying") return;
    let cancelled = false;
    void source.load().then((preferences) => {
      if (cancelled) return;
      setValue(preferences);
      setDraft(preferences);
      setStatus("ready");
    }).catch((reason: unknown) => {
      if (cancelled) return;
      setError(source.loadError + String(reason));
      setStatus("failed");
    });
    return () => { cancelled = true; };
  }, [source, status]);

  const update = (change: Partial<T>) => {
    setDraft((current) => ({ ...current, ...change }));
    setSaved(false);
    setError("");
  };

  const retry = () => {
    if (status !== "failed") return;
    setError("");
    setStatus("retrying");
  };

  const ready = status === "ready";
  const valid = source.validate(draft);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isTauri() || !ready || saving) return;
    if (!valid) {
      setError(source.validationError);
      return;
    }
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const result = await source.save(draft);
      setValue(result);
      // 仅回填提交时的草稿，保留等待期间的新编辑
      setDraft((current) => current === draft ? result : current);
      setSaved(true);
    } catch (reason) {
      setError(source.saveError + String(reason));
    } finally {
      setSaving(false);
    }
  };

  return {
    value, draft, update, ready, status, saving, retry, submit, error,
    saved: saved && draft === value,
    canSave: isTauri() && ready && !saving && valid,
  };
}

export function useServerPreferences() {
  const connectionForm = usePreferenceForm(connections);
  const monitorForm = usePreferenceForm(monitor);
  return { connectionForm, monitorForm };
}

export type ServerPreferences = ReturnType<typeof useServerPreferences>;
