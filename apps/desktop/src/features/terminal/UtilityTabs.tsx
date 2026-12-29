import { memo, type ReactNode } from "react";
import { ArrowLeftRight, FileText, FolderOpen, Network } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { navigateTabList } from "../../lib/keyboard";

const paneIcons = { 文件: FolderOpen, 传输: ArrowLeftRight, 转发: Network, 日志: FileText };
export type UtilityPane = keyof typeof paneIcons;
const panes = Object.keys(paneIcons) as UtilityPane[];

function utilityTabId(clientKey: string, pane: UtilityPane) {
  return `workspace-tab-${clientKey}-${panes.indexOf(pane)}`;
}

type Props = {
  clientKey: string;
  label: string;
  active: UtilityPane;
  pausedCount: number;
  onSelect: (clientKey: string, pane: UtilityPane) => void;
};

export function UtilityTabs({ children, ...tabs }: Props & { children: ReactNode }) {
  return <>
    <TabButtons {...tabs} />
    <div id={`utility-content-${tabs.clientKey}`} className="utility-content" role="tabpanel"
      aria-labelledby={utilityTabId(tabs.clientKey, tabs.active)}>
      {children}
    </div>
  </>;
}

const TabButtons = memo(function TabButtons({ clientKey, label, active, pausedCount, onSelect }: Props) {
  const t = useLocaleText();
  return <div className="utility-heading">
    <div className="utility-tabs" role="tablist" aria-label={`${label} ${t("工作区面板")}`} onKeyDown={navigateTabList}>
      {panes.map(pane => {
        const Icon = paneIcons[pane];
        const hint = pane === "传输" && pausedCount
          ? t("有 {count} 项传输可手动继续或放弃。").replace("{count}", String(pausedCount))
          : undefined;
        return <button key={pane} type="button" id={utilityTabId(clientKey, pane)} role="tab"
          aria-description={hint} data-tooltip={hint} aria-selected={active === pane}
          aria-controls={`utility-content-${clientKey}`} tabIndex={active === pane ? 0 : -1}
          className={`utility-tab${active === pane ? " active" : ""}`} onClick={() => onSelect(clientKey, pane)}>
          <Icon size={15} aria-hidden="true" />{t(pane)}
          {hint && <span className="utility-count" aria-hidden="true">{pausedCount}</span>}
        </button>;
      })}
    </div>
  </div>;
});
