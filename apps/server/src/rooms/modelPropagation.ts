// 职责：在 Bot / 成员默认模型变更时，仅对仍沿用旧 effective defaultModel 的活跃线程派发 thread.model-selection.set。
// 边界：比较前规范化模型表示（alias/canonical、大小写与裸 n9-harness/ 前缀）；忙碌/停用房间的更新持久化为待同步项，并在 run terminal / 恢复 / 下次投递前补偿；绝不覆盖用户手选的不同模型。
// oxlint-disable effecttsgo/node-builtin-import -- Command ids need a per-dispatch unique suffix.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  type RoomId,
  type RoomMemberInstanceId,
  type ServerProvider,
} from "@n9tools/contracts";
import {
  advertisedProviderModel,
  createModelSelection,
  modelSelectionsEqual,
  normalizeModelSlug,
  providerModelMatchesModelName,
} from "@n9tools/shared/model";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  loadModelValidationContext,
  validateModelSelection,
  type ModelValidationContextValue,
  type ModelValidationDependencies,
} from "./modelValidation.ts";

export interface ThreadModelUpdate {
  readonly threadId: ThreadId;
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
  readonly roomId?: RoomId | undefined;
  readonly instanceId?: RoomMemberInstanceId | undefined;
}

export interface ThreadModelUpdateOptions {
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly roomId?: RoomId | undefined;
  readonly instanceId?: RoomMemberInstanceId | undefined;
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeSelection = Schema.decodeUnknownOption(ModelSelection);
const parseSelection = (raw: string) =>
  decodeUnknownJson(raw).pipe(Option.flatMap(decodeSelection));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
const busyTag = "OrchestratorProviderSelectionBusyError";

const isBusyCause = (cause: Cause.Cause<unknown>): boolean => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isNone(failure)) return false;
  const value: unknown = failure.value;
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { readonly _tag?: unknown })._tag === busyTag
  );
};

const causeHasTag = (cause: Cause.Cause<unknown>, tag: string): boolean => {
  const failure = Cause.findErrorOption(cause);
  if (Option.isNone(failure)) return false;
  const stack: Array<unknown> = [failure.value];
  const seen = new Set<unknown>();
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== "object" || value === null || seen.has(value)) continue;
    seen.add(value);
    if ((value as { readonly _tag?: unknown })._tag === tag) return true;
    const nested = (value as { readonly cause?: unknown }).cause;
    if (nested !== undefined && nested !== value) stack.push(nested);
  }
  return false;
};

function optionsEquivalent(left: ModelSelection, right: ModelSelection): boolean {
  if (left.instanceId !== right.instanceId) return false;
  return modelSelectionsEqual(
    {
      instanceId: left.instanceId,
      model: "__model__",
      ...(left.options === undefined ? {} : { options: left.options }),
    },
    {
      instanceId: right.instanceId,
      model: "__model__",
      ...(right.options === undefined ? {} : { options: right.options }),
    },
  );
}

function canonicalModelName(
  selection: ModelSelection,
  providers?: ReadonlyArray<ServerProvider> | undefined,
): string {
  const provider = providers?.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider !== undefined) {
    const advertised = advertisedProviderModel(provider, selection.model);
    if (advertised !== undefined) return advertised.slug;
  }
  const normalized = normalizeModelSlug(
    selection.model,
    provider?.driver ?? ProviderDriverKind.make(selection.instanceId),
  );
  return normalized ?? selection.model;
}

function canonicalSelection(
  selection: ModelSelection,
  providers?: ReadonlyArray<ServerProvider> | undefined,
): ModelSelection {
  return createModelSelection(
    selection.instanceId,
    canonicalModelName(selection, providers),
    selection.options,
  );
}

function modelSelectionsEquivalent(
  left: ModelSelection,
  right: ModelSelection,
  providers?: ReadonlyArray<ServerProvider> | undefined,
): boolean {
  if (left.instanceId !== right.instanceId) return false;
  if (!optionsEquivalent(left, right)) return false;
  const leftModel = canonicalModelName(left, providers);
  const rightModel = canonicalModelName(right, providers);
  return (
    leftModel.toLowerCase() === rightModel.toLowerCase() ||
    providerModelMatchesModelName({ slug: leftModel }, rightModel)
  );
}

