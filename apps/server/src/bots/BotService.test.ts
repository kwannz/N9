// 职责：BotService 生命周期集成测试：鉴权、版本化创建、显式升级、房间成员传播与会话轮换。
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  BotId,
  CommandId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  RoomId,
  ThreadId,
  type AuthEnvironmentScope,
  type BotTemplateSpec,
  type ManagedPolicySummary,
  type ServerProvider,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpGateway from "../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as RoomWriteLock from "../rooms/RoomWriteLock.ts";
import { applyPendingThreadModelSelections } from "../rooms/modelPropagation.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotService from "./BotService.ts";
import * as BotTemplateService from "./BotTemplateService.ts";
import * as RoomMemberService from "../rooms/RoomMemberService.ts";
import { IsolatedTurnSessionPort } from "../rooms/round/IsolatedTurnSessionPort.ts";
import { CurrentCaller } from "../rooms/access/RoomManagementGuard.ts";

const baseSpec: BotTemplateSpec = {
  persona: "Disciplined engineer",
  defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
  runtimeModeLimit: "approval-required",
  allowMcp: true,
  skills: [],
  seedNotes: ["seed one", "seed two"],
};

const makeOwnerCaller = (
  scopes: ReadonlyArray<AuthEnvironmentScope> = [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
    AuthProvidersManageScope,
  ],
) => ({
  kind: "ws_session" as const,
  sessionId: AuthSessionId.make("sess-owner"),
  scopes,
});

const insertRoom = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  ceiling: string,
  hostThreadId = "thread:room-host",
  projectId = ProjectId.make("proj:test"),
) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO rooms (
        room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation,
        metadata_version, paused, archived_at, project_binding, created_at, updated_at
      ) VALUES (
        ${roomId}, 'Room', 'User', ${hostThreadId}, 'mentions', 4, ${ceiling},
        '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
        0, 0, 0, 0, NULL, 'project', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
    yield* sql`
      INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
      VALUES (${roomId}, ${projectId}, 'read-write', '2026-01-01T00:00:00.000Z', 0)
    `;
    yield* sql`
      INSERT OR REPLACE INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        ${hostThreadId}, ${projectId}, 'Host', 'n9', ${ceiling}, 'default',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
      )
    `;
  });

const insertLegacyRoom = (sql: SqlClient.SqlClient, roomId: RoomId, ceiling: string) =>
  sql`
    INSERT INTO rooms (
      room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
      runtime_mode_ceiling, orchestration_json, epoch, route_generation,
      metadata_version, paused, archived_at, project_binding, created_at, updated_at
    ) VALUES (
      ${roomId}, 'Legacy Room', 'User', NULL, 'mentions', 4, ${ceiling},
      '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
      0, 0, 0, 0, NULL, 'legacy', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    )
  `;

const insertProject = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId = ProjectId.make("proj:test"),
  workspaceRoot = "/tmp/repo",
) =>
  sql`
    INSERT INTO projection_projects (
      project_id, title, has_custom_title, workspace_root, default_model_selection_json,
      default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
      tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, 'Repo', 0, ${workspaceRoot},
      '{"instanceId":"n9","model":"deepseek-chat"}',
      NULL, 0, NULL, NULL, '[]',
      '[]', NULL, NULL,
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;

const makeFakeThreads = () => {
  const commands: Array<Record<string, unknown>> = [];
  const busyThreads = new Set<string>();
  const shells = new Map<
    string,
    {
      deletedAt: string | null;
      modelSelection?: Record<string, unknown>;
      runtimeMode: string;
      projectId: string;
    }
  >();
  const service = {
    dispatch: (command: Record<string, unknown>) =>
      Effect.gen(function* () {
        if (
          command["type"] === "thread.model-selection.set" &&
          busyThreads.has(String(command["threadId"]))
        ) {
          return yield* new Orchestrator.OrchestratorProviderSelectionBusyError({
            commandId: command["commandId"] as CommandId,
            threadId: command["threadId"] as ThreadId,
          });
        }
        commands.push(command);
        if (command["type"] === "thread.create") {
          shells.set(String(command["threadId"]), {
            deletedAt: null,
            ...(command["modelSelection"] === undefined
              ? {}
              : { modelSelection: command["modelSelection"] as Record<string, unknown> }),
            runtimeMode: String(command["runtimeMode"]),
            projectId: String(command["projectId"]),
          });
        }
        if (command["type"] === "thread.model-selection.set") {
          const shell = shells.get(String(command["threadId"]));
          if (shell !== undefined) {
            shell.modelSelection = command["modelSelection"] as Record<string, unknown>;
          }
        }
        if (command["type"] === "thread.runtime-mode.set") {
          const shell = shells.get(String(command["threadId"]));
          if (shell !== undefined) {
            shell.runtimeMode = String(command["runtimeMode"]);
          }
        }
        return { sequence: commands.length, storedEvents: [] };
      }),
    getThreadShell: (threadId: string) => Effect.succeed(shells.get(threadId) ?? null),
    getThreadRecords: (threadId: string) =>
      Effect.succeed({
        thread: shells.get(threadId) ?? null,
        runs: [],
        providerThreads: [],
        providerTurns: [],
      }),
  };
  return { busyThreads, commands, shells, service };
};

const insertRoomDispatch = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  input: { readonly dispatchId: string; readonly threadId: string },
) =>
  Effect.gen(function* () {
    const now = "2026-01-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO room_dispatch_bindings (
        binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
        version, closed, state_json, created_at, updated_at
      ) VALUES (
        ${`binding:${input.dispatchId}`}, ${roomId}, 'owner', NULL, 1, ${input.dispatchId}, 1,
        1, 0, '{}', ${now}, ${now}
      )
    `;
    yield* sql`
      INSERT INTO room_dispatch_attempts (
        dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
        lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
        placement_status, cleanup_state, created_at, updated_at
      ) VALUES (
        ${input.dispatchId}, ${`binding:${input.dispatchId}`}, ${roomId}, NULL, 'T1', 1, 'running', 1,
        NULL, 0, 1, 'null', 'proj:test', ${input.threadId}, 'placed', 'none', ${now}, ${now}
      )
    `;
  });

const testProvider = {
  instanceId: ProviderInstanceId.make("n9"),
  driver: ProviderDriverKind.make("n9"),
  displayName: "N9 Harness",
  enabled: true,
  installed: true,
  status: "ready",
  availability: "available",
  auth: { status: "authenticated" },
  models: [
    {
      slug: "deepseek-chat",
      name: "DeepSeek Chat",
      aliases: ["deepseek-flash"],
      isCustom: false,
      isDefault: true,
      capabilities: null,
    },
    {
      slug: "deepseek-reasoner",
      name: "DeepSeek Reasoner",
      aliases: ["r1"],
      isCustom: true,
      capabilities: null,
    },
  ],
  workspaceSnapshots: [
    {
      cwd: "/tmp/repo",
      checkedAt: "2026-01-01T00:00:00.000Z",
      models: [
        {
          slug: "deepseek-chat",
          name: "DeepSeek Chat",
          aliases: ["deepseek-flash"],
          isCustom: false,
          capabilities: null,
        },
        {
          slug: "workspace-only",
          name: "Workspace Only",
          isCustom: false,
          capabilities: null,
        },
      ],
      slashCommands: [],
      skills: [],
    },
  ],
} as unknown as ServerProvider;

const makeHarness = (options?: {
  readonly managedPolicy?: ManagedPolicySummary;
  readonly mcpTracker?: {
    readonly revoked: Array<string>;
    readonly cleared: Array<string>;
    readonly forgotten: Array<string>;
  };
  readonly lockTracker?: Array<string>;
  readonly stoppedIsolatedRooms?: Array<RoomId>;
  readonly settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly providers?: ReadonlyArray<ServerProvider>;
}) => {
  const fakeThreads = makeFakeThreads();
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const threadsLayer = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    fakeThreads.service as unknown as ThreadManagementService.ThreadManagementService["Service"],
  );
  const writeLockLayer =
    options?.lockTracker === undefined
      ? RoomWriteLock.layer
      : Layer.sync(RoomWriteLock.RoomWriteLock, () => {
          const base = RoomWriteLock.makeRoomWriteLock();
          return {
            withRoomWrite: (lockKey, effect) =>
              Effect.suspend(() => {
                options.lockTracker!.push(lockKey);
                return base.withRoomWrite(lockKey, effect);
              }),
          };
        });
  const isolatedSessionsLayers =
    options?.stoppedIsolatedRooms === undefined
      ? []
      : [
          Layer.succeed(IsolatedTurnSessionPort, {
            stopSessionsForRoom: (roomId: RoomId) =>
              Effect.sync(() => {
                options.stoppedIsolatedRooms!.push(roomId);
                return [];
              }),
          } as never),
        ];
  const mcpLayers =
    options?.mcpTracker === undefined
      ? []
      : [
          Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
            revokeThread: (threadId: string) =>
              Effect.sync(() => {
                options.mcpTracker!.revoked.push(threadId);
              }),
          } as never),
          Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
            clearMcpSession: (threadId: string) =>
              Effect.sync(() => {
                options.mcpTracker!.cleared.push(threadId);
              }),
          } as never),
          Layer.succeed(McpGateway.McpGateway, {
            forgetThread: (threadId: string) =>
              Effect.sync(() => {
                options.mcpTracker!.forgotten.push(threadId);
              }),
          } as never),
        ];
  const shared = Layer.mergeAll(
    sqlite,
    writeLockLayer,
    threadsLayer,
    ...isolatedSessionsLayers,
    ...mcpLayers,
    ServerSettings.layerTest(
      options?.settingsOverrides === undefined
        ? {
            providerInstances: {
              [ProviderInstanceId.make("n9")]: {
                driver: ProviderDriverKind.make("n9"),
                enabled: true,
                config: {},
              },
            },
          }
        : Object.assign(
            {
              providerInstances: {
                [ProviderInstanceId.make("n9")]: {
                  driver: ProviderDriverKind.make("n9"),
                  enabled: true,
                  config: {},
                },
              },
            },
            options.settingsOverrides,
          ),
      options?.managedPolicy,
    ),
    ProviderRegistryMock.layer(options?.providers ?? [testProvider]),
  );
  const layer = Layer.mergeAll(
    shared,
    BotTemplateService.layer.pipe(Layer.provide(shared)),
    BotService.layer.pipe(Layer.provide(shared)),
    RoomMemberService.layer.pipe(Layer.provide(shared)),
  );
  return {
    layer,
    busyThreads: fakeThreads.busyThreads,
    commands: fakeThreads.commands,
    shells: fakeThreads.shells,
    threads: fakeThreads.service,
  };
};

