import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { emit } from "@tauri-apps/api/event";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Folder, Pencil, Save } from "lucide-react";
import { isCompositionKey } from "../../lib/keyboard";
import { useLocaleText, type AppLocale } from "../../lib/localization";
import { useMessageDialogs } from "../../components/messageDialogContext";
import { listenForRemoteTextFileWindowClose } from "./remoteTextFileWindowClose";

const RemoteCodeEditor = lazy(() => import("./RemoteCodeEditor"));

export type RemoteTextFilePreviewRequest = {
  connectionId: string;
  sessionId: string;
  previewBinding?: { clientKey: string; token: string };
  entry: {
    name: string;
    path: string;
    kind: "file";
    size: number | null;
  };
  locale: AppLocale;
  theme: "light" | "dark";
};

type RemoteTextEditorState = {
  entry: RemoteTextFilePreviewRequest["entry"];
  content: string;
  originalContents: string;
  pageNumber: number;
  pageCount: number;
  pageInput: string;
  isPagedPreview: boolean;
  canEdit: boolean;
  reading: "file" | number | null;
  loadFailed: boolean;
  isEditing: boolean;
  isSaving: boolean;
  error: string;
};

type RemoteTextFilePreviewPage = { content: string; fileSize: number; pageNumber: number; pageCount: number };

const maxEditableRemoteTextFileBytes = 1024 * 1024;

