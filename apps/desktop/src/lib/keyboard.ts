export function isCompositionKey(event: KeyboardEvent): boolean {
  // 部分输入法仅用 229 标记交给输入法处理的按键
  return event.isComposing || event.keyCode === 229;
}
