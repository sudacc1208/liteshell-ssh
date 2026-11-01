export async function insertSnippetAndClose(
  command: string,
  onInsert: (command: string) => void,
  close: (restoreFocusOnClose?: boolean) => Promise<void>,
) {
  onInsert(command);
  await close(false);
}
