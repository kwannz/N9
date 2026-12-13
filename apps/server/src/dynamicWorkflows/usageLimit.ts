/**
 * 职责：用量上限等待策略：把 provider 的 usage_limit 变成「等重置后重试」或「判失败」。
 * 边界：只做策略与等待；不读线程服务，不执行脚本；当前时间与睡眠都走 Effect Clock。
 * 不变量：一次运行最多等两次；重置时间缺失或超过 24 小时直接失败；并发的失败共享同一次等待。
 */
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

export const MAX_USAGE_LIMIT_WAITS = 2;
export const MAX_USAGE_LIMIT_WAIT_MS = 24 * 60 * 60 * 1000;

export interface UsageLimitFailure {
  /** provider 给出的重置时间；`null` 表示认出了上限但没给重置时间。 */
  readonly resetAt: string | null;
}

export type UsageLimitPlan =
  | {
      readonly kind: "wait";
      readonly resetAtMs: number;
      readonly waitMs: number;
      readonly waitsSoFar: number;
    }
  | { readonly kind: "fail"; readonly reason: string };

export type UsageLimitDecision =
  | { readonly kind: "retry"; readonly waited: boolean; readonly resetAtMs: number }
  | { readonly kind: "fail"; readonly reason: string };

export const planUsageLimitWait = (input: {
  readonly waitsSoFar: number;
  readonly resetAt: string | null | undefined;
  readonly nowMs: number;
}): UsageLimitPlan => {
  if (input.waitsSoFar >= MAX_USAGE_LIMIT_WAITS) {
    return {
      kind: "fail",
      reason: `this run already waited ${MAX_USAGE_LIMIT_WAITS} times for a usage limit reset`,
    };
  }
  if (input.resetAt === null || input.resetAt === undefined) {
    return {
      kind: "fail",
      reason:
        "the provider reported a usage limit without a reset time, so this run cannot wait for it",
    };
  }
  const resetAtMs = Date.parse(input.resetAt);
  if (!Number.isFinite(resetAtMs)) {
    return {
      kind: "fail",
      reason: `the provider reported an unreadable usage limit reset time: ${input.resetAt}`,
    };
  }
  const waitMs = resetAtMs - input.nowMs;
  if (waitMs > MAX_USAGE_LIMIT_WAIT_MS) {
    return {
      kind: "fail",
      reason: `the usage limit resets more than 24 hours from now (${input.resetAt}), so this run will not wait`,
    };
  }
  return {
    kind: "wait",
    resetAtMs,
    waitMs: Math.max(0, waitMs),
    waitsSoFar: input.waitsSoFar,
  };
};

/**
 * Ends the automatic usage-limit pause. A person's pause outlives it, so while userPaused the
 * runtime must not resume at all: resuming first would start queued agents before pausing again.
 */
export function releaseUsageLimitPause(input: {
  readonly userPaused: boolean;
  readonly runtime: { resume(): void } | undefined;
}): void {
  if (!input.userPaused) input.runtime?.resume();
}

export interface UsageLimitGateOptions {
  /** 等待开始与结束时的观察点；异常不得破坏等待。 */
  readonly onWait?: (resetAtMs: number) => void;
  readonly onResume?: () => void;
}

const safeObserve = (operation: (() => void) | undefined): void => {
  try {
    operation?.();
  } catch {
    // 观察者不得破坏等待。
  }
};

/**
 * 每个运行一个实例。第一个撞上上限的代理负责等待；同一重置窗口内的其他代理加入等待，
 * 不重复计数。等待被中断（运行停止）时唤醒加入者，避免它们挂在永远不会完成的 Deferred 上。
 */
export class UsageLimitGate {
  private readonly options: UsageLimitGateOptions;
  private waits = 0;
  private episode:
    | { readonly resetAtMs: number; readonly done: Deferred.Deferred<void> }
    | undefined;

  constructor(options: UsageLimitGateOptions = {}) {
    this.options = options;
  }

  get waitsUsed(): number {
    return this.waits;
  }

  get waitingUntil(): number | undefined {
    return this.episode?.resetAtMs;
  }

  enter(failure: UsageLimitFailure): Effect.Effect<UsageLimitDecision> {
    const self = this;
    return Effect.gen(function* () {
      // Do every yield before the episode check-and-set below: two agents that hit the same
      // window must share one wait, and an interleaved Clock read would let both open one.
      const nowMs = yield* Clock.currentTimeMillis;
      const done = yield* Deferred.make<void>();
      const joined = self.episode;
      if (joined !== undefined) {
        yield* Deferred.await(joined.done);
        return { kind: "retry" as const, waited: false, resetAtMs: joined.resetAtMs };
      }
      const plan = planUsageLimitWait({
        waitsSoFar: self.waits,
        resetAt: failure.resetAt,
        nowMs,
      });
      if (plan.kind === "fail") return plan;
      self.episode = { resetAtMs: plan.resetAtMs, done };
      self.waits += 1;
      safeObserve(() => self.options.onWait?.(plan.resetAtMs));
      const clear = Effect.sync(() => {
        if (self.episode?.done === done) self.episode = undefined;
      });
      const sleep = plan.waitMs <= 0 ? Effect.yieldNow : Effect.sleep(Duration.millis(plan.waitMs));
      yield* sleep.pipe(
        Effect.onInterrupt(() =>
          clear.pipe(Effect.andThen(Deferred.succeed(done, undefined).pipe(Effect.ignore))),
        ),
      );
      yield* clear;
      yield* Deferred.succeed(done, undefined);
      safeObserve(self.options.onResume);
      return { kind: "retry" as const, waited: true, resetAtMs: plan.resetAtMs };
    });
  }
}
