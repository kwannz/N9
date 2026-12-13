/**
 * 职责：停滞看门狗：按窗口判定代理是否停止产出，并编排最多 5 次从同一提示词重来。
 * 边界：只依赖 Effect 时钟与注入的探针；不接触线程服务、不执行脚本，由 P73 的代理端口接线。
 * 不变量：等待自身工具调用的时间不计入窗口；第 6 次尝试仍停滞时返回 exhausted；
 *          所有时间都走 Effect Clock，测试用 TestClock 驱动，不做真实等待。
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

/** Claude Code 未公布默认窗口；T4 自定为 2 分钟并在 3.7 对齐表登记为差异。 */
export const DEFAULT_STALL_WINDOW_MS = 120_000;
export const MAX_STALL_RESTARTS = 5;
export const DEFAULT_STALL_PROBE_INTERVAL_MS = 1_000;

/** 第 6 次尝试仍失败时 agent() 只会报这三类原因之一。 */
export const STALL_FAILURE_REASONS = ["stalled", "error", "usage_limit"] as const;
export type StallFailureReason = (typeof STALL_FAILURE_REASONS)[number];

export interface StallProbe {
  /** 自上次探测以来线程出现了新事件。 */
  readonly activity: boolean;
  /** 代理正在等自己的工具调用返回；这段时间不累计。 */
  readonly waitingOnTool: boolean;
}

export interface StallWatchOptions {
  readonly windowMs: number;
  readonly intervalMs?: number;
  readonly probe: Effect.Effect<StallProbe>;
}

export const resolveStallWindow = (requested?: number): number => {
  if (requested === undefined) return DEFAULT_STALL_WINDOW_MS;
  if (!Number.isFinite(requested)) return DEFAULT_STALL_WINDOW_MS;
  return requested <= 0 ? 0 : requested;
};

export const resolveStallInterval = (windowMs: number, intervalMs?: number): number => {
  const ceiling = Math.max(1, Math.floor(windowMs));
  const requested = intervalMs ?? DEFAULT_STALL_PROBE_INTERVAL_MS;
  return Math.max(1, Math.min(requested, ceiling));
};

/**
 * 每隔 interval 探测一次；工具调用进行中或有新事件时清零累计，否则累加到窗口。
 * 探针失败视为有新事件：看门狗不能因为读不到线程状态而误杀代理。
 */
export const watchForStall = Effect.fn("stall.watchForStall")(function* (
  options: StallWatchOptions,
) {
  const interval = resolveStallInterval(options.windowMs, options.intervalMs);
  let idleMs = 0;
  while (true) {
    yield* Effect.sleep(Duration.millis(interval));
    const probe = yield* options.probe.pipe(
      Effect.catchCause(() => Effect.succeed({ activity: true, waitingOnTool: false })),
    );
    if (probe.activity || probe.waitingOnTool) idleMs = 0;
    else idleMs += interval;
    if (idleMs >= options.windowMs) return "stalled" as const;
  }
});

export interface StallAttempt<R> {
  readonly run: Effect.Effect<R>;
  readonly probe: Effect.Effect<StallProbe>;
}

export type StallSupervision<R> =
  | { readonly kind: "value"; readonly value: R }
  | { readonly kind: "exhausted"; readonly attempts: number };

export interface StallSupervisorOptions<R> {
  readonly windowMs: number;
  readonly maxRestarts?: number;
  readonly intervalMs?: number;
  /** restarts 是已经重来的次数：首次尝试为 0。 */
  readonly startAttempt: (restarts: number) => Effect.Effect<StallAttempt<R>>;
  readonly onStall: (event: {
    readonly attempt: number;
    readonly restarts: number;
  }) => Effect.Effect<void>;
}

/**
 * 一次尝试跑赢看门狗就返回它的值；看门狗先到则中断这次尝试并重来。
 * raceFirst 会等被中断的一侧跑完 finalizer，因此子线程的 interrupt 一定先落。
 */
export const superviseStall = Effect.fn("stall.superviseStall")(function* <R>(
  options: StallSupervisorOptions<R>,
): Effect.fn.Return<StallSupervision<R>> {
  const maxRestarts = options.maxRestarts ?? MAX_STALL_RESTARTS;
  let restarts = 0;
  while (true) {
    const attempt = yield* options.startAttempt(restarts);
    const raced = yield* Effect.raceFirst(
      attempt.run.pipe(Effect.map((value) => ({ kind: "value" as const, value }))),
      watchForStall({
        windowMs: options.windowMs,
        ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
        probe: attempt.probe,
      }).pipe(Effect.map(() => ({ kind: "stalled" as const }))),
    );
    if (raced.kind === "value") return raced;
    if (restarts >= maxRestarts) return { kind: "exhausted", attempts: restarts + 1 };
    // Only actual restarts are announced; the sixth stall is the exhaustion itself.
    yield* options.onStall({ attempt: restarts + 1, restarts });
    restarts += 1;
  }
});

export const stallFailureMessage = (reason: StallFailureReason, detail: string): string =>
  `${reason}: ${detail}`;

export const stallExhaustedDetail = (attempts: number, windowMs: number): string =>
  `the agent kept stalling; gave up after ${attempts} attempts with a ${windowMs} ms stall window`;
