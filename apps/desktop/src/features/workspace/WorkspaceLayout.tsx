import { useEffect, useState, type ReactNode, type Ref } from "react";
import { useLocaleText } from "../../lib/localization";
import { maxFileShare, minFileShare, minWorkspaceSidebarWidth, sidebarSize } from "./workspaceSizing";
import { useSplitter } from "./useSplitter";

type LayoutProps = {
  sidebar: ReactNode;
  sidebarRef: Ref<HTMLElement>;
  picker: boolean;
  monitor: boolean;
  settings: boolean;
  width: number | null;
  onWidth: (value: number) => void;
  children: ReactNode;
};

// 宽窗口的侧栏上限固定，缩放时无需逐像素更新组件
const sidebarViewport = () => Math.min(761, window.innerWidth);

export function WorkspaceLayout({ sidebar, sidebarRef, picker, monitor, settings, width, onWidth, children }: LayoutProps) {
  const t = useLocaleText();
  const [viewport, setViewport] = useState(sidebarViewport);
  useEffect(() => {
    const sync = () => setViewport(sidebarViewport());
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);
  const visible = settings || picker || monitor;
  const size = sidebarSize(width, viewport);
  const { amount, props } = useSplitter("width", size.width, minWorkspaceSidebarWidth, size.max, onWidth);
  const classes = `desktop-layout${settings ? " settings-open" : ""}${monitor ? " has-monitor" : ""}${picker || settings ? "" : " without-connection-picker"}`;

  // 直接调整列宽，避免在整个应用上改继承的 CSS 变量
  return <div id="workspace-panel" role="region" aria-label={t("工作区")} className={classes}
    style={{ gridTemplateColumns: visible ? `${amount}px minmax(0, 1fr)` : "minmax(0, 1fr)" }}>
    <aside ref={sidebarRef} className="workspace-sidebar"
      style={{ display: visible ? undefined : "none", width: !size.compact && viewport <= 760 ? amount : undefined }}>
      {sidebar}
    </aside>
    {visible && !size.compact && <div className="workspace-sidebar-resizer" aria-label={t("调整侧边栏宽度")}
      style={{ left: amount }} {...props} />}
    <div className="workspace-main">{children}</div>
  </div>;
}

type WorkbenchProps = {
  expanded: boolean;
  toolsVisible: boolean;
  fileShare: number;
  onShare: (value: number) => void;
  terminal: ReactNode;
  children: ReactNode;
};

export function Workbench({ expanded, toolsVisible, fileShare, onShare, terminal, children }: WorkbenchProps) {
  const t = useLocaleText();
  const { amount, props } = useSplitter("height", fileShare, minFileShare, maxFileShare, onShare);
  const gridTemplateRows = toolsVisible ? `minmax(140px, 1fr) 5px minmax(180px, ${amount}%)` : "minmax(0, 1fr)";
  return <section className={`workbench${expanded ? " terminal-expanded" : ""}`} aria-label={t("服务器工作区")} style={{ gridTemplateRows }}>
    {terminal}
    <div className="pane-splitter" style={{ display: toolsVisible ? undefined : "none" }}
      aria-label={t("调整文件区高度")} {...props}><span /></div>
    {children}
  </section>;
}
