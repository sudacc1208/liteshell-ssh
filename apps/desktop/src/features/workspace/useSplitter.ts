import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { clampSplit } from "./workspaceSizing";

type Drag = { pointerId: number; start: number; scale: number; value: number };

// 预览只更新分栏本身。松开提交一次，取消和意外丢失捕获时还原原尺寸
export function useSplitter(axis: "width" | "height", value: number, min: number, max: number, onCommit: (value: number) => void) {
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const horizontal = axis === "height";
  const position = (event: PointerEvent) => horizontal ? event.clientY : event.clientX;
  const measure = (event: PointerEvent, from: Drag) =>
    clampSplit(from.value + (position(event) - from.start) * from.scale, min, max);
  const cancel = (event: PointerEvent) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setPreview(null);
  };
  const amount = preview === null ? value : clampSplit(preview, min, max);
  return {
    amount,
    props: {
      role: "separator",
      tabIndex: 0,
      "aria-orientation": horizontal ? "horizontal" as const : "vertical" as const,
      "aria-valuemin": min,
      "aria-valuemax": max,
      "aria-valuenow": amount,
      "data-dragging": preview !== null || undefined,
      onPointerDown(event: PointerEvent<HTMLDivElement>) {
        if (event.button !== 0 || drag.current) return;
        // 保留当前输入焦点，按下时测量一次工作区
        event.preventDefault();
        const height = horizontal ? event.currentTarget.parentElement?.clientHeight : 0;
        if (horizontal && !height) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { pointerId: event.pointerId, start: position(event), value, scale: height ? -100 / height : 1 };
        setPreview(value);
      },
      onPointerMove(event: PointerEvent) {
        if (drag.current?.pointerId === event.pointerId) setPreview(measure(event, drag.current));
      },
      onPointerUp(event: PointerEvent) {
        if (drag.current?.pointerId !== event.pointerId) return;
        const next = measure(event, drag.current);
        cancel(event);
        if (next !== value) onCommit(next);
      },
      onPointerCancel: cancel,
      onLostPointerCapture: cancel,
      onKeyDown(event: KeyboardEvent) {
        if (drag.current || event.altKey || event.ctrlKey || event.metaKey) return;
        const step = horizontal ? 2 : event.shiftKey ? 48 : 16;
        const increase = horizontal ? "ArrowUp" : "ArrowRight";
        const decrease = horizontal ? "ArrowDown" : "ArrowLeft";
        let next: number;
        if (event.key === increase) next = value + step;
        else if (event.key === decrease) next = value - step;
        else if (event.key === "Home") next = min;
        else if (event.key === "End") next = max;
        else return;
        event.preventDefault();
        event.stopPropagation();
        onCommit(clampSplit(next, min, max));
      },
    },
  };
}
