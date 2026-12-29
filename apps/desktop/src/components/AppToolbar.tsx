import { useEffect, useState, type Ref } from "react";
import { FileInput, FolderPlus, Moon, Plus, Search, Settings2, Sun } from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { preserveInputFocus, tabActivation } from "../lib/keyboard";
import { useLocaleText } from "../lib/localization";

type AppToolbarProps = {
  switcherRef: Ref<HTMLButtonElement>;
  settingsRef: Ref<HTMLButtonElement>;
  settingsOpen: boolean;
  dark: boolean;
  onFind: () => void;
  onCreate: () => void;
  onImport: () => void;
  onNewGroup: () => void;
  onSettings: () => void;
  onToggleTheme: () => void;
};

export function AppToolbar({
  switcherRef, settingsRef, settingsOpen, dark,
  onFind, onCreate, onImport, onNewGroup, onSettings, onToggleTheme,
}: AppToolbarProps) {
  const t = useLocaleText();
  const themeLabel = t(dark ? "切换到浅色主题" : "切换到深色主题");
  return <header className="app-toolbar">
    <nav className="app-toolbar-main" aria-label={t("应用操作")}>
      <button ref={switcherRef} type="button" className="toolbar-button" aria-keyshortcuts="Control+Shift+O"
        aria-haspopup="dialog" aria-label={t("查找会话或服务器")} data-tooltip={t("查找会话或服务器（Ctrl+Shift+O）")} onClick={onFind}>
        <Search aria-hidden="true" />{t("查找会话")}
      </button>
      <button type="button" className="toolbar-button app-toolbar-action--connect" onClick={onCreate}>
        <Plus aria-hidden="true" />{t("新建连接")}
      </button>
      {isTauri() && <button type="button" className="toolbar-button app-toolbar-action--import" onClick={onImport}>
        <FileInput aria-hidden="true" />{t("导入配置")}
      </button>}
      <button type="button" className="toolbar-button app-toolbar-action--group" onClick={onNewGroup}>
        <FolderPlus aria-hidden="true" />{t("新建分组")}
      </button>
      <button ref={settingsRef} type="button" className="toolbar-button app-settings"
        aria-pressed={settingsOpen} {...tabActivation(onSettings, settingsOpen)}>
        <Settings2 aria-hidden="true" />{t("设置")}
      </button>
    </nav>
    <div className="app-toolbar-spacer" data-tauri-drag-region="" />
    <button type="button" className="icon-button" aria-label={themeLabel} data-tooltip={themeLabel} onPointerDown={preserveInputFocus} onClick={onToggleTheme}>
      {dark ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
    </button>
    {isTauri() && <WindowControls />}
  </header>;
}

function WindowControls() {
  const t = useLocaleText();
  const [appWindowMaximized, setAppWindowMaximized] = useState(false);

  useEffect(() => {
    const appWindow = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let syncTimer: ReturnType<typeof setTimeout> | undefined;
    const syncMaximizedState = () => {
      void appWindow.isMaximized()
        .then((maximized) => { if (!disposed) setAppWindowMaximized(maximized); })
        .catch(() => undefined);
    };
    const scheduleMaximizedStateSync = () => {
      if (syncTimer) clearTimeout(syncTimer);
      syncTimer = setTimeout(syncMaximizedState, 80);
    };
    syncMaximizedState();
    void appWindow.onResized(scheduleMaximizedStateSync).then((cleanup) => {
      if (disposed) cleanup();
      else unlisten = cleanup;
    }).catch(() => undefined);
    return () => {
      disposed = true;
      if (syncTimer) clearTimeout(syncTimer);
      unlisten?.();
    };
  }, []);

  const toggleAppWindowMaximize = async () => {
    const appWindow = getCurrentWindow();
    await appWindow.toggleMaximize();
    setAppWindowMaximized(await appWindow.isMaximized());
  };

  return <div className="app-window-controls" role="group" aria-label={t("窗口控制")}>
    <button type="button" className="icon-button app-window-control" aria-label={t("最小化窗口")} onClick={() => { void getCurrentWindow().minimize(); }}><span className="window-control-glyph window-control-minimize" aria-hidden="true" /></button>
    <button type="button" className="icon-button app-window-control" aria-label={t(appWindowMaximized ? "还原窗口" : "最大化窗口")} onClick={() => { void toggleAppWindowMaximize(); }}><span className={`window-control-glyph ${appWindowMaximized ? "window-control-restore" : "window-control-maximize"}`} aria-hidden="true" /></button>
    <button type="button" className="icon-button app-window-control app-window-control-close" aria-label={t("关闭窗口")} onClick={() => { void getCurrentWindow().close(); }}><span className="window-control-glyph window-control-close" aria-hidden="true" /></button>
  </div>;
}
