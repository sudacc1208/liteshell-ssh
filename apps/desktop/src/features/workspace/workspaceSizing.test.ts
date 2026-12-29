import assert from "node:assert/strict";
import { test } from "node:test";
import { clampSplit, maxFileShare, minFileShare, sidebarSize } from "./workspaceSizing.ts";

test("侧栏随窗口变窄，重新放大时沿用原来保存的宽度", () => {
  assert.deepEqual(sidebarSize(null, 1280), { width: 300, max: 420, compact: false });
  assert.equal(sidebarSize(null, 760).width, 222);
  assert.deepEqual(sidebarSize(410, 560), { width: 260, max: 260, compact: false });
  assert.equal(sidebarSize(410, 521).width, 221);
  assert.deepEqual(sidebarSize(410, 520), { width: 58, max: 220, compact: true });
  assert.equal(sidebarSize(410, 1280).width, 410);
});

test("分隔条拖动后取整且不能超出文件区或列宽上下限", () => {
  assert.equal(clampSplit(-10, minFileShare, maxFileShare), 24);
  assert.equal(clampSplit(38.7, minFileShare, maxFileShare), 39);
  assert.equal(clampSplit(98, minFileShare, maxFileShare), 55);
  assert.equal(clampSplit(162, 180, 1600), 180);
  assert.equal(clampSplit(1640, 180, 1600), 1600);
});
