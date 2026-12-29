import type { Connection, SessionStatus } from "../connections/connection";
import type { TerminalDirectory } from "./terminalDirectory";

export type TerminalSessionEntry = {
  clientKey: string;
  host: Connection;
  label: string;
  attempt: number;
  sessionId: string;
  status: SessionStatus;
  hasRunningTask: boolean;
  directory: TerminalDirectory | null;
  message: string;
};
