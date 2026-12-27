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
