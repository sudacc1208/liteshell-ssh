import { memo, type ComponentProps, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useLocaleText } from "../../lib/localization";
import type { Connection } from "../connections/connection";
import { ForwardPane } from "../forwarding/ForwardPane";
import type { PortForwardDraft } from "../forwarding/savedForwardRules";
import { SessionFiles } from "../sftp/SessionFiles";
import { SessionLog } from "../terminal/SessionLog";
import { UtilityTabs, type UtilityPane } from "../terminal/UtilityTabs";

type ForwardActions = Pick<ComponentProps<typeof ForwardPane>, "forwards" | "savedRules" | "onSaveRule" | "onRemoveRule"> & {
  start: (request: PortForwardDraft, key: string) => void;
  stop: (id: string, key: string) => void;
};

type Props = ComponentProps<typeof SessionFiles> & {
  host: Connection;
  label: string;
  pane: UtilityPane;
  visible: boolean;
  filesVisited: boolean;
  pausedCount: number;
  transferQueue: ReactNode;
  forwarding: ForwardActions;
  starting: boolean;
  forwardError: string;
  forwardMessage: string;
  logs: ComponentProps<typeof SessionLog>["entries"] | undefined;
  onSelect: ComponentProps<typeof UtilityTabs>["onSelect"];
};

// 切换会话时只更新前后两个面板，保留各自的目录、转发草稿和日志筛选条件
export const SessionTools = memo(function SessionTools({
  label, pane, visible, filesVisited, pausedCount, transferQueue, forwarding, starting,
  forwardError, forwardMessage, logs, onSelect, ...files
}: Props) {
  const t = useLocaleText();
  const { host, session: { clientKey } } = files;
  const showFiles = pane === "文件";
  const showForwards = pane === "转发";
  return <section className="utility-panel" style={{ display: visible ? undefined : "none" }} aria-label={`${label} ${t("会话工具")}`}>
    <UtilityTabs clientKey={clientKey} label={label} active={pane} pausedCount={pausedCount} onSelect={onSelect}>
      <div className="file-manager-split" hidden={!showFiles}>
        {(filesVisited || (visible && showFiles)) && <SessionFiles key={host.id} {...files} />}
      </div>
      <div className="transfer-panel-wrapper" hidden={pane !== "传输"}>{transferQueue}</div>
      <div hidden={!showForwards}>
        <ForwardPane visible={showForwards} host={host} isTauri={isTauri()} starting={starting}
          forwards={showForwards ? forwarding.forwards.filter(item => item.connectionId === host.id) : []}
          savedRules={forwarding.savedRules} onSaveRule={forwarding.onSaveRule} onRemoveRule={forwarding.onRemoveRule}
          error={forwardError} message={forwardMessage}
          onStart={request => forwarding.start(request, clientKey)} onStop={id => forwarding.stop(id, clientKey)} />
      </div>
      <SessionLog hostName={host.name} entries={logs ?? []} visible={pane === "日志"} />
    </UtilityTabs>
  </section>;
});
