export type TerminalCommandHistoryState = {
  shellPromptDetected: boolean;
  capture: boolean;
  draft: string;
};

export type TerminalCommandHistoryUpdate = {
  state: TerminalCommandHistoryState;
  commands: string[];
};

/** 从终端输入流中提取已提交的命令 */
export function consumeTerminalCommandHistoryInput(
  state: TerminalCommandHistoryState,
  value: string,
): TerminalCommandHistoryUpdate {
  if (!state.capture || !state.shellPromptDetected) return { state, commands: [] };

  const escape = String.fromCharCode(27);
  const input = value.split(`${escape}[200~`).join("").split(`${escape}[201~`).join("");
  const lines = input.split(/\r\n|\r|\n/);
  if (lines.filter((line) => line.trim().length > 0).length > 1) {
    return {
      state: { ...state, capture: false, draft: "" },
      commands: [],
    };
  }
  const commands: string[] = [];
  let draft = state.draft;
  let shellPromptDetected: boolean = state.shellPromptDetected;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    for (const character of line) {
      if (character === "\u007f" || character === "\b") {
        draft = Array.from(draft).slice(0, -1).join("");
        continue;
      }
      if (character === "\u0015") {
        draft = "";
        continue;
      }
      if (character === "\u0017") {
        draft = draft.replace(/\s*\S+\s*$/, "");
        continue;
      }
      const codePoint = character.codePointAt(0) ?? 0;
      if (codePoint === 0x03) shellPromptDetected = false;
      if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f) || draft.length + character.length > 4096) {
        return {
          state: { shellPromptDetected, capture: false, draft: "" },
          commands,
        };
      }
      draft += character;
    }
    if (lineIndex < lines.length - 1) {
      const command = draft.trim();
      if (command) commands.push(command);
      draft = "";
    }
  }

  return {
    state: {
      shellPromptDetected,
      capture: lines.length === 1,
      draft,
    },
    commands,
  };
}
