export type TooltipRect = {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

export type TooltipViewport = { width: number; height: number };
export type TooltipPlacement = "top" | "bottom";
export type TooltipPosition = { left: number; top: number; placement: TooltipPlacement };

/** 根据提示实际尺寸将提示放在目标附近并限制在视口内 */
export function getTooltipPosition(
  anchor: TooltipRect,
  tooltip: Pick<TooltipRect, "width" | "height">,
  viewport: TooltipViewport,
  margin = 8,
  gap = 8,
): TooltipPosition {
  const minCenter = Math.min(viewport.width / 2, margin + tooltip.width / 2);
  const maxCenter = Math.max(minCenter, viewport.width - margin - tooltip.width / 2);
  const center = anchor.left + anchor.width / 2;
  const left = clamp(center, minCenter, maxCenter);
  const topSpace = Math.max(0, anchor.top - gap - margin);
  const bottomSpace = Math.max(0, viewport.height - anchor.bottom - gap - margin);
  const fitsAbove = tooltip.height <= topSpace;
  const fitsBelow = tooltip.height <= bottomSpace;
  const placement: TooltipPlacement = fitsAbove || (!fitsBelow && topSpace >= bottomSpace) ? "top" : "bottom";
  const preferredTop = placement === "top" ? anchor.top - gap - tooltip.height : anchor.bottom + gap;
  const maxTop = Math.max(margin, viewport.height - margin - tooltip.height);

  return {
    left,
    top: clamp(preferredTop, margin, maxTop),
    placement,
  };
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
