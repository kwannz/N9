// 职责：房间任务账本与 Needs-you 决策卡的纯状态机、CAS 校验、租约判定、规范化请求指纹与参数校验函数。
// 边界：纯函数，不访问数据库、时钟或锁；调用方传入当前状态、请求参数与时间戳。
// 不变量：冲突与参数错误均返回带 howToFix 的 RoomTaskLedgerError；租约未过期时禁止非持租 Bot 覆盖或强制释放。
import * as DateTime from "effect/DateTime";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ROOM_TERMINAL_TASK_STATUSES,
  RoomTaskLedgerError,
  canonicalJsonDigest,
  type RoomDecision,
  type RoomEventId,
  type RoomLedgerActor,
  type RoomMemberId,
  type RoomTask,
  type RoomTaskClaimInput,
  type RoomTaskCreateInput,
  type RoomTaskStatus,
  type RoomTaskUpdateInput,
} from "@n9tools/contracts";

type PositiveIntValue = typeof PositiveInt.Type;
type NonNegativeIntValue = typeof NonNegativeInt.Type;

const DEFAULT_LEASE_SECONDS = 600;
const MAX_LEASE_SECONDS = 86_400;

export const ledgerError = (
  code: RoomTaskLedgerError["code"],
  message: string,
  extra?: {
    readonly howToFix?: string | undefined;
    readonly currentVersion?: PositiveIntValue | undefined;
    readonly leaseOwner?: RoomMemberId | undefined;
    readonly leaseExpiresAt?: IsoDateTime | undefined;
  },
): RoomTaskLedgerError =>
  new RoomTaskLedgerError({
    code,
    message,
    ...(extra?.howToFix === undefined ? {} : { howToFix: extra.howToFix }),
    ...(extra?.currentVersion === undefined ? {} : { currentVersion: extra.currentVersion }),
    ...(extra?.leaseOwner === undefined ? {} : { leaseOwner: extra.leaseOwner }),
    ...(extra?.leaseExpiresAt === undefined ? {} : { leaseExpiresAt: extra.leaseExpiresAt }),
  });

const canonicalActorIdentity = (actor: RoomLedgerActor) => {
  switch (actor.kind) {
    case "bot":
      return {
        kind: "bot",
        memberId: actor.memberId,
        instanceId: actor.instanceId ?? null,
        name: actor.name,
      } as const;
    case "human":
      return {
        kind: "human",
        memberId: actor.memberId ?? null,
        name: actor.name,
      } as const;
    case "system":
      return {
        kind: "system",
        name: actor.name,
      } as const;
  }
};

export const computeRequestFingerprint = (input: {
  readonly op:
    | "task.created"
    | "task.updated"
    | "task.claimed"
    | "decision.created"
    | "decision.answered";
  readonly roomId: string;
  readonly actor: RoomLedgerActor;
  readonly payload: Readonly<Record<string, unknown>>;
}): string =>
  canonicalJsonDigest({
    op: input.op,
    roomId: input.roomId,
    actor: canonicalActorIdentity(input.actor),
    payload: input.payload,
  });

export const validateLeaseSeconds = (
  leaseSeconds: number | undefined,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly error: RoomTaskLedgerError } => {
  const value = leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LEASE_SECONDS) {
    return {
      ok: false,
      error: ledgerError(
        "INVALID_REQUEST",
        `leaseSeconds must be an integer between 1 and ${MAX_LEASE_SECONDS}.`,
        {
          howToFix: `Pass leaseSeconds as an integer from 1 to ${MAX_LEASE_SECONDS} (or omit it for the ${DEFAULT_LEASE_SECONDS}s default).`,
        },
      ),
    };
  }
  return { ok: true, value };
};

export const collectTaskUpdateChangedFields = (
  params: RoomTaskUpdateInput,
): ReadonlyArray<string> => {
  const changedFields: Array<string> = [];
  if (params.title !== undefined) changedFields.push("title");
  if (params.doneMeans !== undefined) changedFields.push("doneMeans");
  if (params.description !== undefined) changedFields.push("description");
  if (params.ownerMemberId !== undefined) changedFields.push("ownerMemberId");
  if (params.status !== undefined) changedFields.push("status");
  if (params.blockerReason !== undefined) changedFields.push("blockerReason");
  if (params.deliverableSummary !== undefined) changedFields.push("deliverableSummary");
  if (params.deliverableRefs !== undefined) changedFields.push("deliverableRefs");
  if (params.releaseLease === true) changedFields.push("releaseLease");
  return changedFields;
};

