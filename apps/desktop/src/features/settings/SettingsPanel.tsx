import { Activity, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Info, Server, Settings2, ShieldCheck } from "lucide-react";
import { navigateSettingsList, tabActivation } from "../../lib/keyboard";
import { useLocaleText } from "../../lib/localization";

const settingsPages = {
  preferences: { label: "工作区偏好", icon: Settings2 },
  servers: { label: "连接与监控", icon: Server },
  mcp: { label: "MCP 访问", icon: ShieldCheck },
  "application-info": { label: "应用信息", icon: Info },
} as const;
type SettingsTab = keyof typeof settingsPages;
const settingsTabs = Object.keys(settingsPages) as SettingsTab[];

type Props = {
  sidebar: HTMLElement;
  preferences: ReactNode;
  servers: ReactNode;
  info: ReactNode;
  mcp: ReactNode;
};

// 分类切换只更新设置和侧栏，保留常用表单的滚动位置。MCP 仍在每次进入时重新读取授权
export function SettingsPanel({ sidebar, preferences, servers, info, mcp }: Props) {
  const t = useLocaleText();
  const [tab, setTab] = useState<SettingsTab>("preferences");

  return <>
    {createPortal(<nav className="settings-navigation" aria-label={t("设置")}>
      <h2>{t("设置")}</h2>
      <div className="settings-tabs" onKeyDown={navigateSettingsList}>
        {settingsTabs.map(key => {
          const { label, icon: Icon } = settingsPages[key];
          return <button key={key} type="button" data-section={key} aria-pressed={tab === key}
            aria-controls="settings-panel" aria-label={t(label)} data-tooltip={t(label)} {...tabActivation(() => setTab(key))}>
            <Icon aria-hidden="true" />{t(label)}
          </button>;
        })}
      </div>
    </nav>, sidebar)}
    <section id="settings-panel" className={`settings-page settings-page-${tab}`} role="tabpanel" aria-labelledby="settings-tab" aria-label={t("设置")}>
      <h2 className="settings-title">{t(settingsPages[tab].label)}</h2>
      <Activity mode={tab === "preferences" ? "visible" : "hidden"}>{preferences}</Activity>
      <Activity mode={tab === "servers" ? "visible" : "hidden"}>
        <div className="settings-content settings-preferences-content">{servers}</div>
      </Activity>
      {tab === "application-info" && <div className="settings-content settings-application-info-content">{info}</div>}
      {tab === "mcp" && mcp}
    </section>
  </>;
}
