import {
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  OrchestrationV2LinkOrigin,
  type ProjectId,
  RoomError,
  type RoomId,
  ScheduledTask,
  ScheduledTaskAutoPause,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { splitsSurrogatePair } from "@n9tools/shared/assistantCitations";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  callerStanding,
  DispatchCaller,
  isSessionRevoked,
} from "../orchestration-v2/DispatchCaller.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RoomService from "../rooms/RoomService.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Schedule from "effect/Schedule";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { backgroundWorkHoldsCompletion } from "@n9tools/shared/orchestrationV2PendingBackgroundWork";
import { isAccountFailure } from "@n9tools/provider-core/server/failure";
import { latestRootProviderFailure } from "@n9tools/shared/orchestrationV2ThreadError";
import {
  CLOCK_SET_BACK_MS,
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextRunAfterSetBack,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@n9tools/shared/relayTracing";
import { routineSpan } from "@n9tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const directRunCommandIds = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime) =>
  ["scheduled", "manual"].map(
    (trigger) => `scheduled-task:${directRunFireKey(taskId, startedAt, trigger)}`,
  );
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const GATE_TIMEOUT = "60 seconds";
const ROOMS_UNAVAILABLE = "Rooms are not available on this server.";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "n9/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const LinkOriginJson = Schema.fromJsonString(OrchestrationV2LinkOrigin);
const decodeLinkOriginJson = Schema.decodeUnknownEffect(LinkOriginJson);
const encodeLinkOriginJson = Schema.encodeSync(LinkOriginJson);
const decodeAutoPauseJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(ScheduledTaskAutoPause),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly room_id: string | null;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly run_count: number;
  readonly gate_script: string | null;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  readonly auto_pause_json: string | null;
}

interface WebhookDeliveryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly query: string;
  readonly headers_json: string;
  readonly body: string;
  readonly body_bytes: number;
  readonly body_truncated: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly rendered_prompt: string | null;
  readonly pending_window: number;
  readonly error: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    /** Re-emits the task list and wakes due-task checks after external SQL updates. */
    readonly notifyChanged: Effect.Effect<void>;
    /**
     * `linkOrigin` is the linked environment this save works for. A new task keeps it and is paused
     * when that link is revoked. Any other save makes the task this environment's own.
     */
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
      linkOrigin?: OrchestrationV2LinkOrigin,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    /** Pauses every task whose link was revoked. Turning one on again makes it this environment's. */
    readonly pauseForRevokedLinks: () => Effect.Effect<void, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
  }
>()("n9/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

/** Failed runs in a row before a task is paused: past a passing outage, well short of a night of them. */
const MAX_FAILED_RUNS = 5;
/** Signed out or out of credit: one more run rules out a passing refusal, and the rest would only repeat it. */
const MAX_ACCOUNT_FAILED_RUNS = 2;

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  setBackFrom: DateTime.DateTime | null = null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    const next = nextRunAfterSetBack(task.schedule, setBackFrom, from);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now);
  // The clock was set back during the run; counting from its start would wait until then.
  const ahead = DateTime.toEpochMillis(startedAt.value) - DateTime.toEpochMillis(now);
  if (task.schedule.type !== "once" && ahead > CLOCK_SET_BACK_MS)
    return nextRunAt(task, now, startedAt.value);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
  );
}

/**
 * An earlier next run for a recurring task whose stored one was computed while the clock was
 * ahead (a wrong hardware clock at boot, a resumed VM), or null when the stored one stands.
 * A slot that already ran before the clock stepped back is not handed out again.
 */
function earlierNextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt" | "nextRunAt">,
  now: DateTime.Zoned,
): string | null {
  if (task.nextRunAt === null) return null;
  if (task.schedule.type !== "interval" && task.schedule.type !== "fixed_time") return null;
  const lastRunAt = Option.getOrNull(DateTime.make(task.lastRunAt ?? ""));
  const next = nextRunAt(task, now, lastRunAt);
  return next !== null && Date.parse(next) < Date.parse(task.nextRunAt) ? next : null;
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

const isRoomError = Schema.is(RoomError);

/** A room stopped, archived or deleted after the pre-run check; the run is skipped, not failed. */
function roomRunSkipReason(cause: Cause.Cause<unknown>): string | null {
  const failure = Cause.squash(cause);
  if (!isRoomError(failure)) return null;
  if (failure.code === "paused") return failure.message;
  return failure.code === "not_found" ? "The room no longer exists." : null;
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const base = origin?.relayHookBaseUrl ?? null;
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (row: ScheduledTaskRow, origin: WebhookOrigin | null = null) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook = schedule.type === "webhook" ? webhookEndpoint(row, origin) : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      ...(row.room_id === null ? {} : { roomId: row.room_id }),
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
      ...Option.match(decodeAutoPauseJson(row.auto_pause_json), {
        onNone: () => ({}),
        onSome: (autoPause) => ({ autoPause }),
      }),
    });
  },
  (effect, row, _origin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1 AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      // next_run_at is freeform; skip unparseable values before they defect the poll.
      if (task.nextRunAt === null || Option.isSome(DateTime.make(task.nextRunAt))) {
        tasks.push(task);
      } else {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    const rooms = yield* Effect.serviceOption(RoomService.RoomService);
    // A folder that is not a Git repository, Scratch included, cannot hold a worktree.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since stopped being a repository, still carry a worktree strategy. Selected tracked
    // repositories get worktrees whether or not the project folder is a repository.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        return strategy.type === "worktree" &&
          ((yield* managedFolders.isScratchProject(projectId)) ||
            ((strategy.repositories ?? []).length === 0 &&
              (yield* threadLaunch.isNonGitProject(projectId))))
          ? ({ type: "root" } as const)
          : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        room_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret,
        auto_pause_json
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const rows = yield* selectAllRows();
      const origin = yield* readWebhookOrigin;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRows = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        room_id,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        run_count,
        gate_script,
        webhook_token,
        webhook_secret,
        auto_pause_json
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);

    const findTask = Effect.fn("ScheduledTaskService.findTask")(function* (id: ScheduledTaskId) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      return withPolicy(yield* decodeRow(row, yield* readWebhookOrigin));
    });

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // A person here took the task over, so it no longer ends with the link that made it. That link
    // still knows a webhook's address, so revoking it changes the address (`TriggerAddresses`).
    const adoptedLinkOrigin = sql`CASE WHEN json_valid(scheduled_tasks.link_origin_json)
      THEN json_set(scheduled_tasks.link_origin_json, '$.adopted', 1) END`;

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
      linkOriginJson: string | null,
    ) =>
      sql<{ task_id: string }>`
        INSERT INTO scheduled_tasks (
          task_id,
          title,
          prompt,
          enabled,
          schedule_json,
          project_id,
          thread_id,
          thread_mode,
          room_id,
          workspace_strategy_json,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          created_by,
          creation_source,
          created_at,
          updated_at,
          next_run_at,
          last_run_at,
          last_run_status,
          last_run_error,
          run_count,
          gate_script,
          webhook_token,
          webhook_secret,
          link_origin_json
        )
        SELECT
          ${task.id},
          ${task.title},
          ${task.prompt},
          ${task.enabled ? 1 : 0},
          ${JSON.stringify(task.schedule)},
          ${task.projectId},
          ${task.threadId},
          ${scheduledTaskThreadMode(task)},
          ${task.roomId ?? null},
          ${JSON.stringify(task.workspaceStrategy)},
          ${JSON.stringify(task.modelSelection)},
          ${task.runtimeMode},
          ${task.interactionMode},
          ${task.createdBy},
          ${task.creationSource},
          ${task.createdAt},
          ${task.updatedAt},
          ${task.nextRunAt},
          ${task.lastRunAt},
          ${task.lastRunStatus},
          ${task.lastRunError},
          ${task.runCount},
          ${task.gateScript ?? null},
          ${webhook.token},
          ${webhook.secret},
          ${linkOriginJson}
        WHERE ${requireExisting ? 0 : 1} = 1
           OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
        ON CONFLICT (task_id)
        DO UPDATE SET
          title = excluded.title,
          prompt = excluded.prompt,
          enabled = excluded.enabled,
          schedule_json = excluded.schedule_json,
          project_id = excluded.project_id,
          -- A first run may bind the thread while this save is in flight, so a save
          -- without a thread keeps any thread but the one it unbinds.
          thread_id = CASE
            WHEN excluded.thread_mode = 'new_thread' THEN NULL
            WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
            ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
          END,
          thread_mode = excluded.thread_mode,
          room_id = excluded.room_id,
          workspace_strategy_json = excluded.workspace_strategy_json,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          gate_script = excluded.gate_script,
          updated_at = excluded.updated_at,
          -- Keep a next_run_at that a finishing run moved during this save, unless
          -- another edit changed the schedule or enabled state meanwhile.
          next_run_at = CASE
            WHEN ${keptSchedule === null ? 0 : 1} = 1
              AND scheduled_tasks.schedule_json IN (
                excluded.schedule_json,
                ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
              )
              AND scheduled_tasks.enabled = excluded.enabled
            THEN scheduled_tasks.next_run_at
            ELSE excluded.next_run_at
          END,
          -- Only rotate changes a live token, so a save racing a rotation
          -- cannot bring the old URL back.
          webhook_token = CASE
            WHEN excluded.webhook_token IS NULL THEN NULL
            ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
          END,
          webhook_secret = CASE
            WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
            ELSE scheduled_tasks.webhook_secret
          END,
          -- A link's edit leaves a task with whoever has it.
          link_origin_json = CASE
            WHEN excluded.link_origin_json IS NULL THEN ${adoptedLinkOrigin}
            ELSE scheduled_tasks.link_origin_json
          END,
          -- Turning a paused task on starts its count of failures over.
          failure_streak = CASE
            WHEN excluded.enabled > scheduled_tasks.enabled THEN 0 ELSE failure_streak END,
          account_failure_streak = CASE
            WHEN excluded.enabled > scheduled_tasks.enabled THEN 0 ELSE account_failure_streak END,
          auto_pause_json = CASE WHEN excluded.enabled = 1 THEN NULL ELSE auto_pause_json END
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError("Schedule task not found.", { taskId: task.id }),
        ),
      );

    const isRevoked = (sessionId: string) =>
      isSessionRevoked(sessionId).pipe(Effect.provideService(SqlClient.SqlClient, sql));

    const pauseForRevokedLinks: ScheduledTaskService["Service"]["pauseForRevokedLinks"] = Effect.fn(
      "ScheduledTaskService.pauseForRevokedLinks",
    )(function* () {
      yield* sql`
        UPDATE scheduled_tasks
        SET enabled = 0, next_run_at = NULL, updated_at = ${iso(yield* localNow)}
        WHERE enabled = 1 AND json_extract(link_origin_json, '$.adopted') IS NULL
          AND json_extract(link_origin_json, '$.sessionId') IN (
          SELECT session_id FROM auth_sessions WHERE revoked_at IS NOT NULL
        )
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not pause a revoked link's schedule tasks.", { cause }),
        ),
      );
      // The revocation itself changed the addresses of the webhook tasks its link made.
      yield* notifyChanged;
    });

    /** The link a task works for, and whether it was revoked. */
    const findLink = Effect.fn("ScheduledTaskService.findLink")(
      function* (id: ScheduledTaskId) {
        const [row] = yield* sql<{ readonly link_origin_json: string | null }>`
          SELECT link_origin_json FROM scheduled_tasks
          WHERE task_id = ${id} AND json_extract(link_origin_json, '$.adopted') IS NULL
        `;
        if (row === undefined || row.link_origin_json === null) return null;
        const origin = yield* decodeLinkOriginJson(row.link_origin_json);
        return { origin, revoked: yield* isRevoked(origin.sessionId) };
      },
      (effect, id) =>
        effect.pipe(
          Effect.mapError((cause) =>
            taskError("Could not load schedule task.", { taskId: id, cause }),
          ),
        ),
    );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_task_pending_outcomes WHERE task_id = ${id}`),
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (id: ScheduledTaskId, startedAtIso: string, webhookDeliveryId?: string) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL
        WHERE task_id = ${id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0 ? Effect.void : taskError("Schedule task not found.", { taskId: id }),
        ),
      );

    /**
     * Counts one run of a task that is still on: a success starts over, and enough failures in a
     * row pause it. The count and the pause are one write, so a crash leaves both or neither. Runs
     * that ended for any other reason (stopped, cancelled, cut by a restart) are not counted.
     */
    const countRun = Effect.fn("ScheduledTaskService.countRun")(function* (
      id: ScheduledTaskId,
      result: { readonly error: string; readonly accountProblem: boolean } | "succeeded",
    ) {
      if (result === "succeeded") {
        yield* sql`
            UPDATE scheduled_tasks SET failure_streak = 0, account_failure_streak = 0
            WHERE task_id = ${id} AND enabled = 1 AND failure_streak > 0
          `;
        return;
      }
      // A run its revoked link cut off says nothing about the task, which that pauses anyway.
      if ((yield* findLink(id))?.revoked === true) return;
      const account = result.accountProblem ? 1 : 0;
      const pauses = sql`(
          failure_streak + 1 >= ${MAX_FAILED_RUNS}
          OR (${account} = 1 AND account_failure_streak + 1 >= ${MAX_ACCOUNT_FAILED_RUNS})
        )`;
      const [counted] = yield* sql<{ readonly enabled: number }>`
          UPDATE scheduled_tasks
          SET failure_streak = failure_streak + 1,
              account_failure_streak = CASE
                WHEN ${account} = 1 THEN account_failure_streak + 1 ELSE 0 END,
              enabled = CASE WHEN ${pauses} THEN 0 ELSE enabled END,
              next_run_at = CASE WHEN ${pauses} THEN NULL ELSE next_run_at END,
              auto_pause_json = CASE WHEN ${pauses} THEN json_object(
                'at', ${iso(yield* localNow)},
                'failures', failure_streak + 1,
                'error', ${result.error},
                'accountProblem', json(CASE WHEN ${account} = 1 THEN 'true' ELSE 'false' END)
              ) ELSE auto_pause_json END
          WHERE task_id = ${id} AND enabled = 1
          RETURNING enabled
        `;
      if (counted?.enabled === 0) {
        yield* Effect.logWarning("Paused a schedule task whose runs keep failing", {
          taskId: id,
          error: result.error,
        });
      }
    });

    /** Runs sent before a paused task was turned on again belong to the count that ended with it. */
    const stopCountingEarlierRuns = (id: ScheduledTaskId) => sql`
      UPDATE scheduled_task_pending_outcomes SET counted = 0
      WHERE task_id = ${id}
        AND EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${id} AND enabled = 0)
    `;

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      readonly startedAtIso: string;
      readonly disable: boolean;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // A stop can land after a first launch created its thread and before the task was bound to
    // it. Bind it from the launch receipt, unless an edit during the run changed the task.
    const recoveredThread = (directRunIds: ReadonlyArray<string>) => sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND enabled = 1 AND updated_at = last_run_at AND last_run_webhook_delivery_id IS NULL
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE r.command_id IN ${sql.in(directRunIds)}
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        pendingDeliveryId?: string,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              thread_id = ${recoveredThread(directRunCommandIds(task.id, DateTime.makeUnsafe(startedAtIso)))},
              next_run_at = ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now)},
              updated_at = ${iso(now)},
              run_count = run_count + CASE WHEN EXISTS (
                SELECT 1 FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${pendingDeliveryId ?? null} AND state = 'running'
              ) THEN 0 ELSE 1 END
          WHERE task_id = ${task.id} AND last_run_status = 'running'
        `;
        yield* notifyChanged;
      },
      (effect, task, _startedAtIso, _message, _pendingDeliveryId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, providerThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "providerThreads"], {
            runStatuses: ["queued"],
            providerThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            providerThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessageIds = new Set(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => message.id),
      );
      const occurrences = queued.filter((run) => taskMessageIds.has(run.userMessageId));
      return occurrences.some((run) => run.queueHeld === true)
        ? "held"
        : occurrences.length > 0
          ? "queued"
          : awaiting.some((run) => taskMessageIds.has(run.userMessageId))
            ? "awaiting"
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from
    // scheduled_task_pending_outcomes again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      // Taking the row is what makes a run count once, however often its outcome is read.
      const finish = (result: Parameters<typeof countRun>[1] | null) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const [taken] = yield* sql<{ readonly counted: number }>`
              DELETE FROM scheduled_task_pending_outcomes WHERE message_id = ${messageId}
              RETURNING counted
            `;
            if (result !== null && taken?.counted === 1) yield* countRun(taskId, result);
          }),
        );
      const finished = finish(null);
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      const {
        runs: [dispatched],
      } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"], {
        scheduledRunMessageId: messageId,
      });
      if (dispatched === undefined) return yield* finished;
      const { run } = yield* threadManagement.waitForThread({
        ...thread,
        runId: dispatched.id,
        timeoutMs: RUN_OUTCOME_WAIT_MS,
      });
      if (run === null) return yield* finished;
      if (!ThreadManagementService.isTerminalRunStatus(run.status)) return;
      const clearHeldWarning = () =>
        sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}
          RETURNING task_id
        `;
      if (run.status === "completed") {
        const cleared = yield* clearHeldWarning();
        const removed = yield* sql`
          DELETE FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND last_run_status = 'succeeded' AND next_run_at IS NULL
            AND json_extract(schedule_json, '$.type') = 'once'
            AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
          RETURNING task_id
        `;
        if (cleared.length > 0 || removed.length > 0) yield* notifyChanged;
        return yield* finish("succeeded");
      }
      // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
      // thread holds tens of thousands of items.
      const { turnItems, messages } = yield* threadManagement.getProjectThreadRecords(
        thread,
        ["turnItems", "messages"],
        {
          messageIds: [messageId],
          turnItemRunId: run.id,
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
        },
      );
      // A queued message promoted to a steer cancels its run and joins the active one.
      const dispatchedMessage = messages.find((message) => message.id === messageId);
      if (run.status === "cancelled" && dispatchedMessage?.runId !== run.id) {
        if (dispatchedMessage?.runId != null) {
          const cleared = yield* clearHeldWarning();
          if (cleared.length > 0) yield* notifyChanged;
        }
        return yield* finished;
      }
      const failure = latestRootProviderFailure(run, turnItems);
      const error = failure?.message ?? UNSUCCESSFUL_RUN_ERRORS[run.status];
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET last_run_status = 'failed', last_run_error = ${error}
        WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
          AND (last_run_status = 'succeeded'
            OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
        RETURNING task_id
      `;
      // A usage limit with a known end passes on its own, so the task waits it out.
      const counts =
        run.status === "failed" && !(failure?.class === "usage_limit" && failure.resetAt != null);
      yield* finish(
        counts ? { error, accountProblem: failure !== null && isAccountFailure(failure) } : null,
      );
      if (updated.length > 0 || counts) yield* notifyChanged;
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        Effect.forkIn(serviceScope),
        Effect.asVoid,
      );

    // Passed: exit 0. Skipped: any other exit. A string: the command could not finish.
    const checkGate = Effect.fn("ScheduledTaskService.checkGate")(function* (
      task: ScheduledTask,
      script: string,
    ) {
      if (Option.isNone(processRunner)) return "Gate scripts cannot run on this server.";
      // A bound run works in its thread's folder, whatever strategy the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return "Could not find the thread for the gate script.";
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) return "Could not find the project folder for the gate script.";
      const shell = (yield* HostProcess.isWindows)
        ? { command: "cmd.exe", args: ["/d", "/s", "/c", script] }
        : { command: "/bin/sh", args: ["-c", script] };
      const runIn = (folder: string) =>
        processRunner.value.run({
          ...shell,
          cwd: folder,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 4096,
          outputMode: "truncate",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) return `Gate script could not run: ${result.failure.message}`;
      if (result.success.timedOut) return `Gate script timed out after ${GATE_TIMEOUT}.`;
      return result.success.code === 0 ? "passed" : "skipped";
    });

    // Posting as the user would resume a stopped room, so a run checks first and skips instead.
    const roomSkipReason = Effect.fn("ScheduledTaskService.roomSkipReason")(function* (
      roomId: RoomId,
      /** A timed run's prompt; it repeats, so one more in a paused bot's queue helps nobody. */
      timedPrompt: string | null,
    ) {
      if (Option.isNone(rooms)) return ROOMS_UNAVAILABLE;
      const found = yield* Effect.result(rooms.value.getRoom(roomId));
      if (Result.isFailure(found)) {
        return found.failure.code === "not_found"
          ? "The room no longer exists."
          : `Could not read the room: ${found.failure.message}`;
      }
      const { room } = found.success;
      if (room.archivedAt !== null) return "The room is archived.";
      if (room.paused) return "The room is stopped.";
      return timedPrompt === null
        ? null
        : yield* rooms.value
            .pausedRecipientsReason({ roomId, text: timedPrompt })
            .pipe(Effect.orElseSucceed(() => null));
    });

    const recordSkipped = Effect.fn("ScheduledTaskService.recordSkipped")(function* (
      task: ScheduledTask,
      startedAtIso: string,
      reason: string,
    ) {
      const now = yield* localNow;
      yield* Effect.logInfo("Skipping schedule task run", { taskId: task.id, reason });
      // An edit since `task` was read wins; the next poll reads the saved task.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET last_run_at = ${startedAtIso},
            last_run_status = 'skipped',
            last_run_error = ${reason},
            next_run_at = ${nextRunAfterRun({ ...task, lastRunAt: startedAtIso }, now)},
            updated_at = ${iso(now)}
        WHERE task_id = ${task.id} AND updated_at = ${task.updatedAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not record a skipped schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
      return (yield* findTask(task.id)) ?? task;
    });

    const postToRoom = Effect.fn("ScheduledTaskService.postToRoom")(function* (
      roomId: RoomId,
      text: string,
      commandId: CommandId,
    ) {
      if (Option.isNone(rooms)) return yield* taskError(ROOMS_UNAVAILABLE);
      yield* rooms.value.postHumanMessage({ roomId, text, commandId, ifRunning: true });
      return null;
    });

    /** Why a bot member's thread cannot start a run now, or null when it can. */
    const memberThreadRefusal = (threadId: ThreadId) =>
      Option.isNone(rooms)
        ? Effect.succeed(null)
        : rooms.value.startInMemberThread({ threadId, send: Effect.void }).pipe(
            Effect.as(null),
            Effect.catch((error) => Effect.succeed(error)),
          );

    const heldByBot = Effect.fn("ScheduledTaskService.heldByBot")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null || !task.enabled || task.roomId !== undefined || task.threadId === null) {
        return false;
      }
      const refusal = yield* memberThreadRefusal(ThreadId.make(task.threadId));
      return refusal?.code === "paused" || refusal?.code === "conflict";
    });

    /**
     * A bot member's thread starts a run only through its room service, which holds the bot's pause
     * and mode limit. A busy thread is waited out here: a run queued inside it would start later
     * without those checks. Run now reports the busy bot instead of holding its caller.
     */
    const startInThread = <A, E>(
      threadId: ThreadId,
      trigger: "scheduled" | "manual" | "webhook",
      send: Effect.Effect<A, E>,
    ) =>
      Option.isNone(rooms)
        ? send
        : rooms.value.startInMemberThread({ threadId, send }).pipe(
            Effect.retry({
              schedule: Schedule.spaced("5 seconds").pipe(
                Schedule.upTo({ duration: RUN_OUTCOME_WAIT_MS }),
              ),
              while: (error) =>
                trigger !== "manual" &&
                isRoomError(error) &&
                (error.code === "conflict" || (trigger === "webhook" && error.code === "paused")),
            }),
          );

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      slot?: DateTime.DateTime,
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      const run = Effect.gen(function* () {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const active = yield* findTask(task.id);
        if (active === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        const link = yield* findLink(active.id);
        // Whoever runs it by hand here runs it for this environment.
        const linkOrigin = link === null || link.revoked ? undefined : link.origin;
        if (link?.revoked === true && trigger !== "manual") {
          yield* pauseForRevokedLinks();
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The link that made this task was revoked.",
            });
          }
          return { task: active, threadId: null, dispatchFailed: false };
        }
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined &&
              DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        const checksQueuedRun =
          trigger === "scheduled" && active.schedule.type !== "once" && active.threadId !== null;
        if (checksQueuedRun && active.threadId !== null) {
          const occurrence = yield* unfinishedOccurrence(
            active.id,
            ThreadId.make(active.threadId),
            scheduledTaskThreadMode(active) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          if (occurrence !== null) {
            yield* rescheduleMissedRun(
              active,
              startedAt,
              occurrence === "awaiting"
                ? "previous occurrence still awaiting background work"
                : "previous occurrence still queued",
              occurrence === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first.
        if (trigger === "scheduled" && active.gateScript !== undefined) {
          const gate = yield* checkGate(active, active.gateScript);
          if (gate !== "passed") {
            yield* rescheduleMissedRun(
              active,
              yield* localNow,
              "gate script did not pass",
              gate === "skipped" ? undefined : gate,
              gate !== "skipped",
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // A pause or edit while the checks above awaited wins; the next poll reads the saved task.
        if (
          (checksQueuedRun || (trigger === "scheduled" && active.gateScript !== undefined)) &&
          (yield* findTask(active.id))?.updatedAt !== active.updatedAt
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // Reject queued deliveries after pause, same-id recreation or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : webhookPolicyBlock !== undefined
                  ? webhookPolicyBlock
                  : !active.enabled
                    ? "The task was paused before this delivery ran."
                    : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }
        if (active.roomId !== undefined || (active.threadId !== null && webhook === undefined)) {
          const refusal =
            active.roomId !== undefined || active.threadId === null
              ? null
              : yield* memberThreadRefusal(ThreadId.make(active.threadId));
          const reason =
            active.roomId !== undefined
              ? yield* roomSkipReason(active.roomId, trigger === "scheduled" ? active.prompt : null)
              : refusal?.code === "paused"
                ? refusal.message
                : null;
          if (reason !== null) {
            if (webhook !== undefined) return yield* new WebhookDeliverySkipped({ reason });
            return {
              task: yield* recordSkipped(active, startedAtIso, reason),
              threadId: null,
              dispatchFailed: false,
            };
          }
        }

        if (webhook === undefined) yield* markRunning(active.id, startedAtIso);
        else
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* markRunning(active.id, startedAtIso, webhook.deliveryId);
                // Recovery must distinguish this delivery from other windows waiting on the same task.
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running' WHERE delivery_id = ${webhook.deliveryId}`;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not start webhook run.", { taskId: task.id, cause }),
              ),
            );

        yield* notifyChanged;

        const fireKey =
          webhook === undefined
            ? directRunFireKey(active.id, startedAt, trigger)
            : `${active.id}:webhook:${webhook.deliveryId}`;
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
        const prompt = webhook?.prompt ?? active.prompt;
        const threadMode = scheduledTaskThreadMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: "queue",
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        // The link can be revoked from here on, so what the run commits is checked for it too.
        const runForLink = <A, E, R>(dispatch: Effect.Effect<A, E, R>) =>
          Effect.exit(
            linkOrigin === undefined
              ? dispatch
              : Effect.provideService(dispatch, DispatchCaller, {
                  sessionId: linkOrigin.sessionId,
                }),
          );
        const result =
          active.roomId !== undefined
            ? yield* runForLink(postToRoom(active.roomId, prompt, commandId))
            : active.threadId === null
              ? yield* runForLink(
                  resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                    Effect.flatMap((workspaceStrategy) =>
                      threadLaunch.launch({
                        commandId,
                        projectId: active.projectId,
                        title: active.title,
                        titleRenamed: true,
                        modelSelection: active.modelSelection,
                        runtimeMode: active.runtimeMode,
                        interactionMode: active.interactionMode,
                        workspaceStrategy,
                        ...(linkOrigin === undefined ? {} : { linkOrigin }),
                        initialMessage: {
                          messageId,
                          scheduledTaskId: active.id,
                          text: prompt,
                          attachments: [],
                        },
                        createdBy: active.createdBy,
                        creationSource: active.creationSource,
                      }),
                    ),
                    Effect.map((launched) => launched.threadId),
                    Effect.tap((threadId) =>
                      threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
                    ),
                  ),
                )
              : yield* runForLink(
                  // The stored selection only seeds fresh threads. A bound run
                  // follows the thread's current provider, so it passes none.
                  startInThread(
                    ThreadId.make(active.threadId),
                    trigger,
                    sendBound(ThreadId.make(active.threadId), active.projectId, 2),
                  ).pipe(Effect.as(ThreadId.make(active.threadId))),
                );

        const roomSkip = result._tag === "Failure" ? roomRunSkipReason(result.cause) : null;
        if (roomSkip !== null && webhook === undefined) {
          // markRunning stamped updated_at with startedAtIso; the skip overwrites that run.
          return {
            task: yield* recordSkipped(
              { ...active, updatedAt: startedAtIso },
              startedAtIso,
              roomSkip,
            ),
            threadId: null,
            dispatchFailed: false,
          };
        }
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value : null;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const origin = yield* readWebhookOrigin;
        const record = Effect.gen(function* () {
          const [row] = yield* getRows(task.id);
          const current = row === undefined ? null : yield* decodeRow(row, origin);
          const scheduleSource = current ?? task;
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            nextRunAt: movedOff
              ? null
              : nextRunAfterRun({ ...scheduleSource, lastRunAt: startedAtIso }, completedAt),
            lastRunStatus,
            lastRunError,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            startedAtIso,
            disable: movedOff,
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          if (!written) return { recorded: current, written };
          if (threadId !== null) {
            yield* sql`
              INSERT OR IGNORE INTO scheduled_task_pending_outcomes (
                message_id, task_id, thread_id, started_at
              ) VALUES (${messageId}, ${task.id}, ${threadId}, ${startedAtIso})
            `;
            return { recorded: completed, written };
          }
          if (movedOff) return { recorded: completed, written };
          yield* countRun(
            task.id,
            runSucceeded
              ? "succeeded"
              : { error: lastRunError ?? "The run failed.", accountProblem: false },
          );
          const [counted] = yield* getRows(task.id);
          return {
            recorded: counted === undefined ? completed : yield* decodeRow(counted, origin),
            written,
          };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* watchRunOutcome(active.id, startedAtIso, threadId, messageId);
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          // Only a server stop interrupts a timed run. It stays running so startup
          // recovery checks its receipt, as after a crash, and resends an unsent prompt.
          // A room post leaves no orchestration receipt, so a resend could post it twice.
          trigger === "scheduled" && task.roomId === undefined && Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : releaseStuckRun(task, startedAtIso, errorMessage(cause), webhook?.deliveryId),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (reserved) =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
      /** The task's own doing, unlike a slot the server slept through. */
      ownFailure = false,
    ) {
      const next = nextRunAt(task, now);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const reschedule = sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
        RETURNING task_id
      `;
      const updated = yield* sql
        .withTransaction(
          reschedule.pipe(
            Effect.tap((rows) =>
              rows.length > 0 && ownFailure && runError !== undefined
                ? countRun(task.id, { error: runError, accountProblem: false })
                : Effect.void,
            ),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
          ),
        );
      if (updated.length > 0) yield* notifyChanged;
    });

    // Deliveries held under a clock that was ahead; `pullForwardRuns` covers the timed runs.
    const pullBackPendingWebhooks = Effect.fn("ScheduledTaskService.pullBackPendingWebhooks")(
      function* (now: DateTime.Zoned) {
        // No coalescing window lasts longer than an hour.
        const latest = DateTime.toEpochMillis(now) + CLOCK_SET_BACK_MS;
        yield* sql`
          UPDATE scheduled_task_webhook_pending SET due_at = ${DateTime.toEpochMillis(now)}
          WHERE state = 'pending' AND due_at > ${latest}
        `;
        yield* pendingWebhooks.invalidate;
      },
    );
    let lastPolledAtMs = Infinity;

    const pullForwardRuns = Effect.fn("ScheduledTaskService.pullForwardRuns")(function* (
      now: DateTime.Zoned,
    ) {
      const rows = yield* sql<ScheduledTaskRow>`
        SELECT * FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at > ${iso(now)} AND last_run_status <> 'running'
      `.pipe(NodeSqliteClient.readOnly);
      let moved = false;
      for (const row of rows) {
        // An unreadable row is reported when it comes due.
        const task = yield* decodeRow(row).pipe(Effect.orElseSucceed(() => null));
        const next = task === null ? null : earlierNextRunAt(task, now);
        if (next === null) continue;
        const updated = yield* sql`
          UPDATE scheduled_tasks SET next_run_at = ${next}
          WHERE task_id = ${row.task_id}
            AND next_run_at IS ${row.next_run_at} AND last_run_at IS ${row.last_run_at}
          RETURNING task_id
        `;
        moved ||= updated.length > 0;
      }
      if (moved) yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const now = yield* localNow;
        const nowMs = DateTime.toEpochMillis(now);
        if (lastPolledAtMs - nowMs > CLOCK_SET_BACK_MS) {
          yield* pullBackPendingWebhooks(now).pipe(
            Effect.mapError((cause) => taskError("Could not reschedule tasks.", { cause })),
          );
        }
        lastPolledAtMs = nowMs;
        if (yield* dueTasks.isIdle(nowMs)) return;
        yield* pullForwardRuns(now).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not check schedule tasks against the clock", { cause }),
          ),
        );
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() => {
              // A missed slot does not skip a later one the server is back in time for.
              const slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? currentFixedTimeSlot(task.schedule, now)
                : dueAt;
              return slot === null
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled", undefined, slot);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              // Not awaited: a dispatch that never returns would hold the scheduler's
              // permit and stop every other task. activeRuns keeps a task to one run.
              Effect.forkIn(serviceScope, { startImmediately: true }),
            ),
          { discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const slot = task.enabled ? currentFixedTimeSlot(task.schedule, now) : null;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              // A slot still on time that came after the interrupted run started was never sent.
              const next =
                slot !== null &&
                Option.isSome(startedAt) &&
                DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot)
                  ? iso(slot)
                  : // Downtime must not push an interval back: count from the interrupted run.
                    task.schedule.type === "interval" && Option.isSome(startedAt)
                    ? nextRunAt(task, startedAt.value)
                    : nextRunAfterRun(task, now);
              // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
              // run that was due when it started (not a Run now ahead of it) commits its dispatch
              // with an accepted receipt; without one, run it again. An interval room post never
              // has a receipt, so it is not resent.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : task.enabled &&
                        task.schedule.type === "interval" &&
                        task.roomId === undefined &&
                        Option.isSome(startedAt) &&
                        Option.isSome(scheduledNext) &&
                        DateTime.toEpochMillis(scheduledNext.value) <=
                          DateTime.toEpochMillis(startedAt.value)
                      ? scheduledNext
                      : Option.none();
              const runCommandIds = Option.isSome(startedAt)
                ? directRunCommandIds(task.id, startedAt.value)
                : [];
              const retry =
                Option.isSome(retryAt) &&
                Option.isSome(startedAt) &&
                (yield* sql`
                  SELECT 1 FROM orchestration_command_receipts
                  WHERE status = 'accepted' AND command_id IN ${sql.in(runCommandIds)}
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.length === 0),
                  Effect.orElseSucceed(() => false),
                ));
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    thread_id = ${recoveredThread(runCommandIds)},
                    next_run_at = ${retry && Option.isSome(retryAt) ? iso(retryAt.value) : next},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN ${retry ? 1 : 0} = 1 THEN 0 WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* sql<{
      task_id: ScheduledTaskId;
      started_at: string;
      thread_id: ThreadId;
      message_id: MessageId;
    }>`
      SELECT task_id, started_at, thread_id, message_id FROM scheduled_task_pending_outcomes
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) => watchRunOutcome(row.task_id, row.started_at, row.thread_id, row.message_id),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      listRows().pipe(
        Effect.map((tasks) => ({
          tasks,
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    /** The room a save targets; an unchanged target that has since gone stays editable. */
    const requireRoomTarget = Effect.fn("ScheduledTaskService.requireRoomTarget")(function* (
      roomId: RoomId,
      changed: boolean,
      taskId: ScheduledTaskId,
    ) {
      if (Option.isNone(rooms)) {
        return changed ? yield* taskError(ROOMS_UNAVAILABLE, { taskId }) : null;
      }
      const found = yield* Effect.result(rooms.value.getRoom(roomId));
      if (Result.isFailure(found)) {
        return changed ? yield* taskError(found.failure.message, { taskId }) : null;
      }
      const { room } = found.success;
      if (changed && room.archivedAt !== null) {
        return yield* taskError("That room is archived. Restore it or pick another room.", {
          taskId,
        });
      }
      return room;
    });

    const upsert: ScheduledTaskService["Service"]["upsert"] = Effect.fn(
      "ScheduledTaskService.upsert",
    )(function* (input, linkOrigin) {
      // A webhook task the policy blocks can still be edited while it is off.
      if (input.enabled && input.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }
      const now = yield* localNow;
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));
      // Look up by the *resolved* id so idempotent creates (commandId replays)
      // keep their run history, and so real load failures propagate instead
      // of silently resetting an existing row.
      const existingTask = yield* findTask(id);
      const roomId =
        input.roomId === undefined ? existingTask?.roomId : (input.roomId ?? undefined);
      const room =
        roomId === undefined
          ? null
          : yield* requireRoomTarget(roomId, roomId !== existingTask?.roomId, id);
      const projectId = room?.projectId ?? input.projectId;
      // A room task posts into its room, so it never binds a thread.
      const threadMode =
        roomId === undefined ? resolveThreadMode(input, existingTask) : "new_thread";
      const keptThreadId =
        input.threadId ?? (input.unbindThread === true ? null : (existingTask?.threadId ?? null));
      // A bound thread belongs to its project, so moving the task leaves it for a new one.
      const movedOffThread =
        existingTask !== null &&
        existingTask.projectId !== projectId &&
        keptThreadId === existingTask.threadId;
      const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;
      // An unchanged destination is not rechecked, so a task on an archived thread stays editable.
      if (threadId !== null && threadId !== existingTask?.threadId) {
        yield* requireDestinationThread(threadId, projectId, id);
      }
      // Refused on save rather than at run time; a disabled task can still be saved, so one
      // stored above the ceiling can be turned off before its mode is lowered. A task bound to a
      // thread runs in that thread's mode, which the orchestrator checks instead. Checked before
      // the save consumes a webhook secret.
      const modeDenial =
        input.enabled && threadId === null && roomId === undefined
          ? managedRuntimeModeDenial(managedPolicy.summary, input.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });
      // Keep the existing next_run_at when the schedule itself is untouched:
      // editing a title or prompt must not postpone (or resurrect) a due
      // run — only schedule/enabled changes restart the clock.
      const schedule: ScheduledTask["schedule"] =
        input.schedule.type === "webhook"
          ? {
              type: "webhook",
              signature:
                input.schedule.signature == null
                  ? null
                  : {
                      header: input.schedule.signature.header.toLowerCase(),
                      encoding: input.schedule.signature.encoding,
                      prefix: input.schedule.signature.prefix,
                    },
              maxDeliveryAgeMinutes: input.schedule.maxDeliveryAgeMinutes ?? null,
              ...(input.schedule.dedupe === undefined
                ? existingTask?.schedule.type === "webhook" &&
                  existingTask.schedule.dedupe !== undefined
                  ? { dedupe: existingTask.schedule.dedupe }
                  : {}
                : { dedupe: input.schedule.dedupe }),
              ...webhookFilters(
                // Omitted keeps the stored filters, so a client that predates
                // them can re-save a task without clearing them.
                input.schedule.filters ??
                  (existingTask?.schedule.type === "webhook"
                    ? existingTask.schedule.filters
                    : undefined),
              ),
            }
          : input.schedule.type === "once"
            ? { type: "once", runAt: iso(DateTime.makeUnsafe(input.schedule.runAt)) }
            : input.schedule;
      let webhook;
      if (input.schedule.type === "webhook") {
        const existing = existingTask === null ? null : yield* findWebhookCredentials(id);
        const token = existing?.token ?? (yield* newWebhookToken);
        const signature = input.schedule.type === "webhook" ? input.schedule.signature : null;
        // A secretRef is a value the user entered for an agent; this
        // save consumes it, so it cannot be used again. A replay of a
        // save that already used it keeps the secret that save stored.
        const replay = input.commandId !== undefined && existing?.secret != null;
        const fromRef =
          signature?.secretRef === undefined
            ? undefined
            : yield* secretRequests
                .consume({ ref: signature.secretRef, projectId })
                .pipe(
                  Effect.catch((error) =>
                    replay ? Effect.void : Effect.fail(taskError(error.message, { taskId: id })),
                  ),
                );
        // A ref, when given, is the only source: a plain secret sent
        // alongside it must not replace what a replayed save stored.
        const provided = signature?.secretRef === undefined ? signature?.secret : fromRef;
        const secret = signature == null ? null : (provided ?? existing?.secret ?? null);
        const secretChanged = signature == null || provided !== undefined || existing === null;
        if (signature != null && secret === null) {
          return yield* taskError("A webhook signature check needs a signing secret.", {
            taskId: id,
          });
        }
        webhook = { token, secret, secretChanged };
      } else {
        webhook = { token: null, secret: null, secretChanged: true };
      }
      const workspaceStrategy = yield* resolveWorkspaceStrategy(projectId, input.workspaceStrategy);
      const scheduleUnchanged =
        existingTask !== null &&
        existingTask.enabled === input.enabled &&
        isSameSchedule(existingTask.schedule, schedule);
      if (!scheduleUnchanged)
        yield* requireFutureOnce({ enabled: input.enabled, schedule }, now, id);
      const gateScript =
        input.gateScript === undefined ? existingTask?.gateScript : input.gateScript;
      const task: ScheduledTask = {
        id,
        title: input.title,
        prompt: input.prompt,
        enabled: input.enabled,
        schedule,
        projectId,
        threadId,
        threadMode,
        ...(roomId === undefined ? {} : { roomId }),
        workspaceStrategy,
        modelSelection: input.modelSelection,
        runtimeMode: input.runtimeMode,
        interactionMode: input.interactionMode,
        createdBy: existingTask?.createdBy ?? input.createdBy ?? "user",
        creationSource: input.creationSource ?? "web",
        createdAt: existingTask?.createdAt ?? iso(now),
        updatedAt: iso(now),
        nextRunAt: scheduleUnchanged
          ? existingTask.nextRunAt
          : nextRunAt({ enabled: input.enabled, schedule }, now),
        lastRunAt: existingTask?.lastRunAt ?? null,
        lastRunStatus: existingTask?.lastRunStatus ?? "never",
        lastRunError: existingTask?.lastRunError ?? null,
        runCount: existingTask?.runCount ?? 0,
        ...(gateScript == null ? {} : { gateScript }),
      };
      const caller = yield* DispatchCaller;
      // One transaction, so a task saved for a link is either refused or paused by its revocation.
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const standing = yield* callerStanding(caller).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
            );
            if (standing === "revoked")
              return yield* taskError("This client's access was revoked.", { taskId: id });
            // Work its user here went on with after the revocation is this environment's own.
            const forLink = linkOrigin !== undefined && !(yield* isRevoked(linkOrigin.sessionId));
            if (input.enabled) yield* stopCountingEarlierRuns(id);
            yield* saveTask(
              task,
              input.requireExisting === true,
              scheduleUnchanged ? existingTask.schedule : null,
              threadId === null && input.unbindThread === true
                ? (existingTask?.threadId ?? null)
                : null,
              webhook,
              forLink ? encodeLinkOriginJson(linkOrigin) : null,
            );
          }),
        )
        .pipe(
          Effect.catchTags({
            SqlError: (cause) => taskError("Could not save schedule task.", { taskId: id, cause }),
          }),
        );
      yield* notifyChanged;
      const saved = (yield* findTask(id)) ?? task;
      // Checked after the read: a revocation changes the address, and its link is not told the new one.
      const standing = yield* callerStanding(caller).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      if (standing === "revoked")
        return yield* taskError("This client's access was revoked.", { taskId: id });
      return { task: saved };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const existing = yield* loadTask(input.id);
      if (existing.enabled === input.enabled) return { task: existing };
      if (
        input.enabled &&
        existing.schedule.type === "webhook" &&
        webhookPolicyBlock !== undefined
      ) {
        return yield* taskError(webhookPolicyBlock, { taskId: input.id });
      }
      const modeDenial =
        input.enabled && existing.threadId === null && existing.roomId === undefined
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: input.id });
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const write = sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              link_origin_json = CASE
                WHEN ${input.enabled ? 1 : 0} = 1 THEN ${adoptedLinkOrigin}
                ELSE link_origin_json
              END,
              failure_streak = 0,
              account_failure_streak = 0,
              auto_pause_json = NULL,
              next_run_at = ${next},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id}
          RETURNING task_id
        `;
      const updated = yield* sql
        .withTransaction(
          Effect.andThen(input.enabled ? stopCountingEarlierRuns(input.id) : Effect.void, write),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      yield* notifyChanged;
      const { autoPause: _cleared, ...resumed } = existing;
      return {
        task: { ...resumed, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
      };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input) =>
      deleteRow(input.id).pipe(
        Effect.andThen(forgetWebhookTask(input.id)),
        Effect.andThen(notifyChanged),
        Effect.as({ id: input.id }),
      );

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            yield* sql`
            DELETE FROM scheduled_task_pending_outcomes
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual").pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliveryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliveryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliveryRow>`
        SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
          WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter(
            (entry) => Math.abs(nowMs - entry.at) < 60_000,
          );
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => Math.abs(nowMs - at) < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => Math.abs(nowMs - at) < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:"))
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const runWebhookDelivery = Effect.fn("ScheduledTaskService.runWebhookDelivery")(function* (
      task: ScheduledTask,
      deliveryId: string,
      prompt: string,
    ) {
      const runOutcome = (outcome: "started" | "skipped" | "failed") =>
        Effect.all([
          Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
          Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
        ]);
      const dispatched = yield* Ref.make(false);
      return yield* runTask(task, "webhook", { deliveryId, prompt, dispatched }).pipe(
        Effect.flatMap(({ dispatchFailed }) =>
          dispatchFailed
            ? runOutcome("failed").pipe(
                Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                Effect.andThen(releaseFailedDelivery(deliveryId)),
              )
            : runOutcome("started"),
        ),
        Effect.catchTags({
          WebhookDeliverySkipped: (skipped) =>
            runOutcome("skipped").pipe(
              Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
              Effect.andThen(releaseFailedDelivery(deliveryId)),
            ),
        }),
        Effect.as(true),
        // Dispatch success owns the replay key even if later bookkeeping fails.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const started = yield* Ref.get(dispatched);
            yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
            yield* runOutcome(started ? "started" : "failed");
            yield* markDeliveryFailed(
              deliveryId,
              started
                ? "The run started, but completion could not be recorded."
                : "The run failed to start.",
            );
            if (!started) {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const counted =
                      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                    if (counted.length > 0)
                      yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                  }),
                )
                .pipe(Effect.mapError(dedupeError));
              yield* releaseFailedDelivery(deliveryId);
            }
            // Pending windows retry the same command id to finish bookkeeping.
            return !started;
          }),
        ),
      );
    });

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (request: WebhookTriggerRequest) {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        request.relayDeliveryId === undefined
          ? `delivery:${yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) => taskError("Could not generate delivery id.", { cause })),
              )}`
          : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || request.relayDeliveryId === undefined
          ? Effect.succeed(result)
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${request.relayDeliveryId}
              `.pipe(Effect.ignore, Effect.as(result));
      // From the claim until the run is forked nothing may interrupt: a
      // request dropped in between (the relay hangs up after its timeout)
      // would leave a claimed delivery that never runs, or a queue slot that
      // is never released.
      return yield* Effect.uninterruptible(
        Effect.gen(function* () {
          if (request.relayDeliveryId !== undefined) {
            const claimed = yield* sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${request.relayDeliveryId}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
              Effect.mapError((cause) =>
                taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
              ),
            );
            if (claimed.length === 0) {
              yield* observe("duplicate");
              return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now))) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter(
              (entry) => Math.abs(DateTime.toEpochMillis(now) - entry.at) < 60_000,
            ).length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          // The address can change after the look above. A delivery is stored before that or refused.
          const checkToken = Effect.gen(function* () {
            const current = yield* sql`
              SELECT 1 FROM scheduled_tasks
              WHERE task_id = ${task.id} AND webhook_token = ${row.webhook_token}
            `;
            if (current.length === 0) return yield* Effect.fail("token_changed" as const);
          });
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(Effect.andThen(checkToken, effect)).pipe(
              Effect.catch((cause) =>
                cause === "token_changed" ||
                cause === "first_rejected" ||
                cause === "rejected" ||
                cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "token_changed"
                          ? ("not_found" as const)
                          : cause === "queue_full"
                            ? ("queue_full" as const)
                            : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          // A bot's thread can be busy or paused for hours, longer than this process may live.
          const durable =
            Option.isSome(rooms) &&
            task.threadId !== null &&
            (yield* rooms.value
              .isMemberThread(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => false)));
          const deduped =
            schedule.dedupe === undefined && !durable
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                      durable,
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if (deduped.outcome === "not_found") {
              yield* observe("not_found");
              return yield* releaseClaim({ _tag: "not_found" } as const);
            }
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if (admitted.outcome === "not_found") {
              yield* observe("not_found");
              return yield* releaseClaim({ _tag: "not_found" } as const);
            }
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          const permit = yield* webhookPermit(task.id);
          yield* runWebhookDelivery(task, deliveryId, rendered.prompt).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (request.relayDeliveryId === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
        ),
      );
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = DateTime.toEpochMillis(yield* localNow);
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              // The row waits in the table, so a restart changes nothing for it.
              if (yield* heldByBot(taskId)) return;
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* runWebhookDelivery(task, entry.delivery_id, rendered.prompt))) return;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    return ScheduledTaskService.of({
      list,
      find: findTask,
      findSettled,
      subscribeList,
      notifyChanged,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      pauseForRevokedLinks,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
    });
  }),
);
