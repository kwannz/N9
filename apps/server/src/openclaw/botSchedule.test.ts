import { expect, it } from "@effect/vitest";
import * as Cron from "effect/Cron";
import * as DateTime from "effect/DateTime";
import * as fc from "fast-check";
import { afterEach, vi } from "vite-plus/test";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { previewRuns, toTaskSchedule } from "./botSchedule.ts";

afterEach(() => vi.unstubAllEnvs());

const weekdays = fc.uniqueArray(fc.integer({ min: 0, max: 6 }), { maxLength: 7 });
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

// Both New York clock changes of 2026 fall inside the range.
it.each(["America/New_York", "Asia/Shanghai"])(
  "property: a cron schedule keeps its run times in N9's scheduler in %s",
  (zone) => {
    vi.stubEnv("TZ", zone);
    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2026, 1, 20), max: Date.UTC(2026, 10, 20) }),
        fc.integer({ min: 0, max: 23 }),
        fc.integer({ min: 0, max: 59 }),
        weekdays,
        (from, hour, minute, days) => {
          const expr = `${minute} ${hour} * * ${days.length === 0 ? "*" : days.join(",")}`;
          const schedule = toTaskSchedule({ kind: "cron", expr });
          expect(schedule).not.toBeNull();
          const runs = Cron.sequence(Cron.parseUnsafe(expr, zone), iso(from));
          const expected = Array.from({ length: 5 }, () => iso(runs.next().value!.getTime()));
          const start = DateTime.makeZonedUnsafe(from, { timeZone: zone });
          const next = nextScheduledRunAt(schedule!, start);
          expect(previewRuns(schedule!, DateTime.formatIso(next!), 5)).toEqual(expected);
        },
      ),
    );
  },
);

it("refuses schedules N9 cannot keep exactly instead of rounding them", () => {
  for (const expr of [
    "*/7 * * * *",
    "0 9 1 * *",
    "0 9 * 6 *",
    "30 0 9 * * *",
    "0 9,17 * * *",
    "x",
  ]) {
    expect(toTaskSchedule({ kind: "cron", expr }), expr).toBeNull();
  }
  expect(toTaskSchedule({ kind: "every", everyMs: 59_999 })).toBeNull();
  expect(toTaskSchedule({ kind: "every", everyMs: 60_000 })).toEqual({
    type: "interval",
    everyMs: 60_000,
  });
  const at = Date.UTC(2026, 11, 27, 1);
  expect(toTaskSchedule({ kind: "at", at: iso(at) })).toEqual({ type: "once", runAt: iso(at) });
});
