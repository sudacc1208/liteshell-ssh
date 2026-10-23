/**
 * 为独立文件预览窗口构造应用内路由
 */
export function buildRemoteTextFilePreviewUrl<T>(request: T): string {
  const params = new URLSearchParams();
  params.set("window", "file-preview");
  params.set("request", JSON.stringify(request) ?? "");
  return `/?${params.toString()}`;
}
