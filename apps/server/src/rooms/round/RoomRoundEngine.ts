// 职责：实现 Wave 1 group-engine 有界轮次状态机（free_form / round_robin / moderated）、主持人终裁（r2-w1-01）、租约与 fencing 校验、上下文去重及启动崩溃恢复（GE-01）。
// 边界：只持久化 room_rounds 与 room_round_turns 并通过 IsolatedTurnSessionPort 与回调派发回合；不持有锁跨外部 LLM 调用。
// 不变量：受 idx_room_rounds_one_active 保护；主持人严格走无 MCP 隔离会话；remainingTurns=0 的 moderator_final_decision 仅接受 conclude/needs_user；0 回合崩溃恢复一律取消为 recovery_zero_turn。
import {
  type IsolatedReadOnlyPolicy,
  ModeratorDecision,
  type ModelSelection,
  type RoomId,
  RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
  type ThreadId,
} from "@n9tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { RoomWriteLockShape } from "../RoomWriteLock.ts";
import type { IsolatedTurnSessionPortShape } from "./IsolatedTurnSessionPort.ts";
import {
  type RoomRoundBudgetState,
  type RoomRoundRow,
  type RoomRoundSnapshot,
  type RoomRoundTurnRole,
  type RoomRoundTurnRow,
  listRoomRounds,
  makeRoundAttemptKey,
  readActiveRoomRound,
  readRoomRoundById,
} from "./roomRoundStore.ts";

export type RoomRoundErrorCode =
  | "not_found"
  | "conflict"
  | "invalid_request"
  | "invalid_moderator_decision"
  | "unsupported_moderator_driver"
  | "internal";

export class RoomRoundError extends Schema.TaggedError<RoomRoundError>()("RoomRoundError", {
  code: Schema.Literals([
    "not_found",
    "conflict",
    "invalid_request",
    "invalid_moderator_decision",
    "unsupported_moderator_driver",
    "internal",
  ]),
  message: Schema.String,
}) {
  override get message(): string {
    return super.message;
  }
}

export interface RoundContextMessage {
  readonly messageId?: string | null;
  readonly utteranceNumber?: number | null;
  readonly authorName: string;
  readonly text: string;
}

export interface RoundContextDelta {
  readonly entries: ReadonlyArray<RoundContextMessage>;
  readonly text: string;
  readonly newDeliveredKeys: ReadonlyArray<string>;
}

const keysForContextMessage = (entry: RoundContextMessage): ReadonlyArray<string> => {
  const keys: Array<string> = [];
  if (typeof entry.messageId === "string" && entry.messageId.trim().length > 0) {
    keys.push(`msg:${entry.messageId.trim()}`);
  }
  if (
    typeof entry.utteranceNumber === "number" &&
    Number.isInteger(entry.utteranceNumber) &&
    entry.utteranceNumber >= 1
  ) {
    keys.push(`utt:${entry.utteranceNumber}`);
  }
  if (keys.length === 0) {
    keys.push(`txt:${entry.authorName}\u0000${entry.text}`);
  }
  return keys;
};

/**
 * Deduplicates round context by `messageId` and `utteranceNumber` both within the batch
 * and against messages already delivered to `(roundId, instanceId)` in this round.
 */
export function buildRoundContextDelta(input: {
  readonly messages: ReadonlyArray<RoundContextMessage>;
  readonly alreadyDeliveredKeys: ReadonlySet<string>;
  readonly instruction?: string | null;
}): RoundContextDelta {
  const seen = new Set<string>(input.alreadyDeliveredKeys);
  const entries: Array<RoundContextMessage> = [];
  const newDeliveredKeys: Array<string> = [];

  for (const entry of input.messages) {
    const keys = keysForContextMessage(entry);
    if (keys.some((key) => seen.has(key))) continue;
    for (const key of keys) {
      seen.add(key);
      newDeliveredKeys.push(key);
    }
    entries.push(entry);
  }

  const lines: Array<string> = [];
  if (entries.length > 0) {
    lines.push("Recent round messages:");
    for (const entry of entries) {
      const prefix =
        entry.utteranceNumber !== undefined && entry.utteranceNumber !== null
          ? `[#${entry.utteranceNumber}] ${entry.authorName}`
          : entry.authorName;
      lines.push(`- ${prefix}: ${entry.text}`);
    }
  }
  if (typeof input.instruction === "string" && input.instruction.trim().length > 0) {
    lines.push(`Moderator instruction: ${input.instruction.trim()}`);
  }

  return {
    entries,
    text: lines.join("\n"),
    newDeliveredKeys,
  };
}

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isRoomRoundError = Schema.is(RoomRoundError);
const decodeModeratorDecisionOption = Schema.decodeUnknownOption(ModeratorDecision);

const extractJsonCandidate = (rawText: string): string | null => {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return null;
};

/**
 * Strictly parses a moderator response into a validated `ModeratorDecision`.
 */
export function parseModeratorDecision(
  rawText: string,
): Effect.Effect<ModeratorDecision, RoomRoundError> {
  const candidate = extractJsonCandidate(rawText);
  if (candidate === null) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator response did not contain a valid JSON decision object.",
      }),
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator response JSON could not be parsed.",
      }),
    );
  }
  const decoded = decodeModeratorDecisionOption(parsed);
  if (Option.isNone(decoded)) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator response did not match the ModeratorDecision contract.",
      }),
    );
  }
  const decision = decoded.value;
  if (decision.kind === "conclude" && decision.summary.trim().length === 0) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator conclude decision must include a non-empty summary.",
      }),
    );
  }
  if (decision.kind === "needs_user" && decision.question.trim().length === 0) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator needs_user decision must include a non-empty question.",
      }),
    );
  }
  return Effect.succeed(decision);
}

/**
 * Enforces state-machine invariants on a parsed `ModeratorDecision`, including `r2-w1-01`
 * (`moderator_final_decision` with `remainingTurns = 0` forbids `next_speaker`) and active-member checks.
 */
export function validateModeratorDecisionForState(input: {
  readonly decision: ModeratorDecision;
  readonly budgetState: RoomRoundBudgetState;
  readonly turnsUsed: number;
  readonly maxTurns: number;
  readonly activeMemberIds: ReadonlySet<RoomMemberInstanceId>;
}): Effect.Effect<ModeratorDecision, RoomRoundError> {
  const { decision, budgetState, turnsUsed, maxTurns, activeMemberIds } = input;
  if (decision.kind === "next_speaker") {
    if (budgetState === "moderator_final_decision" || turnsUsed >= maxTurns) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message:
            "Moderator final decision with remainingTurns=0 only accepts conclude or needs_user; next_speaker is forbidden.",
        }),
      );
    }
    if (!activeMemberIds.has(decision.instanceId)) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message: `Moderator selected inactive or unknown room member '${decision.instanceId}'.`,
        }),
      );
    }
  }
  return Effect.succeed(decision);
}

export interface RoundActiveMember {
  readonly instanceId: RoomMemberInstanceId;
  readonly displayName: string;
  readonly specialty: string | null;
  readonly modelSelection: ModelSelection;
  readonly joinedAt: string;
  readonly hasReadFolderAccess: boolean;
}

