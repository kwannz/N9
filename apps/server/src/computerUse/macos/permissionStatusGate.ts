// 职责：限制助手授权状态的读取频率，并决定哪些旧结果还能复用。
// 边界：只管时间与复用；真正的读取由调用方传入，不了解助手或界面。
// 不变量：两次读取的启动至少相隔 5 秒；普通读取绝不返回请求之前的拒绝、错误或锁屏结果，
//         否则用户刚授权或解锁后仍会看到“未授权”。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerUseError, ComputerUsePermission } from "@n9tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Semaphore from "effect/Semaphore";

const LAUNCH_FLOOR_MS = 5_000;
// A read already running for longer than this may predate a grant.
const FRESH_JOIN_MS = 300;

export interface PermissionStatus {
  readonly permissions: ReadonlyArray<ComputerUsePermission>;
  readonly sessionLocked?: boolean;
}

/** Unlike the wall clock, never jumps when the user or NTP changes the time. */
export const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) =>
  Number(nanos / 1_000_000n),
);

export const make = Effect.fn("computerUse.macos.makePermissionStatusGate")(function* (
  probe: Effect.Effect<PermissionStatus, ComputerUseError>,
) {
  const turn = yield* Semaphore.make(1);
  let launchedAt = Number.NEGATIVE_INFINITY;
  let completed = 0;
  let generation = 0;
  let last:
    | {
        readonly exit: Exit.Exit<PermissionStatus, ComputerUseError>;
        readonly launchedAt: number;
        readonly order: number;
      }
    | undefined;

  const request = Effect.fnUntraced(function* (kind: "read" | "peek") {
    const arrivedAt = yield* monotonicMillis;
    const completedBefore = completed;
    const reusable = (now: number) => {
      if (last === undefined) return undefined;
      const { exit } = last;
      const answersThisRequest =
        last.order > completedBefore &&
        (kind === "peek" || last.launchedAt >= arrivedAt - FRESH_JOIN_MS);
      const stillTrue =
        now < last.launchedAt + LAUNCH_FLOOR_MS &&
        Exit.isSuccess(exit) &&
        exit.value.sessionLocked !== true &&
        (kind === "peek" || exit.value.permissions.every(({ granted }) => granted));
      return answersThisRequest || stillTrue ? exit : undefined;
    };

    const known = reusable(arrivedAt);
    if (known !== undefined) return yield* known;
    return yield* turn.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* monotonicMillis;
        const answered = reusable(now);
        if (answered !== undefined) return yield* answered;
        const wait = launchedAt + LAUNCH_FLOOR_MS - now;
        if (wait > 0) yield* Effect.sleep(wait);
        const startedAt = yield* monotonicMillis;
        const startedIn = generation;
        launchedAt = startedAt;
        const exit = yield* Effect.exit(probe);
        completed += 1;
        if (startedIn === generation) last = { exit, launchedAt: startedAt, order: completed };
        return yield* exit;
      }),
    );
  });

  return {
    /** A full grant from the last 5 seconds, or a new read. */
    read: request("read"),
    /** Also accepts a recent denial, so opening the setup window does not wait for another read. */
    peek: request("peek"),
    /** The grants changed: nothing read before now may be served again. */
    invalidate: Effect.sync(() => {
      generation += 1;
      last = undefined;
    }),
  };
});
