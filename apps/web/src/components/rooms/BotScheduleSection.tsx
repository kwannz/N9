// 职责：管理 Bots 弹窗里的心跳与定时：每个房间的心跳设置、会唤醒该 Bot 的定时任务，以及新建一个投进房间的任务。
// 边界：心跳复用 RoomHeartbeatEditor；任务启停走设置页同一条命令；到点触发只由服务端的 ScheduledTaskService 负责。
// 不变量：只提供 N9 调度器能照做的计划；Bot 不在任何房间时不能新建任务；时间按服务器本地时间解释。
import { autoPauseText } from "@n9tools/client-runtime/scheduled-task-auto-pause";
import {
  pausedBotsOfSkippedRun,
  type EnvironmentId,
  type OpenClawBotScheduleInput,
  type RoomBot,
  type RoomId,
  type ScheduledTask,
} from "@n9tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { botManagementEnvironment } from "./botManagementAtoms";
import { RoomHeartbeatEditor } from "./RoomHeartbeatEditor";
import { roomCommandFailure } from "./roomCommandResult";

export function BotScheduleSection(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: Pick<RoomBot, "id" | "name">;
  readonly canEdit: boolean;
}) {
  const m = useMessages();
  const locale = useLocale();
  const navigate = useNavigate();
  const { environmentId, bot, canEdit } = props;
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const query = useEnvironmentQuery(
    botManagementEnvironment.schedules({ environmentId, input: { botId: bot.id } }),
    m,
  );
  const setTaskEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    reportFailure: false,
  });
  const runTask = useAtomCommand(serverEnvironment.runScheduledTaskNow, { reportFailure: false });
  const [runningId, setRunningId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const schedules = query.data?.schedules ?? [];
  const memberships = schedules.flatMap((schedule) =>
    schedule.source === "heartbeat" ? [schedule.membership] : [],
  );
  const tasks = schedules.flatMap((schedule) => (schedule.source === "task" ? [schedule] : []));
  const toggle = async (task: ScheduledTask) => {
    const result = await setTaskEnabled({
      environmentId,
      input: { id: task.id, enabled: !task.enabled },
    });
    setError(roomCommandFailure(result));
    query.refresh();
  };
  const runNow = async (task: ScheduledTask) => {
    setRunningId(task.id);
    const result = await runTask({ environmentId, input: { id: task.id } });
    setRunningId(null);
    setError(roomCommandFailure(result));
    query.refresh();
  };
  if (query.data === null) {
    return query.error === null ? (
      <p role="status" className="text-muted-foreground text-sm">
        <T>Loading schedule…</T>
      </p>
    ) : (
      <p role="alert" className="text-destructive text-sm">
        {query.error}
      </p>
    );
  }
  if (memberships.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        <T>Add this bot to a room first. Heartbeats and scheduled tasks reach it there.</T>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-5">
      {memberships.map(({ roomId, roomName, member }) => (
        <div key={roomId} className="flex flex-col gap-1.5">
          <h4 className="font-medium text-sm"># {roomName}</h4>
          <RoomHeartbeatEditor
            environmentId={environmentId}
            roomId={roomId}
            member={member}
            canEdit={canEdit}
            onSaved={query.refresh}
          />
        </div>
      ))}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="font-medium text-sm">
            <T>Scheduled tasks</T>
          </h4>
          {adding ? null : (
            <Button
              size="compact"
              variant="outline"
              disabled={!canEdit}
              onClick={() => setAdding(true)}
            >
              <T>Add task</T>
            </Button>
          )}
        </div>
        {tasks.length === 0 && !adding ? (
          <p className="text-muted-foreground text-xs">
            <T>No scheduled task wakes this bot.</T>
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {tasks.map(({ task, nextRuns }) => (
              <li key={task.id} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium text-sm">{task.title}</p>
                  <p className="text-muted-foreground text-xs">
                    {[
                      scheduleLabel(
                        task.schedule,
                        timestampFormat,
                        undefined,
                        task.nextRunAt,
                        m,
                        locale,
                      ),
                      ...nextRuns.map((run) => formatUpcomingTimestamp(run, timestampFormat)),
                    ].join(" · ")}
                  </p>
                  {task.autoPause === undefined ? null : (
                    <p className="text-destructive text-xs">{autoPauseText(task.autoPause, m)}</p>
                  )}
                  {pausedBotsOfSkippedRun(task) === null ? null : (
                    <p className="text-warning-foreground text-xs">
                      {m(
                        msg`Last run skipped: ${{ bots: pausedBotsOfSkippedRun(task) ?? "" }} paused`,
                      )}
                    </p>
                  )}
                </div>
                {pausedBotsOfSkippedRun(task) === null ? null : (
                  <Button
                    size="compact"
                    variant="outline"
                    disabled={!canEdit || runningId !== null}
                    onClick={() => void runNow(task)}
                  >
                    <T>Run now</T>
                  </Button>
                )}
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() =>
                    void navigate({
                      to: "/settings/scheduled-tasks",
                      search: { environmentId, taskId: task.id },
                    })
                  }
                >
                  <T>Edit</T>
                </Button>
                <Switch
                  checked={task.enabled}
                  disabled={!canEdit}
                  aria-label={task.title}
                  onCheckedChange={() => void toggle(task)}
                />
              </li>
            ))}
          </ul>
        )}
        {error === null ? null : (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {adding ? (
          <AddTaskForm
            environmentId={environmentId}
            botId={bot.id}
            rooms={memberships.map(({ roomId, roomName }) => ({ id: roomId, name: roomName }))}
            onDone={() => setAdding(false)}
          />
        ) : null}
      </section>
    </div>
  );
}

type Frequency = "minutes" | "daily" | "weekdays" | "once";

function AddTaskForm(props: {
  readonly environmentId: EnvironmentId;
  readonly botId: RoomBot["id"];
  readonly rooms: ReadonlyArray<{ readonly id: RoomId; readonly name: string }>;
  readonly onDone: () => void;
}) {
  const gt = useGT();
  const upsert = useAtomCommand(botManagementEnvironment.upsertSchedule, { reportFailure: false });
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [roomId, setRoomId] = useState(props.rooms[0]!.id);
  const [frequency, setFrequency] = useState<Frequency>("daily");
  const [minutes, setMinutes] = useState("30");
  const [time, setTime] = useState("09:00");
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const frequencies: ReadonlyArray<readonly [Frequency, string]> = [
    ["minutes", gt`Every so many minutes`],
    ["daily", gt`Every day`],
    ["weekdays", gt`Weekdays`],
    ["once", gt`Once`],
  ];
  const schedule = ((): OpenClawBotScheduleInput | null => {
    if (frequency === "minutes") {
      const every = Number(minutes);
      return Number.isInteger(every) && every >= 1
        ? { kind: "every", everyMs: every * 60_000 }
        : null;
    }
    if (frequency === "once") {
      const at = new Date(date);
      return Number.isNaN(at.getTime()) ? null : { kind: "at", at: at.toISOString() };
    }
    const [hour, minute] = time.split(":").map(Number);
    return hour === undefined || minute === undefined || time === ""
      ? null
      : { kind: "cron", expr: `${minute} ${hour} * * ${frequency === "daily" ? "*" : "1-5"}` };
  })();
  const canSubmit =
    !busy && schedule !== null && title.trim().length > 0 && prompt.trim().length > 0;
  const submit = async () => {
    if (!canSubmit || schedule === null) return;
    setBusy(true);
    setError(null);
    const result = await upsert({
      environmentId: props.environmentId,
      input: {
        botId: props.botId,
        roomId,
        title: title.trim(),
        prompt: prompt.trim(),
        enabled: true,
        schedule,
      },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    setError(failure);
    if (failure === null) props.onDone();
  };
  return (
    <form
      className="flex flex-col gap-3 rounded-md border border-border/60 p-3"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Input
        size="sm"
        value={title}
        disabled={busy}
        aria-label={gt`Task name`}
        placeholder={gt`Task name`}
        onChange={(event) => setTitle(event.currentTarget.value)}
      />
      <Textarea
        size="sm"
        rows={3}
        value={prompt}
        disabled={busy}
        aria-label={gt`What the bot should do`}
        placeholder={gt`What the bot should do`}
        onChange={(event) => setPrompt(event.currentTarget.value)}
      />
      <div className="grid gap-3 sm:grid-cols-3">
        <Select
          value={roomId}
          disabled={busy}
          onValueChange={(value) => {
            if (value !== null) setRoomId(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Room`}>
            <SelectValue># {props.rooms.find((room) => room.id === roomId)?.name}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {props.rooms.map((room) => (
              <SelectItem key={room.id} value={room.id}>
                # {room.name}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Select
          value={frequency}
          disabled={busy}
          onValueChange={(value) => {
            if (value !== null) setFrequency(value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`How often`}>
            <SelectValue>{frequencies.find(([value]) => value === frequency)?.[1]}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {frequencies.map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {frequency === "minutes" ? (
          <Input
            size="sm"
            type="number"
            min={1}
            value={minutes}
            disabled={busy}
            aria-label={gt`Minutes`}
            onChange={(event) => setMinutes(event.currentTarget.value)}
          />
        ) : frequency === "once" ? (
          <Input
            size="sm"
            type="datetime-local"
            value={date}
            disabled={busy}
            aria-label={gt`Date and time`}
            onChange={(event) => setDate(event.currentTarget.value)}
          />
        ) : (
          <Input
            size="sm"
            type="time"
            value={time}
            disabled={busy}
            aria-label={gt`Time`}
            onChange={(event) => setTime(event.currentTarget.value)}
          />
        )}
      </div>
      {error === null ? null : (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" size="compact" variant="ghost" disabled={busy} onClick={props.onDone}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="compact" disabled={!canSubmit}>
          <T>Add task</T>
        </Button>
      </div>
    </form>
  );
}
