// 职责：右侧 Extension Tab「harness:room-tasks」：展示待你拍板（open 决策卡）、任务账本（筛选/新建/状态流转/认领与释放租约）与最近事件流。
// 边界：通过 rightPanelRegistry 注册为扩展面板；只经由 useRoomTaskLedger 与 roomEnvironment.get 读取房间状态；缺参降级优雅空态。
// 不变量：禁止反向改动核心壳层；已归档或无权限房间禁用写操作并提示原因；无持续重绘 CSS 动画与 backdrop-filter。
import { useAtomValue } from "@effect/atom-react";
import { roomTimelineSignature } from "@n9tools/client-runtime/state/rooms";
import {
  EnvironmentId,
  ROOM_ACTIVE_TASK_STATUSES,
  ROOM_TERMINAL_TASK_STATUSES,
  RoomId,
  TrimmedNonEmptyString,
  type RoomMember,
  type RoomTask,
  type RoomTaskEventKind,
  type RoomTaskStatus,
} from "@n9tools/contracts";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  HandIcon,
  HistoryIcon,
  ListTodoIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
  UnlockIcon,
  XIcon,
} from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { roomEnvironment } from "../../components/rooms/roomAtoms";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Input } from "../../components/ui/input";
import { Textarea } from "../../components/ui/textarea";
import {
  registerRightPanelExtension,
  type ExtensionPanelProps,
} from "../../extensions/rightPanelRegistry";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { ExtensionSurfaceTarget } from "../../rightPanelStore";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSnapshotAtom } from "../../state/shell";
import { formatShortTimestamp } from "../../timestampFormat";
import {
  RoomDecisionCard,
  type RoomDecisionAnswerPayload,
  type RoomDecisionAnswerResult,
} from "../tasks/RoomDecisionCard";
import {
  extractEventSummary,
  filterRoomTasks,
  HUMAN_LEDGER_MEMBER_ID,
  isTaskLeaseExpired,
  type RoomTaskFilter,
} from "../tasks/roomTaskLedger.logic";
import { useRoomTaskLedger } from "../tasks/useRoomTaskLedger";

export const ROOM_TASK_LEDGER_EXTENSION_ID = "harness:room-tasks";

export function roomTaskLedgerSurfaceId(roomId: string): `ext:${string}` {
  return `ext:${ROOM_TASK_LEDGER_EXTENSION_ID}:${roomId}`;
}

export function buildRoomTaskLedgerExtensionTarget(input: {
  readonly environmentId: EnvironmentId;
  readonly roomId: RoomId;
  readonly title: string;
  readonly focus?: "decisions" | "tasks" | undefined;
  readonly archived?: boolean | undefined;
}): ExtensionSurfaceTarget {
  return {
    id: roomTaskLedgerSurfaceId(input.roomId),
    extensionId: ROOM_TASK_LEDGER_EXTENSION_ID,
    title: input.title,
    params: {
      environmentId: input.environmentId,
      roomId: input.roomId,
      ...(input.focus === undefined ? {} : { focus: input.focus }),
      ...(input.archived ? { archived: "true" } : {}),
    },
  };
}

function taskStatusBadge(status: RoomTaskStatus) {
  switch (status) {
    case "planned":
      return (
        <Badge variant="secondary" size="sm">
          <T>Planned</T>
        </Badge>
      );
    case "working":
      return (
        <Badge variant="info" size="sm">
          <T>Working</T>
        </Badge>
      );
    case "waiting_member":
      return (
        <Badge variant="warning" size="sm">
          <T>Waiting member</T>
        </Badge>
      );
    case "waiting_owner":
      return (
        <Badge variant="warning" size="sm">
          <T>Waiting owner</T>
        </Badge>
      );
    case "blocked":
      return (
        <Badge variant="error" size="sm">
          <T>Blocked</T>
        </Badge>
      );
    case "done":
      return (
        <Badge variant="success" size="sm">
          <T>Done</T>
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          <T>Failed</T>
        </Badge>
      );
    case "canceled":
      return (
        <Badge variant="secondary" size="sm">
          <T>Canceled</T>
        </Badge>
      );
  }
}

