import assert from "node:assert/strict";
import test from "node:test";
import { getTooltipPosition } from "./tooltipPosition.ts";

const viewport = { width: 800, height: 600 };

test("tooltip uses measured height when there is room above the target", () => {
  const position = getTooltipPosition(
    { left: 360, top: 260, right: 440, bottom: 300, width: 80, height: 40 },
    { width: 180, height: 48 },
    viewport,
  );

  assert.deepEqual(position, { left: 400, top: 204, placement: "top" });
});

test("tooltip moves below a target near the top edge", () => {
  const position = getTooltipPosition(
    { left: 20, top: 4, right: 100, bottom: 34, width: 80, height: 30 },
    { width: 140, height: 42 },
    viewport,
  );

  assert.deepEqual(position, { left: 78, top: 42, placement: "bottom" });
});

test("tooltip width is clamped to the viewport edges", () => {
  const position = getTooltipPosition(
    { left: 760, top: 260, right: 800, bottom: 300, width: 40, height: 40 },
    { width: 300, height: 46 },
    viewport,
  );

  assert.equal(position.left, 642);
  assert.ok(position.left + 150 <= viewport.width - 8);
});

test("tooltip chooses the side with more space and clamps long content inside the viewport", () => {
  const position = getTooltipPosition(
    { left: 360, top: 220, right: 440, bottom: 260, width: 80, height: 40 },
    { width: 260, height: 520 },
    viewport,
  );

  assert.equal(position.placement, "bottom");
  assert.equal(position.top, 72);
  assert.ok(position.top >= 8);
  assert.ok(position.top + 520 <= viewport.height - 8);
});
