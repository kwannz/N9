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
  | { readonly ok: false; readonly failure: F };

/**
 * Polls a started browser sign-in until the user approves, denies or lets it expire. Each poll
 * waits the interval the gateway last asked for; aborting `signal` resolves `cancelled`.
 */
export const pollGatewayDeviceLogin = <F>(options: {
  readonly started: GatewayDeviceStartResult;
  readonly poll: () => Promise<PollReply<F>>;
  readonly signal: AbortSignal;
}): Promise<GatewayDeviceLoginOutcome<F>> =>
  Effect.runPromiseExit(
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + options.started.expiresInSeconds * 1000;
      let intervalSeconds = options.started.intervalSeconds;
      while (true) {
        yield* Effect.sleep(Duration.seconds(intervalSeconds));
        if ((yield* Clock.currentTimeMillis) > deadline) return { _tag: "expired" } as const;
        const reply = yield* Effect.promise(options.poll);
        if (!reply.ok) return { _tag: "failed", failure: reply.failure } as const;
        if (reply.value._tag !== "pending") return reply.value;
        intervalSeconds = reply.value.intervalSeconds;
      }
    }),
    { signal: options.signal },
  ).then((exit): GatewayDeviceLoginOutcome<F> =>
    Exit.isSuccess(exit) && !options.signal.aborted ? exit.value : { _tag: "cancelled" },
  );
