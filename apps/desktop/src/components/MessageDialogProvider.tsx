import { useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocaleText } from "../lib/localization";
import { MessageDialogContext, useMessageDialogs } from "./messageDialogContext";
import {
  getPromptInitialValue,
  MessageDialogQueue,
  type MessageDialogRequest,
} from "./messageDialogQueue";

/** 为当前 WebView 提供隔离的消息弹窗队列 */
export function MessageDialogProvider({ children }: { children: ReactNode }) {
  const [queue] = useState(() => new MessageDialogQueue());

  return (
    <MessageDialogContext.Provider value={queue}>
      {children}
    </MessageDialogContext.Provider>
  );
}

/** 在当前主题容器中显示队列里的消息弹窗 */
export function MessageDialogHost() {
  const queue = useMessageDialogs();
  const { active } = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  const themeRoot = active && typeof document !== "undefined"
    ? document.querySelector<HTMLElement>(".app-shell, .remote-text-editor-window")
    : null;

  if (!active || !themeRoot) return null;
  return createPortal(<MessageDialogCard key={active.id} queue={queue} request={active} />, themeRoot);
}

function MessageDialogCard({ queue, request }: { queue: MessageDialogQueue; request: MessageDialogRequest }) {
  const t = useLocaleText();
  const [promptValue, setPromptValue] = useState(() => getPromptInitialValue(request));
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const submitRef = useRef<HTMLButtonElement | null>(null);
  const requestKind = request.type === "prompt" ? undefined : request.kind;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    if (request.type === "prompt") inputRef.current?.focus();
    else if (request.type === "confirm" && requestKind === "warning") cancelRef.current?.focus();
    else submitRef.current?.focus();
    return () => { if (dialog.open) dialog.close(); };
  }, [request.id, request.type, requestKind]);

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (request.type === "confirm") queue.confirmActive();
    else if (request.type === "prompt") queue.submitPrompt(promptValue);
    else queue.dismissActive();
  };

  const isWarning = request.type !== "prompt" && request.kind === "warning";
  const isError = request.type !== "prompt" && request.kind === "error";
  const alertDialog = request.type === "alert" || isWarning || isError;
  const requestType = request.type;

  return (
    <dialog
      ref={dialogRef}
      className={`app-message-dialog app-message-dialog--${requestType}${isWarning ? " is-warning" : ""}${isError ? " is-error" : ""}`}
      role={alertDialog ? "alertdialog" : "dialog"}
      aria-modal="true"
      aria-labelledby={`message-dialog-title-${request.id}`}
      onCancel={(event) => { event.preventDefault(); queue.dismissActive(); }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) queue.dismissActive();
      }}
    >
      <div className="dialog-heading"><h2 id={`message-dialog-title-${request.id}`}>{request.title}</h2></div>
      {request.type !== "prompt" && <p className="app-message-dialog-message">{request.message}</p>}
      <form className="app-message-dialog-form" onSubmit={handleSubmit}>
        {request.type === "prompt" && <label className="app-message-dialog-prompt-field">
          <span>{request.message}</span>
          <input
            ref={inputRef}
            className="app-message-dialog-input"
            value={promptValue}
            onChange={(event) => setPromptValue(event.target.value)}
          />
        </label>}
        <div className="dialog-actions app-message-dialog-actions">
          {request.type !== "alert" && <button ref={cancelRef} className="secondary-button" type="button" onClick={() => queue.dismissActive()}>{t("取消")}</button>}
          <button ref={submitRef} className={isWarning ? "danger-button" : "primary-button"} type="submit">{t("确定")}</button>
        </div>
      </form>
    </dialog>
  );
}
