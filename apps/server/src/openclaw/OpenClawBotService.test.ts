// 职责：OpenClawBotService 十个操作的集成测试：真实 SQLite、RoomService 与 ScheduledTaskService，只替换线程派发。
// 边界：不启动任何 Agent；Bot 目录与数据库都在临时目录。
// 不变量：一个计划到点只开始一次运行；Bot 目录里的文件改不了暂停、开关与权限上限。
// oxlint-disable n9code/no-mock-soup-in-tests -- 要证明到点只开始一次运行，必须用真实的房间与定时服务并记录线程派发；其余替身只为满足依赖，从不被调用。
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type BotId,
  type ModelSelection,
  type OrchestrationV2Command,
  ProjectId,
  type RuntimeMode,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable effecttsgo/node-builtin-import -- Tests write real bot folders to check links and paths.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { sendUnlessBotPaused } from "../mcp/threadAccess.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import { testDatabase } from "../rooms/testDatabase.testkit.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as RoomService from "../rooms/RoomService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as OpenClawBotService from "./OpenClawBotService.ts";

const projectId = ProjectId.make("project:bots");
const hostThread = ThreadId.make("thread:host");
const model = { instanceId: "claudeAgent", model: "claude-haiku-5-5" } as unknown as ModelSelection;

type Dispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const withBots = <A, E>(
  use: (input: {
    readonly bots: OpenClawBotService.OpenClawBotService["Service"];
    readonly rooms: RoomService.RoomService["Service"];
    readonly tasks: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly started: Queue.Queue<Dispatch>;
    readonly root: string;
  }) => Effect.Effect<A, E>,
  options: {
    /** Read on every check; true while the bot's thread has a run going. */
    readonly busy?: Ref.Ref<boolean>;
    /** Starts on this folder's files, as a server does after the last one was killed. */
    readonly from?: string;
  } = {},
) =>
  Effect.gen(function* () {
    // Before the scheduler starts: it would otherwise tick through every second since 1970.
    yield* TestClock.setTime(Date.parse("2026-12-14T01:00:00.000Z"));
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-openclaw-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
    );
    if (options.from !== undefined) NodeFS.cpSync(options.from, root, { recursive: true });
    const started = yield* Queue.unbounded<Dispatch>();
    const modes = new Map<string, RuntimeMode>([[hostThread, "full-access"]]);
    const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Effect.succeed({
          id: threadId,
          projectId,
          title: threadId,
          runtimeMode: modes.get(threadId) ?? "full-access",
          archivedAt: null,
          deletedAt: null,
          interactionMode: "default",
          modelSelection: model,
          branch: null,
          worktreePath: null,
        } as never),
      getThreadRecords: () =>
        Effect.map(
          options.busy === undefined ? Effect.succeed(false) : Ref.get(options.busy),
          (busy) =>
            ({
              runs: busy ? [{ status: "running" }] : [],
              runtimeRequests: [],
              providerThreads: [],
              turnItems: [],
              messages: [],
            }) as never,
        ),
      getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
      sendToThread: ({ text }) =>
        Queue.offer(started, { text } as Dispatch).pipe(Effect.as({} as never)),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "thread.create") modes.set(command.threadId, command.runtimeMode);
          if (command.type === "message.dispatch") yield* Queue.offer(started, command);
          return { sequence: 1, storedEvents: [] } as never;
        }),
      streamDomainEventsFrom: () => Stream.empty,
    });
    const database = testDatabase(NodePath.join(root, "statev2.sqlite"));
    const settings = ServerSettings.layerTest({
      defaultModelSelection: model,
      mcpServers: {
        github: { enabled: true, transport: { type: "stdio", command: "gh-mcp" } },
        figma: { enabled: false, transport: { type: "http", url: "https://mcp.example.com" } },
      },
    });
    const infrastructure = Layer.mergeAll(
      database,
      NodeCrypto.layer,
      settings,
      ProviderRegistry.layerEmpty,
      threads,
    );
    const rooms = RoomService.layerWithOptions({
      botsRootDir: NodePath.join(root, "n9-bots"),
    }).pipe(Layer.provideMerge(infrastructure));
    const tasks = ScheduledTaskService.layer.pipe(
      Layer.provideMerge(rooms),
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: root }),
          Layer.mock(SecretRequests.SecretRequests)({}),
        ),
      ),
    );
    const migrated = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
    return yield* Effect.gen(function* () {
      const service = yield* OpenClawBotService.OpenClawBotService;
      const roomService = yield* RoomService.RoomService;
      const tasks = yield* ScheduledTaskService.ScheduledTaskService;
      return yield* use({ bots: service, rooms: roomService, tasks, started, root });
    }).pipe(
      Effect.provide(
        OpenClawBotService.layer.pipe(Layer.provideMerge(tasks), Layer.provide(migrated)),
      ),
    );
  }).pipe(Effect.scoped);

