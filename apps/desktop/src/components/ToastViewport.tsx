import { useEffect, useRef, useState, type CSSProperties, type FocusEvent } from "react";
import { AlertCircle, CircleCheck, X } from "lucide-react";
import { useLocaleText } from "../lib/localization";

export type ToastNoticeInput = {
  kind: "success" | "error";
  title: string;
  message: string;
  durationMs?: number;
};

export type ToastNotice = ToastNoticeInput & { id: number };

type ToastViewportProps = {
  notices: ToastNotice[];
  onDismiss: (id: number) => void;
};

/** 在窗口右上角显示不影响布局的操作结果通知 */
export function ToastViewport({ notices, onDismiss }: ToastViewportProps) {
  const t = useLocaleText();
  if (notices.length === 0) return null;

  return <div className="toast-viewport" role="region" aria-label={t("通知")}>
    {notices.map((notice) => <ToastNoticeCard key={notice.id} notice={notice} onDismiss={onDismiss} />)}
  </div>;
}

function ToastNoticeCard({ notice, onDismiss }: { notice: ToastNotice; onDismiss: (id: number) => void }) {
  const t = useLocaleText();
  const durationMs = notice.durationMs ?? (notice.kind === "error" ? 9000 : 4500);
  const [paused, setPaused] = useState(false);
  const pointerInsideRef = useRef(false);
  const focusInsideRef = useRef(false);
  const timeoutRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const remainingMsRef = useRef(durationMs);

  useEffect(() => {
    startedAtRef.current = Date.now();
    timeoutRef.current = window.setTimeout(() => onDismiss(notice.id), remainingMsRef.current);
    return () => {
      if (timeoutRef.current !== null) window.clearTimeout(timeoutRef.current);
    };
  }, [notice.id, durationMs, onDismiss]);

  const pauseTimer = () => {
    if (timeoutRef.current === null) return;
    window.clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    remainingMsRef.current = Math.max(0, remainingMsRef.current - (Date.now() - startedAtRef.current));
    setPaused(true);
  };

  const resumeTimer = () => {
    if (pointerInsideRef.current || focusInsideRef.current || timeoutRef.current !== null) return;
    startedAtRef.current = Date.now();
    timeoutRef.current = window.setTimeout(() => onDismiss(notice.id), remainingMsRef.current);
    setPaused(false);
  };

  const handleBlur = (event: FocusEvent<HTMLElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    focusInsideRef.current = false;
    resumeTimer();
  };

  const Icon = notice.kind === "error" ? AlertCircle : CircleCheck;
  const progressStyle = {
    "--toast-duration": `${durationMs}ms`,
    "--toast-play-state": paused ? "paused" : "running",
  } as CSSProperties;

  return <section
    className={`toast-notice toast-notice--${notice.kind}`}
    role={notice.kind === "error" ? "alert" : "status"}
    aria-atomic="true"
    onPointerEnter={() => { pointerInsideRef.current = true; pauseTimer(); }}
    onPointerLeave={() => { pointerInsideRef.current = false; resumeTimer(); }}
    onFocusCapture={() => { focusInsideRef.current = true; pauseTimer(); }}
    onBlurCapture={handleBlur}
  >
    <Icon className="toast-notice-icon" size={18} aria-hidden="true" />
    <div className="toast-notice-copy">
      <strong>{notice.title}</strong>
      {notice.message && <p>{notice.message}</p>}
    </div>
    <button type="button" className="toast-notice-dismiss" aria-label={t("关闭通知")} onClick={() => onDismiss(notice.id)}><X size={16} aria-hidden="true" /></button>
    <span className="toast-notice-progress" aria-hidden="true"><span style={progressStyle} /></span>
  </section>;
}
