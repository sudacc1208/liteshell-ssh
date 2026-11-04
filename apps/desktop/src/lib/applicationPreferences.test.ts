import assert from "node:assert/strict";
import test from "node:test";
import { resolveLoadedApplicationPreferences } from "./applicationPreferences.ts";

test("偏好读取晚于主题点击时保留用户选择并加载其他已保存偏好", () => {
  const result = resolveLoadedApplicationPreferences({ theme: "light", locale: "en_us" }, "dark");

  assert.deepEqual(result, { theme: "dark", locale: "en_us" });
});

test("没有待应用的主题选择时使用已保存偏好", () => {
  const result = resolveLoadedApplicationPreferences({ theme: "dark", locale: "en_us" }, null);

  assert.deepEqual(result, { theme: "dark", locale: "en_us" });
});
