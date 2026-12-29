type McpCommandActionId = "list_processes" | "list_listening_ports" | "list_services";
type McpHostPermission = {
  hostId: string;
  name: string;
  hostname: string;
  port: number;
  username: string;
  accessLevel: number;
  writeRoots: string[];
  directoryCreateEnabled: boolean;
  fileWriteEnabled: boolean;
  commandActionIds: McpCommandActionId[];
  deleteEnabled: boolean;
  shellCommandEnabled: boolean;
};
export type McpAccessSettings = {
  enabled: boolean;
  hosts: McpHostPermission[];
};

// 输入中的换行和空格只属于编辑器，提交给 Core 的始终是结构化目录列表
export type McpHostDraft = { permission: McpHostPermission; rootsText: string };
export type McpAccessDraft = { enabled: boolean; hosts: McpHostDraft[] };

export function createAccessDraft(settings: McpAccessSettings): McpAccessDraft {
  return {
    enabled: settings.enabled,
    hosts: settings.hosts.map(permission => ({ permission, rootsText: permission.writeRoots.join("\n") })),
  };
}

export function accessSettingsFromDraft(draft: McpAccessDraft): McpAccessSettings {
  return { enabled: draft.enabled, hosts: draft.hosts.map(host => host.permission) };
}

function fileOptions(accessLevel: number, writeRoots: string[]) {
  const writable = accessLevel >= 3 && writeRoots.length > 0;
  return {
    writeRoots,
    directoryCreateEnabled: writable,
    fileWriteEnabled: writable,
    deleteEnabled: accessLevel === 4 && writable,
  };
}

export function changeWriteRoots({ permission }: McpHostDraft, rootsText: string): McpHostDraft {
  const writeRoots = rootsText.split(/\r?\n/).map(root => root.trim()).filter(Boolean);
  return { rootsText, permission: { ...permission, ...fileOptions(permission.accessLevel, writeRoots) } };
}

export function changeAccessLevel(draft: McpHostDraft, accessLevel: number): McpHostDraft {
  const { permission } = draft;
  return {
    rootsText: accessLevel >= 3 ? draft.rootsText : "",
    permission: {
      ...permission,
      accessLevel,
      ...fileOptions(accessLevel, accessLevel >= 3 ? permission.writeRoots : []),
      commandActionIds: accessLevel >= 1 ? ["list_processes", "list_listening_ports", "list_services"] : [],
      shellCommandEnabled: accessLevel >= 3 && permission.shellCommandEnabled,
    },
  };
}