export function RemoteTextFileWindow({ request }: { request: RemoteTextFilePreviewRequest | null }) {
  const t = useLocaleText();
  const { confirm } = useMessageDialogs();
  const [textEditor, setTextEditor] = useState<RemoteTextEditorState | null>(null);
  const [readAttempt, setReadAttempt] = useState(0);
  const textEditorRef = useRef<RemoteTextEditorState | null>(null);
  const editorSectionRef = useRef<HTMLElement>(null);
  const currentWindow = useMemo(() => isTauri() ? getCurrentWindow() : null, []);

  useEffect(() => {
    textEditorRef.current = textEditor;
  }, [textEditor]);

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const entry = request.entry;
    setTextEditor({
      entry,
      content: "",
      originalContents: "",
      pageNumber: 1,
      pageCount: 1,
      pageInput: "1",
      isPagedPreview: false,
      canEdit: false,
      reading: "file",
      loadFailed: false,
      isEditing: false,
      isSaving: false,
      error: "",
    });

    const load = async () => {
      try {
        let page: RemoteTextFilePreviewPage | null = null;
        let content: string;
        if (entry.size !== null && entry.size > maxEditableRemoteTextFileBytes) {
          page = await readRemoteTextPreviewPage(request, entry, 1);
          content = page.content;
        } else {
          try {
            content = await readRemoteTextFile(request, entry);
          } catch (reason) {
            if (!String(reason).includes("文本预览最多支持 1 MiB 的文件")) throw reason;
            page = await readRemoteTextPreviewPage(request, entry, 1);
            content = page.content;
          }
        }
        if (cancelled) return;
        setTextEditor({
          entry,
          content,
          originalContents: content,
          pageNumber: page?.pageNumber ?? 1,
          pageCount: page?.pageCount ?? 1,
          pageInput: String(page?.pageNumber ?? 1),
          isPagedPreview: (page?.pageCount ?? 1) > 1,
          canEdit: page ? page.fileSize <= maxEditableRemoteTextFileBytes : true,
          reading: null,
          loadFailed: false,
          isEditing: false,
          isSaving: false,
          error: "",
        });
      } catch (reason) {
        if (cancelled) return;
        setTextEditor((current) => current ? {
          ...current,
          reading: null,
          loadFailed: true,
          error: `无法预览文件：${String(reason)}`,
        } : current);
      }
    };

    void load();
    return () => { cancelled = true; };
  }, [readAttempt, request]);

  const closeWindow = useCallback(async () => {
    if (!currentWindow || textEditorRef.current?.isSaving) return;
    try {
      await currentWindow.close();
    } catch (reason) {
      setTextEditor((value) => value ? { ...value, error: `无法关闭文件窗口：${String(reason)}` } : value);
    }
  }, [currentWindow]);

  useEffect(() => {
    if (!currentWindow) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenForRemoteTextFileWindowClose(
      currentWindow,
      () => textEditorRef.current,
      () => confirm({ title: t("关闭文件"), message: t("修改尚未保存，确定关闭吗？"), kind: "warning" }),
      (reason) => setTextEditor((value) => value ? { ...value, error: `关闭文件失败：${String(reason)}` } : value),
    ).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [confirm, currentWindow, t]);

  const navigateTextPreviewPage = async (pageNumber: number) => {
    const current = textEditor;
    if (!request || !current?.isPagedPreview || current.reading !== null || current.isSaving || pageNumber === current.pageNumber
      || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > current.pageCount) return;
    setTextEditor((value) => value ? { ...value, pageInput: String(value.pageNumber), reading: pageNumber, error: "" } : value);
    try {
      const page = await readRemoteTextPreviewPage(request, current.entry, pageNumber);
      setTextEditor((value) => value ? {
        ...value,
        content: page.content,
        originalContents: page.content,
        pageNumber: page.pageNumber,
        pageCount: page.pageCount,
        pageInput: String(page.pageNumber),
        isPagedPreview: page.pageCount > 1,
        canEdit: page.fileSize <= maxEditableRemoteTextFileBytes,
        reading: null,
        loadFailed: false,
        isEditing: false,
        isSaving: false,
        error: "",
      } : value);
    } catch (reason) {
      setTextEditor((value) => value ? {
        ...value,
        pageInput: String(value.pageNumber),
        reading: null,
        error: `无法预览文件：${String(reason)}`,
      } : value);
    }
  };

  const cancelTextEditing = async () => {
    if (!textEditor?.isEditing || textEditor.isSaving) return;
    if (textEditor.content !== textEditor.originalContents) {
      try {
        const approved = await confirm({ title: t("放弃修改"), message: t("有未保存修改"), kind: "warning" });
        if (!approved) return;
      } catch (reason) {
        setTextEditor((current) => current === textEditor
          ? { ...current, error: `无法打开确认框：${String(reason)}` }
          : current);
        return;
      }
    }
    setTextEditor((current) => current === textEditor
      ? { ...current, content: current.originalContents, isEditing: false, error: "" }
      : current);
  };

  const saveTextFile = async () => {
    if (!request || !textEditor?.isEditing || textEditor.isSaving) return;
    if (new TextEncoder().encode(textEditor.content).length > maxEditableRemoteTextFileBytes) {
      setTextEditor((current) => current ? { ...current, error: "文本编辑最多支持 1 MiB 的文件" } : current);
      return;
    }
    let approved: boolean;
    try {
      approved = await confirm({ title: t("确认覆盖"), message: `${t("确认覆盖远程文件吗？")}\n${textEditor.entry.path}`, kind: "warning" });
    } catch (reason) {
      setTextEditor((current) => current ? { ...current, error: `无法确认文件覆盖：${String(reason)}` } : current);
      return;
    }
    if (!approved) return;
    const latest = textEditorRef.current;
    if (!latest || latest.isSaving || latest.entry.path !== textEditor.entry.path
      || latest.content !== textEditor.content || latest.originalContents !== textEditor.originalContents) {
      setTextEditor((current) => current ? { ...current, error: "确认期间文件状态发生变化，请重新保存" } : current);
      return;
    }
    const { entry, content, originalContents } = textEditor;
    setTextEditor((current) => current ? { ...current, isSaving: true, error: "" } : current);
    try {
      const { sessionId, warning } = await writeRemoteTextFile(request, entry, originalContents, content);
      setTextEditor((current) => current ? {
        ...current,
        originalContents: content,
        isEditing: current.content !== content,
        isSaving: false,
        error: warning,
      } : current);
      try {
        await emit("remote-file-preview-saved", {
          connectionId: request.connectionId,
          sessionId,
          ...(request.previewBinding ? { clientKey: request.previewBinding.clientKey } : {}),
          path: entry.path,
        });
      } catch {
        // 文件已保存，主窗口刷新失败不影响保存结果
      }
    } catch (reason) {
      setTextEditor((current) => current ? {
        ...current,
        isSaving: false,
        error: `保存失败：${String(reason)}`,
      } : current);
    }
  };

  const requestedTextPage = Number(textEditor?.pageInput ?? "");
  const previewPageButton = (label: string, pageNumber: number) => {
    const unavailable = !Number.isInteger(pageNumber) || pageNumber < 1
      || pageNumber > (textEditor?.pageCount ?? 0) || pageNumber === textEditor?.pageNumber;
    return <button type="button" className="remote-directory-button" aria-disabled={unavailable || typeof textEditor?.reading === "number" || undefined}
      tabIndex={unavailable ? -1 : undefined} onClick={() => void navigateTextPreviewPage(pageNumber)}>{t(label)}</button>;
  };
  const remoteDirectoryPath = textEditor
    ? textEditor.entry.path.slice(0, Math.max(0, textEditor.entry.path.lastIndexOf("/"))) || "/"
    : "";
  return (
    <main className={`remote-text-editor-window${request?.theme === "dark" ? " app-theme-dark" : ""}`}>
      {!request
        ? <div className="remote-text-editor-message" role="alert">{t("无法读取文件预览信息")}</div>
        : <section ref={editorSectionRef} className="remote-text-editor" tabIndex={-1} aria-label={request.entry.name} onKeyDown={(event) => {
            if (isCompositionKey(event.nativeEvent)) return;
            if (event.key === "Escape") {
              event.preventDefault();
              void closeWindow();
              return;
            }
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
              event.preventDefault();
              event.stopPropagation();
              if (textEditor?.isEditing && !textEditor.isSaving && textEditor.content !== textEditor.originalContents) {
                void saveTextFile();
              }
            }
          }}>
            {!textEditor || textEditor.reading === "file"
              ? <div className="remote-text-editor-message" role="status">{t("正在读取文件…")}</div>
              : <>
                  <header className="remote-text-editor-toolbar">
                    <Folder size={16} className="remote-text-editor-toolbar-icon" aria-hidden="true" />
                    <div className="remote-text-editor-toolbar-copy">
                      <span>{remoteDirectoryPath}</span>
                      {!textEditor.loadFailed && <span role="status" className={`remote-text-editor-toolbar-status${textEditor.isEditing ? " is-editing" : ""}${textEditor.isEditing && textEditor.content !== textEditor.originalContents ? " is-dirty" : ""}`}>
                        {typeof textEditor.reading === "number"
                          ? t("正在读取第 {page} 页…").replace("{page}", String(textEditor.reading))
                          : textEditor.isEditing ? textEditor.content === textEditor.originalContents ? t("编辑中") : t("有未保存修改") : textEditor.isPagedPreview ? t("大文件只读分页预览") : t("预览模式")}
                      </span>}
                    </div>
                    {!textEditor.loadFailed && (textEditor.isEditing || textEditor.canEdit) && <div className="remote-text-editor-toolbar-actions">
                      {textEditor.isEditing
                        ? <>
                            <button type="button" className="secondary-button" disabled={textEditor.isSaving} onClick={() => void cancelTextEditing()}>{t("取消编辑")}</button>
                            <button type="button" className="primary-button remote-text-editor-save" aria-keyshortcuts="Control+S Meta+S" disabled={textEditor.isSaving || textEditor.content === textEditor.originalContents} onClick={() => void saveTextFile()}><Save size={15} />{textEditor.isSaving ? t("保存中…") : t("保存")}</button>
                          </>
                        : <button type="button" className="primary-button" onClick={() => setTextEditor((current) => current ? { ...current, isEditing: true } : current)}><Pencil size={15} />{t("编辑")}</button>}
                    </div>}
                  </header>
                  {textEditor.loadFailed
                    ? <div className="remote-text-editor-load-error">
                        <p role="alert">{t(textEditor.error)}</p>
                        <button type="button" className="secondary-button" onClick={(event) => {
                          if (document.activeElement === event.currentTarget) editorSectionRef.current?.focus({ preventScroll: true });
                          setReadAttempt((attempt) => attempt + 1);
                        }}>{t("重试")}</button>
                      </div>
                    : <>
                        {textEditor.error && <div className="remote-text-editor-error" role="alert">{t(textEditor.error)}</div>}
                        {textEditor.isPagedPreview && <nav className="remote-text-editor-pagination" aria-label={t("文本预览分页")}>
                          {previewPageButton("首页", 1)}
                          {previewPageButton("上一页", textEditor.pageNumber - 1)}
                          <label className="remote-text-editor-page-input">
                            <span>{t("页码")}</span>
                            <input type="number" min={1} max={textEditor.pageCount} step={1} inputMode="numeric" value={textEditor.pageInput} aria-label={t("页码")} readOnly={typeof textEditor.reading === "number"} onChange={(event) => setTextEditor((current) => current ? { ...current, pageInput: event.target.value } : current)} onKeyDown={(event) => {
                              if (event.key === "Enter" && !isCompositionKey(event.nativeEvent)) {
                                event.preventDefault();
                                void navigateTextPreviewPage(requestedTextPage);
                              }
                            }} />
                            <span>/ {textEditor.pageCount}</span>
                          </label>
                          {previewPageButton("跳转", requestedTextPage)}
                          {previewPageButton("下一页", textEditor.pageNumber + 1)}
                          {previewPageButton("末页", textEditor.pageCount)}
                        </nav>}
                        <Suspense fallback={<div className="remote-text-editor-message" role="status">{t("正在加载编辑器…")}</div>}>
                          <RemoteCodeEditor
                            key={textEditor.pageNumber}
                            fileName={textEditor.entry.name}
                            value={textEditor.content}
                            readOnly={!textEditor.isEditing || textEditor.isSaving}
                            onChange={(value) => setTextEditor((current) => current ? { ...current, content: value, error: "" } : current)}
                          />
                        </Suspense>
                      </>}
                </>}
          </section>}
    </main>
  );
}

