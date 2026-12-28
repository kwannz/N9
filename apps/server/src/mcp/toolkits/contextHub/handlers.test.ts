// oxlint-disable effecttsgo/node-builtin-import -- Tests create real temporary directories for skill discovery.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  RoomId,
  RoomMemberCapability,
  RoomMemberInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer } from "effect/ai";

import * as ContextHubService from "../../../contextHub/ContextHubService.ts";
import {
  formatLargeTextPointer,
  storeLargeTextPointer,
} from "../../../contextHub/largeTextPointer.ts";
import {
  joinConfiguredPath,
  normalizeConfiguredPath,
  reconcileSessionSkillRows,
  scanSkillDirectory,
  sessionSkillMetadata,
} from "../../../contextHub/skillIndex.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import type { SkillSourceRoot } from "../../../contextHub/skillIndex.ts";
import { parseSections, resolveSection } from "../../../contextHub/sections.ts";
import * as RoomAccessPolicy from "../../../rooms/access/RoomAccessPolicy.ts";
import { ThreadAccessPolicyPort } from "../../../rooms/access/ThreadAccessPolicyPort.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as ContextHubHandlers from "./handlers.ts";
import { ContextHubToolkit } from "./tools.ts";

const ts = "2026-01-01T00:00:00.000Z";
const encodeCapabilities = Schema.encodeSync(Schema.Array(RoomMemberCapability));
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "ctx-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "ctx-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const sqlite = SqlitePersistence.layerMemory;
const layerTest = McpHttpServer.toolkitRegistration(
  ContextHubToolkit,
  ContextHubHandlers.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      McpHttpServer.layerInProcessMcpServer,
      ContextHubService.layer,
      RoomAccessPolicy.layer,
      McpToolAccessTestkit.liveThreadsLayer,
    ),
  ),
  Layer.provideMerge(sqlite),
);

const roomA = RoomId.make("room:ctx-a");
const roomB = RoomId.make("room:ctx-b");
const threadA = ThreadId.make("thread:ctx-a");
const threadB = ThreadId.make("thread:ctx-b");
const instanceA = RoomMemberInstanceId.make("rmi:ctx-a");
const instanceB = RoomMemberInstanceId.make("rmi:ctx-b");
const instanceMod = RoomMemberInstanceId.make("rmi:ctx-mod");

const invocationFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:ctx-test"),
  requestNamespace: "provider-session:ctx-test",
  thread: {
    threadId,
    providerSessionId: "provider-session:ctx-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  roomMember: true,
});

const callTool = (name: string, args: Record<string, unknown>, threadId: ThreadId) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocationFor(threadId)),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const seedRoomWithMember = Effect.fn("contextHub.test.seed")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly threadId: string;
    readonly capabilities?: ReadonlyArray<RoomMemberCapability> | undefined;
    readonly allowMcp?: boolean | undefined;
    readonly allowedTools?: ReadonlyArray<string> | null | undefined;
  },
) {
  const capabilities = encodeCapabilities(
    input.capabilities ?? [
      "room.read_timeline",
      "room.ask",
      "room.tell",
      "room.pin.write",
      "room.note.write",
    ],
  );
  const baseline = {
    persona: "Test persona",
    defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
    runtimeModeLimit: "full-access",
    allowMcp: input.allowMcp ?? true,
    ...(input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools }),
    skills: [],
    seedNotes: [],
  } as const;
  const baselineJson = JSON.stringify(baseline);
  yield* sql`
    INSERT OR IGNORE INTO bot_templates (
      template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
    ) VALUES (
      ${"tpl:" + input.instanceId}, ${input.instanceId}, ${input.instanceId.toLowerCase()}, 'active', 1,
      '{"kind":"manual"}', ${ts}, ${ts}, NULL
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO bot_template_versions (
      template_id, version, spec_json, content_hash, change_note, created_at
    ) VALUES (
      ${"tpl:" + input.instanceId}, 1, ${baselineJson}, ${"hash:" + input.instanceId}, NULL, ${ts}
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO rooms (
      room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
      runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
      paused, archived_at, project_binding, created_at, updated_at
    ) VALUES (
      ${input.roomId}, ${input.roomId}, 'User', NULL, 'mentions', 8,
      'full-access', '{"mode":"group_engine","engineMode":"moderated","moderatorInstanceId":"rmi:ctx-mod","maxTurnsPerRound":3}',
      0, 0, 0, 0, NULL, 'project', ${ts}, ${ts}
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO room_member_instances (
      instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
      display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
      current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
      created_at, updated_at
    ) VALUES (
      ${input.instanceId}, ${input.roomId}, NULL, ${"tpl:" + input.instanceId}, 1, 'active',
      ${input.instanceId}, ${baselineJson}, '{}', '{"kind":"none"}',
      ${JSON.stringify(capabilities)},
      ${input.threadId}, NULL, ${ts}, NULL, NULL, ${ts}, ${ts}
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO room_instance_threads (
      room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
    ) VALUES (
      ${input.roomId}, ${input.instanceId}, ${"proj:" + input.instanceId}, 'scratch', 'active',
      ${input.threadId}, NULL, ${ts}
    )
  `;
});

it.effect("service ctxPut/ctxGet/ctxIndex/ctxSearch end-to-end", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ContextHubService.ContextHubService;
    yield* seedRoomWithMember(sql, {
      roomId: roomA,
      instanceId: instanceA,
      threadId: threadA,
      capabilities: ["room.context.write"],
    });
    yield* seedRoomWithMember(sql, {
      roomId: roomB,
      instanceId: instanceB,
      threadId: threadB,
    });
    yield* seedRoomWithMember(sql, {
      roomId: roomA,
      instanceId: instanceMod,
      threadId: ThreadId.make("thread:ctx-mod"),
    });
    const put = yield* service.ctxPut(
      { roomId: roomA, instanceId: instanceA },
      {
        scope: "notes",
        key: "plan",
        title: "Plan",
        summary: "The plan",
        content: "# Heading\nbody text",
      },
    );
    expect(put.handle).toBe("ctx://notes/plan");
    const got = yield* service.ctxGet(
      { roomId: roomA, instanceId: instanceA },
      {
        handle: "ctx://notes/plan",
      },
    );
    expect(got.text).toContain("body text");
    expect(got.sections.length).toBeGreaterThan(0);
    const indexed = yield* service.ctxIndex({ roomId: roomA, instanceId: instanceA });
    expect(indexed.entries.map((entry) => entry.handle)).toEqual(["ctx://notes/plan"]);
    const searched = yield* service.ctxSearch(
      { roomId: roomA, instanceId: instanceA },
      {
        query: "body",
      },
    );
    expect(searched.hits.length).toBe(1);
    const ssot = yield* service.ctxSsotPatch(
      { roomId: roomA, instanceId: instanceMod },
      {
        scope: "main",
        expected_version: 0,
        goal: "Ship Wave 2",
        add_decisions: ["use F019"],
        add_open_questions: ["none"],
      },
    );
    expect(ssot.version).toBe(1);
  }).pipe(Effect.provide(layerTest)),
);

interface ToolResultView {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly structuredContent?: Record<string, unknown>;
}

const asView = (result: unknown) => result as ToolResultView;
const callView = (name: string, args: Record<string, unknown>, threadId: ThreadId) =>
  callTool(name, args, threadId).pipe(Effect.map(asView));
const roundTrip = (view: ToolResultView) =>
  view.content?.map((part) => part.text ?? "").join("") ?? "";

