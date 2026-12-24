// 职责：守住设备码轮询循环的全称性质：任意回复序列下结局、等待间隔与退避都符合 RFC 8628 与网关契约。
// 边界：假计时器驱动真实循环；轮询回复由测试注入，不触网络。
// 不变量：每条 ∀ 性质都配非空 witness（含暂时不可达后批准、过期、拒绝、不可重试失败），避免前提不触发导致假绿。
import * as fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { GatewayDevicePollResult } from "@n9tools/contracts";

import { pollGatewayDeviceLogin } from "./gatewayDeviceLogin.ts";

/** The poller's longest wait while the gateway is unreachable. */
const MAX_BACKOFF_SECONDS = 60;

type Reply =
  | { readonly ok: true; readonly value: GatewayDevicePollResult }
  | {
      readonly ok: false;
      readonly failure: "network_error" | "gateway_error";
      readonly connectionLost?: boolean;
    };

const DONE: GatewayDevicePollResult = {
  _tag: "done",
  email: "u@x.com",
  configured: [],
  skipped: [],
};
const pending = (intervalSeconds: number): Reply => ({
  ok: true,
  value: { _tag: "pending", intervalSeconds },
});
const offline: Reply = { ok: false, failure: "network_error" };
/** The reply never arrived: the app was in the background while the user signed in in the browser. */
const dropped: Reply = { ok: false, failure: "gateway_error", connectionLost: true };
const keepsTheCode = (reply: Reply) =>
  !reply.ok && (reply.failure === "network_error" || reply.connectionLost === true);

const run = async (replies: ReadonlyArray<Reply>, expiresInSeconds = 1_000_000) => {
  const polledAt: number[] = [];
  let index = 0;
  const abort = new AbortController();
  const outcome = pollGatewayDeviceLogin({
    started: {
      deviceCode: "dev-1",
      userCode: "WDJB-MJHT",
      verificationUrl: "https://berserk.test/device",
      expiresInSeconds,
      intervalSeconds: 5,
    },
    signal: abort.signal,
    retryable: (failure) => failure === "network_error",
    poll: async () => {
      polledAt.push(vi.getMockedSystemTime()?.getTime() ?? Number.NaN);
      // Past the scripted replies the user never acts: the gateway keeps saying pending.
      return replies[index++] ?? pending(5);
    },
  });
  let settled = false;
  void outcome.then(() => (settled = true));
  // Past the script plus one pending reply, a sign-in nobody finishes is cancelled.
  while (!settled && polledAt.length <= replies.length + 1) {
    await vi.advanceTimersByTimeAsync(1_000);
  }
  abort.abort();
  return { outcome: await outcome, polledAt };
};

const replyArb: fc.Arbitrary<Reply> = fc.oneof(
  fc.integer({ min: 0, max: 30 }).map(pending),
  fc.constant(offline),
  fc.constant(dropped),
  fc.constant<Reply>({ ok: false, failure: "gateway_error" }),
  fc.constantFrom<Reply>(
    { ok: true, value: { _tag: "denied" } },
    { ok: true, value: { _tag: "expired" } },
    { ok: true, value: DONE },
  ),
);

describe("pollGatewayDeviceLogin", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("witness: keeps polling through outages with backoff, then finishes on approval", async () => {
    const { outcome, polledAt } = await run([
      offline,
      offline,
      pending(5),
      { ok: true, value: DONE },
    ]);
    expect(outcome).toEqual(DONE);
    // 5s first wait, then 10s and 20s after each outage, then back to the gateway's 5s.
    expect(polledAt).toEqual([5_000, 15_000, 35_000, 40_000]);
  });

  it("witness: a connection lost while the app is in the background does not end the sign-in", async () => {
    const { outcome, polledAt } = await run([dropped, dropped, { ok: true, value: DONE }]);
    expect(outcome).toEqual(DONE);
    expect(polledAt).toEqual([5_000, 15_000, 35_000]);
  });

  it("witness: a denial, an unretryable failure and the deadline each end the sign-in", async () => {
    expect((await run([pending(5), { ok: true, value: { _tag: "denied" } }])).outcome).toEqual({
      _tag: "denied",
    });
    expect((await run([offline, { ok: false, failure: "gateway_error" }])).outcome).toEqual({
      _tag: "failed",
      failure: "gateway_error",
    });
    const expired = await run([offline, offline, offline, offline, offline], 60);
    expect(expired.outcome).toEqual({ _tag: "expired" });
    expect(expired.polledAt.every((at) => at <= 60_000)).toBe(true);
  });

  it("∀ replies: ends on the first terminal reply, never spins, backs off only on outages", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(replyArb, { maxLength: 12 }), async (replies) => {
        vi.setSystemTime(0);
        const { outcome, polledAt } = await run(replies);
        const end = replies.findIndex(
          (reply) =>
            (reply.ok && reply.value._tag !== "pending") || (!reply.ok && !keepsTheCode(reply)),
        );
        if (end < 0) expect(outcome).toEqual({ _tag: "cancelled" });
        else {
          const last = replies[end]!;
          expect(outcome).toEqual(last.ok ? last.value : { _tag: "failed", failure: last.failure });
          expect(polledAt).toHaveLength(end + 1);
        }
        let expectedWait = 5;
        for (const [index, at] of polledAt.entries()) {
          const previous = index === 0 ? 0 : polledAt[index - 1]!;
          expect(at - previous).toBe(expectedWait * 1_000);
          expect(at - previous).toBeGreaterThanOrEqual(1_000);
          const reply = replies[index] ?? pending(5);
          expectedWait = reply.ok
            ? reply.value._tag === "pending"
              ? Math.max(1, reply.value.intervalSeconds)
              : expectedWait
            : Math.min(MAX_BACKOFF_SECONDS, expectedWait * 2);
        }
      }),
      { numRuns: 60 },
    );
  });
});
