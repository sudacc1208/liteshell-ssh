import assert from "node:assert/strict";
import test from "node:test";
import { getPromptInitialValue, MessageDialogQueue } from "./messageDialogQueue.ts";

test("message dialogs are presented in FIFO order", async () => {
  const queue = new MessageDialogQueue();
  const first = queue.confirm({ title: "Confirm", message: "Proceed?", kind: "warning" });
  const second = queue.alert({ title: "Notice", message: "Saved" });
  const third = queue.prompt({ title: "Name", message: "Enter a name" });

  assert.equal(queue.getSnapshot().active?.title, "Confirm");
  assert.equal(queue.getSnapshot().pendingCount, 2);
  queue.confirmActive();
  assert.equal(await first, true);
  assert.equal(queue.getSnapshot().active?.title, "Notice");
  queue.dismissActive();
  await second;
  assert.equal(queue.getSnapshot().active?.title, "Name");
  queue.submitPrompt("folder");
  assert.equal(await third, "folder");
  assert.equal(queue.getSnapshot().active, null);
});

test("canceling a confirmation resolves false", async () => {
  const queue = new MessageDialogQueue();
  const result = queue.confirm({ title: "Delete", message: "Delete this item?", kind: "warning" });

  queue.dismissActive();

  assert.equal(await result, false);
});

test("prompt defaults are preserved and submitting an empty value returns an empty string", async () => {
  const queue = new MessageDialogQueue();
  const result = queue.prompt({ title: "Rename", message: "Enter a name", defaultValue: "current" });
  const request = queue.getSnapshot().active;

  assert.ok(request);
  assert.equal(getPromptInitialValue(request), "current");
  queue.submitPrompt("");
  assert.equal(await result, "");
});

test("canceling a prompt resolves null and a missing default starts empty", async () => {
  const queue = new MessageDialogQueue();
  const result = queue.prompt({ title: "New folder", message: "Enter a name" });
  const request = queue.getSnapshot().active;

  assert.ok(request);
  assert.equal(getPromptInitialValue(request), "");
  queue.dismissActive();
  assert.equal(await result, null);
});
