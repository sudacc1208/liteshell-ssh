import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { FileInput, Search, Server, X } from "lucide-react";
import { useLocaleText } from "../../lib/localization";
import { parseOpenSshConfig, type OpenSshConfigHost, type OpenSshConfigParseResult } from "./openSshConfig";

type ConnectionReference = { id: string; name: string; hostname: string; port: number; username: string; jumpHostId: string | null };
type ImportedConnectionReference = { alias: string; connection: ConnectionReference };
type Props = {
  open: boolean;
  connections: ConnectionReference[];
  importedAliases: string[];
  importedConnections: ImportedConnectionReference[];
  onOpenChange: (open: boolean) => void;
  onUseHost: (host: OpenSshConfigHost, jumpHostId: string | null) => void;
};

const maximumConfigBytes = 1024 * 1024;

/** 选择并预览 OpenSSH 配置中的服务器条目 */
export function SshConfigImportDialog({ open, connections, importedAliases, importedConnections, onOpenChange, onUseHost }: Props) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [parseResult, setParseResult] = useState<OpenSshConfigParseResult | null>(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [reading, setReading] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => dialog.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const existingConnections = useMemo(() => {
    const byId = new Map<string, ConnectionReference>();
    [...connections, ...importedConnections.map((item) => item.connection)].forEach((connection) => byId.set(connection.id, connection));
    return [...byId.values()];
  }, [connections, importedConnections]);

  const visibleHosts = useMemo(() => {
    const needle = search.trim().toLowerCase();
    const hosts = parseResult?.hosts ?? [];
    return needle
      ? hosts.filter((host) => `${host.alias} ${host.username} ${host.hostname} ${host.port}`.toLowerCase().includes(needle))
      : hosts;
  }, [parseResult, search]);

  const readConfigFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > maximumConfigBytes) {
      setError("SSH 配置文件不能超过 1 MiB");
      setParseResult(null);
      setFileName("");
      return;
    }

    setReading(true);
    setError("");
    setSearch("");
    try {
      const result = parseOpenSshConfig(await file.text());
      setFileName(file.name);
      setParseResult(result);
      if (result.hosts.length === 0) setError("没有找到可导入的显式 Host 条目");
    } catch {
      setFileName("");
      setParseResult(null);
      setError("无法读取 SSH 配置文件");
    } finally {
      setReading(false);
    }
  };

  const resolveJumpHost = (alias: string | null): ConnectionReference | null => {
    if (!alias) return null;
    const importedMatch = importedConnections.find((item) => item.alias.toLowerCase() === alias.toLowerCase());
    if (importedMatch) return importedMatch.connection;
    const candidates = existingConnections.filter((connection) => connection.name.toLowerCase() === alias.toLowerCase());
    if (candidates.length === 1) return candidates[0] ?? null;
    if (candidates.length > 1) return null;
    const hostnameMatches = existingConnections.filter((connection) => connection.hostname.toLowerCase() === alias.toLowerCase());
    return hostnameMatches.length === 1 ? hostnameMatches[0] ?? null : null;
  };

  const findExistingHost = (host: OpenSshConfigHost, jumpHostId: string | null): ConnectionReference | null => existingConnections.find((connection) =>
    connection.name.toLowerCase() === host.alias.toLowerCase()
    && connection.hostname.toLowerCase() === host.hostname.toLowerCase()
    && connection.port === host.port
    && connection.username.toLowerCase() === host.username.toLowerCase()
    && connection.jumpHostId === jumpHostId) ?? null;

  return <dialog ref={dialogRef} className="connection-dialog ssh-config-import-dialog" aria-labelledby="ssh-config-import-title" onClose={() => { if (open) onOpenChange(false); }} onClick={(event) => { if (event.target === event.currentTarget) onOpenChange(false); }}>
    <div className="dialog-heading"><h2 id="ssh-config-import-title">{t("导入 OpenSSH 配置")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={() => onOpenChange(false)}><X size={17} /></button></div>
    <p className="ssh-config-import-note">{t("导入 Host、HostName、User、Port 和单个 ProxyJump 主机别名；密码、私钥内容和主机指纹不会导入。IdentityFile 仅用于预选私钥认证。")}</p>
    <div className="ssh-config-import-toolbar">
      <input ref={fileInputRef} className="ssh-config-import-file-input" type="file" aria-label={t("选择 OpenSSH 配置文件")} onChange={(event) => void readConfigFile(event)} />
      <button type="button" className="secondary-button" disabled={reading} onClick={() => fileInputRef.current?.click()}><FileInput size={15} aria-hidden="true" />{reading ? t("正在读取…") : t("选择配置文件")}</button>
      {fileName && <span className="ssh-config-import-filename" title={fileName}>{fileName}</span>}
    </div>
    {parseResult && parseResult.hosts.length > 10 && <label className="ssh-config-import-search"><Search size={15} aria-hidden="true" /><input aria-label={t("搜索导入条目")} placeholder={t("搜索名称或主机地址")} value={search} onChange={(event) => setSearch(event.target.value)} /></label>}
    {parseResult && <div className="ssh-config-import-notices">
      {(parseResult.hasInclude || parseResult.hasMatch || parseResult.hasProxyCommand) && <p>{t("Include、Match 和 ProxyCommand 不会执行；对应配置需手动确认。")}</p>}
      {parseResult.skippedCount > 0 && <p>{t("有 {count} 条配置因格式或端口无效而跳过。").replace("{count}", String(parseResult.skippedCount))}</p>}
    </div>}
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {parseResult && visibleHosts.length > 0 && <div className="ssh-config-import-list" role="list" aria-label={t("可导入的服务器")}>
      {visibleHosts.map((host) => {
        const imported = importedAliases.some((alias) => alias.toLowerCase() === host.alias.toLowerCase());
        const jumpHost = resolveJumpHost(host.proxyJumpAlias);
        const existing = findExistingHost(host, jumpHost?.id ?? null);
        const jumpMissing = Boolean(host.proxyJumpAlias && !jumpHost);
        const blocked = imported || Boolean(existing) || host.requiresManualReview || host.unsupportedProxyJump || host.proxyCommandUnsupported || jumpMissing;
        const buttonLabel = imported ? "已导入" : existing ? "已存在" : host.requiresManualReview || host.unsupportedProxyJump || host.proxyCommandUnsupported ? "需手动检查" : jumpMissing ? "先添加跳板机" : "添加";
        return <article className="ssh-config-import-item" key={host.alias.toLowerCase()} role="listitem">
          <div className="ssh-config-import-item-icon"><Server size={16} aria-hidden="true" /></div>
          <div className="ssh-config-import-item-details">
            <strong>{host.alias}</strong>
            <span>{host.username ? `${host.username}@` : ""}{host.hostname}:{host.port}</span>
            {host.proxyJumpAlias && <small>{t("跳板机：")}{host.proxyJumpAlias}{jumpHost ? ` · ${jumpHost.hostname}:${jumpHost.port}` : ""}</small>}
            {host.unsupportedProxyJump && <small>{t("复杂 ProxyJump 不会导入，请手动新建连接")}</small>}
            {host.proxyCommandUnsupported && <small>{t("此条目使用 ProxyCommand，当前不支持导入")}</small>}
            {host.requiresManualReview && <small>{t("主机名包含未支持的变量，请手动新建")}</small>}
            {host.usesIdentityFile && <small>{t("检测到 IdentityFile，保存时需重新选择私钥")}</small>}
          </div>
          <button type="button" className="secondary-button ssh-config-import-add" disabled={blocked} onClick={() => onUseHost(host, jumpHost?.id ?? null)}>{t(buttonLabel)}</button>
        </article>;
      })}
    </div>}
    {parseResult && visibleHosts.length === 0 && !error && <p className="ssh-config-import-empty">{t("没有匹配的配置条目")}</p>}
    <div className="dialog-actions"><span className="statusbar-spacer" /><button type="button" className="secondary-button" onClick={() => onOpenChange(false)}>{t("关闭")}</button></div>
  </dialog>;
}
