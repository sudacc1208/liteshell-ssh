export type TerminalPreferences = {
  fontSize: number;
  fontFamily: "cascadia_mono" | "consolas" | "lucida_console";
  theme: "light" | "dark";
  cursorStyle: "block" | "underline" | "bar";
  cursorBlink: boolean;
  scrollbackLines: number;
};

export const defaultTerminalPreferences: TerminalPreferences = {
  fontSize: 14,
  fontFamily: "cascadia_mono",
  theme: "light",
  cursorStyle: "block",
  cursorBlink: false,
  scrollbackLines: 10000,
};
export const terminalFontFamilies: Record<TerminalPreferences["fontFamily"], { label: string; css: string }> = {
  cascadia_mono: { label: "Cascadia Mono", css: '"Cascadia Mono", Consolas, monospace' },
  consolas: { label: "Consolas", css: 'Consolas, "Cascadia Mono", monospace' },
  lucida_console: { label: "Lucida Console", css: '"Lucida Console", Consolas, monospace' },
};
export const terminalScrollbackOptions = [1000, 5000, 10000, 20000];
export const terminalFontSizes = [12, 13, 14, 15, 16];

export function completeTerminalPreferences(preferences: Partial<TerminalPreferences>): TerminalPreferences {
  const requestedFontFamily = preferences.fontFamily;
  const requestedCursorStyle = preferences.cursorStyle;
  const requestedScrollbackLines = preferences.scrollbackLines;
  return {
    fontSize: preferences.fontSize !== undefined && terminalFontSizes.includes(preferences.fontSize)
      ? preferences.fontSize
      : defaultTerminalPreferences.fontSize,
    theme: preferences.theme === "dark" ? "dark" : "light",
    fontFamily: requestedFontFamily && Object.hasOwn(terminalFontFamilies, requestedFontFamily)
      ? requestedFontFamily
      : defaultTerminalPreferences.fontFamily,
    cursorStyle: requestedCursorStyle === "block" || requestedCursorStyle === "underline" || requestedCursorStyle === "bar"
      ? requestedCursorStyle
      : defaultTerminalPreferences.cursorStyle,
    cursorBlink: typeof preferences.cursorBlink === "boolean" ? preferences.cursorBlink : defaultTerminalPreferences.cursorBlink,
    scrollbackLines: requestedScrollbackLines !== undefined && terminalScrollbackOptions.includes(requestedScrollbackLines)
      ? requestedScrollbackLines
      : defaultTerminalPreferences.scrollbackLines,
  };
}

export function terminalTheme(theme: "light" | "dark") {
  if (theme === "dark") {
    return {
      background: "#202a38", foreground: "#e8eff9", cursor: "#e8eff9", cursorAccent: "#202a38",
      selectionBackground: "#425e86", selectionInactiveBackground: "#394e6b",
      black: "#101824", red: "#ff828b", green: "#58d9a4", yellow: "#eebd6c",
      blue: "#83b5ff", magenta: "#c2a3fa", cyan: "#63cedf", white: "#dae3ef",
      brightBlack: "#96a5bb", brightRed: "#ffa3a8", brightGreen: "#7be6b9", brightYellow: "#ffda8f",
      brightBlue: "#a3caff", brightMagenta: "#ddbdff", brightCyan: "#80e2ed", brightWhite: "#ffffff",
    };
  }
  return {
    background: "#ffffff", foreground: "#192638", cursor: "#203044", cursorAccent: "#ffffff",
    selectionBackground: "#bfd7fa", selectionInactiveBackground: "#dae6f6",
    black: "#121c2b", red: "#ae2d42", green: "#08664e", yellow: "#88540b",
    blue: "#1746a0", magenta: "#7637a4", cyan: "#096779", white: "#d6deea",
    brightBlack: "#62728a", brightRed: "#ce3043", brightGreen: "#007a50", brightYellow: "#a35c00",
    brightBlue: "#235dd0", brightMagenta: "#9145bc", brightCyan: "#007887", brightWhite: "#ffffff",
  };
}
