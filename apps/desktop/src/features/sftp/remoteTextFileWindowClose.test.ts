import assert from "node:assert/strict";
import test from "node:test";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { CloseRequestedEvent, Window } from "@tauri-apps/api/window";
import { listenForRemoteTextFileWindowClose } from "./remoteTextFileWindowClose.ts";

function createWindow() {
  let handler: ((event: CloseRequestedEvent) => void | Promise<void>) | undefined;
  let destroyed = false;
  let destroyCalls = 0;
  const window = {
    destroy: async () => { destroyCalls += 1; destroyed = true; },
    onCloseRequested: async (nextHandler: (event: CloseRequestedEvent) => void | Promise<void>): Promise<UnlistenFn> => {
      handler = nextHandler;
      return () => { handler = undefined; };
    },
  };
  return {
    window: window as unknown as Pick<Window, "destroy" | "onCloseRequested">,
    get destroyed() { return destroyed; },
    get destroyCalls() { return destroyCalls; },
    requestClose: async () => {
      assert.ok(handler, "close handler should be registered");
      let prevented = false;
      await handler({ preventDefault: () => { prevented = true; } } as unknown as CloseRequestedEvent);
      if (!prevented) destroyed = true;
      return prevented;
    },
  };
}

test("close approval cannot discard edits made while the dialog was open", async () => {
  const fakeWindow = createWindow();
  let state = { isEditing: true, content: "changed", originalContents: "original", isSaving: false };
  await listenForRemoteTextFileWindowClose(fakeWindow.window, () => state, async () => {
    state = { ...state, content: "newer edit" };
    return true;
  }, () => assert.fail("unexpected error"));
  await fakeWindow.requestClose();
  assert.equal(fakeWindow.destroyed, false);
});

test("save started during close approval keeps the window alive", async () => {
  const fakeWindow = createWindow();
  let state = { isEditing: true, content: "changed", originalContents: "original", isSaving: false };
  await listenForRemoteTextFileWindowClose(fakeWindow.window, () => state, async () => {
    state = { ...state, isSaving: true };
    return true;
  }, () => assert.fail("unexpected error"));
  await fakeWindow.requestClose();
  assert.equal(fakeWindow.destroyed, false);
});

test("clean preview lets the native window close without intercepting it", async () => {
  const fakeWindow = createWindow();
  await listenForRemoteTextFileWindowClose(
    fakeWindow.window,
    () => ({ isEditing: false, content: "text", originalContents: "text", isSaving: false }),
    async () => true,
    () => assert.fail("clean close should not report an error"),
  );

  assert.equal(await fakeWindow.requestClose(), false);
  assert.equal(fakeWindow.destroyed, true);
  assert.equal(fakeWindow.destroyCalls, 0);
});

test("dirty preview asks before closing and destroys only after approval", async () => {
  const fakeWindow = createWindow();
  let confirmCalls = 0;
  await listenForRemoteTextFileWindowClose(
    fakeWindow.window,
    () => ({ isEditing: true, content: "changed", originalContents: "original", isSaving: false }),
    async () => { confirmCalls += 1; return true; },
    () => assert.fail("approved close should not report an error"),
  );

  assert.equal(await fakeWindow.requestClose(), true);
  assert.equal(confirmCalls, 1);
  assert.equal(fakeWindow.destroyed, true);
  assert.equal(fakeWindow.destroyCalls, 1);
});

test("canceling a dirty preview keeps the window open", async () => {
  const fakeWindow = createWindow();
  await listenForRemoteTextFileWindowClose(
    fakeWindow.window,
    () => ({ isEditing: true, content: "changed", originalContents: "original", isSaving: false }),
    async () => false,
    () => assert.fail("canceling close should not report an error"),
  );

  assert.equal(await fakeWindow.requestClose(), true);
  assert.equal(fakeWindow.destroyed, false);
  assert.equal(fakeWindow.destroyCalls, 0);
});

test("saving preview cannot be closed", async () => {
  const fakeWindow = createWindow();
  let confirmCalls = 0;
  await listenForRemoteTextFileWindowClose(
    fakeWindow.window,
    () => ({ isEditing: true, content: "changed", originalContents: "original", isSaving: true }),
    async () => { confirmCalls += 1; return true; },
    () => assert.fail("saving close should not report an error"),
  );

  assert.equal(await fakeWindow.requestClose(), true);
  assert.equal(confirmCalls, 0);
  assert.equal(fakeWindow.destroyed, false);
});