function buildModeratorPrompt(input: {
  readonly roomName: string;
  readonly roundId: string;
  readonly budgetState: RoomRoundBudgetState;
  readonly turnsUsed: number;
  readonly maxTurns: number;
  readonly activeMembers: ReadonlyArray<RoundActiveMember>;
  readonly contextText: string;
}): string {
  const remainingTurns =
    input.budgetState === "moderator_final_decision"
      ? 0
      : Math.max(0, input.maxTurns - input.turnsUsed);
  const memberList = input.activeMembers
    .map((m) => `- ${m.instanceId} (${m.displayName}${m.specialty ? ` · ${m.specialty}` : ""})`)
    .join("\n");
  const allowedActions =
    remainingTurns === 0
      ? [
          '{"kind":"conclude","summary":"<concise final summary>"}',
          '{"kind":"needs_user","question":"<specific question for the user>"}',
        ].join(" OR ")
      : [
          '{"kind":"next_speaker","instanceId":"<active rmi:...>","instruction":"<optional focus>"}',
          '{"kind":"conclude","summary":"<concise final summary>"}',
          '{"kind":"needs_user","question":"<specific question for the user>"}',
        ].join(" OR ");

  return [
    `You are the isolated moderator for room "${input.roomName}" (round ${input.roundId}).`,
    `Turn budget: turnsUsed=${input.turnsUsed}, maxTurns=${input.maxTurns}, remainingTurns=${remainingTurns}, budgetState=${input.budgetState}.`,
    remainingTurns === 0
      ? "FINAL DECISION MODE: remainingTurns is 0. You MUST return either conclude or needs_user. Do NOT return next_speaker."
      : "Decide whether another active member should speak next, or conclude / ask the user.",
    "Active room members:",
    memberList || "(none)",
    input.contextText.length > 0 ? input.contextText : "No new messages since your last decision.",
    `Respond with ONLY a single JSON object matching: ${allowedActions}`,
  ].join("\n\n");
}

export interface RoundDispatchSpeakerInput {
  readonly roomId: RoomId;
  readonly roundId: string;
  readonly turnId: string;
  readonly attemptKey: string;
  readonly instanceId: RoomMemberInstanceId;
  readonly triggerUtteranceNumber: number;
  readonly promptText: string;
  readonly instruction: string | null;
}

export interface RoundDispatchSpeakerResult {
  readonly threadId: ThreadId;
  readonly runId: string | null;
}

export interface LoadedRoomRoundContext {
  readonly roomName: string;
  readonly archived: boolean;
  readonly paused: boolean;
  readonly epoch: number;
  readonly routeGeneration: number;
  readonly orchestration: RoomOrchestrationPolicy;
  readonly activeMembers: ReadonlyArray<RoundActiveMember>;
  readonly mountedReadRoots: ReadonlyArray<string>;
}

export interface RoomRoundEngineCallbacks {
  readonly loadRoomContext: (roomId: RoomId) => Effect.Effect<LoadedRoomRoundContext | null>;
  readonly readRoundMessages: (input: {
    readonly roomId: RoomId;
    readonly triggerUtteranceNumber: number;
    readonly sinceIso: string;
  }) => Effect.Effect<ReadonlyArray<RoundContextMessage>>;
  readonly dispatchSpeakerTurn: (
    input: RoundDispatchSpeakerInput,
  ) => Effect.Effect<RoundDispatchSpeakerResult, RoomRoundError>;
  readonly readRunStatus?: (input: {
    readonly threadId: ThreadId;
    readonly runId: string;
  }) => Effect.Effect<string | null>;
  readonly onModeratorOutcome?: (input: {
    readonly roomId: RoomId;
    readonly roundId: string;
    readonly moderatorInstanceId: RoomMemberInstanceId;
    readonly kind: "conclude" | "needs_user";
    readonly text: string;
  }) => Effect.Effect<void>;
}

export interface StartRoundInput {
  readonly roomId: RoomId;
  readonly triggerUtteranceNumber: number;
  readonly triggerMessageId: string;
  readonly triggerAuthorName: string;
  readonly triggerText: string;
  readonly mentionedInstanceIds?: ReadonlyArray<RoomMemberInstanceId>;
  /** Retire an existing `needs_user` round atomically before starting a new one. Defaults to true. */
  readonly retireNeedsUser?: boolean;
  /** Optional isolation mode override for moderated turns (defaults to `reply_only`). */
  readonly moderatorIsolationMode?: "reply_only" | "read_only_scoped";
}

export interface RunTerminalInput {
  readonly roomId: RoomId;
  readonly threadId: ThreadId;
  readonly runId: string | null;
  readonly status?: string;
}

export interface RecoverPendingRoundsSummary {
  readonly cancelledZeroTurnRounds: ReadonlyArray<string>;
  readonly recoveredFinalDecisionRounds: ReadonlyArray<string>;
  readonly recoveredActiveRounds: ReadonlyArray<string>;
  readonly cancelledStaleRounds: ReadonlyArray<string>;
}

export interface RoomRoundEngineShape {
  readonly startRound: (input: StartRoundInput) => Effect.Effect<RoomRoundSnapshot, RoomRoundError>;
  readonly onRunTerminal: (
    input: RunTerminalInput,
  ) => Effect.Effect<
    { readonly handled: boolean; readonly round: RoomRoundSnapshot | null },
    RoomRoundError
  >;
  readonly recoverPendingRounds: () => Effect.Effect<RecoverPendingRoundsSummary, RoomRoundError>;
  readonly getActiveRound: (
    roomId: RoomId,
  ) => Effect.Effect<RoomRoundSnapshot | null, RoomRoundError>;
  readonly listRounds: (
    roomId: RoomId,
    limit?: number,
  ) => Effect.Effect<ReadonlyArray<RoomRoundSnapshot>, RoomRoundError>;
}

const DEFAULT_LEASE_TTL_MS = 60_000;

const sortActiveMembers = (
  members: ReadonlyArray<RoundActiveMember>,
): ReadonlyArray<RoundActiveMember> =>
  [...members].sort((a, b) =>
    a.joinedAt !== b.joinedAt
      ? a.joinedAt.localeCompare(b.joinedAt)
      : (a.instanceId as string).localeCompare(b.instanceId as string),
  );

