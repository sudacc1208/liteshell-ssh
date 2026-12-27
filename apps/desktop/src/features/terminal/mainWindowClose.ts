import type { Window } from "@tauri-apps/api/window";

/** 拦截标题栏和系统关闭请求，确认通过后只销毁当前主窗口 */
export function listenForMainWindowClose(
  main: Pick<Window, "onCloseRequested" | "destroy">,
  canClose: () => Promise<boolean>,
  onError: (reason: unknown) => void,
): () => void {
  let disposed = false;
  let checking = false;
  const unlisten = main.onCloseRequested(async (event) => {
    event.preventDefault();
    if (disposed || checking) return;
    checking = true;
    try {
      // close 会再次触发关闭请求，destroy 才能结束已通过检查的窗口
      if (await canClose() && !disposed) await main.destroy();
    } catch (reason) {
      if (!disposed) onError(reason);
    } finally {
      checking = false;
    }
  }).catch((reason) => { if (!disposed) onError(reason); });
  return () => {
    disposed = true;
    void unlisten.then((stop) => stop?.()).catch(onError);
  };
}
