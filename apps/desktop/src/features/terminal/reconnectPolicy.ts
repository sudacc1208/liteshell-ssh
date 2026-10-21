export const MAX_AUTO_RECONNECT_ATTEMPTS = 5;

export type ReconnectPlan =
  | { kind: "stopped" }
  | { kind: "exhausted" }
  | { kind: "retry"; attempt: number; delayMs: number };

export type ReconnectTimerDriver = {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(timerId: number): void;
};

export type ReconnectCallbacks = {
  onScheduled(attempt: number, delayMs: number): void;
  onRetry(): void;
  onExhausted(): void;
};

export type ReconnectScheduleResult = "stopped" | "pending" | "scheduled" | "exhausted";

/** 计算 SSH 会话下一次自动重连策略 */
export function planReconnect(attempts: number, enabled: boolean, disposed: boolean): ReconnectPlan {
  if (!enabled || disposed) return { kind: "stopped" };
  if (attempts >= MAX_AUTO_RECONNECT_ATTEMPTS) return { kind: "exhausted" };

  const attempt = attempts + 1;
  return {
    kind: "retry",
    attempt,
    delayMs: Math.min(1000 * (2 ** (attempt - 1)), 16000),
  };
}

/** 管理 SSH 会话重连计时器与稳定连接后的次数重置 */
export class ReconnectScheduler {
  private attempts = 0;
  private retryTimer: number | null = null;
  private stableTimer: number | null = null;
  private readonly timers: ReconnectTimerDriver;

  constructor(timers: ReconnectTimerDriver) {
    this.timers = timers;
  }

  schedule(
    enabled: boolean,
    disposed: boolean,
    callbacks: ReconnectCallbacks,
  ): ReconnectScheduleResult {
    const plan = planReconnect(this.attempts, enabled, disposed);
    if (plan.kind === "stopped") return "stopped";
    if (this.retryTimer !== null) return "pending";
    if (plan.kind === "exhausted") {
      callbacks.onExhausted();
      return "exhausted";
    }

    this.attempts = plan.attempt;
    callbacks.onScheduled(plan.attempt, plan.delayMs);
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      callbacks.onRetry();
    }, plan.delayMs);
    return "scheduled";
  }

  resetAttempts(): void {
    this.attempts = 0;
  }

  cancelRetry(resetAttempts: boolean): void {
    if (this.retryTimer !== null) this.timers.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (resetAttempts) this.resetAttempts();
  }

  resetAttemptsAfter(delayMs: number): void {
    this.cancelStableReset();
    this.stableTimer = this.timers.setTimeout(() => {
      this.attempts = 0;
      this.stableTimer = null;
    }, delayMs);
  }

  cancelStableReset(): void {
    if (this.stableTimer !== null) this.timers.clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }

  dispose(): void {
    this.cancelRetry(false);
    this.cancelStableReset();
  }
}
