import { getAllWebviewWindows, WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { buildRemoteTextFilePreviewUrl } from "./remoteTextFilePreviewUrl";
import type { RemoteTextFilePreviewRequest } from "./RemoteTextFileWindow";

const opening = new Set<string>();
const previewPrefix = (clientKey?: string) => clientKey ? `file-preview-${clientKey}-` : "file-preview-";

/** 统计当前会话或整个工作区的文件窗口，包括正在请求绑定或创建的窗口 */
export async function countRemoteTextFilePreviews(clientKey?: string): Promise<number> {
  const prefix = previewPrefix(clientKey);
  const labels = new Set(opening);
  for (const window of await getAllWebviewWindows()) labels.add(window.label);
  for (const label of opening) labels.add(label);
  return [...labels].filter((label) => label.startsWith(prefix)).length;
}

/** 绑定请求发出时就开始保护会话，直至窗口创建成功、取消或失败 */
export async function openRemoteTextFilePreview(
  clientKey: string,
  prepare: () => Promise<RemoteTextFilePreviewRequest | null>,
): Promise<void> {
  const label = previewPrefix(clientKey) + crypto.randomUUID().replaceAll("-", "");
  opening.add(label);
  try {
    const request = await prepare();
    if (!request) return;
    const preview = new WebviewWindow(label, {
      url: buildRemoteTextFilePreviewUrl(request),
      title: `${request.entry.name} - LiteShell`,
      width: 1120,
      height: 780,
      minWidth: 640,
      minHeight: 420,
      center: true,
      resizable: true,
      minimizable: true,
      maximizable: true,
    });
    await new Promise<void>((resolve, reject) => {
      void preview.once("tauri://created", () => resolve()).catch(reject);
      void preview.once("tauri://error", (event) => reject(event.payload)).catch(reject);
    });
  } finally {
    opening.delete(label);
  }
}
