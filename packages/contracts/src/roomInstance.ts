// 职责：定义房间成员实例（RoomMemberInstance）、三态覆盖（RoomMemberOverrides）、三方升级预览/裁决、实例记事、房间编排策略与停机回执契约。
// 边界：纯 Schema 与常量，不依赖数据库或服务端实现；seedNotes 显式排除在三方升级字段之外。
// 不变量：RoomMemberInstanceId 品牌化为 rmi:<id>；所有可空/可选覆盖字段采用显式 inherit/override 标签消除 null 与继承歧义。
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotTemplateId, BotTemplateSpec, BotTemplateVersionNumber } from "./botTemplate.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { RoomId, RoomReplyPolicy } from "./room.ts";
import { MemberFolderAccess, RoomMemberCapability, RoomMemberInstanceId } from "./roomAccess.ts";
import { RoomGroupEngineMode } from "./roomRound.ts";

export { RoomMemberInstanceId };

export const RoomMemberStatus = Schema.Literals(["active", "paused", "removed"]);
export type RoomMemberStatus = typeof RoomMemberStatus.Type;

export const RoomInstanceThreadBindingKind = Schema.Literals(["mounted", "scratch"]);
export type RoomInstanceThreadBindingKind = typeof RoomInstanceThreadBindingKind.Type;

export const RoomInstanceThreadBindingStatus = Schema.Literals(["active", "detached"]);
export type RoomInstanceThreadBindingStatus = typeof RoomInstanceThreadBindingStatus.Type;

export const RoomInstanceThread = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
  bindingKind: RoomInstanceThreadBindingKind,
  bindingStatus: RoomInstanceThreadBindingStatus,
  createdAt: IsoDateTime,
});
export type RoomInstanceThread = typeof RoomInstanceThread.Type;

/** Tri-state override entry so overriding a field to `null` is unambiguous from inheriting the template default. */
export const makeOverrideEntrySchema = <S extends Schema.Top>(valueSchema: S) =>
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("inherit") }),
    Schema.Struct({ mode: Schema.Literal("override"), value: valueSchema }),
  ]);

export type OverrideEntry<T> =
  | { readonly mode: "inherit" }
  | { readonly mode: "override"; readonly value: T };

export const RoomMemberOverrides = Schema.Struct({
  displayName: Schema.optional(makeOverrideEntrySchema(TrimmedNonEmptyString)),
  persona: Schema.optional(makeOverrideEntrySchema(Schema.String)),
  defaultModel: Schema.optional(makeOverrideEntrySchema(ModelSelection)),
  runtimeModeLimit: Schema.optional(makeOverrideEntrySchema(RuntimeMode)),
  avatar: Schema.optional(makeOverrideEntrySchema(Schema.NullOr(TrimmedNonEmptyString))),
  systemPrompt: Schema.optional(makeOverrideEntrySchema(Schema.NullOr(Schema.String))),
  specialty: Schema.optional(makeOverrideEntrySchema(Schema.NullOr(TrimmedNonEmptyString))),
  allowMcp: Schema.optional(makeOverrideEntrySchema(Schema.Boolean)),
  allowedTools: Schema.optional(
    makeOverrideEntrySchema(Schema.NullOr(Schema.Array(TrimmedNonEmptyString))),
  ),
});
export type RoomMemberOverrides = typeof RoomMemberOverrides.Type;

export const RoomMemberInstance = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  templateId: BotTemplateId,
  pinnedVersion: BotTemplateVersionNumber,
  baseline: BotTemplateSpec,
  overrides: RoomMemberOverrides,
  displayName: TrimmedNonEmptyString,
  folderAccess: MemberFolderAccess,
  capabilities: Schema.Array(RoomMemberCapability),
  status: RoomMemberStatus,
  currentThreadId: Schema.NullOr(ThreadId),
  threads: Schema.Array(RoomInstanceThread),
  joinedAt: IsoDateTime,
  removedAt: Schema.NullOr(IsoDateTime),
});
export type RoomMemberInstance = typeof RoomMemberInstance.Type;

/** Upgradeable template fields; `seedNotes` is intentionally excluded (copied only at instantiate). */
export const ROOM_MEMBER_UPGRADE_FIELDS = [
  "persona",
  "defaultModel",
  "runtimeModeLimit",
  "avatar",
  "systemPrompt",
  "specialty",
  "allowMcp",
  "allowedTools",
] as const;

export const RoomMemberUpgradeField = Schema.Literals(ROOM_MEMBER_UPGRADE_FIELDS);
export type RoomMemberUpgradeField = typeof RoomMemberUpgradeField.Type;

export const RoomMemberUpgradeConflict = Schema.Struct({
  field: RoomMemberUpgradeField,
  baselineValue: Schema.Unknown,
  localOverrideValue: Schema.Unknown,
  targetValue: Schema.Unknown,
});
export type RoomMemberUpgradeConflict = typeof RoomMemberUpgradeConflict.Type;

export const RoomMemberUpgradePreview = Schema.Struct({
  changedFields: Schema.Array(RoomMemberUpgradeField),
  autoAppliedFields: Schema.Array(RoomMemberUpgradeField),
  conflicts: Schema.Array(RoomMemberUpgradeConflict),
  willClampThreads: Schema.Boolean,
  willRevokeMcp: Schema.Boolean,
});
export type RoomMemberUpgradePreview = typeof RoomMemberUpgradePreview.Type;

export const RoomMemberUpgradeResolutionChoice = Schema.Literals(["keep_local", "take_template"]);
export type RoomMemberUpgradeResolutionChoice = typeof RoomMemberUpgradeResolutionChoice.Type;

export const RoomMemberUpgradeResolution = Schema.Struct({
  field: RoomMemberUpgradeField,
  choice: RoomMemberUpgradeResolutionChoice,
});
export type RoomMemberUpgradeResolution = typeof RoomMemberUpgradeResolution.Type;

export const RoomInstanceNote = Schema.Struct({
  noteId: TrimmedNonEmptyString,
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  text: TrimmedNonEmptyString,
  source: Schema.Literals(["person", "bot", "seed"]),
  createdAt: IsoDateTime,
});
export type RoomInstanceNote = typeof RoomInstanceNote.Type;

export const RoomOrchestrationPolicy = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("router"),
    replyPolicy: RoomReplyPolicy,
    handoffLimit: NonNegativeInt,
  }),
  Schema.Struct({
    mode: Schema.Literal("group_engine"),
    engineMode: RoomGroupEngineMode,
    moderatorInstanceId: Schema.NullOr(RoomMemberInstanceId),
    maxTurnsPerRound: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
]);
export type RoomOrchestrationPolicy = typeof RoomOrchestrationPolicy.Type;

export const RoomStopReceipt = Schema.Struct({
  roomId: RoomId,
  confirmedThreads: Schema.Array(ThreadId),
  confirmedIsolatedSessions: Schema.Array(TrimmedNonEmptyString),
  unconfirmed: Schema.Array(ThreadId),
});
export type RoomStopReceipt = typeof RoomStopReceipt.Type;
