import assert from "node:assert/strict";
import test from "node:test";
import type { CloseRequestedEvent, Window } from "@tauri-apps/api/window";
import { listenForMainWindowClose } from "./mainWindowClose.ts";

function createMainWindow() {
  let handler: Parameters<Window["onCloseRequested"]>[0] | undefined;
  const calls: string[] = [];
  const main: Pick<Window, "onCloseRequested" | "destroy"> = {
    onCloseRequested: async (listener) => {
      handler = listener;
      return () => { handler = undefined; };
    },
    destroy: async () => { calls.push("destroy"); },
  };
  const request = async () => {
    assert.ok(handler);
    await handler({ preventDefault: () => calls.push("prevent") } as unknown as CloseRequestedEvent);
  };
  return { main, calls, request };
}

test("标题栏和系统连续请求关闭时立即阻止默认动作，只检查和退出一次", async () => {
  const { main, calls, request } = createMainWindow();
  let checks = 0;
  const dispose = listenForMainWindowClose(main, async () => { checks++; return true; }, (reason) => assert.fail(String(reason)));
  const first = request();
  const second = request();
  assert.deepEqual(calls, ["prevent", "prevent"]);
  await Promise.all([first, second]);
  assert.equal(checks, 1);
  assert.deepEqual(calls, ["prevent", "prevent", "destroy"]);
  dispose();
});

test("取消和系统关闭失败后仍可重新检查并正常退出", async () => {
  const { main, calls, request } = createMainWindow();
  let checks = 0;
  const errors: unknown[] = [];
  const destroy = main.destroy;
  main.destroy = async () => { throw new Error("window busy"); };
  const dispose = listenForMainWindowClose(main, async () => ++checks > 1, (reason) => errors.push(reason));
  await request();
  assert.equal(errors.length, 0);
  await request();
  assert.match(String(errors[0]), /window busy/);
  main.destroy = destroy;
  await request();
  assert.equal(checks, 3);
  assert.deepEqual(calls, ["prevent", "prevent", "prevent", "destroy"]);
  dispose();
});

test("组件卸载后异步返回的确认不能关闭新工作区", async () => {
  const { main, calls, request } = createMainWindow();
  const dispose = listenForMainWindowClose(main, async () => true, (reason) => assert.fail(String(reason)));
  const closing = request();
  dispose();
  await closing;
  assert.deepEqual(calls, ["prevent"]);
});
