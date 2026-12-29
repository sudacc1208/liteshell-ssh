import assert from "node:assert/strict";
import test from "node:test";
import type { FileTransferStatus, QueuedFileTransfer } from "../sftp/transferTypes.ts";
import { checkWorkspaceClose, type CloseSession } from "./workspaceClose.ts";

function session(clientKey: string, hasRunningTask = false): CloseSession {
  return { clientKey, sessionId: clientKey + "-id", attempt: 0, hasRunningTask, host: { id: "shared" } };
}

function transfer(sessionKey: string, status: FileTransferStatus): QueuedFileTransfer {
  return {
    sessionKey, status, id: "transfer", hostName: "host", fileName: "file", direction: "upload",
    transferredBytes: 0, totalBytes: null, error: "",
    request: {
      connectionId: "shared", sessionId: sessionKey + "-id", transferId: "transfer",
      direction: "upload", remotePath: "/file", overwrite: false,
    },
  };
}

function workspace(...sessions: CloseSession[]) {
  return {
    sessions: { current: sessions },
    transfers: { current: [] as QueuedFileTransfer[] },
    countPreviews: async () => 0,
    confirmTasks: async () => assert.fail("不应请求关闭确认"),
  };
}

test("关闭同一主机的其他标签不受影响，退出时检查全部未完成传输", async () => {
  const state = workspace(session("first"), session("second"));
  state.transfers.current = [
    transfer("first", "failed"), transfer("first", "completed"), transfer("first", "cancelled"),
    transfer("second", "running"), transfer("second", "queued"), transfer("second", "cancelling"),
  ];
  assert.deepEqual(await checkWorkspaceClose(state, "first"), { kind: "allowed" });
  const blocked = { kind: "transfers", count: 3, sessionKey: "second" };
  assert.deepEqual(await checkWorkspaceClose(state, "second"), blocked);
  assert.deepEqual(await checkWorkspaceClose(state), blocked);
});

test("没有活动标签时也检查独立文件窗口，枚举失败不能继续退出", async () => {
  const state = workspace();
  assert.deepEqual(await checkWorkspaceClose({ ...state, countPreviews: async () => 1 }), { kind: "previews", count: 1 });
  await assert.rejects(checkWorkspaceClose({
    ...state, countPreviews: async () => { throw new Error("窗口不可用"); },
  }), /窗口不可用/);
});

test("保存成功且有断点的暂停项允许关标签和退出，未保存、丢失编号及活动传输仍阻止关闭", async () => {
  const state = workspace(session("a"), session("b"));
  const paused = transfer("a", "paused");
  const saved = { ...paused, persisted: true, request: { ...paused.request, resumeId: "saved" } };
  state.transfers.current = [saved];
  assert.deepEqual(await checkWorkspaceClose(state, "a"), { kind: "allowed" });
  assert.deepEqual(await checkWorkspaceClose(state), { kind: "allowed" });
  for (const row of [paused, { ...saved, persisted: false }, { ...paused, persisted: true }]) {
    state.transfers.current = [saved, row];
    const blocked = { kind: "transfers", count: 1, sessionKey: "a", unsavedResume: true };
    assert.deepEqual(await checkWorkspaceClose(state, "a"), blocked);
    assert.deepEqual(await checkWorkspaceClose(state), blocked);
    assert.deepEqual(await checkWorkspaceClose(state, "b"), { kind: "allowed" });
  }
  for (const status of ["queued", "running", "pausing", "cancelling"] as const) {
    state.transfers.current = [{ ...saved, status }];
    assert.equal((await checkWorkspaceClose(state)).kind, "transfers");
  }
});

test("等待关闭检查期间手动恢复传输时，原来的暂停状态不再允许关闭", async () => {
  const state = workspace(session("a"));
  const paused = transfer("a", "paused");
  const saved = { ...paused, persisted: true, request: { ...paused.request, resumeId: "saved" } };
  state.transfers.current = [saved];
  const result = await checkWorkspaceClose({
    ...state, countPreviews: async () => { state.transfers.current = [{ ...saved, status: "running" }]; return 0; },
  }, "a");
  assert.equal(result.kind, "transfers");
});

test("枚举文件窗口时新增传输会阻止关闭标签", async () => {
  const state = workspace(session("a"));
  const result = await checkWorkspaceClose({
    ...state,
    countPreviews: async (key) => {
      assert.equal(key, "a");
      state.transfers.current = [transfer("a", "queued")];
      return 0;
    },
  }, "a");
  assert.equal(result.kind, "transfers");
});

test("退出只合并确认有任务的会话，取消后保留工作区", async () => {
  const state = workspace(session("a", true), session("b"), session("c", true));
  const seen: string[][] = [];
  const check = (answer: boolean) => checkWorkspaceClose({
    ...state,
    confirmTasks: async (running) => {
      seen.push(running.map((s) => s.clientKey));
      return answer;
    },
  });
  assert.equal((await check(false)).kind, "cancelled");
  assert.equal((await check(true)).kind, "allowed");
  assert.deepEqual(seen, [["a", "c"], ["a", "c"]]);
});

test("确认期间打开文件或开始传输都要重新检查", async () => {
  const state = workspace(session("a", true));
  let previews = 0;
  const file = await checkWorkspaceClose({
    ...state, countPreviews: async () => previews, confirmTasks: async () => { previews++; return true; },
  }, "a");
  assert.equal(file.kind, "previews");
  const upload = await checkWorkspaceClose({
    ...state, confirmTasks: async () => { state.transfers.current = [transfer("a", "running")]; return true; },
  });
  assert.equal(upload.kind, "transfers");
});

test("同一标签重连、其他标签开始执行命令或新增连接时旧确认作废", async () => {
  const busy = session("a", true);
  const idle = session("b");
  for (const latest of [
    [{ ...busy, attempt: 1 }, idle],
    [{ ...busy, sessionId: "reconnected" }, idle],
    [busy, { ...idle, hasRunningTask: true }],
    [busy, idle, session("c")],
  ]) {
    const state = workspace(busy, idle);
    const result = await checkWorkspaceClose({
      ...state, confirmTasks: async () => { state.sessions.current = latest; return true; },
    });
    assert.equal(result.kind, "changed");
  }
});