function eventKindLabel(kind: RoomTaskEventKind, gt: ReturnType<typeof useGT>): string {
  switch (kind) {
    case "task.created":
      return gt`Task created`;
    case "task.updated":
      return gt`Task updated`;
    case "task.claimed":
      return gt`Task claimed`;
    case "decision.created":
      return gt`Decision requested`;
    case "decision.answered":
      return gt`Decision answered`;
  }
}

function resolveMemberLabel(
  members: ReadonlyArray<RoomMember>,
  memberId: string | null,
  gt: ReturnType<typeof useGT>,
): string | null {
  if (memberId === null) return null;
  if (memberId === HUMAN_LEDGER_MEMBER_ID) return gt`You`;
  const matched = members.find(
    (member) => member.memberId === memberId || member.instanceId === memberId,
  );
  return matched?.name ?? memberId;
}

interface CreateTaskDraft {
  readonly scope: string;
  readonly open: boolean;
  readonly title: string;
  readonly doneMeans: string;
  readonly description: string;
  readonly validationError: string | null;
}

function emptyCreateDraft(scope: string): CreateTaskDraft {
  return {
    scope,
    open: false,
    title: "",
    doneMeans: "",
    description: "",
    validationError: null,
  };
}

interface BlockerDraft {
  readonly scope: string;
  readonly taskId: string | null;
  readonly reason: string;
}

function emptyBlockerDraft(scope: string): BlockerDraft {
  return {
    scope,
    taskId: null,
    reason: "",
  };
}

