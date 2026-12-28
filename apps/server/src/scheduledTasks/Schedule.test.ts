import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import fc from "fast-check";

import { isSameSchedule, nextRunAfterSetBack, nextScheduledRunAt } from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it.each([
    { from: "2026-11-01T05:00:00.000Z", expected: "2026-11-01T05:30:00.000Z" },
    { from: "2026-11-01T05:31:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
    { from: "2026-11-01T06:00:00.000Z", expected: "2026-11-08T06:30:00.000Z" },
  ])("schedules a repeated fall-back time once from $from", ({ from, expected }) => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "01:30", weekdays: [0] },
      DateTime.makeZonedUnsafe(from, { timeZone: "America/New_York" }),
    );
    expect(next ? DateTime.formatIso(next) : null).toBe(expected);
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule(
        { type: "once", runAt: "2026-11-01T03:00:00-05:00" },
        { type: "once", runAt: "2026-11-01T08:00:00.000Z" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 120_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });

  it("after a clock set back, a daily time neither runs twice nor waits for the wrong date", () => {
    const schedule = { type: "fixed_time", timeOfDay: "09:00" } as const;
    const day = 86_400_000;
    const now = Date.parse("2026-07-01T00:00:00.000Z");
    let passedOver = 0;
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: day }),
        fc.oneof(fc.integer({ min: 0, max: 2 * day }), fc.integer({ min: 0, max: 800 * day })),
        (offset, ahead) => {
          const from = now + offset;
          const lastRun = from + ahead;
          const next = DateTime.toEpochMillis(
            nextRunAfterSetBack(
              schedule,
              DateTime.makeUnsafe(lastRun),
              DateTime.makeZonedUnsafe(from, { timeZone: "UTC" }),
            )!,
          );
          const ranInSlot = lastRun >= next && lastRun < next + day;
          if (next - from > day) passedOver += 1;
          expect(ranInSlot).toBe(false);
          expect(next).toBeGreaterThan(from);
          expect(next - from).toBeLessThanOrEqual((ahead <= 2 * day ? 3 : 2) * day);
        },
      ),
    );
    expect(passedOver).toBeGreaterThan(0);
  });

  it("a run on a wrong clock never costs a weekly task a day that had not run", () => {
    const day = 86_400_000;
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { minLength: 1 }),
        fc.integer({ min: 0, max: 7 * day }),
        fc.integer({ min: 0, max: 20 * day }),
        (weekdays, offset, ahead) => {
          const schedule = { type: "fixed_time", timeOfDay: "09:00", weekdays } as const;
          const from = Date.parse("2026-07-01T00:00:00.000Z") + offset;
          const now = DateTime.makeZonedUnsafe(from, { timeZone: "UTC" });
          const first = DateTime.toEpochMillis(nextScheduledRunAt(schedule, now)!);
          fc.pre(from + ahead < first);
          const next = nextRunAfterSetBack(schedule, DateTime.makeUnsafe(from + ahead), now)!;
          expect(DateTime.toEpochMillis(next)).toBe(first);
        },
      ),
    );
  });

  it("after a clock set back up to two days, no time that already ran is handed out again", () => {
    const hour = 3_600_000;
    const slotsPassed = new Set<number>();
    fc.assert(
      fc.property(
        fc.constantFrom("UTC", "America/New_York", "Asia/Shanghai"),
        fc.integer({ min: 0, max: 23 }),
        // Around the night New York's clocks go back.
        fc.integer({ min: 0, max: 96 * 60 }),
        fc.integer({ min: 0, max: 48 * 60 }),
        (timeZone, hourOfDay, startMinute, backMinutes) => {
          const schedule = {
            type: "fixed_time",
            timeOfDay: `${String(hourOfDay).padStart(2, "0")}:00`,
          } as const;
          const at = (ms: number) => DateTime.makeZonedUnsafe(ms, { timeZone });
          const ran = nextScheduledRunAt(
            schedule,
            at(Date.parse("2026-10-30T00:00:00.000Z") + startMinute * 60_000),
          )!;
          const lastRunAt = DateTime.toEpochMillis(ran) + 3_000;
          const now = at(lastRunAt - backMinutes * 60_000);
          const next = nextRunAfterSetBack(schedule, DateTime.makeUnsafe(lastRunAt), now)!;
          expect(DateTime.toEpochMillis(next)).toBeGreaterThan(lastRunAt);
          expect(DateTime.toEpochMillis(next) - lastRunAt).toBeLessThanOrEqual(25 * hour);
          slotsPassed.add(Math.floor(backMinutes / (24 * 60)));
        },
      ),
      { numRuns: 500 },
    );
    expect(slotsPassed.has(0) && slotsPassed.has(1)).toBe(true);
  });
});
