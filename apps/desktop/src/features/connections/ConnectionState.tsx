import { useLocaleText } from "../../lib/localization";
import type { SessionStatus } from "./connection";

const states = {
  connected: { className: "online", label: "已连接" },
  connecting: { className: "connecting", label: "连接中" },
  disconnected: { className: "offline", label: "已断开" },
};

export function ConnectionState({ status }: { status?: SessionStatus }) {
  const t = useLocaleText();
  if (!status) return null;
  const state = states[status];
  const label = t(state.label);
  return <span className={`state-dot ${state.className}`} role="img" aria-label={label} data-tooltip={label} />;
}
