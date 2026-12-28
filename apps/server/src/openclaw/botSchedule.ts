// 职责：在 OpenClaw 的计划写法与 N9 定时任务的计划之间换算，并预览接下来几次运行时间。
// 边界：纯函数；不存任务、不设定时器，到点触发只归 ScheduledTaskService。
// 不变量：换算后的触发时刻与原写法一致，做不到就返回 null，绝不改成近似的计划；时间按服务器本地时区解释。
import type { OpenClawBotScheduleInput, ScheduledTaskSchedule } from "@n9tools/contracts";
import { MIN_SCHEDULED_TASK_INTERVAL_MS } from "@n9tools/contracts";
import * as Cron from "effect/Cron";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";

const only = (values: ReadonlySet<number>): number | null =>
  values.size === 1 ? [...values][0]! : null;

const pad = (value: number) => String(value).padStart(2, "0");

/** The same schedule for N9's scheduler, or null when it has no equal. */
export function toTaskSchedule(
  input: OpenClawBotScheduleInput,
): Exclude<ScheduledTaskSchedule, { readonly type: "webhook" }> | null {
  switch (input.kind) {
    case "at": {
      const at = DateTime.make(input.at);
      return Option.isNone(at) ? null : { type: "once", runAt: DateTime.formatIso(at.value) };
    }
    case "every":
      return input.everyMs >= MIN_SCHEDULED_TASK_INTERVAL_MS
        ? { type: "interval", everyMs: input.everyMs }
        : null;
    case "cron": {
      const parsed = Cron.parse(input.expr);
      if (Result.isFailure(parsed)) return null;
      const cron = parsed.success;
      const hour = only(cron.hours);
      const minute = only(cron.minutes);
      const second = only(cron.seconds);
      // An empty set is a field that allows every value.
      if (hour === null || minute === null || second !== 0) return null;
      if (cron.days.size > 0 || cron.months.size > 0) return null;
      const weekdays = [...cron.weekdays].toSorted((left, right) => left - right);
      return {
        type: "fixed_time",
        timeOfDay: `${pad(hour)}:${pad(minute)}`,
        ...(weekdays.length === 0 ? {} : { weekdays }),
      };
    }
  }
}

/** The scheduler's own next run, then what follows it by the same rule. */
export function previewRuns(
  schedule: ScheduledTaskSchedule,
  nextRunAt: string | null,
  count: number,
): ReadonlyArray<string> {
  if (nextRunAt === null) return [];
  const runs: Array<DateTime.DateTime> = [
    DateTime.makeZonedUnsafe(nextRunAt, { timeZone: DateTime.zoneMakeLocal() }),
  ];
  while (runs.length < count) {
    const next = nextScheduledRunAt(schedule, runs.at(-1)!);
    if (next === null) break;
    runs.push(next);
  }
  return runs.map(DateTime.formatIso);
}