export function threadModelUpdate(
  threadId: ThreadId,
  previous: ModelSelection,
  next: ModelSelection,
  options: ThreadModelUpdateOptions = {},
): ThreadModelUpdate | null {
  return modelSelectionsEquivalent(previous, next, options.providers)
    ? null
    : {
        threadId,
        previous,
        next,
        ...(options.roomId === undefined ? {} : { roomId: options.roomId }),
        ...(options.instanceId === undefined ? {} : { instanceId: options.instanceId }),
      };
}

interface PendingModelSyncRow {
  readonly thread_id: string;
  readonly room_id: string | null;
  readonly instance_id: string | null;
  readonly previous_json: string;
  readonly next_json: string;
}

interface PendingModelSync {
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

const pendingReadFailure = (
  filter: { readonly threadId?: string | undefined; readonly roomId?: string | undefined },
  cause: Cause.Cause<unknown>,
) =>
  Effect.logWarning("modelPropagation: failed to read pending model syncs", {
    ...(filter.threadId === undefined ? {} : { threadId: filter.threadId }),
    ...(filter.roomId === undefined ? {} : { roomId: filter.roomId }),
    cause: String(cause),
  });

const readPendingRows = Effect.fn("modelPropagation.readPendingRows")(function* (
  sql: SqlClient.SqlClient,
  filter: { readonly threadId?: string | undefined; readonly roomId?: string | undefined } = {},
) {
  const rows =
    filter.threadId !== undefined
      ? yield* sql<PendingModelSyncRow>`
          SELECT thread_id, room_id, instance_id, previous_json, next_json
          FROM room_member_pending_model_sync
          WHERE thread_id = ${filter.threadId}
          LIMIT 1
        `.pipe(
          Effect.catchCause((cause) =>
            pendingReadFailure(filter, cause).pipe(
              Effect.as([] as ReadonlyArray<PendingModelSyncRow>),
            ),
          ),
        )
      : filter.roomId !== undefined
        ? yield* sql<PendingModelSyncRow>`
            SELECT thread_id, room_id, instance_id, previous_json, next_json
            FROM room_member_pending_model_sync
            WHERE room_id = ${filter.roomId}
          `.pipe(
            Effect.catchCause((cause) =>
              pendingReadFailure(filter, cause).pipe(
                Effect.as([] as ReadonlyArray<PendingModelSyncRow>),
              ),
            ),
          )
        : yield* sql<PendingModelSyncRow>`
            SELECT thread_id, room_id, instance_id, previous_json, next_json
            FROM room_member_pending_model_sync
          `.pipe(
            Effect.catchCause((cause) =>
              pendingReadFailure(filter, cause).pipe(
                Effect.as([] as ReadonlyArray<PendingModelSyncRow>),
              ),
            ),
          );
  return rows;
});

const deletePending = Effect.fn("modelPropagation.deletePending")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  yield* sql`
    DELETE FROM room_member_pending_model_sync WHERE thread_id = ${threadId}
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("modelPropagation: failed to delete pending model sync", {
        threadId,
        cause: String(cause),
      }),
    ),
  );
});

const savePending = Effect.fn("modelPropagation.savePending")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly roomId: string | null;
    readonly instanceId: string | null;
    readonly previous: ModelSelection;
    readonly next: ModelSelection;
  },
) {
  const now = yield* nowIso;
  yield* sql`
    INSERT INTO room_member_pending_model_sync (
      thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
    ) VALUES (
      ${input.threadId}, ${input.roomId}, ${input.instanceId},
      ${encodeUnknownJson(input.previous)}, ${encodeUnknownJson(input.next)}, ${now}, ${now}
    )
    ON CONFLICT(thread_id) DO UPDATE SET
      room_id = COALESCE(excluded.room_id, room_member_pending_model_sync.room_id),
      instance_id = COALESCE(excluded.instance_id, room_member_pending_model_sync.instance_id),
      previous_json = excluded.previous_json,
      next_json = excluded.next_json,
      updated_at = excluded.updated_at
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("modelPropagation: failed to persist pending model sync", {
        threadId: input.threadId,
        roomId: input.roomId,
        instanceId: input.instanceId,
        cause: String(cause),
      }),
    ),
  );
});