const newBot = {
  name: "Architect",
  persona: "Reviews designs.",
  defaultModel: model,
  runtimeModeLimit: "approval-required",
} as const;

const roomWith = (rooms: RoomService.RoomService["Service"], botId: BotId) =>
  Effect.gen(function* () {
    const { room } = yield* rooms.createRoom({
      name: "daily",
      projectId,
      hostThreadId: hostThread,
      replyPolicy: "mentions",
      handoffLimit: 4,
    });
    yield* rooms.addMember({ roomId: room.id, botId });
    return room.id;
  });

it.effect("edits identity, memory and switches in N9's own stores", () =>
  withBots(({ bots, rooms, root }) =>
    Effect.gen(function* () {
      const created = yield* bots.createBot({ ...newBot, identity: { emoji: "🏛", vibe: "calm" } });
      const { bot } = created;
      assert.deepStrictEqual(created.identity, { emoji: "🏛", vibe: "calm" });
      assert.strictEqual(created.lifecycle, "idle");
      const folder = NodePath.join(root, "n9-bots", bot.sourceDir!);
      NodeFS.appendFileSync(NodePath.join(folder, "IDENTITY.md"), "\nMy own words.\n");

      const updated = yield* bots.updateBotIdentity({
        botId: bot.id,
        name: "Planner",
        persona: "Plans.",
        identity: { emoji: "", theme: "blue" },
      });
      assert.strictEqual(updated.bot.persona, "Plans.");
      assert.deepStrictEqual(updated.identity, { theme: "blue", vibe: "calm" });
      const identityFile = NodeFS.readFileSync(NodePath.join(folder, "IDENTITY.md"), "utf8");
      assert.include(identityFile, "- Name: Planner");
      assert.include(identityFile, "My own words.");

      yield* rooms.addBotNote({ botId: bot.id, text: "keep me", source: "bot" });
      yield* rooms.addBotNote({ botId: bot.id, text: "drop me", source: "person" });
      const written = yield* bots.writeBotMemory({
        botId: bot.id,
        memory: "# Memory\n\n- added\n- keep me\n",
        instructions: "Read the plan first.",
      });
      assert.sameMembers(
        written.notes.map((note) => `${note.source}:${note.text}`),
        ["bot:keep me", "person:added"],
      );
      assert.strictEqual(written.instructions, "Read the plan first.");
      assert.deepStrictEqual(
        (yield* rooms.listBotNotes(bot.id)).map((note) => note.text),
        written.notes.map((note) => note.text),
      );
      assert.notInclude(NodeFS.readFileSync(NodePath.join(folder, "MEMORY.md"), "utf8"), "drop me");

      const bind = (name: string, enabled: boolean | null) =>
        bots.bindMcpChannel({ botId: bot.id, kind: "mcp", name, enabled });
      yield* bind("github", false);
      const bound = yield* bind("figma", true);
      assert.deepStrictEqual(bound.bot.toolOverrides, {
        mcpServers: { github: false, figma: true },
      });
      const listed = yield* bots.listBotPlugins({ botId: bot.id });
      assert.deepStrictEqual(
        listed.plugins.map(({ name, settingsEnabled, override, enabled }) => [
          name,
          settingsEnabled,
          override,
          enabled,
        ]),
        [
          ["figma", false, true, true],
          ["github", true, false, false],
        ],
      );
      yield* bind("github", null);
      assert.deepStrictEqual((yield* bots.listBots()).bots[0]!.bot.toolOverrides, {
        mcpServers: { figma: true },
      });
      assert.include((yield* Effect.flip(bind("slack", true))).message, "Slack");
      assert.include((yield* Effect.flip(bind("nope", true))).message, "Settings");
    }),
  ),
);

