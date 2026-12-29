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

const validateParsedDecisionValue = (
  parsed: unknown,
):
  | { readonly ok: true; readonly decision: ModeratorDecision }
  | { readonly ok: false; readonly message: string } => {
  const decoded = decodeModeratorDecisionOption(parsed);
  if (Option.isNone(decoded)) {
    return {
      ok: false,
      message: "Moderator response did not match the ModeratorDecision contract.",
    };
  }
  const decision = decoded.value;
  if (decision.kind === "conclude" && decision.summary.trim().length === 0) {
    return {
      ok: false,
      message: "Moderator conclude decision must include a non-empty summary.",
    };
  }
  if (decision.kind === "needs_user" && decision.question.trim().length === 0) {
    return {
      ok: false,
      message: "Moderator needs_user decision must include a non-empty question.",
    };
  }
  return { ok: true, decision };
};

const isBlockquotedAt = (text: string, index: number): boolean => {
  const lineStart = text.lastIndexOf("\n", Math.max(0, index - 1)) + 1;
  return /^\s*>/u.test(text.slice(lineStart, index));
};

const scanTopLevelJsonObjects = (
  text: string,
): ReadonlyArray<{ readonly raw: string; readonly start: number; readonly end: number }> => {
  const results: Array<{ readonly raw: string; readonly start: number; readonly end: number }> = [];
  let inString = false;
  let escapeNext = false;
  let depth = 0;
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === "\\") {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          results.push({ raw: text.slice(start, i + 1), start, end: i + 1 });
          start = -1;
        }
      }
    }
  }
  return results;
};

/**
 * Strictly parses a moderator response into a validated `ModeratorDecision`.
 * Prefers whole-message JSON or a single whole-message fenced JSON block; rejects multiple
 * conflicting decision objects or quoted prompt-injection blocks fail-closed.
 */
export function parseModeratorDecision(
  rawText: string,
): Effect.Effect<ModeratorDecision, RoomRoundError> {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator response did not contain a valid JSON decision object.",
      }),
    );
  }

  // 1. Whole-message strict JSON object.
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const checked = validateParsedDecisionValue(parsed);
      return checked.ok
        ? Effect.succeed(checked.decision)
        : Effect.fail(
            new RoomRoundError({
              code: "invalid_moderator_decision",
              message: checked.message,
            }),
          );
    } catch {
      // Could be multiple `{...} ... {...}` blocks; fall through to strict multi-candidate check.
    }
  }

  // 2. Whole-message single fenced block (reject if inner text contains another fence).
  const wholeFenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  if (wholeFenced?.[1] !== undefined && !wholeFenced[1].includes("```")) {
    try {
      const parsed: unknown = JSON.parse(wholeFenced[1]);
      const checked = validateParsedDecisionValue(parsed);
      return checked.ok
        ? Effect.succeed(checked.decision)
        : Effect.fail(
            new RoomRoundError({
              code: "invalid_moderator_decision",
              message: checked.message,
            }),
          );
    } catch {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message: "Moderator response JSON could not be parsed.",
        }),
      );
    }
  }

  // 3. Mixed prose + fenced or inline JSON: inspect all fenced blocks and top-level JSON objects.
  // Reject any blockquoted injection, multiple fenced blocks, multiple decision objects, or trailing prose.
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/giu;
  const fencedMatches: Array<{
    readonly body: string;
    readonly start: number;
    readonly end: number;
  }> = [];
  for (let m = fencedRegex.exec(trimmed); m !== null; m = fencedRegex.exec(trimmed)) {
    fencedMatches.push({
      body: m[1]?.trim() ?? "",
      start: m.index,
      end: m.index + m[0].length,
    });
  }

  if (fencedMatches.length > 0) {
    // Reject multiple fenced blocks (e.g. quoted injection + real decision) or any blockquoted fence.
    if (fencedMatches.length > 1) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message:
            "Moderator response contained multiple fenced code blocks; refusing ambiguous decision.",
        }),
      );
    }
    const onlyFence = fencedMatches[0]!;
    if (isBlockquotedAt(trimmed, onlyFence.start)) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message:
            "Moderator response contained a quoted fenced block; refusing ambiguous decision.",
        }),
      );
    }
    const beforeFence = trimmed.slice(0, onlyFence.start);
    const afterFence = trimmed.slice(onlyFence.end).trim();
    if (afterFence.length > 0) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message:
            "Moderator response contained trailing text after fenced JSON block; refusing ambiguous decision.",
        }),
      );
    }
    // Ensure prose before the fence does not contain another JSON decision object.
    for (const obj of scanTopLevelJsonObjects(beforeFence)) {
      try {
        const parsed: unknown = JSON.parse(obj.raw);
        if (Option.isSome(decodeModeratorDecisionOption(parsed))) {
          return Effect.fail(
            new RoomRoundError({
              code: "invalid_moderator_decision",
              message: "Moderator response contained multiple JSON decision objects.",
            }),
          );
        }
      } catch {
        // Non-JSON braces in prose are ignored.
      }
    }
    try {
      const parsed: unknown = JSON.parse(onlyFence.body);
      const checked = validateParsedDecisionValue(parsed);
      return checked.ok
        ? Effect.succeed(checked.decision)
        : Effect.fail(
            new RoomRoundError({
              code: "invalid_moderator_decision",
              message: checked.message,
            }),
          );
    } catch {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message: "Moderator response JSON could not be parsed.",
        }),
      );
    }
  }

  // No fenced blocks: scan balanced top-level JSON objects and require a single unambiguous
  // unquoted decision at the end of the response (tolerating incidental non-JSON `{foo}` prose).
  const validDecisions: Array<{
    readonly decision: ModeratorDecision;
    readonly start: number;
    readonly end: number;
  }> = [];
  for (const obj of scanTopLevelJsonObjects(trimmed)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(obj.raw);
    } catch {
      continue;
    }
    const decoded = decodeModeratorDecisionOption(parsed);
    if (Option.isNone(decoded)) continue;
    const checked = validateParsedDecisionValue(parsed);
    if (!checked.ok) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message: checked.message,
        }),
      );
    }
    validDecisions.push({ decision: checked.decision, start: obj.start, end: obj.end });
  }

  if (validDecisions.length !== 1) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message:
          validDecisions.length === 0
            ? "Moderator response did not contain a valid JSON decision object."
            : "Moderator response contained multiple JSON decision objects.",
      }),
    );
  }
  const onlyDecision = validDecisions[0]!;
  if (
    isBlockquotedAt(trimmed, onlyDecision.start) ||
    trimmed.slice(onlyDecision.end).trim().length > 0
  ) {
    return Effect.fail(
      new RoomRoundError({
        code: "invalid_moderator_decision",
        message: "Moderator response decision must appear unquoted at the end of the message.",
      }),
    );
  }
  return Effect.succeed(onlyDecision.decision);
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
  const remainingTurns =
    budgetState === "moderator_final_decision" ? 0 : Math.max(0, maxTurns - turnsUsed);
  if (decision.kind === "next_speaker") {
    if (remainingTurns <= 0) {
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
  if (decision.kind === "next_speakers") {
    if (remainingTurns <= 0) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message:
            "Moderator final decision with remainingTurns=0 only accepts conclude or needs_user; next_speakers is forbidden.",
        }),
      );
    }
    if (decision.speakers.length > remainingTurns) {
      return Effect.fail(
        new RoomRoundError({
          code: "invalid_moderator_decision",
          message: `Moderator requested ${decision.speakers.length} parallel speakers, exceeding remainingTurns=${remainingTurns}.`,
        }),
      );
    }
    const seen = new Set<RoomMemberInstanceId>();
    for (const speaker of decision.speakers) {
      if (!activeMemberIds.has(speaker.instanceId)) {
        return Effect.fail(
          new RoomRoundError({
            code: "invalid_moderator_decision",
            message: `Moderator selected inactive or unknown room member '${speaker.instanceId}'.`,
          }),
        );
      }
      if (seen.has(speaker.instanceId)) {
        return Effect.fail(
          new RoomRoundError({
            code: "invalid_moderator_decision",
            message: `Moderator listed duplicate room member '${speaker.instanceId}' in next_speakers.`,
          }),
        );
      }
      seen.add(speaker.instanceId);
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
  /** Per-member effective read roots (mountedFolders ∩ member.folderAccess). */
  readonly allowedReadRoots?: ReadonlyArray<string>;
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
          '{"kind":"next_speakers","speakers":[{"instanceId":"<active rmi:...>","instruction":"<optional focus>"}]}',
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
  readonly projectBinding?: "project" | "legacy" | undefined;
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
  readonly resolveSpeakerThreadId?: (input: {
    readonly roomId: RoomId;
    readonly instanceId: RoomMemberInstanceId;
  }) => Effect.Effect<ThreadId | null>;
  readonly stopOrphanedSpeakerRun?: (input: {
    readonly roomId: RoomId;
    readonly threadId: ThreadId;
    readonly runId: string | null;
  }) => Effect.Effect<void>;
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
  readonly instanceId?: RoomMemberInstanceId;
  readonly status?: string;
}