function RoomTaskLedgerPanel(props: ExtensionPanelProps) {
  const gt = useGT();
  const m = useMessages();
  const formId = useId();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);

  const params = props.surface.params;
  const hasParams = typeof params === "object" && params !== null;
  const rawRoomId = hasParams && typeof params.roomId === "string" ? params.roomId.trim() : "";
  const rawEnvId =
    hasParams && typeof params.environmentId === "string" ? params.environmentId.trim() : "";
  const environmentId = rawEnvId.length > 0 ? EnvironmentId.make(rawEnvId) : props.environmentId;
  const roomId = rawRoomId.length > 0 ? RoomId.make(rawRoomId) : null;
  const focusSection = hasParams && params.focus === "decisions" ? "decisions" : "tasks";
  const forcedReadOnly = hasParams && params.readOnly === "true";
  const paramArchived = hasParams && params.archived === "true";

  const roomQuery = useEnvironmentQuery(
    roomId !== null ? roomEnvironment.get({ environmentId, input: { roomId } }) : null,
  );
  const snapshot = useAtomValue(environmentSnapshotAtom(environmentId));
  const members = roomQuery.data?.members ?? [];
  const archived = roomQuery.data != null ? roomQuery.data.room.archivedAt != null : paramArchived;
  const refreshSignal = roomTimelineSignature(snapshot, members);

  const ledger = useRoomTaskLedger({
    environmentId,
    roomId,
    archived,
    readOnly: forcedReadOnly,
    includeEvents: true,
    eventsLimit: 50,
    enabled: roomId !== null,
    refreshSignal,
  });

  const scopeKey = roomId === null ? "" : `${environmentId}\u0000${roomId}`;
  const [taskFilter, setTaskFilter] = useState<RoomTaskFilter>("all");
  const [showClosedDecisions, setShowClosedDecisions] = useState(false);
  const [eventsExpanded, setEventsExpanded] = useState(true);
  const [createStored, setCreateStored] = useState<CreateTaskDraft>(() =>
    emptyCreateDraft(scopeKey),
  );
  const [blockerStored, setBlockerStored] = useState<BlockerDraft>(() =>
    emptyBlockerDraft(scopeKey),
  );

  const createDraft = createStored.scope === scopeKey ? createStored : emptyCreateDraft(scopeKey);
  const blockerDraft =
    blockerStored.scope === scopeKey ? blockerStored : emptyBlockerDraft(scopeKey);

  if (roomId === null) {
    return (
      <div
        data-testid="room-task-ledger-empty-params"
        className="flex min-h-0 min-w-0 flex-1 items-center justify-center p-6 text-center"
      >
        <p className="text-muted-foreground text-sm">
          <T>No room selected.</T>
        </p>
      </div>
    );
  }

  const patchCreateDraft = (patch: Partial<Omit<CreateTaskDraft, "scope">>) => {
    setCreateStored((current) => {
      const base = current.scope === scopeKey ? current : emptyCreateDraft(scopeKey);
      return { ...base, ...patch };
    });
  };

  const patchBlockerDraft = (patch: Partial<Omit<BlockerDraft, "scope">>) => {
    setBlockerStored((current) => {
      const base = current.scope === scopeKey ? current : emptyBlockerDraft(scopeKey);
      return { ...base, ...patch };
    });
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const title = createDraft.title.trim();
    const doneMeans = createDraft.doneMeans.trim();
    const description = createDraft.description.trim();
    if (title.length === 0 || doneMeans.length === 0) {
      patchCreateDraft({
        validationError: m(msg("Title and completion criteria are required.")),
      });
      return;
    }
    patchCreateDraft({ validationError: null });
    const result = await ledger.createTask({
      title: TrimmedNonEmptyString.make(title),
      doneMeans: TrimmedNonEmptyString.make(doneMeans),
      ...(description.length > 0 ? { description } : {}),
    });
    if (result.ok) {
      patchCreateDraft({
        open: false,
        title: "",
        doneMeans: "",
        description: "",
        validationError: null,
      });
    }
  };

  const handleAnswerDecision = async (
    payload: RoomDecisionAnswerPayload,
  ): Promise<RoomDecisionAnswerResult> => {
    const result = await ledger.answerDecision(payload, { recordMutationError: false });
    return { ok: result.ok, error: result.error };
  };

  const handleStatusChange = async (task: RoomTask, nextStatus: RoomTaskStatus) => {
    await ledger.updateTask({
      taskId: task.taskId,
      expectedVersion: task.version,
      status: nextStatus,
      ...(task.status === "blocked" && nextStatus !== "blocked" ? { blockerReason: null } : {}),
    });
  };

  const handleConfirmBlock = async (task: RoomTask) => {
    const reason = blockerDraft.reason.trim();
    const result = await ledger.updateTask({
      taskId: task.taskId,
      expectedVersion: task.version,
      status: "blocked",
      blockerReason: reason.length > 0 ? reason : null,
    });
    if (result.ok) {
      patchBlockerDraft({ taskId: null, reason: "" });
    }
  };

  const handleClaim = async (task: RoomTask) => {
    await ledger.claimTask({
      taskId: task.taskId,
      expectedVersion: task.version,
      memberId: HUMAN_LEDGER_MEMBER_ID,
    });
  };

  const handleReleaseLease = async (task: RoomTask) => {
    await ledger.updateTask({
      taskId: task.taskId,
      expectedVersion: task.version,
      releaseLease: true,
    });
  };

  const filteredTasks = filterRoomTasks(ledger.tasks, taskFilter);
  const activeError = ledger.mutationError ?? ledger.error;
  const writesDisabled = ledger.isReadOnly || ledger.mutating;
  const readOnlyReason = archived
    ? gt`This room is archived. Restore it to modify tasks or answer decisions.`
    : !ledger.canWrite
      ? gt`This connection has read-only access to the room task ledger.`
      : null;

  return (
    <div
      data-testid="room-task-ledger-panel"
      data-room-id={roomId}
      data-focus-section={focusSection}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ListTodoIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <h2 className="truncate font-semibold text-sm">
            <T>Tasks & Decisions</T>
          </h2>
          {ledger.latestSeq > 0 ? (
            <span className="font-mono text-3xs text-muted-foreground tabular-nums">
              #{ledger.latestSeq}
            </span>
          ) : null}
        </div>
        <Button
          size="compact"
          variant="ghost"
          aria-label={gt`Refresh task ledger`}
          title={gt`Refresh task ledger`}
          disabled={ledger.loading}
          onClick={() => {
            ledger.clearMutationError();
            void ledger.refresh();
          }}
        >
          <RefreshCwIcon aria-hidden />
          <T>Refresh</T>
        </Button>
      </div>

      {readOnlyReason !== null ? (
        <div
          role="status"
          data-testid="room-task-ledger-readonly-banner"
          className="border-b border-border/60 bg-muted/40 px-3 py-2 text-muted-foreground text-xs"
        >
          {readOnlyReason}
        </div>
      ) : null}

      {activeError !== null ? (
        <div
          role="alert"
          data-testid="room-task-ledger-error"
          className="flex flex-col gap-1.5 border-b border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-xs"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <p className="font-medium">{activeError.message}</p>
              {activeError.howToFix ? <p className="opacity-90">{activeError.howToFix}</p> : null}
            </div>
            {ledger.mutationError !== null ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Dismiss error`}
                title={gt`Dismiss error`}
                onClick={() => ledger.clearMutationError()}
              >
                <XIcon aria-hidden />
              </Button>
            ) : null}
          </div>
          {activeError.isVersionConflict ? (
            <div className="flex items-center gap-2 pt-0.5">
              <span className="text-foreground">
                <T>Task state changed elsewhere. Refresh before retrying.</T>
              </span>
              <Button
                size="compact"
                variant="outline"
                onClick={() => {
                  ledger.clearMutationError();
                  void ledger.refresh();
                }}
              >
                <T>Refresh latest</T>
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Section 1: Needs-you Open Decisions */}
      <section
        data-testid="room-task-ledger-decisions-section"
        className={cn(
          "flex flex-col gap-2 border-b border-border/60 px-3 py-3",
          focusSection === "decisions" && ledger.openDecisions.length > 0 && "bg-warning/5",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h3 className="font-medium text-xs uppercase tracking-wide text-muted-foreground">
              <T>Needs your decision</T>
            </h3>
            <Badge variant={ledger.openDecisions.length > 0 ? "warning" : "secondary"} size="sm">
              {ledger.openDecisions.length}
            </Badge>
          </div>
          {ledger.closedDecisions.length > 0 ? (
            <Button
              size="compact"
              variant="ghost"
              onClick={() => setShowClosedDecisions((shown) => !shown)}
            >
              {showClosedDecisions ? (
                <T>Hide history</T>
              ) : (
                <T>
                  History (<Var>{ledger.closedDecisions.length}</Var>)
                </T>
              )}
            </Button>
          ) : null}
        </div>

        {ledger.openDecisions.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            <T>No pending decisions.</T>
          </p>
        ) : (
          <div className="flex flex-col gap-2">
            {ledger.openDecisions.map((decision) => {
              const linkedTask =
                decision.taskId !== null
                  ? (ledger.tasks.find((task) => task.taskId === decision.taskId) ?? null)
                  : null;
              return (
                <RoomDecisionCard
                  key={decision.decisionId}
                  decision={decision}
                  linkedTaskTitle={linkedTask?.title}
                  askerName={resolveMemberLabel(members, decision.askerMemberId, gt)}
                  disabled={writesDisabled}
                  disabledReason={readOnlyReason}
                  onAnswer={handleAnswerDecision}
                />
              );
            })}
          </div>
        )}

        {showClosedDecisions && ledger.closedDecisions.length > 0 ? (
          <div className="flex flex-col gap-2 pt-1">
            {ledger.closedDecisions.map((decision) => {
              const linkedTask =
                decision.taskId !== null
                  ? (ledger.tasks.find((task) => task.taskId === decision.taskId) ?? null)
                  : null;
              return (
                <RoomDecisionCard
                  key={decision.decisionId}
                  compact
                  decision={decision}
                  linkedTaskTitle={linkedTask?.title}
                  askerName={resolveMemberLabel(members, decision.askerMemberId, gt)}
                  disabled
                  onAnswer={handleAnswerDecision}
                />
              );
            })}
          </div>
        ) : null}
      </section>

      {/* Section 2: Task Ledger */}
      <section
        data-testid="room-task-ledger-tasks-section"
        className="flex flex-col gap-2.5 border-b border-border/60 px-3 py-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <h3 className="font-medium text-xs uppercase tracking-wide text-muted-foreground">
              <T>Tasks</T>
            </h3>
            <Badge variant="secondary" size="sm">
              {ledger.summary.totalTasks}
            </Badge>
          </div>
          <Button
            size="compact"
            variant={createDraft.open ? "secondary" : "outline"}
            disabled={writesDisabled}
            onClick={() => patchCreateDraft({ open: !createDraft.open, validationError: null })}
          >
            <PlusIcon aria-hidden />
            <T>New task</T>
          </Button>
        </div>

        <div
          role="group"
          aria-label={gt`Filter tasks`}
          className="flex flex-wrap items-center gap-1"
        >
          {(
            [
              { id: "all", label: m(msg("All")), count: ledger.summary.totalTasks },
              { id: "active", label: m(msg("Active")), count: ledger.summary.activeTasks },
              { id: "completed", label: m(msg("Completed")), count: ledger.summary.completedTasks },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={taskFilter === tab.id}
              data-testid={`room-task-filter-${tab.id}`}
              className={cn(
                "inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                taskFilter === tab.id
                  ? "bg-secondary font-medium text-foreground"
                  : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
              )}
              onClick={() => setTaskFilter(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="text-muted-foreground tabular-nums">{tab.count}</span>
            </button>
          ))}
        </div>

        {createDraft.open ? (
          <form
            data-testid="room-task-create-form"
            className="flex flex-col gap-2 rounded-lg border border-border/70 bg-card/60 p-2.5"
            onSubmit={(event) => void handleCreateSubmit(event)}
          >
            <div className="flex flex-col gap-1">
              <label className="font-medium text-foreground text-xs" htmlFor={`${formId}-title`}>
                <T>Task title</T>
              </label>
              <Input
                id={`${formId}-title`}
                size="compact"
                value={createDraft.title}
                disabled={writesDisabled}
                placeholder={gt`What needs to be done?`}
                onChange={(event) => patchCreateDraft({ title: event.currentTarget.value })}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label
                className="font-medium text-foreground text-xs"
                htmlFor={`${formId}-done-means`}
              >
                <T>Done means</T>
              </label>
              <Input
                id={`${formId}-done-means`}
                size="compact"
                value={createDraft.doneMeans}
                disabled={writesDisabled}
                placeholder={gt`Clear verification criteria`}
                onChange={(event) => patchCreateDraft({ doneMeans: event.currentTarget.value })}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label
                className="font-medium text-foreground text-xs"
                htmlFor={`${formId}-description`}
              >
                <T>Details (optional)</T>
              </label>
              <Textarea
                id={`${formId}-description`}
                size="sm"
                rows={2}
                value={createDraft.description}
                disabled={writesDisabled}
                placeholder={gt`Context, links, or constraints…`}
                onChange={(event) => patchCreateDraft({ description: event.currentTarget.value })}
              />
            </div>
            {createDraft.validationError !== null ? (
              <p role="alert" className="text-destructive text-xs">
                {createDraft.validationError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-1.5">
              <Button
                size="compact"
                variant="ghost"
                disabled={ledger.mutating}
                onClick={() => patchCreateDraft({ open: false, validationError: null })}
              >
                <T>Cancel</T>
              </Button>
              <Button type="submit" size="compact" disabled={writesDisabled}>
                <T>Create task</T>
              </Button>
            </div>
          </form>
        ) : null}

        {ledger.loading && !ledger.loaded ? (
          <p role="status" className="py-4 text-center text-muted-foreground text-xs">
            <T>Loading tasks…</T>
          </p>
        ) : filteredTasks.length === 0 ? (
          <p className="py-3 text-muted-foreground text-xs">
            {taskFilter === "all" ? (
              <T>No tasks in this room yet.</T>
            ) : taskFilter === "active" ? (
              <T>No active tasks.</T>
            ) : (
              <T>No completed tasks.</T>
            )}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {filteredTasks.map((task) => {
              const isActive = ROOM_ACTIVE_TASK_STATUSES.has(task.status);
              const isTerminal = ROOM_TERMINAL_TASK_STATUSES.has(task.status);
              const ownerLabel = resolveMemberLabel(members, task.ownerMemberId, gt);
              const leaseOwnerLabel = resolveMemberLabel(members, task.leaseOwner, gt);
              const leaseExpired =
                ledger.snapshotAtMs > 0 && isTaskLeaseExpired(task, ledger.snapshotAtMs);
              const editingBlocker = blockerDraft.taskId === task.taskId;

              return (
                <li
                  key={task.taskId}
                  data-testid={`room-task-item-${task.taskId}`}
                  data-task-status={task.status}
                  className="flex flex-col gap-1.5 rounded-lg border border-border/60 bg-card/60 p-2.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 flex-1 break-words font-medium text-foreground text-sm">
                      {task.title}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {taskStatusBadge(task.status)}
                      <span className="font-mono text-3xs text-muted-foreground tabular-nums">
                        v{task.version}
                      </span>
                    </div>
                  </div>

                  <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs">
                    <T>
                      Done when: <Var>{task.doneMeans}</Var>
                    </T>
                  </p>

                  {task.description ? (
                    <p className="whitespace-pre-wrap break-words text-foreground/90 text-xs">
                      {task.description}
                    </p>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-3xs text-muted-foreground">
                    <span>
                      {ownerLabel !== null ? (
                        <T>
                          Owner: <Var>{ownerLabel}</Var>
                        </T>
                      ) : (
                        <T>Unassigned</T>
                      )}
                    </span>
                    {leaseOwnerLabel !== null ? (
                      <span className="inline-flex items-center gap-1">
                        <span>·</span>
                        <span>
                          <T>
                            Lease: <Var>{leaseOwnerLabel}</Var>
                          </T>
                        </span>
                        {leaseExpired ? (
                          <Badge variant="warning" size="sm">
                            <T>Lease expired</T>
                          </Badge>
                        ) : null}
                      </span>
                    ) : null}
                  </div>

                  {task.blockerReason ? (
                    <div
                      data-testid={`room-task-blocker-${task.taskId}`}
                      className="flex items-start gap-1.5 rounded-md border border-destructive/30 bg-destructive/5 px-2 py-1 text-destructive text-xs"
                    >
                      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                        {task.blockerReason}
                      </span>
                    </div>
                  ) : null}

                  {task.deliverableSummary ? (
                    <div
                      data-testid={`room-task-deliverable-${task.taskId}`}
                      className="rounded-md bg-muted/50 px-2 py-1 text-foreground text-xs"
                    >
                      <span className="whitespace-pre-wrap break-words">
                        {task.deliverableSummary}
                      </span>
                    </div>
                  ) : null}

                  {task.deliverableRefs.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {task.deliverableRefs.map((refItem) => (
                        <Badge
                          key={`${task.taskId}:ref:${refItem.kind}:${refItem.ref}:${refItem.label ?? ""}`}
                          variant="outline"
                          size="sm"
                        >
                          {refItem.label ?? refItem.ref}
                        </Badge>
                      ))}
                    </div>
                  ) : null}

                  {editingBlocker ? (
                    <div className="flex flex-col gap-1.5 rounded-md border border-border/70 bg-background p-2">
                      <Input
                        size="compact"
                        value={blockerDraft.reason}
                        disabled={writesDisabled}
                        aria-label={gt`Blocker reason`}
                        placeholder={gt`Why is this task blocked?`}
                        onChange={(event) =>
                          patchBlockerDraft({ reason: event.currentTarget.value })
                        }
                      />
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          size="compact"
                          variant="ghost"
                          disabled={ledger.mutating}
                          onClick={() => patchBlockerDraft({ taskId: null, reason: "" })}
                        >
                          <T>Cancel</T>
                        </Button>
                        <Button
                          size="compact"
                          variant="destructive-outline"
                          disabled={writesDisabled}
                          onClick={() => void handleConfirmBlock(task)}
                        >
                          <T>Mark blocked</T>
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {task.status !== "working" && task.status !== "done" ? (
                      <Button
                        size="compact"
                        variant="outline"
                        disabled={writesDisabled}
                        onClick={() => void handleStatusChange(task, "working")}
                      >
                        <PlayIcon aria-hidden />
                        <T>Start</T>
                      </Button>
                    ) : null}
                    {isActive && task.status !== "blocked" ? (
                      <Button
                        size="compact"
                        variant="outline"
                        disabled={writesDisabled}
                        onClick={() =>
                          patchBlockerDraft({
                            taskId: task.taskId,
                            reason: task.blockerReason ?? "",
                          })
                        }
                      >
                        <AlertTriangleIcon aria-hidden />
                        <T>Block</T>
                      </Button>
                    ) : null}
                    {isActive ? (
                      <Button
                        size="compact"
                        variant="outline"
                        disabled={writesDisabled}
                        onClick={() => void handleStatusChange(task, "done")}
                      >
                        <CheckIcon aria-hidden />
                        <T>Complete</T>
                      </Button>
                    ) : null}
                    {isActive ? (
                      <Button
                        size="compact"
                        variant="ghost"
                        disabled={writesDisabled}
                        onClick={() => void handleStatusChange(task, "canceled")}
                      >
                        <XIcon aria-hidden />
                        <T>Cancel</T>
                      </Button>
                    ) : null}
                    {!isTerminal && (task.leaseOwner === null || leaseExpired) ? (
                      <Button
                        size="compact"
                        variant="ghost"
                        disabled={writesDisabled}
                        onClick={() => void handleClaim(task)}
                      >
                        <HandIcon aria-hidden />
                        <T>Claim</T>
                      </Button>
                    ) : null}
                    {!isTerminal && task.leaseOwner !== null ? (
                      <Button
                        size="compact"
                        variant="ghost"
                        disabled={writesDisabled}
                        onClick={() => void handleReleaseLease(task)}
                      >
                        <UnlockIcon aria-hidden />
                        <T>Release lease</T>
                      </Button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Section 3: Recent Events */}
      <section
        data-testid="room-task-ledger-events-section"
        className="flex flex-col gap-2 px-3 py-3"
      >
        <button
          type="button"
          aria-expanded={eventsExpanded}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          onClick={() => setEventsExpanded((open) => !open)}
        >
          <span className="inline-flex items-center gap-1.5 font-medium text-xs uppercase tracking-wide text-muted-foreground">
            {eventsExpanded ? (
              <ChevronDownIcon className="size-3.5" aria-hidden />
            ) : (
              <ChevronRightIcon className="size-3.5" aria-hidden />
            )}
            <HistoryIcon className="size-3.5" aria-hidden />
            <T>Recent events</T>
          </span>
          <Badge variant="secondary" size="sm">
            {ledger.events.length}
          </Badge>
        </button>

        {eventsExpanded ? (
          ledger.events.length === 0 ? (
            <p className="text-muted-foreground text-xs">
              <T>No ledger events recorded yet.</T>
            </p>
          ) : (
            <ol className="flex flex-col gap-1.5">
              {ledger.events.map((event) => {
                const summaryText = extractEventSummary(event);
                return (
                  <li
                    key={event.eventId}
                    data-testid={`room-task-event-${event.eventId}`}
                    className="flex flex-col gap-0.5 rounded-md border border-border/50 bg-muted/25 px-2.5 py-1.5 text-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-foreground">
                        {eventKindLabel(event.kind, gt)}
                      </span>
                      <span className="shrink-0 font-mono text-3xs text-muted-foreground tabular-nums">
                        #{event.seq} · {formatShortTimestamp(event.createdAt, timestampFormat)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-3xs text-muted-foreground">
                      <span>{event.actor.name}</span>
                      {summaryText !== null ? (
                        <>
                          <span aria-hidden>·</span>
                          <span className="min-w-0 truncate text-foreground/80">{summaryText}</span>
                        </>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ol>
          )
        ) : null}
      </section>
    </div>
  );
}

export function registerRoomTaskLedgerPanel(): () => void {
  return registerRightPanelExtension({
    id: ROOM_TASK_LEDGER_EXTENSION_ID,
    title: msg("Tasks & Decisions"),
    icon: ListTodoIcon,
    component: RoomTaskLedgerPanel,
  });
}
