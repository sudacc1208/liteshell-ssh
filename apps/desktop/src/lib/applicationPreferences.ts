import type { AppLocale } from "./localization";

export type ApplicationPreferences = { theme: "light" | "dark"; locale: AppLocale };

export const defaultApplicationPreferences: ApplicationPreferences = { theme: "light", locale: "zh_cn" };

/** 补齐并校验应用偏好 */
export function completeApplicationPreferences(preferences: Partial<ApplicationPreferences>): ApplicationPreferences {
  return {
    theme: preferences.theme === "dark" ? "dark" : "light",
    locale: preferences.locale === "en_us" ? "en_us" : "zh_cn",
  };
}

/** 偏好读取期间保留用户刚选择的主题 */
export function resolveLoadedApplicationPreferences(
  preferences: Partial<ApplicationPreferences>,
  pendingTheme: ApplicationPreferences["theme"] | null,
): ApplicationPreferences {
  const completePreferences = completeApplicationPreferences(preferences);
  return pendingTheme === null ? completePreferences : { ...completePreferences, theme: pendingTheme };
}
