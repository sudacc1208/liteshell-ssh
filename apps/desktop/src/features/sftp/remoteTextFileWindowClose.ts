import type { UnlistenFn } from "@tauri-apps/api/event";
import type { CloseRequestedEvent, Window } from "@tauri-apps/api/window";

export type RemoteTextFileWindowCloseState = {
  isEditing: boolean;
  content: string;
  originalContents: string;
  isSaving: boolean;
};

/** 注册文件预览窗口的关闭保护 */
export function listenForRemoteTextFileWindowClose(
  currentWindow: Pick<Window, "destroy" | "onCloseRequested">,
  getState: () => RemoteTextFileWindowCloseState | null,
  confirmDiscardChanges: () => Promise<boolean>,
  onError: (reason: unknown) => void,
): Promise<UnlistenFn> {
  let confirmationInProgress = false;

  return currentWindow.onCloseRequested(async (event: CloseRequestedEvent) => {
    const current = getState();
    if (current?.isSaving) {
      event.preventDefault();
      return;
    }

    if (!current?.isEditing || current.content === current.originalContents) return;

    event.preventDefault();
    if (confirmationInProgress) return;
    confirmationInProgress = true;
    try {
      if (await confirmDiscardChanges()) {
        const latest = getState();
        if (!latest || latest.isSaving || latest.content !== current.content
          || latest.originalContents !== current.originalContents) return;
        await currentWindow.destroy();
      }
    } catch (reason) {
      onError(reason);
    } finally {
      confirmationInProgress = false;
    }
  });
}