it.effect("a bot's folder cannot resume it, widen it or reach outside itself", () =>
  withBots(({ bots, root }) =>
    Effect.gen(function* () {
      const { bot } = yield* bots.createBot(newBot);
      yield* bots.setBotPaused({ botId: bot.id, paused: true });
      const folder = NodePath.join(root, "n9-bots", bot.sourceDir!);
      const secret = NodePath.join(root, "outside.md");
      NodeFS.writeFileSync(secret, "- Emoji: leaked\n");
      NodeFS.symlinkSync(secret, NodePath.join(folder, "IDENTITY.md"));
      NodeFS.writeFileSync(
        NodePath.join(folder, "bot.json"),
        JSON.stringify({
          id: bot.id,
          name: bot.name,
          paused: false,
          admin: true,
          runtimeModeLimit: "full-access",
          toolOverrides: { mcpServers: { figma: true } },
        }),
      );
      const [read] = (yield* bots.listBots()).bots;
      assert.isTrue(read!.bot.paused);
      assert.isFalse(read!.bot.admin);
      assert.strictEqual(read!.bot.runtimeModeLimit, "approval-required");
      assert.deepStrictEqual(read!.bot.toolOverrides, {});
      assert.deepStrictEqual(read!.identity, {});
      yield* Effect.flip(bots.updateBotIdentity({ botId: bot.id, identity: { emoji: "x" } }));
      assert.strictEqual(NodeFS.readFileSync(secret, "utf8"), "- Emoji: leaked\n");
    }),
  ),
);

it.effect("runs a bot's schedule once per slot, through the room, and holds it while paused", () =>
  withBots(({ bots, rooms, started }) =>
    Effect.gen(function* () {
      const { bot } = yield* bots.createBot(newBot);
      const input = {
        botId: bot.id,
        title: "Patrol",
        prompt: "Check the build.",
        enabled: true,
        schedule: { kind: "every", everyMs: 60_000 },
      } as const;
      const roomId = yield* roomWith(rooms, bot.id);
      const { task } = yield* bots.upsertBotSchedule({ ...input, roomId });
      assert.strictEqual(task.prompt, "@Architect Check the build.");
      const edited = yield* bots.upsertBotSchedule({
        ...input,
        roomId,
        id: task.id,
        prompt: "@Architect check main.",
      });
      assert.strictEqual(edited.task.id, task.id);
      const { schedules } = yield* bots.listBotSchedules({ botId: bot.id });
      assert.deepStrictEqual(
        schedules.map((schedule) => [schedule.source, schedule.nextRuns.length]),
        [
          ["heartbeat", 0],
          ["task", 3],
        ],
      );

      yield* TestClock.adjust("66 seconds");
      const first = yield* Queue.take(started);
      assert.include(first.text, "check main.");
      assert.strictEqual(yield* Queue.size(started), 0);
      yield* TestClock.adjust("60 seconds");
      yield* Queue.take(started);
      assert.strictEqual(yield* Queue.size(started), 0);

      yield* bots.setBotPaused({ botId: bot.id, paused: true });
      // Timed runs are skipped, not saved up; what a person sends waits.
      yield* TestClock.adjust("180 seconds");
      const paused = (yield* bots.listBotSchedules({ botId: bot.id })).schedules[1]!;
      assert.strictEqual(
        paused.source === "task" ? paused.task.lastRunError : null,
        "Bot paused: Architect",
      );
      assert.lengthOf((yield* rooms.getRoom(roomId)).state.pending, 0);
      yield* bots.upsertBotSchedule({
        ...input,
        roomId,
        id: task.id,
        enabled: false,
      });
      const member = (yield* rooms.getRoom(roomId)).members.find(({ kind }) => kind === "bot")!;
      const refused = yield* Effect.flip(
        sendUnlessBotPaused(rooms, member.threadId, Effect.die("an agent's message got through")),
      );
      assert.strictEqual(refused.code, "thread_not_sendable");
      assert.include(refused.message, "Bot paused: Architect");
      yield* rooms.postHumanMessage({ roomId, text: "@Architect one" });
      yield* rooms.postHumanMessage({ roomId, text: "@Architect two" });
      assert.strictEqual(yield* Queue.size(started), 0);
      assert.strictEqual((yield* bots.listBots()).bots[0]!.lifecycle, "paused");
      yield* bots.setBotPaused({ botId: bot.id, paused: false });
      assert.include((yield* Queue.take(started)).text, "one");
      assert.include((yield* Queue.take(started)).text, "two");
      assert.strictEqual(yield* Queue.size(started), 0);

      const other = yield* bots.createBot({ ...newBot, name: "QA" });
      assert.strictEqual(
        (yield* Effect.flip(bots.upsertBotSchedule({ ...input, botId: other.bot.id, roomId })))
          .code,
        "not_found",
      );
    }),
  ),
);

