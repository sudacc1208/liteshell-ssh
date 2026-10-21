export type TerminalStartScheduler = (callback: () => void) => void;

export function deferTerminalStart(
  start: () => void,
  schedule: TerminalStartScheduler = queueMicrotask,
): () => void {
  let active = true;
  schedule(() => {
    if (active) start();
  });
  return () => {
    active = false;
  };
}
