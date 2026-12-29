// 职责：定义实例化 Bot（bot:<uuid>）、Bot 级记忆记事与全部 bots.* RPC 契约。
// 边界：纯 Schema 与常量，不依赖数据库、文件系统或 Effect 服务。
// 不变量：Bot id 采用 bot:<uuid> 约定；Bot 记忆文本预算 16KiB。
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotTemplateId, BotTemplateSpec, BotTemplateVersionNumber } from "./botTemplate.ts";
import { RoomMemberOverrides } from "./roomAccess.ts";

export const BOT_MEMORY_MAX_BYTES = 16 * 1024;

export const BotStatus = Schema.Literals(["active", "deleted"]);
export type BotStatus = typeof BotStatus.Type;

export const BotStandaloneThreadMeta = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  bindingKind: Schema.Literals(["mounted", "scratch"]),
});
export type BotStandaloneThreadMeta = typeof BotStandaloneThreadMeta.Type;

export const Bot = Schema.Struct({
  botId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  status: BotStatus,
  templateId: BotTemplateId,
  pinnedVersion: BotTemplateVersionNumber,
  baseline: BotTemplateSpec,
  overrides: RoomMemberOverrides,
  standaloneThreadId: Schema.NullOr(ThreadId),
  standaloneThread: Schema.optional(Schema.NullOr(BotStandaloneThreadMeta)),
  latestTemplateVersion: Schema.optional(Schema.NullOr(BotTemplateVersionNumber)),
  templateUpgradeAvailable: Schema.optional(Schema.Boolean),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type Bot = typeof Bot.Type;

export const BotNote = Schema.Struct({
  noteId: TrimmedNonEmptyString,
  botId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  source: Schema.Literals(["person", "bot", "seed"]),
  createdAt: IsoDateTime,
});
export type BotNote = typeof BotNote.Type;

export const BotListInput = Schema.Struct({
  includeDeleted: Schema.optional(Schema.Boolean),
});
export type BotListInput = typeof BotListInput.Type;

export const BotListResult = Schema.Struct({
  bots: Schema.Array(Bot),
});
export type BotListResult = typeof BotListResult.Type;

export const BotGetInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
});
export type BotGetInput = typeof BotGetInput.Type;

const BotCreateFromTemplateInput = Schema.Struct({
  templateId: BotTemplateId,
  pinnedVersion: Schema.optional(BotTemplateVersionNumber),
  name: TrimmedNonEmptyString,
  overrides: Schema.optional(RoomMemberOverrides),
  copySeedNotes: Schema.optional(Schema.Boolean),
  commandId: Schema.optional(TrimmedNonEmptyString),
  spec: Schema.optional(Schema.Never),
});

const BotCreateFromSpecInput = Schema.Struct({
  spec: BotTemplateSpec,
  name: TrimmedNonEmptyString,
  saveAsTemplate: Schema.optional(Schema.Boolean),
  templateName: Schema.optional(TrimmedNonEmptyString),
  copySeedNotes: Schema.optional(Schema.Boolean),
  commandId: Schema.optional(TrimmedNonEmptyString),
  templateId: Schema.optional(Schema.Never),
});

export const BotCreateInput = Schema.Union([BotCreateFromTemplateInput, BotCreateFromSpecInput]);
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotUpdateInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  name: Schema.optional(TrimmedNonEmptyString),
  overrides: Schema.optional(RoomMemberOverrides),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotRemoveMode = Schema.Literals(["soft", "hard"]);
export type BotRemoveMode = typeof BotRemoveMode.Type;

export const BotRemoveInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  mode: Schema.optional(BotRemoveMode),
  /** When soft-deleting, atomically remove active room memberships as well (default true). */
  removeFromRooms: Schema.optional(Schema.Boolean),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotRemoveInput = typeof BotRemoveInput.Type;

export const BotRemoveResult = Schema.Struct({
  botId: TrimmedNonEmptyString,
  mode: BotRemoveMode,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotRemoveResult = typeof BotRemoveResult.Type;

export const BotRestoreInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  newName: Schema.optional(TrimmedNonEmptyString),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotRestoreInput = typeof BotRestoreInput.Type;

export const BotPreviewUpgradeInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  targetVersion: Schema.optional(BotTemplateVersionNumber),
});
export type BotPreviewUpgradeInput = typeof BotPreviewUpgradeInput.Type;