it.effect("a webhook waiting for a bot survives a killed server and is delivered once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const busy = yield* Ref.make(true);
      const killed = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-killed-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(killed, { recursive: true, force: true })),
      );
      yield* withBots(
        ({ bots, rooms, tasks, started, root }) =>
          Effect.gen(function* () {
            const { bot } = yield* bots.createBot(newBot);
            const roomId = yield* roomWith(rooms, bot.id);
            const member = (yield* rooms.getRoom(roomId)).members.find(
              ({ kind }) => kind === "bot",
            )!;
            const { task } = yield* tasks.upsert({
              title: "Hook",
              prompt: "Look at {{body.id}}",
              enabled: true,
              schedule: { type: "webhook" },
              projectId,
              threadId: member.threadId,
              workspaceStrategy: { type: "root" },
              modelSelection: model,
              runtimeMode: "approval-required",
              interactionMode: "default",
            });
            for (const id of ["first", "second"]) {
              const bodyText = JSON.stringify({ id });
              const accepted = yield* tasks.triggerWebhook({
                hookId: task.id,
                token: task.webhook!.path.split("/").at(-1)!,
                method: "POST",
                path: `/api/hooks/${task.id}`,
                query: "",
                headers: { "content-type": "application/json" },
                body: new TextEncoder().encode(bodyText),
                bodyText,
              });
              assert.strictEqual(accepted._tag, "accepted");
            }
            yield* TestClock.adjust("30 seconds");
            assert.strictEqual(yield* Queue.size(started), 0);
            // The files as they are mid-wait: no shutdown step ran.
            NodeFS.cpSync(root, killed, { recursive: true });
          }),
        { busy },
      );
      yield* withBots(
        ({ bots, started }) =>
          Effect.gen(function* () {
            const botId = (yield* bots.listBots()).bots[0]!.bot.id;
            yield* TestClock.adjust("30 seconds");
            assert.strictEqual(yield* Queue.size(started), 0);
            yield* bots.setBotPaused({ botId, paused: true });
            yield* Ref.set(busy, false);
            yield* TestClock.adjust("30 seconds");
            assert.strictEqual(yield* Queue.size(started), 0);
            yield* bots.setBotPaused({ botId, paused: false });
            yield* TestClock.adjust("30 seconds");
            assert.include((yield* Queue.take(started)).text, "first");
            assert.include((yield* Queue.take(started)).text, "second");
            yield* TestClock.adjust("60 seconds");
            assert.strictEqual(yield* Queue.size(started), 0);
          }),
        { busy, from: killed },
      );
    }),
  ),
);
