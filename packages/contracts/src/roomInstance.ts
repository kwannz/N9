// 职责：定义房间成员实例（RoomMemberInstance）、三态覆盖（RoomMemberOverrides）、三方升级预览/裁决、实例记事、房间编排策略与停机回执契约。
// 边界：纯 Schema 与常量，不依赖数据库或服务端实现；seedNotes 显式排除在三方升级字段之外。
// 不变量：RoomMemberInstanceId 品牌化为 rmi:<id>；所有可空/可选覆盖字段采用显式 inherit/override 标签消除 null 与继承歧义。
import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotTemplateId, BotTemplateSpec, BotTemplateVersionNumber } from "./botTemplate.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { BotId, RoomId } from "./room.ts";
import {
  MemberFolderAccess,
  RoomFolderAccessMode,
  RoomMemberCapability,
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomMemberStatus,
  RoomOrchestrationPolicy,
  makeOverrideEntrySchema,
  type OverrideEntry,
} from "./roomAccess.ts";

export {
  RoomMemberInstanceId,
  RoomMemberOverrides,
  RoomMemberStatus,
  RoomOrchestrationPolicy,
  makeOverrideEntrySchema,
  type OverrideEntry,
};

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
  sourceBotId: Schema.optional(Schema.NullOr(BotId)),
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

export const RoomStopReceipt = Schema.Struct({
  roomId: RoomId,
  confirmedThreads: Schema.Array(ThreadId),
  confirmedIsolatedSessions: Schema.Array(TrimmedNonEmptyString),
  unconfirmed: Schema.Array(ThreadId),
});
export type RoomStopReceipt = typeof RoomStopReceipt.Type;

export const RoomInstantiateMemberInput = Schema.Struct({
  roomId: RoomId,
  templateId: BotTemplateId,
  version: Schema.optional(BotTemplateVersionNumber),
  displayName: Schema.optional(TrimmedNonEmptyString),
  folderAccess: Schema.optional(MemberFolderAccess),
  capabilities: Schema.optional(Schema.Array(RoomMemberCapability)),
  overrides: Schema.optional(RoomMemberOverrides),
  copySeedNotes: Schema.optional(Schema.Boolean),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomInstantiateMemberInput = typeof RoomInstantiateMemberInput.Type;

export const RoomUpdateMemberInstanceInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  displayName: Schema.optional(TrimmedNonEmptyString),
  folderAccess: Schema.optional(MemberFolderAccess),
  capabilities: Schema.optional(Schema.Array(RoomMemberCapability)),
  overrides: Schema.optional(RoomMemberOverrides),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomUpdateMemberInstanceInput = typeof RoomUpdateMemberInstanceInput.Type;

export const RoomPreviewMemberUpgradeInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  targetVersion: Schema.optional(BotTemplateVersionNumber),
});
export type RoomPreviewMemberUpgradeInput = typeof RoomPreviewMemberUpgradeInput.Type;

export const RoomUpgradeMemberInstanceInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  targetVersion: Schema.optional(BotTemplateVersionNumber),
  expectedPinnedVersion: BotTemplateVersionNumber,
  resolutions: Schema.optional(Schema.Array(RoomMemberUpgradeResolution)),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomUpgradeMemberInstanceInput = typeof RoomUpgradeMemberInstanceInput.Type;

export const RoomRemoveMemberInstanceInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomRemoveMemberInstanceInput = typeof RoomRemoveMemberInstanceInput.Type;

export const RoomSetFolderAccessInput = Schema.Struct({
  roomId: RoomId,
  projectId: ProjectId,
  access: RoomFolderAccessMode,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomSetFolderAccessInput = typeof RoomSetFolderAccessInput.Type;

export const RoomUpdateOrchestrationInput = Schema.Struct({
  roomId: RoomId,
  orchestration: Schema.optional(RoomOrchestrationPolicy),
  runtimeModeCeiling: Schema.optional(RuntimeMode),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomUpdateOrchestrationInput = typeof RoomUpdateOrchestrationInput.Type;

export const RoomListMemberNotesInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
});
export type RoomListMemberNotesInput = typeof RoomListMemberNotesInput.Type;

export const RoomListMemberNotesResult = Schema.Struct({
  notes: Schema.Array(RoomInstanceNote),
});
export type RoomListMemberNotesResult = typeof RoomListMemberNotesResult.Type;

export const RoomAddMemberNoteInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  text: TrimmedNonEmptyString,
  source: Schema.optional(Schema.Literals(["person", "bot", "seed"])),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomAddMemberNoteInput = typeof RoomAddMemberNoteInput.Type;

export const RoomUpdateMemberNoteInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  noteId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomUpdateMemberNoteInput = typeof RoomUpdateMemberNoteInput.Type;

export const RoomRemoveMemberNoteInput = Schema.Struct({
  roomId: RoomId,
  instanceId: RoomMemberInstanceId,
  noteId: TrimmedNonEmptyString,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomRemoveMemberNoteInput = typeof RoomRemoveMemberNoteInput.Type;

export const RoomAddBotMemberInput = Schema.Struct({
  roomId: RoomId,
  botId: BotId,
  displayName: Schema.optional(TrimmedNonEmptyString),
  folderAccess: Schema.optional(MemberFolderAccess),
  capabilities: Schema.optional(Schema.Array(RoomMemberCapability)),
  /** Room-scoped overrides, such as a member default model different from the Bot default. */
  overrides: Schema.optional(RoomMemberOverrides),
  /** Convenience default-model override for the joining member; mutually exclusive with overrides.defaultModel. */
  modelSelection: Schema.optional(ModelSelection),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type RoomAddBotMemberInput = typeof RoomAddBotMemberInput.Type;
