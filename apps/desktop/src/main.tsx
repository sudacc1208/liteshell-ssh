import React from "react";
import ReactDOM from "react-dom/client";
import { LocaleContext, type AppLocale } from "./lib/localization";
import { RemoteTextFileWindow, type RemoteTextFilePreviewRequest } from "./features/sftp/RemoteTextFileWindow";
import { MessageDialogHost, MessageDialogProvider } from "./components/MessageDialogProvider";
import { TooltipLayer } from "./components/TooltipLayer";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";

const root = ReactDOM.createRoot(document.getElementById("root")!);
const searchParams = new URLSearchParams(window.location.search);
const isFilePreviewWindow = searchParams.get("window") === "file-preview";

if (isFilePreviewWindow) {
  document.getElementById("boot-splash")?.remove();
  const request = parseFilePreviewRequest(searchParams.get("request"));
  const locale = request?.locale ?? "zh_cn";
  root.render(
    <React.StrictMode>
      <LocaleContext.Provider value={locale}>
        <MessageDialogProvider>
          <RemoteTextFileWindow request={request} />
          <MessageDialogHost />
          <TooltipLayer />
        </MessageDialogProvider>
      </LocaleContext.Provider>
    </React.StrictMode>,
  );
} else {
  void import("./App.tsx").then(({ default: App }) => {
    root.render(
      <React.StrictMode>
        <MessageDialogProvider>
          <App />
        </MessageDialogProvider>
      </React.StrictMode>,
    );
  });
}

function parseFilePreviewRequest(value: string | null): RemoteTextFilePreviewRequest | null {
  if (!value || value.length > 65_536) return null;
  try {
    const candidate: unknown = JSON.parse(value);
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
    const request = candidate as Record<string, unknown>;
    if (typeof request.connectionId !== "string" || !request.connectionId || request.connectionId.length > 128) return null;
    if (typeof request.sessionId !== "string" || !request.sessionId || request.sessionId.length > 128) return null;
    let previewBinding: RemoteTextFilePreviewRequest["previewBinding"];
    if (request.previewBinding !== undefined) {
      if (typeof request.previewBinding !== "object" || request.previewBinding === null || Array.isArray(request.previewBinding)) return null;
      const binding = request.previewBinding as Record<string, unknown>;
      if (typeof binding.clientKey !== "string" || !binding.clientKey || binding.clientKey.length > 128) return null;
      if (typeof binding.token !== "string" || !binding.token || binding.token.length > 128) return null;
      previewBinding = { clientKey: binding.clientKey, token: binding.token };
    }
    if (typeof request.entry !== "object" || request.entry === null || Array.isArray(request.entry)) return null;
    const entry = request.entry as Record<string, unknown>;
    if (typeof entry.name !== "string" || !entry.name || entry.name.length > 255) return null;
    if (typeof entry.path !== "string" || !entry.path || entry.path.length > 32_768) return null;
    if (entry.kind !== "file") return null;
    if (entry.size !== null && (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0)) return null;
    const locale: AppLocale = request.locale === "en_us" ? "en_us" : "zh_cn";
    const theme = request.theme === "dark" ? "dark" : "light";
    return {
      connectionId: request.connectionId,
      sessionId: request.sessionId,
      ...(previewBinding ? { previewBinding } : {}),
      entry: { name: entry.name, path: entry.path, kind: "file", size: entry.size },
      locale,
      theme,
    };
  } catch {
    return null;
  }
}
