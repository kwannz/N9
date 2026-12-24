// 职责：在 Bot / 成员默认模型变更时，仅对仍沿用旧 effective defaultModel 的活跃线程派发 thread.model-selection.set。
// 边界：比较前规范化模型表示（alias/canonical、大小写与裸 n9-harness/ 前缀）；忙碌线程更新会持久化为待同步项，并在 run terminal / 下次投递前补偿；绝不覆盖用户手选的不同模型。
// oxlint-disable effecttsgo/node-builtin-import -- Command ids need a per-dispatch unique suffix.
import * as NodeCrypto from "node:crypto";
import {
  CommandId,
  ModelSelection,
  ProviderDriverKind,
  ThreadId,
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
import { loadModelValidationContext, type ModelValidationDependencies } from "./modelValidation.ts";

export interface ThreadModelUpdate {
  readonly threadId: ThreadId;
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

export interface ThreadModelUpdateOptions {
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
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
    : { threadId, previous, next };
}

interface PendingModelSyncRow {
  readonly thread_id: string;
  readonly previous_json: string;
  readonly next_json: string;
}

interface PendingModelSync {
  readonly previous: ModelSelection;
  readonly next: ModelSelection;
}

const readPendingRows = (sql: SqlClient.SqlClient, threadId?: ThreadId | undefined) =>
  (threadId === undefined
    ? sql<PendingModelSyncRow>`
        SELECT thread_id, previous_json, next_json
        FROM room_member_pending_model_sync
      `
    : sql<PendingModelSyncRow>`
        SELECT thread_id, previous_json, next_json
        FROM room_member_pending_model_sync
        WHERE thread_id = ${threadId}
        LIMIT 1
      `
  ).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<PendingModelSyncRow>));

const deletePending = (sql: SqlClient.SqlClient, threadId: string) =>
  sql`DELETE FROM room_member_pending_model_sync WHERE thread_id = ${threadId}`.pipe(Effect.ignore);

const savePending = Effect.fn("modelPropagation.savePending")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  previous: ModelSelection,
  next: ModelSelection,
) {
  const now = yield* nowIso;
  yield* sql`
    INSERT INTO room_member_pending_model_sync (
      thread_id, previous_json, next_json, created_at, updated_at
    ) VALUES (
      ${threadId}, ${encodeUnknownJson(previous)}, ${encodeUnknownJson(next)}, ${now}, ${now}
    )
    ON CONFLICT(thread_id) DO UPDATE SET
      previous_json = excluded.previous_json,
      next_json = excluded.next_json,
      updated_at = excluded.updated_at
  `.pipe(Effect.ignore);
});

const decodePending = (row: PendingModelSyncRow): PendingModelSync | null => {
  const previous = parseSelection(row.previous_json);
  const next = parseSelection(row.next_json);
  return Option.isSome(previous) && Option.isSome(next)
    ? { previous: previous.value, next: next.value }
    : null;
};

type ThreadRecordLike = {
  readonly thread?: {
    readonly deletedAt?: unknown;
    readonly modelSelection?: ModelSelection;
  };
};

const readThread = Effect.fn("modelPropagation.readThread")(function* (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) {
  const records = yield* threads.getThreadRecords(threadId, []).pipe(
    Effect.asSome,
    Effect.catchCause((cause) =>
      Effect.logWarning("modelPropagation: failed to read thread records", {
        threadId,
        cause: String(cause),
      }).pipe(Effect.as(Option.none())),
    ),
  );
  if (Option.isNone(records)) return { kind: "read_failed" as const };
  const thread = (records.value as ThreadRecordLike | null | undefined)?.thread;
  if (thread === undefined) return { kind: "gone" as const };
  if (thread.deletedAt !== null && thread.deletedAt !== undefined) {
    return { kind: "gone" as const };
  }
  return { kind: "thread" as const, thread };
});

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
    input.providers === undefined && input.validation !== undefined
      ? yield* loadModelValidationContext(input.validation)
      : null;
  const providers = input.providers ?? context?.providers;
  const maybeSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sql = Option.isSome(maybeSql) ? maybeSql.value : null;
  for (const update of input.updates) {
    if (modelSelectionsEquivalent(update.previous, update.next, providers)) continue;
    const read = yield* readThread(input.threads, update.threadId);
    if (read.kind !== "thread") continue;
    const current = read.thread.modelSelection;
    if (current === undefined) continue;
    const pendingRow = sql === null ? undefined : (yield* readPendingRows(sql, update.threadId))[0];
    const pending = pendingRow === undefined ? null : decodePending(pendingRow);
    const canApply =
      modelSelectionsEquivalent(current, update.previous, providers) ||
      (pending !== null &&
        modelSelectionsEquivalent(current, pending.previous, providers) &&
        modelSelectionsEquivalent(update.previous, pending.next, providers));
    if (!canApply) continue;
    const nextSelection = canonicalSelection(update.next, providers);
    if (modelSelectionsEquivalent(current, nextSelection, providers)) {
      if (sql !== null) yield* deletePending(sql, update.threadId);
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
          if (isBusyCause(cause)) {
            const log = Effect.logDebug("modelPropagation: deferred busy thread model selection", {
              threadId: update.threadId,
            });
            if (sql === null) return log;
            return log.pipe(
              Effect.andThen(
                savePending(
                  sql,
                  update.threadId,
                  canonicalSelection(current, providers),
                  nextSelection,
                ),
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
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly validation?: ModelValidationDependencies | undefined;
}) {
  if (input.threads === undefined) return;
  const maybeSql = yield* Effect.serviceOption(SqlClient.SqlClient);
  if (Option.isNone(maybeSql)) return;
  const sql = maybeSql.value;
  const rows = yield* readPendingRows(sql, input.threadId);
  if (rows.length === 0) return;
  const context =
    input.providers === undefined && input.validation !== undefined
      ? yield* loadModelValidationContext(input.validation)
      : null;
  const providers = input.providers ?? context?.providers;
  for (const row of rows) {
    const threadId = ThreadId.make(row.thread_id);
    const pending = decodePending(row);
    if (pending === null) {
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    const read = yield* readThread(input.threads, threadId);
    if (read.kind === "read_failed") continue;
    if (read.kind === "gone") {
      yield* deletePending(sql, row.thread_id);
      continue;
    }
    const current = read.thread.modelSelection;
    if (current === undefined) {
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
