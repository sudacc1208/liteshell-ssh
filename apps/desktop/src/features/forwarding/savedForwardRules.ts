import { useCallback, useRef, useState } from "react";

export type PortForwardDraft = {
  connectionId: string;
} & (
  | { mode: "local"; localPort: number; remoteHost: string; remotePort: number }
  | { mode: "dynamic_socks"; localPort: number }
  | { mode: "remote"; remoteBindAddress: string; remotePort: number; localHost: string; localPort: number }
);

export type SavedPortForwardRule = {
  id: string;
  connectionName: string;
  request: PortForwardDraft;
};

const savedForwardRulesStorageKey = "termarc.saved-port-forward-rules.v1";
const maxSavedForwardRules = 100;

/** 所有会话共享常用规则，从最近成功保存的列表继续修改 */
export function useSavedForwardRules() {
  const [savedRules, setSavedRules] = useState(readSavedForwardRules);
  const latestRules = useRef(savedRules);

  const persist = useCallback((rules: SavedPortForwardRule[]) => {
    localStorage.setItem(savedForwardRulesStorageKey, JSON.stringify(rules));
    latestRules.current = rules;
    setSavedRules(rules);
  }, []);

  const saveRule = useCallback((request: PortForwardDraft, connectionName: string) => {
    const rules = latestRules.current;
    const existing = rules.find((rule) => JSON.stringify(rule.request) === JSON.stringify(request));
    const next = existing
      ? rules.map((rule) => rule.id === existing.id ? { ...rule, connectionName } : rule)
      : [...rules, { id: crypto.randomUUID(), connectionName, request }].slice(-maxSavedForwardRules);
    persist(next);
  }, [persist]);

  const removeRule = useCallback((ruleId: string) => {
    persist(latestRules.current.filter((rule) => rule.id !== ruleId));
  }, [persist]);

  return { savedRules, saveRule, removeRule };
}

function readSavedForwardRules(): SavedPortForwardRule[] {
  try {
    const stored = localStorage.getItem(savedForwardRulesStorageKey);
    if (!stored) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) return [];
    const rules = new Map<string, SavedPortForwardRule>();
    for (const value of parsed) {
      if (isSavedForwardRule(value)) rules.set(value.id, value);
    }
    return [...rules.values()].slice(-maxSavedForwardRules);
  } catch {
    return [];
  }
}

function isSavedForwardRule(value: unknown): value is SavedPortForwardRule {
  if (!isRecord(value)) return false;
  return isSafeForwardText(value.id, 128)
    && isSafeForwardText(value.connectionName, 200)
    && isPortForwardDraft(value.request);
}

export function isPortForwardDraft(value: unknown): value is PortForwardDraft {
  if (!isRecord(value) || !isSafeForwardText(value.connectionId, 128)) return false;
  if (value.mode === "local") {
    return isForwardPort(value.localPort, true)
      && isSafeForwardText(value.remoteHost, 253)
      && isForwardPort(value.remotePort, false);
  }
  if (value.mode === "dynamic_socks") return isForwardPort(value.localPort, true);
  if (value.mode === "remote") {
    return (value.remoteBindAddress === "127.0.0.1" || value.remoteBindAddress === "0.0.0.0")
      && isForwardPort(value.remotePort, true)
      && isSafeForwardText(value.localHost, 253)
      && isForwardPort(value.localPort, false);
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSafeForwardText(value: unknown, maxLength: number): value is string {
  return typeof value === "string"
    && value.trim().length > 0
    && value.length <= maxLength
    && ![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

export function isForwardPort(value: unknown, allowAutomatic: boolean): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= (allowAutomatic ? 0 : 1)
    && value <= 65535;
}
