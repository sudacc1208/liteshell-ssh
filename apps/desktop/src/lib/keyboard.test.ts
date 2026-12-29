import assert from "node:assert/strict";
import { test } from "node:test";
import { navigationIndex } from "./keyboard.ts";

test("标签和设置的方向键循环移动，Home 和 End 直达首尾", () => {
  assert.equal(navigationIndex("ArrowLeft", 0, 4), 3);
  assert.equal(navigationIndex("ArrowUp", 2, 4), 1);
  assert.equal(navigationIndex("ArrowRight", 2, 4), 3);
  assert.equal(navigationIndex("ArrowDown", 3, 4), 0);
  assert.equal(navigationIndex("Home", 2, 4), 0);
  assert.equal(navigationIndex("End", 1, 4), 3);
  assert.equal(navigationIndex("ArrowDown", 0, 1), 0);
});

test("空列表、焦点在列表外和其他按键均不切换标签", () => {
  assert.equal(navigationIndex("Home", 0, 0), -1);
  assert.equal(navigationIndex("ArrowDown", -1, 4), -1);
  assert.equal(navigationIndex("End", 4, 4), -1);
  assert.equal(navigationIndex("Enter", 0, 4), -1);
});
