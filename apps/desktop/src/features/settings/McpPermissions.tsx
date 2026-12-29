import { memo, useCallback, useState, type ReactNode } from "react";
import { Server } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { changeAccessLevel, changeWriteRoots, type McpAccessDraft, type McpHostDraft } from "./mcpAccessDraft";

const accessDescriptions: Record<number, string> = {
  0: "拒绝这台服务器的所有 MCP 调用。",
  1: "可查看系统信息、监控、进程、服务和监听端口；这些状态查询由 LiteShell 内置，不接收命令文本。",
  2: "在运行状态只读基础上，可浏览目录并读取普通 UTF-8 文本文件。读取范围跟随已保存的 SSH 用户权限。",
  3: "可在下方写入目录内创建文件夹、创建和编辑文本文件；不能删除。",
  4: "包含文件读写，并可请求删除写入目录内的单个文件或空目录；每次都需桌面确认。",
};

type Props = {
  draft: McpAccessDraft;
  disabled: boolean;
  onChange: (update: (current: McpAccessDraft) => McpAccessDraft) => void;
};

export function McpPermissions({ draft, disabled, onChange }: Props) {
  const t = useLocaleText();
  const updateHost = useCallback((next: McpHostDraft) => {
    onChange(current => ({
      ...current,
      hosts: current.hosts.map(item => item.permission.hostId === next.permission.hostId ? next : item),
    }));
  }, [onChange]);

  return <>
    <label className="setting-row settings-toggle-row mcp-global-toggle">
      <span className="mcp-global-label">
        <strong>{t("启用 MCP 访问")}</strong>
        <small>{t("关闭后，外部客户端的所有工具调用都会被拒绝")}</small>
      </span>
      <span className="settings-switch-control">
        <input className="settings-switch-input" type="checkbox" checked={draft.enabled} disabled={disabled}
          onChange={event => {
            const enabled = event.target.checked;
            onChange(current => ({ ...current, enabled }));
          }} />
        <span className="settings-switch" aria-hidden="true"><span /></span>
      </span>
    </label>
    <p className="mcp-permission-note">{t("Level 2 文件读取范围跟随 SSH 用户权限，不需要单独配置目录。Level 3/4 写入和删除仅限写入目录；删除和任意 Shell 命令每次都需桌面审批。上传和下载暂未开放。")}</p>
    <h3 className="mcp-hosts-title">{t("已授权服务器")}</h3>
    <div className="permission-hosts">
      {draft.hosts.length === 0 ? <div className="permission-hosts-empty">
        <Server size={18} aria-hidden="true" />
        <div><strong>{t("还没有保存的服务器连接。")}</strong><span>{t("保存连接后，可在这里设置对应的 MCP 权限。")}</span></div>
      </div> : draft.hosts.map(item => <HostPermission key={item.permission.hostId}
        draft={item} disabled={disabled} onChange={updateHost} />)}
    </div>
  </>;
}

// 授权草稿由上层持有，收起的说明和编辑控件无需参与列表布局
function PermissionDetails({ className, summary, children }: { className: string; summary: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <details className={className} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{summary}</summary>
    {open && children}
  </details>;
}

const HostPermission = memo(function HostPermission({ draft, disabled, onChange }: {
  draft: McpHostDraft;
  disabled: boolean;
  onChange: (next: McpHostDraft) => void;
}) {
  const t = useLocaleText();
  const host = draft.permission;
  const unsupported = host.accessLevel > 4;
  return <div className="mcp-host-card">
    <div className="mcp-host-permission">
      <Server size={15} aria-hidden="true" />
      <span className="mcp-host-copy"><strong>{host.name}</strong><small>{host.username}@{host.hostname}:{host.port}</small></span>
      <label className="mcp-host-access">
        <span>{t("权限")}</span>
        <select aria-label={t("{name} 的 MCP 权限等级").replace("{name}", host.name)}
          aria-describedby={`mcp-access-description-${host.hostId}`} value={host.accessLevel} disabled={disabled}
          onChange={event => onChange(changeAccessLevel(draft, Number(event.target.value)))}>
          <option value={0}>{t("关闭")}</option>
          <option value={1}>{t("运行状态只读")}</option>
          <option value={2}>{t("文件只读")}</option>
          <option value={3}>{t("文件读写")}</option>
          <option value={4}>{t("文件读写和删除")}</option>
          {unsupported && <option value={host.accessLevel} disabled>Level {host.accessLevel}{t("（当前版本已阻止）")}</option>}
        </select>
      </label>
    </div>
    <small id={`mcp-access-description-${host.hostId}`} className="mcp-access-level-description">
      {t(accessDescriptions[host.accessLevel] ?? "当前版本不支持此权限等级。")}
    </small>
    {unsupported && <p className="mcp-policy-warning" role="alert">Level {host.accessLevel} {t("超出当前支持范围，MCP 请求会被拒绝。请选择 Level 0 到 Level 4。")}</p>}
    {host.accessLevel >= 3 && <PermissionDetails className="mcp-host-roots mcp-write-roots" summary={<>{t("写入目录 ·")} {host.writeRoots.length}</>}>
      <textarea aria-label={t("{name} 的 MCP 写入目录").replace("{name}", host.name)}
        rows={2} value={draft.rootsText} disabled={disabled || unsupported}
        autoCapitalize="none" spellCheck={false} onChange={event => onChange(changeWriteRoots(draft, event.target.value))} />
      <small>{t("每行一个 Linux 绝对路径；创建和编辑仅作用于这些目录及其子目录。文件内容最多 64 KiB。")}</small>
      {host.accessLevel === 4 && <small>{t("删除也限于这些目录；仅能删除单个文件、符号链接或空目录，并且每次都要在 LiteShell 桌面确认。")}</small>}
    </PermissionDetails>}
    {host.accessLevel >= 1 && <PermissionDetails className="mcp-host-roots mcp-command-actions" summary={t("内置状态查询 · 3 项")}>
      <p>{t("LiteShell 内置进程、监听端口和运行服务查询，不接收 AI 提供的 Shell 命令。运行服务查询需要服务器使用 systemd。")}</p>
    </PermissionDetails>}
    {host.accessLevel >= 3 && <PermissionDetails className="mcp-host-roots mcp-command-actions" summary={<>{t("任意 Shell 命令 ·")} {host.shellCommandEnabled ? t("已启用桌面审批") : t("已关闭")}</>}>
      <p>{t("这是独立于文件权限的设置。每条命令都要在 LiteShell 桌面逐次批准，审批显示完整命令并在 60 秒后过期。桌面未运行、请求取消或授权发生变化时，命令不会执行。")}</p>
      <label className="mcp-command-action settings-toggle-row">
        <span>{t("允许逐次审批的 Shell 命令")}</span>
        <span className="settings-switch-control">
          <input className="settings-switch-input" type="checkbox"
            aria-label={t("允许 MCP 为 {name} 请求执行 Shell 命令").replace("{name}", host.name)}
            checked={host.shellCommandEnabled} disabled={disabled || unsupported}
            onChange={event => onChange({ ...draft, permission: { ...host, shellCommandEnabled: event.target.checked } })} />
          <span className="settings-switch" aria-hidden="true"><span /></span>
        </span>
      </label>
    </PermissionDetails>}
  </div>;
});
