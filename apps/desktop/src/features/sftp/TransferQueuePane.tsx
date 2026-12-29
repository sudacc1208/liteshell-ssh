import { CircleCheck, CircleX, Copy, Download, LoaderCircle, Pause, Play, RotateCcw, Upload, X } from "lucide-react";
import { useRef, type MouseEvent } from "react";
import { transferErrorText } from "./transferNotices";
import { formatLocalPathForDisplay } from "./localPath";
import { canCancelFileTransfer, canPauseFileTransfer, canRetryFileTransfer, fileTransferProgress, isFinishedFileTransfer, isSavedFileResume, type QueuedFileTransfer, type FileTransferStatus } from "./transferTypes";
import { useLocaleText } from "../../lib/localization";

const transferStatusLabels: Record<FileTransferStatus, string> = {
  queued: "等待中",
  running: "传输中",
  pausing: "正在暂停…",
  paused: "已暂停",
  cancelling: "正在取消…",
  completed: "已完成",
  cancelled: "已取消",
  failed: "失败",
};

const fileNameTailLength = 16;
const fileNameSegmenter = new Intl.Segmenter();

function splitFileName(fileName: string): [string, string] {
  if (fileName.length <= fileNameTailLength) return [fileName, ""];
  const tailStart = fileNameSegmenter.segment(fileName).containing(fileName.length - fileNameTailLength)?.index;
  return tailStart ? [fileName.slice(0, tailStart), fileName.slice(tailStart)] : [fileName, ""];
}