export const validateDecisionOptions = (
  options: ReadonlyArray<string> | undefined,
  recommendedIndex: number | null | undefined,
):
  | {
      readonly ok: true;
      readonly options: ReadonlyArray<string>;
      readonly recommendedIndex: NonNegativeIntValue | null;
    }
  | { readonly ok: false; readonly error: RoomTaskLedgerError } => {
  const normalizedOptions: Array<string> = [];
  for (const raw of options ?? []) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        error: ledgerError("INVALID_REQUEST", "Decision options must be non-empty strings.", {
          howToFix: "Remove empty strings from options so every option has concise readable text.",
        }),
      };
    }
    normalizedOptions.push(trimmed);
  }
  if (recommendedIndex === undefined || recommendedIndex === null) {
    return { ok: true, options: normalizedOptions, recommendedIndex: null };
  }
  if (
    !Number.isInteger(recommendedIndex) ||
    recommendedIndex < 0 ||
    recommendedIndex >= normalizedOptions.length
  ) {
    return {
      ok: false,
      error: ledgerError(
        "INVALID_REQUEST",
        `recommendedIndex ${recommendedIndex} is out of range for ${normalizedOptions.length} option(s).`,
        {
          howToFix:
            normalizedOptions.length === 0
              ? "Provide at least one entry in options before setting recommendedIndex, or omit recommendedIndex."
              : `Set recommendedIndex to an integer between 0 and ${normalizedOptions.length - 1}, or omit it.`,
        },
      ),
    };
  }
  return {
    ok: true,
    options: normalizedOptions,
    recommendedIndex: NonNegativeInt.make(recommendedIndex),
  };
};

export const validateDecisionAnswer = (
  decision: RoomDecision,
  answerText: string | null | undefined,
  selectedOptionIndex: number | null | undefined,
):
  | {
      readonly ok: true;
      readonly answerText: string | null;
      readonly selectedOptionIndex: NonNegativeIntValue | null;
    }
  | { readonly ok: false; readonly error: RoomTaskLedgerError } => {
  const trimmedText =
    answerText === undefined || answerText === null
      ? null
      : answerText.trim().length > 0
        ? answerText.trim()
        : null;
  let normalizedIndex: NonNegativeIntValue | null = null;
  if (selectedOptionIndex !== undefined && selectedOptionIndex !== null) {
    if (
      !Number.isInteger(selectedOptionIndex) ||
      selectedOptionIndex < 0 ||
      selectedOptionIndex >= decision.options.length
    ) {
      return {
        ok: false,
        error: ledgerError(
          "INVALID_REQUEST",
          `selectedOptionIndex ${selectedOptionIndex} is out of range for ${decision.options.length} option(s).`,
          {
            howToFix:
              decision.options.length === 0
                ? "This decision has no predefined options; omit selectedOptionIndex and supply answerText."
                : `Pass selectedOptionIndex between 0 and ${decision.options.length - 1}, or omit it and pass answerText.`,
          },
        ),
      };
    }
    normalizedIndex = NonNegativeInt.make(selectedOptionIndex);
  }
  if (trimmedText === null && normalizedIndex === null) {
    return {
      ok: false,
      error: ledgerError(
        "INVALID_REQUEST",
        "Answering a decision requires either a non-empty answerText or a valid selectedOptionIndex.",
        {
          howToFix:
            "Provide answerText, selectedOptionIndex, or both when calling rooms.decisions.answer.",
        },
      ),
    };
  }
  return {
    ok: true,
    answerText:
      trimmedText ??
      (normalizedIndex !== null ? (decision.options[normalizedIndex] ?? null) : null),
    selectedOptionIndex: normalizedIndex,
  };
};

export const buildCreatedTask = (input: {
  readonly taskId: RoomTask["taskId"];
  readonly eventId: RoomEventId;
  readonly nowIso: IsoDateTime;
  readonly params: RoomTaskCreateInput;
}): RoomTask => ({
  taskId: input.taskId,
  roomId: input.params.roomId,
  title: input.params.title,
  doneMeans: input.params.doneMeans,
  description: input.params.description ?? null,
  ownerMemberId: input.params.ownerMemberId ?? null,
  status: input.params.status ?? "planned",
  blockerReason: input.params.blockerReason ?? null,
  deliverableSummary: input.params.deliverableSummary ?? null,
  deliverableRefs: input.params.deliverableRefs ? [...input.params.deliverableRefs] : [],
  leaseOwner: null,
  leaseExpiresAt: null,
  version: PositiveInt.make(1),
  lastEventId: input.eventId,
  createdAt: input.nowIso,
  updatedAt: input.nowIso,
});

