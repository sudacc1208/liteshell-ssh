import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconnectScheduler, planReconnect, type ReconnectCallbacks, type ReconnectTimerDriver } from "./reconnectPolicy.ts";

class FakeTimers implements ReconnectTimerDriver {
  private nextId = 1;
  private readonly pending = new Map<number, { callback: () => void; delayMs: number }>();

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextId++;
    this.pending.set(id, { callback, delayMs });
    return id;
  }

  clearTimeout(timerId: number): void {
    this.pending.delete(timerId);
  }

  runNext(): number {
    const next = this.pending.entries().next().value;
    assert.ok(next, "expected a pending timer");
    const [id, timer] = next;
    this.pending.delete(id);
    timer.callback();
    return timer.delayMs;
  }

  get pendingCount(): number {
    return this.pending.size;
  }
}

test("按 1、2、4、8、16 秒退避，五次后停止", () => {
  const timers = new FakeTimers();
  const scheduler = new ReconnectScheduler(timers);
  const scheduled: Array<[number, number]> = [];
  let retries = 0;
  let exhausted = 0;
  const callbacks: ReconnectCallbacks = {
    onScheduled: (attempt, delayMs) => scheduled.push([attempt, delayMs]),
    onRetry: () => retries++,
    onExhausted: () => exhausted++,
  };

  for (const delayMs of [1000, 2000, 4000, 8000, 16000]) {
    assert.equal(scheduler.schedule(true, false, callbacks), "scheduled");
    assert.equal(scheduler.schedule(true, false, callbacks), "pending");
    assert.equal(timers.runNext(), delayMs);
  }

  assert.equal(scheduler.schedule(true, false, callbacks), "exhausted");
  assert.deepEqual(scheduled, [[1, 1000], [2, 2000], [3, 4000], [4, 8000], [5, 16000]]);
  assert.equal(retries, 5);
  assert.equal(exhausted, 1);
  scheduler.dispose();
});

test("禁用自动重连或会话已卸载时不创建重试", () => {
  const timers = new FakeTimers();
  const scheduler = new ReconnectScheduler(timers);
  const callbacks: ReconnectCallbacks = {
    onScheduled: () => assert.fail("a stopped scheduler must not announce a retry"),
    onRetry: () => assert.fail("a stopped scheduler must not reconnect"),
    onExhausted: () => assert.fail("a stopped scheduler must not report exhaustion"),
  };

  assert.equal(scheduler.schedule(false, false, callbacks), "stopped");
  assert.equal(scheduler.schedule(true, true, callbacks), "stopped");
  assert.equal(timers.pendingCount, 0);
  scheduler.dispose();
});

test("取消待执行重试后会清除计时器并重置次数", () => {
  const timers = new FakeTimers();
  const scheduler = new ReconnectScheduler(timers);
  const attempts: number[] = [];
  const callbacks: ReconnectCallbacks = {
    onScheduled: (attempt) => attempts.push(attempt),
    onRetry: () => assert.fail("a cancelled retry must not run"),
    onExhausted: () => assert.fail("retry count should have been reset"),
  };

  assert.equal(scheduler.schedule(true, false, callbacks), "scheduled");
  scheduler.cancelRetry(true);
  assert.equal(timers.pendingCount, 0);
  assert.equal(scheduler.schedule(true, false, callbacks), "scheduled");
  assert.deepEqual(attempts, [1, 1]);
  scheduler.dispose();
  assert.equal(timers.pendingCount, 0);
});

test("连接稳定后重置重试次数，断线时取消尚未完成的稳定计时", () => {
  const timers = new FakeTimers();
  const scheduler = new ReconnectScheduler(timers);
  const attempts: number[] = [];
  const callbacks: ReconnectCallbacks = {
    onScheduled: (attempt) => attempts.push(attempt),
    onRetry: () => {},
    onExhausted: () => assert.fail("retry limit should not be reached"),
  };

  scheduler.schedule(true, false, callbacks);
  timers.runNext();
  scheduler.schedule(true, false, callbacks);
  timers.runNext();
  scheduler.resetAttemptsAfter(30000);
  scheduler.cancelStableReset();
  assert.equal(timers.pendingCount, 0);
  scheduler.schedule(true, false, callbacks);
  assert.deepEqual(attempts, [1, 2, 3]);
  timers.runNext();

  scheduler.resetAttemptsAfter(30000);
  assert.equal(timers.runNext(), 30000);
  scheduler.schedule(true, false, callbacks);
  assert.deepEqual(attempts, [1, 2, 3, 1]);
  scheduler.dispose();
});

test("退避计划尊重开关与卸载状态", () => {
  assert.deepEqual(planReconnect(0, false, false), { kind: "stopped" });
  assert.deepEqual(planReconnect(0, true, true), { kind: "stopped" });
});
