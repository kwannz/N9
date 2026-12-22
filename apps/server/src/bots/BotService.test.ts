// 职责：BotService 生命周期集成测试：鉴权、版本化创建、显式升级、房间成员传播与会话轮换。
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  CommandId,
  ProviderInstanceId,
  RoomId,
  ThreadId,
  type AuthEnvironmentScope,
  type BotTemplateSpec,
} from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RoomWriteLock from "../rooms/RoomWriteLock.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as BotService from "./BotService.ts";
import * as BotTemplateService from "./BotTemplateService.ts";
import * as RoomMemberService from "../rooms/RoomMemberService.ts";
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

const insertRoom = (sql: SqlClient.SqlClient, roomId: RoomId, ceiling: string) =>
  sql`
    INSERT INTO rooms (
      room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
      runtime_mode_ceiling, orchestration_json, epoch, route_generation,
      metadata_version, paused, archived_at, created_at, updated_at
    ) VALUES (
      ${roomId}, 'Room', 'User', NULL, 'mentions', 4, ${ceiling},
      '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
      0, 0, 0, 0, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    )
  `;

const insertProject = (sql: SqlClient.SqlClient) =>
  sql`
    INSERT INTO projection_projects (
      project_id, title, has_custom_title, workspace_root, default_model_selection_json,
      default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
      tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
    ) VALUES (
      'proj:test', 'Repo', 0, '/tmp/repo',
      '{"instanceId":"n9","model":"deepseek-chat"}',
      NULL, 0, NULL, NULL, '[]',
      '[]', NULL, NULL,
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;

const makeFakeThreads = () => {
  const commands: Array<Record<string, unknown>> = [];
  const shells = new Map<string, { deletedAt: null; runtimeMode: string; projectId: string }>();
  const service = {
    dispatch: (command: Record<string, unknown>) =>
      Effect.sync(() => {
        commands.push(command);
        if (command["type"] === "thread.create") {
          shells.set(String(command["threadId"]), {
            deletedAt: null,
            runtimeMode: String(command["runtimeMode"]),
            projectId: String(command["projectId"]),
          });
        }
        if (command["type"] === "thread.runtime-mode.set") {
          const shell = shells.get(String(command["threadId"]));
          if (shell !== undefined) shell.runtimeMode = String(command["runtimeMode"]);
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
  return { commands, shells, service };
};

const makeHarness = () => {
  const fakeThreads = makeFakeThreads();
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const threadsLayer = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    fakeThreads.service as unknown as ThreadManagementService.ThreadManagementService["Service"],
  );
  const shared = Layer.mergeAll(sqlite, RoomWriteLock.layer, threadsLayer);
  const layer = Layer.mergeAll(
    shared,
    BotTemplateService.layer.pipe(Layer.provide(sqlite)),
    BotService.layer.pipe(Layer.provide(shared)),
    RoomMemberService.layer.pipe(Layer.provide(shared)),
  );
  return { layer, commands: fakeThreads.commands, shells: fakeThreads.shells };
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
        VALUES (${roomId}, ${member.instanceId}, 'project:one', 'mounted', 'active', 'thread:room-one', NULL, '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`UPDATE room_member_instances SET current_thread_id = 'thread:room-one' WHERE room_id = ${roomId} AND instance_id = ${member.instanceId}`;
      harness.shells.set("thread:room-one", {
        deletedAt: null,
        runtimeMode: "full-access",
        projectId: "project:one",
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
});