const mapSqlError = (operation: string) => (cause: unknown) =>
  new RoomRoundError({
    code: "internal",
    message: `RoomRoundEngine failed to ${operation}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const nowIsoWithExpiry = (leaseTtlMs: number) =>
  Effect.map(DateTime.now, (now) => {
    const nowMs = DateTime.toEpochMillis(now);
    const expires = DateTime.makeUnsafe(nowMs + leaseTtlMs);
    return {
      nowIso: DateTime.formatIso(now),
      leaseExpiresAt: DateTime.formatIso(expires),
    };
  });

interface PlannedSpeakerAction {
  readonly kind: "dispatch_speaker";
  readonly roomId: RoomId;
  readonly roundId: string;
  readonly turnId: string;
  readonly attemptKey: string;
  readonly instanceId: RoomMemberInstanceId;
  readonly fencingToken: number;
  readonly triggerUtteranceNumber: number;
  readonly roundCreatedAt: string;
  readonly instruction: string | null;
}

interface PlannedModeratorAction {
  readonly kind: "run_moderator";
  readonly roomId: RoomId;
  readonly roundId: string;
  readonly turnId: string;
  readonly attemptKey: string;
  readonly moderatorInstanceId: RoomMemberInstanceId;
  readonly role: "moderator_decision" | "moderator_final_decision";
  readonly budgetState: RoomRoundBudgetState;
  readonly turnsUsed: number;
  readonly maxTurns: number;
  readonly fencingToken: number;
  readonly isolationMode: "reply_only" | "read_only_scoped";
  readonly triggerUtteranceNumber: number;
  readonly roundCreatedAt: string;
}

type PostCommitAction = PlannedSpeakerAction | PlannedModeratorAction | { readonly kind: "none" };

export interface RoomRoundEngineOptions {
  readonly sql: SqlClient.SqlClient;
  readonly writeLock: RoomWriteLockShape;
  readonly isolatedSessions: IsolatedTurnSessionPortShape;
  readonly callbacks: RoomRoundEngineCallbacks;
  readonly leaseOwner?: string;
  readonly leaseTtlMs?: number;
}

export const makeRoomRoundEngine = Effect.fn("RoomRoundEngine.make")(function* (
  options: RoomRoundEngineOptions,
) {
  const { sql, writeLock, isolatedSessions, callbacks } = options;
  const random = yield* SecureRandom.SecureRandom;
  const leaseOwner = options.leaseOwner ?? `round-engine:${yield* random.uuidV4()}`;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

  // Tracks message keys already delivered to (roundId, instanceId) so repeated turns in the same
  // round never re-inject duplicate history, plus free_form target order & trigger seed.
  const deliveredContextKeys = new Map<string, Set<string>>();
  const freeFormTargetQueueByRound = new Map<string, ReadonlyArray<RoomMemberInstanceId>>();
  const triggerMessageByRound = new Map<string, RoundContextMessage>();

  const dedupKey = (roundId: string, instanceId: string): string => `${roundId}\u0000${instanceId}`;

  const clearRoundMemory = (roundId: string): void => {
    freeFormTargetQueueByRound.delete(roundId);
    triggerMessageByRound.delete(roundId);
    const prefix = `${roundId}\u0000`;
    for (const key of deliveredContextKeys.keys()) {
      if (key.startsWith(prefix)) deliveredContextKeys.delete(key);
    }
  };

  const getDeliveredKeySet = (roundId: string, instanceId: string): Set<string> => {
    const key = dedupKey(roundId, instanceId);
    let set = deliveredContextKeys.get(key);
    if (set === undefined) {
      set = new Set<string>();
      deliveredContextKeys.set(key, set);
    }
    return set;
  };

  const recordDeliveredKeys = (
    roundId: string,
    instanceId: string,
    keys: ReadonlyArray<string>,
  ): void => {
    if (keys.length === 0) return;
    const set = getDeliveredKeySet(roundId, instanceId);
    for (const key of keys) set.add(key);
  };

  const nextAttemptNumber = (input: {
    readonly roundId: string;
    readonly ordinal: number;
    readonly role: RoomRoundTurnRole;
    readonly instanceId: string;
  }) =>
    sql<{ readonly max_attempt: number | null }>`
      SELECT MAX(attempt) AS max_attempt
      FROM room_round_turns
      WHERE round_id = ${input.roundId}
        AND ordinal = ${input.ordinal}
        AND role = ${input.role}
        AND instance_id = ${input.instanceId}
    `.pipe(
      Effect.map((rows) => (rows[0]?.max_attempt ?? 0) + 1),
      Effect.mapError(mapSqlError("read next turn attempt number")),
    );

  const insertTurnRow = Effect.fn("RoomRoundEngine.insertTurnRow")(function* (input: {
    readonly roundId: string;
    readonly roomId: RoomId;
    readonly ordinal: number;
    readonly role: RoomRoundTurnRole;
    readonly instanceId: RoomMemberInstanceId;
    readonly isolationMode: "reply_only" | "read_only_scoped" | null;
    readonly fencingToken: number;
    readonly instruction: string | null;
    readonly nowIso: string;
  }) {
    const attempt = yield* nextAttemptNumber({
      roundId: input.roundId,
      ordinal: input.ordinal,
      role: input.role,
      instanceId: input.instanceId,
    });
    const turnId = `rturn:${yield* random.uuidV4()}`;
    const attemptKey = makeRoundAttemptKey({
      roundId: input.roundId,
      ordinal: input.ordinal,
      role: input.role,
      instanceId: input.instanceId,
      attempt,
    });
    yield* sql`
      INSERT INTO room_round_turns (
        turn_id, round_id, room_id, ordinal, role, instance_id, isolation_mode,
        attempt, attempt_key, fencing_token, status, instruction, created_at, updated_at
      ) VALUES (
        ${turnId}, ${input.roundId}, ${input.roomId}, ${input.ordinal}, ${input.role},
        ${input.instanceId}, ${input.isolationMode}, ${attempt}, ${attemptKey},
        ${input.fencingToken}, 'dispatching', ${input.instruction}, ${input.nowIso}, ${input.nowIso}
      )
    `.pipe(Effect.mapError(mapSqlError("insert room round turn")));
    return { turnId, attempt, attemptKey };
  });

  const collectRoundMessages = Effect.fn("RoomRoundEngine.collectRoundMessages")(function* (input: {
    readonly roomId: RoomId;
    readonly roundId: string;
    readonly triggerUtteranceNumber: number;
    readonly sinceIso: string;
  }) {
    const stored = yield* callbacks.readRoundMessages({
      roomId: input.roomId,
      triggerUtteranceNumber: input.triggerUtteranceNumber,
      sinceIso: input.sinceIso,
    });
    const triggerSeed = triggerMessageByRound.get(input.roundId);
    return triggerSeed === undefined ? stored : [triggerSeed, ...stored];
  });

  const executeSpeakerAction = Effect.fn("RoomRoundEngine.executeSpeakerAction")(function* (
    action: PlannedSpeakerAction,
  ) {
    const messages = yield* collectRoundMessages({
      roomId: action.roomId,
      roundId: action.roundId,
      triggerUtteranceNumber: action.triggerUtteranceNumber,
      sinceIso: action.roundCreatedAt,
    });
    const delta = buildRoundContextDelta({
      messages,
      alreadyDeliveredKeys: getDeliveredKeySet(action.roundId, action.instanceId),
      instruction: action.instruction,
    });
    const dispatched = yield* callbacks
      .dispatchSpeakerTurn({
        roomId: action.roomId,
        roundId: action.roundId,
        turnId: action.turnId,
        attemptKey: action.attemptKey,
        instanceId: action.instanceId,
        triggerUtteranceNumber: action.triggerUtteranceNumber,
        promptText: delta.text,
        instruction: action.instruction,
      })
      .pipe(Effect.result);

    const { nowIso } = yield* nowIsoWithExpiry(leaseTtlMs);
    if (dispatched._tag === "Failure") {
      const err = dispatched.failure;
      yield* writeLock.withRoomWrite(
        action.roomId,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const roundRows = yield* sql<RoomRoundRow>`
                SELECT * FROM room_rounds WHERE round_id = ${action.roundId} LIMIT 1
              `;
              const round = roundRows[0];
              if (
                round === undefined ||
                round.status !== "active" ||
                round.route_generation !== action.fencingToken
              ) {
                return;
              }
              yield* sql`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  error_json = ${encodeUnknownJson({ code: err.code, message: err.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND fencing_token = ${action.fencingToken}
              `;
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'failed',
                  stop_reason = 'speaker_dispatch_failed',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
            }),
          )
          .pipe(Effect.mapError(mapSqlError("mark failed speaker dispatch"))),
      );
      clearRoundMemory(action.roundId);
      return;
    }

    recordDeliveredKeys(action.roundId, action.instanceId, delta.newDeliveredKeys);
    yield* writeLock.withRoomWrite(
      action.roomId,
      sql
        .withTransaction(
          sql`
            UPDATE room_round_turns
            SET
              status = 'running',
              thread_id = ${dispatched.success.threadId},
              run_id = ${dispatched.success.runId},
              started_at = ${nowIso},
              updated_at = ${nowIso}
            WHERE turn_id = ${action.turnId}
              AND status = 'dispatching'
              AND fencing_token = ${action.fencingToken}
          `,
        )
        .pipe(Effect.mapError(mapSqlError("mark speaker turn running"))),
    );
  });

  const executeModeratorAction = Effect.fn("RoomRoundEngine.executeModeratorAction")(function* (
    action: PlannedModeratorAction,
  ) {
    const roomCtx = yield* callbacks.loadRoomContext(action.roomId);
    if (roomCtx === null) return;
    const activeMembers = sortActiveMembers(roomCtx.activeMembers);
    const moderator = activeMembers.find(
      (member) => member.instanceId === action.moderatorInstanceId,
    );
    if (moderator === undefined) {
      const { nowIso } = yield* nowIsoWithExpiry(leaseTtlMs);
      yield* writeLock.withRoomWrite(
        action.roomId,
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`
                UPDATE room_round_turns
                SET status = 'cancelled', completed_at = ${nowIso}, updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId} AND fencing_token = ${action.fencingToken}
              `;
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'cancelled',
                  stop_reason = 'moderator_unavailable',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
            }),
          )
          .pipe(Effect.mapError(mapSqlError("cancel round with missing moderator"))),
      );
      clearRoundMemory(action.roundId);
      return;
    }

    const messages = yield* collectRoundMessages({
      roomId: action.roomId,
      roundId: action.roundId,
      triggerUtteranceNumber: action.triggerUtteranceNumber,
      sinceIso: action.roundCreatedAt,
    });
    const delta = buildRoundContextDelta({
      messages,
      alreadyDeliveredKeys: getDeliveredKeySet(action.roundId, action.moderatorInstanceId),
    });
    const prompt = buildModeratorPrompt({
      roomName: roomCtx.roomName,
      roundId: action.roundId,
      budgetState: action.budgetState,
      turnsUsed: action.turnsUsed,
      maxTurns: action.maxTurns,
      activeMembers,
      contextText: delta.text,
    });

    const policy: IsolatedReadOnlyPolicy =
      action.isolationMode === "read_only_scoped"
        ? {
            mode: "read_only_scoped",
            mcpAllowed: false,
            allowedReadRoots: [...roomCtx.mountedReadRoots],
          }
        : {
            mode: "reply_only",
            mcpAllowed: false,
            allowedReadRoots: [],
          };

    const isolatedResult = yield* isolatedSessions
      .runIsolatedTurn({
        roomId: action.roomId,
        roundId: action.roundId,
        turnId: action.turnId,
        attemptKey: action.attemptKey,
        instanceId: action.moderatorInstanceId,
        modelSelection: moderator.modelSelection,
        prompt,
        policy,
        mountedReadRoots: roomCtx.mountedReadRoots,
      })
      .pipe(Effect.result);

    if (isolatedResult._tag === "Failure") {
      const err = isolatedResult.failure;
      const stopReason =
        err._tag === "IsolatedSessionUnsupportedDriverError"
          ? "unsupported_moderator_driver"
          : err._tag === "IsolatedSessionPolicyError"
            ? "invalid_moderator_isolation_policy"
            : "moderator_turn_failed";
      const { nowIso } = yield* nowIsoWithExpiry(leaseTtlMs);
      yield* writeLock.withRoomWrite(
        action.roomId,
        sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<RoomRoundRow>`
                SELECT * FROM room_rounds WHERE round_id = ${action.roundId} LIMIT 1
              `;
              const round = rows[0];
              if (
                round === undefined ||
                round.status !== "active" ||
                round.route_generation !== action.fencingToken ||
                round.lease_owner !== leaseOwner
              ) {
                return;
              }
              yield* sql`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  error_json = ${encodeUnknownJson({ tag: err._tag, message: err.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND fencing_token = ${action.fencingToken}
              `;
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'failed',
                  stop_reason = ${stopReason},
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
            }),
          )
          .pipe(Effect.mapError(mapSqlError("record failed moderator turn"))),
      );
      clearRoundMemory(action.roundId);
      return;
    }

    recordDeliveredKeys(action.roundId, action.moderatorInstanceId, delta.newDeliveredKeys);
    const parsedDecision = yield* parseModeratorDecision(isolatedResult.success.text).pipe(
      Effect.result,
    );

    const latestCtx = yield* callbacks.loadRoomContext(action.roomId);
    const currentActiveIds = new Set(
      (latestCtx?.activeMembers ?? []).map((member) => member.instanceId),
    );

    const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);
    let nextSpeakerAction: PlannedSpeakerAction | null = null;
    let moderatorOutcome: {
      readonly kind: "conclude" | "needs_user";
      readonly text: string;
    } | null = null;

    yield* writeLock.withRoomWrite(
      action.roomId,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<RoomRoundRow>`
              SELECT * FROM room_rounds WHERE round_id = ${action.roundId} LIMIT 1
            `;
            const round = rows[0];
            // Fencing & lease ownership guard: drop stale moderator output if round was cancelled or superseded.
            if (
              round === undefined ||
              round.status !== "active" ||
              round.route_generation !== action.fencingToken ||
              round.lease_owner !== leaseOwner
            ) {
              return;
            }

            if (parsedDecision._tag === "Failure") {
              yield* sql`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  provider_session_id = ${isolatedResult.success.providerSessionId},
                  provider_turn_id = ${isolatedResult.success.providerTurnId},
                  error_json = ${encodeUnknownJson({ code: parsedDecision.failure.code, message: parsedDecision.failure.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND fencing_token = ${action.fencingToken}
              `;
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'failed',
                  stop_reason = 'invalid_moderator_decision',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
              return;
            }

            const validated = yield* validateModeratorDecisionForState({
              decision: parsedDecision.success,
              budgetState: round.budget_state,
              turnsUsed: round.turns_used,
              maxTurns: round.max_turns,
              activeMemberIds: currentActiveIds,
            }).pipe(Effect.result);

            if (validated._tag === "Failure") {
              const failReason =
                parsedDecision.success.kind === "next_speaker" &&
                (round.budget_state === "moderator_final_decision" ||
                  round.turns_used >= round.max_turns)
                  ? "moderator_final_decision_rejected_next_speaker"
                  : "invalid_moderator_speaker";
              yield* sql`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  provider_session_id = ${isolatedResult.success.providerSessionId},
                  provider_turn_id = ${isolatedResult.success.providerTurnId},
                  error_json = ${encodeUnknownJson({ code: validated.failure.code, message: validated.failure.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND fencing_token = ${action.fencingToken}
              `;
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'failed',
                  stop_reason = ${failReason},
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
              return;
            }

            const decision = validated.success;
            yield* sql`
              UPDATE room_round_turns
              SET
                status = 'completed',
                provider_session_id = ${isolatedResult.success.providerSessionId},
                provider_turn_id = ${isolatedResult.success.providerTurnId},
                completed_at = ${nowIso},
                updated_at = ${nowIso}
              WHERE turn_id = ${action.turnId}
                AND fencing_token = ${action.fencingToken}
            `;

            if (decision.kind === "conclude") {
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'completed',
                  summary = ${decision.summary},
                  stop_reason = 'moderator_concluded',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
              moderatorOutcome = { kind: "conclude", text: decision.summary };
              return;
            }

            if (decision.kind === "needs_user") {
              yield* sql`
                UPDATE room_rounds
                SET
                  status = 'needs_user',
                  pending_question = ${decision.question},
                  stop_reason = 'moderator_needs_user',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
              `;
              moderatorOutcome = { kind: "needs_user", text: decision.question };
              return;
            }

            // decision.kind === "next_speaker"
            const speakerTurn = yield* insertTurnRow({
              roundId: action.roundId,
              roomId: action.roomId,
              ordinal: round.turns_used,
              role: "speaker",
              instanceId: decision.instanceId,
              isolationMode: null,
              fencingToken: round.route_generation,
              instruction: decision.instruction ?? null,
              nowIso,
            });
            yield* sql`
              UPDATE room_rounds
              SET
                lease_expires_at = ${leaseExpiresAt},
                heartbeat_at = ${nowIso},
                updated_at = ${nowIso}
              WHERE round_id = ${action.roundId}
                AND status = 'active'
                AND route_generation = ${action.fencingToken}
            `;
            nextSpeakerAction = {
              kind: "dispatch_speaker",
              roomId: action.roomId,
              roundId: action.roundId,
              turnId: speakerTurn.turnId,
              attemptKey: speakerTurn.attemptKey,
              instanceId: decision.instanceId,
              fencingToken: round.route_generation,
              triggerUtteranceNumber: round.trigger_utterance_number,
              roundCreatedAt: round.created_at,
              instruction: decision.instruction ?? null,
            };
          }),
        )
        .pipe(Effect.mapError(mapSqlError("apply moderator decision"))),
    );

    if (moderatorOutcome !== null) {
      if ((moderatorOutcome as { readonly kind: string }).kind === "conclude") {
        clearRoundMemory(action.roundId);
      }
      if (callbacks.onModeratorOutcome !== undefined) {
        const outcome = moderatorOutcome as {
          readonly kind: "conclude" | "needs_user";
          readonly text: string;
        };
        yield* callbacks
          .onModeratorOutcome({
            roomId: action.roomId,
            roundId: action.roundId,
            moderatorInstanceId: action.moderatorInstanceId,
            kind: outcome.kind,
            text: outcome.text,
          })
          .pipe(Effect.ignore);
      }
    }

    if (nextSpeakerAction !== null) {
      yield* executeSpeakerAction(nextSpeakerAction);
    }
  });

  const runPostCommitAction = (action: PostCommitAction) => {
    switch (action.kind) {
      case "none":
        return Effect.void;
      case "dispatch_speaker":
        return executeSpeakerAction(action);
      case "run_moderator":
        return executeModeratorAction(action);
    }
  };

  const startRound: RoomRoundEngineShape["startRound"] = Effect.fn("RoomRoundEngine.startRound")(
    function* (input) {
      const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);
      const roundId = `rnd:${yield* random.uuidV4()}`;

      const plan = yield* writeLock.withRoomWrite(
        input.roomId,
        Effect.gen(function* () {
          const roomCtx = yield* callbacks.loadRoomContext(input.roomId);
          if (roomCtx === null) {
            return yield* new RoomRoundError({
              code: "not_found",
              message: `Room '${input.roomId}' was not found.`,
            });
          }
          if (roomCtx.archived) {
            return yield* new RoomRoundError({
              code: "invalid_request",
              message: `Room '${input.roomId}' is archived.`,
            });
          }
          if (roomCtx.orchestration.mode !== "group_engine") {
            return yield* new RoomRoundError({
              code: "invalid_request",
              message: `Room '${input.roomId}' is not configured for group_engine mode.`,
            });
          }

          const { engineMode, moderatorInstanceId, maxTurnsPerRound } = roomCtx.orchestration;
          const activeMembers = sortActiveMembers(roomCtx.activeMembers);
          if (engineMode === "moderated") {
            if (
              moderatorInstanceId === null ||
              !activeMembers.some((member) => member.instanceId === moderatorInstanceId)
            ) {
              return yield* new RoomRoundError({
                code: "invalid_request",
                message: `Moderated room '${input.roomId}' requires an active moderatorInstanceId.`,
              });
            }
          }

          let postCommitAction: PostCommitAction = { kind: "none" };
          let initialFreeFormTargets: ReadonlyArray<RoomMemberInstanceId> | null = null;

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const existing = yield* sql<RoomRoundRow>`
                SELECT * FROM room_rounds
                WHERE room_id = ${input.roomId} AND status IN ('active', 'needs_user')
                LIMIT 1
              `;
                const prior = existing[0];
                if (prior !== undefined) {
                  if (prior.status === "needs_user" && input.retireNeedsUser !== false) {
                    const nextGen = prior.route_generation + 1;
                    yield* sql`
                    UPDATE room_rounds
                    SET
                      status = 'completed',
                      stop_reason = 'user_replied',
                      route_generation = ${nextGen},
                      lease_owner = NULL,
                      lease_expires_at = NULL,
                      heartbeat_at = NULL,
                      updated_at = ${nowIso},
                      ended_at = ${nowIso}
                    WHERE round_id = ${prior.round_id}
                      AND status = 'needs_user'
                  `;
                    clearRoundMemory(prior.round_id);
                  } else {
                    return yield* new RoomRoundError({
                      code: "conflict",
                      message: `Room '${input.roomId}' already has an open round (${prior.round_id}, status=${prior.status}).`,
                    });
                  }
                }

                if (activeMembers.length === 0) {
                  yield* sql`
                  INSERT INTO room_rounds (
                    round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
                    max_turns, turns_used, status, budget_state, stop_reason, route_generation, epoch,
                    created_at, updated_at, ended_at
                  ) VALUES (
                    ${roundId}, ${input.roomId}, ${input.triggerUtteranceNumber}, ${engineMode},
                    ${moderatorInstanceId}, ${maxTurnsPerRound}, 0, 'completed', 'active',
                    'no_eligible_members', ${roomCtx.routeGeneration}, ${roomCtx.epoch},
                    ${nowIso}, ${nowIso}, ${nowIso}
                  )
                `;
                  return;
                }

                const fencingToken = roomCtx.routeGeneration;
                yield* sql`
                INSERT INTO room_rounds (
                  round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
                  max_turns, turns_used, status, budget_state, route_generation, epoch,
                  lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
                ) VALUES (
                  ${roundId}, ${input.roomId}, ${input.triggerUtteranceNumber}, ${engineMode},
                  ${moderatorInstanceId}, ${maxTurnsPerRound}, 0, 'active', 'active',
                  ${fencingToken}, ${roomCtx.epoch}, ${leaseOwner}, ${leaseExpiresAt},
                  ${nowIso}, ${nowIso}, ${nowIso}
                )
              `;

                if (engineMode === "moderated") {
                  const isolationMode: "reply_only" | "read_only_scoped" =
                    input.moderatorIsolationMode === "read_only_scoped" &&
                    roomCtx.mountedReadRoots.length > 0
                      ? "read_only_scoped"
                      : "reply_only";
                  const turn = yield* insertTurnRow({
                    roundId,
                    roomId: input.roomId,
                    ordinal: 0,
                    role: "moderator_decision",
                    instanceId: moderatorInstanceId!,
                    isolationMode,
                    fencingToken,
                    instruction: null,
                    nowIso,
                  });
                  postCommitAction = {
                    kind: "run_moderator",
                    roomId: input.roomId,
                    roundId,
                    turnId: turn.turnId,
                    attemptKey: turn.attemptKey,
                    moderatorInstanceId: moderatorInstanceId!,
                    role: "moderator_decision",
                    budgetState: "active",
                    turnsUsed: 0,
                    maxTurns: maxTurnsPerRound,
                    fencingToken,
                    isolationMode,
                    triggerUtteranceNumber: input.triggerUtteranceNumber,
                    roundCreatedAt: nowIso,
                  };
                  return;
                }

                if (engineMode === "free_form") {
                  const activeIds = new Set(activeMembers.map((m) => m.instanceId));
                  const mentionedValid = (input.mentionedInstanceIds ?? []).filter((id) =>
                    activeIds.has(id),
                  );
                  const targets =
                    mentionedValid.length > 0
                      ? [...new Set(mentionedValid)]
                      : activeMembers.map((m) => m.instanceId);
                  initialFreeFormTargets = targets;
                  const firstTarget = targets[0]!;
                  const turn = yield* insertTurnRow({
                    roundId,
                    roomId: input.roomId,
                    ordinal: 0,
                    role: "speaker",
                    instanceId: firstTarget,
                    isolationMode: null,
                    fencingToken,
                    instruction: null,
                    nowIso,
                  });
                  postCommitAction = {
                    kind: "dispatch_speaker",
                    roomId: input.roomId,
                    roundId,
                    turnId: turn.turnId,
                    attemptKey: turn.attemptKey,
                    instanceId: firstTarget,
                    fencingToken,
                    triggerUtteranceNumber: input.triggerUtteranceNumber,
                    roundCreatedAt: nowIso,
                    instruction: null,
                  };
                  return;
                }

                // round_robin
                const firstMember = activeMembers[0]!;
                const turn = yield* insertTurnRow({
                  roundId,
                  roomId: input.roomId,
                  ordinal: 0,
                  role: "speaker",
                  instanceId: firstMember.instanceId,
                  isolationMode: null,
                  fencingToken,
                  instruction: null,
                  nowIso,
                });
                postCommitAction = {
                  kind: "dispatch_speaker",
                  roomId: input.roomId,
                  roundId,
                  turnId: turn.turnId,
                  attemptKey: turn.attemptKey,
                  instanceId: firstMember.instanceId,
                  fencingToken,
                  triggerUtteranceNumber: input.triggerUtteranceNumber,
                  roundCreatedAt: nowIso,
                  instruction: null,
                };
              }),
            )
            .pipe(
              Effect.mapError((err) =>
                isRoomRoundError(err) ? err : mapSqlError("start room round")(err),
              ),
            );

          triggerMessageByRound.set(roundId, {
            messageId: input.triggerMessageId,
            utteranceNumber: input.triggerUtteranceNumber,
            authorName: input.triggerAuthorName,
            text: input.triggerText,
          });
          if (initialFreeFormTargets !== null) {
            freeFormTargetQueueByRound.set(roundId, initialFreeFormTargets);
          }

          return postCommitAction;
        }),
      );

      yield* runPostCommitAction(plan);

      const snapshot = yield* readRoomRoundById(sql, roundId).pipe(
        Effect.mapError(mapSqlError("read started round")),
      );
      if (snapshot === null) {
        return yield* new RoomRoundError({
          code: "not_found",
          message: `Round '${roundId}' disappeared after start.`,
        });
      }
      return snapshot;
    },
  );

  const onRunTerminal: RoomRoundEngineShape["onRunTerminal"] = Effect.fn(
    "RoomRoundEngine.onRunTerminal",
  )(function* (input) {
    const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);
    const terminalStatus = input.status ?? "completed";

    const transition = yield* writeLock.withRoomWrite(
      input.roomId,
      Effect.gen(function* () {
        const roomCtx = yield* callbacks.loadRoomContext(input.roomId);
        const activeMembers = sortActiveMembers(roomCtx?.activeMembers ?? []);
        let postCommitAction: PostCommitAction = { kind: "none" };
        let matchedRoundId: string | null = null;

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const turnRows =
                input.runId !== null
                  ? yield* sql<RoomRoundTurnRow>`
                      SELECT * FROM room_round_turns
                      WHERE room_id = ${input.roomId}
                        AND run_id = ${input.runId}
                        AND role = 'speaker'
                        AND status IN ('dispatching', 'running')
                      LIMIT 1
                    `
                  : yield* sql<RoomRoundTurnRow>`
                      SELECT * FROM room_round_turns
                      WHERE room_id = ${input.roomId}
                        AND thread_id = ${input.threadId}
                        AND role = 'speaker'
                        AND status IN ('dispatching', 'running')
                      ORDER BY created_at DESC
                      LIMIT 1
                    `;
              const turn = turnRows[0];
              if (turn === undefined) return;

              const roundRows = yield* sql<RoomRoundRow>`
                SELECT * FROM room_rounds WHERE round_id = ${turn.round_id} LIMIT 1
              `;
              const round = roundRows[0];
              // Fencing check: ignore stale run_terminal callbacks for cancelled/completed/fenced rounds.
              if (
                round === undefined ||
                round.status !== "active" ||
                turn.fencing_token !== round.route_generation
              ) {
                return;
              }
              matchedRoundId = round.round_id;

              if (terminalStatus === "failed") {
                yield* sql`
                  UPDATE room_round_turns
                  SET status = 'failed', completed_at = ${nowIso}, updated_at = ${nowIso}
                  WHERE turn_id = ${turn.turn_id}
                `;
                yield* sql`
                  UPDATE room_rounds
                  SET
                    status = 'failed',
                    stop_reason = 'speaker_turn_failed',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    heartbeat_at = NULL,
                    updated_at = ${nowIso},
                    ended_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                `;
                clearRoundMemory(round.round_id);
                return;
              }

              if (
                terminalStatus === "interrupted" ||
                terminalStatus === "cancelled" ||
                terminalStatus === "rolled_back"
              ) {
                yield* sql`
                  UPDATE room_round_turns
                  SET status = 'cancelled', completed_at = ${nowIso}, updated_at = ${nowIso}
                  WHERE turn_id = ${turn.turn_id}
                `;
                yield* sql`
                  UPDATE room_rounds
                  SET
                    status = 'cancelled',
                    stop_reason = 'speaker_turn_interrupted',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    heartbeat_at = NULL,
                    updated_at = ${nowIso},
                    ended_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                `;
                clearRoundMemory(round.round_id);
                return;
              }

              // Completed speaker turn: mark turn completed and advance state machine.
              yield* sql`
                UPDATE room_round_turns
                SET status = 'completed', completed_at = ${nowIso}, updated_at = ${nowIso}
                WHERE turn_id = ${turn.turn_id}
              `;
              const nextTurnsUsed = Math.min(round.max_turns, round.turns_used + 1);

              if (round.engine_mode === "moderated") {
                const moderatorId =
                  round.moderator_instance_id === null
                    ? null
                    : RoomMemberInstanceId.make(round.moderator_instance_id);
                if (
                  moderatorId === null ||
                  !activeMembers.some((member) => member.instanceId === moderatorId)
                ) {
                  yield* sql`
                    UPDATE room_rounds
                    SET
                      turns_used = ${nextTurnsUsed},
                      status = 'cancelled',
                      stop_reason = 'moderator_unavailable',
                      lease_owner = NULL,
                      lease_expires_at = NULL,
                      heartbeat_at = NULL,
                      updated_at = ${nowIso},
                      ended_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                  `;
                  clearRoundMemory(round.round_id);
                  return;
                }

                // Preserve prior moderator turn's isolation_mode when available.
                const priorModTurns = yield* sql<Pick<RoomRoundTurnRow, "isolation_mode">>`
                  SELECT isolation_mode FROM room_round_turns
                  WHERE round_id = ${round.round_id}
                    AND role IN ('moderator_decision', 'moderator_final_decision')
                  ORDER BY created_at DESC
                  LIMIT 1
                `;
                const isolationMode: "reply_only" | "read_only_scoped" =
                  priorModTurns[0]?.isolation_mode === "read_only_scoped" &&
                  (roomCtx?.mountedReadRoots.length ?? 0) > 0
                    ? "read_only_scoped"
                    : "reply_only";

                const isFinalDecision = nextTurnsUsed >= round.max_turns;
                const nextBudgetState: RoomRoundBudgetState = isFinalDecision
                  ? "moderator_final_decision"
                  : "active";
                const nextRole: "moderator_decision" | "moderator_final_decision" = isFinalDecision
                  ? "moderator_final_decision"
                  : "moderator_decision";

                yield* sql`
                  UPDATE room_rounds
                  SET
                    turns_used = ${nextTurnsUsed},
                    budget_state = ${nextBudgetState},
                    lease_owner = ${leaseOwner},
                    lease_expires_at = ${leaseExpiresAt},
                    heartbeat_at = ${nowIso},
                    updated_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                `;

                const modTurn = yield* insertTurnRow({
                  roundId: round.round_id,
                  roomId: input.roomId,
                  ordinal: nextTurnsUsed,
                  role: nextRole,
                  instanceId: moderatorId,
                  isolationMode,
                  fencingToken: round.route_generation,
                  instruction: null,
                  nowIso,
                });
                postCommitAction = {
                  kind: "run_moderator",
                  roomId: input.roomId,
                  roundId: round.round_id,
                  turnId: modTurn.turnId,
                  attemptKey: modTurn.attemptKey,
                  moderatorInstanceId: moderatorId,
                  role: nextRole,
                  budgetState: nextBudgetState,
                  turnsUsed: nextTurnsUsed,
                  maxTurns: round.max_turns,
                  fencingToken: round.route_generation,
                  isolationMode,
                  triggerUtteranceNumber: round.trigger_utterance_number,
                  roundCreatedAt: round.created_at,
                };
                return;
              }

              if (nextTurnsUsed >= round.max_turns) {
                yield* sql`
                  UPDATE room_rounds
                  SET
                    turns_used = ${nextTurnsUsed},
                    status = 'completed',
                    stop_reason = 'max_turns_reached',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    heartbeat_at = NULL,
                    updated_at = ${nowIso},
                    ended_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                `;
                clearRoundMemory(round.round_id);
                return;
              }

              if (round.engine_mode === "round_robin") {
                if (activeMembers.length === 0) {
                  yield* sql`
                    UPDATE room_rounds
                    SET
                      turns_used = ${nextTurnsUsed},
                      status = 'completed',
                      stop_reason = 'no_eligible_members',
                      lease_owner = NULL,
                      lease_expires_at = NULL,
                      heartbeat_at = NULL,
                      updated_at = ${nowIso},
                      ended_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                  `;
                  clearRoundMemory(round.round_id);
                  return;
                }
                const nextMember = activeMembers[nextTurnsUsed % activeMembers.length]!;
                yield* sql`
                  UPDATE room_rounds
                  SET
                    turns_used = ${nextTurnsUsed},
                    lease_owner = ${leaseOwner},
                    lease_expires_at = ${leaseExpiresAt},
                    heartbeat_at = ${nowIso},
                    updated_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                `;
                const nextTurn = yield* insertTurnRow({
                  roundId: round.round_id,
                  roomId: input.roomId,
                  ordinal: nextTurnsUsed,
                  role: "speaker",
                  instanceId: nextMember.instanceId,
                  isolationMode: null,
                  fencingToken: round.route_generation,
                  instruction: null,
                  nowIso,
                });
                postCommitAction = {
                  kind: "dispatch_speaker",
                  roomId: input.roomId,
                  roundId: round.round_id,
                  turnId: nextTurn.turnId,
                  attemptKey: nextTurn.attemptKey,
                  instanceId: nextMember.instanceId,
                  fencingToken: round.route_generation,
                  triggerUtteranceNumber: round.trigger_utterance_number,
                  roundCreatedAt: round.created_at,
                  instruction: null,
                };
                return;
              }

              // free_form: advance to next unvisited planned target, or complete when converged.
              const completedSpeakers = yield* sql<{ readonly instance_id: string }>`
                SELECT DISTINCT instance_id
                FROM room_round_turns
                WHERE round_id = ${round.round_id}
                  AND role = 'speaker'
                  AND status = 'completed'
              `;
              const spokenSet = new Set(completedSpeakers.map((r) => r.instance_id));
              const activeSet = new Set(activeMembers.map((m) => m.instanceId as string));
              const plannedTargets =
                freeFormTargetQueueByRound.get(round.round_id) ??
                activeMembers.map((m) => m.instanceId);
              const nextTarget = plannedTargets.find(
                (id) => activeSet.has(id) && !spokenSet.has(id),
              );
              if (nextTarget === undefined) {
                yield* sql`
                  UPDATE room_rounds
                  SET
                    turns_used = ${nextTurnsUsed},
                    status = 'completed',
                    stop_reason = 'all_targets_completed',
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    heartbeat_at = NULL,
                    updated_at = ${nowIso},
                    ended_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                `;
                clearRoundMemory(round.round_id);
                return;
              }

              yield* sql`
                UPDATE room_rounds
                SET
                  turns_used = ${nextTurnsUsed},
                  lease_owner = ${leaseOwner},
                  lease_expires_at = ${leaseExpiresAt},
                  heartbeat_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE round_id = ${round.round_id}
                  AND status = 'active'
                  AND route_generation = ${round.route_generation}
              `;
              const nextTurn = yield* insertTurnRow({
                roundId: round.round_id,
                roomId: input.roomId,
                ordinal: nextTurnsUsed,
                role: "speaker",
                instanceId: nextTarget,
                isolationMode: null,
                fencingToken: round.route_generation,
                instruction: null,
                nowIso,
              });
              postCommitAction = {
                kind: "dispatch_speaker",
                roomId: input.roomId,
                roundId: round.round_id,
                turnId: nextTurn.turnId,
                attemptKey: nextTurn.attemptKey,
                instanceId: nextTarget,
                fencingToken: round.route_generation,
                triggerUtteranceNumber: round.trigger_utterance_number,
                roundCreatedAt: round.created_at,
                instruction: null,
              };
            }),
          )
          .pipe(Effect.mapError(mapSqlError("handle run terminal for round")));

        return { matchedRoundId, postCommitAction };
      }),
    );

    if (transition.matchedRoundId === null) {
      return { handled: false, round: null };
    }

    yield* runPostCommitAction(transition.postCommitAction);
    const updatedRound = yield* readRoomRoundById(sql, transition.matchedRoundId).pipe(
      Effect.mapError(mapSqlError("read round after run terminal")),
    );
    return { handled: true, round: updatedRound };
  });

  const recoverPendingRounds: RoomRoundEngineShape["recoverPendingRounds"] = Effect.fn(
    "RoomRoundEngine.recoverPendingRounds",
  )(function* () {
    const activeRows = yield* sql<RoomRoundRow>`
      SELECT * FROM room_rounds
      WHERE status = 'active'
      ORDER BY created_at ASC
    `.pipe(Effect.mapError(mapSqlError("list active rounds for recovery")));

    const cancelledZeroTurnRounds: Array<string> = [];
    const recoveredFinalDecisionRounds: Array<string> = [];
    const recoveredActiveRounds: Array<string> = [];
    const cancelledStaleRounds: Array<string> = [];

    for (const candidate of activeRows) {
      const roomId = candidate.room_id as RoomId;
      const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);
      let postCommitAction: PostCommitAction = { kind: "none" };

      yield* writeLock.withRoomWrite(
        roomId,
        Effect.gen(function* () {
          const roomCtx = yield* callbacks.loadRoomContext(roomId);
          const activeMembers = sortActiveMembers(roomCtx?.activeMembers ?? []);

          // Check whether an in-flight speaker turn already reached terminal state before crash.
          const currentRoundRows = yield* sql<RoomRoundRow>`
            SELECT * FROM room_rounds WHERE round_id = ${candidate.round_id} LIMIT 1
          `.pipe(Effect.mapError(mapSqlError("reload round for recovery")));
          const round = currentRoundRows[0];
          if (round === undefined || round.status !== "active") return;

          // GE-01: Any active round across all modes with 0 completed speaker turns is cancelled.
          if (round.turns_used === 0) {
            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const nextFencing = round.route_generation + 1;
                  yield* sql`
                    UPDATE room_rounds
                    SET
                      status = 'cancelled',
                      stop_reason = 'recovery_zero_turn',
                      route_generation = ${nextFencing},
                      lease_owner = NULL,
                      lease_expires_at = NULL,
                      heartbeat_at = NULL,
                      updated_at = ${nowIso},
                      ended_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND status = 'active'
                  `;
                  yield* sql`
                    UPDATE room_round_turns
                    SET
                      status = 'cancelled',
                      fencing_token = ${nextFencing},
                      completed_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND status IN ('planned', 'dispatching', 'running')
                  `;
                }),
              )
              .pipe(Effect.mapError(mapSqlError("cancel zero-turn round on recovery")));
            clearRoundMemory(round.round_id);
            cancelledZeroTurnRounds.push(round.round_id);
            return;
          }

          // Inspect unfinished turns before entering the recovery transaction.
          const unfinishedTurns = yield* sql<RoomRoundTurnRow>`
            SELECT * FROM room_round_turns
            WHERE round_id = ${round.round_id}
              AND status IN ('planned', 'dispatching', 'running')
            ORDER BY ordinal ASC, attempt ASC
          `.pipe(Effect.mapError(mapSqlError("read unfinished turns for recovery")));

          let completedInFlightSpeakerTurnId: string | null = null;
          const unfinishedSpeaker = unfinishedTurns.find((t) => t.role === "speaker");
          if (
            unfinishedSpeaker !== undefined &&
            unfinishedSpeaker.thread_id !== null &&
            unfinishedSpeaker.run_id !== null &&
            callbacks.readRunStatus !== undefined
          ) {
            const runStatus = yield* callbacks
              .readRunStatus({
                threadId: unfinishedSpeaker.thread_id as ThreadId,
                runId: unfinishedSpeaker.run_id,
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (runStatus === "completed") {
              completedInFlightSpeakerTurnId = unfinishedSpeaker.turn_id;
            }
          }

          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const nextFencing = round.route_generation + 1;
                let effectiveTurnsUsed = round.turns_used;
                let effectiveBudgetState = round.budget_state;

                if (completedInFlightSpeakerTurnId !== null) {
                  yield* sql`
                    UPDATE room_round_turns
                    SET status = 'completed', completed_at = ${nowIso}, updated_at = ${nowIso}
                    WHERE turn_id = ${completedInFlightSpeakerTurnId}
                  `;
                  effectiveTurnsUsed = Math.min(round.max_turns, effectiveTurnsUsed + 1);
                  if (round.engine_mode === "moderated" && effectiveTurnsUsed >= round.max_turns) {
                    effectiveBudgetState = "moderator_final_decision";
                  }
                }

                // Recover moderator final decision (or moderated round at max_turns) so summary/needs_user is never lost.
                if (
                  round.engine_mode === "moderated" &&
                  (effectiveBudgetState === "moderator_final_decision" ||
                    effectiveTurnsUsed >= round.max_turns)
                ) {
                  const moderatorId =
                    round.moderator_instance_id === null
                      ? null
                      : RoomMemberInstanceId.make(round.moderator_instance_id);
                  if (
                    roomCtx === null ||
                    roomCtx.archived ||
                    roomCtx.paused ||
                    moderatorId === null ||
                    !activeMembers.some((member) => member.instanceId === moderatorId)
                  ) {
                    yield* sql`
                      UPDATE room_rounds
                      SET
                        turns_used = ${effectiveTurnsUsed},
                        status = 'cancelled',
                        stop_reason = 'recovery_moderator_unavailable',
                        route_generation = ${nextFencing},
                        lease_owner = NULL,
                        lease_expires_at = NULL,
                        heartbeat_at = NULL,
                        updated_at = ${nowIso},
                        ended_at = ${nowIso}
                      WHERE round_id = ${round.round_id}
                    `;
                    yield* sql`
                      UPDATE room_round_turns
                      SET
                        status = 'cancelled',
                        fencing_token = ${nextFencing},
                        completed_at = ${nowIso},
                        updated_at = ${nowIso}
                      WHERE round_id = ${round.round_id}
                        AND status IN ('planned', 'dispatching', 'running')
                    `;
                    cancelledStaleRounds.push(round.round_id);
                    return;
                  }

                  const priorModTurns = yield* sql<Pick<RoomRoundTurnRow, "isolation_mode">>`
                    SELECT isolation_mode FROM room_round_turns
                    WHERE round_id = ${round.round_id}
                      AND role IN ('moderator_decision', 'moderator_final_decision')
                    ORDER BY created_at DESC
                    LIMIT 1
                  `;
                  const isolationMode: "reply_only" | "read_only_scoped" =
                    priorModTurns[0]?.isolation_mode === "read_only_scoped" &&
                    roomCtx.mountedReadRoots.length > 0
                      ? "read_only_scoped"
                      : "reply_only";

                  yield* sql`
                    UPDATE room_round_turns
                    SET
                      status = 'cancelled',
                      fencing_token = ${nextFencing},
                      completed_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND status IN ('planned', 'dispatching', 'running')
                  `;
                  yield* sql`
                    UPDATE room_rounds
                    SET
                      turns_used = ${effectiveTurnsUsed},
                      budget_state = 'moderator_final_decision',
                      route_generation = ${nextFencing},
                      lease_owner = ${leaseOwner},
                      lease_expires_at = ${leaseExpiresAt},
                      heartbeat_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND status = 'active'
                  `;
                  const finalTurn = yield* insertTurnRow({
                    roundId: round.round_id,
                    roomId,
                    ordinal: effectiveTurnsUsed,
                    role: "moderator_final_decision",
                    instanceId: moderatorId,
                    isolationMode,
                    fencingToken: nextFencing,
                    instruction: null,
                    nowIso,
                  });
                  postCommitAction = {
                    kind: "run_moderator",
                    roomId,
                    roundId: round.round_id,
                    turnId: finalTurn.turnId,
                    attemptKey: finalTurn.attemptKey,
                    moderatorInstanceId: moderatorId,
                    role: "moderator_final_decision",
                    budgetState: "moderator_final_decision",
                    turnsUsed: effectiveTurnsUsed,
                    maxTurns: round.max_turns,
                    fencingToken: nextFencing,
                    isolationMode,
                    triggerUtteranceNumber: round.trigger_utterance_number,
                    roundCreatedAt: round.created_at,
                  };
                  recoveredFinalDecisionRounds.push(round.round_id);
                  return;
                }

                // Non-final active round with turns_used > 0:
                const hasUnsettledSpeaker =
                  unfinishedSpeaker !== undefined && completedInFlightSpeakerTurnId === null;
                if (
                  !hasUnsettledSpeaker &&
                  round.engine_mode === "moderated" &&
                  roomCtx !== null &&
                  !roomCtx.archived &&
                  !roomCtx.paused &&
                  round.moderator_instance_id !== null &&
                  activeMembers.some((m) => m.instanceId === round.moderator_instance_id)
                ) {
                  const moderatorId = RoomMemberInstanceId.make(round.moderator_instance_id);
                  yield* sql`
                    UPDATE room_round_turns
                    SET
                      status = 'cancelled',
                      fencing_token = ${nextFencing},
                      completed_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND status IN ('planned', 'dispatching', 'running')
                  `;
                  yield* sql`
                    UPDATE room_rounds
                    SET
                      turns_used = ${effectiveTurnsUsed},
                      route_generation = ${nextFencing},
                      lease_owner = ${leaseOwner},
                      lease_expires_at = ${leaseExpiresAt},
                      heartbeat_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND status = 'active'
                  `;
                  const modTurn = yield* insertTurnRow({
                    roundId: round.round_id,
                    roomId,
                    ordinal: effectiveTurnsUsed,
                    role: "moderator_decision",
                    instanceId: moderatorId,
                    isolationMode: "reply_only",
                    fencingToken: nextFencing,
                    instruction: null,
                    nowIso,
                  });
                  postCommitAction = {
                    kind: "run_moderator",
                    roomId,
                    roundId: round.round_id,
                    turnId: modTurn.turnId,
                    attemptKey: modTurn.attemptKey,
                    moderatorInstanceId: moderatorId,
                    role: "moderator_decision",
                    budgetState: "active",
                    turnsUsed: effectiveTurnsUsed,
                    maxTurns: round.max_turns,
                    fencingToken: nextFencing,
                    isolationMode: "reply_only",
                    triggerUtteranceNumber: round.trigger_utterance_number,
                    roundCreatedAt: round.created_at,
                  };
                  recoveredActiveRounds.push(round.round_id);
                  return;
                }

                // Remaining stale/interrupted active rounds: cancel cleanly without double-dispatch.
                const isAlreadyAtBudget =
                  round.engine_mode !== "moderated" && effectiveTurnsUsed >= round.max_turns;
                yield* sql`
                  UPDATE room_rounds
                  SET
                    turns_used = ${effectiveTurnsUsed},
                    status = ${isAlreadyAtBudget ? "completed" : "cancelled"},
                    stop_reason = ${isAlreadyAtBudget ? "max_turns_reached" : "recovery_lease_expired"},
                    route_generation = ${nextFencing},
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    heartbeat_at = NULL,
                    updated_at = ${nowIso},
                    ended_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                `;
                yield* sql`
                  UPDATE room_round_turns
                  SET
                    status = 'cancelled',
                    fencing_token = ${nextFencing},
                    completed_at = ${nowIso},
                    updated_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status IN ('planned', 'dispatching', 'running')
                `;
                cancelledStaleRounds.push(round.round_id);
              }),
            )
            .pipe(Effect.mapError(mapSqlError("recover pending round")));
        }),
      );

      yield* runPostCommitAction(postCommitAction);
    }

    return {
      cancelledZeroTurnRounds,
      recoveredFinalDecisionRounds,
      recoveredActiveRounds,
      cancelledStaleRounds,
    };
  });

  const getActiveRound: RoomRoundEngineShape["getActiveRound"] = (roomId) =>
    readActiveRoomRound(sql, roomId).pipe(Effect.mapError(mapSqlError("read active room round")));

  const listRounds: RoomRoundEngineShape["listRounds"] = (roomId, limit) =>
    listRoomRounds(sql, roomId, limit).pipe(Effect.mapError(mapSqlError("list room rounds")));

  return {
    startRound,
    onRunTerminal,
    recoverPendingRounds,
    getActiveRound,
    listRounds,
  } satisfies RoomRoundEngineShape;
});
