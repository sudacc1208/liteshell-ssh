import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getTooltipPosition, type TooltipPlacement } from "./tooltipPosition";

type TooltipState = {
  text: string;
  target: HTMLElement;
  left: number;
  top: number;
  placement: TooltipPlacement;
};

const tooltipSelector = "[data-tooltip]";
const tooltipShowDelayMs = 120;

/** 在当前窗口中显示统一的键盘与操作提示 */
export function TooltipLayer() {
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [positionVersion, setPositionVersion] = useState(0);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const supportsTopLayerPopover = typeof HTMLElement !== "undefined"
    && typeof HTMLElement.prototype.showPopover === "function";
  const tooltipTarget = tooltip?.target;
  const tooltipText = tooltip?.text;

  useLayoutEffect(() => {
    const tooltipElement = tooltipRef.current;
    if (!tooltipElement || !supportsTopLayerPopover) return;
    if (!tooltipElement.matches(":popover-open")) tooltipElement.showPopover();
    return () => {
      if (tooltipElement.matches(":popover-open")) tooltipElement.hidePopover();
    };
  }, [supportsTopLayerPopover, tooltipTarget, tooltipText]);

  useLayoutEffect(() => {
    if (!tooltipTarget || !tooltipTarget.isConnected || !tooltipRef.current) return;
    const anchor = tooltipTarget.getBoundingClientRect();
    const measured = tooltipRef.current.getBoundingClientRect();
    const position = getTooltipPosition(
      { left: anchor.left, top: anchor.top, right: anchor.right, bottom: anchor.bottom, width: anchor.width, height: anchor.height },
      { width: measured.width, height: measured.height },
      { width: window.innerWidth, height: window.innerHeight },
    );
    setTooltip((current) => {
      if (!current || current.target !== tooltipTarget) return current;
      if (current.left === position.left && current.top === position.top && current.placement === position.placement) return current;
      return { ...current, ...position };
    });
  }, [positionVersion, tooltipTarget, tooltipText]);

  useEffect(() => {
    const themeRoot = document.querySelector<HTMLElement>(".app-shell, .remote-text-editor-window");
    if (!themeRoot) return;

    let hoveredTarget: HTMLElement | null = null;
    let focusedTarget: HTMLElement | null = null;
    let activeTarget: HTMLElement | null = null;
    let timer = 0;
    const targetResizeObserver = new ResizeObserver(() => setPositionVersion((version) => version + 1));

    const findTarget = (target: EventTarget | null) => target instanceof Element
      ? target.closest<HTMLElement>(tooltipSelector)
      : null;

    const targetObserver = new MutationObserver((records) => {
      if (!activeTarget) return;
      if (!activeTarget.isConnected) {
        schedule(null, 0);
        return;
      }
      const target = activeTarget;
      const targetChanged = records.some((record) => {
        if (record.type === "attributes") return record.target === target;
        if (record.type !== "childList") return false;
        const containsTarget = (node: Node) => node === target || (node instanceof Element && node.contains(target));
        return record.target === target.parentElement
          || Array.from(record.addedNodes).some(containsTarget)
          || Array.from(record.removedNodes).some(containsTarget);
      });
      if (targetChanged) {
        if (records.some((record) => record.type === "attributes" && record.target === target)) schedule(target, 0);
        else setPositionVersion((version) => version + 1);
      }
    });

    const observeTarget = (target: HTMLElement | null) => {
      targetObserver.disconnect();
      targetResizeObserver.disconnect();
      if (!target) return;
      targetObserver.observe(target, { attributes: true, attributeFilter: ["data-tooltip"] });
      targetResizeObserver.observe(target);
      let ancestor = target.parentElement;
      while (ancestor) {
        targetObserver.observe(ancestor, { childList: true });
        if (ancestor === themeRoot) break;
        ancestor = ancestor.parentElement;
      }
    };

    const schedule = (target: HTMLElement | null, delay = tooltipShowDelayMs) => {
      window.clearTimeout(timer);
      activeTarget = target;
      observeTarget(target);
      if (!target) {
        setTooltip(null);
        setPortalTarget(themeRoot);
        return;
      }

      const text = target.dataset.tooltip?.trim();
      if (!text) {
        setTooltip(null);
        return;
      }

      setTooltip(null);
      setPortalTarget(supportsTopLayerPopover ? themeRoot : target.closest<HTMLElement>("dialog[open]") ?? themeRoot);
      timer = window.setTimeout(() => {
        if (activeTarget === target) setTooltip({ text, target, left: 0, top: 0, placement: "top" });
      }, delay);
    };

    const refreshPosition = () => {
      if (!activeTarget) return;
      const text = activeTarget.dataset.tooltip?.trim();
      if (text) setPositionVersion((version) => version + 1);
      else schedule(null, 0);
    };

    const handlePointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = findTarget(event.target);
      if (target === hoveredTarget) return;
      hoveredTarget = target;
      schedule(hoveredTarget ?? focusedTarget);
    };

    const handlePointerOut = (event: PointerEvent) => {
      const target = findTarget(event.target);
      const nextTarget = findTarget(event.relatedTarget);
      if (!target || target !== hoveredTarget || nextTarget === target) return;
      hoveredTarget = nextTarget;
      schedule(hoveredTarget);
    };

    const handleFocusIn = (event: FocusEvent) => {
      focusedTarget = findTarget(event.target);
      schedule(hoveredTarget ?? focusedTarget, focusedTarget ? tooltipShowDelayMs : 0);
    };

    const handleFocusOut = (event: FocusEvent) => {
      const target = findTarget(event.target);
      const nextTarget = findTarget(event.relatedTarget);
      if (!target || target !== focusedTarget || nextTarget === target) return;
      focusedTarget = nextTarget;
      schedule(hoveredTarget ?? focusedTarget, focusedTarget ? tooltipShowDelayMs : 0);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        hoveredTarget = null;
        focusedTarget = null;
        schedule(null, 0);
      }
    };

    document.addEventListener("pointerover", handlePointerOver, true);
    document.addEventListener("pointerout", handlePointerOut, true);
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("focusout", handleFocusOut, true);
    document.addEventListener("scroll", refreshPosition, true);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("resize", refreshPosition);

    return () => {
      window.clearTimeout(timer);
      targetObserver.disconnect();
      targetResizeObserver.disconnect();
      document.removeEventListener("pointerover", handlePointerOver, true);
      document.removeEventListener("pointerout", handlePointerOut, true);
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("focusout", handleFocusOut, true);
      document.removeEventListener("scroll", refreshPosition, true);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("resize", refreshPosition);
    };
  }, [supportsTopLayerPopover]);

  if (!tooltip || !portalTarget) return null;

  return createPortal(
    <div
      ref={tooltipRef}
      className="app-tooltip"
      popover={supportsTopLayerPopover ? "manual" : undefined}
      data-placement={tooltip.placement}
      role="tooltip"
      aria-hidden="true"
      style={{ left: tooltip.left, top: tooltip.top }}
    >
      {tooltip.text}
    </div>,
    portalTarget,
  );
}