export const applyTaskUpdate = (input: {
  readonly current: RoomTask;
  readonly params: RoomTaskUpdateInput;
  readonly actor: RoomLedgerActor;
  readonly nowMs: number;
  readonly eventId: RoomEventId;
  readonly nowIso: IsoDateTime;
}):
  | { readonly ok: true; readonly task: RoomTask; readonly changedFields: ReadonlyArray<string> }
  | { readonly ok: false; readonly error: RoomTaskLedgerError } => {
  const { current, params, actor, nowMs, eventId, nowIso } = input;
  const changedFields = collectTaskUpdateChangedFields(params);
  if (changedFields.length === 0) {
    return {
      ok: false,
      error: ledgerError("INVALID_REQUEST", "No fields were provided to update on the task.", {
        howToFix:
          "Specify at least one field to change (such as status, title, doneMeans, ownerMemberId, blockerReason, deliverableSummary, deliverableRefs, or releaseLease).",
      }),
    };
  }

  if (current.version !== params.expectedVersion) {
    return {
      ok: false,
      error: ledgerError(
        "VERSION_CONFLICT",
        `Task ${current.taskId} version conflict: expected ${params.expectedVersion}, current version is ${current.version}.`,
        {
          currentVersion: current.version,
          howToFix: `Read the latest task state and retry with expectedVersion=${current.version}.`,
        },
      ),
    };
  }

  // Non-holding bots cannot steal/override status, owner, or release another member's active lease.
  if (actor.kind === "bot") {
    const existingExpiryMs =
      current.leaseExpiresAt === null ? null : Date.parse(current.leaseExpiresAt);
    const hasActiveOtherLease =
      current.leaseOwner !== null &&
      existingExpiryMs !== null &&
      existingExpiryMs > nowMs &&
      current.leaseOwner !== actor.memberId;
    if (
      hasActiveOtherLease &&
      (params.releaseLease === true ||
        params.ownerMemberId !== undefined ||
        params.status !== undefined)
    ) {
      return {
        ok: false,
        error: ledgerError(
          "LEASE_HELD",
          `Task ${current.taskId} has an active lease held by ${current.leaseOwner} until ${current.leaseExpiresAt}.`,
          {
            leaseOwner: current.leaseOwner!,
            leaseExpiresAt: current.leaseExpiresAt!,
            howToFix: `Wait until ${current.leaseExpiresAt} for the lease to expire, ask ${current.leaseOwner} to release/update it, or ask the room owner to override.`,
          },
        ),
      };
    }
  }

  const nextStatus: RoomTaskStatus = params.status ?? current.status;
  const clearLease = params.releaseLease === true || ROOM_TERMINAL_TASK_STATUSES.has(nextStatus);

  const nextTask: RoomTask = {
    ...current,
    title: params.title ?? current.title,
    doneMeans: params.doneMeans ?? current.doneMeans,
    description: params.description !== undefined ? params.description : current.description,
    ownerMemberId:
      params.ownerMemberId !== undefined ? params.ownerMemberId : current.ownerMemberId,
    status: nextStatus,
    blockerReason:
      params.blockerReason !== undefined ? params.blockerReason : current.blockerReason,
    deliverableSummary:
      params.deliverableSummary !== undefined
        ? params.deliverableSummary
        : current.deliverableSummary,
    deliverableRefs:
      params.deliverableRefs !== undefined ? [...params.deliverableRefs] : current.deliverableRefs,
    leaseOwner: clearLease ? null : current.leaseOwner,
    leaseExpiresAt: clearLease ? null : current.leaseExpiresAt,
    version: PositiveInt.make(current.version + 1),
    lastEventId: eventId,
    updatedAt: nowIso,
  };

  return { ok: true, task: nextTask, changedFields };
};

export interface TaskClaimTransition {
  readonly task: RoomTask;
  readonly renewed: boolean;
  readonly reclaimedExpiredLease: boolean;
  readonly previousLeaseOwner: RoomMemberId | null;
  readonly previousLeaseExpiresAt: IsoDateTime | null;
  readonly leaseSeconds: number;
}

