import { CircleCheck, CircleX, Copy, Download, LoaderCircle, RotateCcw, Upload, X } from "lucide-react";
import { canRetryFileTransfer, isFinishedFileTransfer, type FileTransferQueueItem } from "./transferTypes";
import { useLocaleText } from "../../lib/localization";

export function TransferQueuePane({ items, onCancel, onRetry, onClearFinished }: {
  items: FileTransferQueueItem[];
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onClearFinished: () => void;
}) {
  const t = useLocaleText();
  const hasFinishedItems = items.some((item) => isFinishedFileTransfer(item.status));
  const cancellableItems = items.filter((item) => item.status === "queued" || item.status === "running");
  if (items.length === 0) {
    return <div className="transfer-queue-empty" role="status"><Upload size={25} aria-hidden="true" /><strong>{t("暂无文件传输")}</strong><span>{t("在本地或远程文件列表中选择文件后开始传输")}</span></div>;
  }

  return (
    <div className="transfer-queue-pane">
      <div className="transfer-queue-heading"><strong>{t("文件传输")}</strong><div className="transfer-queue-heading-actions"><span>{items.length} {t("项")}</span>{cancellableItems.length > 0 && <button type="button" className="danger-button transfer-clear-button transfer-cancel-all-button" data-tooltip={t("取消所有未完成传输")} onClick={() => cancellableItems.forEach((item) => onCancel(item.id))}>{t("取消未完成")}</button>}{hasFinishedItems && <button type="button" className="secondary-button transfer-clear-button" onClick={onClearFinished}>{t("清除已结束")}</button>}</div></div>
      <div className="transfer-queue-list">
        {items.slice().reverse().map((item) => {
          const progress = item.totalBytes && item.totalBytes > 0
            ? Math.min(100, item.transferredBytes / item.totalBytes * 100)
            : item.status === "completed" ? 100 : 0;
          const hasDeterminateProgress = (item.totalBytes !== null && item.totalBytes > 0) || item.status === "completed";
          const hasIndeterminateProgress = item.status === "running" && item.totalBytes === null;
          const transferSpeed = item.status === "running" && item.speedBytesPerSecond && item.speedBytesPerSecond > 0
            ? item.speedBytesPerSecond
            : null;
          const remainingSeconds = transferSpeed && item.totalBytes !== null
            ? Math.max(0, Math.ceil((item.totalBytes - item.transferredBytes) / transferSpeed))
            : null;
          const statusLabel = item.status === "queued" ? "等待中"
            : item.status === "running" ? "传输中"
              : item.status === "completed" ? "已完成"
                : item.status === "cancelled" ? "已取消" : "失败";
          return (
            <article className="transfer-queue-item" key={item.id}>
              <div className="transfer-queue-item-heading">
                {item.direction === "upload" ? <Upload className="transfer-direction-icon upload" size={17} /> : item.direction === "download" ? <Download className="transfer-direction-icon download" size={17} /> : <Copy className="transfer-direction-icon remote-copy" size={17} />}
                <div className="transfer-queue-copy"><strong>{item.fileName}</strong><span>{item.hostName} · {item.direction === "upload" ? t("上传到服务器") : item.direction === "download" ? t("下载到本机") : t("远程复制")}</span></div>
                <span className={`transfer-queue-status ${item.status}`}>
                  {item.status === "running" ? <LoaderCircle size={15} className="transfer-spinner" />
                    : item.status === "completed" ? <CircleCheck size={15} />
                      : item.status === "failed" || item.status === "cancelled" ? <CircleX size={15} /> : null}
                  {t(statusLabel)}
                </span>
                {(item.status === "queued" || item.status === "running") && <button type="button" className="icon-button transfer-cancel-button" aria-label={`${t("取消")} ${item.fileName}`} data-tooltip={`${t("取消")} ${item.fileName}`} onClick={() => onCancel(item.id)}><X size={16} /></button>}
                {canRetryFileTransfer(item.status, item.retryable !== false) && <button type="button" className="icon-button transfer-cancel-button" aria-label={`${t("重试")} ${item.fileName}`} data-tooltip={t("重试")} onClick={() => onRetry(item.id)}><RotateCcw size={16} /></button>}
              </div>
              {(hasDeterminateProgress || hasIndeterminateProgress) && <div
                className={`transfer-queue-progress ${item.status}${hasIndeterminateProgress ? " indeterminate" : ""}`}
                role="progressbar"
                aria-label={`${t(statusLabel)} ${item.fileName}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={hasDeterminateProgress ? progress : undefined}
              ><span style={hasDeterminateProgress ? { width: `${progress}%` } : undefined} /></div>}
              <div className="transfer-queue-meta">
                <span>{formatSize(item.transferredBytes)}{item.totalBytes === null ? "" : ` / ${formatSize(item.totalBytes)}`}</span>
                {transferSpeed !== null && <span className="transfer-queue-rate">{t("速度")} {formatSize(transferSpeed)}/s{remainingSeconds === null ? "" : ` · ${t("剩余")} ${formatDuration(remainingSeconds)}`}</span>}
                {item.error && <span className="transfer-queue-error" role="alert">{t(item.error)}</span>}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

function formatSize(size: number): string {
  if (size < 1024) return `${size} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = size;
  let unit = "B";
  for (const nextUnit of units) {
    value /= 1024;
    unit = nextUnit;
    if (value < 1024 || nextUnit === "TB") break;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function formatDuration(seconds: number): string {
  const totalSeconds = Math.max(0, Math.ceil(seconds));
  const minutes = Math.floor(totalSeconds / 60);
  const remainingSeconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}:${String(remainingSeconds).padStart(2, "0")}`;
  const hours = Math.floor(minutes / 60);
  return `${hours}:${String(minutes % 60).padStart(2, "0")}:${String(remainingSeconds).padStart(2, "0")}`;
}