export const BotUpgradeInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  targetVersion: Schema.optional(BotTemplateVersionNumber),
  expectedPinnedVersion: BotTemplateVersionNumber,
  resolutions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        field: Schema.Literals([
          "persona",
          "defaultModel",
          "runtimeModeLimit",
          "avatar",
          "systemPrompt",
          "specialty",
          "allowMcp",
          "allowedTools",
        ]),
        choice: Schema.Literals(["keep_local", "take_template"]),
      }),
    ),
  ),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotUpgradeInput = typeof BotUpgradeInput.Type;

export const BotListNotesInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
});
export type BotListNotesInput = typeof BotListNotesInput.Type;

export const BotListNotesResult = Schema.Struct({
  notes: Schema.Array(BotNote),
});
export type BotListNotesResult = typeof BotListNotesResult.Type;

export const BotAddNoteInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  source: Schema.optional(Schema.Literals(["person", "bot", "seed"])),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotAddNoteInput = typeof BotAddNoteInput.Type;

export const BotUpdateNoteInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  noteId: TrimmedNonEmptyString,
  text: TrimmedNonEmptyString,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotUpdateNoteInput = typeof BotUpdateNoteInput.Type;

export const BotRemoveNoteInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  noteId: TrimmedNonEmptyString,
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotRemoveNoteInput = typeof BotRemoveNoteInput.Type;

export const BotSendMessageInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  text: Schema.String.check(Schema.isMinLength(1)),
  projectId: Schema.optional(ProjectId),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotSendMessageInput = typeof BotSendMessageInput.Type;

export const BotSendMessageResult = Schema.Struct({
  botId: TrimmedNonEmptyString,
  threadId: ThreadId,
  messageId: MessageId,
});
export type BotSendMessageResult = typeof BotSendMessageResult.Type;

export const BotRotateSessionInput = Schema.Struct({
  botId: TrimmedNonEmptyString,
  projectId: Schema.optional(ProjectId),
  commandId: Schema.optional(TrimmedNonEmptyString),
});
export type BotRotateSessionInput = typeof BotRotateSessionInput.Type;

export const BotRotateSessionResult = Schema.Struct({
  botId: TrimmedNonEmptyString,
  threadId: ThreadId,
  previousThreadId: Schema.NullOr(ThreadId),
});
export type BotRotateSessionResult = typeof BotRotateSessionResult.Type;

export const BotContextBlockPayload = Schema.Struct({
  botId: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  persona: Schema.String,
  text: Schema.String,
  blockHash: TrimmedNonEmptyString,
});
export type BotContextBlockPayload = typeof BotContextBlockPayload.Type;

export function botContextBlockRecord(payload: BotContextBlockPayload, label: string) {
  return {
    version: 1 as const,
    contextId: "bot-context-block",
    label: label.slice(0, 200),
    kind: "n9-bot-context",
    payload,
  };
}

const BotContextBlockPayloadDecode = Schema.decodeUnknownOption(BotContextBlockPayload);

export function botContextBlockOf(
  context:
    | {
        readonly records?: ReadonlyArray<unknown>;
      }
    | null
    | undefined,
): BotContextBlockPayload | null {
  if (context === null || context === undefined) return null;
  for (const record of context.records ?? []) {
    if (
      typeof record === "object" &&
      record !== null &&
      "kind" in record &&
      record.kind === "n9-bot-context" &&
      "payload" in record
    ) {
      const decoded = BotContextBlockPayloadDecode(record.payload);
      if (Option.isSome(decoded)) return decoded.value;
    }
  }
  return null;
}

export const BOT_WS_METHODS = {
  botsList: "bots.list",
  botsGet: "bots.get",
  botsCreate: "bots.create",
  botsUpdate: "bots.update",
  botsRemove: "bots.remove",
  botsRestore: "bots.restore",
  botsPreviewUpgrade: "bots.previewUpgrade",
  botsUpgrade: "bots.upgrade",
  botsListNotes: "bots.listNotes",
  botsAddNote: "bots.addNote",
  botsUpdateNote: "bots.updateNote",
  botsRemoveNote: "bots.removeNote",
  botsSendMessage: "bots.sendMessage",
  botsRotateSession: "bots.rotateSession",
} as const;
