import { isTauri } from "@tauri-apps/api/core";
import { Github, RotateCcw } from "lucide-react";
import { useLocaleText } from "../lib/localization";

export type ApplicationInfo = {
  version: string;
};

type ApplicationInfoCardProps = {
  info: ApplicationInfo | null;
  error: string;
};

export function ApplicationInfoCard({ info, error }: ApplicationInfoCardProps) {
  const t = useLocaleText();

  return (
    <div className="application-info-grid">
      <section className="application-info-brand" aria-label={t("版本信息")}>
        <img src={new URL("../../src-tauri/icons/icon.svg", import.meta.url).href} alt="" />
        <div>
          <h3>LiteShell</h3>
          <span>{t("版本")} {info ? `v${info.version}` : isTauri() ? t("读取中") : t("仅桌面版")}</span>
        </div>
      </section>
      {error && <p className="settings-error application-info-error" role="alert">{t(error)}</p>}
      <section className="application-info-card" aria-label={t("项目与更新")}>
        <h3>{t("项目与更新")}</h3>
        <div className="application-info-actions">
          <a className="secondary-button" href="https://github.com/sudazc/liteshell-ssh" target="_blank" rel="noreferrer"><Github size={15} aria-hidden="true" />{t("GitHub 项目主页")}</a>
          <a className="secondary-button" href="https://github.com/sudazc/liteshell-ssh/releases" target="_blank" rel="noreferrer"><RotateCcw size={15} aria-hidden="true" />{t("检查更新")}</a>
        </div>
      </section>
      <section className="application-info-card" aria-label={t("凭据保护")}>
        <h3>{t("凭据保护")}</h3>
        <p className="application-info-card-note">{t("密码和私钥口令由 Windows 凭据管理器保护。")}</p>
      </section>
    </div>
  );
}
