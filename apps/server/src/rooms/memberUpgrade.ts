// 职责：提供 RoomMemberInstance 的纯函数有效配置解析、4 态 RuntimeMode 夹紧与精确三方模板升级引擎。
// 边界：纯函数与 Effect.fail 校验，不触碰数据库、房间锁或外部服务；seedNotes 显式排除在升级之外。
// 不变量：缺失房间 ceiling 时默认按 approval-required 夹紧（永不回落无限制）；任何未裁决冲突 fail-closed；keep_local 保留覆盖并推进 baseline，take_template 切回 inherit。
import {
  ROOM_MEMBER_UPGRADE_FIELDS,
  canonicalJsonDigest,
  isRuntimeModeAbove,
  type BotTemplateSpec,
  type ModelSelection,
  type OverrideEntry,
  type RoomFolderAccessMode,
  type RoomMemberOverrides,
  type RoomMemberUpgradeConflict,
  type RoomMemberUpgradeField,
  type RoomMemberUpgradePreview,
  type RoomMemberUpgradeResolution,
  type RoomMemberUpgradeResolutionChoice,
  type RuntimeMode,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const ROOM_DEFAULT_RUNTIME_MODE_CEILING: RuntimeMode = "approval-required";

const RUNTIME_MODE_ORDER: Readonly<Record<RuntimeMode, number>> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

export function runtimeModeRank(mode: RuntimeMode): number {
  return RUNTIME_MODE_ORDER[mode];
}

/** Returns the strictest (lowest-rank) runtime mode across all provided bounds. */
export function minRuntimeMode(
  first: RuntimeMode,
  ...rest: ReadonlyArray<RuntimeMode | undefined>
): RuntimeMode {
  let strictest = first;
  for (const candidate of rest) {
    if (candidate !== undefined && runtimeModeRank(candidate) < runtimeModeRank(strictest)) {
      strictest = candidate;
    }
  }
  return strictest;
}

/** Whether a thread bound to `bindingKind` in a folder with `folderAccess` may exceed approval-required. */
export function threadAllowsElevatedRuntimeMode(
  bindingKind: string,
  folderAccess: RoomFolderAccessMode | undefined,
): boolean {
  return bindingKind !== "scratch" && folderAccess === "read-write";
}

/**
 * The room-wide bound for member threads: room ceiling, host thread mode, and organization ceiling
 * all cap member threads; read-only folders and scratch threads are clamped separately.
 */
export function memberThreadRuntimeCeiling(
  roomCeiling: RuntimeMode | undefined,
  hostThreadRuntimeMode?: RuntimeMode,
  orgCeiling?: RuntimeMode,
): RuntimeMode {
  return minRuntimeMode(
    roomCeiling ?? ROOM_DEFAULT_RUNTIME_MODE_CEILING,
    hostThreadRuntimeMode,
    orgCeiling,
  );
}

export function effectiveMemberThreadRuntimeLimit(input: {
  readonly baseline: BotTemplateSpec;
  readonly overrides: RoomMemberOverrides;
  readonly roomCeiling?: RuntimeMode | undefined;
  readonly hostThreadRuntimeMode?: RuntimeMode | undefined;
  readonly orgCeiling?: RuntimeMode | undefined;
}): RuntimeMode {
  return resolveEffectiveMemberConfig(
    input.baseline,
    input.overrides,
    memberThreadRuntimeCeiling(input.roomCeiling, input.hostThreadRuntimeMode, input.orgCeiling),
  ).effectiveRuntimeModeLimit;
}

/**
 * Returns the runtime mode a member thread should move to when its effective ceiling changes, or
 * null when its current mode should stay. Downward changes clamp every mode above the new ceiling;
 * upward changes raise only threads still at the old effective ceiling, never a hand-picked mode.
 * `allowRaise: false` keeps the downward clamp while disabling the upward branch.
 */
export function threadRuntimeModeTransition(input: {
  readonly currentRuntimeMode: RuntimeMode;
  readonly previousCeiling: RuntimeMode;
  readonly nextCeiling: RuntimeMode;
  readonly elevated: boolean;
  readonly allowRaise?: boolean;
}): RuntimeMode | null {
  const previousTarget = input.elevated ? input.previousCeiling : "approval-required";
  const nextTarget = input.elevated ? input.nextCeiling : "approval-required";
  if (isRuntimeModeAbove(input.currentRuntimeMode, nextTarget)) return nextTarget;
  if (input.allowRaise === false) return null;
  if (
    input.currentRuntimeMode === previousTarget &&
    isRuntimeModeAbove(nextTarget, previousTarget)
  ) {
    return nextTarget;
  }
  return null;
}

export interface EffectiveMemberConfig {
  readonly displayName: string | undefined;
  readonly persona: string;
  readonly defaultModel: ModelSelection;
  readonly rawRuntimeModeLimit: RuntimeMode;
  readonly effectiveRuntimeModeLimit: RuntimeMode;
  readonly avatar: string | null;
  readonly systemPrompt: string | null;
  readonly specialty: string | null;
  readonly allowMcp: boolean;
  readonly allowedTools: ReadonlyArray<string> | null;
}

const resolveField = <T>(baseValue: T, entry: OverrideEntry<T> | undefined): T =>
  entry !== undefined && entry.mode === "override" ? entry.value : baseValue;

/**
 * Materializes Bot/owner-level overrides into a baseline spec. Bot members store this effective
 * baseline so their own `overrides` stay strictly local (and inherit keeps following Bot updates).
 */
export function applyMemberOverridesToBaseline(
  baseline: BotTemplateSpec,
  overrides: RoomMemberOverrides,
): BotTemplateSpec {
  return {
    ...baseline,
    persona: resolveField(baseline.persona, overrides.persona),
    defaultModel: resolveField(baseline.defaultModel, overrides.defaultModel),
    runtimeModeLimit: resolveField(baseline.runtimeModeLimit, overrides.runtimeModeLimit),
    avatar: resolveField(baseline.avatar, overrides.avatar),
    systemPrompt: resolveField(baseline.systemPrompt, overrides.systemPrompt),
    specialty: resolveField(baseline.specialty, overrides.specialty),
    allowMcp: resolveField(baseline.allowMcp, overrides.allowMcp),
    allowedTools: resolveField(baseline.allowedTools, overrides.allowedTools),
  };
}

/**
 * Computes effective member configuration by layering tri-state overrides over the pinned baseline
 * and clamping `runtimeModeLimit` against the room ceiling (defaulting to `approval-required`) and
 * optional host/organization ceilings.
 */
export function resolveEffectiveMemberConfig(
  baseline: BotTemplateSpec,
  overrides: RoomMemberOverrides,
  roomCeiling: RuntimeMode | undefined = ROOM_DEFAULT_RUNTIME_MODE_CEILING,
  orgCeiling?: RuntimeMode,
): EffectiveMemberConfig {
  const effectiveRoomCeiling = roomCeiling ?? ROOM_DEFAULT_RUNTIME_MODE_CEILING;
  const rawRuntimeModeLimit = resolveField(baseline.runtimeModeLimit, overrides.runtimeModeLimit);
  const effectiveRuntimeModeLimit = minRuntimeMode(
    rawRuntimeModeLimit,
    effectiveRoomCeiling,
    orgCeiling,
  );

  return {
    displayName:
      overrides.displayName !== undefined && overrides.displayName.mode === "override"
        ? overrides.displayName.value
        : undefined,
    persona: resolveField(baseline.persona, overrides.persona),
    defaultModel: resolveField(baseline.defaultModel, overrides.defaultModel),
    rawRuntimeModeLimit,
    effectiveRuntimeModeLimit,
    avatar: resolveField(baseline.avatar ?? null, overrides.avatar),
    systemPrompt: resolveField(baseline.systemPrompt ?? null, overrides.systemPrompt),
    specialty: resolveField(baseline.specialty ?? null, overrides.specialty),
    allowMcp: resolveField(baseline.allowMcp, overrides.allowMcp),
    allowedTools: resolveField(baseline.allowedTools ?? null, overrides.allowedTools),
  };
}

const readUpgradeFieldValue = (spec: BotTemplateSpec, field: RoomMemberUpgradeField): unknown => {
  switch (field) {
    case "persona":
      return spec.persona;
    case "defaultModel":
      return spec.defaultModel;
    case "runtimeModeLimit":
      return spec.runtimeModeLimit;
    case "avatar":
      return spec.avatar ?? null;
    case "systemPrompt":
      return spec.systemPrompt ?? null;
    case "specialty":
      return spec.specialty ?? null;
    case "allowMcp":
      return spec.allowMcp;
    case "allowedTools":
      return spec.allowedTools ?? null;
    default: {
      const _exhaustive: never = field;
      return _exhaustive;
    }
  }
};

const canonicalEqual = (left: unknown, right: unknown): boolean =>
  canonicalJsonDigest(left) === canonicalJsonDigest(right);

export interface UpgradeEvaluationBounds {
  readonly roomCeiling?: RuntimeMode;
  readonly orgCeiling?: RuntimeMode;
}

/**
 * Pure 3-way diff between `baseline` (pinned template spec), `target` (new template spec), and
 * `overrides` (instance-local tri-state overrides). Explicitly excludes `seedNotes`.
 */
export function diffTemplateUpgrade(
  baseline: BotTemplateSpec,
  target: BotTemplateSpec,
  overrides: RoomMemberOverrides,
  bounds?: UpgradeEvaluationBounds,
): RoomMemberUpgradePreview {
  const changedFields: Array<RoomMemberUpgradeField> = [];
  const autoAppliedFields: Array<RoomMemberUpgradeField> = [];
  const conflicts: Array<RoomMemberUpgradeConflict> = [];

  for (const field of ROOM_MEMBER_UPGRADE_FIELDS) {
    const baselineValue = readUpgradeFieldValue(baseline, field);
    const targetValue = readUpgradeFieldValue(target, field);
    if (canonicalEqual(baselineValue, targetValue)) continue;

    changedFields.push(field);
    const override = overrides[field];
    if (override !== undefined && override.mode === "override") {
      conflicts.push({
        field,
        baselineValue,
        localOverrideValue: override.value,
        targetValue,
      });
    } else {
      autoAppliedFields.push(field);
    }
  }

  const before = resolveEffectiveMemberConfig(
    baseline,
    overrides,
    bounds?.roomCeiling,
    bounds?.orgCeiling,
  );
  const afterAuto = resolveEffectiveMemberConfig(
    target,
    overrides,
    bounds?.roomCeiling,
    bounds?.orgCeiling,
  );

  return {
    changedFields,
    autoAppliedFields,
    conflicts,
    willClampThreads:
      runtimeModeRank(afterAuto.effectiveRuntimeModeLimit) <
      runtimeModeRank(before.effectiveRuntimeModeLimit),
    willRevokeMcp: before.allowMcp && !afterAuto.allowMcp,
  };
}

export class MemberUpgradeConflictError extends Schema.TaggedError<MemberUpgradeConflictError>()(
  "MemberUpgradeConflictError",
  {
    missingFields: Schema.Array(Schema.Literals(ROOM_MEMBER_UPGRADE_FIELDS)),
    duplicateFields: Schema.optional(Schema.Array(Schema.Literals(ROOM_MEMBER_UPGRADE_FIELDS))),
    message: Schema.String,
  },
) {}

export interface AppliedMemberUpgrade {
  readonly nextBaseline: BotTemplateSpec;
  readonly nextOverrides: RoomMemberOverrides;
  readonly willClampThreads: boolean;
  readonly willRevokeMcp: boolean;
}

/**
 * Applies explicit conflict resolutions (`keep_local` | `take_template`) to a 3-way template
 * upgrade. Fails closed with `MemberUpgradeConflictError` if any conflict lacks a resolution.
 */
export const applyUpgradeResolutions = (
  baseline: BotTemplateSpec,
  target: BotTemplateSpec,
  overrides: RoomMemberOverrides,
  resolutions: ReadonlyArray<RoomMemberUpgradeResolution>,
  bounds?: UpgradeEvaluationBounds,
): Effect.Effect<AppliedMemberUpgrade, MemberUpgradeConflictError> => {
  const preview = diffTemplateUpgrade(baseline, target, overrides, bounds);
  const resolutionByField = new Map<RoomMemberUpgradeField, RoomMemberUpgradeResolutionChoice>();
  const duplicateFields: Array<RoomMemberUpgradeField> = [];
  for (const resolution of resolutions) {
    if (resolutionByField.has(resolution.field)) {
      if (!duplicateFields.includes(resolution.field)) {
        duplicateFields.push(resolution.field);
      }
      continue;
    }
    resolutionByField.set(resolution.field, resolution.choice);
  }
  if (duplicateFields.length > 0) {
    return Effect.fail(
      new MemberUpgradeConflictError({
        missingFields: [],
        duplicateFields,
        message: `Duplicate template upgrade resolutions provided for fields: ${duplicateFields.join(", ")}.`,
      }),
    );
  }

  const missingFields = preview.conflicts
    .map((conflict) => conflict.field)
    .filter((field) => !resolutionByField.has(field));

  if (missingFields.length > 0) {
    return Effect.fail(
      new MemberUpgradeConflictError({
        missingFields,
        message: `Unresolved template upgrade conflicts for fields: ${missingFields.join(", ")}.`,
      }),
    );
  }

  const nextOverrides: {
    -readonly [K in keyof RoomMemberOverrides]?: RoomMemberOverrides[K];
  } = { ...overrides };

  for (const conflict of preview.conflicts) {
    const choice = resolutionByField.get(conflict.field)!;
    if (choice === "take_template") {
      nextOverrides[conflict.field] = { mode: "inherit" };
    }
  }

  const before = resolveEffectiveMemberConfig(
    baseline,
    overrides,
    bounds?.roomCeiling,
    bounds?.orgCeiling,
  );
  const after = resolveEffectiveMemberConfig(
    target,
    nextOverrides,
    bounds?.roomCeiling,
    bounds?.orgCeiling,
  );

  return Effect.succeed({
    nextBaseline: target,
    nextOverrides,
    willClampThreads:
      runtimeModeRank(after.effectiveRuntimeModeLimit) <
      runtimeModeRank(before.effectiveRuntimeModeLimit),
    willRevokeMcp: before.allowMcp && !after.allowMcp,
  });
};