const decodePending = (row: PendingModelSyncRow): PendingModelSync | null => {
  const previous = parseSelection(row.previous_json);
  const next = parseSelection(row.next_json);
  return Option.isSome(previous) && Option.isSome(next)
    ? { previous: previous.value, next: next.value }
    : null;
};

interface ThreadScopeState {
  readonly roomId: string;
  readonly instanceId: string;
  readonly memberActive: boolean;
  readonly archived: boolean;
  readonly paused: boolean;
  readonly projectBound: boolean;
  readonly projectId: string | null;
  readonly workspaceRoot: string | null;
}

type ScopeRead =
  | { readonly kind: "found"; readonly state: ThreadScopeState }
  | { readonly kind: "missing" }
  | { readonly kind: "none" }
  | { readonly kind: "error" };

const readScopeByIds = Effect.fn("modelPropagation.readScopeByIds")(function* (
  sql: SqlClient.SqlClient,
  roomId: string,
  instanceId: string,
): Effect.fn.Return<ScopeRead, never, never> {
  const rows = yield* sql<{
    readonly member_status: string;
    readonly archived_at: string | null;
    readonly paused: number;
    readonly project_binding: string;
    readonly project_id: string | null;
    readonly workspace_root: string | null;
  }>`
    SELECT rmi.status AS member_status, r.archived_at, r.paused, r.project_binding,
           (SELECT f.project_id FROM room_folders f
            WHERE f.room_id = r.room_id
            ORDER BY f.sort_order ASC, f.project_id ASC LIMIT 1) AS project_id,
           (SELECT p.workspace_root FROM projection_projects p
            WHERE p.project_id = (
              SELECT f.project_id FROM room_folders f
              WHERE f.room_id = r.room_id
              ORDER BY f.sort_order ASC, f.project_id ASC LIMIT 1
            ) AND p.deleted_at IS NULL LIMIT 1) AS workspace_root
    FROM room_member_instances rmi
    JOIN rooms r ON r.room_id = rmi.room_id
    WHERE rmi.room_id = ${roomId} AND rmi.instance_id = ${instanceId}
    LIMIT 1
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("modelPropagation: failed to read member/room state", {
        roomId,
        instanceId,
        cause: String(cause),
      }).pipe(Effect.as(null)),
    ),
  );
  if (rows === null) return { kind: "error" };
  if (rows.length === 0) return { kind: "missing" };
  const row = rows[0]!;
  return {
    kind: "found",
    state: {
      roomId,
      instanceId,
      memberActive: row.member_status === "active",
      archived: row.archived_at !== null,
      paused: row.paused !== 0,
      projectBound: row.project_binding === "project",
      projectId: row.project_id,
      workspaceRoot: row.workspace_root,
    } satisfies ThreadScopeState,
  };
});

type StandaloneProjectResult =
  | {
      readonly kind: "found";
      readonly projectId: string | null;
      readonly workspaceRoot: string | null;
    }
  | { readonly kind: "missing" }
  | { readonly kind: "error" };

const readStandaloneProject = Effect.fn("modelPropagation.readStandaloneProject")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
): Effect.fn.Return<StandaloneProjectResult, never, never> {
  const rows = yield* sql<{
    readonly project_id: string | null;
    readonly workspace_root: string | null;
  }>`
    SELECT bt.project_id, p.workspace_root
    FROM bot_threads bt
    JOIN bots b ON b.bot_id = bt.bot_id AND b.status = 'active'
    LEFT JOIN projection_projects p
      ON p.project_id = bt.project_id AND p.deleted_at IS NULL
    WHERE bt.thread_id = ${threadId} AND bt.status = 'active'
    LIMIT 1
  `.pipe(
    Effect.map((records) => ({ kind: "found" as const, records })),
    Effect.catchCause((cause) =>
      Effect.logWarning("modelPropagation: failed to read standalone thread project", {
        threadId,
        cause: String(cause),
      }).pipe(Effect.as({ kind: "error" as const })),
    ),
  );
  if (rows.kind === "error") return rows;
  const row = rows.records[0];
  if (row === undefined) return { kind: "missing" as const };
  return {
    kind: "found" as const,
    projectId: row.project_id,
    workspaceRoot: row.workspace_root,
  };
});

type RoomThreadBindingState = "active" | "stale" | "error";

interface RoomThreadBindingRow {
  readonly binding_status: string;
  readonly tombstoned: number;
}

const readRoomThreadBindingState = Effect.fn("modelPropagation.readRoomThreadBindingState")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
    roomId: string,
    instanceId: string,
  ): Effect.fn.Return<RoomThreadBindingState, never, never> {
    const query:
      | { readonly kind: "ok"; readonly rows: ReadonlyArray<RoomThreadBindingRow> }
      | { readonly kind: "error" } = yield* sql<RoomThreadBindingRow>`
        SELECT rit.binding_status,
               EXISTS (
                 SELECT 1 FROM room_deleted_tombstoned_threads t
                 WHERE t.thread_id = rit.thread_id
               ) AS tombstoned
        FROM room_instance_threads rit
        WHERE rit.thread_id = ${String(threadId)}
          AND rit.room_id = ${roomId}
          AND rit.instance_id = ${instanceId}
        LIMIT 1
      `.pipe(
      Effect.map(
        (rows): { readonly kind: "ok"; readonly rows: ReadonlyArray<RoomThreadBindingRow> } => ({
          kind: "ok",
          rows,
        }),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("modelPropagation: failed to read room thread binding", {
          threadId,
          cause: String(cause),
        }).pipe(Effect.as({ kind: "error" as const })),
      ),
    );
    if (query.kind === "error") return "error";
    const row = query.rows[0];
    if (row === undefined || row.binding_status !== "active" || row.tombstoned !== 0) {
      return "stale";
    }
    return "active";
  },
);

const readPreviousPendingSelection = Effect.fn("modelPropagation.readPreviousPendingSelection")(
  function* (
    sql: SqlClient.SqlClient,
    threadId: ThreadId,
    fallback: ModelSelection,
    providers?: ReadonlyArray<ServerProvider>,
  ) {
    const rows = yield* readPendingRows(sql, { threadId: String(threadId) });
    const existing = rows[0] === undefined ? null : decodePending(rows[0]);
    return existing !== null && modelSelectionsEquivalent(existing.next, fallback, providers)
      ? existing.previous
      : fallback;
  },
);

const resolveThreadScope = Effect.fn("modelPropagation.resolveThreadScope")(function* (
  sql: SqlClient.SqlClient,
  update: ThreadModelUpdate,
): Effect.fn.Return<ScopeRead, never, never> {
  if (update.roomId !== undefined && update.instanceId !== undefined) {
    return yield* readScopeByIds(sql, update.roomId, update.instanceId);
  }
  const rows = yield* sql<{ readonly room_id: string; readonly instance_id: string }>`
    SELECT room_id, instance_id FROM room_instance_threads
    WHERE thread_id = ${update.threadId}
    LIMIT 1
  `.pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("modelPropagation: failed to resolve thread member scope", {
        threadId: update.threadId,
        cause: String(cause),
      }).pipe(
        Effect.as([] as ReadonlyArray<{ readonly room_id: string; readonly instance_id: string }>),
      ),
    ),
  );
  const row = rows[0];
  if (row === undefined) return { kind: "none" };
  return yield* readScopeByIds(sql, row.room_id, row.instance_id);
});

type ThreadRecordLike = {
  readonly thread?: {
    readonly deletedAt?: unknown;
    readonly modelSelection?: ModelSelection;
  };
};

type ThreadReadResult =
  | { readonly kind: "gone" }
  | { readonly kind: "read_failed" }
  | { readonly kind: "thread"; readonly thread: NonNullable<ThreadRecordLike["thread"]> };

const readThread = Effect.fn("modelPropagation.readThread")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
): Effect.fn.Return<ThreadReadResult, never, never> {
  const result = yield* threads.getThreadRecords(threadId, []).pipe(
    Effect.map((records) => ({ kind: "ok" as const, records })),
    Effect.catchCause(
      (
        cause,
      ): Effect.Effect<{ readonly kind: "gone" } | { readonly kind: "read_failed" }, never> => {
        if (causeHasTag(cause, "ProjectionStoreThreadNotFoundError")) {
          return Effect.succeed({ kind: "gone" as const });
        }
        return Effect.logWarning("modelPropagation: failed to read thread records", {
          threadId,
          cause: String(cause),
        }).pipe(Effect.as({ kind: "read_failed" as const }));
      },
    ),
  );
  if (result.kind !== "ok") return result;
  const thread = (result.records as ThreadRecordLike | null | undefined)?.thread;
  if (thread === undefined || thread === null) return { kind: "gone" as const };
  if (thread.deletedAt !== null && thread.deletedAt !== undefined) {
    return { kind: "gone" as const };
  }
  return { kind: "thread" as const, thread };
});

const selectionAllowedForProject = (
  context: ModelValidationContextValue | null,
  validationProvided: boolean,
  selection: ModelSelection,
  projectId: string | null,
  workspaceRoot: string | null,
): boolean => {
  if (!validationProvided) return true;
  if (context === null) return false;
  if (projectId === null) return false;
  const check = validateModelSelection(context, selection, {
    projectId: ProjectId.make(projectId),
    allowProjectEnabled: false,
    workspaceRoot: workspaceRoot ?? undefined,
  });
  return check.ok;
};

export const dispatchThreadModelSelectionUpdates = Effect.fn(
  "modelPropagation.dispatchThreadModelSelectionUpdates",
)(function* (input: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
  readonly updates: ReadonlyArray<ThreadModelUpdate>;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly validation?: ModelValidationDependencies | undefined;
}) {
  if (input.threads === undefined || input.updates.length === 0) return;
  const context =
    input.validation === undefined ? null : yield* loadModelValidationContext(input.validation);
  const providers = input.providers ?? context?.providers;
  const maybeSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sql = Option.isSome(maybeSql) ? maybeSql.value : null;
  for (const update of input.updates) {
    if (modelSelectionsEquivalent(update.previous, update.next, providers)) continue;
    const nextSelection = canonicalSelection(update.next, providers);
    const scope: ScopeRead =
      sql === null ? { kind: "none" } : yield* resolveThreadScope(sql, update);
    if (scope.kind === "missing") {
      if (sql !== null) yield* deletePending(sql, update.threadId);
      continue;
    }
    if (scope.kind === "found" && !scope.state.memberActive) {
      if (sql !== null) yield* deletePending(sql, update.threadId);
      continue;
    }
    if (scope.kind === "error") {
      if (sql !== null) {
        yield* savePending(sql, {
          threadId: update.threadId,
          roomId: update.roomId ?? null,
          instanceId: update.instanceId ?? null,
          previous: canonicalSelection(
            yield* readPreviousPendingSelection(sql, update.threadId, update.previous, providers),
            providers,
          ),
          next: nextSelection,
        });
      }
      continue;
    }
    const scopeState = scope.kind === "found" ? scope.state : null;
    if (sql !== null && scopeState !== null) {
      const bindingState = yield* readRoomThreadBindingState(
        sql,
        update.threadId,
        scopeState.roomId,
        scopeState.instanceId,
      );
      if (bindingState === "stale") {
        yield* deletePending(sql, update.threadId);
        continue;
      }
      if (bindingState === "error") {
        yield* savePending(sql, {
          threadId: update.threadId,
          roomId: scopeState.roomId,
          instanceId: scopeState.instanceId,
          previous: canonicalSelection(
            yield* readPreviousPendingSelection(sql, update.threadId, update.previous, providers),
            providers,
          ),
          next: nextSelection,
        });
        continue;
      }
    }
    const deferForRoom =
      scopeState !== null && (scopeState.archived || scopeState.paused || !scopeState.projectBound);
    if (
      scopeState !== null &&
      scopeState.memberActive &&
      scopeState.projectBound &&
      !scopeState.archived &&
      !scopeState.paused &&
      !selectionAllowedForProject(
        context,
        input.validation !== undefined,
        nextSelection,
        scopeState.projectId,
        scopeState.workspaceRoot,
      )
    ) {
      yield* Effect.logWarning("modelPropagation: skipped model sync for project-disabled model", {
        threadId: update.threadId,
        roomId: scopeState.roomId,
      });
      continue;
    }
    const read = yield* readThread(input.threads, update.threadId);
    if (read.kind === "gone") {
      if (sql !== null) yield* deletePending(sql, update.threadId);
      continue;
    }
    if (read.kind === "read_failed") {
      if (sql !== null) {
        yield* savePending(sql, {
          threadId: update.threadId,
          roomId: scopeState?.roomId ?? update.roomId ?? null,
          instanceId: scopeState?.instanceId ?? update.instanceId ?? null,
          previous: canonicalSelection(
            yield* readPreviousPendingSelection(sql, update.threadId, update.previous, providers),
            providers,
          ),
          next: nextSelection,
        });
      }
      continue;
    }
    const current = read.thread.modelSelection;
    if (current === undefined) {
      yield* Effect.logWarning("modelPropagation: thread has no model selection", {
        threadId: update.threadId,
      });
      continue;
    }
    const pendingRow =
      sql === null ? undefined : (yield* readPendingRows(sql, { threadId: update.threadId }))[0];
    const pending = pendingRow === undefined ? null : decodePending(pendingRow);
    const canApply =
      modelSelectionsEquivalent(current, update.previous, providers) ||
      (pending !== null &&
        modelSelectionsEquivalent(current, pending.previous, providers) &&
        modelSelectionsEquivalent(update.previous, pending.next, providers));
    if (!canApply) {
      if (
        sql !== null &&
        pending !== null &&
        !modelSelectionsEquivalent(current, pending.previous, providers)
      ) {
        yield* deletePending(sql, update.threadId);
      }
      continue;
    }
    if (modelSelectionsEquivalent(current, nextSelection, providers)) {
      if (sql !== null) yield* deletePending(sql, update.threadId);
      continue;
    }
    if (deferForRoom) {
      if (sql !== null) {
        yield* Effect.logDebug("modelPropagation: deferred model selection for inactive room", {
          threadId: update.threadId,
          roomId: scopeState?.roomId,
        });
        yield* savePending(sql, {
          threadId: update.threadId,
          roomId: scopeState?.roomId ?? update.roomId ?? null,
          instanceId: scopeState?.instanceId ?? update.instanceId ?? null,
          previous: canonicalSelection(current, providers),
          next: nextSelection,
        });
      }
      continue;
    }
    yield* input.threads
      .dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`model-sync:${update.threadId}:${NodeCrypto.randomUUID()}`),
        threadId: update.threadId,
        modelSelection: nextSelection,
      })
      .pipe(
        Effect.tap(() => (sql === null ? Effect.void : deletePending(sql, update.threadId))),
        Effect.catchCause((cause) => {
          const roomId = scopeState?.roomId ?? update.roomId ?? null;
          const instanceId = scopeState?.instanceId ?? update.instanceId ?? null;
          if (sql !== null) {
            const log = isBusyCause(cause)
              ? Effect.logDebug("modelPropagation: deferred busy thread model selection", {
                  threadId: update.threadId,
                })
              : Effect.logWarning(
                  "modelPropagation: failed to sync thread model selection; deferred",
                  {
                    threadId: update.threadId,
                    cause: String(cause),
                  },
                );
            return log.pipe(
              Effect.andThen(
                savePending(sql, {
                  threadId: update.threadId,
                  roomId,
                  instanceId,
                  previous: canonicalSelection(current, providers),
                  next: nextSelection,
                }),
              ),
            );
          }
          return Effect.logWarning("modelPropagation: failed to sync thread model selection", {
            threadId: update.threadId,
            cause: String(cause),
          });
        }),
      );
  }
});

export const applyPendingThreadModelSelections = Effect.fn(
  "modelPropagation.applyPendingThreadModelSelections",
)(function* (input: {
  readonly threads: ThreadManagementService.ThreadManagementService["Service"] | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly roomId?: RoomId | undefined;
  readonly allowStopped?: boolean | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly validation?: ModelValidationDependencies | undefined;
}) {
  if (input.threads === undefined) return;
  const maybeSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(maybeSql)) return;
  const sql = maybeSql.value;
  const rows = yield* readPendingRows(sql, {
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.roomId === undefined ? {} : { roomId: input.roomId }),
  });
  if (rows.length === 0) return;
  const context =
    input.validation === undefined ? null : yield* loadModelValidationContext(input.validation);
  const providers = input.providers ?? context?.providers;
  for (const row of rows) {
    const threadId = ThreadId.make(row.thread_id);
    const pending = decodePending(row);
    if (pending === null) {
      yield* Effect.logWarning("modelPropagation: dropping unreadable pending model sync", {
        threadId,
      });
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    if (row.room_id !== null && row.instance_id !== null) {
      const scope = yield* readScopeByIds(sql, row.room_id, row.instance_id);
      if (scope.kind === "error") continue;
      if (scope.kind === "missing") {
        yield* deletePending(sql, row.thread_id);
        continue;
      }
      if (scope.kind === "none") continue;
      const state = scope.state;
      if (!state.memberActive) {
        yield* deletePending(sql, row.thread_id);
        continue;
      }
      const bindingState = yield* readRoomThreadBindingState(
        sql,
        threadId,
        row.room_id,
        row.instance_id,
      );
      if (bindingState === "stale") {
        yield* deletePending(sql, row.thread_id);
        continue;
      }
      if (bindingState === "error") continue;
      if (state.archived || !state.projectBound) continue;
      if (state.paused && input.allowStopped !== true) continue;
      if (
        !selectionAllowedForProject(
          context,
          input.validation !== undefined,
          pending.next,
          state.projectId,
          state.workspaceRoot,
        )
      ) {
        yield* Effect.logWarning("modelPropagation: pending model unavailable for room project", {
          threadId,
          roomId: row.room_id,
        });
        continue;
      }
    } else {
      const standalone = yield* readStandaloneProject(sql, row.thread_id);
      if (standalone.kind === "error") continue;
      if (standalone.kind === "missing") {
        yield* deletePending(sql, row.thread_id);
        continue;
      }
      if (standalone.projectId === null) {
        if (input.validation !== undefined) {
          yield* Effect.logWarning("modelPropagation: standalone pending model has no project", {
            threadId,
          });
          continue;
        }
      } else if (
        !selectionAllowedForProject(
          context,
          input.validation !== undefined,
          pending.next,
          standalone.projectId,
          standalone.workspaceRoot,
        )
      ) {
        yield* Effect.logWarning(
          "modelPropagation: pending standalone model unavailable for project",
          { threadId },
        );
        continue;
      }
    }
    const read = yield* readThread(input.threads, threadId);
    if (read.kind === "read_failed") continue;
    if (read.kind === "gone") {
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    const current = read.thread.modelSelection;
    if (current === undefined) {
      yield* Effect.logWarning("modelPropagation: pending thread has no model selection", {
        threadId,
      });
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    if (modelSelectionsEquivalent(current, pending.next, providers)) {
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    if (!modelSelectionsEquivalent(current, pending.previous, providers)) {
      // The thread moved to a different model by hand: never overwrite that choice.
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    const nextSelection = canonicalSelection(pending.next, providers);
    yield* input.threads
      .dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make(`model-sync:${threadId}:${NodeCrypto.randomUUID()}`),
        threadId,
        modelSelection: nextSelection,
      })
      .pipe(
        Effect.tap(() => deletePending(sql, row.thread_id)),
        Effect.catchCause((cause) => {
          if (isBusyCause(cause)) {
            return Effect.logDebug("modelPropagation: deferred busy thread model selection", {
              threadId,
            });
          }
          return Effect.logWarning("modelPropagation: failed to sync thread model selection", {
            threadId,
            cause: String(cause),
          });
        }),
      );
  }
});