export interface RecoverPendingRoundsSummary {
  readonly cancelledZeroTurnRounds: ReadonlyArray<string>;
  readonly recoveredFinalDecisionRounds: ReadonlyArray<string>;
  readonly recoveredActiveRounds: ReadonlyArray<string>;
  readonly cancelledStaleRounds: ReadonlyArray<string>;
}

export interface PlannedRoundStart {
  readonly roundId: string;
  readonly retiredRoundId: string | null;
  readonly postCommitAction: PostCommitAction;
  readonly initialFreeFormTargets: ReadonlyArray<RoomMemberInstanceId> | null;
  readonly triggerMessage: RoundContextMessage;
  readonly priorContextMessages: ReadonlyArray<RoundContextMessage>;
}

export interface RecoverPendingRoundsPlan {
  readonly summary: RecoverPendingRoundsSummary;
  readonly deferredActions: ReadonlyArray<PostCommitAction>;
}

export interface RoomRoundEngineShape {
  readonly planRoundInTransaction: (
    input: StartRoundInput,
  ) => Effect.Effect<PlannedRoundStart, RoomRoundError>;
  readonly executePlannedAction: (
    planned: PlannedRoundStart,
  ) => Effect.Effect<RoomRoundSnapshot, RoomRoundError>;
  readonly startRound: (input: StartRoundInput) => Effect.Effect<RoomRoundSnapshot, RoomRoundError>;
  readonly onRunTerminal: (
    input: RunTerminalInput,
  ) => Effect.Effect<
    { readonly handled: boolean; readonly round: RoomRoundSnapshot | null },
    RoomRoundError
  >;
  readonly recoverPendingRoundsDb: (options?: {
    readonly coldStartup?: boolean;
  }) => Effect.Effect<RecoverPendingRoundsPlan, RoomRoundError>;
  readonly executeDeferredRecoveryActions: (
    actions: ReadonlyArray<PostCommitAction>,
  ) => Effect.Effect<void>;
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

interface PlannedSpeakersAction {
  readonly kind: "dispatch_speakers";
  readonly roomId: RoomId;
  readonly roundId: string;
  readonly dispatches: ReadonlyArray<PlannedSpeakerAction>;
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

export type PostCommitAction =
  | PlannedSpeakerAction
  | PlannedSpeakersAction
  | PlannedModeratorAction
  | { readonly kind: "none" };

const isTerminalSpeakerRunStatus = (status: string): boolean =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled" ||
  status === "rolled_back";

const getMemberAllowedReadRoots = (
  member: RoundActiveMember | undefined,
  roomCtx: LoadedRoomRoundContext | null,
): ReadonlyArray<string> => {
  if (member === undefined || roomCtx === null) return [];
  if (member.allowedReadRoots !== undefined) {
    return member.allowedReadRoots;
  }
  return member.hasReadFolderAccess ? roomCtx.mountedReadRoots : [];
};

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
  // round never re-inject duplicate history, plus free_form target order & trigger/prior seeds.
  const deliveredContextKeys = new Map<string, Set<string>>();
  const freeFormTargetQueueByRound = new Map<string, ReadonlyArray<RoomMemberInstanceId>>();
  const triggerMessageByRound = new Map<string, RoundContextMessage>();
  const priorContextByRound = new Map<string, ReadonlyArray<RoundContextMessage>>();

  const dedupKey = (roundId: string, instanceId: string): string => `${roundId}\u0000${instanceId}`;

  const clearRoundMemory = (roundId: string): void => {
    freeFormTargetQueueByRound.delete(roundId);
    triggerMessageByRound.delete(roundId);
    priorContextByRound.delete(roundId);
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
    const priorSeeds = priorContextByRound.get(input.roundId) ?? [];
    const triggerSeed = triggerMessageByRound.get(input.roundId);
    return [...priorSeeds, ...(triggerSeed === undefined ? [] : [triggerSeed]), ...stored];
  });