function readRemoteTextFile(request: RemoteTextFilePreviewRequest, entry: RemoteTextFilePreviewRequest["entry"]) {
  return invoke<string>("read_remote_text_file", {
    id: request.connectionId,
    path: entry.path,
    sessionId: request.sessionId,
    previewBinding: request.previewBinding,
  });
}

async function writeRemoteTextFile(
  request: RemoteTextFilePreviewRequest,
  entry: RemoteTextFilePreviewRequest["entry"],
  expectedContents: string,
  contents: string,
): Promise<{ sessionId: string; warning: string }> {
  try {
    const sessionId = await invoke<string | null>("write_remote_text_file", {
      id: request.connectionId,
      path: entry.path,
      expectedContents,
      contents,
      sessionId: request.sessionId,
      previewBinding: request.previewBinding,
    });
    return { sessionId: sessionId || request.sessionId, warning: "" };
  } catch (reason) {
    const message = String(reason);
    const savedWithWarning = message.includes("远程新文件已保存，但旧文件暂存副本无法清理");
    if (!savedWithWarning && !message.includes("远程文件保存超时") && !message.includes("远程文件在编辑期间已发生变化")) {
      throw reason;
    }
    // 保存结果可能已落盘，回读完全一致时才更新编辑器的原文
    const remoteContents = await readRemoteTextFile(request, entry).catch(() => null);
    if (remoteContents !== contents) throw reason;
    return { sessionId: request.sessionId, warning: savedWithWarning ? message : message.split("；").slice(1).join("；") };
  }
}

function readRemoteTextPreviewPage(request: RemoteTextFilePreviewRequest, entry: RemoteTextFilePreviewRequest["entry"], pageNumber: number) {
  return invoke<RemoteTextFilePreviewPage>("read_remote_text_file_preview_page", {
    id: request.connectionId,
    path: entry.path,
    sessionId: request.sessionId,
    previewBinding: request.previewBinding,
    pageNumber,
  });
}
