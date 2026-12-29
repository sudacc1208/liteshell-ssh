import { memo, type ComponentProps } from "react";
import type { TerminalSessionEntry } from "../terminal/sessionEntry";
import { RemoteDirectoryPane, type RemoteFileClipboard, type SftpHostKeyEvent } from "./RemoteDirectoryPane";
import type { useFileTransfers } from "./useFileTransfers";

type Props = Pick<ComponentProps<typeof RemoteDirectoryPane>,
  "host" | "terminalDirectory" | "appTheme" | "connectionContextVersion" | "reloadKey" | "selectedPaths" | "clipboard" | "onOperation"
> & {
  session: TerminalSessionEntry;
  onSelectPaths: (clientKey: string, paths: string[]) => void;
  onClipboardChange: (clientKey: string, clipboard: RemoteFileClipboard | null) => void;
  onHostKeyRequired: (clientKey: string, result: SftpHostKeyEvent) => void;
  onTransfer: ReturnType<typeof useFileTransfers>["enqueueFileTransfer"];
};

/** 会话切换时保留原目录和选择，只有本会话的输入变化才重绘文件列表 */
export const SessionFiles = memo(function SessionFiles({
  session, onSelectPaths, onClipboardChange, onTransfer, onHostKeyRequired, ...props
}: Props) {
  const { clientKey, sessionId, status } = session;
  const connected = status === "connected";
  return <RemoteDirectoryPane {...props}
    sessionClientKey={clientKey}
    connectionKey={connected ? clientKey : null}
    sessionId={connected ? sessionId : null}
    onSelectEntries={entries => onSelectPaths(clientKey, entries.map(entry => entry.path))}
    onClipboardChange={clipboard => onClipboardChange(clientKey, clipboard)}
    onUpload={request => onTransfer(session, "upload", request)}
    onDownload={request => onTransfer(session, "download", request)}
    onRemoteCopy={request => onTransfer(session, "remote_copy", request)}
    onHostKeyRequired={result => onHostKeyRequired(clientKey, result)}
  />;
});
