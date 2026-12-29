import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export function isCompositionKey(event: KeyboardEvent): boolean {
  // 部分输入法仅用 229 标记交给输入法处理的按键
  return event.isComposing || event.keyCode === 229;
}

/** 用鼠标调整显示时保留输入焦点，键盘仍可通过 Tab 和 Enter 操作按钮 */
export function preserveInputFocus(event: Pick<PointerEvent, "isPrimary" | "button" | "preventDefault">) {
  if (event.isPrimary && event.button === 0 && document.activeElement?.matches("textarea, input")) {
    event.preventDefault();
  }
}

/** 普通水平页签使用相同的方向键和首尾键，激活操作仍由各自按钮负责 */
export function navigateTabList(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.altKey || event.ctrlKey || event.metaKey || isCompositionKey(event.nativeEvent)) return;
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:enabled'));
  const index = tabs.findIndex(tab => tab === event.target);
  if (index < 0) return;
  event.preventDefault();
  const step = event.key === "ArrowRight" ? 1 : -1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + step + tabs.length) % tabs.length;
  tabs[next]?.focus();
  if (next !== index) tabs[next]?.click();
}