describe("ContextHubToolkit ACL", () => {
  it.effect(
    "keeps room A data invisible and immutable from room B and rejects unmanaged threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceA,
          threadId: threadA,
          capabilities: ["room.context.write"],
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomB,
          instanceId: instanceB,
          threadId: threadB,
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceMod,
          threadId: ThreadId.make("thread:ctx-mod"),
        });

        const written = roundTrip(
          yield* callView(
            "ctx_put",
            {
              scope: "shared",
              key: "secret",
              title: "Secret",
              summary: "A secret",
              content: "# Session\nbody from A",
            },
            threadA,
          ),
        );
        assert.match(written, /ctx:\/\/shared\/secret/);

        const indexedA = yield* service.ctxIndex({ roomId: roomA, instanceId: instanceA });
        assert.deepStrictEqual(
          indexedA.entries.map((entry) => entry.handle),
          ["ctx://shared/secret"],
        );

        const indexedB = yield* service.ctxIndex({ roomId: roomB, instanceId: instanceB });
        assert.deepStrictEqual(indexedB.entries, []);

        const searchedB = yield* service.ctxSearch(
          { roomId: roomB, instanceId: instanceB },
          {
            query: "body",
          },
        );
        assert.deepStrictEqual(searchedB.hits, []);

        const ssotA = yield* service.ctxSsotPatch(
          { roomId: roomA, instanceId: instanceMod },
          {
            scope: "main",
            expected_version: 0,
            goal: "Ship Wave 2",
            add_decisions: ["use F019"],
          },
        );
        assert.strictEqual(ssotA.version, 1);
        const ssotB = yield* service.ctxSsotGet(
          { roomId: roomB, instanceId: instanceB },
          {
            scope: "main",
          },
        );
        assert.strictEqual(ssotB.version, 0);

        // Tool-level failure for an unmanaged thread: cannot read room A's entry.
        const unmanaged = yield* callTool(
          "ctx_get",
          { handle: "ctx://shared/secret" },
          ThreadId.make("thread:unmanaged"),
        );
        assert.isTrue(unmanaged.isError === true);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("uses binding guidance when a legacy room member fails auth", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
      });
      yield* sql`UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${roomA}`;
      yield* sql`
          UPDATE room_member_instances SET status = 'removed'
          WHERE instance_id = ${instanceA}
        `;
      const failed = yield* service
        .ctxSsotPatch(
          { roomId: roomA, instanceId: instanceA },
          { scope: "main", expected_version: 0, goal: "body" },
        )
        .pipe(Effect.flip);
      assert.strictEqual(failed.code, "room_member_revoked");
      assert.include(failed.message, "Bind it to a project");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHubService SSOT CAS", () => {
  it.effect(
    "restricts SSOT writers to moderator or explicit capability and rejects stale versions",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceA,
          threadId: threadA,
          capabilities: ["room.context.write"],
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceMod,
          threadId: ThreadId.make("thread:ctx-mod"),
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: RoomMemberInstanceId.make("rmi:ctx-unauth"),
          threadId: ThreadId.make("thread:ctx-unauth"),
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomB,
          instanceId: instanceB,
          threadId: threadB,
          capabilities: ["room.context.write"],
        });
        yield* sql`
        UPDATE rooms SET orchestration_json = '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}'
        WHERE room_id = ${roomB}
      `;
        const principalA = { roomId: roomA, instanceId: instanceA };
        const principalMod = { roomId: roomA, instanceId: instanceMod };
        const principalUnauth = {
          roomId: roomA,
          instanceId: RoomMemberInstanceId.make("rmi:ctx-unauth"),
        };

        // Unauthorized member cannot patch.
        const forbidden = yield* service
          .ctxSsotPatch(principalUnauth, { scope: "main", expected_version: 0, goal: "nope" })
          .pipe(Effect.flip);
        assert.strictEqual(forbidden.code, "SSOT_WRITE_FORBIDDEN");

        // Moderator can write without an explicit capability.
        const byModerator = yield* service.ctxSsotPatch(principalMod, {
          scope: "main",
          expected_version: 0,
          goal: "moderated",
        });
        assert.strictEqual(byModerator.version, 1);

        // Explicit room.context.write capability can write.
        const byCapability = yield* service.ctxSsotPatch(principalA, {
          scope: "main",
          expected_version: 1,
          add_decisions: ["capability write"],
        });
        assert.strictEqual(byCapability.version, 2);

        // Concurrent CAS: exactly one writer wins for the same expected_version.
        const outcomes = yield* Effect.all(
          [
            service
              .ctxSsotPatch(principalA, { scope: "main", expected_version: 2, goal: "one" })
              .pipe(Effect.result),
            service
              .ctxSsotPatch(principalA, { scope: "main", expected_version: 2, goal: "two" })
              .pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        const successes = outcomes.filter(Result.isSuccess);
        const failures = outcomes.filter(Result.isFailure);
        assert.strictEqual(successes.length, 1);
        assert.strictEqual(failures.length, 1);
        assert.strictEqual(successes[0]!.success.version, 3);
        assert.strictEqual(failures[0]!.failure.code, "VERSION_CONFLICT");
        assert.strictEqual(failures[0]!.failure.details?.current_version, 3);

        // Router room requires explicit room.context.write capability; a member named 'lead' has no magic.
        yield* seedRoomWithMember(sql, {
          roomId: roomB,
          instanceId: RoomMemberInstanceId.make("rmi:ctx-b-default"),
          threadId: ThreadId.make("thread:ctx-b-default"),
        });
        const noExplicit = yield* service
          .ctxSsotPatch(
            { roomId: roomB, instanceId: RoomMemberInstanceId.make("rmi:ctx-b-default") },
            { scope: "main", expected_version: 0, goal: "nope" },
          )
          .pipe(Effect.flip);
        assert.strictEqual(noExplicit.code, "SSOT_WRITE_FORBIDDEN");
        const explicit = yield* service.ctxSsotPatch(
          { roomId: roomB, instanceId: instanceB },
          { scope: "main", expected_version: 0, goal: "explicit writer" },
        );
        assert.strictEqual(explicit.version, 1);
        assert.strictEqual(explicit.goal, "explicit writer");

        // Tombstoned and allowMcp=false callers are refused inside the write transaction.
        yield* sql`
          UPDATE room_member_instances SET status = 'removed'
          WHERE room_id = ${roomA} AND instance_id = ${instanceA}
        `;
        const revoked = yield* service
          .ctxSsotPatch(principalA, { scope: "main", expected_version: 3, goal: "late" })
          .pipe(Effect.flip);
        assert.strictEqual(revoked.code, "room_member_revoked");
        const disabledBaseline = JSON.stringify({
          persona: "Test persona",
          defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
          runtimeModeLimit: "full-access",
          allowMcp: false,
          skills: [],
          seedNotes: [],
        });
        yield* sql`
          UPDATE room_member_instances
          SET status = 'active', baseline_json = ${disabledBaseline}
          WHERE room_id = ${roomA} AND instance_id = ${instanceA}
        `;
        const mcpDisabled = yield* service
          .ctxSsotPatch(principalA, { scope: "main", expected_version: 3, goal: "late" })
          .pipe(Effect.flip);
        assert.strictEqual(mcpDisabled.code, "room_mcp_disabled");
      }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHubToolkit realtime ACL", () => {
  it.effect(
    "allows zero-folder allowMcp members and revokes immediately when tombstoned or allowMcp=false",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const roomRT = RoomId.make("room:ctx-rt");
        const threadRT = ThreadId.make("thread:ctx-rt");
        const instanceRT = RoomMemberInstanceId.make("rmi:ctx-rt");
        yield* seedRoomWithMember(sql, {
          roomId: roomRT,
          instanceId: instanceRT,
          threadId: threadRT,
          capabilities: [],
        });
        const principal = { roomId: roomRT, instanceId: instanceRT };
        const put = yield* callView(
          "ctx_put",
          { scope: "notes", key: "one", title: "One", summary: "s", content: "zero folder body" },
          threadRT,
        );
        assert.isFalse(put.isError === true);
        const got = yield* callView("ctx_get", { handle: "ctx://notes/one" }, threadRT);
        assert.isFalse(got.isError === true);

        // Tombstone the member, then reuse the same thread scope: read must fail.
        yield* sql`UPDATE room_member_instances SET status = 'removed' WHERE room_id = ${roomRT}`;
        const afterRevoke = yield* callView("ctx_get", { handle: "ctx://notes/one" }, threadRT);
        assert.isTrue(afterRevoke.isError === true);

        // Restore active membership but disable MCP: read must still fail.
        yield* sql`UPDATE room_member_instances SET status = 'active' WHERE room_id = ${roomRT}`;
        const disabledBaseline = JSON.stringify({
          persona: "Test persona",
          defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
          runtimeModeLimit: "full-access",
          allowMcp: false,
          skills: [],
          seedNotes: [],
        });
        yield* sql`
        UPDATE room_member_instances SET baseline_json = ${disabledBaseline}
        WHERE room_id = ${roomRT}
      `;
        const disabled = yield* callView("ctx_get", { handle: "ctx://notes/one" }, threadRT);
        assert.isTrue(disabled.isError === true);

        // Re-enable MCP with a tool whitelist; allowed tool succeeds, others are refused.
        const scopedBaseline = JSON.stringify({
          persona: "Test persona",
          defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
          runtimeModeLimit: "full-access",
          allowMcp: true,
          allowedTools: ["ctx_get"],
          skills: [],
          seedNotes: [],
        });
        yield* sql`
        UPDATE room_member_instances SET baseline_json = ${scopedBaseline}
        WHERE room_id = ${roomRT}
      `;
        const scopedGet = yield* callView("ctx_get", { handle: "ctx://notes/one" }, threadRT);
        assert.isFalse(scopedGet.isError === true);
        const scopedPut = yield* callView(
          "ctx_put",
          { scope: "notes", key: "two", title: "Two", summary: "s", content: "blocked" },
          threadRT,
        );
        assert.isTrue(scopedPut.isError === true);
        assert.isDefined(principal);
      }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHubToolkit cross-room operations", () => {
  it.effect("binds every tool to the caller's room and refuses unmanaged threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
        capabilities: ["room.context.write"],
      });
      yield* seedRoomWithMember(sql, {
        roomId: roomB,
        instanceId: instanceB,
        threadId: threadB,
      });
      const principalA = { roomId: roomA, instanceId: instanceA };
      const principalB = { roomId: roomB, instanceId: instanceB };
      const port = yield* ThreadAccessPolicyPort;
      assert.isDefined(port);
      const resolution = port === undefined ? undefined : yield* port.resolveThreadAccess(threadA);
      assert.strictEqual(resolution?.kind, "active_room_member");
      if (resolution?.kind === "active_room_member") {
        assert.include(resolution.capabilities ?? [], "room.context.write");
        assert.strictEqual(
          resolution.orchestration?.mode === "group_engine"
            ? resolution.orchestration.moderatorInstanceId
            : null,
          "rmi:ctx-mod",
        );
      }

      const putA = yield* callView(
        "ctx_put",
        {
          scope: "shared",
          key: "secret",
          title: "A title",
          summary: "A summary",
          content: "body from A",
        },
        threadA,
      );
      assert.isFalse(putA.isError === true);
      assert.strictEqual(putA.structuredContent?.handle, "ctx://shared/secret");

      const getB = yield* callView("ctx_get", { handle: "ctx://shared/secret" }, threadB);
      assert.isTrue(getB.isError === true);
      const forged = yield* Effect.flip(
        callTool("ctx_get", { handle: "ctx://shared/secret", room_id: roomB }, threadA),
      );
      assert.include(forged.message, 'Unknown argument "room_id"');
      const scopedB = yield* service
        .ctxGet(principalB, { scope: "shared", key: "secret" })
        .pipe(Effect.flip);
      assert.strictEqual(scopedB.code, "NOT_FOUND");
      const indexB = yield* callView("ctx_index", {}, threadB);
      assert.isFalse(indexB.isError === true);
      assert.deepStrictEqual(indexB.structuredContent?.entries, []);
      const searchB = yield* callView("ctx_search", { query: "A" }, threadB);
      assert.isFalse(searchB.isError === true);
      assert.deepStrictEqual(searchB.structuredContent?.hits, []);

      // Same scope/key in room B writes only room B's namespace.
      const putB = yield* callView(
        "ctx_put",
        {
          scope: "shared",
          key: "secret",
          title: "B title",
          summary: "B summary",
          content: "body from B",
        },
        threadB,
      );
      assert.isFalse(putB.isError === true);
      const fromA = yield* service.ctxGet(principalA, { handle: "ctx://shared/secret" });
      assert.include(fromA.text, "body from A");
      const fromB = yield* service.ctxGet(principalB, { handle: "ctx://shared/secret" });
      assert.include(fromB.text, "body from B");

      // SSOT cannot be read or patched across rooms.
      const patchB = yield* callView(
        "ctx_ssot_patch",
        { scope: "main", expected_version: 0, goal: "B goal" },
        threadB,
      );
      assert.isTrue(patchB.isError === true);
      assert.include(roundTrip(patchB), "SSOT_WRITE_FORBIDDEN");
      const ssotB = yield* callView("ctx_ssot_get", { scope: "main" }, threadB);
      assert.isFalse(ssotB.isError === true);
      assert.strictEqual(ssotB.structuredContent?.version, 0);

      // Session skills stay private to (room, instance).
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      const putSession = yield* callView(
        "ctx_put",
        {
          scope: sessionScope,
          key: "sess",
          title: "Session skill",
          summary: "session summary",
          content:
            "---\nname: session-only\ndescription: private skill\n---\n# Session\nprivate body",
        },
        threadA,
      );
      assert.isFalse(putSession.isError === true);
      const sessionSearchA = yield* service.skillSearch(principalA, { query: "session-only" });
      assert.strictEqual(sessionSearchA.skills.length, 1);
      const sessionSkillId = sessionSearchA.skills[0]!.skill_id;
      const sessionSearchB = yield* service.skillSearch(principalB, { query: "session-only" });
      assert.strictEqual(sessionSearchB.skills.length, 0);
      const sessionGetB = yield* service
        .skillGet(principalB, { skill_id: sessionSkillId })
        .pipe(Effect.flip);
      assert.strictEqual(sessionGetB.code, "NOT_FOUND");

      const unmanagedThread = ThreadId.make("thread:ctx-unmanaged");
      const unmanagedCalls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
        ["ctx_get", { handle: "ctx://shared/secret" }],
        ["ctx_put", { scope: "x", key: "y", title: "T", summary: "s", content: "c" }],
        ["ctx_index", {}],
        ["ctx_search", { query: "anything" }],
        ["ctx_ssot_get", { scope: "main" }],
        ["ctx_ssot_patch", { scope: "main", expected_version: 0, goal: "g" }],
        ["skill_search", { query: "anything" }],
        ["skill_get", { skill_id: "missing" }],
      ];
      for (const [name, args] of unmanagedCalls) {
        const result = yield* callView(name, args, unmanagedThread);
        assert.isTrue(result.isError === true, `${name} should reject unmanaged threads`);
      }
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub large text pointers and TTL", () => {
  it.effect("stores, overwrites, previews and prunes large text entries", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
        capabilities: [],
      });

      const longContent = `<script>alert("x")</script>` + "A".repeat(4500);
      const pointer = yield* service.putLargeTextPointer(principal, {
        messageId: "m1",
        content: longContent,
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      expect(pointer).toContain("ctx://large-text/msg-m1");
      const quoted = formatLargeTextPointer(
        longContent,
        {
          handle: "ctx://large-text/msg-m1",
          sections: [{ index: 1, level: 1, heading: "H", start: 0, end: 3, chars: 3 }],
          total_sections: 1,
        },
        { history: true },
      );
      expect(quoted).toContain("quoted_history");
      expect(quoted).toContain("\\u003c");
      expect(pointer).toContain("\\u003c");
      expect(pointer).not.toContain("<script>");

      const overwritten = "<b>" + "B".repeat(5000);
      yield* service.putLargeTextPointer(principal, {
        messageId: "m1",
        content: overwritten,
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      const got = yield* service.ctxGet(principal, { handle: "ctx://large-text/msg-m1" });
      expect(got.char_count).toBe(overwritten.length);
      expect(got.returned_chars).toBe(4_000);
      expect(got.truncated).toBe(true);
      const rest = yield* service.ctxGet(principal, {
        handle: "ctx://large-text/msg-m1",
        offset: got.next_offset!,
      });
      expect(rest.text).toBe(overwritten.slice(4_000));

      // Large-document preview and UTF-8 hard cap.
      const big = "# Big\n" + "x".repeat(20_000);
      yield* service.ctxPut(principal, {
        scope: "docs",
        key: "big",
        title: "Big doc",
        summary: "big",
        content: big,
      });
      const previewPage = yield* service.ctxGet(principal, { handle: "ctx://docs/big" });
      expect(previewPage.preview).toBe(true);
      expect(previewPage.returned_chars).toBeLessThanOrEqual(4_000);
      const fullPage = yield* service.ctxGet(principal, { handle: "ctx://docs/big", full: true });
      expect(Buffer.byteLength(fullPage.text, "utf8")).toBeLessThanOrEqual(16 * 1024);
      expect(fullPage.truncated).toBe(true);
      const tail = yield* service.ctxGet(principal, {
        handle: "ctx://docs/big",
        full: true,
        offset: fullPage.next_offset!,
      });
      expect(fullPage.text + tail.text).toBe(big);
      const sectionPage = yield* service.ctxGet(principal, {
        handle: "ctx://docs/big",
        section: "Big",
      });
      expect(sectionPage.selected_section?.heading).toBe("Big");
      expect(sectionPage.text.startsWith("# Big")).toBe(true);
      const byScopeKey = yield* service.ctxGet(principal, { scope: "docs", key: "big" });
      expect(byScopeKey.handle).toBe("ctx://docs/big");

      const emoji = "# Emoji\n" + "😀".repeat(8_000);
      yield* service.ctxPut(principal, {
        scope: "emoji",
        key: "e",
        title: "Emoji doc",
        summary: "emoji",
        content: emoji,
      });
      const emojiPage = yield* service.ctxGet(principal, { handle: "ctx://emoji/e", full: true });
      expect(Buffer.byteLength(emojiPage.text, "utf8")).toBeLessThanOrEqual(16 * 1024);
      expect(emojiPage.text.isWellFormed()).toBe(true);

      // TTL, expiry filtering, prune and FTS cleanup.
      yield* service.ctxPut(principal, {
        scope: "ttl",
        key: "past",
        title: "Past",
        summary: "s",
        content: "oldttl token",
        expires_at: "2000-01-01T00:00:00.000Z",
      });
      yield* service.ctxPut(principal, {
        scope: "ttl",
        key: "future",
        title: "Future",
        summary: "s",
        content: "futurettl token",
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      yield* service.ctxPut(principal, {
        scope: "ttl",
        key: "forever",
        title: "Forever",
        summary: "s",
        content: "foreverttl token",
      });
      const visible = yield* service.ctxIndex(principal, { scope: "ttl" });
      expect(visible.entries.map((entry) => entry.key).toSorted()).toEqual(["forever", "future"]);
      const before = yield* service.ctxSearch(principal, { query: "oldttl" });
      expect(before.hits).toEqual([]);
      expect(yield* service.pruneExpiredEntries("2026-06-01T00:00:00.000Z")).toBe(1);
      const after = yield* service.ctxSearch(principal, { query: "oldttl" });
      expect(after.hits).toEqual([]);
      const future = yield* service.ctxSearch(principal, { query: "futurettl" });
      expect(future.hits.length).toBe(1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("falls back to full text when pointer write fails or times out", () =>
    Effect.gen(function* () {
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      const longContent = "<script>" + "A".repeat(5000);
      yield* seedRoomWithMember(yield* SqlClient.SqlClient, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
      });

      const failed = yield* storeLargeTextPointer(
        longContent,
        Effect.fail(new ContextHubService.ContextHubError({ code: "INTERNAL", message: "boom" })),
      );
      expect(failed).toBe(longContent);
      const timedOut = yield* storeLargeTextPointer(longContent, Effect.never, {
        timeout: Duration.millis(10),
      });
      expect(timedOut).toBe(longContent);
      const invalidKey = yield* service.putLargeTextPointer(principal, {
        key: "bad/key",
        content: longContent,
      });
      expect(invalidKey).toBe(longContent);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub layered skills", () => {
  it.effect(
    "dedupes by skill_name with session > role > global > builtin priority and isolates session skills",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceA,
          threadId: threadA,
          capabilities: ["room.context.write"],
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomB,
          instanceId: instanceB,
          threadId: threadB,
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: RoomMemberInstanceId.make("rmi:ctx-a2"),
          threadId: ThreadId.make("thread:ctx-a2"),
        });
        yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES
          ('', 'global', '', '', 'shared', 'Global shared desc', '# Global\nshared global body', '[]', 24, NULL, ${ts}),
          ('', 'builtin', '', '', 'shared', 'Builtin shared desc', '# Builtin\nshared builtin body', '[]', 27, NULL, ${ts}),
          (${roomA}, 'role', ${instanceA}, '', 'shared', 'Role shared desc', '# Role\nshared role body', '[]', 21, NULL, ${ts})
      `;
        const principalA = { roomId: roomA, instanceId: instanceA };
        const principalB = { roomId: roomB, instanceId: instanceB };

        const searchA = yield* service.skillSearch(principalA, { query: "shared" });
        assert.strictEqual(searchA.skills.length, 1);
        assert.strictEqual(searchA.skills[0]!.layer, "role");

        const searchB = yield* service.skillSearch(principalB, { query: "shared" });
        assert.strictEqual(searchB.skills.length, 1);
        assert.strictEqual(searchB.skills[0]!.layer, "global");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ctx_put session skills override lower layers and remain isolated", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
      });
      yield* seedRoomWithMember(sql, {
        roomId: roomB,
        instanceId: instanceB,
        threadId: threadB,
      });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES
          ('', 'global', '', '', 'shared', 'Global shared desc', '# Global\nshared global body', '[]', 24, NULL, ${ts}),
          ('', 'builtin', '', '', 'shared', 'Builtin shared desc', '# Builtin\nshared builtin body', '[]', 27, NULL, ${ts}),
          (${roomA}, 'role', ${instanceA}, '', 'shared', 'Role shared desc', '# Role\nshared role body', '[]', 21, NULL, ${ts})
      `;
      const principalA = { roomId: roomA, instanceId: instanceA };
      const principalA2 = { roomId: roomA, instanceId: RoomMemberInstanceId.make("rmi:ctx-a2") };
      const principalB = { roomId: roomB, instanceId: instanceB };

      const roleSearch = yield* service.skillSearch(principalA, { query: "shared" });
      assert.strictEqual(roleSearch.skills.length, 1);
      assert.strictEqual(roleSearch.skills[0]!.layer, "role");

      // Another room sees the shared global skill, not room A's role skill.
      const bSearch = yield* service.skillSearch(principalB, { query: "shared" });
      assert.strictEqual(bSearch.skills.length, 1);
      assert.strictEqual(bSearch.skills[0]!.layer, "global");

      // Another instance in room A also only sees the global skill.
      const a2Search = yield* service.skillSearch(principalA2, { query: "shared" });
      assert.strictEqual(a2Search.skills.length, 1);
      assert.strictEqual(a2Search.skills[0]!.layer, "global");

      // Session skill via ctxPut overrides the role and global layers for its writer.
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      yield* service.ctxPut(principalA, {
        scope: sessionScope,
        key: "session-entry",
        title: "Session skill",
        summary: "session summary",
        content:
          "---\nname: shared\ndescription: session shared desc\n---\n# Session\nsession body",
      });
      const sessionSearchA = yield* service.skillSearch(principalA, { query: "shared" });
      assert.strictEqual(sessionSearchA.skills.length, 1);
      assert.strictEqual(sessionSearchA.skills[0]!.layer, "session");
      const sessionGet = yield* service.skillGet(principalA, {
        skill_id: sessionSearchA.skills[0]!.skill_id,
      });
      assert.include(sessionGet.text, "session body");

      const sessionSkillId = sessionSearchA.skills[0]!.skill_id;
      const sessionGetB = yield* service
        .skillGet(principalB, { skill_id: sessionSkillId })
        .pipe(Effect.flip);
      assert.strictEqual(sessionGetB.code, "NOT_FOUND");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("disk skill scanning indexes good sources despite broken or escaping ones", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceA,
          threadId: threadA,
        });
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-skills-"));
        try {
          const roleRoot = NodePath.join(tempRoot, "role-root");
          const roleSkills = NodePath.join(roleRoot, "skills");
          const globalRoot = NodePath.join(tempRoot, "global-root");
          const globalSkills = NodePath.join(globalRoot, "skills");
          const outsideRoot = NodePath.join(tempRoot, "outside");
          const outsideSkill = NodePath.join(outsideRoot, "outside-skill");
          for (const directory of [
            roleSkills,
            globalSkills,
            outsideRoot,
            NodePath.join(roleSkills, "disk-role"),
            NodePath.join(globalSkills, "disk-global"),
            outsideSkill,
          ]) {
            NodeFS.mkdirSync(directory, { recursive: true });
          }
          const writeSkillFile = (path: string, content: string) =>
            Effect.sync(() => {
              NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
              NodeFS.writeFileSync(path, content);
            });
          yield* writeSkillFile(
            NodePath.join(roleSkills, "disk-role", "SKILL.md"),
            "# Disk Role\nrole disk body",
          );
          yield* writeSkillFile(
            NodePath.join(globalSkills, "disk-global", "SKILL.md"),
            "# Disk Global\nglobal disk body",
          );
          yield* writeSkillFile(
            NodePath.join(outsideSkill, "SKILL.md"),
            "# Escape\nescape outside body",
          );
          yield* Effect.try({
            try: () => {
              NodeFS.symlinkSync(outsideSkill, NodePath.join(roleSkills, "escape"));
              NodeFS.symlinkSync("loop-b", NodePath.join(roleSkills, "loop-a"));
              NodeFS.symlinkSync("loop-a", NodePath.join(roleSkills, "loop-b"));
            },
            catch: () => false,
          }).pipe(Effect.ignore);
          const scanned = scanSkillDirectory({
            layer: "role",
            rootDir: roleRoot,
            directory: roleSkills,
          });
          assert.strictEqual(
            scanned.skills.some((skill) => skill.name === "disk-role"),
            true,
          );
          assert.isAbove(scanned.warnings.length, 0);
          const result = yield* service.refreshSkills({ roomId: roomA, instanceId: instanceA }, [
            { layer: "role", rootDir: roleRoot, directory: roleSkills },
            { layer: "global", rootDir: globalRoot, directory: globalSkills },
          ]);
          assert.isAtLeast(result.indexed, 2);
          assert.isAbove(result.warnings.length, 0);
          const roleHits = yield* service.skillSearch(
            { roomId: roomA, instanceId: instanceA },
            { query: "disk-role" },
          );
          assert.strictEqual(roleHits.skills.length, 1);
          assert.strictEqual(roleHits.skills[0]!.layer, "role");
          const globalHits = yield* service.skillSearch(
            { roomId: roomA, instanceId: instanceA },
            { query: "disk-global" },
          );
          assert.strictEqual(globalHits.skills.length, 1);
          const bSearch = yield* service.skillSearch(
            { roomId: roomB, instanceId: instanceB },
            { query: "disk-role" },
          );
          assert.strictEqual(bSearch.skills.length, 0);

          NodeFS.rmSync(NodePath.join(roleSkills, "disk-role"), { recursive: true, force: true });
          const staleRefresh = yield* service.refreshSkills(
            { roomId: roomA, instanceId: instanceA },
            [
              { layer: "role", rootDir: roleRoot, directory: roleSkills },
              { layer: "global", rootDir: globalRoot, directory: globalSkills },
            ],
          );
          assert.strictEqual(staleRefresh.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(
              { roomId: roomA, instanceId: instanceA },
              { query: "disk-role" },
            )).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub FTS safety and cascade", () => {
  it.effect("escapes hostile FTS queries, updates index, and cascades room deletion", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
        capabilities: ["room.context.write"],
      });
      yield* seedRoomWithMember(sql, {
        roomId: roomB,
        instanceId: instanceB,
        threadId: threadB,
      });
      const principalA = { roomId: roomA, instanceId: instanceA };
      const principalB = { roomId: roomB, instanceId: instanceB };
      yield* service.ctxPut(principalA, {
        scope: "fts",
        key: "a-key",
        title: "Alpha entry",
        summary: "alpha beta gamma",
        content: "alpha beta gamma",
      });
      yield* service.ctxPut(principalB, {
        scope: "fts",
        key: "b-key",
        title: "Beta entry",
        summary: "alpha room b",
        content: "alpha room b",
      });
      for (const query of ['"', "NEAR(", "*", '" OR 1=1 --', "alpha)) --", '"alpha" OR 1=1']) {
        const result = yield* service.ctxSearch(principalA, { query });
        assert.isTrue(Array.isArray(result.hits));
        assert.isTrue(result.hits.every((hit) => hit.key !== "b-key"));
      }
      const alphaHits = yield* service.ctxSearch(principalA, { query: "alpha" });
      assert.strictEqual(alphaHits.hits.length, 1);
      assert.strictEqual(alphaHits.hits[0]!.key, "a-key");

      yield* service.ctxPut(principalA, {
        scope: "fts",
        key: "a-key",
        title: "Updated",
        summary: "s",
        content: "delta omega",
      });
      assert.strictEqual((yield* service.ctxSearch(principalA, { query: "alpha" })).hits.length, 0);
      assert.strictEqual((yield* service.ctxSearch(principalA, { query: "delta" })).hits.length, 1);

      yield* service.ctxSsotPatch(principalA, {
        scope: "main",
        expected_version: 0,
        goal: "A goal",
      });
      yield* service.ctxPut(principalA, {
        scope: `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`,
        key: "skill-entry",
        title: "Skill",
        summary: "skill summary",
        content: "# Skill\nskill body",
      });
      yield* sql`DELETE FROM rooms WHERE room_id = ${roomA}`;
      const remainingEntries = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM context_hub_entries WHERE room_id = ${roomA}
      `;
      const remainingSsot = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM context_hub_ssot WHERE room_id = ${roomA}
      `;
      const remainingSkills = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM context_hub_skills_index WHERE room_id = ${roomA}
      `;
      const remainingFtsEntries = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM context_hub_entries_fts WHERE context_hub_entries_fts MATCH 'delta'
      `;
      const remainingFtsSkills = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH 'skill'
      `;
      assert.strictEqual(Number(remainingEntries[0]!.count), 0);
      assert.strictEqual(Number(remainingSsot[0]!.count), 0);
      assert.strictEqual(Number(remainingSkills[0]!.count), 0);
      assert.strictEqual(remainingFtsEntries.length, 0);
      assert.strictEqual(remainingFtsSkills.length, 0);
      const roomBHits = yield* service.ctxSearch(principalB, { query: "room" });
      assert.isAtLeast(roomBHits.hits.length, 1);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub FTS5 search mode", () => {
  it.effect("uses FTS5 BM25 and matches multi-word non-adjacent terms", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
      });
      yield* service.ctxPut(
        { roomId: roomA, instanceId: instanceA },
        {
          scope: "fts5",
          key: "multi-word",
          title: "Multi word",
          summary: "multi word summary",
          content: "alpha beta gamma",
        },
      );
      const result = yield* service.ctxSearch(
        { roomId: roomA, instanceId: instanceA },
        { query: "alpha gamma" },
      );
      assert.strictEqual(result.mode, "fts5");
      assert.strictEqual(result.count, 1);
      assert.strictEqual(result.hits[0]?.key, "multi-word");

      const viaTool = yield* callView("ctx_search", { query: "alpha gamma" }, threadA);
      assert.strictEqual(viaTool.structuredContent?.mode, "fts5");
      assert.strictEqual(viaTool.structuredContent?.count, 1);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub SSOT authorization and limits", () => {
  it.effect(
    "forbids stale group-engine moderators unless explicitly granted room.context.write",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceMod,
          threadId: ThreadId.make("thread:ctx-mod"),
        });
        yield* seedRoomWithMember(sql, {
          roomId: roomA,
          instanceId: instanceA,
          threadId: threadA,
          capabilities: ["room.context.write"],
        });
        for (const engineMode of ["free_form", "round_robin"] as const) {
          yield* sql`
          UPDATE rooms SET orchestration_json = ${JSON.stringify({
            mode: "group_engine",
            engineMode,
            moderatorInstanceId: instanceMod,
            maxTurnsPerRound: 3,
          })}
          WHERE room_id = ${roomA}
        `;
          const denied = yield* service
            .ctxSsotPatch(
              { roomId: roomA, instanceId: instanceMod },
              { scope: "main", expected_version: 0, goal: engineMode },
            )
            .pipe(Effect.flip);
          assert.strictEqual(denied.code, "SSOT_WRITE_FORBIDDEN");
        }
        yield* sql`
        UPDATE rooms SET orchestration_json = ${JSON.stringify({
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: instanceMod,
          maxTurnsPerRound: 3,
        })}
        WHERE room_id = ${roomA}
      `;
        const moderated = yield* service.ctxSsotPatch(
          { roomId: roomA, instanceId: instanceMod },
          { scope: "main", expected_version: 0, add_decisions: ["ok"] },
        );
        assert.strictEqual(moderated.version, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects invalid SSOT patches", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, {
        ...principal,
        threadId: threadA,
        capabilities: ["room.context.write"],
      });

      const emptyPatch = yield* service
        .ctxSsotPatch(principal, { scope: "main", expected_version: 0 })
        .pipe(Effect.flip);
      assert.strictEqual(emptyPatch.code, "INVALID_PARAMS");

      const overPatchLimit = yield* service
        .ctxSsotPatch(principal, {
          scope: "main",
          expected_version: 0,
          add_decisions: Array.from({ length: 51 }, (_, index) => `d${index}`),
        })
        .pipe(Effect.flip);
      assert.strictEqual(overPatchLimit.code, "INVALID_PARAMS");

      const controlGoal = yield* service
        .ctxSsotPatch(principal, { scope: "main", expected_version: 0, goal: "bad\u0000goal" })
        .pipe(Effect.flip);
      assert.strictEqual(controlGoal.code, "INVALID_PARAMS");

      const invalidScope = yield* service
        .ctxSsotPatch(principal, { scope: "main\uD800", expected_version: 0, goal: "ok" })
        .pipe(Effect.flip);
      assert.strictEqual(invalidScope.code, "INVALID_PARAMS");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub section parsing and page bounds", () => {
  it("parses closing fences at least as long as the opening fence", () => {
    const content = "```\n# not-a-heading\n````\n# After\nbody";
    const headings = parseSections(content).map((section) => section.heading);
    assert.include(headings, "After");
    assert.notInclude(headings, "not-a-heading");

    const stillFenced = "````\n# still-code\n```\n# still-code-2\n`````\n# Real\n";
    const stillFencedHeadings = parseSections(stillFenced).map((section) => section.heading);
    assert.include(stillFencedHeadings, "Real");
    assert.notInclude(stillFencedHeadings, "still-code");
    assert.notInclude(stillFencedHeadings, "still-code-2");
  });

  it("ignores frontmatter when parsing skill sections", () => {
    const content = "---\nname: demo\n# fake heading\n---\n# Real\nbody";
    assert.deepStrictEqual(
      parseSections(content, { frontmatter: true }).map((section) => section.heading),
      ["Real"],
    );
  });

  it("starts a frontmatter preamble after the closing fence", () => {
    const content = "---\nname: demo\n---\nIntro text\n# Real\nbody";
    const sections = parseSections(content, { frontmatter: true });
    assert.deepStrictEqual(
      sections.map((section) => section.heading),
      ["(preamble)", "Real"],
    );
    assert.strictEqual(sections[0]?.start, content.indexOf("Intro text"));
    assert.strictEqual(content.slice(sections[0]!.start, sections[0]!.end), "Intro text\n");
  });

  it("parses CRLF and CR line endings, including frontmatter", () => {
    assert.deepStrictEqual(
      parseSections("# One\r\nbody\r\n# Two").map((section) => section.heading),
      ["One", "Two"],
    );
    assert.deepStrictEqual(
      parseSections("# One\rbody\r# Two").map((section) => section.heading),
      ["One", "Two"],
    );
    assert.deepStrictEqual(
      parseSections("---\r\nname: demo\r\n---\r\nIntro\r\n# Real\r\nbody", {
        frontmatter: true,
      }).map((section) => section.heading),
      ["(preamble)", "Real"],
    );
  });

  it("ignores indented YAML closing fences in frontmatter block scalars", () => {
    const content =
      "---\nname: demo\ndescription: |\n  first\n  ---\n  # fake heading\n  more\n---\n# Real\nbody";
    assert.deepStrictEqual(
      parseSections(content, { frontmatter: true }).map((section) => section.heading),
      ["Real"],
    );
  });

  it("handles BOM, YAML document-end markers, and CR-only metadata consistently", () => {
    assert.deepStrictEqual(
      parseSections("\uFEFF---\nname: demo\n# fake heading\n---\n# Real\nbody", {
        frontmatter: true,
      }).map((section) => section.heading),
      ["Real"],
    );
    assert.deepStrictEqual(
      parseSections("\uFEFF# One\nbody").map((section) => section.heading),
      ["One"],
    );
    const dots = "---\nname: demo\n# fake heading\n...\nIntro\n# Real\nbody";
    const dotSections = parseSections(dots, { frontmatter: true });
    assert.deepStrictEqual(
      dotSections.map((section) => section.heading),
      ["(preamble)", "Real"],
    );
    assert.strictEqual(dotSections[0]?.start, dots.indexOf("Intro"));
    assert.deepStrictEqual(
      sessionSkillMetadata(
        "---\rname: cr-demo\rdescription: cr description\r---\r# Real\rbody",
        "fallback",
        "summary",
      ),
      { name: "cr-demo", description: "cr description" },
    );
    assert.deepStrictEqual(
      sessionSkillMetadata(
        "---\nname: dots-demo\ndescription: dots desc\n...\n# Real\nbody",
        "fallback",
        "summary",
      ),
      { name: "dots-demo", description: "dots desc" },
    );
  });

  it("falls back to heading matching for out-of-range and zero integer selectors", () => {
    const sections = parseSections("# 2024 roadmap\nbody\n# Alpha\nbody");
    assert.strictEqual(resolveSection(sections, "2024")?.heading, "2024 roadmap");
    assert.isUndefined(resolveSection(sections, "9999"));
    const zero = parseSections("# 0 setup\nbody");
    assert.strictEqual(resolveSection(zero, "0")?.heading, "0 setup");
  });

  it("rejects invalid section selectors", () => {
    const sections = parseSections(
      [
        "# One",
        "# 2.0 version",
        "# 2.5 version",
        "# Infinity title",
        "# NaN title",
        "# -1 title",
        "# 01 title",
      ].join("\n"),
    );
    assert.isUndefined(resolveSection(sections, ""));
    assert.isUndefined(resolveSection(sections, "   "));
    assert.isUndefined(resolveSection(sections, 0));
    assert.isUndefined(resolveSection(sections, -1));
    assert.isUndefined(resolveSection(sections, 1.5));
    assert.isUndefined(resolveSection(sections, Number.NaN));
    assert.isUndefined(resolveSection(sections, Number.POSITIVE_INFINITY));
    assert.strictEqual(resolveSection(sections, "1")?.heading, "One");
    assert.strictEqual(resolveSection(sections, "2")?.heading, "2.0 version");
    for (const [selector, heading] of [
      ["2.0", "2.0 version"],
      ["2.5", "2.5 version"],
      ["Infinity", "Infinity title"],
      ["NaN", "NaN title"],
      ["-1", "-1 title"],
      ["01", "01 title"],
    ] as const) {
      assert.strictEqual(resolveSection(sections, selector)?.heading, heading, selector);
    }
  });

  it.effect("advances by code point when max_chars is 1 on a surrogate pair", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* service.ctxPut(principal, {
        scope: "surrogate-page",
        key: "emoji",
        title: "Emoji page",
        summary: "s",
        content: "😀😀 tail",
      });
      const page = yield* service.ctxGet(principal, {
        handle: "ctx://surrogate-page/emoji",
        max_chars: 1,
        full: true,
      });
      assert.strictEqual(page.text, "😀");
      assert.strictEqual(page.returned_chars, 2);
      assert.strictEqual(page.next_offset, 2);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub SSOT patch limits", () => {
  it.effect("rejects oversized cumulative lists and records", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, {
        ...principal,
        threadId: threadA,
        capabilities: ["room.context.write"],
      });

      const largeDecisions = Array.from(
        { length: 150 },
        (_, index) => `${"x".repeat(450)}-${index}`,
      );
      yield* sql`
        INSERT INTO context_hub_ssot (
          room_id, scope, version, record_json, updated_by_instance_id, updated_at
        ) VALUES (
          ${roomA}, 'large', 1, ${JSON.stringify({
            scope: "large",
            goal: "g",
            decisions: largeDecisions,
            constraints: [],
            open_questions: [],
            version: 1,
            updated_at: ts,
          })}, ${instanceA}, ${ts}
        )
      `;
      const overRecord = yield* service
        .ctxSsotPatch(principal, {
          scope: "large",
          expected_version: 1,
          add_decisions: ["extra"],
        })
        .pipe(Effect.flip);
      assert.strictEqual(overRecord.code, "INVALID_PARAMS");

      const decisions = Array.from({ length: 200 }, (_, index) => `d${index}`);
      yield* sql`
        INSERT INTO context_hub_ssot (
          room_id, scope, version, record_json, updated_by_instance_id, updated_at
        ) VALUES (
          ${roomA}, 'list-limit', 1, ${JSON.stringify({
            scope: "list-limit",
            goal: "g",
            decisions,
            constraints: [],
            open_questions: [],
            version: 1,
            updated_at: ts,
          })}, ${instanceA}, ${ts}
        )
      `;
      const overList = yield* service
        .ctxSsotPatch(principal, {
          scope: "list-limit",
          expected_version: 1,
          add_decisions: ["overflow"],
        })
        .pipe(Effect.flip);
      assert.strictEqual(overList.code, "INVALID_PARAMS");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub skill shadowing", () => {
  it.effect("applies the layer filter after shadow dedupe", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES (
          '', 'global', '', 'skill-global-deploy', 'deploy', 'Global deploy desc',
          '# Global\nglobal deploy body', '[]', 37, NULL, ${ts}
        )
      `;
      yield* service.ctxPut(principal, {
        scope: `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`,
        key: "deploy",
        title: "Deploy",
        summary: "session summary",
        content: "---\nname: Deploy\ndescription: session deploy\n---\n# Session\nsession body",
      });
      const globalHits = yield* service.skillSearch(principal, {
        query: "deploy",
        layer: "global",
      });
      assert.strictEqual(globalHits.count, 0);
      const viaTool = yield* callView(
        "skill_search",
        { query: "deploy", layer: "global" },
        threadA,
      );
      assert.strictEqual(viaTool.structuredContent?.count, 0);
      const sessionHits = yield* service.skillSearch(principal, {
        query: "deploy",
        layer: "session",
      });
      assert.strictEqual(sessionHits.count, 1);
      assert.strictEqual(sessionHits.skills[0]!.layer, "session");
      assert.strictEqual(sessionHits.skills[0]!.name, "Deploy");
      const sessionViaTool = yield* callView(
        "skill_search",
        { query: "deploy", layer: "session" },
        threadA,
      );
      assert.strictEqual(sessionViaTool.structuredContent?.count, 1);
      const sessionGet = yield* service.skillGet(principal, { skill_id: "deploy" });
      assert.strictEqual(sessionGet.layer, "session");
      const globalGet = yield* service
        .skillGet(principal, { skill_id: "skill-global-deploy" })
        .pipe(Effect.flip);
      assert.strictEqual(globalGet.code, "NOT_FOUND");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("hides an expired session skill before and after prune", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* service.ctxPut(principal, {
        scope: `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`,
        key: "expired-skill",
        title: "Expired",
        summary: "expired skill",
        content:
          "---\nname: expired-skill\ndescription: expired skill\n---\n# Expired\nexpired body",
        expires_at: "2000-01-01T00:00:00.000Z",
      });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, expires_at, updated_at
        ) VALUES (
          '', 'global', '', 'skill:global:stale', 'stale-expired', 'stale desc',
          'stale expired body', '[]', 18, NULL, '2000-01-01T00:00:00.000Z', ${ts}
        )
      `;
      const beforeRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM context_hub_skills_index WHERE expires_at IS NOT NULL
      `;
      assert.strictEqual(Number(beforeRows[0]!.count), 2);
      assert.strictEqual(
        (yield* service.skillSearch(principal, { query: "expired-skill" })).skills.length,
        0,
      );
      assert.strictEqual(
        (yield* service.skillGet(principal, { skill_id: "expired-skill" }).pipe(Effect.flip)).code,
        "NOT_FOUND",
      );
      assert.strictEqual(yield* service.pruneExpiredEntries("2026-06-01T00:00:00.000Z"), 2);
      const afterRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM context_hub_skills_index WHERE expires_at IS NOT NULL
      `;
      assert.strictEqual(Number(afterRows[0]!.count), 0);
      const skillFts = yield* sql<{ readonly rowid: number }>`
        SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH 'expired'
      `;
      assert.strictEqual(skillFts.length, 0);
      assert.strictEqual(
        (yield* service.skillSearch(principal, { query: "expired-skill" })).skills.length,
        0,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops a renamed session skill and uncovers the shadowed layer", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES (
          '', 'global', '', 'skill:global:shadowed', 'shadowed', 'global shadowed desc',
          '# Global\nshadowed global body', '[]', 32, NULL, ${ts}
        )
      `;
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "skill-key",
        title: "Session skill",
        summary: "session summary",
        content:
          "---\nname: shadowed\ndescription: session shadowed\n---\n# Session\nsession shadowed body",
      });
      const shadowedBefore = yield* service.skillSearch(principal, { query: "shadowed" });
      assert.strictEqual(shadowedBefore.skills.length, 1);
      assert.strictEqual(shadowedBefore.skills[0]!.layer, "session");
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "skill-key",
        title: "Renamed skill",
        summary: "renamed summary",
        content: "---\nname: renamed\ndescription: renamed skill\n---\n# Session\nrenamed body",
      });
      const shadowedAfter = yield* service.skillSearch(principal, { query: "shadowed" });
      assert.strictEqual(shadowedAfter.skills.length, 1);
      assert.strictEqual(shadowedAfter.skills[0]!.layer, "global");
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("hides orphan session rows that have no entry source", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES
          (${roomA}, 'role', ${instanceA}, 'skill:role:orphan-shadow', 'orphan-shadow',
           'role desc', '# Role\nrole body', '[]', 18, NULL, ${ts}),
          (${roomA}, 'session', ${instanceA}, 'skill:session:orphan-shadow', 'orphan-shadow',
           'orphan desc', '# Orphan\norphan body', '[]', 22, NULL, ${ts}),
          (${roomA}, 'session', ${instanceA}, 'skill:session:orphan-only', 'orphan-only',
           'orphan only desc', '# Orphan\nonly body', '[]', 20, NULL, ${ts})
      `;
      const hits = yield* service.skillSearch(principal, { query: "orphan-shadow" });
      assert.strictEqual(hits.skills.length, 1);
      assert.strictEqual(hits.skills[0]!.layer, "role");
      assert.strictEqual(hits.skills[0]!.description, "role desc");
      const got = yield* service.skillGet(principal, { skill_id: "orphan-shadow" });
      assert.strictEqual(got.layer, "role");
      assert.strictEqual(
        (yield* service.skillSearch(principal, { query: "orphan-only" })).skills.length,
        0,
      );
      const missing = yield* service
        .skillGet(principal, { skill_id: "orphan-only" })
        .pipe(Effect.flip);
      assert.strictEqual(missing.code, "NOT_FOUND");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub skill search bounds", () => {
  it.effect("caps per-hit section TOC and advances pagination", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const headings = (label: string) =>
        Array.from(
          { length: 200 },
          (_, index) => `# ${label} heading ${index}\nbody ${index}`,
        ).join("\n");
      for (const [key, name] of [
        ["many-a", "huge-alpha"],
        ["many-b", "huge-beta"],
      ] as const) {
        yield* service.ctxPut(principal, {
          scope: `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`,
          key,
          title: name,
          summary: "summary",
          content: `---\nname: ${name}\ndescription: huge skill\n---\n${headings(name)}`,
        });
      }
      const first = yield* service.skillSearch(principal, { query: "huge skill", limit: 1 });
      assert.strictEqual(first.count, 1);
      assert.strictEqual(first.next_offset, 1);
      assert.isBelow(first.skills[0]!.sections.length, 200);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(first), "utf8"), 24 * 1024);
      const second = yield* service.skillSearch(principal, {
        query: "huge skill",
        limit: 1,
        offset: 1,
      });
      assert.strictEqual(second.count, 1);
      assert.strictEqual(second.next_offset, null);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects a session skill source without a roomId", () =>
    Effect.gen(function* () {
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(yield* SqlClient.SqlClient, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
      });
      const rejected = yield* service
        .refreshSkills({ roomId: roomA, instanceId: instanceA }, [
          { layer: "session", directory: "/nonexistent/skill-root" },
        ])
        .pipe(Effect.flip);
      assert.strictEqual(rejected.code, "INVALID_PARAMS");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects session sources for another room, instance, or empty owner", () =>
    Effect.gen(function* () {
      const service = yield* ContextHubService.ContextHubService;
      yield* seedRoomWithMember(yield* SqlClient.SqlClient, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
      });
      const rejectedSources: ReadonlyArray<SkillSourceRoot> = [
        { layer: "session", roomId: roomB, ownerInstanceId: instanceA, directory: "/nope" },
        { layer: "session", roomId: roomA, ownerInstanceId: instanceB, directory: "/nope" },
        { layer: "session", roomId: roomA, ownerInstanceId: "", directory: "/nope" },
        { layer: "session", roomId: roomA, directory: "/nope" },
      ];
      for (const source of rejectedSources) {
        const rejected = yield* service
          .refreshSkills({ roomId: roomA, instanceId: instanceA }, [source])
          .pipe(Effect.flip);
        assert.strictEqual(rejected.code, "INVALID_PARAMS");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "falls back to the principal room for a role source with an explicit empty roomId",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-role-empty-"));
          try {
            const diskDir = NodePath.join(tempRoot, "skill");
            NodeFS.mkdirSync(diskDir, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(diskDir, "SKILL.md"),
              "---\nname: empty-room-role\ndescription: role desc\n---\nrole body",
            );
            const result = yield* service.refreshSkills(principal, [
              { layer: "role", roomId: "", directory: diskDir },
            ]);
            assert.strictEqual(result.indexed, 1);
            assert.strictEqual(result.warnings.length, 0);
            const rows = yield* sql<{
              readonly room_id: string;
              readonly owner_instance_id: string;
            }>`
            SELECT room_id, owner_instance_id
            FROM context_hub_skills_index
            WHERE room_id = ${roomA} AND source_layer = 'role' AND skill_name = 'empty-room-role'
          `;
            assert.deepStrictEqual(
              rows.map((row) => ({
                room_id: String(row.room_id),
                owner_instance_id: String(row.owner_instance_id),
              })),
              [{ room_id: String(roomA), owner_instance_id: String(instanceA) }],
            );
            const hits = yield* service.skillSearch(principal, { query: "empty-room-role" });
            assert.strictEqual(hits.skills.length, 1);
            assert.strictEqual(hits.skills[0]!.layer, "role");
          } finally {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          }
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub snippet bounds", () => {
  it.effect("keeps snippets well-formed near surrogate pairs", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const content = "😀" + "a".repeat(99) + "needle tail";
      yield* service.ctxPut(principal, {
        scope: "snippet-bounds",
        key: "s",
        title: "S",
        summary: "s",
        content,
      });
      const result = yield* service.ctxSearch(principal, { query: "needle" });
      assert.strictEqual(result.hits.length, 1);
      assert.isTrue(result.hits[0]!.snippet.isWellFormed());
      assert.isBelow(result.hits[0]!.snippet.length, 400);
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub frontmatter wiring and session skill reconciliation", () => {
  it.effect("wires frontmatter parsing through ctxPut, disk scan, and stored fallback", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });

        const put = yield* service.ctxPut(principal, {
          scope: `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`,
          key: "wired",
          title: "Wired",
          summary: "wired summary",
          content:
            "---\nname: wired\ndescription: wired desc\n# fake heading\n---\nIntro\n# Real\nbody",
        });
        assert.deepStrictEqual(
          put.sections.map((section) => section.heading),
          ["(preamble)", "Real"],
        );
        const hit = yield* service.skillSearch(principal, { query: "wired" });
        assert.strictEqual(hit.skills.length, 1);
        assert.deepStrictEqual(
          hit.skills[0]!.sections.map((section) => section.heading),
          ["(preamble)", "Real"],
        );

        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-wired-"));
        try {
          const diskDir = NodePath.join(tempRoot, "disk");
          NodeFS.mkdirSync(diskDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(diskDir, "SKILL.md"),
            "---\nname: disk-wired\ndescription: disk\n# fake disk heading\n---\nIntro\n# Disk Real\nbody",
          );
          const scanned = scanSkillDirectory({ layer: "role", directory: diskDir });
          assert.strictEqual(scanned.skills.length, 1);
          assert.deepStrictEqual(
            scanned.skills[0]!.sections.map((section) => section.heading),
            ["(preamble)", "Disk Real"],
          );

          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, updated_at
            ) VALUES (
              '', 'global', '', 'skill-fallback', 'fallback-frontmatter', 'desc',
              '---\nname: fallback\n# fake fallback heading\n---\n# Real\nbody',
              'not-json', 30, NULL, ${ts}
            )
          `;
          const got = yield* service.skillGet(principal, { skill_id: "skill-fallback" });
          assert.deepStrictEqual(
            got.sections.map((section) => section.heading),
            ["Real"],
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("recomputes pre-R3 stored sections_json with frontmatter awareness", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const content =
        "---\nname: pre-r3\ndescription: pre r3\n# fake heading\n---\nIntro\n# Real\nbody";
      const staleSections = JSON.stringify([
        { index: 1, level: 1, heading: "# fake heading", start: 0, end: 10, chars: 10 },
      ]);
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES (
          '', 'global', '', 'skill-pre-r3', 'pre-r3', 'desc', ${content},
          ${staleSections}, ${content.length}, NULL, ${ts}
        )
      `;
      const got = yield* service.skillGet(principal, { skill_id: "skill-pre-r3" });
      assert.deepStrictEqual(
        got.sections.map((section) => section.heading),
        ["(preamble)", "Real"],
      );
      assert.strictEqual(got.sections[0]?.start, content.indexOf("Intro"));
      yield* sql`
        INSERT INTO context_hub_entries (
          room_id, owner, scope, key, title, summary, content, sections_json,
          char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
        ) VALUES (
          ${roomA}, '', 'pre-r3-entry', 'k', 'T', 'S', ${content}, ${staleSections},
          ${content.length}, ${instanceA}, NULL, NULL, ${ts}, ${ts}
        )
      `;
      const entry = yield* service.ctxGet(principal, { handle: "ctx://pre-r3-entry/k" });
      assert.deepStrictEqual(
        entry.sections.map((section) => section.heading),
        ["(preamble)", "Real"],
      );
      assert.strictEqual(entry.sections[0]?.start, content.indexOf("Intro"));
      const indexed = yield* service.ctxIndex(principal, { scope: "pre-r3-entry" });
      assert.strictEqual(indexed.entries[0]?.section_count, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("disk refresh resets session skill TTL and source link", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
        yield* service.ctxPut(principal, {
          scope: sessionScope,
          key: "ttl-key",
          title: "TTL",
          summary: "s",
          content: "---\nname: refresh-ttl\ndescription: stale\n---\n# Old\nstale body",
          expires_at: "2000-01-01T00:00:00.000Z",
        });
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "refresh-ttl" })).skills.length,
          0,
        );
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-ttl-"));
        try {
          const diskDir = NodePath.join(tempRoot, "disk");
          NodeFS.mkdirSync(diskDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(diskDir, "SKILL.md"),
            "---\nname: refresh-ttl\ndescription: disk fresh\n---\n# Fresh\ndisk body",
          );
          const result = yield* service.refreshSkills(principal, [
            { layer: "session", roomId: roomA, ownerInstanceId: instanceA, directory: diskDir },
          ]);
          assert.strictEqual(result.indexed, 1);
          const rows = yield* sql<{
            readonly expires_at: string | null;
            readonly source_entry_id: number | null;
          }>`
            SELECT expires_at, source_entry_id
            FROM context_hub_skills_index
            WHERE room_id = ${roomA}
              AND source_layer = 'session'
              AND skill_name = 'refresh-ttl'
          `;
          assert.deepStrictEqual(rows, [{ expires_at: null, source_entry_id: null }]);
          const hit = yield* service.skillSearch(principal, { query: "refresh-ttl" });
          assert.strictEqual(hit.skills.length, 1);
          assert.strictEqual(hit.skills[0]!.description, "disk fresh");
          const got = yield* service.skillGet(principal, { skill_id: hit.skills[0]!.skill_id });
          assert.include(got.text, "disk body");
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves stale scan rows when the source fails or escapes its root", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-scan-fail-"));
      const outsideRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-scan-out-"));
      try {
        const skillsDir = NodePath.join(tempRoot, "skills");
        const lockedDir = NodePath.join(skillsDir, "locked");
        NodeFS.mkdirSync(lockedDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(lockedDir, "SKILL.md"),
          "---\nname: locked-skill\ndescription: locked\n---\n# Locked\nlocked body",
        );
        const first = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(first.indexed, 1);

        NodeFS.chmodSync(lockedDir, 0o000);
        try {
          const blocked = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skillsDir },
          ]);
          if ((process.getuid?.() ?? 1) !== 0) assert.isAbove(blocked.warnings.length, 0);
        } finally {
          NodeFS.chmodSync(lockedDir, 0o755);
        }
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "locked-skill" })).skills.length,
          1,
        );

        NodeFS.rmSync(skillsDir, { recursive: true, force: true });
        const outsideSkills = NodePath.join(outsideRoot, "skills");
        NodeFS.mkdirSync(outsideSkills, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(outsideSkills, "SKILL.md"),
          "---\nname: outside-skill\ndescription: outside\n---\n# Outside\noutside body",
        );
        NodeFS.symlinkSync(outsideSkills, skillsDir);
        const escaped = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.isAbove(escaped.warnings.length, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "locked-skill" })).skills.length,
          1,
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        NodeFS.rmSync(outsideRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans stale rows under scan rootDir and ..-prefixed directory names", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-clean-"));
      const evilDir = NodePath.join(tempRoot, "..evil");
      try {
        NodeFS.mkdirSync(evilDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(evilDir, "SKILL.md"),
          "---\nname: evil-skill\ndescription: evil\n---\n# Evil\nevil body",
        );
        const first = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: evilDir },
        ]);
        assert.strictEqual(first.indexed, 1);
        NodeFS.rmSync(NodePath.join(evilDir, "SKILL.md"));
        const after = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: evilDir },
        ]);
        assert.strictEqual(after.indexed, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "evil-skill" })).skills.length,
          0,
        );

        const skillsDir = NodePath.join(tempRoot, "skills");
        const sibling = NodePath.join(tempRoot, "sibling");
        NodeFS.mkdirSync(skillsDir, { recursive: true });
        NodeFS.mkdirSync(sibling, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(sibling, "SKILL.md"),
          "---\nname: sibling-skill\ndescription: sibling\n---\n# Sibling\nsibling body",
        );
        NodeFS.symlinkSync(sibling, NodePath.join(skillsDir, "linked"));
        const rooted = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(rooted.indexed, 1);
        NodeFS.rmSync(NodePath.join(sibling, "SKILL.md"));
        const cleaned = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(cleaned.indexed, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "sibling-skill" })).skills.length,
          0,
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub disk scan failure boundaries", () => {
  it.effect("preserves symlink-reachable rows on top-level and subdirectory readdir failures", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-readdir-"));
      const skillsDir = NodePath.join(tempRoot, "skills");
      const siblingDir = NodePath.join(tempRoot, "sibling");
      const directDir = NodePath.join(skillsDir, "direct");
      try {
        NodeFS.mkdirSync(directDir, { recursive: true });
        NodeFS.mkdirSync(siblingDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(directDir, "SKILL.md"),
          "---\nname: direct-skill\ndescription: direct\n---\n# Direct\ndirect body",
        );
        NodeFS.writeFileSync(
          NodePath.join(siblingDir, "SKILL.md"),
          "---\nname: sibling-skill\ndescription: sibling\n---\n# Sibling\nsibling body",
        );
        NodeFS.symlinkSync(siblingDir, NodePath.join(skillsDir, "linked"));
        const first = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(first.indexed, 2);

        NodeFS.rmSync(directDir, { recursive: true, force: true });
        NodeFS.chmodSync(siblingDir, 0o000);
        try {
          const scanned = scanSkillDirectory({
            layer: "role",
            rootDir: tempRoot,
            directory: skillsDir,
          });
          if ((process.getuid?.() ?? 1) !== 0) {
            assert.strictEqual(scanned.scanned, false);
            assert.isAbove(scanned.warnings.length, 0);
          }
          const second = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skillsDir },
          ]);
          if ((process.getuid?.() ?? 1) !== 0) assert.isAbove(second.warnings.length, 0);
        } finally {
          NodeFS.chmodSync(siblingDir, 0o755);
        }
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "direct-skill" })).skills.length,
          0,
        );
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "sibling-skill" })).skills.length,
          1,
        );

        NodeFS.chmodSync(skillsDir, 0o000);
        try {
          const scannedTop = scanSkillDirectory({
            layer: "role",
            rootDir: tempRoot,
            directory: skillsDir,
          });
          if ((process.getuid?.() ?? 1) !== 0) {
            assert.strictEqual(scannedTop.scanned, false);
            assert.isNull(scannedTop.root);
          }
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skillsDir },
          ]);
        } finally {
          NodeFS.chmodSync(skillsDir, 0o755);
        }
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "sibling-skill" })).skills.length,
          1,
        );
      } finally {
        NodeFS.chmodSync(siblingDir, 0o755);
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("escaping symlink does not suppress stale row cleanup", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-escape-"));
      const skillsDir = NodePath.join(tempRoot, "skills");
      const removableDir = NodePath.join(skillsDir, "removable");
      try {
        NodeFS.mkdirSync(removableDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(removableDir, "SKILL.md"),
          "---\nname: removable-skill\ndescription: removable\n---\n# Removable\nremovable body",
        );
        const first = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(first.indexed, 1);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "removable-skill" })).skills.length,
          1,
        );
        NodeFS.rmSync(removableDir, { recursive: true, force: true });
        NodeFS.symlinkSync(NodeOS.tmpdir(), NodePath.join(skillsDir, "escape"));
        const after = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(after.indexed, 0);
        assert.isAbove(after.warnings.length, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "removable-skill" })).skills.length,
          0,
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("symlink child canonicalization failure protects stale rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-canon-"));
      const skillsDir = NodePath.join(tempRoot, "skills");
      const restrictedDir = NodePath.join(tempRoot, "restricted");
      const targetDir = NodePath.join(restrictedDir, "sibling");
      let warnings: ReadonlyArray<string> = [];
      try {
        NodeFS.mkdirSync(targetDir, { recursive: true });
        NodeFS.mkdirSync(skillsDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(targetDir, "SKILL.md"),
          "---\nname: restricted-skill\ndescription: restricted\n---\n# Restricted\nrestricted body",
        );
        NodeFS.symlinkSync(targetDir, NodePath.join(skillsDir, "up"));
        const first = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        assert.strictEqual(first.indexed, 1);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "restricted-skill" })).skills.length,
          1,
        );
        NodeFS.chmodSync(restrictedDir, 0o000);
        const scanned = scanSkillDirectory({
          layer: "role",
          rootDir: tempRoot,
          directory: skillsDir,
        });
        warnings = scanned.warnings;
        if ((process.getuid?.() ?? 1) !== 0) assert.strictEqual(scanned.scanned, false);
        const second = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: skillsDir },
        ]);
        if ((process.getuid?.() ?? 1) !== 0) assert.strictEqual(second.indexed, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "restricted-skill" })).skills.length,
          1,
        );
      } finally {
        NodeFS.chmodSync(restrictedDir, 0o755);
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
      if ((process.getuid?.() ?? 1) !== 0) {
        assert.isAbove(warnings.length, 0);
      }
    }).pipe(Effect.provide(layerTest)),
  );
  it.effect("partial source refresh only evaluates actually scanned source directories", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-scope-"));
      const dirA = NodePath.join(tempRoot, "a");
      const dirB = NodePath.join(tempRoot, "b");
      try {
        NodeFS.mkdirSync(dirA, { recursive: true });
        NodeFS.mkdirSync(dirB, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(dirA, "SKILL.md"),
          "---\nname: source-a\ndescription: a\n---\n# A\nbody",
        );
        NodeFS.writeFileSync(
          NodePath.join(dirB, "SKILL.md"),
          "---\nname: source-b\ndescription: b\n---\n# B\nbody",
        );
        const both = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: dirA },
          { layer: "role", rootDir: tempRoot, directory: dirB },
        ]);
        assert.strictEqual(both.indexed, 2);
        NodeFS.rmSync(NodePath.join(dirA, "SKILL.md"));
        const partial = yield* service.refreshSkills(principal, [
          { layer: "role", rootDir: tempRoot, directory: dirA },
        ]);
        assert.strictEqual(partial.indexed, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "source-a" })).skills.length,
          0,
        );
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "source-b" })).skills.length,
          1,
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a wider source's rows when a stricter source scans the same directory", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-multiroot-")),
      );
      try {
        const dir = NodePath.join(tempRoot, "i", "dir");
        const other = NodePath.join(tempRoot, "i", "other");
        NodeFS.mkdirSync(dir, { recursive: true });
        NodeFS.mkdirSync(other, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(other, "SKILL.md"),
          "---\nname: i-skill\ndescription: d\n---\nbody",
        );
        NodeFS.symlinkSync(other, NodePath.join(dir, "link"));
        const wide: SkillSourceRoot = { layer: "role", rootDir: tempRoot, directory: dir };
        const strict: SkillSourceRoot = { layer: "role", rootDir: dir, directory: dir };
        const first = yield* service.refreshSkills(principal, [wide]);
        assert.strictEqual(first.indexed, 1);
        const second = yield* service.refreshSkills(principal, [strict]);
        assert.strictEqual(second.indexed, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "i-skill" })).skills.length,
          1,
        );
        const third = yield* service.refreshSkills(principal, [wide]);
        assert.strictEqual(third.indexed, 1);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "i-skill" })).skills.length,
          1,
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans stale rows when a source directory symlink is repointed or removed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const tempRoot = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-srclink-")),
      );
      try {
        const dir1 = NodePath.join(tempRoot, "d1");
        const dir2 = NodePath.join(tempRoot, "d2");
        NodeFS.mkdirSync(dir1, { recursive: true });
        NodeFS.mkdirSync(dir2, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(dir1, "SKILL.md"),
          "---\nname: alpha-old\ndescription: old\n---\nbody",
        );
        NodeFS.writeFileSync(
          NodePath.join(dir2, "SKILL.md"),
          "---\nname: beta-new\ndescription: new\n---\nbody",
        );
        const link = NodePath.join(tempRoot, "current");
        NodeFS.symlinkSync(dir1, link);
        const source: SkillSourceRoot = { layer: "role", rootDir: tempRoot, directory: link };
        const first = yield* service.refreshSkills(principal, [source]);
        assert.strictEqual(first.indexed, 1);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
          1,
        );
        NodeFS.unlinkSync(link);
        NodeFS.symlinkSync(dir2, link);
        const second = yield* service.refreshSkills(principal, [source]);
        assert.strictEqual(second.indexed, 1);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
          0,
        );
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "beta-new" })).skills.length,
          1,
        );
        NodeFS.unlinkSync(link);
        const third = yield* service.refreshSkills(principal, [source]);
        assert.strictEqual(third.indexed, 0);
        assert.strictEqual(
          (yield* service.skillSearch(principal, { query: "beta-new" })).skills.length,
          0,
        );
      } finally {
        NodeFS.rmSync(tempRoot, { recursive: true, force: true });
      }
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub disk scan failure classification and ownership", () => {
  it.effect(
    "marks scans incomplete on SKILL.md canonicalization failure while preserving readable rows",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-skillmd-fail-")),
          );
          try {
            const skillsDir = NodePath.join(tempRoot, "skills");
            const restricted = NodePath.join(tempRoot, "restricted");
            const targetDir = NodePath.join(restricted, "skill");
            NodeFS.mkdirSync(skillsDir, { recursive: true });
            NodeFS.mkdirSync(targetDir, { recursive: true });
            const targetFile = NodePath.join(targetDir, "SKILL.md");
            NodeFS.writeFileSync(
              targetFile,
              "---\nname: skillmd-link-skill\ndescription: linked\n---\nlinked body",
            );
            NodeFS.symlinkSync(targetFile, NodePath.join(skillsDir, "SKILL.md"));
            const source: SkillSourceRoot = {
              layer: "role",
              rootDir: tempRoot,
              directory: skillsDir,
            };
            const first = yield* service.refreshSkills(principal, [source]);
            assert.strictEqual(first.indexed, 1);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "skillmd-link-skill" })).skills
                .length,
              1,
            );
            NodeFS.chmodSync(restricted, 0o000);
            try {
              const scanned = scanSkillDirectory({
                layer: "role",
                rootDir: tempRoot,
                directory: skillsDir,
              });
              if ((process.getuid?.() ?? 1) !== 0) {
                assert.strictEqual(scanned.scanned, false);
                assert.isAbove(scanned.warnings.length, 0);
                assert.notStrictEqual(scanned.root, null);
                assert.include(scanned.failedPaths, targetFile);
              }
              const second = yield* service.refreshSkills(principal, [source]);
              assert.strictEqual(second.indexed, 0);
              if ((process.getuid?.() ?? 1) !== 0) assert.isAbove(second.warnings.length, 0);
              assert.strictEqual(
                (yield* service.skillSearch(principal, { query: "skillmd-link-skill" })).skills
                  .length,
                1,
              );
            } finally {
              NodeFS.chmodSync(restricted, 0o755);
            }
            const emptyDir = NodePath.join(tempRoot, "empty");
            NodeFS.mkdirSync(emptyDir, { recursive: true });
            const emptyScan = scanSkillDirectory({ layer: "role", directory: emptyDir });
            assert.strictEqual(emptyScan.scanned, true);
            assert.notStrictEqual(emptyScan.root, null);
            assert.strictEqual(emptyScan.skills.length, 0);
          } finally {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          }
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans a stale row after its directory symlink is removed", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-symlink-remove-")),
        );
        try {
          const skillsDir = NodePath.join(tempRoot, "skills");
          const siblingDir = NodePath.join(tempRoot, "sibling");
          NodeFS.mkdirSync(skillsDir, { recursive: true });
          NodeFS.mkdirSync(siblingDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(siblingDir, "SKILL.md"),
            "---\nname: symlinked-skill\ndescription: sibling\n---\n# Sibling\nsibling body",
          );
          NodeFS.symlinkSync(siblingDir, NodePath.join(skillsDir, "linked"));
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, updated_at
            ) VALUES (
              '', 'global', '', 'skill:global:symlinked', 'symlinked-skill', 'global desc',
              '# Global\nglobal body', '[]', 21, NULL, ${ts}
            )
          `;
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: tempRoot,
            directory: skillsDir,
          };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          const before = yield* service.skillSearch(principal, { query: "symlinked-skill" });
          assert.strictEqual(before.skills.length, 1);
          assert.strictEqual(before.skills[0]!.layer, "role");
          NodeFS.unlinkSync(NodePath.join(skillsDir, "linked"));
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 0);
          assert.strictEqual(second.warnings.length, 0);
          const after = yield* service.skillSearch(principal, { query: "symlinked-skill" });
          assert.strictEqual(after.skills.length, 1);
          assert.strictEqual(after.skills[0]!.layer, "global");
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves rows under SKILL.md siblings and hidden subtrees using physical unvisited paths",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-ownership-")),
          );
          try {
            const parent = NodePath.join(tempRoot, "parent");
            const realChild = NodePath.join(tempRoot, "real-child");
            const hiddenRoot = NodePath.join(tempRoot, "hidden-root");
            const hiddenTarget = NodePath.join(tempRoot, "hidden-target");
            NodeFS.mkdirSync(parent, { recursive: true });
            NodeFS.mkdirSync(realChild, { recursive: true });
            NodeFS.mkdirSync(hiddenRoot, { recursive: true });
            NodeFS.mkdirSync(hiddenTarget, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(realChild, "SKILL.md"),
              "---\nname: child-source-skill\ndescription: child\n---\n# Child\nchild body",
            );
            NodeFS.writeFileSync(
              NodePath.join(hiddenTarget, "SKILL.md"),
              "---\nname: hidden-source-skill\ndescription: hidden\n---\n# Hidden\nhidden body",
            );
            NodeFS.symlinkSync(realChild, NodePath.join(parent, "child-link"));
            NodeFS.symlinkSync(hiddenTarget, NodePath.join(hiddenRoot, "visible"));
            const parentSource: SkillSourceRoot = {
              layer: "role",
              rootDir: tempRoot,
              directory: parent,
            };
            const hiddenSource: SkillSourceRoot = {
              layer: "role",
              rootDir: tempRoot,
              directory: hiddenRoot,
            };
            const initial = yield* service.refreshSkills(principal, [parentSource, hiddenSource]);
            assert.strictEqual(initial.indexed, 2);
            NodeFS.writeFileSync(
              NodePath.join(parent, "SKILL.md"),
              "---\nname: parent-skill\ndescription: parent\n---\n# Parent\nparent body",
            );
            NodeFS.renameSync(
              NodePath.join(hiddenRoot, "visible"),
              NodePath.join(hiddenRoot, ".visible"),
            );
            const partial = yield* service.refreshSkills(principal, [parentSource, hiddenSource]);
            assert.strictEqual(partial.indexed, 1);
            for (const query of ["parent-skill", "child-source-skill", "hidden-source-skill"]) {
              assert.strictEqual(
                (yield* service.skillSearch(principal, { query })).skills.length,
                1,
                query,
              );
            }
          } finally {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          }
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "cleans a legacy row when a refreshed origin traversed its directory despite another origin's unvisited path",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-legacy-")),
          );
          const parent = NodePath.join(tempRoot, "parent");
          const child = NodePath.join(parent, "child");
          NodeFS.mkdirSync(child, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(parent, "SKILL.md"),
            "---\nname: parent-skill\ndescription: parent\n---\nbody",
          );
          const content = "---\nname: stale-legacy\ndescription: d\n---\nbody";
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${principal.roomId}, 'role', ${principal.instanceId}, 'id-legacy', 'stale-legacy',
              'd', ${content}, '[]', ${content.length}, ${NodePath.join(child, "SKILL.md")},
              NULL, ${ts}
            )
          `;
          const parentSource: SkillSourceRoot = {
            layer: "role",
            rootDir: tempRoot,
            directory: parent,
          };
          const childSource: SkillSourceRoot = {
            layer: "role",
            rootDir: tempRoot,
            directory: child,
          };
          const beforeTraversal = yield* service.refreshSkills(principal, [parentSource]);
          assert.strictEqual(beforeTraversal.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale-legacy" })).skills.length,
            1,
          );
          const afterTraversal = yield* service.refreshSkills(principal, [
            parentSource,
            childSource,
          ]);
          assert.strictEqual(afterTraversal.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale-legacy" })).skills.length,
            0,
          );
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "escaping symlink chain with symlink and .. components does not protect stale rows",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-bait-")),
          );
          const outsideBase = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-bait-outside-")),
          );
          try {
            const skillsDir = NodePath.join(tempRoot, "skills");
            const victimDir = NodePath.join(skillsDir, "victim");
            NodeFS.mkdirSync(victimDir, { recursive: true });
            NodeFS.writeFileSync(
              NodePath.join(victimDir, "SKILL.md"),
              "---\nname: victim-skill\ndescription: victim\n---\n# Victim\nvictim body",
            );
            const source: SkillSourceRoot = {
              layer: "role",
              rootDir: tempRoot,
              directory: skillsDir,
            };
            const first = yield* service.refreshSkills(principal, [source]);
            assert.strictEqual(first.indexed, 1);
            NodeFS.rmSync(victimDir, { recursive: true, force: true });
            const outsideDir = NodePath.join(outsideBase, "outside");
            NodeFS.mkdirSync(outsideDir, { recursive: true });
            NodeFS.symlinkSync(outsideDir, NodePath.join(skillsDir, "sub"));
            NodeFS.symlinkSync("sub/../victim", NodePath.join(skillsDir, "bait"));
            const scanned = scanSkillDirectory({
              layer: "role",
              rootDir: tempRoot,
              directory: skillsDir,
            });
            assert.strictEqual(scanned.scanned, false);
            assert.isAbove(scanned.warnings.length, 0);
            assert.isFalse(scanned.failedPaths.includes(skillsDir));
            assert.isFalse(scanned.failedPaths.includes(victimDir));
            const second = yield* service.refreshSkills(principal, [source]);
            assert.strictEqual(second.indexed, 0);
            assert.isAbove(second.warnings.length, 0);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "victim-skill" })).skills.length,
              0,
            );
          } finally {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
            NodeFS.rmSync(outsideBase, { recursive: true, force: true });
          }
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect("records the physical failure path when a symlink target ancestor is EACCES", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-eacces-physical-")),
        );
        try {
          const inner = NodePath.join(tempRoot, ".deep", "inner");
          const privateDir = NodePath.join(tempRoot, ".deep", "private");
          const siblingDir = NodePath.join(privateDir, "sibling");
          NodeFS.mkdirSync(inner, { recursive: true });
          NodeFS.mkdirSync(siblingDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(siblingDir, "SKILL.md"),
            "---\nname: alias-eacc-skill\ndescription: alias\n---\n# Alias\nalias body",
          );
          NodeFS.symlinkSync(".deep/inner", NodePath.join(tempRoot, "x"));
          NodeFS.symlinkSync("x/../private/sibling", NodePath.join(tempRoot, "up"));
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: tempRoot,
            directory: tempRoot,
          };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          NodeFS.chmodSync(privateDir, 0o000);
          try {
            const scanned = scanSkillDirectory({
              layer: "role",
              rootDir: tempRoot,
              directory: tempRoot,
            });
            if ((process.getuid?.() ?? 1) !== 0) {
              assert.strictEqual(scanned.scanned, false);
              assert.isAbove(scanned.warnings.length, 0);
              assert.include(scanned.failedPaths, siblingDir);
              assert.notInclude(scanned.failedPaths, NodePath.join(tempRoot, "private", "sibling"));
            }
            const second = yield* service.refreshSkills(principal, [source]);
            assert.strictEqual(second.indexed, 0);
            if ((process.getuid?.() ?? 1) !== 0) assert.isAbove(second.warnings.length, 0);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "alias-eacc-skill" })).skills.length,
              1,
            );
          } finally {
            NodeFS.chmodSync(privateDir, 0o755);
          }
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("binds failure protection to the originating source root", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const base1 = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-source-a-")),
        );
        const base2 = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-source-b-")),
        );
        try {
          const victimDir = NodePath.join(base1, "victim");
          NodeFS.mkdirSync(victimDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(victimDir, "SKILL.md"),
            "---\nname: victim-skill\ndescription: victim\n---\n# Victim\nvictim body",
          );
          const sources: ReadonlyArray<SkillSourceRoot> = [
            { layer: "role", rootDir: base1, directory: base1 },
            { layer: "role", rootDir: base2, directory: base2 },
          ];
          const first = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(first.indexed, 1);
          NodeFS.rmSync(NodePath.join(victimDir, "SKILL.md"));
          NodeFS.symlinkSync(victimDir, NodePath.join(base2, "escape"));
          const second = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(second.indexed, 0);
          assert.isAbove(second.warnings.length, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "victim-skill" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(base1, { recursive: true, force: true });
          NodeFS.rmSync(base2, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans stale rows after dangling or self-loop symlink targets disappear", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-dangling-loop-")),
        );
        try {
          const danglingBase = NodePath.join(tempRoot, "dangling");
          const danglingTarget = NodePath.join(danglingBase, "target");
          const loopBase = NodePath.join(tempRoot, "loop");
          const loopDir = NodePath.join(loopBase, "old");
          NodeFS.mkdirSync(danglingTarget, { recursive: true });
          NodeFS.mkdirSync(loopDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(danglingTarget, "SKILL.md"),
            "---\nname: dangling-skill\ndescription: dangling\n---\n# Dangling\ndangling body",
          );
          NodeFS.writeFileSync(
            NodePath.join(loopDir, "SKILL.md"),
            "---\nname: loop-skill\ndescription: loop\n---\n# Loop\nloop body",
          );
          NodeFS.symlinkSync(danglingTarget, NodePath.join(danglingBase, "link"));
          const sources: ReadonlyArray<SkillSourceRoot> = [
            { layer: "role", rootDir: danglingBase, directory: danglingBase },
            { layer: "role", rootDir: loopBase, directory: loopBase },
          ];
          const first = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(first.indexed, 2);
          NodeFS.rmSync(danglingTarget, { recursive: true, force: true });
          NodeFS.rmSync(loopDir, { recursive: true, force: true });
          NodeFS.symlinkSync("old", loopDir);
          const second = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(second.indexed, 0);
          assert.isAbove(second.warnings.length, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "dangling-skill" })).skills.length,
            0,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "loop-skill" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub same-name session skills", () => {
  it.effect("keeps foo visible via k1 after k2 renames to bar", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "k1",
        title: "K1",
        summary: "k1 summary",
        content: "---\nname: shared-skill\ndescription: k1 desc\n---\n# K1\nk1 body",
      });
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "k2",
        title: "K2",
        summary: "k2 summary",
        content: "---\nname: shared-skill\ndescription: k2 desc\n---\n# K2\nk2 body",
      });
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "k2",
        title: "Renamed",
        summary: "renamed summary",
        content:
          "---\nname: renamed-skill\ndescription: renamed desc\n---\n# Renamed\nrenamed body",
      });
      const fooHits = yield* service.skillSearch(principal, { query: "shared-skill" });
      assert.strictEqual(fooHits.skills.length, 1);
      assert.strictEqual(fooHits.skills[0]!.layer, "session");
      assert.include(fooHits.skills[0]!.description, "k1 desc");
      const renamed = yield* service.skillSearch(principal, { query: "renamed-skill" });
      assert.strictEqual(renamed.skills.length, 1);
      const got = yield* service.skillGet(principal, { skill_id: "shared-skill" });
      assert.include(got.text, "k1 body");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps foo visible after expired same-name k2 is pruned", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "live",
        title: "Live",
        summary: "live summary",
        content: "---\nname: prune-skill\ndescription: live desc\n---\n# Live\nlive body",
      });
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "expired",
        title: "Expired",
        summary: "expired summary",
        content: "---\nname: prune-skill\ndescription: expired desc\n---\n# Expired\nexpired body",
        expires_at: "2000-01-01T00:00:00.000Z",
      });
      const before = yield* service.skillSearch(principal, { query: "prune-skill" });
      assert.strictEqual(before.skills.length, 1);
      assert.strictEqual(before.skills[0]!.layer, "session");
      const pruned = yield* service.pruneExpiredEntries("2026-06-01T00:00:00.000Z");
      assert.strictEqual(pruned, 1);
      const after = yield* service.skillSearch(principal, { query: "prune-skill" });
      assert.strictEqual(after.skills.length, 1);
      const got = yield* service.skillGet(principal, { skill_id: "prune-skill" });
      assert.include(got.text, "live body");

      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "live2",
        title: "Live2",
        summary: "live2 summary",
        content: "---\nname: future-skill\ndescription: live2 desc\n---\n# Live2\nlive2 body",
      });
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "future-expiring",
        title: "Future",
        summary: "future summary",
        content: "---\nname: future-skill\ndescription: future desc\n---\n# Future\nfuture body",
        expires_at: "2999-01-01T00:00:00.000Z",
      });
      assert.strictEqual(
        (yield* service.skillSearch(principal, { query: "future-skill" })).skills.length,
        1,
      );
      assert.strictEqual(yield* service.pruneExpiredEntries("3000-01-01T00:00:00.000Z"), 1);
      const gotFuture = yield* service.skillGet(principal, { skill_id: "future-skill" });
      assert.include(gotFuture.text, "live2 body");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("prune reconcile preserves disk-refreshed session skill rows", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-prune-disk-"));
        try {
          const diskDir = NodePath.join(tempRoot, "disk");
          NodeFS.mkdirSync(diskDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(diskDir, "SKILL.md"),
            "---\nname: disk-prune\ndescription: disk fresh\n---\n# Disk\ndisk body",
          );
          const scanned = yield* service.refreshSkills(principal, [
            { layer: "session", roomId: roomA, ownerInstanceId: instanceA, directory: diskDir },
          ]);
          assert.strictEqual(scanned.indexed, 1);
          yield* sql`
            INSERT INTO context_hub_entries (
              room_id, owner, scope, key, title, summary, content, sections_json,
              char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
            ) VALUES
              (${roomA}, ${instanceA}, ${`skill:session:${instanceA}`}, 'expired-key', 'T', 'S',
               '---\nname: disk-prune\ndescription: expired\n---\n# Exp\nbody', '[]', 10,
               ${instanceA}, NULL, '2000-01-01T00:00:00.000Z', ${ts}, ${ts}),
              (${roomA}, ${instanceA}, ${`skill:session:${instanceA}`}, 'live-key', 'T', 'S',
               '---\nname: disk-prune\ndescription: live\n---\n# Live\nbody', '[]', 11,
               ${instanceA}, NULL, NULL, ${ts}, ${ts})
          `;
          const pruned = yield* service.pruneExpiredEntries("2026-06-01T00:00:00.000Z");
          assert.strictEqual(pruned, 1);
          const rows = yield* sql<{
            readonly skill_name: string;
            readonly description: string;
            readonly content: string;
            readonly source_path: string | null;
            readonly source_entry_id: number | null;
            readonly expires_at: string | null;
          }>`
            SELECT skill_name, description, content, source_path, source_entry_id, expires_at
            FROM context_hub_skills_index
            WHERE room_id = ${roomA} AND source_layer = 'session' AND skill_name = 'disk-prune'
          `;
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(rows[0]!.description, "disk fresh");
          assert.include(rows[0]!.content, "disk body");
          assert.notStrictEqual(rows[0]!.source_path, null);
          assert.strictEqual(rows[0]!.source_entry_id, null);
          assert.strictEqual(rows[0]!.expires_at, null);
          const hits = yield* service.skillSearch(principal, { query: "disk-prune" });
          assert.strictEqual(hits.skills.length, 1);
          assert.strictEqual(hits.skills[0]!.description, "disk fresh");
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect("ctxPut rename reconcile preserves disk-refreshed session skill rows", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-ctxput-disk-"));
        try {
          const diskDir = NodePath.join(tempRoot, "disk");
          NodeFS.mkdirSync(diskDir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(diskDir, "SKILL.md"),
            "---\nname: disk-ctxput\ndescription: disk fresh\n---\n# Disk\ndisk body",
          );
          const scanned = yield* service.refreshSkills(principal, [
            { layer: "session", roomId: roomA, ownerInstanceId: instanceA, directory: diskDir },
          ]);
          assert.strictEqual(scanned.indexed, 1);
          const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
          yield* service.ctxPut(principal, {
            scope: sessionScope,
            key: "k1",
            title: "K1",
            summary: "k1 summary",
            content: "---\nname: disk-ctxput\ndescription: k1 desc\n---\n# K1\nk1 body",
          });
          yield* service.ctxPut(principal, {
            scope: sessionScope,
            key: "k2",
            title: "K2",
            summary: "k2 summary",
            content: "---\nname: disk-ctxput\ndescription: k2 desc\n---\n# K2\nk2 body",
          });
          yield* service.ctxPut(principal, {
            scope: sessionScope,
            key: "k2",
            title: "Renamed",
            summary: "renamed summary",
            content:
              "---\nname: renamed-ctxput\ndescription: renamed desc\n---\n# Renamed\nrenamed body",
          });
          const rows = yield* sql<{
            readonly skill_name: string;
            readonly description: string;
            readonly content: string;
            readonly source_path: string | null;
          }>`
            SELECT skill_name, description, content, source_path
            FROM context_hub_skills_index
            WHERE room_id = ${roomA} AND source_layer = 'session' AND skill_name = 'disk-ctxput'
          `;
          assert.strictEqual(rows.length, 1);
          assert.strictEqual(rows[0]!.description, "disk fresh");
          assert.include(rows[0]!.content, "disk body");
          assert.notStrictEqual(rows[0]!.source_path, null);
          const renamed = yield* service.skillSearch(principal, { query: "renamed-ctxput" });
          assert.strictEqual(renamed.skills.length, 1);
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub non-ASCII case shadowing", () => {
  it.effect("shadows CAFÉ and café using Unicode case folding", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES (
          '', 'global', '', 'skill-global-cafe', 'CAFÉ', 'global desc',
          '# Global\nglobal café body', '[]', 23, NULL, ${ts}
        )
      `;
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "cafe-key",
        title: "Café",
        summary: "session summary",
        content: "---\nname: café\ndescription: session desc\n---\n# Session\nsession body",
      });
      const sessionHits = yield* service.skillSearch(principal, {
        query: "CAFÉ",
        layer: "session",
      });
      assert.strictEqual(sessionHits.skills.length, 1);
      assert.strictEqual(sessionHits.skills[0]!.layer, "session");
      assert.strictEqual(sessionHits.skills[0]!.name, "café");
      const globalHits = yield* service.skillSearch(principal, {
        query: "café",
        layer: "global",
      });
      assert.strictEqual(globalHits.skills.length, 0);
      const got = yield* service.skillGet(principal, { skill_id: "CAFÉ" });
      assert.strictEqual(got.layer, "session");
      const shadowed = yield* service
        .skillGet(principal, { skill_id: "skill-global-cafe" })
        .pipe(Effect.flip);
      assert.strictEqual(shadowed.code, "NOT_FOUND");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shadows sharp-s and final-sigma using full Unicode case folding", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const service = yield* ContextHubService.ContextHubService;
      const principal = { roomId: roomA, instanceId: instanceA };
      yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
      yield* sql`
        INSERT INTO context_hub_skills_index (
          room_id, source_layer, owner_instance_id, skill_id, skill_name,
          description, content, sections_json, char_count, source_path, updated_at
        ) VALUES
          ('', 'global', '', 'skill-global-strasse', 'STRASSE', 'global sharp desc',
           '# Global\nglobal strasse body', '[]', 27, NULL, ${ts}),
          ('', 'global', '', 'skill-global-sigma', 'Σ', 'global sigma desc',
           '# Global\nglobal sigma body', '[]', 25, NULL, ${ts})
      `;
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "strasse-key",
        title: "Straße",
        summary: "session summary",
        content: "---\nname: straße\ndescription: session sharp desc\n---\n# Session\nstrasse body",
      });
      yield* service.ctxPut(principal, {
        scope: sessionScope,
        key: "sigma-key",
        title: "Sigma",
        summary: "session summary",
        content: "---\nname: ς\ndescription: session sigma desc\n---\n# Session\nsigma body",
      });
      const strasseHits = yield* service.skillSearch(principal, { query: "STRASSE" });
      assert.strictEqual(strasseHits.skills.length, 1);
      assert.strictEqual(strasseHits.skills[0]!.layer, "session");
      assert.strictEqual(strasseHits.skills[0]!.name, "straße");
      assert.strictEqual(
        (yield* service.skillSearch(principal, { query: "STRASSE", layer: "global" })).skills
          .length,
        0,
      );
      const strasseGet = yield* service.skillGet(principal, { skill_id: "STRASSE" });
      assert.strictEqual(strasseGet.layer, "session");
      assert.strictEqual(strasseGet.name, "straße");
      const sigmaHits = yield* service.skillSearch(principal, { query: "Σ" });
      assert.strictEqual(sigmaHits.skills.length, 1);
      assert.strictEqual(sigmaHits.skills[0]!.layer, "session");
      assert.strictEqual(sigmaHits.skills[0]!.name, "ς");
      assert.strictEqual(
        (yield* service.skillSearch(principal, { query: "ς", layer: "global" })).skills.length,
        0,
      );
      const sigmaGet = yield* service.skillGet(principal, { skill_id: "Σ" });
      assert.strictEqual(sigmaGet.layer, "session");
      const shadowedSigma = yield* service
        .skillGet(principal, { skill_id: "skill-global-sigma" })
        .pipe(Effect.flip);
      assert.strictEqual(shadowedSigma.code, "NOT_FOUND");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHubToolkit handler layer", () => {
  it.effect("returns successful structured results from all eight tools", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedRoomWithMember(sql, {
        roomId: roomA,
        instanceId: instanceA,
        threadId: threadA,
        capabilities: ["room.context.write"],
      });
      const sessionScope = `${ContextHubService.SESSION_SCOPE_PREFIX}${instanceA}`;
      const put = yield* callView(
        "ctx_put",
        {
          scope: sessionScope,
          key: "handler-key",
          title: "Handler skill",
          summary: "handler summary",
          content:
            "---\nname: handler-skill\ndescription: handler desc\n---\n# Handler\nhandler body",
        },
        threadA,
      );
      assert.isFalse(put.isError === true);
      assert.strictEqual(put.structuredContent?.handle, `ctx://${sessionScope}/handler-key`);
      const got = yield* callView(
        "ctx_get",
        { handle: `ctx://${sessionScope}/handler-key` },
        threadA,
      );
      assert.isFalse(got.isError === true);
      assert.include(String(got.structuredContent?.text), "handler body");
      const indexed = yield* callView("ctx_index", {}, threadA);
      assert.isFalse(indexed.isError === true);
      assert.strictEqual(indexed.structuredContent?.count, 1);
      const searched = yield* callView("ctx_search", { query: "handler body" }, threadA);
      assert.isFalse(searched.isError === true);
      assert.strictEqual(searched.structuredContent?.count, 1);
      const patched = yield* callView(
        "ctx_ssot_patch",
        { scope: "main", expected_version: 0, goal: "handler goal" },
        threadA,
      );
      assert.isFalse(patched.isError === true);
      assert.strictEqual(patched.structuredContent?.version, 1);
      const ssot = yield* callView("ctx_ssot_get", { scope: "main" }, threadA);
      assert.isFalse(ssot.isError === true);
      assert.strictEqual(ssot.structuredContent?.version, 1);
      assert.strictEqual(ssot.structuredContent?.goal, "handler goal");
      const skillSearch = yield* callView("skill_search", { query: "handler-skill" }, threadA);
      assert.isFalse(skillSearch.isError === true);
      assert.strictEqual(skillSearch.structuredContent?.count, 1);
      const skills = skillSearch.structuredContent?.skills as
        | ReadonlyArray<{ readonly skill_id: string }>
        | undefined;
      const skillId = skills?.[0]?.skill_id;
      assert.isDefined(skillId);
      const skillGet = yield* callView("skill_get", { skill_id: skillId! }, threadA);
      assert.isFalse(skillGet.isError === true);
      assert.strictEqual(skillGet.structuredContent?.name, "handler-skill");
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub skill origin identities and cleanup", () => {
  const writeSkill = (dir: string, name: string) => {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: d\n---\nbody`,
    );
  };

  it.effect(
    "keeps a wider source's rows when a symlink+.. path scans a different physical directory",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-identity-")),
          );
          try {
            const wideDir = NodePath.join(tempRoot, "skills");
            const deepBase = NodePath.join(tempRoot, "deep");
            const v1 = NodePath.join(deepBase, "v1");
            const strictDir = NodePath.join(deepBase, "skills");
            NodeFS.mkdirSync(wideDir, { recursive: true });
            NodeFS.mkdirSync(v1, { recursive: true });
            NodeFS.mkdirSync(strictDir, { recursive: true });
            NodeFS.symlinkSync(NodePath.join("deep", "v1"), NodePath.join(tempRoot, "link"));
            writeSkill(wideDir, "wide-skill");
            yield* service.refreshSkills(principal, [
              { layer: "role", rootDir: tempRoot, directory: wideDir },
            ]);
            writeSkill(strictDir, "strict-skill");
            yield* service.refreshSkills(principal, [
              {
                layer: "role",
                rootDir: `${tempRoot}/link/..`,
                directory: `${tempRoot}/link/../skills`,
              },
            ]);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "wide-skill" })).skills.length,
              1,
            );
          } finally {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          }
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans stale rows after a hidden symlink alias points at a traversed directory", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-alias-")),
        );
        try {
          const skills = NodePath.join(tempRoot, "skills");
          const b = NodePath.join(skills, "b");
          writeSkill(b, "stale");
          NodeFS.symlinkSync("b", NodePath.join(skills, ".alias"));
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skills },
          ]);
          NodeFS.unlinkSync(NodePath.join(b, "SKILL.md"));
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skills },
          ]);
          assert.strictEqual(after.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans a legacy NULL row when the source is missing or repointed", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-legacy-")),
        );
        try {
          const d1 = NodePath.join(tempRoot, "d1");
          const d2 = NodePath.join(tempRoot, "d2");
          const link = NodePath.join(tempRoot, "current");
          NodeFS.mkdirSync(d1, { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(d1, link);
          writeSkill(d1, "alpha-old");
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: link },
          ]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'alpha-old'`;
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(d2, link);
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: link },
          ]);
          assert.strictEqual(after.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("reconciles session skill rows only for lowercase skill:session scopes", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedRoomWithMember(sql, { roomId: roomA, instanceId: instanceA, threadId: threadA });
        const content = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody`;
        const upperEntryId = Number(
          (yield* sql<{ readonly id: number }>`
                INSERT INTO context_hub_entries (
                  room_id, owner, scope, key, title, summary, content, sections_json,
                  char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
                ) VALUES (
                  ${roomA}, ${instanceA}, ${`SKILL:SESSION:${instanceA}`}, 'upper-key', 'T', 'S',
                  ${content("upper-scope")}, '[]', ${content("upper-scope").length}, ${instanceA},
                  NULL, NULL, ${ts}, ${ts}
                )
                RETURNING id
              `)[0]!.id,
        );
        const lowerEntryId = Number(
          (yield* sql<{ readonly id: number }>`
                INSERT INTO context_hub_entries (
                  room_id, owner, scope, key, title, summary, content, sections_json,
                  char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
                ) VALUES (
                  ${roomA}, ${instanceA}, ${`skill:session:${instanceA}`}, 'lower-key', 'T', 'S',
                  ${content("lower-scope")}, '[]', ${content("lower-scope").length}, ${instanceA},
                  NULL, NULL, ${ts}, ${ts}
                )
                RETURNING id
              `)[0]!.id,
        );
        yield* reconcileSessionSkillRows(sql, {
          roomId: roomA,
          ownerInstanceId: instanceA,
          names: ["upper-scope", "lower-scope"],
          now: ts,
        });
        const rows = yield* sql<{ readonly skill_name: string }>`
            SELECT skill_name FROM context_hub_skills_index WHERE source_layer = 'session'
          `;
        assert.deepStrictEqual(
          rows.map((row) => String(row.skill_name)),
          ["lower-scope"],
        );
        assert.strictEqual(upperEntryId > 0, true);
        assert.strictEqual(lowerEntryId > 0, true);
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub legacy skill origins and identities", () => {
  const writeSkill = (dir: string, name: string) => {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: d\n---\nbody`,
    );
  };

  it.effect(
    "keeps the first source's rows when a symlink+.. path resolves to a different directory",
    () =>
      Effect.ensuring(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const service = yield* ContextHubService.ContextHubService;
          const principal = { roomId: roomA, instanceId: instanceA };
          yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
          const tempRoot = NodeFS.realpathSync(
            NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-id2-")),
          );
          try {
            const a = NodePath.join(tempRoot, "a");
            NodeFS.mkdirSync(NodePath.join(a, "skills"), { recursive: true });
            NodeFS.mkdirSync(NodePath.join(tempRoot, "c", "d"), { recursive: true });
            NodeFS.symlinkSync("../c/d", NodePath.join(a, "link"));
            writeSkill(NodePath.join(a, "skills"), "beta");
            yield* service.refreshSkills(principal, [
              { layer: "role", rootDir: a, directory: `${a}/skills` },
            ]);
            writeSkill(NodePath.join(tempRoot, "c", "skills"), "gamma");
            yield* service.refreshSkills(principal, [
              { layer: "role", rootDir: `${a}/link/..`, directory: `${a}/link/../skills` },
            ]);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "beta" })).skills.length,
              1,
            );
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "gamma" })).skills.length,
              1,
            );
          } finally {
            NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          }
        }),
        Effect.void,
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans a legacy NULL row when the source is missing", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-miss-")),
        );
        try {
          const dir = NodePath.join(tempRoot, "d");
          writeSkill(dir, "gone-skill");
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: dir },
          ]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'gone-skill'`;
          const before = yield* service.skillSearch(principal, { query: "gone-skill" });
          assert.strictEqual(before.skills.length, 1);
          NodeFS.rmSync(dir, { recursive: true, force: true });
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: dir },
          ]);
          assert.strictEqual(after.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "gone-skill" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub skill cleanup regressions", () => {
  const writeSkill = (dir: string, name: string) => {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: d\n---\nbody`,
    );
  };

  it.effect("cleans stale rows when a hidden symlink ascends to the source root", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-up-")),
        );
        try {
          const skills = NodePath.join(tempRoot, "skills");
          const sub = NodePath.join(skills, "sub");
          writeSkill(sub, "stale");
          NodeFS.symlinkSync("..", NodePath.join(skills, ".up"));
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skills },
          ]);
          NodeFS.rmSync(sub, { recursive: true, force: true });
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: skills },
          ]);
          assert.strictEqual(after.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans R5 canonical-directory string rows when a source file disappears", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-format-")),
        );
        try {
          const dir = NodePath.join(tempRoot, "d");
          writeSkill(dir, "old-format");
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: dir },
          ]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${NodeFS.realpathSync(dir)} WHERE skill_name = 'old-format'`;
          NodeFS.rmSync(dir, { recursive: true, force: true });
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: dir },
          ]);
          assert.strictEqual(after.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-format" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans legacy NULL rows when the source directory disappears", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-null-")),
        );
        try {
          const dir = NodePath.join(tempRoot, "d");
          writeSkill(dir, "gone-skill");
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: dir },
          ]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'gone-skill'`;
          NodeFS.rmSync(dir, { recursive: true, force: true });
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: dir },
          ]);
          assert.strictEqual(after.indexed, 0);
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R5 string repoint regression", () => {
  it.effect("preserves unprovable R5 rows while cleaning same-source rows", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r7-repoint-")),
        );
        try {
          const d1 = NodePath.join(tempRoot, "d1");
          const d2 = NodePath.join(tempRoot, "d2");
          const link = NodePath.join(tempRoot, "current");
          NodeFS.mkdirSync(d1, { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(d1, link);
          NodeFS.writeFileSync(
            NodePath.join(d1, "SKILL.md"),
            "---\nname: alpha-old\ndescription: d\n---\nbody",
          );
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: tempRoot,
            directory: link,
          };
          yield* service.refreshSkills(principal, [source]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${d1} WHERE skill_name = 'alpha-old'`;
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
            1,
          );
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(d2, link);
          const repointed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(repointed.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
            1,
          );
          // Replacement protection: raw origin matching the configured source is still cleaned.
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(d1, link);
          yield* service.refreshSkills(principal, [source]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${d1} WHERE skill_name = 'alpha-old'`;
          NodeFS.rmSync(NodePath.join(d1, "SKILL.md"));
          const cleaned = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(cleaned.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R8 skill source cleanup regressions", () => {
  const writeSkill = (dir: string, name: string) => {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(dir, "SKILL.md"),
      `---\nname: ${name}\ndescription: d\n---\nbody`,
    );
  };

  it.effect("preserves sibling source rows in legacy formats during a partial refresh", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r8-sibling-")),
        );
        try {
          const dirA = NodePath.join(tempRoot, "a");
          const dirB = NodePath.join(tempRoot, "b");
          writeSkill(dirA, "skill-a");
          writeSkill(dirB, "skill-b");
          const sources: ReadonlyArray<SkillSourceRoot> = [
            { layer: "role", rootDir: tempRoot, directory: dirA },
            { layer: "role", rootDir: tempRoot, directory: dirB },
          ];
          const first = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(first.indexed, 2);
          const r6Identity = JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: tempRoot,
            directory: dirA,
            rootDir: tempRoot,
          });
          for (const origin of [r6Identity, dirA, null] as const) {
            yield* sql`UPDATE context_hub_skills_index SET source_origin = ${origin} WHERE skill_name = 'skill-a'`;
            const refreshed = yield* service.refreshSkills(principal, [sources[1]!]);
            assert.strictEqual(refreshed.indexed, 1);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "skill-a" })).skills.length,
              1,
            );
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "skill-b" })).skills.length,
              1,
            );
          }
          if ((process.getuid?.() ?? 1) !== 0) {
            yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'skill-a'`;
            NodeFS.chmodSync(dirA, 0o000);
            try {
              const preserved = yield* service.refreshSkills(principal, sources);
              assert.strictEqual(preserved.indexed, 1);
              assert.strictEqual(
                (yield* service.skillSearch(principal, { query: "skill-a" })).skills.length,
                1,
              );
              assert.strictEqual(
                (yield* service.skillSearch(principal, { query: "skill-b" })).skills.length,
                1,
              );
            } finally {
              NodeFS.chmodSync(dirA, 0o755);
            }
          }
          NodeFS.rmSync(NodePath.join(dirA, "SKILL.md"));
          const after = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(after.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "skill-a" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves R5 rows and cleans NULL or same-source rows on symlink changes", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r8-rootlink-")),
        );
        try {
          const link = NodePath.join(tempRoot, "current");
          const v1 = NodePath.join(tempRoot, "v1");
          const v2 = NodePath.join(tempRoot, "v2");
          NodeFS.mkdirSync(v1, { recursive: true });
          NodeFS.mkdirSync(v2, { recursive: true });
          NodeFS.symlinkSync(v1, link);
          writeSkill(v1, "old-skill");
          const source: SkillSourceRoot = { layer: "role", directory: link };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'old-skill'`;
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(v2, link);
          const repointed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(repointed.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            0,
          );
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(v1, link);
          const reindexed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(reindexed.indexed, 1);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${v1} WHERE skill_name = 'old-skill'`;
          // Raw origin v1 no longer matches the repointed source, so it is preserved.
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(v2, link);
          const repointedR5 = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(repointedR5.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );
          // Replacement protection: same-source raw origin still cleans when the skill disappears.
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(v1, link);
          yield* service.refreshSkills(principal, [source]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${v1} WHERE skill_name = 'old-skill'`;
          NodeFS.rmSync(NodePath.join(v1, "SKILL.md"));
          const cleanedR5 = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(cleanedR5.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            0,
          );
          // Raw origin v1 on a missing source is unprovable, so it is preserved.
          writeSkill(v1, "old-skill");
          yield* service.refreshSkills(principal, [source]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${v1} WHERE skill_name = 'old-skill'`;
          NodeFS.unlinkSync(link);
          const removedR5 = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(removedR5.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R8 relative R6 identity cleanup", () => {
  it.effect("cleans R6 JSON rows for relative configured symlink sources", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r8-r6rel-")),
        );
        try {
          const d1 = NodePath.join(tempRoot, "d1");
          const d2 = NodePath.join(tempRoot, "d2");
          const link = NodePath.join(tempRoot, "current");
          NodeFS.mkdirSync(d1, { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(d1, link);
          NodeFS.writeFileSync(
            NodePath.join(d1, "SKILL.md"),
            "---\nname: alpha-old\ndescription: d\n---\nbody",
          );
          const relativeLink = NodePath.relative(process.cwd(), link);
          yield* service.refreshSkills(principal, [{ layer: "role", directory: relativeLink }]);
          const r6Identity = JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: NodePath.resolve(link),
            directory: NodePath.resolve(link),
            rootDir: NodePath.resolve(link),
          });
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${r6Identity} WHERE skill_name = 'alpha-old'`;
          NodeFS.unlinkSync(link);
          NodeFS.symlinkSync(d2, link);
          const repointed = yield* service.refreshSkills(principal, [
            { layer: "role", directory: relativeLink },
          ]);
          assert.strictEqual(repointed.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "alpha-old" })).skills.length,
            0,
          );
          NodeFS.unlinkSync(link);
          const deleted = yield* service.refreshSkills(principal, [
            { layer: "role", directory: relativeLink },
          ]);
          assert.strictEqual(deleted.indexed, 0);
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R8 SKILL.md symlink unvisited protection", () => {
  const writeSkillFile = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };

  it.effect("keeps a live row whose physical target sits outside the skipped symlink subtree", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r8-skillmd-")),
        );
        try {
          const parent = NodePath.join(tempRoot, "parent");
          const child = NodePath.join(parent, "child");
          const shared = NodePath.join(tempRoot, "shared", "skill");
          NodeFS.mkdirSync(child, { recursive: true });
          NodeFS.mkdirSync(shared, { recursive: true });
          const skillContent = "---\nname: shared-skill\ndescription: d\n---\nbody";
          writeSkillFile(NodePath.join(shared, "SKILL.md"), skillContent);
          NodeFS.symlinkSync(NodePath.join(shared, "SKILL.md"), NodePath.join(child, "SKILL.md"));
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: tempRoot,
            directory: parent,
          };
          const initial = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(initial.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          NodeFS.writeFileSync(
            NodePath.join(parent, "SKILL.md"),
            "---\nname: parent-skill\ndescription: d\n---\nbody",
          );
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "parent-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R8 configured path spelling normalization", () => {
  it.effect("cleans stale rows after equivalent configured path spellings change", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r8-spelling-")),
        );
        try {
          const dir = NodePath.join(tempRoot, "skill");
          NodeFS.mkdirSync(dir, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(dir, "SKILL.md"),
            "---\nname: spelling-skill\ndescription: d\n---\nbody",
          );
          const relativeRoot = NodePath.relative(process.cwd(), tempRoot);
          const relativeDir = NodePath.relative(process.cwd(), dir);
          const first = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: relativeRoot, directory: relativeDir },
          ]);
          assert.strictEqual(first.indexed, 1);
          const rows = yield* sql<{ readonly source_origin: string }>`
              SELECT source_origin
              FROM context_hub_skills_index
              WHERE skill_name = 'spelling-skill'
            `;
          const identity = JSON.parse(String(rows[0]!.source_origin)) as {
            readonly configuredRootDir: string;
            readonly configuredDirectory: string;
            readonly allowedRoot: string;
            readonly directory: string;
          };
          assert.strictEqual(identity.configuredRootDir, NodePath.resolve(tempRoot));
          assert.strictEqual(identity.configuredDirectory, NodePath.resolve(dir));
          NodeFS.rmSync(NodePath.join(dir, "SKILL.md"));
          const second = yield* service.refreshSkills(principal, [
            {
              layer: "role",
              rootDir: `${tempRoot}${NodePath.sep}`,
              directory: `${dir}${NodePath.sep}`,
            },
          ]);
          assert.strictEqual(second.indexed, 0);
          const after = yield* service.skillSearch(principal, { query: "spelling-skill" });
          assert.strictEqual(after.skills.length, 0);
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R9 skill source cleanup regressions", () => {
  const writeSkillFile = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };

  it.effect("preserves R7 and R6 parsed origins that normalize onto the current source", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-protect-")),
        );
        try {
          const parent = NodePath.join(tempRoot, "parent");
          const kidContent = "---\nname: kid-skill\ndescription: d\n---\nbody";
          writeSkillFile(NodePath.join(parent, "kid", "SKILL.md"), kidContent);
          const source: SkillSourceRoot = { layer: "role", rootDir: tempRoot, directory: parent };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "kid-skill" })).skills.length,
            1,
          );
          const sourceKey = `role\0${roomA}\0${instanceA}`;
          const r7Origin = JSON.stringify({
            version: 2,
            sourceKey,
            configuredRootDir: `${tempRoot}/`,
            configuredDirectory: `${parent}/`,
            allowedRoot: tempRoot,
            directory: parent,
            rootDir: tempRoot,
          });
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${r7Origin} WHERE skill_name = 'kid-skill'`;
          writeSkillFile(
            NodePath.join(parent, "SKILL.md"),
            "---\nname: parent-skill\ndescription: d\n---\nbody",
          );
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "kid-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "parent-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "kid-skill" })).skills.length,
            1,
          );

          const r6Origin = JSON.stringify({
            sourceKey,
            allowedRoot: tempRoot,
            directory: parent,
            rootDir: tempRoot,
          });
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${r6Origin} WHERE skill_name = 'kid-skill'`;
          const r6Unvisited = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(r6Unvisited.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "kid-skill" })).skills.length,
            1,
          );
          if ((process.getuid?.() ?? 1) !== 0) {
            NodeFS.rmSync(NodePath.join(parent, "SKILL.md"));
            NodeFS.chmodSync(NodePath.join(parent, "kid"), 0o000);
            try {
              const third = yield* service.refreshSkills(principal, [source]);
              assert.strictEqual(third.indexed, 0);
              assert.strictEqual(
                (yield* service.skillSearch(principal, { query: "kid-skill" })).skills.length,
                1,
              );
            } finally {
              NodeFS.chmodSync(NodePath.join(parent, "kid"), 0o755);
            }
          }
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("protects nested skipped SKILL.md symlink targets", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-nested-")),
        );
        try {
          const sharedTarget = NodePath.join(root, "shared", "SKILL.md");
          const nestedLink = NodePath.join(root, "A", "C", "D", "SKILL.md");
          writeSkillFile(sharedTarget, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.dirname(nestedLink), { recursive: true });
          NodeFS.symlinkSync(sharedTarget, nestedLink);
          const sourceA: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: NodePath.join(root, "A"),
          };
          yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          writeSkillFile(
            NodePath.join(root, "A", "SKILL.md"),
            "---\nname: parent-skill\ndescription: d\n---\nbody",
          );
          const second = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(second.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "parent-skill" })).skills.length,
            1,
          );

          const hiddenR = NodePath.join(root, "R");
          const hiddenDir = NodePath.join(hiddenR, "a");
          const hiddenTarget = NodePath.join(hiddenDir, "shared.md");
          const hiddenLink = NodePath.join(hiddenR, "kid", "SKILL.md");
          writeSkillFile(hiddenTarget, "---\nname: inside-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.dirname(hiddenLink), { recursive: true });
          NodeFS.symlinkSync("../a/shared.md", hiddenLink);
          const hiddenSource: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: hiddenR,
          };
          yield* service.refreshSkills(principal, [hiddenSource]);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "inside-skill" })).skills.length,
            1,
          );
          NodeFS.renameSync(NodePath.join(hiddenR, "kid"), NodePath.join(hiddenR, ".kid"));
          yield* service.refreshSkills(principal, [hiddenSource]);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "inside-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect("isolates unpruned source history across repointed siblings", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-history-")),
        );
        try {
          const A = NodePath.join(tempRoot, "A");
          const B = NodePath.join(tempRoot, "B");
          const linkRoot = NodePath.join(tempRoot, "linkRoot");
          const hiddenR5 = NodePath.join(A, ".hidden-r5");
          const hiddenNull = NodePath.join(A, ".hidden-null");
          for (const directory of [hiddenR5, hiddenNull]) {
            NodeFS.mkdirSync(directory, { recursive: true });
            NodeFS.writeFileSync(NodePath.join(directory, "SKILL.md"), "body");
          }
          NodeFS.mkdirSync(B, { recursive: true });
          NodeFS.symlinkSync(A, linkRoot);
          const insertRow = (name: string, sourcePath: string, sourceOrigin: string | null) => sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${roomA}, 'role', ${instanceA}, ${`id:${name}`}, ${name}, 'd', 'body', '[]', 4,
              ${sourcePath}, ${sourceOrigin}, ${ts}
            )
          `;
          yield* insertRow("hidden-r5", NodePath.join(hiddenR5, "SKILL.md"), A);
          yield* insertRow("hidden-null", NodePath.join(hiddenNull, "SKILL.md"), null);
          const s1: SkillSourceRoot = { layer: "role", rootDir: A, directory: A };
          const s2: SkillSourceRoot = { layer: "role", rootDir: linkRoot, directory: linkRoot };
          const names = () =>
            sql<{ readonly skill_name: string }>`
              SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
            `;
          yield* service.refreshSkills(principal, [s1, s2]);
          assert.deepStrictEqual(
            (yield* names()).map((row) => String(row.skill_name)),
            ["hidden-null", "hidden-r5"],
          );
          NodeFS.unlinkSync(linkRoot);
          NodeFS.symlinkSync(B, linkRoot);
          yield* service.refreshSkills(principal, [s2]);
          assert.deepStrictEqual(
            (yield* names()).map((row) => String(row.skill_name)),
            ["hidden-null", "hidden-r5"],
          );
          NodeFS.unlinkSync(linkRoot);
          yield* service.refreshSkills(principal, [s2]);
          assert.deepStrictEqual(
            (yield* names()).map((row) => String(row.skill_name)),
            ["hidden-null", "hidden-r5"],
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "normalizes equivalent Windows configured paths and fails closed on drive-relative paths",
    () =>
      Effect.sync(() => {
        assert.strictEqual(normalizeConfiguredPath("C:/a/b"), "C:\\a\\b");
        assert.strictEqual(normalizeConfiguredPath("C:\\a\\b"), "C:\\a\\b");
        assert.strictEqual(normalizeConfiguredPath("C:/a/b/"), "C:\\a\\b");
        assert.strictEqual(normalizeConfiguredPath("C:/a/./b"), "C:\\a\\b");
        assert.strictEqual(normalizeConfiguredPath("C:/a//b"), "C:\\a\\b");
        assert.strictEqual(normalizeConfiguredPath("C:/"), "C:\\");
        assert.strictEqual(normalizeConfiguredPath("C:\\"), "C:\\");
        assert.strictEqual(normalizeConfiguredPath("C:"), "denied:C:");
        assert.strictEqual(normalizeConfiguredPath("C:foo"), "denied:C:foo");
        assert.strictEqual(joinConfiguredPath("C:/", ["a", "b"], NodePath.win32), "C:\\a\\b");
        assert.strictEqual(
          normalizeConfiguredPath("\\\\server\\share\\a"),
          normalizeConfiguredPath("//server/share/a"),
        );
      }),
  );

  it.effect("cleans stale rows when a source directory widens from a nested legacy identity", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-widen-")),
        );
        try {
          const narrowDir = NodePath.join(tempRoot, "sub");
          const content = "---\nname: narrow-skill\ndescription: d\n---\nbody";
          writeSkillFile(NodePath.join(narrowDir, "SKILL.md"), content);
          yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: narrowDir },
          ]);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "narrow-skill" })).skills.length,
            1,
          );
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: tempRoot,
            directory: narrowDir,
            rootDir: tempRoot,
          })} WHERE skill_name = 'narrow-skill'`;
          NodeFS.rmSync(NodePath.join(narrowDir, "SKILL.md"));
          const after = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: tempRoot, directory: tempRoot },
          ]);
          assert.strictEqual(after.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "narrow-skill" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect("matches R6 symlink+.. identities without sibling deletion", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-r6-")),
        );
        try {
          const wideDir = NodePath.join(tempRoot, "skills");
          const deepDir = NodePath.join(tempRoot, "deep", "skills");
          writeSkillFile(
            NodePath.join(wideDir, "SKILL.md"),
            "---\nname: wide-skill\ndescription: d\n---\nbody",
          );
          writeSkillFile(
            NodePath.join(deepDir, "SKILL.md"),
            "---\nname: strict-skill\ndescription: d\n---\nbody",
          );
          NodeFS.mkdirSync(NodePath.join(tempRoot, "deep", "v1"), { recursive: true });
          NodeFS.symlinkSync(NodePath.join("deep", "v1"), NodePath.join(tempRoot, "link"));
          const sources: ReadonlyArray<SkillSourceRoot> = [
            { layer: "role", rootDir: tempRoot, directory: wideDir },
            {
              layer: "role",
              rootDir: `${tempRoot}/link/..`,
              directory: `${tempRoot}/link/../skills`,
            },
          ];
          const first = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(first.indexed, 2);
          const sourceKey = `role\0${roomA}\0${instanceA}`;
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${JSON.stringify({
            sourceKey,
            allowedRoot: tempRoot,
            directory: `${tempRoot}/skills`,
            rootDir: tempRoot,
          })} WHERE skill_name = 'strict-skill'`;
          const partial = yield* service.refreshSkills(principal, [sources[0]!]);
          assert.strictEqual(partial.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "strict-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "wide-skill" })).skills.length,
            1,
          );
          NodeFS.rmSync(NodePath.join(deepDir, "SKILL.md"));
          const cleaned = yield* service.refreshSkills(principal, [sources[1]!]);
          assert.strictEqual(cleaned.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "strict-skill" })).skills.length,
            0,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "wide-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves ambiguous legacy rows across empty-history repoints", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-repoint-")),
        );
        try {
          const d1 = NodePath.join(tempRoot, "d1");
          const d2 = NodePath.join(tempRoot, "d2");
          const current = NodePath.join(tempRoot, "current");
          NodeFS.mkdirSync(d1, { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(d1, current);
          writeSkillFile(
            NodePath.join(d1, "SKILL.md"),
            "---\nname: old-skill\ndescription: d\n---\nbody",
          );
          const source: SkillSourceRoot = { layer: "role", directory: current };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'old-skill'`;
          yield* sql`DELETE FROM context_hub_skill_sources`;
          yield* sql`DELETE FROM context_hub_skill_source_paths`;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect("does not protect stale rows for directory or loop SKILL.md targets", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-targets-")),
        );
        try {
          const dirRoot = NodePath.join(tempRoot, "dir");
          const skillsDir = NodePath.join(dirRoot, "skills");
          const xDir = NodePath.join(dirRoot, "x");
          const skillTarget = NodePath.join(xDir, "SKILL.md");
          writeSkillFile(skillTarget, "---\nname: stale-x\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(skillsDir, { recursive: true });
          NodeFS.symlinkSync(xDir, NodePath.join(skillsDir, "link"));
          const sourceDir: SkillSourceRoot = {
            layer: "role",
            rootDir: dirRoot,
            directory: skillsDir,
          };
          const first = yield* service.refreshSkills(principal, [sourceDir]);
          assert.strictEqual(first.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale-x" })).skills.length,
            1,
          );
          NodeFS.unlinkSync(NodePath.join(skillsDir, "link"));
          NodeFS.mkdirSync(NodePath.join(skillsDir, ".S"));
          NodeFS.symlinkSync(xDir, NodePath.join(skillsDir, ".S", "SKILL.md"));
          const second = yield* service.refreshSkills(principal, [sourceDir]);
          assert.strictEqual(second.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale-x" })).skills.length,
            0,
          );

          const loopRoot = NodePath.join(tempRoot, "loop");
          const R = NodePath.join(loopRoot, "R");
          const outLoop = NodePath.join(loopRoot, "out", "loop");
          const loopLink = NodePath.join(R, "ext");
          writeSkillFile(
            NodePath.join(outLoop, "SKILL.md"),
            "---\nname: stale-loop\ndescription: d\n---\nbody",
          );
          NodeFS.mkdirSync(R, { recursive: true });
          NodeFS.symlinkSync(outLoop, loopLink);
          const loopSource: SkillSourceRoot = { layer: "role", rootDir: loopRoot, directory: R };
          const firstLoop = yield* service.refreshSkills(principal, [loopSource]);
          assert.strictEqual(firstLoop.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale-loop" })).skills.length,
            1,
          );
          NodeFS.rmSync(outLoop, { recursive: true, force: true });
          NodeFS.symlinkSync("loop", outLoop);
          NodeFS.unlinkSync(loopLink);
          NodeFS.mkdirSync(NodePath.join(R, ".S"));
          NodeFS.symlinkSync(outLoop, NodePath.join(R, ".S", "SKILL.md"));
          const secondLoop = yield* service.refreshSkills(principal, [loopSource]);
          assert.strictEqual(secondLoop.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "stale-loop" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not protect stale rows for skipped symlink-to-file entries", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-alias-")),
        );
        try {
          const skills = NodePath.join(tempRoot, "R");
          const kidSkill = NodePath.join(skills, "kid", "SKILL.md");
          const parentSkill = NodePath.join(skills, "SKILL.md");
          const sharedSkill = NodePath.join(tempRoot, "shared", "SKILL.md");
          writeSkillFile(sharedSkill, "---\nname: old-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(skills, "kid"), { recursive: true });
          NodeFS.symlinkSync(sharedSkill, kidSkill);
          const source: SkillSourceRoot = { layer: "role", rootDir: tempRoot, directory: skills };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );

          NodeFS.rmSync(kidSkill);
          writeSkillFile(parentSkill, "---\nname: parent-skill\ndescription: d\n---\nbody");
          NodeFS.symlinkSync(sharedSkill, NodePath.join(skills, "alias"));
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            0,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect("upgrades a ledger-marked R7 database missing skill source tables before refresh", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const tempRoot = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-upgrade-")),
        );
        try {
          const dir = NodePath.join(tempRoot, "skills");
          writeSkillFile(
            NodePath.join(dir, "SKILL.md"),
            "---\nname: up-skill\ndescription: d\n---\nbody",
          );
          yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 21`;
          yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_sources_room_delete`;
          yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_source_paths_room_delete`;
          yield* sql`DROP TABLE IF EXISTS context_hub_skill_sources`;
          yield* sql`DROP TABLE IF EXISTS context_hub_skill_source_paths`;
          yield* runMigrations();
          const tables = yield* sql<{ readonly name: string }>`
            SELECT name FROM sqlite_master
            WHERE type = 'table' AND name LIKE 'context_hub_skill_source%' ORDER BY name
          `;
          assert.deepStrictEqual(
            tables.map((table) => String(table.name)),
            ["context_hub_skill_source_paths", "context_hub_skill_sources"],
          );
          const source: SkillSourceRoot = { layer: "role", rootDir: tempRoot, directory: dir };
          const refreshed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(refreshed.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "up-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect("preserves ambiguous NULL rows while cleaning in-directory NULL rows", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-observed-")),
        );
        try {
          const parent = NodePath.join(root, "parent");
          const child = NodePath.join(parent, "child");
          const sharedDir = NodePath.join(root, "shared", "skill");
          writeSkillFile(
            NodePath.join(sharedDir, "SKILL.md"),
            "---\nname: shared-skill\ndescription: d\n---\nbody",
          );
          NodeFS.mkdirSync(child, { recursive: true });
          NodeFS.symlinkSync(
            NodePath.join(sharedDir, "SKILL.md"),
            NodePath.join(child, "SKILL.md"),
          );
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: parent };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'shared-skill'`;
          writeSkillFile(
            NodePath.join(parent, "SKILL.md"),
            "---\nname: parent-skill\ndescription: d\n---\nbody",
          );
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          NodeFS.unlinkSync(NodePath.join(child, "SKILL.md"));
          const third = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(third.indexed, 1);
          // Outside the configured directory, the NULL row's ownership is ambiguous; preserve it.
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          // Replacement protection: NULL rows inside the configured directory still clean.
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'parent-skill'`;
          NodeFS.rmSync(NodePath.join(parent, "SKILL.md"));
          const fourth = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(fourth.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "parent-skill" })).skills.length,
            0,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes obsolete source history after repoint cleanup", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r9-prune-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const current = NodePath.join(root, "current");
          writeSkillFile(
            NodePath.join(d1, "SKILL.md"),
            "---\nname: old-skill\ndescription: d\n---\nbody",
          );
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(d1, current);
          const first = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: root, directory: current },
          ]);
          assert.strictEqual(first.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const second = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: root, directory: current },
          ]);
          assert.strictEqual(second.indexed, 0);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory FROM context_hub_skill_sources
            WHERE source_layer = 'role' AND room_id = ${roomA} AND owner_instance_id = ${instanceA}
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)),
            [NodeFS.realpathSync(d2)],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R10 skill source cleanup regressions", () => {
  const writeSkillFile = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };

  it.effect("preserves sibling source rows with empty history during partial refresh", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-sibling-")),
        );
        try {
          const dirA = NodePath.join(root, "a");
          const dirB = NodePath.join(root, "b");
          const linkA = NodePath.join(root, "linkA");
          const linkB = NodePath.join(root, "linkB");
          NodeFS.mkdirSync(dirA, { recursive: true });
          NodeFS.mkdirSync(dirB, { recursive: true });
          writeSkillFile(
            NodePath.join(dirA, "SKILL.md"),
            "---\nname: skill-a\ndescription: d\n---\nbody",
          );
          writeSkillFile(
            NodePath.join(dirB, "SKILL.md"),
            "---\nname: skill-b\ndescription: d\n---\nbody",
          );
          NodeFS.symlinkSync(dirA, linkA);
          NodeFS.symlinkSync(dirB, linkB);
          const sources: ReadonlyArray<SkillSourceRoot> = [
            { layer: "role", rootDir: linkA, directory: linkA },
            { layer: "role", rootDir: linkB, directory: linkB },
          ];
          const initial = yield* service.refreshSkills(principal, sources);
          assert.strictEqual(initial.indexed, 2);
          const originRows = yield* sql<{ readonly source_origin: string | null }>`
            SELECT source_origin FROM context_hub_skills_index
            WHERE skill_name = 'skill-a'
          `;
          const aIdentity = originRows[0]?.source_origin ?? null;
          for (const origin of [aIdentity, dirA, null] as ReadonlyArray<string | null>) {
            yield* sql`
              UPDATE context_hub_skills_index SET source_origin = ${origin}
              WHERE skill_name = 'skill-a'
            `;
            yield* sql`DELETE FROM context_hub_skill_sources`;
            yield* sql`DELETE FROM context_hub_skill_source_paths`;
            const refreshed = yield* service.refreshSkills(principal, [sources[1]!]);
            assert.strictEqual(refreshed.indexed, 1);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "skill-a" })).skills.length,
              1,
            );
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "skill-b" })).skills.length,
              1,
            );
          }
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes obsolete source history while a sibling row remains under the root", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-prune-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const sibling = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          writeSkillFile(
            NodePath.join(d1, "SKILL.md"),
            "---\nname: old-skill\ndescription: d\n---\nbody",
          );
          writeSkillFile(
            NodePath.join(d2, "SKILL.md"),
            "---\nname: new-skill\ndescription: d\n---\nbody",
          );
          writeSkillFile(
            NodePath.join(sibling, "SKILL.md"),
            "---\nname: sibling-skill\ndescription: d\n---\nbody",
          );
          NodeFS.symlinkSync(d1, current);
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: current,
          };
          const siblingSource: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: sibling,
          };
          const first = yield* service.refreshSkills(principal, [source, siblingSource]);
          assert.strictEqual(first.indexed, 2);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const second = yield* service.refreshSkills(principal, [source, siblingSource]);
          assert.strictEqual(second.indexed, 2);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            0,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "new-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "sibling-skill" })).skills.length,
            1,
          );
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory FROM context_hub_skill_sources
            WHERE source_layer = 'role' AND room_id = ${roomA} AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)).toSorted(),
            [NodeFS.realpathSync(d2), NodeFS.realpathSync(sibling)].toSorted(),
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("protects SKILL.md symlink targets inside hidden nested directories", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-hidden-")),
        );
        try {
          const sourceDir = NodePath.join(root, "a");
          const visible = NodePath.join(sourceDir, "c", "visible");
          const hidden = NodePath.join(sourceDir, "c", ".visible");
          const sharedSkill = NodePath.join(root, "shared", "skill", "SKILL.md");
          writeSkillFile(sharedSkill, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(visible, "sub"), { recursive: true });
          NodeFS.symlinkSync(sharedSkill, NodePath.join(visible, "sub", "SKILL.md"));
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: sourceDir,
          };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          NodeFS.renameSync(visible, hidden);
          writeSkillFile(
            NodePath.join(sourceDir, "SKILL.md"),
            "---\nname: parent-skill\ndescription: d\n---\nbody",
          );
          const second = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(second.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "parent-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves sibling shared-target rows across partial refreshes", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-shared-")),
        );
        try {
          const current = NodePath.join(root, "current");
          const v1 = NodePath.join(root, "v1");
          const sibling = NodePath.join(root, "B");
          const sharedSkill = NodePath.join(root, "shared", "SKILL.md");
          NodeFS.mkdirSync(v1, { recursive: true });
          writeSkillFile(sharedSkill, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(sibling, "child"), { recursive: true });
          NodeFS.symlinkSync(sharedSkill, NodePath.join(sibling, "child", "SKILL.md"));
          NodeFS.symlinkSync(v1, current);
          const sourceA: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: current,
          };
          const sourceB: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: sibling,
          };
          const first = yield* service.refreshSkills(principal, [sourceA, sourceB]);
          assert.strictEqual(first.indexed, 1);
          const originRows = yield* sql<{ readonly source_origin: string | null }>`
            SELECT source_origin FROM context_hub_skills_index
            WHERE skill_name = 'shared-skill'
          `;
          const bIdentity = originRows[0]?.source_origin ?? null;
          const sourceKey = `role\0${roomA}\0${instanceA}`;
          const r7Identity = JSON.stringify({
            version: 2,
            sourceKey,
            configuredRootDir: root,
            configuredDirectory: sibling,
            allowedRoot: root,
            directory: sibling,
            rootDir: root,
          });
          const r6Identity = JSON.stringify({
            sourceKey,
            allowedRoot: root,
            directory: sibling,
            rootDir: root,
          });
          for (const origin of [bIdentity, r7Identity, r6Identity, null] as ReadonlyArray<
            string | null
          >) {
            yield* sql`
              UPDATE context_hub_skills_index SET source_origin = ${origin}
              WHERE skill_name = 'shared-skill'
            `;
            const refreshed = yield* service.refreshSkills(principal, [sourceA]);
            assert.strictEqual(refreshed.indexed, 0);
            assert.strictEqual(
              (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
              1,
            );
          }
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps sibling legacy rows when observed paths are pruned", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-observed-")),
        );
        try {
          const dirA = NodePath.join(root, "A");
          const dirB = NodePath.join(root, "B");
          const sharedSkill = NodePath.join(root, "shared", "SKILL.md");
          writeSkillFile(sharedSkill, "---\nname: shared-skill\ndescription: d\n---\nbody");
          for (const dir of [dirA, dirB]) {
            NodeFS.mkdirSync(NodePath.join(dir, "child"), { recursive: true });
            NodeFS.symlinkSync(sharedSkill, NodePath.join(dir, "child", "SKILL.md"));
          }
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirA };
          const first = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(first.indexed, 1);
          const r6Identity = JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: root,
            directory: dirB,
            rootDir: root,
          });
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${roomA}, 'role', ${instanceA}, 'id:b-legacy', 'b-legacy', 'd', 'body', '[]', 4,
              ${sharedSkill}, ${r6Identity}, ${ts}
            )
          `;
          NodeFS.rmSync(NodePath.join(dirA, "child", "SKILL.md"));
          const second = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(second.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "b-legacy" })).skills.length,
            1,
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "shared-skill" })).skills.length,
            0,
          );
          const observedPaths = yield* sql<{ readonly source_path: string }>`
            SELECT source_path FROM context_hub_skill_source_paths
            WHERE source_layer = 'role' AND room_id = ${roomA} AND owner_instance_id = ${instanceA}
          `;
          assert.deepStrictEqual(observedPaths, []);
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("cleans R6 rows but preserves ambiguous NULL rows after symlink removal", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-missing-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const current = NodePath.join(root, "current");
          writeSkillFile(
            NodePath.join(d1, "SKILL.md"),
            "---\nname: old-skill\ndescription: d\n---\nbody",
          );
          NodeFS.symlinkSync(d1, current);
          const source: SkillSourceRoot = {
            layer: "role",
            rootDir: root,
            directory: current,
          };
          yield* service.refreshSkills(principal, [source]);
          const r6Identity = JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: root,
            directory: current,
            rootDir: root,
          });
          yield* sql`
            UPDATE context_hub_skills_index SET source_origin = ${r6Identity}
            WHERE skill_name = 'old-skill'
          `;
          yield* sql`DELETE FROM context_hub_skill_sources`;
          yield* sql`DELETE FROM context_hub_skill_source_paths`;
          NodeFS.unlinkSync(current);
          const cleaned = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(cleaned.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            0,
          );

          NodeFS.symlinkSync(d1, current);
          yield* service.refreshSkills(principal, [source]);
          yield* sql`
            UPDATE context_hub_skills_index SET source_origin = NULL
            WHERE skill_name = 'old-skill'
          `;
          yield* sql`DELETE FROM context_hub_skill_sources`;
          yield* sql`DELETE FROM context_hub_skill_source_paths`;
          NodeFS.unlinkSync(current);
          const retained = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(retained.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "old-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("repairs source_origin on pre-R5 ledgers before refresh", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r10-upgrade-")),
        );
        try {
          yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 21`;
          yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_sources_room_delete`;
          yield* sql`DROP TRIGGER IF EXISTS context_hub_skill_source_paths_room_delete`;
          yield* sql`DROP TABLE IF EXISTS context_hub_skill_source_paths`;
          yield* sql`DROP TABLE IF EXISTS context_hub_skill_sources`;
          yield* sql`ALTER TABLE context_hub_skills_index DROP COLUMN source_origin`;
          const beforeColumns = yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info('context_hub_skills_index')
          `;
          assert.isFalse(beforeColumns.some((column) => String(column.name) === "source_origin"));
          yield* runMigrations();
          const afterColumns = yield* sql<{ readonly name: string }>`
            SELECT name FROM pragma_table_info('context_hub_skills_index')
          `;
          assert.isTrue(afterColumns.some((column) => String(column.name) === "source_origin"));
          const seeded = NodePath.join(root, "seeded");
          writeSkillFile(
            NodePath.join(seeded, "SKILL.md"),
            "---\nname: seeded-skill\ndescription: d\n---\nbody",
          );
          const refreshed = yield* service.refreshSkills(principal, [
            { layer: "role", rootDir: root, directory: seeded },
          ]);
          assert.strictEqual(refreshed.indexed, 1);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "seeded-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R11 skill source cleanup regressions", () => {
  const writeSkillFile = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };

  it.effect("preserves an R6-parsed sibling row during a partial refresh", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-sibling-")),
        );
        try {
          const dirA = NodePath.join(root, "dirA");
          const dirB = NodePath.join(root, "B");
          const d2 = NodePath.join(root, "d2");
          const linkA = NodePath.join(root, "linkA");
          const linkB = NodePath.join(root, "linkB");
          NodeFS.mkdirSync(NodePath.join(dirA, ".hidden", "child"), { recursive: true });
          NodeFS.mkdirSync(dirB, { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          writeSkillFile(
            NodePath.join(dirA, ".hidden", "child", "SKILL.md"),
            "---\nname: b-skill\ndescription: d\n---\nbody",
          );
          NodeFS.symlinkSync(dirA, linkA);
          NodeFS.symlinkSync(dirB, linkB);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: linkA };
          const first = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(first.indexed, 0);
          const originB = JSON.stringify({
            version: 2,
            sourceKey: `role\0${roomA}\0${instanceA}`,
            configuredRootDir: root,
            configuredDirectory: linkB,
            allowedRoot: root,
            directory: linkB,
            rootDir: root,
          });
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${roomA}, 'role', ${instanceA}, 'id:b', 'b-skill', 'd', 'body', '[]', 4,
              ${NodePath.join(dirA, ".hidden", "child", "SKILL.md")}, ${originB}, ${ts}
            )
          `;
          NodeFS.unlinkSync(linkA);
          NodeFS.unlinkSync(linkB);
          NodeFS.symlinkSync(d2, linkA);
          NodeFS.symlinkSync(dirA, linkB);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "b-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves a NULL legacy sibling row during a partial refresh", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-history-")),
        );
        try {
          const dirA = NodePath.join(root, "dirA");
          const d2 = NodePath.join(root, "d2");
          const linkA = NodePath.join(root, "linkA");
          NodeFS.mkdirSync(NodePath.join(dirA, ".hidden"), { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          writeSkillFile(
            NodePath.join(dirA, ".hidden", "SKILL.md"),
            "---\nname: hidden-skill\ndescription: d\n---\nbody",
          );
          NodeFS.symlinkSync(dirA, linkA);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: linkA };
          const first = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(first.indexed, 0);
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${roomA}, 'role', ${instanceA}, 'id:hidden', 'hidden-skill', 'd', 'body', '[]', 4,
              ${NodePath.join(dirA, ".hidden", "SKILL.md")}, NULL, ${ts}
            )
          `;
          NodeFS.unlinkSync(linkA);
          NodeFS.symlinkSync(d2, linkA);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "hidden-skill" })).skills.length,
            1,
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes stale observed paths and history for R5 raw sibling provenance", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-r5-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const dirB = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          NodeFS.mkdirSync(d2, { recursive: true });
          const sharedPath = NodePath.join(d1, "shared", "SKILL.md");
          writeSkillFile(sharedPath, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(dirB, "child"), { recursive: true });
          NodeFS.symlinkSync(sharedPath, NodePath.join(dirB, "child", "SKILL.md"));
          NodeFS.symlinkSync(d1, current);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          const sourceB: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirB };
          yield* service.refreshSkills(principal, [sourceA, sourceB]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${dirB} WHERE skill_name = 'shared-skill'`;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          const rows = yield* sql<{ readonly skill_name: string }>`
            SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
          `;
          assert.deepStrictEqual(
            rows.map((row) => String(row.skill_name)),
            ["shared-skill"],
          );
          const observed = yield* sql<{
            readonly configured_directory: string;
            readonly source_path: string;
          }>`
            SELECT configured_directory, source_path
            FROM context_hub_skill_source_paths
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
            ORDER BY configured_directory
          `;
          assert.deepStrictEqual(
            observed.map((row) => String(row.configured_directory)),
            [normalizeConfiguredPath(dirB)],
          );
          assert.strictEqual(String(observed[0]!.source_path), sharedPath);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)).toSorted(),
            [NodeFS.realpathSync(d2), NodeFS.realpathSync(dirB)].toSorted(),
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves NULL sibling rows against stale observed paths", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-null-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const dirB = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          NodeFS.mkdirSync(d2, { recursive: true });
          const sharedPath = NodePath.join(d1, "shared", "SKILL.md");
          writeSkillFile(sharedPath, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(dirB, "child"), { recursive: true });
          NodeFS.symlinkSync(sharedPath, NodePath.join(dirB, "child", "SKILL.md"));
          NodeFS.symlinkSync(d1, current);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          const sourceB: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirB };
          yield* service.refreshSkills(principal, [sourceA, sourceB]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'shared-skill'`;
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${roomA}, 'role', ${instanceA}, 'id:b-legacy', 'b-legacy', 'd', 'body', '[]', 4,
              ${sharedPath}, NULL, ${ts}
            )
          `;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          const rows = yield* sql<{ readonly skill_name: string }>`
            SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
          `;
          assert.deepStrictEqual(
            rows.map((row) => String(row.skill_name)),
            ["b-legacy", "shared-skill"],
          );
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)).toSorted(),
            [NodeFS.realpathSync(d2), NodeFS.realpathSync(dirB)].toSorted(),
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("rejects R6 parent-directory origins when pruning sibling history", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-r6-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const dirB = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          NodeFS.mkdirSync(d2, { recursive: true });
          const sharedPath = NodePath.join(d1, "shared", "SKILL.md");
          writeSkillFile(sharedPath, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(dirB, "child"), { recursive: true });
          NodeFS.symlinkSync(sharedPath, NodePath.join(dirB, "child", "SKILL.md"));
          NodeFS.symlinkSync(d1, current);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          const sourceB: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirB };
          yield* service.refreshSkills(principal, [sourceA, sourceB]);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: root,
            directory: root,
            rootDir: root,
          })} WHERE skill_name = 'shared-skill'`;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          const rows = yield* sql<{ readonly skill_name: string }>`
            SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
          `;
          assert.deepStrictEqual(
            rows.map((row) => String(row.skill_name)),
            ["shared-skill"],
          );
          const observed = yield* sql<{
            readonly configured_directory: string;
            readonly source_path: string;
          }>`
            SELECT configured_directory, source_path
            FROM context_hub_skill_source_paths
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
            ORDER BY configured_directory
          `;
          assert.deepStrictEqual(observed, []);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)).toSorted(),
            [NodeFS.realpathSync(d2), NodeFS.realpathSync(dirB)].toSorted(),
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps unrefreshed sibling history across partial refreshes", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-keep-")),
        );
        try {
          const dirA = NodePath.join(root, "A");
          const dirB = NodePath.join(root, "B");
          const sharedPath = NodePath.join(root, "shared", "skill", "SKILL.md");
          writeSkillFile(sharedPath, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(dirA, { recursive: true });
          NodeFS.mkdirSync(dirB, { recursive: true });
          NodeFS.symlinkSync(sharedPath, NodePath.join(dirB, "SKILL.md"));
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirA };
          const sourceB: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirB };
          yield* service.refreshSkills(principal, [sourceA, sourceB]);
          const firstPartial = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(firstPartial.indexed, 0);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)).toSorted(),
            [NodeFS.realpathSync(dirA), NodeFS.realpathSync(dirB)].toSorted(),
          );
          const secondPartial = yield* service.refreshSkills(principal, [sourceB]);
          assert.strictEqual(secondPartial.indexed, 1);
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes ancestor history when a nested symlink repoints down", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-down-")),
        );
        try {
          const nested = NodePath.join(root, "d1", "sub", "skills", "SKILL.md");
          writeSkillFile(nested, "---\nname: nested-skill\ndescription: d\n---\nbody");
          const current = NodePath.join(root, "current");
          NodeFS.symlinkSync(NodePath.join(root, "d1"), current);
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          yield* service.refreshSkills(principal, [source]);
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(NodePath.join(root, "d1", "sub"), current);
          const refreshed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(refreshed.indexed, 1);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)),
            [NodeFS.realpathSync(NodePath.join(root, "d1", "sub"))],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes ancestor history when a nested symlink repoints up", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r11-up-")),
        );
        try {
          const nested = NodePath.join(root, "d1", "sub", "skills", "SKILL.md");
          writeSkillFile(nested, "---\nname: nested-skill\ndescription: d\n---\nbody");
          const current = NodePath.join(root, "current");
          NodeFS.symlinkSync(NodePath.join(root, "d1", "sub"), current);
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          yield* service.refreshSkills(principal, [source]);
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(NodePath.join(root, "d1"), current);
          const refreshed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(refreshed.indexed, 1);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)),
            [NodeFS.realpathSync(NodePath.join(root, "d1"))],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R12 skill source cleanup regressions", () => {
  const writeSkillFile = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  const insertRow = (
    sql: SqlClient.SqlClient,
    name: string,
    sourcePath: string,
    sourceOrigin: string | null,
  ) => sql`
    INSERT INTO context_hub_skills_index (
      room_id, source_layer, owner_instance_id, skill_id, skill_name,
      description, content, sections_json, char_count, source_path, source_origin,
      updated_at
    ) VALUES (
      ${roomA}, 'role', ${instanceA}, ${`id:${name}`}, ${name}, 'd', 'body', '[]', 4,
      ${sourcePath}, ${sourceOrigin}, ${ts}
    )
  `;

  it.effect("preserves an R5 raw row when its source directory is not provable", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r12-raw-")),
        );
        try {
          const dirA = NodePath.join(root, "dirA");
          const d2 = NodePath.join(root, "d2");
          const linkA = NodePath.join(root, "linkA");
          NodeFS.mkdirSync(NodePath.join(dirA, ".hidden"), { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(dirA, linkA);
          writeSkillFile(
            NodePath.join(dirA, ".hidden", "SKILL.md"),
            "---\nname: raw-skill\ndescription: d\n---\nbody",
          );
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: linkA };
          const first = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(first.indexed, 0);
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${roomA}, 'role', ${instanceA}, 'id:raw', 'raw-skill', 'd', 'body', '[]', 4,
              ${NodePath.join(dirA, ".hidden", "SKILL.md")}, ${dirA}, ${ts}
            )
          `;
          NodeFS.unlinkSync(linkA);
          NodeFS.symlinkSync(d2, linkA);
          const refreshed = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(refreshed.indexed, 0);
          const rows = yield* sql<{ readonly source_origin: string | null }>`
            SELECT source_origin FROM context_hub_skills_index WHERE skill_name = 'raw-skill'
          `;
          assert.deepStrictEqual(
            rows.map((row) => row.source_origin),
            [dirA],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("retains canonical R5 raw observed provenance through a symlink config", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r12-canonical-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const dirB = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          const linkB = NodePath.join(root, "linkB");
          const sharedPath = NodePath.join(d1, "shared", "SKILL.md");
          writeSkillFile(sharedPath, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(dirB, "child"), { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(sharedPath, NodePath.join(dirB, "child", "SKILL.md"));
          NodeFS.symlinkSync(d1, current);
          NodeFS.symlinkSync(dirB, linkB);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          const sourceB: SkillSourceRoot = { layer: "role", rootDir: root, directory: linkB };
          const first = yield* service.refreshSkills(principal, [sourceA, sourceB]);
          assert.strictEqual(first.indexed, 2);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${NodeFS.realpathSync(dirB)} WHERE skill_name = 'shared-skill'`;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          const skills = yield* service.skillSearch(principal, { query: "shared-skill" });
          assert.strictEqual(skills.skills.length, 1);
          const observed = yield* sql<{ readonly configured_directory: string }>`
            SELECT configured_directory FROM context_hub_skill_source_paths
            WHERE source_path = ${sharedPath}
          `;
          assert.deepStrictEqual(
            observed.map((row) => String(row.configured_directory)),
            [normalizeConfiguredPath(linkB)],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not attribute rawRoot rows to a child source and prunes stale history", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r12-root-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const dirB = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          const sharedPath = NodePath.join(d1, "shared", "SKILL.md");
          writeSkillFile(sharedPath, "---\nname: shared-skill\ndescription: d\n---\nbody");
          NodeFS.mkdirSync(NodePath.join(dirB, "child"), { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(sharedPath, NodePath.join(dirB, "child", "SKILL.md"));
          NodeFS.symlinkSync(d1, current);
          const sourceA: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          const sourceB: SkillSourceRoot = { layer: "role", rootDir: root, directory: dirB };
          const first = yield* service.refreshSkills(principal, [sourceA, sourceB]);
          assert.strictEqual(first.indexed, 2);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = ${root} WHERE skill_name = 'shared-skill'`;
          yield* sql`
            INSERT OR IGNORE INTO context_hub_skill_source_paths (
              source_layer, room_id, owner_instance_id, configured_root_dir, configured_directory, source_path
            ) VALUES (
              'role', ${roomA}, ${instanceA}, ${normalizeConfiguredPath(root)}, ${normalizeConfiguredPath(current)}, ${sharedPath}
            )
          `;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const refreshed = yield* service.refreshSkills(principal, [sourceA]);
          assert.strictEqual(refreshed.indexed, 0);
          const skills = yield* service.skillSearch(principal, { query: "shared-skill" });
          assert.strictEqual(skills.skills.length, 1);
          const historyRows = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory FROM context_hub_skill_sources
            WHERE source_layer = 'role' AND room_id = ${roomA} AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            historyRows.map((row) => String(row.physical_directory)),
            [NodeFS.realpathSync(d2), NodeFS.realpathSync(dirB)].toSorted(),
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves NULL sibling rows identically across refresh orders", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const runOrder = (order: "AB" | "BA", dropOtherObserved: boolean) =>
          Effect.gen(function* () {
            yield* sql`DELETE FROM context_hub_skills_index`;
            yield* sql`DELETE FROM context_hub_skill_sources`;
            yield* sql`DELETE FROM context_hub_skill_source_paths`;
            const root = NodeFS.realpathSync(
              NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r12-null-")),
            );
            return yield* Effect.ensuring(
              Effect.gen(function* () {
                const a = NodePath.join(root, "A");
                const b = NodePath.join(root, "B");
                const shared = NodePath.join(root, "shared", "SKILL.md");
                writeSkillFile(shared, "---\nname: shared-skill\ndescription: d\n---\nbody");
                NodeFS.mkdirSync(NodePath.join(a, "child"), { recursive: true });
                NodeFS.mkdirSync(NodePath.join(b, "child"), { recursive: true });
                NodeFS.symlinkSync(shared, NodePath.join(a, "child", "SKILL.md"));
                NodeFS.symlinkSync(shared, NodePath.join(b, "child", "SKILL.md"));
                const srcA: SkillSourceRoot = { layer: "role", rootDir: root, directory: a };
                const srcB: SkillSourceRoot = { layer: "role", rootDir: root, directory: b };
                const first = yield* service.refreshSkills(
                  principal,
                  order === "AB" ? [srcA, srcB] : [srcB, srcA],
                );
                yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'shared-skill'`;
                if (dropOtherObserved) {
                  yield* sql`
                    DELETE FROM context_hub_skill_source_paths
                    WHERE configured_directory = ${normalizeConfiguredPath(b)}
                  `;
                }
                NodeFS.unlinkSync(NodePath.join(a, "child", "SKILL.md"));
                const second = yield* service.refreshSkills(principal, [srcA]);
                const rows = yield* sql<{ readonly skill_name: string }>`
                  SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
                `;
                const observed = yield* sql<{ readonly configured_directory: string }>`
                  SELECT configured_directory FROM context_hub_skill_source_paths
                  WHERE source_path = ${shared}
                  ORDER BY configured_directory
                `;
                return {
                  firstIndexed: first.indexed,
                  indexed: second.indexed,
                  rows: rows.map((row) => String(row.skill_name)),
                  observed: observed.map((row) =>
                    NodePath.relative(root, String(row.configured_directory)),
                  ),
                };
              }),
              Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
            );
          });
        const ab = yield* runOrder("AB", false);
        const ba = yield* runOrder("BA", false);
        assert.deepStrictEqual(ab, ba);
        assert.deepStrictEqual(ab.rows, ["shared-skill"]);
        assert.deepStrictEqual(ab.observed.toSorted(), ["A", "B"]);
        const abTrimmed = yield* runOrder("AB", true);
        const baTrimmed = yield* runOrder("BA", true);
        assert.deepStrictEqual(abTrimmed, baTrimmed);
        assert.deepStrictEqual(abTrimmed.rows, ["shared-skill"]);
        assert.deepStrictEqual(abTrimmed.observed, ["A"]);
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes nested repoint history while retaining protected hidden rows", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r12-nested-")),
        );
        try {
          const current = NodePath.join(root, "current");
          const hidden = NodePath.join(root, "d1", "sub", ".hidden", "SKILL.md");
          writeSkillFile(hidden, "---\nname: legacy-hidden\ndescription: d\n---\nbody");
          NodeFS.symlinkSync(NodePath.join(root, "d1"), current);
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          yield* service.refreshSkills(principal, [source]);
          const r6Origin = JSON.stringify({
            sourceKey: `role\0${roomA}\0${instanceA}`,
            allowedRoot: root,
            directory: current,
            rootDir: root,
          });
          yield* insertRow(sql, "legacy-hidden", hidden, r6Origin);
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(NodePath.join(root, "d1", "sub"), current);
          yield* service.refreshSkills(principal, [source]);
          const rows = yield* sql<{ readonly skill_name: string }>`
            SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
          `;
          const history = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory FROM context_hub_skill_sources
            WHERE source_layer = 'role' AND room_id = ${roomA} AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            rows.map((row) => String(row.skill_name)),
            ["legacy-hidden"],
          );
          assert.deepStrictEqual(
            history.map((row) => String(row.physical_directory)),
            [NodeFS.realpathSync(NodePath.join(root, "d1", "sub"))],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("prunes ancestor history when a protected hidden row keeps its old origin", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r12-old-origin-")),
        );
        try {
          const current = NodePath.join(root, "current");
          const hidden = NodePath.join(root, "d1", "sub", ".hidden", "SKILL.md");
          writeSkillFile(hidden, "---\nname: hidden-current\ndescription: d\n---\nbody");
          NodeFS.symlinkSync(NodePath.join(root, "d1"), current);
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          yield* service.refreshSkills(principal, [source]);
          const origin = JSON.stringify({
            version: 2,
            sourceKey: `role\0${roomA}\0${instanceA}`,
            configuredRootDir: root,
            configuredDirectory: current,
            allowedRoot: root,
            directory: NodePath.join(root, "d1"),
            rootDir: root,
          });
          yield* insertRow(sql, "hidden-current", hidden, origin);
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(NodePath.join(root, "d1", "sub"), current);
          yield* service.refreshSkills(principal, [source]);
          const rows = yield* sql<{ readonly skill_name: string }>`
            SELECT skill_name FROM context_hub_skills_index ORDER BY skill_name
          `;
          const history = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory FROM context_hub_skill_sources
            WHERE source_layer = 'role' AND room_id = ${roomA} AND owner_instance_id = ${instanceA}
            ORDER BY physical_directory
          `;
          assert.deepStrictEqual(
            rows.map((row) => String(row.skill_name)),
            ["hidden-current"],
          );
          assert.deepStrictEqual(
            history.map((row) => String(row.physical_directory)),
            [NodeFS.realpathSync(NodePath.join(root, "d1", "sub"))],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});

describe("ContextHub R13 skill source cleanup regressions", () => {
  const writeSkillFile = (path: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  const skillContent = (name: string) => `---\nname: ${name}\ndescription: d\n---\nbody`;

  it.effect("preserves visible raw rows after a symlink-config repoint", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const run = (layout: { readonly oldDir: string; readonly subdir: string }) =>
          Effect.gen(function* () {
            yield* sql`DELETE FROM context_hub_skills_index`;
            yield* sql`DELETE FROM context_hub_skill_sources`;
            yield* sql`DELETE FROM context_hub_skill_source_paths`;
            const root = NodeFS.realpathSync(
              NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r13-raw-")),
            );
            return yield* Effect.ensuring(
              Effect.gen(function* () {
                const oldDir = NodePath.join(root, layout.oldDir);
                const d2 = NodePath.join(root, "d2");
                const link = NodePath.join(root, "linkA");
                writeSkillFile(
                  NodePath.join(oldDir, layout.subdir, "SKILL.md"),
                  skillContent("raw-visible"),
                );
                NodeFS.mkdirSync(d2, { recursive: true });
                NodeFS.symlinkSync(oldDir, link);
                const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: link };
                const first = yield* service.refreshSkills(principal, [source]);
                yield* sql`UPDATE context_hub_skills_index SET source_origin = ${oldDir} WHERE skill_name = 'raw-visible'`;
                NodeFS.unlinkSync(link);
                NodeFS.symlinkSync(d2, link);
                const second = yield* service.refreshSkills(principal, [source]);
                const rows = yield* sql<{
                  readonly skill_name: string;
                  readonly source_origin: string | null;
                }>`
                  SELECT skill_name, source_origin FROM context_hub_skills_index
                  WHERE skill_name = 'raw-visible'
                `;
                const history = yield* sql<{ readonly physical_directory: string }>`
                  SELECT physical_directory FROM context_hub_skill_sources
                  WHERE source_layer = 'role'
                    AND room_id = ${roomA}
                    AND owner_instance_id = ${instanceA}
                `;
                return {
                  first: first.indexed,
                  second: second.indexed,
                  rows: rows.map((row) => ({
                    name: String(row.skill_name),
                    origin:
                      row.source_origin === null
                        ? null
                        : NodePath.basename(String(row.source_origin)),
                  })),
                  history: history.map((row) =>
                    NodePath.relative(root, String(row.physical_directory)),
                  ),
                };
              }),
              Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
            );
          });
        for (const layout of [
          { oldDir: "dirA", subdir: "visible" },
          { oldDir: "d1", subdir: "shared" },
        ] as const) {
          const result = yield* run(layout);
          assert.strictEqual(result.first, 1);
          assert.strictEqual(result.second, 0);
          assert.deepStrictEqual(result.rows, [{ name: "raw-visible", origin: layout.oldDir }]);
          assert.deepStrictEqual(result.history, ["d2"]);
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves NULL rows under unregistered sibling paths after a repoint", () =>
    Effect.ensuring(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const service = yield* ContextHubService.ContextHubService;
        const principal = { roomId: roomA, instanceId: instanceA };
        yield* seedRoomWithMember(sql, { ...principal, threadId: threadA });
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-ctx-r13-null-")),
        );
        try {
          const d1 = NodePath.join(root, "d1");
          const d2 = NodePath.join(root, "d2");
          const dirB = NodePath.join(root, "B");
          const current = NodePath.join(root, "current");
          const siblingSkill = NodePath.join(dirB, "skill", "SKILL.md");
          writeSkillFile(siblingSkill, skillContent("b-legacy"));
          NodeFS.mkdirSync(NodePath.join(d1, "child"), { recursive: true });
          NodeFS.mkdirSync(d2, { recursive: true });
          NodeFS.symlinkSync(siblingSkill, NodePath.join(d1, "child", "SKILL.md"));
          NodeFS.symlinkSync(d1, current);
          const source: SkillSourceRoot = { layer: "role", rootDir: root, directory: current };
          const firstRefresh = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(firstRefresh.indexed, 1);
          yield* sql`UPDATE context_hub_skills_index SET source_origin = NULL WHERE skill_name = 'b-legacy'`;
          NodeFS.unlinkSync(current);
          NodeFS.symlinkSync(d2, current);
          const secondRefresh = yield* service.refreshSkills(principal, [source]);
          assert.strictEqual(secondRefresh.indexed, 0);
          const rows = yield* sql<{
            readonly skill_name: string;
            readonly source_origin: string | null;
          }>`
            SELECT skill_name, source_origin FROM context_hub_skills_index
            WHERE skill_name = 'b-legacy'
          `;
          const history = yield* sql<{ readonly physical_directory: string }>`
            SELECT physical_directory FROM context_hub_skill_sources
            WHERE source_layer = 'role'
              AND room_id = ${roomA}
              AND owner_instance_id = ${instanceA}
          `;
          assert.deepStrictEqual(
            rows.map((row) => ({
              name: String(row.skill_name),
              origin:
                row.source_origin === null ? null : NodePath.basename(String(row.source_origin)),
            })),
            [{ name: "b-legacy", origin: null }],
          );
          assert.strictEqual(
            (yield* service.skillSearch(principal, { query: "b-legacy" })).skills.length,
            1,
          );
          assert.deepStrictEqual(
            history.map((row) => NodePath.basename(String(row.physical_directory))),
            ["d2"],
          );
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
        }
      }),
      Effect.void,
    ).pipe(Effect.provide(layerTest)),
  );
});
