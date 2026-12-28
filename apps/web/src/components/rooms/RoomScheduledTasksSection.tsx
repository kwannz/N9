// 职责：上下文面板里列出投向本房间的定时任务（只读），每条可跳到设置页编辑。
// 边界：复用设置页同一份 scheduledTasks 订阅；不在这里启停、运行或修改任务。
// 不变量：只显示 roomId 指向本房间的任务；订阅未就绪或失败时不冒充为空列表。
import { autoPauseText } from "@n9tools/client-runtime/scheduled-task-auto-pause";
import type { EnvironmentId, RoomId, ScheduledTaskId } from "@n9tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useMessages } from "gt-react";
import { CalendarClockIcon } from "lucide-react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ScheduledRelativeLabel } from "../settings/ScheduledRelativeLabel";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";

export function RoomScheduledTasksSection(props: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const tasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: props.environmentId, input: {} }),
    m,
  );
  const tasks = (tasksQuery.data?.tasks ?? []).filter((task) => task.roomId === props.roomId);
  const openSettings = (taskId?: ScheduledTaskId) =>
    void navigate({
      to: "/settings/scheduled-tasks",
      search: { environmentId: props.environmentId, ...(taskId === undefined ? {} : { taskId }) },
    });

  return (
    <section className="flex flex-col gap-2 border-b border-border/60 px-4 py-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="font-medium text-sm">
          <T>Scheduled tasks</T>
        </h3>
        <Button size="compact" variant="ghost" onClick={() => openSettings()}>
          <T>Manage</T>
        </Button>
      </div>
      {tasksQuery.error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          <T>Scheduled tasks could not be loaded.</T>
        </p>
      ) : tasksQuery.data === null ? (
        <p role="status" className="text-xs text-muted-foreground">
          <T>Loading scheduled tasks…</T>
        </p>
      ) : tasks.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          <T>No scheduled task posts to this room.</T>
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {tasks.map((task) => (
            <li key={task.id}>
              <button
                type="button"
                className="flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-md px-1 py-1 text-start hover:bg-muted/50"
                aria-label={m(msg`Edit ${{ title: task.title }}`)}
                onClick={() => openSettings(task.id)}
              >
                <CalendarClockIcon
                  className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-xs font-medium">{task.title}</span>
                  <span className="truncate text-xs text-muted-foreground">
                    {scheduleLabel(
                      task.schedule,
                      timestampFormat,
                      tasksQuery.data?.timeZone,
                      task.nextRunAt,
                      m,
                    )}
                    {task.blockedByPolicy !== undefined ? (
                      ` · ${task.blockedByPolicy}`
                    ) : !task.enabled ? (
                      <>
                        {" · "}
                        <T context="automation state">paused</T>
                      </>
                    ) : task.nextRunAt === null ? null : (
                      <>
                        {" · "}
                        <T>
                          next <ScheduledRelativeLabel value={task.nextRunAt} />
                        </T>
                      </>
                    )}
                  </span>
                  {task.autoPause === undefined ? null : (
                    <span className="text-xs text-destructive">
                      {autoPauseText(task.autoPause, m)}
                    </span>
                  )}
                  {task.lastRunStatus === "skipped" && task.lastRunError !== null ? (
                    <span className="truncate text-xs text-warning-foreground">
                      {m(msg`Last run skipped: ${{ reason: task.lastRunError }}`)}
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
