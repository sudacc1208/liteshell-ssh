import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { FileInput, LoaderCircle, Search, Server, X } from "lucide-react";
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
  onUseHost: (host: OpenSshConfigHost) => void;
};

const maximumConfigBytes = 1024 * 1024;

/** 选择并预览 OpenSSH 配置中的服务器条目 */
export function SshConfigImportDialog({ open, connections, importedAliases, importedConnections, onOpenChange, onUseHost }: Props) {
  const t = useLocaleText();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chooseButtonRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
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
      chooseButtonRef.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog?.open || reading) return;
    // 添加完成后先等浏览器释放已禁用按钮的焦点，保留用户主动选中的控件
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (dialog.open && (focused === document.body || (dialog.contains(focused) && focused?.matches(":disabled")))) {
        (searchRef.current ?? chooseButtonRef.current)?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [reading, importedAliases]);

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
    setFileName("");
    setParseResult(null);
    setSearch("");
    if (file.size > maximumConfigBytes) {
      setError("SSH 配置文件不能超过 1 MiB");
      return;
    }

    setReading(true);
    setError("");
    try {
      const result = parseOpenSshConfig(await file.text());
      setFileName(file.name);
      setParseResult(result);
      if (result.hosts.length === 0) setError("没有找到可导入的显式 Host 条目");
    } catch {
      setError("无法读取 SSH 配置文件");
    } finally {
      setReading(false);
    }
  };

  const findExistingHost = (host: OpenSshConfigHost): ConnectionReference | null => existingConnections.find((connection) =>
    connection.name.toLowerCase() === host.alias.toLowerCase()
    && connection.hostname.toLowerCase() === host.hostname.toLowerCase()
    && connection.port === host.port
    && connection.username.toLowerCase() === host.username.toLowerCase()
    && connection.jumpHostId === null) ?? null;

  const count = parseResult?.hosts.length ?? 0;
  const clearSearch = () => {
    setSearch("");
    searchRef.current?.focus();
  };

  return <dialog ref={dialogRef} className="connection-dialog ssh-config-import-dialog" aria-labelledby="ssh-config-import-title"
    onClose={() => { if (open) onOpenChange(false); }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
        onOpenChange(false);
      }
    }}>
    <div className="dialog-heading"><h2 id="ssh-config-import-title"><FileInput size={18} aria-hidden="true" />{t("导入 OpenSSH 配置")}</h2><button type="button" className="icon-button" aria-label={t("关闭")} onClick={() => onOpenChange(false)}><X size={17} /></button></div>
    <p className="ssh-config-import-note">{t("导入 Host、HostName、User、Port 和 IdentityFile；密码、私钥内容和主机指纹不会导入。IdentityFile 仅用于预选私钥认证。")}</p>
    <div className="ssh-config-import-toolbar">
      <input ref={fileInputRef} className="ssh-config-import-file-input" type="file" aria-label={t("选择 OpenSSH 配置文件")} onChange={(event) => void readConfigFile(event)} />
      <button ref={chooseButtonRef} type="button" className={fileName ? "secondary-button" : "primary-button"}
        disabled={reading} onClick={() => fileInputRef.current?.click()}>
        {reading ? <LoaderCircle className="loading-icon-bounce" size={15} aria-hidden="true" /> : <FileInput size={15} aria-hidden="true" />}
        {reading ? t("正在读取…") : t("选择配置文件")}
      </button>
      {fileName && <span className="ssh-config-import-filename" title={fileName}>{fileName}</span>}
      {count > 0 && <span className="ssh-config-import-count" role="status">
        {t(search.trim() ? "{visible} / {count} 项配置" : "{count} 项配置")
          .replace("{visible}", String(visibleHosts.length)).replace("{count}", String(count))}
      </span>}
    </div>
    {count > 1 && <div className="ssh-config-import-search">
      <Search size={15} aria-hidden="true" />
      <input ref={searchRef} aria-label={t("搜索导入条目")} placeholder={t("搜索名称或主机地址")} value={search}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && search && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            clearSearch();
          }
        }} />
      {search && <button type="button" className="icon-button" aria-label={t("清除搜索")} onClick={clearSearch}>
        <X size={14} aria-hidden="true" />
      </button>}
    </div>}
    {parseResult && <div className="ssh-config-import-notices">
      {(parseResult.hasInclude || parseResult.hasMatch || parseResult.hasProxyCommand) && <p>{t("Include、Match 和 ProxyCommand 不会执行；对应配置需手动确认。")}</p>}
      {parseResult.skippedCount > 0 && <p>{t("有 {count} 条配置因格式或端口无效而跳过。").replace("{count}", String(parseResult.skippedCount))}</p>}
    </div>}
    {error && <p className="form-error" role="alert">{t(error)}</p>}
    {count > 0 && <div className={`ssh-config-import-results${count > 3 ? " many" : ""}`}>
      {visibleHosts.length === 0 ? <p className="ssh-config-import-empty">{t("没有匹配的配置条目")}</p> :
        <div className="ssh-config-import-list" role="list" aria-label={t("可导入的服务器")}>
          {visibleHosts.map((host) => {
            const imported = importedAliases.some((alias) => alias.toLowerCase() === host.alias.toLowerCase());
            const existing = findExistingHost(host);
            const hasProxyJump = Boolean(host.proxyJumpAlias || host.unsupportedProxyJump);
            const unsupportedProxy = hasProxyJump || host.proxyCommandUnsupported;
            const blocked = imported || Boolean(existing) || host.requiresManualReview || unsupportedProxy;
            const buttonLabel = imported ? "已导入" : existing ? "已存在" : unsupportedProxy ? "暂不支持" : host.requiresManualReview ? "需手动检查" : "添加";
            return <article className="ssh-config-import-item" key={host.alias.toLowerCase()} role="listitem">
              <div className="ssh-config-import-item-icon"><Server size={16} aria-hidden="true" /></div>
              <div className="ssh-config-import-item-details">
                <strong title={host.alias}>{host.alias}</strong>
                <span>{host.username ? `${host.username}@` : ""}{host.hostname}:{host.port}</span>
                {hasProxyJump && <small>{t("包含 ProxyJump 的条目暂不支持导入")}</small>}
                {host.proxyCommandUnsupported && <small>{t("此条目使用 ProxyCommand，当前不支持导入")}</small>}
                {host.requiresManualReview && <small>{t("主机名包含未支持的变量，请手动新建")}</small>}
                {host.usesIdentityFile && <small>{t("检测到 IdentityFile，保存时需重新选择私钥")}</small>}
              </div>
              <button type="button" className="secondary-button ssh-config-import-add" disabled={blocked} onClick={() => onUseHost(host)}>{t(buttonLabel)}</button>
            </article>;
          })}
        </div>}
    </div>}
    <div className="dialog-actions">
      <button type="button" className="secondary-button" onClick={() => onOpenChange(false)}>{t("关闭")}</button>
    </div>
  </dialog>;
}
