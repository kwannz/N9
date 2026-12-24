// 职责：网关浏览器登录（设备码，RFC 8628）的轮询循环，web/desktop/mobile/mobile-nitro 共用。
// 边界：纯客户端调度；每次轮询与失败分类由调用方注入，网关报文只经服务端 devicePoll。
// 不变量：pending/slow_down 按网关给的间隔继续；网关暂不可达或与 N9 服务端断连（手机切到浏览器时常见）按指数退避继续、不超过设备码有效期；
// denied/expired/不可重试失败立即结束；每次等待至少 1 秒，绝不空转；中止后只回 cancelled。
import type { GatewayDevicePollResult, GatewayDeviceStartResult } from "@n9tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

export type GatewayDeviceLoginOutcome<F> =
  | Exclude<GatewayDevicePollResult, { readonly _tag: "pending" }>
  | { readonly _tag: "failed"; readonly failure: F }
  | { readonly _tag: "cancelled" };

type PollReply<F> =
  | { readonly ok: true; readonly value: GatewayDevicePollResult }
  | {
      readonly ok: false;
      readonly failure: F;
      /** The reply was lost with the connection to the N9 server, so nothing says the code is spent. */
      readonly connectionLost?: boolean;
    };

/** Longest wait between polls while the gateway is unreachable. */
const DEVICE_POLL_MAX_BACKOFF_SECONDS = 60;

/**
 * Polls a started browser sign-in until the user approves, denies or lets it expire. Each poll
 * waits the interval the gateway last asked for; a `retryable` failure or a lost connection doubles
 * the wait instead of ending the sign-in. Aborting `signal` resolves `cancelled`.
 */
export const pollGatewayDeviceLogin = <F>(options: {
  readonly started: GatewayDeviceStartResult;
  readonly poll: () => Promise<PollReply<F>>;
  /** A failure that leaves the device code usable (the gateway was briefly unreachable). */
  readonly retryable: (failure: F) => boolean;
  readonly signal: AbortSignal;
}): Promise<GatewayDeviceLoginOutcome<F>> =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + options.started.expiresInSeconds * 1000;
      let intervalSeconds = Math.max(1, options.started.intervalSeconds);
      while (true) {
        yield* Effect.sleep(Duration.seconds(intervalSeconds));
        if ((yield* Clock.currentTimeMillis) > deadline) return { _tag: "expired" } as const;
        const reply = yield* Effect.promise(options.poll);
        if (!reply.ok) {
          if (reply.connectionLost !== true && !options.retryable(reply.failure)) {
            return { _tag: "failed", failure: reply.failure } as const;
          }
          intervalSeconds = Math.min(DEVICE_POLL_MAX_BACKOFF_SECONDS, intervalSeconds * 2);
          continue;
        }
        if (reply.value._tag !== "pending") return reply.value;
        intervalSeconds = Math.max(1, reply.value.intervalSeconds);
      }
    }),
    { signal: options.signal },
  ).then((exit): GatewayDeviceLoginOutcome<F> =>
    Exit.isSuccess(exit) && !options.signal.aborted ? exit.value : { _tag: "cancelled" },
  );