export const applyTaskClaim = (input: {
  readonly current: RoomTask;
  readonly params: RoomTaskClaimInput;
  readonly eventId: RoomEventId;
  readonly nowMs: number;
  readonly nowIso: IsoDateTime;
}):
  | { readonly ok: true; readonly transition: TaskClaimTransition }
  | { readonly ok: false; readonly error: RoomTaskLedgerError } => {
  const { current, params, eventId, nowMs, nowIso } = input;
  if (ROOM_TERMINAL_TASK_STATUSES.has(current.status)) {
    return {
      ok: false,
      error: ledgerError(
        "INVALID_REQUEST",
        `Task ${current.taskId} is in terminal status '${current.status}' and cannot be claimed.`,
        {
          howToFix: "Reopen the task via update before claiming, or create a new task.",
        },
      ),
    };
  }

  const leaseCheck = validateLeaseSeconds(params.leaseSeconds);
  if (!leaseCheck.ok) return leaseCheck;

  if (current.version !== params.expectedVersion) {
    return {
      ok: false,
      error: ledgerError(
        "VERSION_CONFLICT",
        `Task ${current.taskId} version conflict: expected ${params.expectedVersion}, current version is ${current.version}.`,
        {
          currentVersion: current.version,
          howToFix: `Read the latest task state and retry claim with expectedVersion=${current.version}.`,
        },
      ),
    };
  }

  const existingExpiryMs =
    current.leaseExpiresAt === null ? null : Date.parse(current.leaseExpiresAt);
  const hasActiveLease =
    current.leaseOwner !== null && existingExpiryMs !== null && existingExpiryMs > nowMs;

  if (hasActiveLease && current.leaseOwner !== params.memberId) {
    return {
      ok: false,
      error: ledgerError(
        "LEASE_HELD",
        `Task ${current.taskId} is currently leased by ${current.leaseOwner} until ${current.leaseExpiresAt}.`,
        {
          leaseOwner: current.leaseOwner!,
          leaseExpiresAt: current.leaseExpiresAt!,
          howToFix: `Coordinate with ${current.leaseOwner} or wait until ${current.leaseExpiresAt} for the lease to expire before claiming.`,
        },
      ),
    };
  }

  const renewed = hasActiveLease && current.leaseOwner === params.memberId;
  const reclaimedExpiredLease =
    current.leaseOwner !== null &&
    existingExpiryMs !== null &&
    existingExpiryMs <= nowMs &&
    current.leaseOwner !== params.memberId;

  const leaseExpiresAt = IsoDateTime.make(
    DateTime.formatIso(DateTime.makeUnsafe(nowMs + leaseCheck.value * 1_000)),
  );
  const takeOwnership = params.takeOwnership !== false;
  const nextStatus: RoomTaskStatus =
    takeOwnership && current.status === "planned" ? "working" : current.status;

  const nextTask: RoomTask = {
    ...current,
    ownerMemberId: takeOwnership ? params.memberId : current.ownerMemberId,
    status: nextStatus,
    leaseOwner: params.memberId,
    leaseExpiresAt,
    version: PositiveInt.make(current.version + 1),
    lastEventId: eventId,
    updatedAt: nowIso,
  };

  return {
    ok: true,
    transition: {
      task: nextTask,
      renewed,
      reclaimedExpiredLease,
      previousLeaseOwner: current.leaseOwner,
      previousLeaseExpiresAt: current.leaseExpiresAt,
      leaseSeconds: leaseCheck.value,
    },
  };
};

export const applyDecisionCreateToTask = (input: {
  readonly current: RoomTask;
  readonly eventId: RoomEventId;
  readonly nowIso: IsoDateTime;
}):
  | {
      readonly ok: true;
      readonly task: RoomTask;
      readonly previousStatus: RoomTaskStatus;
      readonly changed: boolean;
    }
  | { readonly ok: false; readonly error: RoomTaskLedgerError } => {
  const { current, eventId, nowIso } = input;
  if (ROOM_TERMINAL_TASK_STATUSES.has(current.status)) {
    return {
      ok: false,
      error: ledgerError(
        "INVALID_REQUEST",
        `Cannot attach a decision to task ${current.taskId} in terminal status '${current.status}'.`,
        {
          howToFix: "Omit taskId for a room-wide decision, or reopen the task before asking.",
        },
      ),
    };
  }
  if (current.status === "waiting_owner") {
    return {
      ok: true,
      previousStatus: "waiting_owner",
      task: current,
      changed: false,
    };
  }
  return {
    ok: true,
    previousStatus: current.status,
    changed: true,
    task: {
      ...current,
      status: "waiting_owner",
      version: PositiveInt.make(current.version + 1),
      lastEventId: eventId,
      updatedAt: nowIso,
    },
  };
};

export const applyDecisionAnswer = (input: {
  readonly decision: RoomDecision;
  readonly answerText: string | null;
  readonly selectedOptionIndex: NonNegativeIntValue | null;
  readonly answeredBy: RoomLedgerActor;
  readonly nowIso: IsoDateTime;
}): RoomDecision => ({
  ...input.decision,
  status: "answered",
  answerText: input.answerText,
  selectedOptionIndex: input.selectedOptionIndex,
  answeredBy: input.answeredBy,
  answeredAt: input.nowIso,
  updatedAt: input.nowIso,
});

export const applyDecisionAnswerToTask = (input: {
  readonly current: RoomTask;
  readonly eventId: RoomEventId;
  readonly nowIso: IsoDateTime;
  readonly hasOtherOpenDecisions: boolean;
}): { readonly task: RoomTask; readonly transitionedToWorking: boolean } => {
  if (input.current.status !== "waiting_owner" || input.hasOtherOpenDecisions) {
    return { task: input.current, transitionedToWorking: false };
  }
  return {
    transitionedToWorking: true,
    task: {
      ...input.current,
      status: "working",
      version: PositiveInt.make(input.current.version + 1),
      lastEventId: input.eventId,
      updatedAt: input.nowIso,
    },
  };
};
