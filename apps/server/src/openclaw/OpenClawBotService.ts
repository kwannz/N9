// 职责：管理 Bots 弹窗的唯一服务端入口，用 OpenClaw 的身份文件规则与通道名录处理输入，再交给 N9 现有服务落库。
// 边界：Bot、笔记、文件读写归 RoomService，定时归 ScheduledTaskService，开关定义归设置；本文件不碰数据库、磁盘和定时器。
// 不变量：同一份数据只有 N9 一个存放处；只登记、列出、开关技能与 MCP，不安装也不执行；放行永远由 N9 的审批与权限上限决定。
import {
  type OpenClawBindMcpChannelInput,
  type OpenClawBot,
  type OpenClawBotIdentity,
  type OpenClawBotInput,
  type OpenClawBotLifecycle,
  type OpenClawBotMembership,
  type OpenClawBotMemory,
  type OpenClawBotPlugin,
  type OpenClawBotSchedule,
  type OpenClawCreateBotInput,
  type OpenClawListBotPluginsInput,
  type OpenClawListBotPluginsResult,
  type OpenClawListBotSchedulesResult,
  type OpenClawListBotsResult,
  type OpenClawSetBotPausedInput,
  type OpenClawUpdateBotIdentityInput,
  type OpenClawUpsertBotScheduleInput,
  type OpenClawWriteBotMemoryInput,
  type RoomBot,
  RoomError,
  type ScheduledTask,
  type ScheduledTaskError,
  type ScheduledTaskMutationResult,
  type ThreadToolOverrides,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { listAgentTools } from "../mcp/resolveAgentTools.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { formatN9BotMemory, parseN9BotMemory } from "../rooms/n9BotFiles.ts";
import { nextHeartbeatAt } from "../rooms/roomHeartbeat.ts";
import { parseRoomMentions } from "../rooms/roomRouter.ts";
import * as RoomService from "../rooms/RoomService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { previewRuns, toTaskSchedule } from "./botSchedule.ts";
import {
  mergeIdentityMarkdownContent,
  parseIdentityMarkdown,
  sanitizeAgentIdentityLine,
} from "./vendored/src/agents/identity-file.ts";
import { findChatChannelLabel } from "./vendored/src/channels/ids.ts";

const PREVIEW_RUNS = 3;

export class OpenClawBotService extends Context.Service<
  OpenClawBotService,
  {
    readonly listBots: () => Effect.Effect<OpenClawListBotsResult, RoomError>;
    readonly createBot: (input: OpenClawCreateBotInput) => Effect.Effect<OpenClawBot, RoomError>;
    readonly updateBotIdentity: (
      input: OpenClawUpdateBotIdentityInput,
    ) => Effect.Effect<OpenClawBot, RoomError>;
    readonly setBotPaused: (
      input: OpenClawSetBotPausedInput,
    ) => Effect.Effect<OpenClawBot, RoomError>;
    readonly readBotMemory: (
      input: OpenClawBotInput,
    ) => Effect.Effect<OpenClawBotMemory, RoomError>;
    readonly writeBotMemory: (
      input: OpenClawWriteBotMemoryInput,
    ) => Effect.Effect<OpenClawBotMemory, RoomError>;
    readonly listBotSchedules: (
      input: OpenClawBotInput,
    ) => Effect.Effect<OpenClawListBotSchedulesResult, RoomError>;
    readonly upsertBotSchedule: (
      input: OpenClawUpsertBotScheduleInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, RoomError>;
    readonly listBotPlugins: (
      input: OpenClawListBotPluginsInput,
    ) => Effect.Effect<OpenClawListBotPluginsResult, RoomError>;
    readonly bindMcpChannel: (
      input: OpenClawBindMcpChannelInput,
    ) => Effect.Effect<OpenClawBot, RoomError>;
  }
>()("n9/openclaw/OpenClawBotService") {}

const refuse = (code: RoomError["code"], message: string) =>
  Effect.fail(new RoomError({ code, message }));

const fromTaskError = (error: ScheduledTaskError) =>
  new RoomError({ code: "invalid_request", message: error.message });

const identityFields = ["emoji", "theme", "creature", "vibe"] as const;

/** Bot folders can hold any text, so each field is one short line by the time it reaches a client. */
function identityOf(markdown: string | null): OpenClawBotIdentity {
  const parsed = markdown === null ? null : parseIdentityMarkdown(markdown);
  return Object.fromEntries(
    identityFields.flatMap((field) => {
      const value = sanitizeAgentIdentityLine(parsed?.[field] ?? "").slice(0, 200);
      return value.length === 0 ? [] : [[field, value]];
    }),
  );
}

/** OpenClaw only sets fields, so the lines a person changed go first; the rest of the file stays. */
function identityMarkdown(
  markdown: string | null,
  name: string,
  identity: OpenClawBotIdentity,
): string {
  const changed = identityFields.filter((field) => identity[field] !== undefined);
  const kept = (markdown ?? "# IDENTITY.md - Agent Identity\n")
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !changed.some((field) =>
          new RegExp(`^\\s*-\\s*[*_\`]*${field}[*_\`]*\\s*:`, "iu").test(line),
        ),
    )
    .join("\n");
  const text = (field: (typeof identityFields)[number]) =>
    sanitizeAgentIdentityLine(identity[field] ?? "");
  const merged = mergeIdentityMarkdownContent(kept, {
    name,
    emoji: text("emoji"),
    theme: text("theme"),
  });
  const extra = (["creature", "vibe"] as const).flatMap((field) =>
    text(field).length === 0
      ? []
      : [`- ${field === "creature" ? "Creature" : "Vibe"}: ${text(field)}\n`],
  );
  return `${merged}${extra.join("")}`;
}

function lifecycleOf(
  bot: RoomBot,
  memberships: ReadonlyArray<OpenClawBotMembership>,
): OpenClawBotLifecycle {
  const health = new Set(memberships.map(({ member }) => member.health));
  if (health.has("waiting") || memberships.some(({ proposals }) => proposals.length > 0)) {
    return "awaiting_approval";
  }
  if (bot.paused) return "paused";
  if (health.has("stalled")) return "stalled";
  if (health.has("working")) return "working";
  return health.has("crashed") ? "failed" : "idle";
}

const make = Effect.gen(function* () {
  const rooms = yield* RoomService.RoomService;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;

  const membershipsByBot = Effect.fn("OpenClawBotService.membershipsByBot")(function* () {
    const byBot = new Map<string, Array<OpenClawBotMembership>>();
    for (const { summary, member } of yield* rooms.listBotMembers()) {
      if (member.botId === null) continue;
      const membership = {
        roomId: summary.room.id,
        roomName: summary.room.name,
        replyPolicy: summary.room.replyPolicy,
        projectId: summary.room.projectId,
        member,
        proposals: summary.state.pending.filter(
          (entry) => entry.status === "proposal" && entry.targetMemberId === member.memberId,
        ),
      };
      byBot.set(member.botId, [...(byBot.get(member.botId) ?? []), membership]);
    }
    return byBot;
  });

  const describeBot = Effect.fn("OpenClawBotService.describeBot")(function* (
    bot: RoomBot,
    memberships: ReadonlyArray<OpenClawBotMembership>,
  ) {
    const markdown = yield* rooms.readBotFile({
      botId: bot.id,
      fileName: "IDENTITY.md",
    });
    return {
      bot,
      identity: identityOf(markdown),
      lifecycle: lifecycleOf(bot, memberships),
      memberships,
    } satisfies OpenClawBot;
  });

  const describeOne = Effect.fn("OpenClawBotService.describeOne")(function* (bot: RoomBot) {
    return yield* describeBot(bot, (yield* membershipsByBot()).get(bot.id) ?? []);
  });

  const loadBot = Effect.fn("OpenClawBotService.loadBot")(function* (botId: RoomBot["id"]) {
    const bot = (yield* rooms.listBots()).bots.find((candidate) => candidate.id === botId);
    return bot ?? (yield* refuse("not_found", `Bot ${botId} was not found.`));
  });

  const listBots = Effect.fn("OpenClawBotService.listBots")(function* () {
    const { bots } = yield* rooms.listBots();
    const memberships = yield* membershipsByBot();
    return {
      bots: yield* Effect.forEach(bots, (bot) => describeBot(bot, memberships.get(bot.id) ?? [])),
    };
  });

  const saveIdentity = Effect.fn("OpenClawBotService.saveIdentity")(function* (
    bot: RoomBot,
    identity: OpenClawBotIdentity,
  ) {
    const markdown = yield* rooms.readBotFile({
      botId: bot.id,
      fileName: "IDENTITY.md",
    });
    yield* rooms.writeBotFile({
      botId: bot.id,
      fileName: "IDENTITY.md",
      content: identityMarkdown(markdown, bot.name, identity),
    });
  });

  const createBot = Effect.fn("OpenClawBotService.createBot")(function* ({
    identity,
    ...input
  }: OpenClawCreateBotInput) {
    const bot = yield* rooms.createBot(input);
    if (identity !== undefined) yield* saveIdentity(bot, identity);
    return yield* describeOne(bot);
  });

  const updateBotIdentity = Effect.fn("OpenClawBotService.updateBotIdentity")(function* ({
    identity,
    ...input
  }: OpenClawUpdateBotIdentityInput) {
    const bot = yield* rooms.updateBot(input);
    if (identity !== undefined) yield* saveIdentity(bot, identity);
    return yield* describeOne(bot);
  });

  const setBotPaused = Effect.fn("OpenClawBotService.setBotPaused")(function* (
    input: OpenClawSetBotPausedInput,
  ) {
    return yield* describeOne(yield* rooms.setBotPaused(input));
  });

  const readBotMemory = Effect.fn("OpenClawBotService.readBotMemory")(function* ({
    botId,
  }: OpenClawBotInput) {
    yield* loadBot(botId);
    const notes = yield* rooms.listBotNotes(botId);
    return {
      notes,
      memory: formatN9BotMemory(notes.toReversed().map((note) => note.text)),
      instructions: yield* rooms.readBotFile({ botId, fileName: "AGENTS.md" }),
    };
  });

  const writeBotMemory = Effect.fn("OpenClawBotService.writeBotMemory")(function* (
    input: OpenClawWriteBotMemoryInput,
  ) {
    if (input.instructions !== undefined) {
      yield* rooms.writeBotFile({
        botId: input.botId,
        fileName: "AGENTS.md",
        content: input.instructions,
      });
    }
    if (input.memory !== undefined) {
      yield* rooms.replaceBotNotes({ botId: input.botId, texts: parseN9BotMemory(input.memory) });
    }
    return yield* readBotMemory({ botId: input.botId });
  });

  /** Tasks bound to one of the bot's threads, or posting a prompt that wakes it in its room. */
  const tasksOf = Effect.fn("OpenClawBotService.tasksOf")(function* (
    bot: RoomBot,
    memberships: ReadonlyArray<OpenClawBotMembership>,
  ) {
    const threadIds = new Set(
      memberships.flatMap(({ member }) => [
        member.threadId,
        ...member.threads.map((thread) => thread.threadId),
      ]),
    );
    const policies = new Map(memberships.map(({ roomId, replyPolicy }) => [roomId, replyPolicy]));
    const wakesBot = (task: ScheduledTask) => {
      const policy = task.roomId === undefined ? undefined : policies.get(task.roomId);
      if (policy === undefined) return false;
      const { everyone, names } = parseRoomMentions(task.prompt, [bot]);
      return policy === "all" || everyone || names.length > 0;
    };
    const { tasks } = yield* scheduledTasks.list().pipe(Effect.mapError(fromTaskError));
    return tasks.filter(
      (task: ScheduledTask) =>
        (task.threadId !== null && threadIds.has(task.threadId)) || wakesBot(task),
    );
  });

  const listBotSchedules = Effect.fn("OpenClawBotService.listBotSchedules")(function* ({
    botId,
  }: OpenClawBotInput) {
    const bot = yield* loadBot(botId);
    const memberships = (yield* membershipsByBot()).get(botId) ?? [];
    const now = yield* DateTime.now;
    const heartbeats = memberships.map((membership): OpenClawBotSchedule => {
      const nextRuns: Array<string> = [];
      let cursor: DateTime.DateTime = DateTime.setZone(now, DateTime.zoneMakeLocal());
      while (membership.member.heartbeat !== undefined && nextRuns.length < PREVIEW_RUNS) {
        const next = nextHeartbeatAt(membership.member.heartbeat, cursor);
        if (next === null) break;
        nextRuns.push(DateTime.formatIso(next));
        cursor = next;
      }
      return { source: "heartbeat", membership, nextRuns };
    });
    const tasks = (yield* tasksOf(bot, memberships)).map((task): OpenClawBotSchedule => ({
      source: "task",
      task,
      nextRuns: task.enabled ? previewRuns(task.schedule, task.nextRunAt, PREVIEW_RUNS) : [],
    }));
    return { schedules: [...heartbeats, ...tasks] };
  });

  const upsertBotSchedule = Effect.fn("OpenClawBotService.upsertBotSchedule")(function* (
    input: OpenClawUpsertBotScheduleInput,
  ) {
    const bot = yield* loadBot(input.botId);
    const memberships = (yield* membershipsByBot()).get(input.botId) ?? [];
    const membership = memberships.find(({ roomId }) => roomId === input.roomId);
    if (membership === undefined) {
      return yield* refuse("not_found", `${bot.name} is not in that room.`);
    }
    const schedule = toTaskSchedule(input.schedule);
    if (schedule === null) {
      return yield* refuse(
        "invalid_request",
        "N9 runs a task once, every so many minutes, or at a time of day on chosen weekdays. This schedule is none of those.",
      );
    }
    if (
      input.id !== undefined &&
      !(yield* tasksOf(bot, memberships)).some((task) => task.id === input.id)
    ) {
      return yield* refuse("not_found", `${bot.name} has no such scheduled task.`);
    }
    // The room only wakes the bots a prompt names, so an unaddressed one would reach nobody.
    const addressed = parseRoomMentions(input.prompt, [bot]).names.length > 0;
    return yield* scheduledTasks
      .upsert({
        ...(input.id === undefined ? {} : { id: input.id, requireExisting: true }),
        title: input.title,
        prompt: addressed ? input.prompt : `@${bot.name} ${input.prompt}`,
        enabled: input.enabled,
        schedule,
        projectId: membership.projectId,
        roomId: input.roomId,
        workspaceStrategy: { type: "root" },
        modelSelection: bot.defaultModel,
        runtimeMode: bot.runtimeModeLimit,
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      })
      .pipe(Effect.mapError(fromTaskError));
  });

  const pluginsOf = Effect.fn("OpenClawBotService.pluginsOf")(function* (
    bot: RoomBot,
    projectId: OpenClawListBotPluginsInput["projectId"],
  ) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not read settings for a bot", { cause })),
      Effect.mapError(
        () => new RoomError({ code: "internal", message: "Could not read settings." }),
      ),
    );
    const { mcpServers, skills } = listAgentTools({
      settings,
      projectId: projectId ?? null,
      overrides: bot.toolOverrides,
      providers: yield* providers.getProviders,
    });
    const servers = bot.toolOverrides.mcpServers ?? {};
    const skillSwitches = bot.toolOverrides.skills ?? {};
    const switchOf = (switches: Readonly<Record<string, boolean>>, name: string) =>
      Object.hasOwn(switches, name) ? switches[name]! : null;
    return [
      ...mcpServers.map((server): OpenClawBotPlugin => ({
        kind: "mcp",
        name: server.name,
        summary: server.summary,
        settingsEnabled: server.settingsEnabled,
        override: switchOf(servers, server.name),
        enabled: server.enabled,
      })),
      ...skills.map((skill): OpenClawBotPlugin => ({
        kind: "skill",
        name: skill.name,
        summary: skill.description ?? "",
        settingsEnabled: skill.settingsEnabled,
        override: switchOf(skillSwitches, skill.name),
        enabled: skill.enabled,
      })),
    ];
  });

  const listBotPlugins = Effect.fn("OpenClawBotService.listBotPlugins")(function* (
    input: OpenClawListBotPluginsInput,
  ) {
    return { plugins: yield* pluginsOf(yield* loadBot(input.botId), input.projectId) };
  });

  const bindMcpChannel = Effect.fn("OpenClawBotService.bindMcpChannel")(function* (
    input: OpenClawBindMcpChannelInput,
  ) {
    const bot = yield* loadBot(input.botId);
    const known = (yield* pluginsOf(bot, input.projectId)).some(
      (plugin) => plugin.kind === input.kind && plugin.name === input.name,
    );
    const key = input.kind === "mcp" ? "mcpServers" : "skills";
    const { [input.name]: _previous, ...rest } = bot.toolOverrides[key] ?? {};
    // Dropping a switch stays possible after its server or skill is gone.
    if (!known && input.enabled !== null) {
      const channel = findChatChannelLabel(input.name);
      return yield* refuse(
        "not_found",
        channel === undefined
          ? `N9 has no ${input.kind === "mcp" ? "MCP server" : "skill"} named ${input.name}. Add it in Settings first.`
          : `N9 does not connect bots to ${channel}.`,
      );
    }
    const toolOverrides: ThreadToolOverrides = {
      ...bot.toolOverrides,
      [key]: input.enabled === null ? rest : { ...rest, [input.name]: input.enabled },
    };
    return yield* describeOne(
      yield* rooms.setBotToolOverrides({ botId: input.botId, toolOverrides }),
    );
  });

  return OpenClawBotService.of({
    listBots,
    createBot,
    updateBotIdentity,
    setBotPaused,
    readBotMemory,
    writeBotMemory,
    listBotSchedules,
    upsertBotSchedule,
    listBotPlugins,
    bindMcpChannel,
  });
});

export const layer = Layer.effect(OpenClawBotService, make);
