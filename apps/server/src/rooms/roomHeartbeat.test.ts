import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  askDeadlineAction,
  deriveMemberHealth,
  dueHeartbeatSlot,
  isNoReply,
  nextHeartbeatAt,
} from "./roomHeartbeat.ts";

// A fixed offset keeps slot math independent of the machine running the tests.
const at = (iso: string) => DateTime.makeZonedUnsafe(iso, { timeZone: "+08:00" });
const everyFour = { enabled: true, preset: "every-4h", weekdaysOnly: true } as const;

describe("room heartbeat rules", () => {
  it.effect("fires only inside a slot's grace window and never on a weekend", () =>
    Effect.sync(() => {
      // 2026-12-14 is a Monday.
      assert.strictEqual(
        dueHeartbeatSlot(everyFour, at("2026-12-14T12:10:00+08:00"))?.key,
        "2026-12-14T12",
      );
      assert.isNull(dueHeartbeatSlot(everyFour, at("2026-12-14T12:20:00+08:00")));
      assert.isNull(dueHeartbeatSlot(everyFour, at("2026-12-14T03:00:00+08:00")));
      assert.isNull(dueHeartbeatSlot(everyFour, at("2026-12-19T12:05:00+08:00")));
      assert.isNotNull(
        dueHeartbeatSlot({ ...everyFour, weekdaysOnly: false }, at("2026-12-19T12:05:00+08:00")),
      );
      assert.isNull(
        dueHeartbeatSlot({ ...everyFour, enabled: false }, at("2026-12-14T12:00:00+08:00")),
      );
    }),
  );

  it.effect("the next slot skips the night and the weekend", () =>
    Effect.sync(() => {
      const next = nextHeartbeatAt(everyFour, at("2026-12-18T21:00:00+08:00"));
      assert.strictEqual(
        next === null ? null : DateTime.formatIso(next),
        "2026-12-21T00:00:00.000Z",
      );
    }),
  );

  it.effect("NO_REPLY counts only as the final line", () =>
    Effect.sync(() => {
      assert.isTrue(isNoReply("Checked the parser.\nNO_REPLY\n"));
      assert.isFalse(isNoReply("NO_REPLY\nActually, the build is red."));
    }),
  );

  it.effect("an ask is nudged halfway and expires at its deadline", () =>
    Effect.sync(() => {
      const ask = { createdAt: "2026-12-14T08:00:00.000Z", deadlineAt: "2026-12-14T08:30:00.000Z" };
      const ms = (iso: string) => Date.parse(iso);
      assert.isNull(askDeadlineAction(ask, ms("2026-12-14T08:10:00.000Z")));
      assert.strictEqual(askDeadlineAction(ask, ms("2026-12-14T08:15:00.000Z")), "nudge");
      assert.isNull(askDeadlineAction({ ...ask, nudged: true }, ms("2026-12-14T08:20:00.000Z")));
      assert.strictEqual(
        askDeadlineAction({ ...ask, nudged: true }, ms("2026-12-14T08:30:00.000Z")),
        "expire",
      );
    }),
  );

  it.effect("health separates stalled work from a failed run", () =>
    Effect.sync(() => {
      const nowMs = Date.parse("2026-12-14T09:00:00.000Z");
      const base = { busy: true, awaitingApproval: false, latestRunFailed: false, nowMs };
      assert.strictEqual(
        deriveMemberHealth({ ...base, lastActivityMs: nowMs - 60_000 }),
        "working",
      );
      assert.strictEqual(
        deriveMemberHealth({ ...base, lastActivityMs: nowMs - 16 * 60_000 }),
        "stalled",
      );
      assert.strictEqual(
        deriveMemberHealth({ ...base, busy: false, latestRunFailed: true, lastActivityMs: null }),
        "crashed",
      );
      assert.strictEqual(
        deriveMemberHealth({
          ...base,
          awaitingApproval: true,
          lastActivityMs: nowMs - 60 * 60_000,
        }),
        "waiting",
      );
    }),
  );

  it.effect("an ask made under a clock that was set ahead does not stay open until then", () =>
    Effect.sync(() => {
      const ask = { createdAt: "2030-01-01T00:00:00.000Z", deadlineAt: "2030-01-01T00:30:00.000Z" };
      const later = (iso: string) => askDeadlineAction(ask, Date.parse(iso));
      assert.strictEqual(later("2027-01-01T00:00:00.000Z"), "expire");
      assert.isNull(later("2029-12-31T23:55:00.000Z"));
    }),
  );
});
