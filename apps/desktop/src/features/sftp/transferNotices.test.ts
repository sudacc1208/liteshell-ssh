import assert from "node:assert/strict";
import test from "node:test";
import { dismissTransferFailures, transferErrorText, transferFailureNotice } from "./transferNotices.ts";

const t = (text: string) => text;
const first = { id: "a", fileName: "test.txt" };
const second = { id: "b", fileName: "$&.txt" };

test("解释传输中断和超时，保留临时文件清理失败的具体信息", () => {
  assert.equal(transferErrorText("读取传输数据失败：Timeout"), "传输超时，请检查网络后重试。");
  assert.equal(transferErrorText("写入传输数据失败：session closed"), "文件传输连接已断开，请重试。");
  const cleanup = "刷新传输数据失败：Timeout；远程临时文件未能清理：/tmp/backup";
  assert.equal(transferErrorText(cleanup), cleanup);
});

test("仅有可用断点时说明可以继续，保留需要人工核对的错误详情", () => {
  const interrupted = "连接已断开，进度已保留。重连后可继续传输。";
  assert.equal(transferErrorText("读取传输数据失败：session closed", true), interrupted);
  assert.equal(transferErrorText("远程文件写入未能完成：session closed", true), interrupted);
  assert.equal(transferErrorText("无法验证文件断点：Timeout", true), "传输超时，进度已保留。网络恢复后可继续传输。");
  const detail = "写入传输数据失败：session closed；请检查远程临时文件：/tmp/partial";
  assert.equal(transferErrorText(detail, true), detail);
});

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