const roomId = RoomId.make("room:test");

describe("BotService", () => {
  it.effect("fails closed without an authenticated caller and rejects bot callers", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const service = yield* BotService.BotService;
      const missing = yield* service.list({}).pipe(Effect.flip);
      expect(missing.code).toBe("forbidden");
      const botCaller = yield* service.list({}).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "bot_mcp",
          threadId: ThreadId.make("thread:denied"),
        }),
        Effect.exit,
      );
      expect(botCaller._tag).toBe("Failure");
      const wrongScope = yield* service.addNote({ botId: "bot:missing", text: "denied" }).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "ws_session",
          sessionId: AuthSessionId.make("sess-owner"),
          scopes: [AuthOrchestrationReadScope],
        }),
        Effect.flip,
      );
      expect(wrongScope.code).toBe("forbidden");
      const allowed = yield* service.list({}).pipe(
        Effect.provideService(CurrentCaller, {
          kind: "ws_session",
          sessionId: AuthSessionId.make("sess-owner"),
          scopes: [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
            AuthProvidersManageScope,
          ],
        }),
      );
      expect(allowed.bots).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("creates from active template versions and upgrades explicitly", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;

      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const first = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
        commandId: CommandId.make("cmd-create-bot"),
      });
      expect(first.botId.startsWith("bot:")).toBe(true);
      expect(first.pinnedVersion).toBe(1);
      expect((yield* bots.listNotes({ botId: first.botId })).notes).toHaveLength(2);

      const replay = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
        commandId: CommandId.make("cmd-create-bot"),
      });
      expect(replay).toEqual(first);

      const duplicate = yield* bots
        .create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Scout",
          copySeedNotes: true,
        })
        .pipe(Effect.flip);
      expect(duplicate.code).toBe("conflict");

      const v2 = yield* templates.update({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        spec: { ...baseSpec, persona: "Updated engineer" },
      });
      const unchanged = yield* bots.get({ botId: first.botId });
      expect(unchanged.baseline.persona).toBe("Disciplined engineer");
      expect(v2.headVersion).toBe(2);

      const upgraded = yield* bots.upgrade({
        botId: first.botId,
        targetVersion: 2,
        expectedPinnedVersion: 1,
      });
      expect(upgraded.pinnedVersion).toBe(2);
      expect(upgraded.baseline.persona).toBe("Updated engineer");

      const stale = yield* bots
        .upgrade({ botId: first.botId, targetVersion: 2, expectedPinnedVersion: 1 })
        .pipe(Effect.flip);
      expect(stale.code).toBe("conflict");

      yield* bots.remove({ botId: first.botId });
      const listed = yield* bots.list({ includeDeleted: true });
      expect(listed.bots.some((bot) => bot.botId === first.botId && bot.status === "deleted")).toBe(
        true,
      );
      yield* bots.restore({ botId: first.botId });
      expect((yield* bots.get({ botId: first.botId })).status).toBe("active");
      const hard = yield* bots.remove({ botId: first.botId, mode: "hard" });
      expect(hard.deletedAt).toBeNull();
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("propagates configuration updates to active room members and clamps threads", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;

      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      expect(member.sourceBotId).toBe(bot.botId);
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:room-one', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`UPDATE room_member_instances SET current_thread_id = 'thread:room-one' WHERE room_id = ${roomId} AND instance_id = ${member.instanceId}`;
      harness.shells.set("thread:room-one", {
        deletedAt: null,
        runtimeMode: "full-access",
        projectId: "proj:test",
      });
      const before = yield* sql<{ readonly route_generation: number }>`
        SELECT route_generation FROM rooms WHERE room_id = ${roomId}
      `;
      const updated = yield* bots.update({
        botId: bot.botId,
        name: "Scout Two",
        overrides: { runtimeModeLimit: { mode: "override", value: "approval-required" } },
      });
      expect(updated.name).toBe("Scout Two");
      const after = yield* sql<{ readonly route_generation: number }>`
        SELECT route_generation FROM rooms WHERE room_id = ${roomId}
      `;
      expect(after[0]!.route_generation).toBeGreaterThan(before[0]!.route_generation);
      expect(
        harness.commands.some((command) => command["type"] === "thread.runtime-mode.set"),
      ).toBe(true);
      const blocked = yield* bots.remove({ botId: bot.botId, mode: "hard" }).pipe(Effect.flip);
      expect(blocked.code).toBe("conflict");
      const overBudget = yield* bots
        .addNote({ botId: bot.botId, text: "x".repeat(16 * 1024 + 1) })
        .pipe(Effect.flip);
      expect(overBudget.code).toBe("invalid_request");
      yield* sql`PRAGMA foreign_keys = ON`;
      yield* sql`DELETE FROM rooms WHERE room_id = ${roomId}`;
      expect((yield* bots.get({ botId: bot.botId })).status).toBe("active");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("runs standalone sessions with explicit rotate and idempotent sends", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const created = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const sent = yield* bots.sendMessage({
        botId: created.botId,
        text: "hello",
        commandId: CommandId.make("cmd-send-1"),
      });
      const replay = yield* bots.sendMessage({
        botId: created.botId,
        text: "hello",
        commandId: CommandId.make("cmd-send-1"),
      });
      expect(replay).toEqual(sent);
      const rotated = yield* bots.rotateSession({ botId: created.botId });
      expect(rotated.threadId).not.toBe(sent.threadId);
      expect(created.standaloneThreadId).toBeNull();
      const note = yield* bots.addNote({ botId: created.botId, text: "memory" });
      expect(note.text).toBe("memory");
      const removed = yield* bots.remove({ botId: created.botId });
      expect(removed.mode).toBe("soft");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("delivers Bot identity and shared memory to the standalone provider context", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* bots.addNote({ botId: bot.botId, text: "remember across rooms" });
      yield* bots.sendMessage({ botId: bot.botId, text: "hello" });
      const dispatch = harness.commands.find((command) => command["type"] === "message.dispatch");
      expect(dispatch).toBeDefined();
      const context = dispatch!["context"] as {
        readonly records: ReadonlyArray<{
          readonly kind?: string;
          readonly payload?: { readonly text?: string };
        }>;
      };
      const record = context.records.find((candidate) => candidate.kind === "n9-bot-context");
      expect(record).toBeDefined();
      expect(record!.payload!.text).toContain("Disciplined engineer");
      expect(record!.payload!.text).toContain("remember across rooms");
      expect(record!.payload!.text).toContain("seed one");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("syncs only threads still following the old effective default model", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;

      yield* insertRoom(sql, roomId, "approval-required");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:follow', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:other', 'mounted', 'active', 'thread:user', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:alias', 'mounted', 'active', 'thread:alias', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:deleted', 'mounted', 'active', 'thread:deleted', NULL, '2026-01-01T00:00:00.000Z')
      `;
      harness.shells.set("thread:deleted", {
        deletedAt: "2026-01-02T00:00:00.000Z",
        modelSelection: { instanceId: "n9", model: "deepseek-chat" },
        runtimeMode: "approval-required",
        projectId: "proj:deleted",
      });
      harness.shells.set("thread:follow", {
        deletedAt: null,
        modelSelection: { instanceId: "n9", model: "deepseek-chat" },
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      harness.shells.set("thread:alias", {
        deletedAt: null,
        modelSelection: { instanceId: "n9", model: "deepseek-flash" },
        runtimeMode: "approval-required",
        projectId: "proj:alias",
      });
      harness.shells.set("thread:user", {
        deletedAt: null,
        modelSelection: { instanceId: "n9", model: "user-selected-model" },
        runtimeMode: "approval-required",
        projectId: "proj:user",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "deepseek-reasoner",
            },
          },
        },
      });
      const sets = harness.commands.filter(
        (command) => command["type"] === "thread.model-selection.set",
      );
      expect(sets).toHaveLength(2);
      expect(sets.map((command) => command["threadId"]).toSorted()).toEqual([
        "thread:alias",
        "thread:follow",
      ]);
      expect(
        sets.every(
          (command) =>
            (command["modelSelection"] as { readonly model?: unknown } | undefined)?.model ===
            "deepseek-reasoner",
        ),
      ).toBe(true);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("propagates model option changes to active room member threads", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;

      yield* insertRoom(sql, roomId, "approval-required");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:follow', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:other', 'mounted', 'active', 'thread:user', NULL, '2026-01-01T00:00:00.000Z')
      `;
      harness.shells.set("thread:follow", {
        deletedAt: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      harness.shells.set("thread:user", {
        deletedAt: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
          options: [{ id: "effort", value: "low" }],
        },
        runtimeMode: "approval-required",
        projectId: "proj:other",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "deepseek-chat",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
      });
      const sets = harness.commands.filter(
        (command) => command["type"] === "thread.model-selection.set",
      );
      expect(sets).toHaveLength(1);
      expect(sets[0]?.["threadId"]).toBe("thread:follow");
      expect(sets[0]?.["modelSelection"]).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
        options: [{ id: "effort", value: "high" }],
      });
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect(
    "propagates member reasoning changes and keeps room overrides across Bot updates",
    () => {
      const mcpTracker = {
        revoked: [] as string[],
        cleared: [] as string[],
        forgotten: [] as string[],
      };
      const harness = makeHarness({ mcpTracker });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;
        yield* insertRoom(sql, roomId, "approval-required");
        const template = yield* templates.create({ name: "Builder", spec: baseSpec });
        const bot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Scout",
          copySeedNotes: true,
        });
        const member = yield* members.addBotMember({
          roomId,
          botId: bot.botId as import("@n9tools/contracts").BotId,
          overrides: {
            defaultModel: {
              mode: "override",
              value: {
                instanceId: ProviderInstanceId.make("n9"),
                model: "deepseek-chat",
                options: [{ id: "effort", value: "low" }],
              },
            },
          },
        });
        yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:member-options', NULL, '2026-01-01T00:00:00.000Z')
      `;
        yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:other', 'mounted', 'active', 'thread:member-user-pick', NULL, '2026-01-01T00:00:00.000Z')
      `;
        harness.shells.set("thread:member-options", {
          deletedAt: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-chat",
            options: [{ id: "effort", value: "low" }],
          },
          runtimeMode: "approval-required",
          projectId: "proj:test",
        });
        harness.shells.set("thread:member-user-pick", {
          deletedAt: null,
          modelSelection: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-reasoner",
          },
          runtimeMode: "approval-required",
          projectId: "proj:test",
        });
        yield* members.updateInstance({
          roomId,
          instanceId: member.instanceId!,
          overrides: {
            defaultModel: {
              mode: "override",
              value: {
                instanceId: ProviderInstanceId.make("n9"),
                model: "deepseek-chat",
                options: [{ id: "effort", value: "high" }],
              },
            },
          },
        });
        const memberSets = harness.commands.filter(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:member-options",
        );
        expect(memberSets).toHaveLength(1);
        expect(memberSets[0]?.["modelSelection"]).toEqual({
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
          options: [{ id: "effort", value: "high" }],
        });
        expect(
          harness.commands.some(
            (command) =>
              command["type"] === "thread.model-selection.set" &&
              command["threadId"] === "thread:member-user-pick",
          ),
        ).toBe(false);
        expect(harness.shells.get("thread:member-user-pick")?.modelSelection).toEqual({
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-reasoner",
        });
        yield* bots.update({
          botId: bot.botId,
          overrides: {
            defaultModel: {
              mode: "override",
              value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
            },
          },
        });
        const botSets = harness.commands.filter(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:member-options",
        );
        expect(botSets).toHaveLength(1);
        expect(harness.shells.get("thread:member-options")?.modelSelection).toEqual({
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
          options: [{ id: "effort", value: "high" }],
        });
        const rows = yield* sql<{ readonly overrides_json: string }>`
        SELECT overrides_json FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${member.instanceId}
      `;
        expect(
          (
            JSON.parse(rows[0]!.overrides_json) as {
              readonly defaultModel?: unknown;
            }
          ).defaultModel,
        ).toEqual({
          mode: "override",
          value: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-chat",
            options: [{ id: "effort", value: "high" }],
          },
        });
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );

  it.effect("propagates model option changes from Bot upgrades to following threads", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "approval-required");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:upgrade-options', NULL, '2026-01-01T00:00:00.000Z')
      `;
      harness.shells.set("thread:upgrade-options", {
        deletedAt: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      yield* templates.update({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        spec: {
          ...baseSpec,
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-chat",
            options: [{ id: "effort", value: "high" }],
          },
        },
      });
      yield* bots.upgrade({
        botId: bot.botId,
        targetVersion: 2,
        expectedPinnedVersion: 1,
      });
      const sets = harness.commands.filter(
        (command) =>
          command["type"] === "thread.model-selection.set" &&
          command["threadId"] === "thread:upgrade-options",
      );
      expect(sets).toHaveLength(1);
      expect(sets[0]?.["modelSelection"]).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
        options: [{ id: "effort", value: "high" }],
      });
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("Bot upgrades propagate to following threads and preserve room-local overrides", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;

      const secondRoomId = RoomId.make("room:test-2");
      yield* insertRoom(sql, roomId, "full-access");
      yield* insertRoom(sql, secondRoomId, "full-access", "thread:room-host-2");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const localMember = yield* members.addBotMember({
        roomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      const followingMember = yield* members.addBotMember({
        roomId: secondRoomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      yield* members.updateInstance({
        roomId,
        instanceId: localMember.instanceId!,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "deepseek-reasoner",
            },
          },
          runtimeModeLimit: { mode: "override", value: "full-access" },
          allowMcp: { mode: "override", value: false },
        },
      });
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${localMember.instanceId}, 'proj:test', 'mounted', 'active', 'thread:local', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${secondRoomId}, ${followingMember.instanceId}, 'proj:test', 'mounted', 'active', 'thread:follow', NULL, '2026-01-01T00:00:00.000Z')
      `;
      harness.shells.set("thread:local", {
        deletedAt: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-reasoner",
        },
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      harness.shells.set("thread:follow", {
        deletedAt: null,
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      yield* templates.update({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        spec: {
          ...baseSpec,
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-reasoner",
          },
        },
      });
      yield* bots.upgrade({
        botId: bot.botId,
        targetVersion: 2,
        expectedPinnedVersion: 1,
      });
      const sets = harness.commands.filter(
        (command) => command["type"] === "thread.model-selection.set",
      );
      expect(sets).toHaveLength(1);
      expect(sets[0]?.["threadId"]).toBe("thread:follow");
      expect(sets[0]?.["modelSelection"]).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
      });
      const rows = yield* sql<{
        readonly instance_id: string;
        readonly overrides_json: string;
      }>`
        SELECT instance_id, overrides_json FROM room_member_instances
        WHERE source_bot_id = ${bot.botId}
      `;
      const localRow = rows.find((row) => row.instance_id === localMember.instanceId);
      const followingRow = rows.find((row) => row.instance_id === followingMember.instanceId);
      expect(JSON.parse(localRow!.overrides_json)).toEqual({
        defaultModel: {
          mode: "override",
          value: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-reasoner",
          },
        },
        runtimeModeLimit: { mode: "override", value: "full-access" },
        allowMcp: { mode: "override", value: false },
      });
      expect(JSON.parse(followingRow!.overrides_json)).toEqual({});
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("validates member overrides against project workspace provider models", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      yield* insertRoom(sql, roomId, "approval-required");
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as import("@n9tools/contracts").BotId,
      });
      yield* sql`
        INSERT INTO room_instance_threads (room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at)
        VALUES (${roomId}, ${member.instanceId!}, 'proj:test', 'mounted', 'active', 'thread:member-model', NULL, '2026-01-01T00:00:00.000Z')
      `;
      harness.shells.set("thread:member-model", {
        deletedAt: null,
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      const updated = yield* members.updateInstance({
        roomId,
        instanceId: member.instanceId!,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "workspace-only" },
          },
        },
      });
      const updatedOverride = updated.overrides.defaultModel;
      expect(updatedOverride?.mode).toBe("override");
      if (updatedOverride?.mode === "override") {
        expect(updatedOverride.value).toEqual({
          instanceId: ProviderInstanceId.make("n9"),
          model: "workspace-only",
        });
      }
      const sets = harness.commands.filter(
        (command) => command["type"] === "thread.model-selection.set",
      );
      expect(sets).toHaveLength(1);
      expect(sets[0]?.["threadId"]).toBe("thread:member-model");
      yield* members.updateInstance({
        roomId,
        instanceId: member.instanceId!,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "workspace-only",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
      });
      const optionSets = harness.commands.filter(
        (command) => command["type"] === "thread.model-selection.set",
      );
      expect(optionSets).toHaveLength(2);
      expect(optionSets[1]?.["modelSelection"]).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "workspace-only",
        options: [{ id: "effort", value: "high" }],
      });
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("rebuilds a deleted standalone thread with a fresh thread and command id", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const first = yield* bots.sendMessage({ botId: bot.botId, text: "first" });
      harness.shells.delete(first.threadId);
      const second = yield* bots.sendMessage({ botId: bot.botId, text: "second" });
      expect(second.threadId).not.toBe(first.threadId);
      expect((yield* bots.get({ botId: bot.botId })).standaloneThreadId).toBe(second.threadId);
      const creates = harness.commands.filter((command) => command["type"] === "thread.create");
      expect(creates).toHaveLength(2);
      expect(new Set(creates.map((command) => command["commandId"])).size).toBe(2);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("tombstones and fences active room dispatch threads on Bot membership changes", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* insertRoomDispatch(sql, roomId, {
        dispatchId: "dispatch:add",
        threadId: "thread:dispatch-add",
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      const addTombstones = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_deleted_tombstoned_threads
        WHERE thread_id = 'thread:dispatch-add'
      `;
      expect(addTombstones).toHaveLength(1);
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.stop" && command["threadId"] === "thread:dispatch-add",
        ),
      ).toBe(true);
      yield* insertRoomDispatch(sql, roomId, {
        dispatchId: "dispatch:update",
        threadId: "thread:dispatch-update",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: { runtimeModeLimit: { mode: "override", value: "approval-required" } },
      });
      const updateTombstones = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_deleted_tombstoned_threads
        WHERE thread_id = 'thread:dispatch-update'
      `;
      expect(updateTombstones).toHaveLength(1);
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.stop" && command["threadId"] === "thread:dispatch-update",
        ),
      ).toBe(true);
      expect(member.sourceBotId).toBe(bot.botId);
      const outbox = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_effect_outbox
        WHERE effect_type = 'thread.stop'
      `;
      expect(outbox.length).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect(
    "creates Bots from inline specs with hidden snapshots and optional saved templates",
    () => {
      const mcpTracker = {
        revoked: [] as string[],
        cleared: [] as string[],
        forgotten: [] as string[],
      };
      const harness = makeHarness({ mcpTracker });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const sql = yield* SqlClient.SqlClient;

        const created = yield* bots.create({
          spec: baseSpec,
          name: "Custom",
          copySeedNotes: true,
          commandId: CommandId.make("cmd-inline-create"),
        });
        expect(created.botId.startsWith("bot:")).toBe(true);
        expect(created.pinnedVersion).toBe(1);
        expect(
          (yield* bots.listNotes({ botId: created.botId })).notes.map((n) => n.text).toSorted(),
        ).toEqual(baseSpec.seedNotes.toSorted());
        expect((yield* bots.list({})).bots.map((bot) => bot.botId)).toContain(created.botId);
        expect((yield* templates.list({})).templates).toEqual([]);
        expect((yield* templates.list({ includeDeleted: true })).templates).toEqual([]);
        const snapshotRows = yield* sql<{ readonly source_json: string }>`
            SELECT source_json FROM bot_templates WHERE template_id = ${created.templateId}
          `;
        expect(JSON.parse(snapshotRows[0]!.source_json)).toEqual({ kind: "bot_snapshot" });

        const replay = yield* bots.create({
          spec: baseSpec,
          name: "Custom",
          copySeedNotes: true,
          commandId: CommandId.make("cmd-inline-create"),
        });
        expect(replay).toEqual(created);
        const replayConflict = yield* bots
          .create({
            spec: { ...baseSpec, persona: "Other" },
            name: "Custom",
            copySeedNotes: true,
            commandId: CommandId.make("cmd-inline-create"),
          })
          .pipe(Effect.flip);
        expect(replayConflict.code).toBe("conflict");
        const duplicate = yield* bots.create({ spec: baseSpec, name: "Custom" }).pipe(Effect.flip);
        expect(duplicate.code).toBe("conflict");

        const saved = yield* bots.create({
          spec: baseSpec,
          name: "SavedBot",
          saveAsTemplate: true,
          templateName: "Saved Template",
          copySeedNotes: true,
        });
        const listed = yield* templates.list({});
        expect(listed.templates.map((template) => template.name)).toEqual(["Saved Template"]);
        expect(listed.templates[0]!.spec).toEqual(baseSpec);
        expect(saved.templateId).not.toBe(listed.templates[0]!.templateId);
        const savedConflict = yield* bots
          .create({
            spec: baseSpec,
            name: "SavedBotTwo",
            saveAsTemplate: true,
            templateName: "Saved Template",
          })
          .pipe(Effect.flip);
        expect(savedConflict.code).toBe("conflict");

        const members = yield* RoomMemberService.RoomMemberService;
        yield* insertRoom(sql, roomId, "full-access");
        const rejectedSnapshot = yield* members
          .instantiate({ roomId, templateId: created.templateId })
          .pipe(Effect.flip);
        expect(rejectedSnapshot.code).toBe("not_found");
        const visible = yield* templates.create({ name: "Visible Template", spec: baseSpec });
        const instantiated = yield* members.instantiate({
          roomId,
          templateId: visible.templateId,
        });
        expect(instantiated.templateId).toBe(visible.templateId);

        yield* bots.remove({ botId: created.botId, mode: "hard" });
        expect(
          yield* sql`SELECT template_id FROM bot_templates WHERE template_id = ${created.templateId}`,
        ).toEqual([]);
        yield* bots.remove({ botId: saved.botId, mode: "hard" });
        expect(
          yield* sql<{ readonly source_json: string }>`
            SELECT source_json FROM bot_templates WHERE template_id = ${saved.templateId}
          `,
        ).toEqual([]);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );

  it.effect("propagates Bot upgrades to room members and rejects room member upgrades", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* templates.update({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        spec: { ...baseSpec, persona: "Updated engineer" },
      });
      const upgraded = yield* bots.upgrade({
        botId: bot.botId,
        targetVersion: 2,
        expectedPinnedVersion: 1,
      });
      expect(upgraded.pinnedVersion).toBe(2);
      expect(upgraded.baseline.persona).toBe("Updated engineer");
      const row = yield* sql<{ readonly pinned_version: number; readonly baseline_json: string }>`
        SELECT pinned_version, baseline_json FROM room_member_instances
        WHERE source_bot_id = ${bot.botId}
      `;
      expect(row).toHaveLength(1);
      expect(row[0]!.pinned_version).toBe(2);
      expect(JSON.parse(row[0]!.baseline_json).persona).toBe("Updated engineer");
      const rejected = yield* members
        .applyUpgrade({
          roomId,
          instanceId: member.instanceId,
          targetVersion: 2,
          expectedPinnedVersion: 2,
        })
        .pipe(Effect.flip);
      expect(rejected.code).toBe("conflict");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("rejects legacy or missing room membership writes with binding guidance", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      const legacyRoomId = RoomId.make("room:legacy");
      yield* insertLegacyRoom(sql, legacyRoomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const instantiate = yield* members
        .instantiate({ roomId: legacyRoomId, templateId: template.templateId })
        .pipe(Effect.flip);
      expect(instantiate.code).toBe("invalid_request");
      expect(instantiate.message).toContain("not bound to a project yet");
      const add = yield* members
        .addBotMember({
          roomId: legacyRoomId,
          botId: bot.botId as import("@n9tools/contracts").BotId,
        })
        .pipe(Effect.flip);
      expect(add.code).toBe("invalid_request");
      expect(add.message).toContain("Bind it to a project");
      const missing = yield* members
        .instantiate({ roomId: RoomId.make("room:missing"), templateId: template.templateId })
        .pipe(Effect.flip);
      expect(missing.code).toBe("not_found");
      expect(missing.message).toContain("room:missing");
      expect(yield* members.listInstances(legacyRoomId)).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect(
    "propagates runtime mode raises to mounted threads and keeps scratch threads supervised",
    () => {
      const mcpTracker = {
        revoked: [] as string[],
        cleared: [] as string[],
        forgotten: [] as string[],
      };
      const harness = makeHarness({ mcpTracker });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;
        yield* insertRoom(sql, roomId, "full-access");
        const template = yield* templates.create({ name: "Builder", spec: baseSpec });
        const bot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Scout",
          copySeedNotes: true,
        });
        const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
        yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES
          (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:raise-mounted', NULL, '2026-01-01T00:00:00.000Z'),
          (${roomId}, ${member.instanceId}, 'proj:scratch', 'scratch', 'active', 'thread:raise-scratch', NULL, '2026-01-01T00:00:00.000Z')
      `;
        harness.shells.set("thread:raise-mounted", {
          deletedAt: null,
          runtimeMode: "approval-required",
          projectId: "proj:test",
        });
        harness.shells.set("thread:raise-scratch", {
          deletedAt: null,
          runtimeMode: "approval-required",
          projectId: "proj:scratch",
        });
        yield* bots.update({
          botId: bot.botId,
          overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
        });
        expect(harness.shells.get("thread:raise-mounted")?.runtimeMode).toBe("full-access");
        expect(harness.shells.get("thread:raise-scratch")?.runtimeMode).toBe("approval-required");
        expect(
          harness.commands.some(
            (command) =>
              command["type"] === "thread.runtime-mode.set" &&
              command["threadId"] === "thread:raise-mounted" &&
              command["runtimeMode"] === "full-access",
          ),
        ).toBe(true);
        expect(
          harness.commands.some(
            (command) =>
              command["type"] === "thread.runtime-mode.set" &&
              command["threadId"] === "thread:raise-scratch",
          ),
        ).toBe(false);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );

  it.effect("propagates runtime mode raises from Bot upgrades", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES
          (${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active', 'thread:upgrade-mounted', NULL, '2026-01-01T00:00:00.000Z'),
          (${roomId}, ${member.instanceId}, 'proj:scratch', 'scratch', 'active', 'thread:upgrade-scratch', NULL, '2026-01-01T00:00:00.000Z')
      `;
      harness.shells.set("thread:upgrade-mounted", {
        deletedAt: null,
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      harness.shells.set("thread:upgrade-scratch", {
        deletedAt: null,
        runtimeMode: "approval-required",
        projectId: "proj:scratch",
      });
      yield* templates.update({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        spec: { ...baseSpec, runtimeModeLimit: "full-access" },
      });
      yield* bots.upgrade({
        botId: bot.botId,
        targetVersion: 2,
        expectedPinnedVersion: 1,
      });
      expect(harness.shells.get("thread:upgrade-mounted")?.runtimeMode).toBe("full-access");
      expect(harness.shells.get("thread:upgrade-scratch")?.runtimeMode).toBe("approval-required");
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.runtime-mode.set" &&
            command["threadId"] === "thread:upgrade-mounted" &&
            command["runtimeMode"] === "full-access",
        ),
      ).toBe(true);
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.runtime-mode.set" &&
            command["threadId"] === "thread:upgrade-scratch",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("does not raise member threads above the room host thread runtime mode", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:host-guarded', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:room-host", {
        deletedAt: null,
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      harness.shells.set("thread:host-guarded", {
        deletedAt: null,
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      expect(harness.shells.get("thread:host-guarded")?.runtimeMode).toBe("approval-required");
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.runtime-mode.set" &&
            command["threadId"] === "thread:host-guarded",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("caps propagated member thread runtime modes by managed policy", () => {
    const harness = makeHarness({
      managedPolicy: {
        organization: "Acme",
        lockedSettings: [],
        limits: { maxRuntimeMode: "auto" },
      },
    });
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:managed-cap', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:managed-cap", {
        deletedAt: null,
        runtimeMode: "approval-required",
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      expect(harness.shells.get("thread:managed-cap")?.runtimeMode).toBe("auto");
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.runtime-mode.set" &&
            command["threadId"] === "thread:managed-cap" &&
            command["runtimeMode"] === "full-access",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("clamps runtime downgrades and defers model sync in archived rooms", () => {
    const tracker = {
      revoked: [] as Array<string>,
      cleared: [] as Array<string>,
      forgotten: [] as Array<string>,
    };
    const harness = makeHarness({ mcpTracker: tracker });
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:archived-clamp', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:archived-clamp", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        projectId: "proj:test",
      });
      yield* sql`UPDATE rooms SET archived_at = '2026-01-02T00:00:00.000Z' WHERE room_id = ${roomId}`;
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          runtimeModeLimit: { mode: "override", value: "auto" },
          allowMcp: { mode: "override", value: false },
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      expect(harness.shells.get("thread:archived-clamp")?.runtimeMode).toBe("auto");
      expect(harness.shells.get("thread:archived-clamp")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
      });
      expect(tracker.revoked).toContain("thread:archived-clamp");
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:archived-clamp",
        ),
      ).toBe(false);
      const pending = yield* sql<{
        readonly thread_id: string;
        readonly room_id: string;
        readonly instance_id: string;
        readonly previous_json: string;
        readonly next_json: string;
      }>`
        SELECT thread_id, room_id, instance_id, previous_json, next_json
        FROM room_member_pending_model_sync
        WHERE thread_id = 'thread:archived-clamp'
      `;
      expect(pending).toHaveLength(1);
      expect(pending[0]?.room_id).toBe(roomId);
      expect(pending[0]?.instance_id).toBe(member.instanceId);
      expect(JSON.parse(pending[0]!.previous_json)).toEqual({
        instanceId: "n9",
        model: "deepseek-chat",
      });
      expect(JSON.parse(pending[0]!.next_json)).toEqual({
        instanceId: "n9",
        model: "deepseek-reasoner",
      });
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("replaying a stale standalone downgrade does not lower a newer live ceiling", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      yield* sql`UPDATE bots SET standalone_thread_id = 'thread:standalone' WHERE bot_id = ${bot.botId}`;
      yield* sql`
        INSERT INTO bot_threads (
          bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at
        ) VALUES (
          ${bot.botId}, 'thread:standalone', 'proj:test', 'mounted', 'active',
          '2026-01-01T00:00:00.000Z', NULL
        )
      `;
      harness.shells.set("thread:standalone", {
        deletedAt: null,
        runtimeMode: "full-access",
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        commandId: CommandId.make("cmd-standalone-lower"),
        overrides: { runtimeModeLimit: { mode: "override", value: "auto" } },
      });
      expect(harness.shells.get("thread:standalone")?.runtimeMode).toBe("auto");
      yield* bots.update({
        botId: bot.botId,
        commandId: CommandId.make("cmd-standalone-raise"),
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      harness.shells.set("thread:standalone", {
        deletedAt: null,
        runtimeMode: "full-access",
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        commandId: CommandId.make("cmd-standalone-lower"),
        overrides: { runtimeModeLimit: { mode: "override", value: "auto" } },
      });
      expect(harness.shells.get("thread:standalone")?.runtimeMode).toBe("full-access");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("Bot members inherit Bot effective default/options and follow updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const bot = yield* bots.create({
        name: "Scout",
        spec: {
          ...baseSpec,
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-reasoner",
            options: [{ id: "effort", value: "high" }],
          },
        },
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as BotId,
      });
      const instance = yield* members.getInstance(roomId, member.instanceId);
      expect(instance.baseline.defaultModel).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
        options: [{ id: "effort", value: "high" }],
      });
      expect(instance.overrides.defaultModel).toBeUndefined();
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:follow', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:follow", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-reasoner",
          options: [{ id: "effort", value: "high" }],
        },
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "deepseek-reasoner",
              options: [{ id: "effort", value: "low" }],
            },
          },
        },
      });
      const sets = harness.commands.filter(
        (command) =>
          command["type"] === "thread.model-selection.set" &&
          command["threadId"] === "thread:follow",
      );
      expect(sets).toHaveLength(1);
      expect(sets[0]?.["modelSelection"]).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
        options: [{ id: "effort", value: "low" }],
      });
      expect(harness.shells.get("thread:follow")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
        options: [{ id: "effort", value: "low" }],
      });
      const row = yield* sql<{ readonly overrides_json: string }>`
        SELECT overrides_json FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${member.instanceId}
      `;
      expect(JSON.parse(row[0]!.overrides_json)).toEqual({});
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("keeps an explicit room override equal to the Bot default across Bot updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as BotId,
      });
      yield* members.updateInstance({
        roomId,
        instanceId: member.instanceId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
          },
        },
      });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:local-equal', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:local-equal", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:local-equal",
        ),
      ).toBe(false);
      expect(harness.shells.get("thread:local-equal")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
      });
      const instance = yield* members.getInstance(roomId, member.instanceId);
      expect(instance.baseline.defaultModel).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
      });
      expect(instance.overrides.defaultModel).toEqual({
        mode: "override",
        value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
      });
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("preserves custom member display names on Bot rename and detects conflicts", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({
        roomId,
        botId: bot.botId as BotId,
        displayName: "Custom Scout",
      });
      yield* bots.update({ botId: bot.botId, name: "Renamed" });
      const [memberRow] = yield* sql<{
        readonly display_name: string;
        readonly display_name_source: string;
      }>`
        SELECT display_name, display_name_source FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${member.instanceId}
      `;
      expect(memberRow).toEqual({
        display_name: "Custom Scout",
        display_name_source: "custom",
      });
      const other = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Other",
        copySeedNotes: true,
      });
      const otherMember = yield* members.addBotMember({
        roomId,
        botId: other.botId as BotId,
      });
      const conflict = yield* bots
        .update({ botId: other.botId, name: "Custom Scout" })
        .pipe(Effect.flip);
      expect(conflict.code).toBe("conflict");
      const [otherRow] = yield* sql<{
        readonly display_name: string;
      }>`
        SELECT display_name FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${otherMember.instanceId}
      `;
      expect(otherRow?.display_name).toBe("Other");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("skips project-disabled model syncs per room project", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      const projectB = ProjectId.make("proj:b");
      const roomB = RoomId.make("room:test-b");
      yield* insertProject(sql, ProjectId.make("proj:test"), "/tmp/workspace-a");
      yield* insertProject(sql, projectB, "/tmp/workspace-b");
      yield* insertRoom(sql, roomId, "full-access");
      yield* insertRoom(sql, roomB, "full-access", "thread:room-host-b", projectB);
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const memberA = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      const memberB = yield* members.addBotMember({ roomId: roomB, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES
          (${roomId}, ${memberA.instanceId}, 'proj:test', 'mounted', 'active',
           'thread:project-a', NULL, '2026-01-01T00:00:00.000Z'),
          (${roomB}, ${memberB.instanceId}, 'proj:b', 'mounted', 'active',
           'thread:project-b', NULL, '2026-01-01T00:00:00.000Z')
      `;
      for (const threadId of ["thread:project-a", "thread:project-b"]) {
        harness.shells.set(threadId, {
          deletedAt: null,
          runtimeMode: "full-access",
          modelSelection: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-chat",
          },
          projectId: threadId === "thread:project-a" ? "proj:test" : "proj:b",
        });
      }
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectB]: {
            providerInstances: { [ProviderInstanceId.make("n9")]: { enabled: false } },
          },
        },
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      expect(
        (yield* members.getInstance(roomId, memberA.instanceId)).baseline.defaultModel,
      ).toEqual({ instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" });
      expect((yield* members.getInstance(roomB, memberB.instanceId)).baseline.defaultModel).toEqual(
        { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
      );
      expect(harness.shells.get("thread:project-a")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
      });
      expect(harness.shells.get("thread:project-b")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
      });
      const sets = harness.commands.filter(
        (command) => command["type"] === "thread.model-selection.set",
      );
      expect(sets.map((command) => command["threadId"])).toEqual(["thread:project-a"]);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("defers busy thread model options and applies them after the run", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:busy', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:busy", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        projectId: "proj:test",
      });
      harness.busyThreads.add("thread:busy");
      const nextOverride = {
        defaultModel: {
          mode: "override" as const,
          value: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-chat",
            options: [{ id: "effort", value: "high" }],
          },
        },
      };
      yield* members.updateInstance({
        roomId,
        instanceId: member.instanceId,
        overrides: nextOverride,
      });
      yield* members.updateInstance({
        roomId,
        instanceId: member.instanceId,
        overrides: nextOverride,
      });
      const [pending] = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_member_pending_model_sync
        WHERE thread_id = 'thread:busy'
      `;
      expect(pending?.thread_id).toBe("thread:busy");
      expect(harness.shells.get("thread:busy")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
      });
      harness.busyThreads.delete("thread:busy");
      yield* applyPendingThreadModelSelections({ threads: harness.threads as never });
      expect(harness.shells.get("thread:busy")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-chat",
        options: [{ id: "effort", value: "high" }],
      });
      const remaining = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync WHERE thread_id = 'thread:busy'
      `;
      expect(remaining).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("does not override a manual thread model choice when applying a deferred sync", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
          scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:manual', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      harness.shells.set("thread:manual", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-chat",
        },
        projectId: "proj:test",
      });
      harness.busyThreads.add("thread:manual");
      yield* members.updateInstance({
        roomId,
        instanceId: member.instanceId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: {
              instanceId: ProviderInstanceId.make("n9"),
              model: "deepseek-chat",
              options: [{ id: "effort", value: "high" }],
            },
          },
        },
      });
      harness.shells.set("thread:manual", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: {
          instanceId: ProviderInstanceId.make("n9"),
          model: "deepseek-reasoner",
        },
        projectId: "proj:test",
      });
      harness.busyThreads.delete("thread:manual");
      yield* applyPendingThreadModelSelections({ threads: harness.threads as never });
      expect(harness.shells.get("thread:manual")?.modelSelection).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
      });
      const remaining = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync WHERE thread_id = 'thread:manual'
      `;
      expect(remaining).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("applies non-model Bot updates when the project disables the member model", () => {
    const tracker = {
      revoked: [] as Array<string>,
      cleared: [] as Array<string>,
      forgotten: [] as Array<string>,
    };
    const projectB = ProjectId.make("proj:b");
    const roomInvalid = RoomId.make("room:test-invalid");
    const codexProvider = {
      ...testProvider,
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      models: [{ slug: "gpt-x", name: "GPT-X", isCustom: false, capabilities: null }],
      workspaceSnapshots: [],
    } as unknown as ServerProvider;
    const harness = makeHarness({
      mcpTracker: tracker,
      providers: [testProvider, codexProvider],
      settingsOverrides: {
        providerInstances: {
          [ProviderInstanceId.make("n9")]: {
            driver: ProviderDriverKind.make("n9"),
            enabled: true,
            config: {},
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: {},
          },
        },
      },
    });
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;

      yield* insertProject(sql, ProjectId.make("proj:test"), "/tmp/workspace-a");
      yield* insertProject(sql, projectB, "/tmp/workspace-b");
      yield* insertRoom(sql, roomId, "full-access", "thread:room-host-valid", projectB);
      yield* insertRoom(sql, roomInvalid, "full-access", "thread:room-host-invalid", projectB);

      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
        overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
      });
      const memberValid = yield* members.addBotMember({
        roomId,
        botId: bot.botId as BotId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-x" },
          },
        },
      });
      const memberInvalid = yield* members.addBotMember({
        roomId: roomInvalid,
        botId: bot.botId as BotId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status,
          thread_id, scratch_dir, created_at
        ) VALUES
          (${roomId}, ${memberValid.instanceId}, ${projectB}, 'mounted', 'active',
           'thread:override-valid', NULL, '2026-01-01T00:00:00.000Z'),
          (${roomInvalid}, ${memberInvalid.instanceId}, ${projectB}, 'mounted', 'active',
           'thread:no-override', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* insertRoomDispatch(sql, roomId, {
        dispatchId: "dispatch:valid",
        threadId: "thread:dispatch-valid",
      });
      yield* insertRoomDispatch(sql, roomInvalid, {
        dispatchId: "dispatch:invalid",
        threadId: "thread:dispatch-invalid",
      });
      harness.shells.set("thread:override-valid", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-x" },
        projectId: projectB,
      });
      harness.shells.set("thread:no-override", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
        projectId: projectB,
      });
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectB]: {
            providerInstances: { [ProviderInstanceId.make("n9")]: { enabled: false } },
          },
        },
      });
      yield* bots.update({
        botId: bot.botId,
        name: "Renamed",
        overrides: {
          allowMcp: { mode: "override", value: false },
          runtimeModeLimit: { mode: "override", value: "auto" },
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      const byId = new Map(
        (yield* sql<{
          readonly instance_id: string;
          readonly display_name: string;
          readonly display_name_source: string;
          readonly baseline_json: string;
          readonly overrides_json: string;
        }>`
          SELECT instance_id, display_name, display_name_source, baseline_json, overrides_json
          FROM room_member_instances
          WHERE room_id IN (${roomId}, ${roomInvalid})
        `).map((row) => [row.instance_id, row] as const),
      );
      expect(byId.get(memberValid.instanceId)).toMatchObject({
        display_name: "Renamed",
        display_name_source: "bot",
      });
      expect(JSON.parse(byId.get(memberValid.instanceId)!.baseline_json).defaultModel).toEqual({
        instanceId: ProviderInstanceId.make("n9"),
        model: "deepseek-reasoner",
      });
      expect(JSON.parse(byId.get(memberValid.instanceId)!.overrides_json)).toEqual({
        defaultModel: { mode: "override", value: { instanceId: "codex", model: "gpt-x" } },
      });
      expect(byId.get(memberInvalid.instanceId)).toMatchObject({
        display_name: "Renamed",
        display_name_source: "bot",
      });
      expect(JSON.parse(byId.get(memberInvalid.instanceId)!.baseline_json).defaultModel).toEqual({
        instanceId: "n9",
        model: "deepseek-chat",
      });
      for (const row of byId.values()) {
        const baseline = JSON.parse(row.baseline_json) as {
          readonly allowMcp?: unknown;
          readonly runtimeModeLimit?: unknown;
        };
        expect(baseline.allowMcp).toBe(false);
        expect(baseline.runtimeModeLimit).toBe("auto");
      }
      expect(harness.shells.get("thread:override-valid")?.runtimeMode).toBe("auto");
      expect(harness.shells.get("thread:no-override")?.runtimeMode).toBe("auto");
      expect(harness.shells.get("thread:override-valid")?.modelSelection).toEqual({
        instanceId: "codex",
        model: "gpt-x",
      });
      expect(JSON.parse(byId.get(memberInvalid.instanceId)!.overrides_json)).toEqual({
        defaultModel: { mode: "override", value: { instanceId: "n9", model: "deepseek-reasoner" } },
      });
      expect(harness.shells.get("thread:no-override")?.modelSelection).toEqual({
        instanceId: "n9",
        model: "deepseek-reasoner",
      });
      expect(tracker.revoked).toContain("thread:override-valid");
      expect(tracker.revoked).toContain("thread:no-override");
      expect(
        harness.commands.some((command) => command["type"] === "thread.model-selection.set"),
      ).toBe(false);
      const tombstones = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_deleted_tombstoned_threads
        WHERE thread_id IN ('thread:dispatch-valid', 'thread:dispatch-invalid')
        ORDER BY thread_id ASC
      `;
      expect(tombstones.map((row) => row.thread_id)).toEqual([
        "thread:dispatch-invalid",
        "thread:dispatch-valid",
      ]);
      const stoppedThreadIds = harness.commands
        .filter((command) => command["type"] === "thread.stop")
        .map((command) => String(command["threadId"]));
      expect(stoppedThreadIds).toContain("thread:dispatch-valid");
      expect(stoppedThreadIds).toContain("thread:dispatch-invalid");
      const pending = yield* sql`SELECT thread_id FROM room_member_pending_model_sync`;
      expect(pending).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("keeps auto-numbered Bot member names on unrelated Bot updates", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const otherBot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Other",
        copySeedNotes: true,
      });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* members.addBotMember({
        roomId,
        botId: otherBot.botId as BotId,
        displayName: "Scout",
      });
      yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      const [suffixed] = yield* sql<{
        readonly display_name: string;
        readonly display_name_source: string;
      }>`
        SELECT display_name, display_name_source FROM room_member_instances
        WHERE room_id = ${roomId} AND source_bot_id = ${bot.botId}
      `;
      expect(suffixed).toEqual({ display_name: "Scout 2", display_name_source: "bot" });
      yield* bots.update({
        botId: bot.botId,
        overrides: { allowMcp: { mode: "override", value: false } },
      });
      const [afterUnrelated] = yield* sql<{
        readonly display_name: string;
        readonly display_name_source: string;
      }>`
        SELECT display_name, display_name_source FROM room_member_instances
        WHERE room_id = ${roomId} AND source_bot_id = ${bot.botId}
      `;
      expect(afterUnrelated).toEqual({ display_name: "Scout 2", display_name_source: "bot" });
      yield* bots.update({ botId: bot.botId, name: "Scout Prime" });
      const [renamed] = yield* sql<{
        readonly display_name: string;
      }>`
        SELECT display_name FROM room_member_instances
        WHERE room_id = ${roomId} AND source_bot_id = ${bot.botId}
      `;
      expect(renamed?.display_name).toBe("Scout Prime");
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("validates standalone Bot model syncs against the thread project", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql, ProjectId.make("proj:test"), "/tmp/repo");
      const bot = yield* bots.create({
        templateId: (yield* templates.create({ name: "Builder", spec: baseSpec })).templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* sql`
        INSERT INTO bot_threads (
          bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at
        ) VALUES (
          ${bot.botId}, 'thread:standalone', ${ProjectId.make("proj:test")}, 'mounted',
          'active', '2026-01-01T00:00:00.000Z', NULL
        )
      `;
      yield* sql`UPDATE bots SET standalone_thread_id = 'thread:standalone' WHERE bot_id = ${bot.botId}`;
      harness.shells.set("thread:standalone", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
        projectId: "proj:test",
      });
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [ProjectId.make("proj:test")]: {
            providerInstances: { [ProviderInstanceId.make("n9")]: { enabled: false } },
          },
        },
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      expect(harness.shells.get("thread:standalone")?.modelSelection).toEqual({
        instanceId: "n9",
        model: "deepseek-chat",
      });
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:standalone",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("defers model sync from template upgrades in stopped rooms", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, roomId, "full-access");
      const template = yield* templates.create({ name: "Builder", spec: baseSpec });
      const bot = yield* bots.create({
        templateId: template.templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      const member = yield* members.addBotMember({ roomId, botId: bot.botId as BotId });
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status,
          thread_id, scratch_dir, created_at
        ) VALUES (
          ${roomId}, ${member.instanceId}, 'proj:test', 'mounted', 'active',
          'thread:upgrade-stopped', NULL, '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`UPDATE rooms SET paused = 1 WHERE room_id = ${roomId}`;
      harness.shells.set("thread:upgrade-stopped", {
        deletedAt: null,
        runtimeMode: "approval-required",
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
        projectId: "proj:test",
      });
      yield* templates.update({
        templateId: template.templateId,
        expectedHeadVersion: 1,
        spec: {
          ...baseSpec,
          defaultModel: {
            instanceId: ProviderInstanceId.make("n9"),
            model: "deepseek-reasoner",
          },
        },
      });
      yield* bots.upgrade({
        botId: bot.botId,
        targetVersion: 2,
        expectedPinnedVersion: 1,
      });
      const [row] = yield* sql<{ readonly baseline_json: string }>`
        SELECT baseline_json FROM room_member_instances
        WHERE room_id = ${roomId} AND instance_id = ${member.instanceId}
      `;
      expect(JSON.parse(row!.baseline_json).defaultModel).toEqual({
        instanceId: "n9",
        model: "deepseek-reasoner",
      });
      expect(
        harness.commands.some((command) => command["type"] === "thread.model-selection.set"),
      ).toBe(false);
      const pending = yield* sql<{
        readonly thread_id: string;
        readonly room_id: string;
        readonly instance_id: string;
        readonly previous_json: string;
        readonly next_json: string;
      }>`
        SELECT thread_id, room_id, instance_id, previous_json, next_json
        FROM room_member_pending_model_sync
        WHERE thread_id = 'thread:upgrade-stopped'
      `;
      expect(pending).toHaveLength(1);
      expect(pending[0]?.room_id).toBe(roomId);
      expect(pending[0]?.instance_id).toBe(member.instanceId);
      expect(JSON.parse(pending[0]!.next_json)).toEqual({
        instanceId: "n9",
        model: "deepseek-reasoner",
      });
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("skips standalone model sync when project_id is null", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      const bot = yield* bots.create({
        templateId: (yield* templates.create({ name: "Builder", spec: baseSpec })).templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* sql`
        INSERT INTO bot_threads (
          bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at
        ) VALUES (
          ${bot.botId}, 'thread:standalone-null', NULL, 'mounted', 'active',
          '2026-01-01T00:00:00.000Z', NULL
        )
      `;
      yield* sql`UPDATE bots SET standalone_thread_id = 'thread:standalone-null' WHERE bot_id = ${bot.botId}`;
      harness.shells.set("thread:standalone-null", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      expect(harness.shells.get("thread:standalone-null")?.modelSelection).toEqual({
        instanceId: "n9",
        model: "deepseek-chat",
      });
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:standalone-null",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect("skips standalone model sync when project lookup errors", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      const bot = yield* bots.create({
        templateId: (yield* templates.create({ name: "Builder", spec: baseSpec })).templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* sql`
        INSERT INTO bot_threads (
          bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at
        ) VALUES (
          ${bot.botId}, 'thread:standalone-lookup-error', 'proj:test', 'mounted', 'active',
          '2026-01-01T00:00:00.000Z', NULL
        )
      `;
      yield* sql`UPDATE bots SET standalone_thread_id = 'thread:standalone-lookup-error' WHERE bot_id = ${bot.botId}`;
      yield* sql`DROP TABLE projection_projects`;
      harness.shells.set("thread:standalone-lookup-error", {
        deletedAt: null,
        runtimeMode: "full-access",
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
        projectId: "proj:test",
      });
      yield* bots.update({
        botId: bot.botId,
        overrides: {
          defaultModel: {
            mode: "override",
            value: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" },
          },
        },
      });
      expect(harness.shells.get("thread:standalone-lookup-error")?.modelSelection).toEqual({
        instanceId: "n9",
        model: "deepseek-chat",
      });
      expect(
        harness.commands.some(
          (command) =>
            command["type"] === "thread.model-selection.set" &&
            command["threadId"] === "thread:standalone-lookup-error",
        ),
      ).toBe(false);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });
  it.effect("clears standalone pending model syncs when rotating or removing a Bot", () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      yield* runMigrations();
      const templates = yield* BotTemplateService.BotTemplateService;
      const bots = yield* BotService.BotService;
      const sql = yield* SqlClient.SqlClient;
      yield* insertProject(sql);
      const bot = yield* bots.create({
        templateId: (yield* templates.create({ name: "Builder", spec: baseSpec })).templateId,
        pinnedVersion: 1,
        name: "Scout",
        copySeedNotes: true,
      });
      yield* sql`
        INSERT INTO bot_threads (
          bot_id, thread_id, project_id, binding_kind, status, created_at, rotated_at
        ) VALUES (
          ${bot.botId}, 'thread:standalone-old', 'proj:test', 'mounted', 'active',
          '2026-01-01T00:00:00.000Z', NULL
        )
      `;
      yield* sql`
        INSERT INTO room_member_pending_model_sync (
          thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
        ) VALUES (
          'thread:standalone-old', NULL, NULL,
          ${JSON.stringify({ instanceId: "n9", model: "deepseek-chat" })},
          ${JSON.stringify({ instanceId: "n9", model: "deepseek-reasoner" })},
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* bots.rotateSession({ botId: bot.botId });
      const afterRotate = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync WHERE thread_id = 'thread:standalone-old'
      `;
      expect(afterRotate).toEqual([]);
      const [active] = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM bot_threads WHERE bot_id = ${bot.botId} AND status = 'active'
      `;
      expect(active).toBeDefined();
      const activeThreadId = active!.thread_id;
      yield* sql`
        INSERT INTO room_member_pending_model_sync (
          thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
        ) VALUES (
          ${activeThreadId}, ${bot.botId}, NULL, ${JSON.stringify({ instanceId: "n9", model: "deepseek-chat" })},
          ${JSON.stringify({ instanceId: "n9", model: "deepseek-reasoner" })},
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* bots.remove({ botId: bot.botId });
      const afterRemove = yield* sql`
        SELECT thread_id FROM room_member_pending_model_sync WHERE thread_id = ${activeThreadId}
      `;
      expect(afterRemove).toEqual([]);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(CurrentCaller, makeOwnerCaller()));
  });

  it.effect(
    "soft-delete stops standalone runs, removes active room memberships by default, and allows hard-delete after removal",
    () => {
      const mcpTracker = {
        revoked: [] as string[],
        cleared: [] as string[],
        forgotten: [] as string[],
      };
      const harness = makeHarness({ mcpTracker });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;

        yield* insertProject(sql);
        const roomA = RoomId.make("room:soft-remove-a");
        const roomB = RoomId.make("room:soft-remove-b");
        yield* insertRoom(sql, roomA, "full-access", "thread:room-host-a");
        yield* insertRoom(sql, roomB, "full-access", "thread:room-host-b");

        const template = yield* templates.create({ name: "Lifecycle", spec: baseSpec });
        const bot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Rover",
          copySeedNotes: false,
        });
        const sent = yield* bots.sendMessage({ botId: bot.botId, text: "start standalone" });
        const memberA = yield* members.addBotMember({
          roomId: roomA,
          botId: bot.botId as BotId,
        });
        yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
          ) VALUES (
            ${roomA}, ${memberA.instanceId}, 'proj:test', 'mounted', 'active', 'thread:rover-a', NULL, '2026-01-01T00:00:00.000Z'
          )
        `;
        yield* sql`
          UPDATE room_member_instances SET current_thread_id = 'thread:rover-a'
          WHERE room_id = ${roomA} AND instance_id = ${memberA.instanceId}
        `;

        // Soft-delete with removeFromRooms: false keeps active room membership and still blocks hard-delete.
        const keepBot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Keeper",
          copySeedNotes: false,
        });
        const keepMember = yield* members.addBotMember({
          roomId: roomB,
          botId: keepBot.botId as BotId,
        });
        yield* bots.remove({ botId: keepBot.botId, mode: "soft", removeFromRooms: false });
        const [keepRow] = yield* sql<{ readonly status: string }>`
          SELECT status FROM room_member_instances WHERE instance_id = ${keepMember.instanceId}
        `;
        expect(keepRow?.status).toBe("active");
        const blockedHard = yield* bots
          .remove({ botId: keepBot.botId, mode: "hard" })
          .pipe(Effect.flip);
        expect(blockedHard.code).toBe("conflict");

        // Soft-delete with default removeFromRooms: true removes active room memberships and stops threads.
        const soft = yield* bots.remove({ botId: bot.botId, mode: "soft" });
        expect(soft.mode).toBe("soft");
        expect(soft.deletedAt).not.toBeNull();
        const [memberARow] = yield* sql<{
          readonly status: string;
          readonly source_bot_id: string | null;
          readonly baseline_json: string;
        }>`
          SELECT status, source_bot_id, baseline_json
          FROM room_member_instances
          WHERE instance_id = ${memberA.instanceId}
        `;
        expect(memberARow?.status).toBe("removed");
        const tombstones = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = 'thread:rover-a'
        `;
        expect(tombstones).toHaveLength(1);
        expect(mcpTracker.revoked).toContain(sent.threadId);
        expect(mcpTracker.revoked).toContain(ThreadId.make("thread:rover-a"));

        // Hard-delete succeeds once only removed tombstones remain, detaching source_bot_id to NULL while keeping baseline.
        const hard = yield* bots.remove({ botId: bot.botId, mode: "hard" });
        expect(hard.mode).toBe("hard");
        const [detachedRow] = yield* sql<{
          readonly status: string;
          readonly source_bot_id: string | null;
          readonly baseline_json: string;
        }>`
          SELECT status, source_bot_id, baseline_json
          FROM room_member_instances
          WHERE instance_id = ${memberA.instanceId}
        `;
        expect(detachedRow?.status).toBe("removed");
        expect(detachedRow?.source_bot_id).toBeNull();
        expect(detachedRow?.baseline_json).toBe(memberARow?.baseline_json);
        const missing = yield* bots.get({ botId: bot.botId }).pipe(Effect.flip);
        expect(missing.code).toBe("not_found");
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );

  it.effect(
    "supports bots.updateNote, bots.previewUpgrade, and bots.get standaloneThread + upgrade metadata",
    () => {
      const mcpTracker = {
        revoked: [] as string[],
        cleared: [] as string[],
        forgotten: [] as string[],
      };
      const harness = makeHarness({ mcpTracker });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const sql = yield* SqlClient.SqlClient;
        yield* insertProject(sql);

        const template = yield* templates.create({ name: "Reviewer", spec: baseSpec });
        const bot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Lens",
          copySeedNotes: false,
          overrides: {
            persona: { mode: "override", value: "Local custom persona" },
          },
        });
        expect(bot.standaloneThread).toBeNull();
        expect(bot.latestTemplateVersion).toBe(1);
        expect(bot.templateUpgradeAvailable).toBe(false);

        // Start standalone session -> bots.get exposes standaloneThread metadata.
        const sent = yield* bots.sendMessage({
          botId: bot.botId,
          text: "hello",
          projectId: ProjectId.make("proj:test"),
        });
        const loaded = yield* bots.get({ botId: bot.botId });
        expect(loaded.standaloneThread).toEqual({
          threadId: sent.threadId,
          projectId: ProjectId.make("proj:test"),
          bindingKind: "mounted",
        });

        // updateNote: edits text, enforces 16KiB budget, rejects duplicates, replays commandId.
        const added = yield* bots.addNote({ botId: bot.botId, text: "First note" });
        yield* bots.addNote({ botId: bot.botId, text: "Second note" });
        const updateCmd = CommandId.make("cmd:update-note-1");
        const updated = yield* bots.updateNote({
          botId: bot.botId,
          noteId: added.noteId,
          text: "Updated first note",
          commandId: updateCmd,
        });
        expect(updated.text).toBe("Updated first note");
        const replayed = yield* bots.updateNote({
          botId: bot.botId,
          noteId: added.noteId,
          text: "Updated first note",
          commandId: updateCmd,
        });
        expect(replayed).toEqual(updated);
        const dup = yield* bots
          .updateNote({ botId: bot.botId, noteId: added.noteId, text: "Second note" })
          .pipe(Effect.flip);
        expect(dup.code).toBe("conflict");
        const tooBig = yield* bots
          .updateNote({
            botId: bot.botId,
            noteId: added.noteId,
            text: "a".repeat(16 * 1024 + 1),
          })
          .pipe(Effect.flip);
        expect(tooBig.code).toBe("invalid_request");

        // Publish template v2 -> bots.get flags upgrade available & previewUpgrade reports conflict + MCP revocation.
        yield* templates.update({
          templateId: template.templateId,
          expectedHeadVersion: 1,
          name: "Reviewer",
          spec: {
            ...baseSpec,
            persona: "Updated template persona",
            allowMcp: false,
          },
        });
        const refreshed = yield* bots.get({ botId: bot.botId });
        expect(refreshed.latestTemplateVersion).toBe(2);
        expect(refreshed.templateUpgradeAvailable).toBe(true);

        const preview = yield* bots.previewUpgrade({ botId: bot.botId });
        expect(preview.changedFields).toEqual(["persona", "allowMcp"]);
        expect(preview.autoAppliedFields).toEqual(["allowMcp"]);
        expect(preview.conflicts.map((conflict) => conflict.field)).toEqual(["persona"]);
        expect(preview.willRevokeMcp).toBe(true);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );

  it.effect(
    "soft-delete acquires RoomWriteLock for active membership rooms in lexicographical order",
    () => {
      const lockTracker: Array<string> = [];
      const harness = makeHarness({ lockTracker });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;

        yield* insertProject(sql);
        const roomZ = RoomId.make("room:z-last");
        const roomA = RoomId.make("room:a-first");
        const roomM = RoomId.make("room:m-middle");
        yield* insertRoom(sql, roomZ, "full-access", "thread:host-z");
        yield* insertRoom(sql, roomA, "full-access", "thread:host-a");
        yield* insertRoom(sql, roomM, "full-access", "thread:host-m");

        const template = yield* templates.create({ name: "LockOrder", spec: baseSpec });
        const bot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Ordered",
          copySeedNotes: false,
        });
        // Add in unsorted order so lock ordering must sort explicitly.
        yield* members.addBotMember({ roomId: roomZ, botId: bot.botId as BotId });
        yield* members.addBotMember({ roomId: roomA, botId: bot.botId as BotId });
        yield* members.addBotMember({ roomId: roomM, botId: bot.botId as BotId });

        lockTracker.length = 0;
        yield* bots.remove({ botId: bot.botId, mode: "soft", removeFromRooms: true });

        expect(lockTracker).toEqual([`bot:${bot.botId}`, roomA, roomM, roomZ]);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );

  it.effect(
    "soft-delete commandId replay gates isolated-session stops and protects restored active Bots from MCP revocation",
    () => {
      const mcpTracker = {
        revoked: [] as string[],
        cleared: [] as string[],
        forgotten: [] as string[],
      };
      const stoppedIsolatedRooms: Array<RoomId> = [];
      const harness = makeHarness({ mcpTracker, stoppedIsolatedRooms });
      return Effect.gen(function* () {
        yield* runMigrations();
        const templates = yield* BotTemplateService.BotTemplateService;
        const bots = yield* BotService.BotService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;

        yield* insertProject(sql);
        const roomA = RoomId.make("room:replay-gate");
        yield* insertRoom(sql, roomA, "full-access", "thread:host-replay");

        const template = yield* templates.create({ name: "ReplayGuard", spec: baseSpec });
        const bot = yield* bots.create({
          templateId: template.templateId,
          pinnedVersion: 1,
          name: "Phoenix",
          copySeedNotes: false,
        });
        const sent = yield* bots.sendMessage({
          botId: bot.botId,
          text: "standalone init",
          projectId: ProjectId.make("proj:test"),
        });
        const memberA = yield* members.addBotMember({
          roomId: roomA,
          botId: bot.botId as BotId,
        });
        // Seed an active round where this member is the moderator so soft-delete cancels it.
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, pending_question, summary, stop_reason,
            route_generation, epoch, lease_owner, lease_expires_at, heartbeat_at,
            created_at, updated_at, ended_at
          ) VALUES (
            'round:old-1', ${roomA}, 1, 'moderated', ${memberA.instanceId},
            4, 0, 'active', 'active', NULL, NULL, NULL,
            0, 0, NULL, NULL, NULL,
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
          )
        `;

        const cmdId = CommandId.make("cmd:bot-remove-replay-1");
        yield* bots.remove({
          botId: bot.botId,
          mode: "soft",
          removeFromRooms: true,
          commandId: cmdId,
        });
        expect(stoppedIsolatedRooms).toEqual([roomA]);
        expect(mcpTracker.revoked).toContain(sent.threadId);

        // 1) Replay while still deleted & room still at same route_generation -> idempotent crash recovery still stops.
        stoppedIsolatedRooms.length = 0;
        mcpTracker.revoked.length = 0;
        yield* bots.remove({
          botId: bot.botId,
          mode: "soft",
          removeFromRooms: true,
          commandId: cmdId,
        });
        expect(stoppedIsolatedRooms).toEqual([roomA]);
        expect(mcpTracker.revoked).toContain(sent.threadId);

        // 2) Room moves on (route_generation bumped + new active round) AND Bot is restored to active.
        yield* sql`
          UPDATE rooms SET route_generation = route_generation + 1 WHERE room_id = ${roomA}
        `;
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, pending_question, summary, stop_reason,
            route_generation, epoch, lease_owner, lease_expires_at, heartbeat_at,
            created_at, updated_at, ended_at
          ) VALUES (
            'round:new-2', ${roomA}, 2, 'moderated', NULL,
            4, 0, 'active', 'active', NULL, NULL, NULL,
            2, 0, NULL, NULL, NULL,
            '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z', NULL
          )
        `;
        const restored = yield* bots.restore({ botId: bot.botId });
        expect(restored.status).toBe("active");

        stoppedIsolatedRooms.length = 0;
        mcpTracker.revoked.length = 0;
        yield* bots.remove({
          botId: bot.botId,
          mode: "soft",
          removeFromRooms: true,
          commandId: cmdId,
        });
        // Replay MUST NOT kill the newer room round or revoke MCP on the restored active Bot's standalone thread.
        expect(stoppedIsolatedRooms).toEqual([]);
        expect(mcpTracker.revoked).not.toContain(sent.threadId);
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(CurrentCaller, makeOwnerCaller()),
      );
    },
  );
});
