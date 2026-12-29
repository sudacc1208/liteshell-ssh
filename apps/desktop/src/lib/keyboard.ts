import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";

// 左键按下就切换，键盘和辅助功能触发的 click 没有对应的鼠标按下事件
export function tabActivation(select: () => void, focusTerminal = false) {
  return {
    onMouseDown(event: ReactMouseEvent<HTMLButtonElement>) {
      if (event.button !== 0) return;
      // 防止浏览器随后把焦点从终端抢回标签
      if (focusTerminal) event.preventDefault();
      select();
    },
    onClick(event: ReactMouseEvent<HTMLButtonElement>) {
      if (event.detail === 0) select();
    },
  };
}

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

export function navigationIndex(key: string, index: number, count: number) {
  if (count < 1 || index < 0 || index >= count) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowLeft" || key === "ArrowUp") return (index + count - 1) % count;
  if (key === "ArrowRight" || key === "ArrowDown") return (index + 1) % count;
  return -1;
}

/** 水平标签和设置侧栏共用焦点移动逻辑，按键由所在控件的方向决定 */
function moveSelection(event: ReactKeyboardEvent<HTMLElement>, vertical: boolean) {
  if (event.altKey || event.ctrlKey || event.metaKey || isCompositionKey(event.nativeEvent)) return;
  const previousKey = vertical ? "ArrowUp" : "ArrowLeft";
  const nextKey = vertical ? "ArrowDown" : "ArrowRight";
  if (!["Home", "End", previousKey, nextKey].includes(event.key)) return;
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>(vertical ? "button[data-section]:enabled" : 'button[role="tab"]:enabled');
  const index = Array.from(buttons).findIndex(button => button === event.target);
  const next = navigationIndex(event.key, index, buttons.length);
  if (next < 0) return;
  event.preventDefault();
  if (next === index) return;
  buttons[next]?.focus();
  buttons[next]?.click();
}

export function navigateTabList(event: ReactKeyboardEvent<HTMLElement>) {
  moveSelection(event, false);
}

export function navigateSettingsList(event: ReactKeyboardEvent<HTMLElement>) {
  moveSelection(event, true);
}
