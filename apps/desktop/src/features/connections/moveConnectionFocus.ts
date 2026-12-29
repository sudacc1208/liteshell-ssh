import type { KeyboardEvent } from "react";
import { isCompositionKey } from "../../lib/keyboard";

// 只移动到当前列表可见的服务器，不让方向键触发连接或打开菜单
export function moveConnectionFocus(event: KeyboardEvent, list: HTMLElement, selector: string, input: HTMLInputElement | null) {
  if (isCompositionKey(event.nativeEvent) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Escape") return;
  if (event.target === input && event.key === "Escape") return;
  const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>(selector));
  if (!buttons.length) return;
  const index = buttons.findIndex(button => button === event.target);
  const next = event.key === "ArrowDown" ? buttons[Math.min(index + 1, buttons.length - 1)]
    : event.key === "Escape" || index === 0 ? input : buttons[index < 0 ? buttons.length - 1 : index - 1];
  event.preventDefault();
  next?.focus();
}
