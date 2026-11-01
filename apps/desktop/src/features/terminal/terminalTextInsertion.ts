export function insertTerminalText(
  terminal: { focus: () => void; paste: (text: string) => void },
  text: string,
) {
  terminal.focus();
  terminal.paste(text);
}