  const executeSpeakerAction = Effect.fn("RoomRoundEngine.executeSpeakerAction")(function* (
    action: PlannedSpeakerAction,
  ) {
    // Re-verify room/round/turn fencing, lease ownership, active member, and persist known thread_id
    // inside writeLock BEFORE dispatching outside the lock.
    const verified = yield* writeLock.withRoomWrite(
      action.roomId,
      Effect.gen(function* () {
        const roomCtx = yield* callbacks.loadRoomContext(action.roomId);
        if (
          roomCtx === null ||
          roomCtx.archived ||
          roomCtx.paused ||
          roomCtx.projectBinding === "legacy"
        ) {
          return false;
        }
        if (!roomCtx.activeMembers.some((member) => member.instanceId === action.instanceId)) {
          return false;
        }
        const roundRows = yield* sql<RoomRoundRow>`
          SELECT * FROM room_rounds WHERE round_id = ${action.roundId} LIMIT 1
        `.pipe(Effect.mapError(mapSqlError("verify round before speaker dispatch")));
        const round = roundRows[0];
        if (
          round === undefined ||
          round.status !== "active" ||
          round.route_generation !== action.fencingToken ||
          round.lease_owner !== leaseOwner
        ) {
          return false;
        }
        const turnRows = yield* sql<RoomRoundTurnRow>`
          SELECT * FROM room_round_turns WHERE turn_id = ${action.turnId} LIMIT 1
        `.pipe(Effect.mapError(mapSqlError("verify turn before speaker dispatch")));
        const turn = turnRows[0];
        if (
          turn === undefined ||
          turn.status !== "dispatching" ||
          turn.fencing_token !== action.fencingToken
        ) {
          return false;
        }
        if (turn.thread_id === null && callbacks.resolveSpeakerThreadId !== undefined) {
          const knownThreadId = yield* callbacks
            .resolveSpeakerThreadId({
              roomId: action.roomId,
              instanceId: action.instanceId,
            })
            .pipe(Effect.orElseSucceed(() => null));
          if (knownThreadId !== null) {
            const { nowIso: preNowIso } = yield* nowIsoWithExpiry(leaseTtlMs);
            yield* sql`
              UPDATE room_round_turns
              SET thread_id = ${knownThreadId}, updated_at = ${preNowIso}
              WHERE turn_id = ${action.turnId}
                AND status = 'dispatching'
                AND fencing_token = ${action.fencingToken}
                AND thread_id IS NULL
            `.pipe(Effect.mapError(mapSqlError("pre-persist speaker thread_id")));
          }
        }
        return true;
      }),
    );
    if (!verified) return;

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
      const failureOutcome = yield* writeLock.withRoomWrite(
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
                round.route_generation !== action.fencingToken ||
                round.lease_owner !== leaseOwner
              ) {
                return {
                  transitionedToTerminal: false,
                  siblingsToStop: [] as ReadonlyArray<{
                    readonly threadId: ThreadId;
                    readonly runId: string | null;
                  }>,
                };
              }
              const updatedTurns = yield* sql<{ readonly turn_id: string }>`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  error_json = ${encodeUnknownJson({ code: err.code, message: err.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND status = 'dispatching'
                  AND fencing_token = ${action.fencingToken}
                RETURNING turn_id
              `;
              if (updatedTurns.length === 0) {
                return {
                  transitionedToTerminal: false,
                  siblingsToStop: [] as ReadonlyArray<{
                    readonly threadId: ThreadId;
                    readonly runId: string | null;
                  }>,
                };
              }
              const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  AND lease_owner = ${leaseOwner}
                RETURNING round_id
              `;
              if (updatedRounds.length === 0) {
                return {
                  transitionedToTerminal: false,
                  siblingsToStop: [] as ReadonlyArray<{
                    readonly threadId: ThreadId;
                    readonly runId: string | null;
                  }>,
                };
              }
              const cancelledSiblings = yield* sql<{
                readonly thread_id: string | null;
                readonly run_id: string | null;
              }>`
                UPDATE room_round_turns
                SET
                  status = 'cancelled',
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND turn_id <> ${action.turnId}
                  AND status IN ('planned', 'dispatching', 'running')
                RETURNING thread_id, run_id
              `;
              const siblingsToStop = cancelledSiblings.flatMap((row) =>
                row.thread_id === null
                  ? []
                  : [{ threadId: row.thread_id as ThreadId, runId: row.run_id }],
              );
              return { transitionedToTerminal: true, siblingsToStop };
            }),
          )
          .pipe(Effect.mapError(mapSqlError("mark failed speaker dispatch"))),
      );
      if (failureOutcome.transitionedToTerminal) {
        clearRoundMemory(action.roundId);
      }
      if (
        failureOutcome.siblingsToStop.length > 0 &&
        callbacks.stopOrphanedSpeakerRun !== undefined
      ) {
        for (const sibling of failureOutcome.siblingsToStop) {
          yield* callbacks
            .stopOrphanedSpeakerRun({
              roomId: action.roomId,
              threadId: sibling.threadId,
              runId: sibling.runId,
            })
            .pipe(Effect.ignore);
        }
      }
      return;
    }

    const updateResult = yield* writeLock.withRoomWrite(
      action.roomId,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const updatedTurns = yield* sql<{ readonly turn_id: string }>`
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
              RETURNING turn_id
            `;
            if (updatedTurns.length > 0) {
              return { kind: "updated" as const };
            }
            const currentTurnRows = yield* sql<Pick<RoomRoundTurnRow, "status">>`
              SELECT status FROM room_round_turns WHERE turn_id = ${action.turnId} LIMIT 1
            `;
            const currentStatus = currentTurnRows[0]?.status;
            // Record run_id on already-settled turns so late run_terminal callbacks are attributed
            // to this turn and never fall back to hijack a subsequent turn or round.
            if (currentStatus !== undefined && dispatched.success.runId !== null) {
              yield* sql`
                UPDATE room_round_turns
                SET
                  thread_id = COALESCE(thread_id, ${dispatched.success.threadId}),
                  run_id = COALESCE(run_id, ${dispatched.success.runId}),
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND run_id IS NULL
              `;
            }
            if (currentStatus === "completed") {
              return { kind: "already_completed" as const };
            }
            return { kind: "fenced_cancelled" as const };
          }),
        )
        .pipe(Effect.mapError(mapSqlError("mark speaker turn running"))),
    );

    if (updateResult.kind === "fenced_cancelled") {
      if (callbacks.stopOrphanedSpeakerRun !== undefined) {
        yield* callbacks
          .stopOrphanedSpeakerRun({
            roomId: action.roomId,
            threadId: dispatched.success.threadId,
            runId: dispatched.success.runId,
          })
          .pipe(Effect.ignore);
      }
      return;
    }

    recordDeliveredKeys(action.roundId, action.instanceId, delta.newDeliveredKeys);
    if (updateResult.kind === "already_completed") {
      return;
    }

    // Reconcile immediately in case the speaker run reached terminal state before run_id committed.
    if (dispatched.success.runId !== null && callbacks.readRunStatus !== undefined) {
      const currentRunStatus = yield* callbacks
        .readRunStatus({
          threadId: dispatched.success.threadId,
          runId: dispatched.success.runId,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (currentRunStatus !== null && isTerminalSpeakerRunStatus(currentRunStatus)) {
        yield* Effect.suspend(() =>
          onRunTerminal({
            roomId: action.roomId,
            threadId: dispatched.success.threadId,
            runId: dispatched.success.runId,
            instanceId: action.instanceId,
            status: currentRunStatus,
          }),
        );
      }
    }
  });

  const executeModeratorAction = Effect.fn("RoomRoundEngine.executeModeratorAction")(function* (
    action: PlannedModeratorAction,
  ) {
    // Re-verify room/round/turn fencing, pause/archive state, active moderator, per-member allowedReadRoots,
    // and capture stopEpoch inside writeLock BEFORE launching an isolated session outside the lock.
    const preparedLaunch = yield* writeLock.withRoomWrite(
      action.roomId,
      Effect.gen(function* () {
        const roomCtx = yield* callbacks.loadRoomContext(action.roomId);
        if (
          roomCtx === null ||
          roomCtx.archived ||
          roomCtx.paused ||
          roomCtx.projectBinding === "legacy"
        ) {
          return { kind: "abort" as const };
        }
        const roundRows = yield* sql<RoomRoundRow>`
          SELECT * FROM room_rounds WHERE round_id = ${action.roundId} LIMIT 1
        `.pipe(Effect.mapError(mapSqlError("verify round before moderator launch")));
        const round = roundRows[0];
        if (
          round === undefined ||
          round.status !== "active" ||
          round.route_generation !== action.fencingToken ||
          round.lease_owner !== leaseOwner
        ) {
          return { kind: "abort" as const };
        }
        const turnRows = yield* sql<RoomRoundTurnRow>`
          SELECT * FROM room_round_turns WHERE turn_id = ${action.turnId} LIMIT 1
        `.pipe(Effect.mapError(mapSqlError("verify turn before moderator launch")));
        const turn = turnRows[0];
        if (
          turn === undefined ||
          turn.status !== "dispatching" ||
          turn.fencing_token !== action.fencingToken
        ) {
          return { kind: "abort" as const };
        }

        const activeMembers = sortActiveMembers(roomCtx.activeMembers);
        const moderator = activeMembers.find(
          (member) => member.instanceId === action.moderatorInstanceId,
        );
        if (moderator === undefined) {
          const { nowIso } = yield* nowIsoWithExpiry(leaseTtlMs);
          const transitioned = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`
                  UPDATE room_round_turns
                  SET status = 'cancelled', completed_at = ${nowIso}, updated_at = ${nowIso}
                  WHERE turn_id = ${action.turnId}
                    AND status = 'dispatching'
                    AND fencing_token = ${action.fencingToken}
                `;
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                    AND lease_owner = ${leaseOwner}
                  RETURNING round_id
                `;
                return updatedRounds.length > 0;
              }),
            )
            .pipe(Effect.mapError(mapSqlError("cancel round with missing moderator")));
          return { kind: "moderator_missing" as const, transitioned };
        }

        const moderatorAllowedRoots = getMemberAllowedReadRoots(moderator, roomCtx);
        const policy: IsolatedReadOnlyPolicy =
          action.isolationMode === "read_only_scoped" && moderatorAllowedRoots.length > 0
            ? {
                mode: "read_only_scoped",
                mcpAllowed: false,
                allowedReadRoots: [...moderatorAllowedRoots],
              }
            : {
                mode: "reply_only",
                mcpAllowed: false,
                allowedReadRoots: [],
              };

        const expectedStopEpoch =
          isolatedSessions.getRoomStopEpoch === undefined
            ? undefined
            : yield* isolatedSessions.getRoomStopEpoch(action.roomId);

        return {
          kind: "launch" as const,
          roomName: roomCtx.roomName,
          activeMembers,
          moderator,
          policy,
          mountedReadRoots: [...moderatorAllowedRoots],
          expectedStopEpoch,
        };
      }),
    );

    if (preparedLaunch.kind === "abort") {
      return;
    }
    if (preparedLaunch.kind === "moderator_missing") {
      if (preparedLaunch.transitioned) {
        clearRoundMemory(action.roundId);
      }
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
      roomName: preparedLaunch.roomName,
      roundId: action.roundId,
      budgetState: action.budgetState,
      turnsUsed: action.turnsUsed,
      maxTurns: action.maxTurns,
      activeMembers: preparedLaunch.activeMembers,
      contextText: delta.text,
    });

    const isolatedResult = yield* isolatedSessions
      .runIsolatedTurn({
        roomId: action.roomId,
        roundId: action.roundId,
        turnId: action.turnId,
        attemptKey: action.attemptKey,
        instanceId: action.moderatorInstanceId,
        modelSelection: preparedLaunch.moderator.modelSelection,
        prompt,
        policy: preparedLaunch.policy,
        mountedReadRoots: preparedLaunch.mountedReadRoots,
        ...(preparedLaunch.expectedStopEpoch === undefined
          ? {}
          : { expectedStopEpoch: preparedLaunch.expectedStopEpoch }),
      })
      .pipe(Effect.result);

    if (isolatedResult._tag === "Failure") {
      const err = isolatedResult.failure;
      const isInterrupted = err._tag === "IsolatedSessionInterruptedError";
      const targetTurnStatus = isInterrupted ? "cancelled" : "failed";
      const targetRoundStatus = isInterrupted ? "cancelled" : "failed";
      const stopReason = isInterrupted
        ? "moderator_turn_interrupted"
        : err._tag === "IsolatedSessionUnsupportedDriverError"
          ? "unsupported_moderator_driver"
          : err._tag === "IsolatedSessionPolicyError"
            ? "invalid_moderator_isolation_policy"
            : "moderator_turn_failed";
      const { nowIso } = yield* nowIsoWithExpiry(leaseTtlMs);
      const transitionedToTerminal = yield* writeLock.withRoomWrite(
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
                return false;
              }
              const updatedTurns = yield* sql<{ readonly turn_id: string }>`
                UPDATE room_round_turns
                SET
                  status = ${targetTurnStatus},
                  error_json = ${encodeUnknownJson({ tag: err._tag, message: err.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND status = 'dispatching'
                  AND fencing_token = ${action.fencingToken}
                RETURNING turn_id
              `;
              if (updatedTurns.length === 0) return false;
              const updatedRounds = yield* sql<{ readonly round_id: string }>`
                UPDATE room_rounds
                SET
                  status = ${targetRoundStatus},
                  stop_reason = ${stopReason},
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  updated_at = ${nowIso},
                  ended_at = ${nowIso}
                WHERE round_id = ${action.roundId}
                  AND status = 'active'
                  AND route_generation = ${action.fencingToken}
                  AND lease_owner = ${leaseOwner}
                RETURNING round_id
              `;
              return updatedRounds.length > 0;
            }),
          )
          .pipe(Effect.mapError(mapSqlError("record failed moderator turn"))),
      );
      if (transitionedToTerminal) {
        clearRoundMemory(action.roundId);
      }
      return;
    }

    const parsedDecision = yield* parseModeratorDecision(isolatedResult.success.text).pipe(
      Effect.result,
    );

    const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);
    let nextSpeakerActions: Array<PlannedSpeakerAction> = [];
    let moderatorOutcome: {
      readonly kind: "conclude" | "needs_user";
      readonly text: string;
    } | null = null;
    let appliedDecision = false;
    let transitionedToTerminal = false;

    yield* writeLock.withRoomWrite(
      action.roomId,
      sql
        .withTransaction(
          Effect.gen(function* () {
            const latestCtx = yield* callbacks.loadRoomContext(action.roomId);
            if (
              latestCtx === null ||
              latestCtx.archived ||
              latestCtx.paused ||
              latestCtx.projectBinding === "legacy"
            ) {
              return;
            }
            const currentActiveIds = new Set(
              latestCtx.activeMembers.map((member) => member.instanceId),
            );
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
              const updatedTurns = yield* sql<{ readonly turn_id: string }>`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  provider_session_id = ${isolatedResult.success.providerSessionId},
                  provider_turn_id = ${isolatedResult.success.providerTurnId},
                  error_json = ${encodeUnknownJson({ code: parsedDecision.failure.code, message: parsedDecision.failure.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND status = 'dispatching'
                  AND fencing_token = ${action.fencingToken}
                RETURNING turn_id
              `;
              if (updatedTurns.length === 0) return;
              const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  AND lease_owner = ${leaseOwner}
                RETURNING round_id
              `;
              transitionedToTerminal = updatedRounds.length > 0;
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
                (parsedDecision.success.kind === "next_speaker" ||
                  parsedDecision.success.kind === "next_speakers") &&
                (round.budget_state === "moderator_final_decision" ||
                  round.turns_used >= round.max_turns)
                  ? "moderator_final_decision_rejected_next_speaker"
                  : "invalid_moderator_speaker";
              const updatedTurns = yield* sql<{ readonly turn_id: string }>`
                UPDATE room_round_turns
                SET
                  status = 'failed',
                  provider_session_id = ${isolatedResult.success.providerSessionId},
                  provider_turn_id = ${isolatedResult.success.providerTurnId},
                  error_json = ${encodeUnknownJson({ code: validated.failure.code, message: validated.failure.message })},
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${action.turnId}
                  AND status = 'dispatching'
                  AND fencing_token = ${action.fencingToken}
                RETURNING turn_id
              `;
              if (updatedTurns.length === 0) return;
              const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  AND lease_owner = ${leaseOwner}
                RETURNING round_id
              `;
              transitionedToTerminal = updatedRounds.length > 0;
              return;
            }

            const decision = validated.success;
            const updatedTurns = yield* sql<{ readonly turn_id: string }>`
              UPDATE room_round_turns
              SET
                status = 'completed',
                provider_session_id = ${isolatedResult.success.providerSessionId},
                provider_turn_id = ${isolatedResult.success.providerTurnId},
                completed_at = ${nowIso},
                updated_at = ${nowIso}
              WHERE turn_id = ${action.turnId}
                AND status = 'dispatching'
                AND fencing_token = ${action.fencingToken}
              RETURNING turn_id
            `;
            if (updatedTurns.length === 0) return;

            if (decision.kind === "conclude") {
              const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  AND lease_owner = ${leaseOwner}
                RETURNING round_id
              `;
              if (updatedRounds.length > 0) {
                appliedDecision = true;
                transitionedToTerminal = true;
                moderatorOutcome = { kind: "conclude", text: decision.summary };
              }
              return;
            }

            if (decision.kind === "needs_user") {
              const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  AND lease_owner = ${leaseOwner}
                RETURNING round_id
              `;
              if (updatedRounds.length > 0) {
                appliedDecision = true;
                moderatorOutcome = { kind: "needs_user", text: decision.question };
              }
              return;
            }

            // decision.kind === "next_speaker" | "next_speakers"
            const updatedRounds = yield* sql<{ readonly round_id: string }>`
              UPDATE room_rounds
              SET
                lease_expires_at = ${leaseExpiresAt},
                heartbeat_at = ${nowIso},
                updated_at = ${nowIso}
              WHERE round_id = ${action.roundId}
                AND status = 'active'
                AND route_generation = ${action.fencingToken}
                AND lease_owner = ${leaseOwner}
              RETURNING round_id
            `;
            if (updatedRounds.length === 0) return;
            const targets =
              decision.kind === "next_speaker"
                ? [{ instanceId: decision.instanceId, instruction: decision.instruction }]
                : decision.speakers;
            const plannedBatch: Array<PlannedSpeakerAction> = [];
            for (let idx = 0; idx < targets.length; idx += 1) {
              const target = targets[idx]!;
              const speakerTurn = yield* insertTurnRow({
                roundId: action.roundId,
                roomId: action.roomId,
                ordinal: round.turns_used + idx,
                role: "speaker",
                instanceId: target.instanceId,
                isolationMode: null,
                fencingToken: round.route_generation,
                instruction: target.instruction ?? null,
                nowIso,
              });
              plannedBatch.push({
                kind: "dispatch_speaker",
                roomId: action.roomId,
                roundId: action.roundId,
                turnId: speakerTurn.turnId,
                attemptKey: speakerTurn.attemptKey,
                instanceId: target.instanceId,
                fencingToken: round.route_generation,
                triggerUtteranceNumber: round.trigger_utterance_number,
                roundCreatedAt: round.created_at,
                instruction: target.instruction ?? null,
              });
            }
            appliedDecision = true;
            nextSpeakerActions = plannedBatch;
          }),
        )
        .pipe(Effect.mapError(mapSqlError("apply moderator decision"))),
    );

    if (appliedDecision) {
      recordDeliveredKeys(action.roundId, action.moderatorInstanceId, delta.newDeliveredKeys);
    }
    if (transitionedToTerminal) {
      clearRoundMemory(action.roundId);
    }

    if (moderatorOutcome !== null) {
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

    if (nextSpeakerActions.length === 1) {
      yield* executeSpeakerAction(nextSpeakerActions[0]!);
    } else if (nextSpeakerActions.length > 1) {
      yield* Effect.forEach(nextSpeakerActions, executeSpeakerAction, {
        concurrency: "unbounded",
      });
    }
  });

  const runPostCommitAction = (action: PostCommitAction) => {
    switch (action.kind) {
      case "none":
        return Effect.void;
      case "dispatch_speaker":
        return executeSpeakerAction(action);
      case "dispatch_speakers":
        return Effect.forEach(action.dispatches, executeSpeakerAction, {
          concurrency: "unbounded",
        }).pipe(Effect.asVoid);
      case "run_moderator":
        return executeModeratorAction(action);
    }
  };

  /**
   * Plans and inserts the round + initial turn rows inside the caller's existing `writeLock`
   * and SQLite transaction. Pure DB state only; does not mutate in-memory maps or dispatch runs.
   */
  const planRoundInTransaction: RoomRoundEngineShape["planRoundInTransaction"] = Effect.fn(
    "RoomRoundEngine.planRoundInTransaction",
  )(function* (input) {
    const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);
    const roundId = `rnd:${yield* random.uuidV4()}`;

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
    if (roomCtx.paused) {
      return yield* new RoomRoundError({
        code: "invalid_request",
        message: `Room '${input.roomId}' is paused/stopped.`,
      });
    }
    if (roomCtx.projectBinding === "legacy") {
      return yield* new RoomRoundError({
        code: "invalid_request",
        message: "This room is not bound to a project yet. Bind it to a project before continuing.",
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
    let moderatorMember: RoundActiveMember | undefined;
    if (engineMode === "moderated") {
      moderatorMember =
        moderatorInstanceId === null
          ? undefined
          : activeMembers.find((member) => member.instanceId === moderatorInstanceId);
      if (moderatorInstanceId === null || moderatorMember === undefined) {
        return yield* new RoomRoundError({
          code: "invalid_request",
          message: `Moderated room '${input.roomId}' requires an active moderatorInstanceId.`,
        });
      }
    }

    let postCommitAction: PostCommitAction = { kind: "none" };
    let initialFreeFormTargets: ReadonlyArray<RoomMemberInstanceId> | null = null;
    let retiredRoundId: string | null = null;
    const priorContextMessages: Array<RoundContextMessage> = [];

    const existing = yield* sql<RoomRoundRow>`
      SELECT * FROM room_rounds
      WHERE room_id = ${input.roomId} AND status IN ('active', 'needs_user')
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("read existing active room round")));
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
        `.pipe(Effect.mapError(mapSqlError("retire needs_user round")));
        retiredRoundId = prior.round_id;
        if (prior.pending_question !== null && prior.pending_question.trim().length > 0) {
          priorContextMessages.push({
            messageId: `prior-needs-user-question:${prior.round_id}`,
            authorName: "Moderator (prior pending question)",
            text: prior.pending_question.trim(),
          });
        }
      } else {
        return yield* new RoomRoundError({
          code: "conflict",
          message: `Room '${input.roomId}' already has an open round (${prior.round_id}, status=${prior.status}).`,
        });
      }
    }

    const triggerMessage: RoundContextMessage = {
      messageId: input.triggerMessageId,
      utteranceNumber: input.triggerUtteranceNumber,
      authorName: input.triggerAuthorName,
      text: input.triggerText,
    };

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
      `.pipe(Effect.mapError(mapSqlError("insert empty-member room round")));
      return {
        roundId,
        retiredRoundId,
        postCommitAction,
        initialFreeFormTargets,
        triggerMessage,
        priorContextMessages,
      } satisfies PlannedRoundStart;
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
    `.pipe(Effect.mapError(mapSqlError("insert active room round")));

    if (engineMode === "moderated") {
      const moderatorAllowedRoots = getMemberAllowedReadRoots(moderatorMember, roomCtx);
      const isolationMode: "reply_only" | "read_only_scoped" =
        input.moderatorIsolationMode === "read_only_scoped" && moderatorAllowedRoots.length > 0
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
    } else if (engineMode === "free_form") {
      const activeIds = new Set(activeMembers.map((m) => m.instanceId));
      const mentionedValid = (input.mentionedInstanceIds ?? []).filter((id) => activeIds.has(id));
      const targets =
        mentionedValid.length > 0
          ? [...new Set(mentionedValid)]
          : activeMembers.map((m) => m.instanceId);
      initialFreeFormTargets = targets;
      const batch = targets.slice(0, maxTurnsPerRound);
      const dispatches: Array<PlannedSpeakerAction> = [];
      for (let idx = 0; idx < batch.length; idx += 1) {
        const targetId = batch[idx]!;
        const turn = yield* insertTurnRow({
          roundId,
          roomId: input.roomId,
          ordinal: idx,
          role: "speaker",
          instanceId: targetId,
          isolationMode: null,
          fencingToken,
          instruction: null,
          nowIso,
        });
        dispatches.push({
          kind: "dispatch_speaker",
          roomId: input.roomId,
          roundId,
          turnId: turn.turnId,
          attemptKey: turn.attemptKey,
          instanceId: targetId,
          fencingToken,
          triggerUtteranceNumber: input.triggerUtteranceNumber,
          roundCreatedAt: nowIso,
          instruction: null,
        });
      }
      postCommitAction =
        dispatches.length === 1
          ? dispatches[0]!
          : { kind: "dispatch_speakers", roomId: input.roomId, roundId, dispatches };
    } else {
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
    }

    return {
      roundId,
      retiredRoundId,
      postCommitAction,
      initialFreeFormTargets,
      triggerMessage,
      priorContextMessages,
    } satisfies PlannedRoundStart;
  });

  const executePlannedAction: RoomRoundEngineShape["executePlannedAction"] = Effect.fn(
    "RoomRoundEngine.executePlannedAction",
  )(function* (planned) {
    if (planned.retiredRoundId !== null) {
      clearRoundMemory(planned.retiredRoundId);
    }
    triggerMessageByRound.set(planned.roundId, planned.triggerMessage);
    if (planned.priorContextMessages.length > 0) {
      priorContextByRound.set(planned.roundId, planned.priorContextMessages);
    }
    if (planned.initialFreeFormTargets !== null) {
      freeFormTargetQueueByRound.set(planned.roundId, planned.initialFreeFormTargets);
    }

    yield* runPostCommitAction(planned.postCommitAction);

    const snapshot = yield* readRoomRoundById(sql, planned.roundId).pipe(
      Effect.mapError(mapSqlError("read started round")),
    );
    if (snapshot === null) {
      return yield* new RoomRoundError({
        code: "not_found",
        message: `Round '${planned.roundId}' disappeared after start.`,
      });
    }
    return snapshot;
  });

  const startRound: RoomRoundEngineShape["startRound"] = Effect.fn("RoomRoundEngine.startRound")(
    function* (input) {
      const planned = yield* writeLock.withRoomWrite(
        input.roomId,
        sql
          .withTransaction(planRoundInTransaction(input))
          .pipe(
            Effect.mapError((err) =>
              isRoomRoundError(err) ? err : mapSqlError("start room round")(err),
            ),
          ),
      );
      return yield* executePlannedAction(planned);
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
        let postCommitAction: PostCommitAction = { kind: "none" };
        let matchedRoundId: string | null = null;
        let shouldClearMemory = false;
        let siblingsToStop: ReadonlyArray<{
          readonly threadId: ThreadId;
          readonly runId: string | null;
        }> = [];

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const roomCtx = yield* callbacks.loadRoomContext(input.roomId);
              const activeMembers = sortActiveMembers(roomCtx?.activeMembers ?? []);

              let turn: RoomRoundTurnRow | undefined;
              if (input.runId !== null) {
                // Check global ownership of run_id first (across all statuses) so stale or duplicate
                // run_terminal callbacks for an already-settled run never fall back to hijack a new turn.
                const anyTurnForRun = yield* sql<RoomRoundTurnRow>`
                  SELECT * FROM room_round_turns
                  WHERE room_id = ${input.roomId}
                    AND run_id = ${input.runId}
                  LIMIT 1
                `;
                const existingForRun = anyTurnForRun[0];
                if (existingForRun !== undefined) {
                  if (
                    existingForRun.role !== "speaker" ||
                    (existingForRun.status !== "dispatching" && existingForRun.status !== "running")
                  ) {
                    return;
                  }
                  turn = existingForRun;
                }
              }
              if (turn === undefined) {
                const byThreadNullRun = yield* sql<RoomRoundTurnRow>`
                  SELECT * FROM room_round_turns
                  WHERE room_id = ${input.roomId}
                    AND thread_id = ${input.threadId}
                    AND run_id IS NULL
                    AND role = 'speaker'
                    AND status IN ('dispatching', 'running')
                  ORDER BY created_at DESC
                  LIMIT 1
                `;
                turn = byThreadNullRun[0];
              }
              if (turn === undefined && input.runId === null) {
                const byThreadAny = yield* sql<RoomRoundTurnRow>`
                  SELECT * FROM room_round_turns
                  WHERE room_id = ${input.roomId}
                    AND thread_id = ${input.threadId}
                    AND role = 'speaker'
                    AND status IN ('dispatching', 'running')
                  ORDER BY created_at DESC
                  LIMIT 1
                `;
                turn = byThreadAny[0];
              }
              if (turn === undefined) {
                let candidateInstanceId: string | undefined = input.instanceId;
                if (candidateInstanceId === undefined) {
                  const bindingRows = yield* sql<{ readonly instance_id: string }>`
                    SELECT instance_id FROM room_instance_threads
                    WHERE room_id = ${input.roomId} AND thread_id = ${input.threadId}
                    LIMIT 1
                  `.pipe(Effect.orElseSucceed(() => []));
                  candidateInstanceId = bindingRows[0]?.instance_id;
                }
                if (candidateInstanceId !== undefined) {
                  const byDispatchingInstance = yield* sql<RoomRoundTurnRow>`
                    SELECT * FROM room_round_turns
                    WHERE room_id = ${input.roomId}
                      AND instance_id = ${candidateInstanceId}
                      AND thread_id IS NULL
                      AND run_id IS NULL
                      AND role = 'speaker'
                      AND status = 'dispatching'
                    ORDER BY created_at DESC
                    LIMIT 1
                  `;
                  turn = byDispatchingInstance[0];
                }
              }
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
                  SET
                    status = 'failed',
                    thread_id = COALESCE(thread_id, ${input.threadId}),
                    run_id = COALESCE(run_id, ${input.runId}),
                    completed_at = ${nowIso},
                    updated_at = ${nowIso}
                  WHERE turn_id = ${turn.turn_id}
                `;
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  RETURNING round_id
                `;
                if (updatedRounds.length > 0) {
                  shouldClearMemory = true;
                  const cancelledSiblings = yield* sql<{
                    readonly thread_id: string | null;
                    readonly run_id: string | null;
                  }>`
                    UPDATE room_round_turns
                    SET
                      status = 'cancelled',
                      completed_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND turn_id <> ${turn.turn_id}
                      AND status IN ('planned', 'dispatching', 'running')
                    RETURNING thread_id, run_id
                  `;
                  siblingsToStop = cancelledSiblings.flatMap((row) =>
                    row.thread_id === null
                      ? []
                      : [{ threadId: row.thread_id as ThreadId, runId: row.run_id }],
                  );
                }
                return;
              }

              if (
                terminalStatus === "interrupted" ||
                terminalStatus === "cancelled" ||
                terminalStatus === "rolled_back"
              ) {
                yield* sql`
                  UPDATE room_round_turns
                  SET
                    status = 'cancelled',
                    thread_id = COALESCE(thread_id, ${input.threadId}),
                    run_id = COALESCE(run_id, ${input.runId}),
                    completed_at = ${nowIso},
                    updated_at = ${nowIso}
                  WHERE turn_id = ${turn.turn_id}
                `;
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  RETURNING round_id
                `;
                if (updatedRounds.length > 0) {
                  shouldClearMemory = true;
                  const cancelledSiblings = yield* sql<{
                    readonly thread_id: string | null;
                    readonly run_id: string | null;
                  }>`
                    UPDATE room_round_turns
                    SET
                      status = 'cancelled',
                      completed_at = ${nowIso},
                      updated_at = ${nowIso}
                    WHERE round_id = ${round.round_id}
                      AND turn_id <> ${turn.turn_id}
                      AND status IN ('planned', 'dispatching', 'running')
                    RETURNING thread_id, run_id
                  `;
                  siblingsToStop = cancelledSiblings.flatMap((row) =>
                    row.thread_id === null
                      ? []
                      : [{ threadId: row.thread_id as ThreadId, runId: row.run_id }],
                  );
                }
                return;
              }

              // Completed speaker turn: mark turn completed and advance state machine.
              yield* sql`
                UPDATE room_round_turns
                SET
                  status = 'completed',
                  thread_id = COALESCE(thread_id, ${input.threadId}),
                  run_id = COALESCE(run_id, ${input.runId}),
                  completed_at = ${nowIso},
                  updated_at = ${nowIso}
                WHERE turn_id = ${turn.turn_id}
              `;
              const nextTurnsUsed = Math.min(round.max_turns, round.turns_used + 1);

              // Do not advance or dispatch new turns if the room was paused, archived, or legacy.
              if (
                roomCtx === null ||
                roomCtx.archived ||
                roomCtx.paused ||
                roomCtx.projectBinding === "legacy"
              ) {
                const stopReason =
                  roomCtx?.projectBinding === "legacy"
                    ? "room_legacy"
                    : roomCtx === null || roomCtx.archived
                      ? "room_archived"
                      : "room_stopped";
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
                  UPDATE room_rounds
                  SET
                    turns_used = ${nextTurnsUsed},
                    status = 'cancelled',
                    stop_reason = ${stopReason},
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    heartbeat_at = NULL,
                    updated_at = ${nowIso},
                    ended_at = ${nowIso}
                  WHERE round_id = ${round.round_id}
                    AND status = 'active'
                    AND route_generation = ${round.route_generation}
                  RETURNING round_id
                `;
                shouldClearMemory = updatedRounds.length > 0;
                return;
              }

              // Wait for sibling parallel speaker turns in the same wave before advancing the round.
              const inFlightSiblings = yield* sql<{ readonly count: number }>`
                SELECT COUNT(*) AS count
                FROM room_round_turns
                WHERE round_id = ${round.round_id}
                  AND role = 'speaker'
                  AND status IN ('dispatching', 'running')
              `;
              if (Number(inFlightSiblings[0]?.count ?? 0) > 0) {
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
                return;
              }

              if (round.engine_mode === "moderated") {
                const moderatorId =
                  round.moderator_instance_id === null
                    ? null
                    : RoomMemberInstanceId.make(round.moderator_instance_id);
                const moderatorMember =
                  moderatorId === null
                    ? undefined
                    : activeMembers.find((member) => member.instanceId === moderatorId);
                if (moderatorId === null || moderatorMember === undefined) {
                  const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                      AND status = 'active'
                      AND route_generation = ${round.route_generation}
                    RETURNING round_id
                  `;
                  shouldClearMemory = updatedRounds.length > 0;
                  return;
                }

                // Preserve prior moderator turn's isolation_mode intersected with moderator's own folder access.
                const priorModTurns = yield* sql<Pick<RoomRoundTurnRow, "isolation_mode">>`
                  SELECT isolation_mode FROM room_round_turns
                  WHERE round_id = ${round.round_id}
                    AND role IN ('moderator_decision', 'moderator_final_decision')
                  ORDER BY created_at DESC
                  LIMIT 1
                `;
                const moderatorAllowedRoots = getMemberAllowedReadRoots(moderatorMember, roomCtx);
                const isolationMode: "reply_only" | "read_only_scoped" =
                  priorModTurns[0]?.isolation_mode === "read_only_scoped" &&
                  moderatorAllowedRoots.length > 0
                    ? "read_only_scoped"
                    : "reply_only";

                const isFinalDecision = nextTurnsUsed >= round.max_turns;
                const nextBudgetState: RoomRoundBudgetState = isFinalDecision
                  ? "moderator_final_decision"
                  : "active";
                const nextRole: "moderator_decision" | "moderator_final_decision" = isFinalDecision
                  ? "moderator_final_decision"
                  : "moderator_decision";

                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  RETURNING round_id
                `;
                if (updatedRounds.length === 0) return;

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
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  RETURNING round_id
                `;
                shouldClearMemory = updatedRounds.length > 0;
                return;
              }

              if (round.engine_mode === "round_robin") {
                if (activeMembers.length === 0) {
                  const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                      AND status = 'active'
                      AND route_generation = ${round.route_generation}
                    RETURNING round_id
                  `;
                  shouldClearMemory = updatedRounds.length > 0;
                  return;
                }
                const nextMember = activeMembers[nextTurnsUsed % activeMembers.length]!;
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  RETURNING round_id
                `;
                if (updatedRounds.length === 0) return;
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
                const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                  RETURNING round_id
                `;
                shouldClearMemory = updatedRounds.length > 0;
                return;
              }

              const updatedRounds = yield* sql<{ readonly round_id: string }>`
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
                RETURNING round_id
              `;
              if (updatedRounds.length === 0) return;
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

        if (shouldClearMemory && matchedRoundId !== null) {
          clearRoundMemory(matchedRoundId);
        }
        return { matchedRoundId, postCommitAction, siblingsToStop };
      }),
    );

    if (transition.matchedRoundId === null) {
      return { handled: false, round: null };
    }

    if (transition.siblingsToStop.length > 0 && callbacks.stopOrphanedSpeakerRun !== undefined) {
      for (const sibling of transition.siblingsToStop) {
        yield* callbacks
          .stopOrphanedSpeakerRun({
            roomId: input.roomId,
            threadId: sibling.threadId,
            runId: sibling.runId,
          })
          .pipe(Effect.ignore);
      }
    }

    yield* runPostCommitAction(transition.postCommitAction);
    const updatedRound = yield* readRoomRoundById(sql, transition.matchedRoundId).pipe(
      Effect.mapError(mapSqlError("read round after run terminal")),
    );
    return { handled: true, round: updatedRound };
  });

  /**
   * Synchronous SQLite-only recovery phase: resolves leases, reconciles in-flight completed
   * speaker turns, cancels zero-turn active rounds (GE-01), and plans deferred moderator/speaker
   * actions to be run asynchronously AFTER the domain-event stream subscription is live.
   */
  const recoverPendingRoundsDb: RoomRoundEngineShape["recoverPendingRoundsDb"] = Effect.fn(
    "RoomRoundEngine.recoverPendingRoundsDb",
  )(function* (recoverOptions) {
    const activeRows = yield* sql<RoomRoundRow>`
      SELECT * FROM room_rounds
      WHERE status = 'active'
      ORDER BY created_at ASC
    `.pipe(Effect.mapError(mapSqlError("list active rounds for recovery")));

    const cancelledZeroTurnRounds: Array<string> = [];
    const recoveredFinalDecisionRounds: Array<string> = [];
    const recoveredActiveRounds: Array<string> = [];
    const cancelledStaleRounds: Array<string> = [];
    const deferredActions: Array<PostCommitAction> = [];

    for (const candidate of activeRows) {
      const roomId = candidate.room_id as RoomId;
      const { nowIso, leaseExpiresAt } = yield* nowIsoWithExpiry(leaseTtlMs);

      yield* writeLock
        .withRoomWrite(
          roomId,
          Effect.gen(function* () {
            const roomCtx = yield* callbacks.loadRoomContext(roomId);
            const activeMembers = sortActiveMembers(roomCtx?.activeMembers ?? []);

            const currentRoundRows = yield* sql<RoomRoundRow>`
              SELECT * FROM room_rounds WHERE round_id = ${candidate.round_id} LIMIT 1
            `.pipe(Effect.mapError(mapSqlError("reload round for recovery")));
            const round = currentRoundRows[0];
            if (round === undefined || round.status !== "active") return;

            if (roomCtx?.projectBinding === "legacy") {
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    const nextFencing = round.route_generation + 1;
                    yield* sql`
                      UPDATE room_rounds
                      SET
                        status = 'cancelled',
                        stop_reason = 'room_legacy',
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
                .pipe(Effect.mapError(mapSqlError("cancel legacy room round on recovery")));
              clearRoundMemory(round.round_id);
              cancelledStaleRounds.push(round.round_id);
              return;
            }

            // Respect unexpired leases held by another live worker unless running cold startup recovery.
            if (
              recoverOptions?.coldStartup !== true &&
              round.lease_owner !== null &&
              round.lease_owner !== leaseOwner &&
              round.lease_expires_at !== null &&
              round.lease_expires_at > nowIso
            ) {
              return;
            }

            // Inspect unfinished speaker turns and already-completed speaker turns BEFORE GE-01
            // so a `maxTurnsPerRound = 1` first speaker that completed before crash advances to
            // `moderator_final_decision` instead of being misclassified as zero-turn.
            const unfinishedTurns = yield* sql<RoomRoundTurnRow>`
              SELECT * FROM room_round_turns
              WHERE round_id = ${round.round_id}
                AND status IN ('planned', 'dispatching', 'running')
              ORDER BY ordinal ASC, attempt ASC
            `.pipe(Effect.mapError(mapSqlError("read unfinished turns for recovery")));

            const completedSpeakerCountRows = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) AS cnt
              FROM room_round_turns
              WHERE round_id = ${round.round_id}
                AND role = 'speaker'
                AND status = 'completed'
            `.pipe(Effect.mapError(mapSqlError("count completed speaker turns for recovery")));

            const completedInFlightSpeakerTurnIds: Array<string> = [];
            const unsettledSpeakers: Array<RoomRoundTurnRow> = [];
            const unfinishedSpeakers = unfinishedTurns.filter((t) => t.role === "speaker");
            for (const speakerTurn of unfinishedSpeakers) {
              if (
                speakerTurn.thread_id !== null &&
                speakerTurn.run_id !== null &&
                callbacks.readRunStatus !== undefined
              ) {
                const runStatus = yield* callbacks
                  .readRunStatus({
                    threadId: speakerTurn.thread_id as ThreadId,
                    runId: speakerTurn.run_id,
                  })
                  .pipe(Effect.orElseSucceed(() => null));
                if (runStatus === "completed") {
                  completedInFlightSpeakerTurnIds.push(speakerTurn.turn_id);
                  continue;
                }
              }
              unsettledSpeakers.push(speakerTurn);
            }

            const preTransactionCompletedTurns = Math.min(
              round.max_turns,
              Math.max(round.turns_used, completedSpeakerCountRows[0]?.cnt ?? 0) +
                completedInFlightSpeakerTurnIds.length,
            );

            // GE-01: Any active round across all modes with 0 completed speaker turns is cancelled.
            if (preTransactionCompletedTurns === 0) {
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

            let postCommitAction: PostCommitAction = { kind: "none" };
            let clearedRound = false;

            yield* sql
              .withTransaction(
                Effect.gen(function* () {
                  const nextFencing = round.route_generation + 1;
                  const effectiveTurnsUsed = preTransactionCompletedTurns;
                  let effectiveBudgetState = round.budget_state;

                  for (const completedTurnId of completedInFlightSpeakerTurnIds) {
                    yield* sql`
                      UPDATE room_round_turns
                      SET status = 'completed', completed_at = ${nowIso}, updated_at = ${nowIso}
                      WHERE turn_id = ${completedTurnId}
                    `;
                  }
                  if (round.engine_mode === "moderated" && effectiveTurnsUsed >= round.max_turns) {
                    effectiveBudgetState = "moderator_final_decision";
                  }

                  const resolveRecoveredModeratorIsolation = (moderatorMember: RoundActiveMember) =>
                    sql<Pick<RoomRoundTurnRow, "isolation_mode">>`
                      SELECT isolation_mode FROM room_round_turns
                      WHERE round_id = ${round.round_id}
                        AND role IN ('moderator_decision', 'moderator_final_decision')
                      ORDER BY created_at DESC
                      LIMIT 1
                    `.pipe(
                      Effect.map((priorModTurns) => {
                        const allowedRoots = getMemberAllowedReadRoots(moderatorMember, roomCtx);
                        return priorModTurns[0]?.isolation_mode === "read_only_scoped" &&
                          allowedRoots.length > 0
                          ? ("read_only_scoped" as const)
                          : ("reply_only" as const);
                      }),
                    );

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
                    const moderatorMember =
                      moderatorId === null
                        ? undefined
                        : activeMembers.find((member) => member.instanceId === moderatorId);
                    if (
                      roomCtx === null ||
                      roomCtx.archived ||
                      roomCtx.paused ||
                      roomCtx.projectBinding === "legacy" ||
                      moderatorId === null ||
                      moderatorMember === undefined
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
                      clearedRound = true;
                      return;
                    }

                    const isolationMode =
                      yield* resolveRecoveredModeratorIsolation(moderatorMember);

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
                  const hasUnsettledSpeaker = unsettledSpeakers.length > 0;
                  const moderatorId =
                    round.moderator_instance_id === null
                      ? null
                      : RoomMemberInstanceId.make(round.moderator_instance_id);
                  const moderatorMember =
                    moderatorId === null
                      ? undefined
                      : activeMembers.find((m) => m.instanceId === moderatorId);
                  if (
                    !hasUnsettledSpeaker &&
                    round.engine_mode === "moderated" &&
                    roomCtx !== null &&
                    !roomCtx.archived &&
                    !roomCtx.paused &&
                    roomCtx.projectBinding !== "legacy" &&
                    moderatorId !== null &&
                    moderatorMember !== undefined
                  ) {
                    const isolationMode =
                      yield* resolveRecoveredModeratorIsolation(moderatorMember);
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
                      isolationMode,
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
                      isolationMode,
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
                  clearedRound = true;
                }),
              )
              .pipe(Effect.mapError(mapSqlError("recover pending round")));

            if (clearedRound) {
              clearRoundMemory(round.round_id);
            }
            if (postCommitAction.kind !== "none") {
              deferredActions.push(postCommitAction);
            }
          }),
        )
        .pipe(
          Effect.catch((err) =>
            Effect.logWarning("RoomRoundEngine failed to recover pending round for room", {
              roomId,
              roundId: candidate.round_id,
              message: err.message,
            }),
          ),
        );
    }

    return {
      summary: {
        cancelledZeroTurnRounds,
        recoveredFinalDecisionRounds,
        recoveredActiveRounds,
        cancelledStaleRounds,
      },
      deferredActions,
    } satisfies RecoverPendingRoundsPlan;
  });

  const executeDeferredRecoveryActions: RoomRoundEngineShape["executeDeferredRecoveryActions"] =
    Effect.fn("RoomRoundEngine.executeDeferredRecoveryActions")(function* (actions) {
      for (const action of actions) {
        if (action.kind === "none") continue;
        yield* runPostCommitAction(action).pipe(
          Effect.catch((err) =>
            Effect.logWarning("RoomRoundEngine deferred recovery action failed", {
              roomId: action.roomId,
              roundId: action.roundId,
              actionKind: action.kind,
              message: err.message,
            }),
          ),
        );
      }
    });

  const recoverPendingRounds: RoomRoundEngineShape["recoverPendingRounds"] = Effect.fn(
    "RoomRoundEngine.recoverPendingRounds",
  )(function* () {
    const plan = yield* recoverPendingRoundsDb({ coldStartup: true });
    yield* executeDeferredRecoveryActions(plan.deferredActions);
    return plan.summary;
  });

  const getActiveRound: RoomRoundEngineShape["getActiveRound"] = (roomId) =>
    readActiveRoomRound(sql, roomId).pipe(Effect.mapError(mapSqlError("read active room round")));

  const listRounds: RoomRoundEngineShape["listRounds"] = (roomId, limit) =>
    listRoomRounds(sql, roomId, limit).pipe(Effect.mapError(mapSqlError("list room rounds")));

  return {
    planRoundInTransaction,
    executePlannedAction,
    startRound,
    onRunTerminal,
    recoverPendingRoundsDb,
    executeDeferredRecoveryActions,
    recoverPendingRounds,
    getActiveRound,
    listRounds,
  } satisfies RoomRoundEngineShape;
});
