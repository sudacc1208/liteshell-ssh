import type { ApplicationPreferences } from "../../lib/applicationPreferences";
import { useLocaleText, type AppLocale } from "../../lib/localization";
import {
  terminalFontFamilies, terminalFontSizes, terminalScrollbackOptions, terminalTheme, type TerminalPreferences,
} from "../terminal/terminalPreferences";

type Props = {
  application: ApplicationPreferences;
  applicationLoaded: boolean;
  applicationError: string;
  terminal: TerminalPreferences;
  terminalLoaded: boolean;
  terminalError: string;
  layoutError: string;
  onLocale: (locale: AppLocale) => void;
  onTheme: (theme: ApplicationPreferences["theme"]) => void;
  onTerminal: (changes: Partial<TerminalPreferences>) => void;
  onRetryApplication: () => void;
  onRetryTerminal: () => void;
  onResetLayout: () => void;
};

function TerminalPreview({ terminal }: { terminal: TerminalPreferences }) {
  const t = useLocaleText();
  const palette = terminalTheme(terminal.theme);
  const prompt = <><span style={{ color: palette.green }}>dev@host</span>:<span style={{ color: palette.blue }}>~</span>$ </>;
  return <figure className="settings-preview">
    <figcaption>{t("终端预览")}</figcaption>
    <div className="settings-preview-screen" aria-hidden="true" style={{
      color: palette.foreground, backgroundColor: palette.background,
      fontFamily: terminalFontFamilies[terminal.fontFamily].css, fontSize: terminal.fontSize,
    }}>
      <div>{prompt}pwd</div>
      <div>/home/dev</div>
      <div>{prompt}ls</div>
      <div><span style={{ color: palette.blue }}>logs  src  </span>app.json</div>
      <div>{prompt}<span className={`preview-cursor ${terminal.cursorStyle}${terminal.cursorBlink ? " blink" : ""}`} style={{ backgroundColor: palette.cursor }} /></div>
    </div>
  </figure>;
}

export function WorkspacePreferences({
  application, applicationLoaded, applicationError, terminal, terminalLoaded, terminalError, layoutError,
  onLocale, onTheme, onTerminal, onRetryApplication, onRetryTerminal, onResetLayout,
}: Props) {
  const t = useLocaleText();
  const themes = <><option value="light">{t("浅色")}</option><option value="dark">{t("深色")}</option></>;
  return <div className="settings-content settings-preferences-content workspace-preferences">
    <section className="settings-preferences-group" aria-label={t("界面")}>
      <h3>{t("界面")}</h3>
      <label className="setting-row">
        <span>{t("应用语言")}</span>
        <select aria-label={t("应用语言")} value={application.locale} disabled={!applicationLoaded} onChange={e => onLocale(e.target.value as AppLocale)}>
          <option value="zh_cn">{t("中文")}</option><option value="en_us">{t("英文")}</option>
        </select>
      </label>
      <label className="setting-row">
        <span>{t("应用主题")}</span>
        <select aria-label={t("应用主题")} value={application.theme} disabled={!applicationLoaded} onChange={e => onTheme(e.target.value as ApplicationPreferences["theme"])}>
          {themes}
        </select>
      </label>
      {!applicationLoaded && !applicationError && <p className="dialog-note">{t("正在读取应用主题…")}</p>}
      {applicationError && <>
        <p className="settings-error" role="alert">{t(applicationError)}</p>
        <button type="button" className="secondary-button" onClick={onRetryApplication}>
          {t(applicationLoaded ? "重试保存应用主题" : "重新读取应用主题")}
        </button>
      </>}
    </section>
    <section className="settings-preferences-group terminal-preferences" aria-label={t("终端")}>
      <h3>{t("终端")}</h3>
      <div className="terminal-preference-fields">
        <label className="setting-row">
          <span>{t("终端字号")}</span>
          <select aria-label={t("终端字号")} value={terminal.fontSize} disabled={!terminalLoaded} onChange={e => onTerminal({ fontSize: Number(e.target.value) })}>
            {terminalFontSizes.map(size => <option key={size} value={size}>{size} px</option>)}
          </select>
        </label>
        <label className="setting-row">
          <span>{t("终端字体")}</span>
          <select aria-label={t("终端字体")} value={terminal.fontFamily} disabled={!terminalLoaded} onChange={e => onTerminal({ fontFamily: e.target.value as TerminalPreferences["fontFamily"] })}>
            {Object.entries(terminalFontFamilies).map(([value, family]) => <option key={value} value={value}>{family.label}</option>)}
          </select>
        </label>
        <label className="setting-row">
          <span>{t("终端配色")}</span>
          <select aria-label={t("终端配色")} value={terminal.theme} disabled={!terminalLoaded} onChange={e => onTerminal({ theme: e.target.value as TerminalPreferences["theme"] })}>
            {themes}
          </select>
        </label>
        <label className="setting-row">
          <span>{t("终端光标")}</span>
          <select aria-label={t("终端光标")} value={terminal.cursorStyle} disabled={!terminalLoaded} onChange={e => onTerminal({ cursorStyle: e.target.value as TerminalPreferences["cursorStyle"] })}>
            <option value="block">{t("方块")}</option><option value="bar">{t("细竖线")}</option><option value="underline">{t("下划线")}</option>
          </select>
        </label>
        <label className="setting-row settings-toggle-row">
          <span>{t("光标闪烁")}</span>
          <span className="settings-switch-control">
            <input className="settings-switch-input" type="checkbox" checked={terminal.cursorBlink} disabled={!terminalLoaded}
              onChange={e => onTerminal({ cursorBlink: e.target.checked })} />
            <span className="settings-switch" aria-hidden="true"><span /></span>
          </span>
        </label>
        <label className="setting-row">
          <span>{t("滚动缓冲")}</span>
          <select aria-label={t("终端滚动缓冲")} value={terminal.scrollbackLines} disabled={!terminalLoaded} onChange={e => onTerminal({ scrollbackLines: Number(e.target.value) })}>
            {terminalScrollbackOptions.map(lines => <option key={lines} value={lines}>{lines.toLocaleString(application.locale === "en_us" ? "en-US" : "zh-CN")} {t("行")}</option>)}
          </select>
        </label>
      </div>
      <TerminalPreview terminal={terminal} />
      {!terminalLoaded && !terminalError && <p className="dialog-note">{t("正在读取终端设置…")}</p>}
      {terminalError && <div className="settings-problem">
        <p className="settings-error" role="alert">{t(terminalError)}</p>
        <button type="button" className="secondary-button" onClick={onRetryTerminal}>
          {t(terminalLoaded ? "重试保存" : "重新读取终端设置")}
        </button>
      </div>}
    </section>
    <section className="settings-preferences-group settings-layout-preferences" aria-label={t("工作区布局")}>
      <h3>{t("工作区布局")}</h3>
      <button type="button" className="secondary-button" onClick={onResetLayout}>{t("恢复默认布局")}</button>
      {layoutError && <p className="settings-error" role="alert">{t(layoutError)}</p>}
    </section>
  </div>;
}