export function TransferQueuePane({ items, connected, onPause, onCancel, onRetry, onClearFinished }: {
  items: QueuedFileTransfer[];
  connected: boolean;
  onPause: (id: string) => void;
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onClearFinished: () => void;
}) {
  const t = useLocaleText();
  const queueRef = useRef<HTMLDivElement>(null);
  const hasFinishedItems = items.some((item) => isFinishedFileTransfer(item.status));
  const cancellableItems = items.filter((item) => canCancelFileTransfer(item.status));
  const preserveActionFocus = (event: MouseEvent<HTMLButtonElement>) => {
    if (document.activeElement !== event.currentTarget) return;
    const row = event.currentTarget.closest<HTMLElement>(".transfer-queue-item");
    (row ?? queueRef.current)?.focus({ preventScroll: true });
  };

  if (items.length === 0) {
    return <div ref={queueRef} className="transfer-queue-empty" role="status" tabIndex={-1}><Upload size={25} aria-hidden="true" /><strong>{t("暂无文件传输")}</strong><span>{t("在本地或远程文件列表中选择文件后开始传输")}</span></div>;
  }

  return (
    <div ref={queueRef} className="transfer-queue-pane" role="region" aria-label={t("文件传输")} tabIndex={-1}>
      <div className="transfer-queue-heading">
        <strong>{t("文件传输")}</strong>
        <div className="transfer-queue-heading-actions">
          <span>{items.length} {t("项")}</span>
          {cancellableItems.length > 0 && <button type="button" className="danger-button transfer-clear-button transfer-cancel-all-button" onClick={(event) => {
            preserveActionFocus(event);
            cancellableItems.forEach((item) => onCancel(item.id));
          }}>{t("取消未完成")}</button>}
          {hasFinishedItems && <button type="button" className="secondary-button transfer-clear-button" onClick={(event) => {
            preserveActionFocus(event);
            onClearFinished();
          }}>{t("清除已结束")}</button>}
        </div>
      </div>
      <div className="transfer-queue-list">
        {items.slice().reverse().map((item) => {
          const progress = fileTransferProgress(item);
          const hasDeterminateProgress = (item.totalBytes !== null && item.totalBytes > 0) || item.status === "completed";
          const isActive = item.status === "running" || item.status === "pausing" || item.status === "cancelling";
          const hasIndeterminateProgress = isActive && item.totalBytes === null;
          const confirming = item.status === "running" && item.totalBytes !== null && item.transferredBytes >= item.totalBytes;
          const transferSpeed = item.status === "running" && !confirming && item.speedBytesPerSecond && item.speedBytesPerSecond > 0
            ? item.speedBytesPerSecond
            : null;
          const remainingSeconds = transferSpeed && item.totalBytes !== null
            ? Math.max(0, Math.ceil((item.totalBytes - item.transferredBytes) / transferSpeed))
            : null;
          const retryable = canRetryFileTransfer(item.status, item.retryable);
          const paused = item.status === "paused";
          const saveWarning = paused && !isSavedFileResume(item) ? "保存断点失败，当前只能在本次运行中继续传输。" : "";
          const interrupted = paused && !saveWarning && item.interrupted;
          const localPath = paused && item.request.localPath ? formatLocalPathForDisplay(item.request.localPath) : undefined;
          const paths = localPath
            ? item.direction === "upload" ? `${localPath} → ${item.request.remotePath}` : `${item.request.remotePath} → ${localPath}`
            : undefined;
          const errorText = transferErrorText(item.error, paused);
          const retryLabel = paused ? t("继续传输") : t("重试");
          const cancelLabel = paused ? t("放弃续传") : t("取消");
          let statusLabel = interrupted ? "待续传" : transferStatusLabels[item.status];
          if (retryable && !connected) statusLabel = paused ? "重连后继续" : "重连后重试";
          if (item.status === "running" && item.waitingForData) statusLabel = "等待响应";
          if (item.status === "running" && item.verifying) statusLabel = "正在校验断点";
          if (confirming) statusLabel = "正在确认结果";
          const displayedTransferredBytes = item.status === "completed" ? item.totalBytes ?? item.transferredBytes : item.transferredBytes;
          const [fileNameLead, fileNameTail] = splitFileName(item.fileName);
          return (
            <article className="transfer-queue-item" key={item.id} tabIndex={-1} aria-label={item.fileName}>
              <div className="transfer-queue-item-heading">
                {item.direction === "upload" ? <Upload className="transfer-direction-icon upload" size={17} /> : item.direction === "download" ? <Download className="transfer-direction-icon download" size={17} /> : <Copy className="transfer-direction-icon remote-copy" size={17} />}
                <div className="transfer-queue-copy">
                  <strong title={item.fileName}>
                    <span className="transfer-file-name-lead">{fileNameLead}</span>
                    {fileNameTail && <span className="transfer-file-name-tail">{fileNameTail}</span>}
                  </strong>
                  <span title={paths}>{item.hostName} · {item.direction === "upload" ? t("上传到服务器") : item.direction === "download" ? t("下载到本机") : t("远程复制")}{paths && ` · ${paths}`}</span>
                </div>
                <span className={`transfer-queue-status ${item.status}`}>
                  {isActive ? <LoaderCircle size={15} className="loading-icon-bounce" />
                    : item.status === "completed" ? <CircleCheck size={15} />
                      : item.status === "failed" || item.status === "cancelled" ? <CircleX size={15} /> : null}
                  {t(statusLabel)}
                </span>
                <div className="transfer-queue-actions">
                  {canPauseFileTransfer(item) && <button type="button" className="icon-button transfer-cancel-button" aria-label={`${t("暂停传输")} ${item.fileName}`} data-tooltip={t("暂停传输")} onClick={(event) => {
                    preserveActionFocus(event);
                    onPause(item.id);
                  }}><Pause size={16} /></button>}
                  {retryable && <button type="button" className="icon-button transfer-cancel-button" disabled={!connected} aria-label={`${retryLabel} ${item.fileName}`} data-tooltip={connected ? retryLabel : t(statusLabel)} onClick={(event) => {
                    preserveActionFocus(event);
                    onRetry(item.id);
                  }}>{paused ? <Play size={16} /> : <RotateCcw size={16} />}</button>}
                  {canCancelFileTransfer(item.status) && <button type="button" className="icon-button transfer-cancel-button" aria-label={`${cancelLabel} ${item.fileName}`} data-tooltip={cancelLabel} onClick={(event) => {
                    preserveActionFocus(event);
                    onCancel(item.id);
                  }}><X size={16} /></button>}
                </div>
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
                <span>{formatTransferSize(displayedTransferredBytes, item.totalBytes, t)}</span>
                {transferSpeed !== null && <span className="transfer-queue-rate">{t("速度")} {formatSize(transferSpeed)}/s{remainingSeconds === null ? "" : ` · ${t("剩余")} ${formatDuration(remainingSeconds)}`}</span>}
                {paused && !saveWarning && !item.error && <span className="transfer-queue-hint">{t(interrupted
                  ? "上次传输中断，已恢复到最近的保存点。请手动继续。"
                  : "进度已保存，重新打开此连接后可继续。")}</span>}
                {saveWarning && <span className="transfer-queue-error" role="alert">{t(saveWarning)}</span>}
                {item.error && item.error !== saveWarning && <span className={paused && errorText !== item.error ? "transfer-queue-hint" : "transfer-queue-error"} role="alert" title={item.error}>{t(errorText)}</span>}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

function formatTransferSize(transferred: number, total: number | null, t: (text: string) => string): string {
  const done = formatSize(transferred);
  if (total === null) return done;
  const size = formatSize(total);
  // 接近完成时两边的大小可能舍入成同一数值，此时直接显示剩余量
  if (transferred < total && done === size) return `${size} · ${t("剩余")} ${formatSize(total - transferred)}`;
  return `${done} / ${size}`;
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
