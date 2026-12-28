// 职责：定义管理 Bots 弹窗使用的 OpenClaw Bot 接口契约：身份、暂停、记忆、定时、技能与 MCP 绑定。
// 边界：纯 Schema；Bot、笔记、定时任务沿用 room.ts 与 scheduledTask.ts 的定义，这里不另立一份数据。
// 不变量：身份里的名字只来自 RoomBot.name；定时写入只接受 N9 调度器能照做的计划；开关为 null 表示跟随设置。
import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ScheduledTaskId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ScheduledTask } from "./scheduledTask.ts";
import {
  BotId,
  RoomBot,
  RoomBotNote,
  RoomCreateBotInput,
  RoomId,
  RoomMember,
  RoomPendingDelivery,
  RoomReplyPolicy,
  RoomUpdateBotInput,
} from "./room.ts";

const IdentityText = Schema.String.check(Schema.isMaxLength(200));

/** The IDENTITY.md fields besides the name, which the bot itself holds. An empty string clears one. */
export const OpenClawBotIdentity = Schema.Struct({
  emoji: Schema.optional(IdentityText),
  theme: Schema.optional(IdentityText),
  creature: Schema.optional(IdentityText),
  vibe: Schema.optional(IdentityText),
});
export type OpenClawBotIdentity = typeof OpenClawBotIdentity.Type;

/** Derived from the bot's pause and its members' runs, never stored. */
export const OpenClawBotLifecycle = Schema.Literals([
  "paused",
  "awaiting_approval",
  "working",
  "stalled",
  "failed",
  "idle",
]);
export type OpenClawBotLifecycle = typeof OpenClawBotLifecycle.Type;

/** One room the bot is in, with what waits on a person there. */
export const OpenClawBotMembership = Schema.Struct({
  roomId: RoomId,
  roomName: TrimmedNonEmptyString,
  projectId: ProjectId,
  replyPolicy: RoomReplyPolicy,
  member: RoomMember,
  /** Handoffs to this bot that a person must accept first. */
  proposals: Schema.Array(RoomPendingDelivery),
});
export type OpenClawBotMembership = typeof OpenClawBotMembership.Type;

export const OpenClawBot = Schema.Struct({
  bot: RoomBot,
  identity: OpenClawBotIdentity,
  lifecycle: OpenClawBotLifecycle,
  memberships: Schema.Array(OpenClawBotMembership),
});
export type OpenClawBot = typeof OpenClawBot.Type;

export const OpenClawListBotsResult = Schema.Struct({ bots: Schema.Array(OpenClawBot) });
export type OpenClawListBotsResult = typeof OpenClawListBotsResult.Type;

export const OpenClawCreateBotInput = Schema.Struct({
  ...RoomCreateBotInput.fields,
  identity: Schema.optional(OpenClawBotIdentity),
});
export type OpenClawCreateBotInput = typeof OpenClawCreateBotInput.Type;

export const OpenClawUpdateBotIdentityInput = Schema.Struct({
  ...RoomUpdateBotInput.fields,
  identity: Schema.optional(OpenClawBotIdentity),
});
export type OpenClawUpdateBotIdentityInput = typeof OpenClawUpdateBotIdentityInput.Type;

export const OpenClawSetBotPausedInput = Schema.Struct({ botId: BotId, paused: Schema.Boolean });
export type OpenClawSetBotPausedInput = typeof OpenClawSetBotPausedInput.Type;

export const OpenClawBotInput = Schema.Struct({ botId: BotId });
export type OpenClawBotInput = typeof OpenClawBotInput.Type;

export const OpenClawBotMemory = Schema.Struct({
  notes: Schema.Array(RoomBotNote),
  /** The notes as MEMORY.md holds them, newest first. */
  memory: Schema.String,
  /** AGENTS.md in the bot's folder; null when there is none. N9 keeps it but sends it to no model. */
  instructions: Schema.NullOr(Schema.String),
});
export type OpenClawBotMemory = typeof OpenClawBotMemory.Type;

export const OpenClawWriteBotMemoryInput = Schema.Struct({
  botId: BotId,
  /** The whole MEMORY.md text: notes it leaves out are deleted. Omit to leave the notes alone. */
  memory: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
});
export type OpenClawWriteBotMemoryInput = typeof OpenClawWriteBotMemoryInput.Type;

/** OpenClaw's schedule shapes that a person can set here; times are the server's local time. */
export const OpenClawBotScheduleInput = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("at"), at: TrimmedNonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("every"), everyMs: Schema.Int }),
  Schema.Struct({ kind: Schema.Literal("cron"), expr: TrimmedNonEmptyString }),
]);
export type OpenClawBotScheduleInput = typeof OpenClawBotScheduleInput.Type;

export const OpenClawBotSchedule = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("heartbeat"),
    membership: OpenClawBotMembership,
    nextRuns: Schema.Array(IsoDateTime),
  }),
  Schema.Struct({
    source: Schema.Literal("task"),
    task: ScheduledTask,
    /** The next few runs, soonest first; empty while it is off or waits for a webhook. */
    nextRuns: Schema.Array(IsoDateTime),
  }),
]);
export type OpenClawBotSchedule = typeof OpenClawBotSchedule.Type;

export const OpenClawListBotSchedulesResult = Schema.Struct({
  schedules: Schema.Array(OpenClawBotSchedule),
});
export type OpenClawListBotSchedulesResult = typeof OpenClawListBotSchedulesResult.Type;

export const OpenClawUpsertBotScheduleInput = Schema.Struct({
  botId: BotId,
  /** Edits this task, which must already be one of the bot's; omit to add one. */
  id: Schema.optional(ScheduledTaskId),
  /** The room the prompt is posted in. The bot must be a member. */
  roomId: RoomId,
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  schedule: OpenClawBotScheduleInput,
});
export type OpenClawUpsertBotScheduleInput = typeof OpenClawUpsertBotScheduleInput.Type;

export const OpenClawBotPluginKind = Schema.Literals(["mcp", "skill"]);
export type OpenClawBotPluginKind = typeof OpenClawBotPluginKind.Type;

export const OpenClawBotPlugin = Schema.Struct({
  kind: OpenClawBotPluginKind,
  name: Schema.String,
  /** A server's command line or URL, or a skill's description; never a secret. */
  summary: Schema.String,
  /** On before the bot's own switch applies. */
  settingsEnabled: Schema.Boolean,
  /** The bot's own switch; null follows settings. */
  override: Schema.NullOr(Schema.Boolean),
  enabled: Schema.Boolean,
});
export type OpenClawBotPlugin = typeof OpenClawBotPlugin.Type;

export const OpenClawListBotPluginsInput = Schema.Struct({
  botId: BotId,
  projectId: Schema.optional(ProjectId),
});
export type OpenClawListBotPluginsInput = typeof OpenClawListBotPluginsInput.Type;

export const OpenClawListBotPluginsResult = Schema.Struct({
  plugins: Schema.Array(OpenClawBotPlugin),
});
export type OpenClawListBotPluginsResult = typeof OpenClawListBotPluginsResult.Type;

export const OpenClawBindMcpChannelInput = Schema.Struct({
  ...OpenClawListBotPluginsInput.fields,
  kind: OpenClawBotPluginKind,
  name: TrimmedNonEmptyString,
  /** Null drops the bot's switch, so it follows settings again. */
  enabled: Schema.NullOr(Schema.Boolean),
});
export type OpenClawBindMcpChannelInput = typeof OpenClawBindMcpChannelInput.Type;
