import assert from "node:assert/strict";
import test from "node:test";
import { dismissTransferFailures, transferFailureNotice } from "./transferNotices.ts";

const t = (text: string) => text;
const first = { id: "a", fileName: "test.txt" };
const second = { id: "b", fileName: "$&.txt" };

test("只重试一项时，混合结果改为提示原批次剩余的失败文件", () => {
  const batch = { ...transferFailureNotice(t, [first, second], 1), id: 1 };
  assert.match(batch.message, /已完成 1 个文件，2 个失败/);
  const remaining = dismissTransferFailures([batch], [first.id], t);
  assert.equal(remaining[0]?.id, batch.id);
  assert.equal(remaining[0]?.message, "失败文件：$&.txt。详情请查看传输队列。");
  assert.deepEqual(dismissTransferFailures(remaining, [second.id], t), []);
});

test("批量清除按记录编号区分同名文件，保留其他批次与普通通知", () => {
  const batch = { ...transferFailureNotice(t, [first, second]), id: 1 };
  const other = { ...transferFailureNotice(t, [{ ...first, id: "c" }]), id: 2 };
  const success = { id: 3, kind: "success" as const, title: "保存成功", message: "" };
  assert.match(batch.message, /2 个文件传输失败/);
  assert.deepEqual(dismissTransferFailures([batch, other, success], ["a", "b"], t), [other, success]);
});
