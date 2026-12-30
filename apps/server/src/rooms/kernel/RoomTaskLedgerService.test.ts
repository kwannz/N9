// 职责：覆盖房间任务账本内核（单调事件序、CAS 冲突、幂等重放、租约抢占与超时回收、Needs-you 决策流转、归档写保护、跨房间 ACL）与 MCP v2 全模式工具调用。
// 边界：在内存 SQLite + 完整迁移链路上驱动真实 RoomTaskLedgerService 与 RoomToolkit，不依赖外部模型或网络。
// 不变量：所有时钟推进使用 TestClock，无真实 sleep；所有断言检验落库状态与返回结构。
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  NonNegativeInt,
  PositiveInt,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
  RoomMemberInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@n9tools/contracts";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as RoomHandlers from "../../mcp/toolkits/rooms/handlers.ts";
import { RoomToolkit } from "../../mcp/toolkits/rooms/tools.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import * as RoomAccessPolicy from "../access/RoomAccessPolicy.ts";
import * as RoomService from "../RoomService.ts";
import * as RoomWriteLock from "../RoomWriteLock.ts";
import { saveTask } from "./roomTaskLedgerStore.ts";
import * as RoomTaskLedgerService from "./RoomTaskLedgerService.ts";

const NOW = "2026-12-29T12:00:00.000Z";

interface SeededRoom {
  readonly roomId: RoomId;
  readonly memberA: RoomMemberId;
  readonly memberB: RoomMemberId;
  readonly threadA: ThreadId;
  readonly threadB: ThreadId;
}

const seedRoomWithMembers = Effect.fn("test.seedRoomWithMembers")(function* (input: {
  readonly roomId: string;
  readonly orchestrationMode: "router" | "group_engine";
  readonly prefix: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const roomId = RoomId.make(input.roomId);
  const templateId = `tpl:${input.prefix}`;
  const memberA = RoomMemberId.make(`rmi:${input.prefix}-a`);
  const memberB = RoomMemberId.make(`rmi:${input.prefix}-b`);
  const threadA = ThreadId.make(`thread:${input.prefix}-a`);
  const threadB = ThreadId.make(`thread:${input.prefix}-b`);
  const projectId = `proj:${input.prefix}`;
  const orchestrationJson =
    input.orchestrationMode === "router"
      ? JSON.stringify({ mode: "router", replyPolicy: "mentions", handoffLimit: 4 })
      : JSON.stringify({
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: memberA,
          maxTurnsPerRound: 4,
        });

  yield* sql`
    INSERT OR IGNORE INTO bot_templates (
      template_id, name, name_key, head_version, created_at, updated_at
    ) VALUES (${templateId}, ${`Template ${input.prefix}`}, ${`template-${input.prefix}`}, 1, ${NOW}, ${NOW})
  `;
  yield* sql`
    INSERT OR IGNORE INTO bot_template_versions (
      template_id, version, spec_json, content_hash, created_at
    ) VALUES (
      ${templateId},
      1,
      ${JSON.stringify({
        name: `Bot ${input.prefix}`,
        persona: "Helpful teammate",
        defaultModel: { instanceId: "n9", model: "deepseek-chat" },
        runtimeModeLimit: "full-access",
        allowMcp: true,
        allowedTools: null,
      })},
      ${`digest-${input.prefix}`},
      ${NOW}
    )
  `;
  yield* sql`
    INSERT INTO rooms (
      room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
      runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
      paused, archived_at, project_binding, created_at, updated_at
    ) VALUES (
      ${roomId},
      ${`Room ${input.prefix}`},
      ${`thread:${input.prefix}-host`},
      'Owner',
      'mentions',
      4,
      'full-access',
      ${orchestrationJson},
      0,
      0,
      0,
      0,
      NULL,
      'project',
      ${NOW},
      ${NOW}
    )
  `;
  yield* sql`
    INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
    VALUES (${roomId}, ${projectId}, 'read-write', ${NOW}, 0)
  `;

  const baselineJson = JSON.stringify({
    name: `Bot ${input.prefix}`,
    persona: "Helpful teammate",
    defaultModel: { instanceId: "n9", model: "deepseek-chat" },
    runtimeModeLimit: "full-access",
    allowMcp: true,
    allowedTools: null,
  });

  for (const [memberId, displayName, threadId] of [
    [memberA, `Alpha-${input.prefix}`, threadA],
    [memberB, `Beta-${input.prefix}`, threadB],
  ] as const) {
    yield* sql`
      INSERT INTO room_member_instances (
        instance_id, room_id, template_id, pinned_version, status, display_name,
        baseline_json, overrides_json, folder_access_json, capabilities_json,
        current_thread_id, joined_at, created_at, updated_at
      ) VALUES (
        ${memberId},
        ${roomId},
        ${templateId},
        1,
        'active',
        ${displayName},
        ${baselineJson},
        '{}',
        '{"kind":"all_mounted"}',
        '["room.read_timeline","room.ask","room.tell"]',
        ${threadId},
        ${NOW},
        ${NOW},
        ${NOW}
      )
    `;
    yield* sql`
      INSERT INTO room_instance_threads (
        room_id, instance_id, project_id, binding_kind, binding_status, thread_id, created_at
      ) VALUES (
        ${roomId}, ${memberId}, ${projectId}, 'mounted', 'active', ${threadId}, ${NOW}
      )
    `;
  }

  return { roomId, memberA, memberB, threadA, threadB } satisfies SeededRoom;
});

const makeLedgerLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const writeLock = RoomWriteLock.layer;
  const ledger = RoomTaskLedgerService.layer.pipe(Layer.provide(Layer.merge(sqlite, writeLock)));
  return Layer.mergeAll(sqlite, writeLock, ledger);
};

const testMcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "room-ledger-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "room-ledger-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const unusedRoomServiceLayer = Layer.succeed(
  RoomService.RoomService,
  {} as RoomService.RoomService["Service"],
);

const makeMcpHarnessLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const writeLock = RoomWriteLock.layer;
  const ledger = RoomTaskLedgerService.layer.pipe(Layer.provide(Layer.merge(sqlite, writeLock)));
  const accessPolicy = RoomAccessPolicy.layer.pipe(Layer.provide(sqlite));
  const toolkit = McpHttpServer.toolkitRegistration(RoomToolkit, RoomHandlers.layer).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
    Layer.provide(unusedRoomServiceLayer),
    Layer.provide(ledger),
    Layer.provide(accessPolicy),
  );
  return Layer.mergeAll(sqlite, writeLock, ledger, accessPolicy, toolkit);
};

const threadScope = (
  threadId: ThreadId,
  roomAccess?: McpInvocationContext.McpRoomAccess,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("env:test"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  requestNamespace: `thread:${threadId}`,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  roomMember: roomAccess !== undefined,
  ...(roomAccess === undefined ? {} : { roomAccess }),
});

const parseMcpJson = (result: {
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}) => {
  const text = result.content.find((entry) => entry.type === "text")?.text ?? "";
  return JSON.parse(text) as Record<string, unknown>;
};

describe("RoomTaskLedgerService", () => {
  it.effect("serializes concurrent writes with strictly monotonic gap-free (room_id, seq)", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const room = yield* seedRoomWithMembers({
        roomId: "room:seq",
        orchestrationMode: "router",
        prefix: "seq",
      });
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

      const created = yield* Effect.all(
        Array.from({ length: 12 }, (_, index) =>
          ledger.createTask({
            roomId: room.roomId,
            title: TrimmedNonEmptyString.make(`Task ${index}`),
            doneMeans: TrimmedNonEmptyString.make(`Done ${index}`),
            ownerMemberId: index % 2 === 0 ? room.memberA : room.memberB,
          }),
        ),
        { concurrency: "unbounded" },
      );

      const seqs = created.map((entry) => entry.event.seq).toSorted((a, b) => a - b);
      assert.deepStrictEqual(
        seqs,
        Array.from({ length: 12 }, (_, index) => index + 1),
      );

      const listed = yield* ledger.listTasks({ roomId: room.roomId, includeEvents: true });
      assert.strictEqual(listed.latestSeq, 12);
      assert.strictEqual(listed.tasks.length, 12);
      assert.deepStrictEqual(
        listed.events?.map((event) => event.seq),
        Array.from({ length: 12 }, (_, index) => index + 1),
      );
    }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect(
    "enforces CAS expectedVersion and replays idempotency keys without advancing version or seq",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const room = yield* seedRoomWithMembers({
          roomId: "room:cas",
          orchestrationMode: "router",
          prefix: "cas",
        });
        const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

        const firstCreate = yield* ledger.createTask({
          roomId: room.roomId,
          title: TrimmedNonEmptyString.make("Build kernel"),
          doneMeans: TrimmedNonEmptyString.make("All tests green"),
          idempotencyKey: TrimmedNonEmptyString.make("idem-create-1"),
        });
        assert.isFalse(firstCreate.replayed);
        assert.strictEqual(firstCreate.task.version, 1);
        assert.strictEqual(firstCreate.event.seq, 1);

        // Idempotent replay returns exact first result without creating a second task or event.
        const replayedCreate = yield* ledger.createTask({
          roomId: room.roomId,
          title: TrimmedNonEmptyString.make("Build kernel"),
          doneMeans: TrimmedNonEmptyString.make("All tests green"),
          idempotencyKey: TrimmedNonEmptyString.make("idem-create-1"),
        });
        assert.isTrue(replayedCreate.replayed);
        assert.strictEqual(replayedCreate.task.taskId, firstCreate.task.taskId);
        assert.strictEqual(replayedCreate.event.eventId, firstCreate.event.eventId);
        assert.strictEqual(replayedCreate.event.seq, 1);

        // Valid update bumps version 1 -> 2, seq -> 2.
        const updated = yield* ledger.updateTask({
          roomId: room.roomId,
          taskId: firstCreate.task.taskId,
          expectedVersion: PositiveInt.make(1),
          status: "working",
          deliverableSummary: "Initial reducer committed",
          idempotencyKey: TrimmedNonEmptyString.make("idem-update-1"),
        });
        assert.isFalse(updated.replayed);
        assert.strictEqual(updated.task.version, 2);
        assert.strictEqual(updated.event.seq, 2);

        // Stale CAS update without matching idempotency key fails with VERSION_CONFLICT.
        const conflict = yield* ledger
          .updateTask({
            roomId: room.roomId,
            taskId: firstCreate.task.taskId,
            expectedVersion: PositiveInt.make(1),
            status: "blocked",
            blockerReason: "Stale write",
          })
          .pipe(Effect.flip);
        assert.strictEqual(conflict.code, "VERSION_CONFLICT");
        assert.strictEqual(conflict.currentVersion, 2);
        assert.include(conflict.howToFix ?? "", "expectedVersion=2");

        // Replaying idem-update-1 with the exact original payload STILL replays cleanly even though version is now 2.
        const replayedUpdate = yield* ledger.updateTask({
          roomId: room.roomId,
          taskId: firstCreate.task.taskId,
          expectedVersion: PositiveInt.make(1),
          status: "working",
          deliverableSummary: "Initial reducer committed",
          idempotencyKey: TrimmedNonEmptyString.make("idem-update-1"),
        });
        assert.isTrue(replayedUpdate.replayed);
        assert.strictEqual(replayedUpdate.task.version, 2);
        assert.strictEqual(replayedUpdate.event.seq, 2);

        // P1-4: reusing idem-update-1 with a modified payload is rejected with INVALID_REQUEST + howToFix.
        const mutatedReplay = yield* ledger
          .updateTask({
            roomId: room.roomId,
            taskId: firstCreate.task.taskId,
            expectedVersion: PositiveInt.make(1),
            status: "done",
            deliverableSummary: "Tampered payload",
            idempotencyKey: TrimmedNonEmptyString.make("idem-update-1"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(mutatedReplay.code, "INVALID_REQUEST");
        assert.isDefined(mutatedReplay.howToFix);

        // P1-4: reusing idem-create-1 with a different title is also rejected.
        const mutatedCreateReplay = yield* ledger
          .createTask({
            roomId: room.roomId,
            title: TrimmedNonEmptyString.make("Different title"),
            doneMeans: TrimmedNonEmptyString.make("All tests green"),
            idempotencyKey: TrimmedNonEmptyString.make("idem-create-1"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(mutatedCreateReplay.code, "INVALID_REQUEST");
        assert.isDefined(mutatedCreateReplay.howToFix);

        // Reusing an existing idempotency key for a different operation fails cleanly.
        const wrongKind = yield* ledger
          .claimTask({
            roomId: room.roomId,
            taskId: firstCreate.task.taskId,
            expectedVersion: PositiveInt.make(2),
            memberId: room.memberA,
            idempotencyKey: TrimmedNonEmptyString.make("idem-update-1"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(wrongKind.code, "INVALID_REQUEST");
        assert.isDefined(wrongKind.howToFix);
      }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect(
    "handles lease claims, active lease contention, renewal, and expired lease reclaim",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const room = yield* seedRoomWithMembers({
          roomId: "room:lease",
          orchestrationMode: "router",
          prefix: "lease",
        });
        const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

        const created = yield* ledger.createTask({
          roomId: room.roomId,
          title: TrimmedNonEmptyString.make("Run verification"),
          doneMeans: TrimmedNonEmptyString.make("Zero failures"),
        });

        // Member A claims for 300 seconds.
        const claimedA = yield* ledger.claimTask({
          roomId: room.roomId,
          taskId: created.task.taskId,
          expectedVersion: PositiveInt.make(1),
          memberId: room.memberA,
          leaseSeconds: 300,
        });
        assert.strictEqual(claimedA.task.leaseOwner, room.memberA);
        assert.strictEqual(claimedA.task.ownerMemberId, room.memberA);
        assert.strictEqual(claimedA.task.status, "working");
        assert.strictEqual(claimedA.task.version, 2);

        // Member B cannot steal an active lease.
        const stolen = yield* ledger
          .claimTask({
            roomId: room.roomId,
            taskId: created.task.taskId,
            expectedVersion: PositiveInt.make(2),
            memberId: room.memberB,
            leaseSeconds: 300,
          })
          .pipe(Effect.flip);
        assert.strictEqual(stolen.code, "LEASE_HELD");
        assert.strictEqual(stolen.leaseOwner, room.memberA);
        assert.strictEqual(stolen.leaseExpiresAt, claimedA.task.leaseExpiresAt);
        assert.isDefined(stolen.howToFix);

        // Member A can renew its own lease before expiry.
        yield* TestClock.adjust(Duration.seconds(120));
        const renewedA = yield* ledger.claimTask({
          roomId: room.roomId,
          taskId: created.task.taskId,
          expectedVersion: PositiveInt.make(2),
          memberId: room.memberA,
          leaseSeconds: 300,
        });
        assert.strictEqual(renewedA.task.version, 3);
        assert.strictEqual(renewedA.event.payload.renewed, true);

        // After lease expires, Member B can reclaim it and an audit event records previousLeaseOwner.
        yield* TestClock.adjust(Duration.seconds(301));
        const reclaimedB = yield* ledger.claimTask({
          roomId: room.roomId,
          taskId: created.task.taskId,
          expectedVersion: PositiveInt.make(3),
          memberId: room.memberB,
          leaseSeconds: 600,
        });
        assert.strictEqual(reclaimedB.task.leaseOwner, room.memberB);
        assert.strictEqual(reclaimedB.task.ownerMemberId, room.memberB);
        assert.strictEqual(reclaimedB.task.version, 4);
        assert.strictEqual(reclaimedB.event.payload.reclaimedExpiredLease, true);
        assert.strictEqual(reclaimedB.event.payload.previousLeaseOwner, room.memberA);
      }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect(
    "runs Needs-you decision lifecycle atomically with linked task status transitions",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const room = yield* seedRoomWithMembers({
          roomId: "room:decision",
          orchestrationMode: "router",
          prefix: "dec",
        });
        const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

        const taskRes = yield* ledger.createTask({
          roomId: room.roomId,
          title: TrimmedNonEmptyString.make("Choose migration strategy"),
          doneMeans: TrimmedNonEmptyString.make("Decision recorded and implemented"),
          status: "working",
          ownerMemberId: room.memberA,
        });

        // Asking a decision atomically moves linked task to waiting_owner.
        const decisionRes = yield* ledger.createDecision({
          roomId: room.roomId,
          taskId: taskRes.task.taskId,
          askerMemberId: room.memberA,
          question: TrimmedNonEmptyString.make("Should we keep strict CAS?"),
          options: [
            TrimmedNonEmptyString.make("Yes, enforce expectedVersion"),
            TrimmedNonEmptyString.make("No, overwrite"),
          ],
          recommendedIndex: NonNegativeInt.make(0),
          idempotencyKey: TrimmedNonEmptyString.make("dec-ask-1"),
        });
        assert.strictEqual(decisionRes.decision.status, "open");
        assert.strictEqual(decisionRes.task?.status, "waiting_owner");
        assert.strictEqual(decisionRes.task?.version, 2);

        // Answering moves decision -> answered and linked task waiting_owner -> working.
        const answered = yield* ledger.answerDecision({
          roomId: room.roomId,
          decisionId: decisionRes.decision.decisionId,
          selectedOptionIndex: NonNegativeInt.make(0),
          answerText: "Yes, enforce expectedVersion on every mutation.",
          idempotencyKey: TrimmedNonEmptyString.make("dec-ans-1"),
        });
        assert.strictEqual(answered.decision.status, "answered");
        assert.strictEqual(answered.decision.selectedOptionIndex, 0);
        assert.strictEqual(
          answered.decision.answerText,
          "Yes, enforce expectedVersion on every mutation.",
        );
        assert.strictEqual(answered.task?.status, "working");
        assert.strictEqual(answered.task?.version, 3);

        // Replaying with the exact original payload returns the original answer cleanly.
        const replayedAnswer = yield* ledger.answerDecision({
          roomId: room.roomId,
          decisionId: decisionRes.decision.decisionId,
          selectedOptionIndex: NonNegativeInt.make(0),
          answerText: "Yes, enforce expectedVersion on every mutation.",
          idempotencyKey: TrimmedNonEmptyString.make("dec-ans-1"),
        });
        assert.isTrue(replayedAnswer.replayed);
        assert.strictEqual(replayedAnswer.event.eventId, answered.event.eventId);

        // P1-4: answering with different payload or out-of-range option reusing dec-ans-1 is rejected.
        const tamperedAnswer = yield* ledger
          .answerDecision({
            roomId: room.roomId,
            decisionId: decisionRes.decision.decisionId,
            selectedOptionIndex: NonNegativeInt.make(1),
            answerText: "Different answer",
            idempotencyKey: TrimmedNonEmptyString.make("dec-ans-1"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(tamperedAnswer.code, "INVALID_REQUEST");
        assert.isDefined(tamperedAnswer.howToFix);

        const invalidOptionReplay = yield* ledger
          .answerDecision({
            roomId: room.roomId,
            decisionId: decisionRes.decision.decisionId,
            selectedOptionIndex: NonNegativeInt.make(99),
            idempotencyKey: TrimmedNonEmptyString.make("dec-ans-1"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(invalidOptionReplay.code, "INVALID_REQUEST");
        assert.isDefined(invalidOptionReplay.howToFix);

        // Answering again without the same idempotencyKey fails with DECISION_ALREADY_CLOSED.
        const doubleAnswer = yield* ledger
          .answerDecision({
            roomId: room.roomId,
            decisionId: decisionRes.decision.decisionId,
            selectedOptionIndex: NonNegativeInt.make(1),
          })
          .pipe(Effect.flip);
        assert.strictEqual(doubleAnswer.code, "DECISION_ALREADY_CLOSED");
        assert.isDefined(doubleAnswer.howToFix);
      }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect(
    "blocks writes on archived rooms while permitting read-only list and snapshot queries",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const room = yield* seedRoomWithMembers({
          roomId: "room:archived",
          orchestrationMode: "router",
          prefix: "arch",
        });
        const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

        const taskRes = yield* ledger.createTask({
          roomId: room.roomId,
          title: TrimmedNonEmptyString.make("Before archive"),
          doneMeans: TrimmedNonEmptyString.make("Recorded"),
        });
        const decRes = yield* ledger.createDecision({
          roomId: room.roomId,
          taskId: taskRes.task.taskId,
          question: TrimmedNonEmptyString.make("Proceed?"),
        });

        yield* sql`UPDATE rooms SET archived_at = ${NOW} WHERE room_id = ${room.roomId}`;

        // Reads remain permitted.
        const listedTasks = yield* ledger.listTasks({ roomId: room.roomId });
        assert.strictEqual(listedTasks.tasks.length, 1);
        const listedDecisions = yield* ledger.listDecisions({ roomId: room.roomId });
        assert.strictEqual(listedDecisions.decisions.length, 1);
        const snapshot = yield* ledger.getSnapshot(room.roomId);
        assert.strictEqual(snapshot.tasks.length, 1);

        // Every write is rejected with ROOM_ARCHIVED.
        const failures = yield* Effect.all([
          ledger
            .createTask({
              roomId: room.roomId,
              title: TrimmedNonEmptyString.make("Blocked"),
              doneMeans: TrimmedNonEmptyString.make("No"),
            })
            .pipe(Effect.flip),
          ledger
            .updateTask({
              roomId: room.roomId,
              taskId: taskRes.task.taskId,
              expectedVersion: PositiveInt.make(2),
              status: "done",
            })
            .pipe(Effect.flip),
          ledger
            .claimTask({
              roomId: room.roomId,
              taskId: taskRes.task.taskId,
              expectedVersion: PositiveInt.make(2),
              memberId: room.memberA,
            })
            .pipe(Effect.flip),
          ledger
            .createDecision({
              roomId: room.roomId,
              question: TrimmedNonEmptyString.make("Still blocked?"),
            })
            .pipe(Effect.flip),
          ledger
            .answerDecision({
              roomId: room.roomId,
              decisionId: decRes.decision.decisionId,
              answerText: "Yes",
            })
            .pipe(Effect.flip),
        ]);
        for (const failure of failures) {
          assert.strictEqual(failure.code, "ROOM_ARCHIVED");
          assert.isDefined(failure.howToFix);
        }
      }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect("enforces strict cross-room ACL isolation for members, tasks, and decisions", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const roomA = yield* seedRoomWithMembers({
        roomId: "room:acl-a",
        orchestrationMode: "router",
        prefix: "acla",
      });
      const roomB = yield* seedRoomWithMembers({
        roomId: "room:acl-b",
        orchestrationMode: "router",
        prefix: "aclb",
      });
      const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

      const taskA = yield* ledger.createTask({
        roomId: roomA.roomId,
        title: TrimmedNonEmptyString.make("Room A secret task"),
        doneMeans: TrimmedNonEmptyString.make("Stays in A"),
        ownerMemberId: roomA.memberA,
      });
      const decA = yield* ledger.createDecision({
        roomId: roomA.roomId,
        taskId: taskA.task.taskId,
        askerMemberId: roomA.memberA,
        question: TrimmedNonEmptyString.make("Room A decision?"),
      });

      const forbiddenCalls = yield* Effect.all([
        // Foreign ownerMemberId
        ledger
          .createTask({
            roomId: roomA.roomId,
            title: TrimmedNonEmptyString.make("Foreign owner"),
            doneMeans: TrimmedNonEmptyString.make("Denied"),
            ownerMemberId: roomB.memberA,
          })
          .pipe(Effect.flip),
        // Foreign askerMemberId
        ledger
          .createDecision({
            roomId: roomA.roomId,
            askerMemberId: roomB.memberA,
            question: TrimmedNonEmptyString.make("Foreign asker?"),
          })
          .pipe(Effect.flip),
        // Cross-room task update
        ledger
          .updateTask({
            roomId: roomB.roomId,
            taskId: taskA.task.taskId,
            expectedVersion: PositiveInt.make(2),
            status: "canceled",
          })
          .pipe(Effect.flip),
        // Cross-room task claim
        ledger
          .claimTask({
            roomId: roomB.roomId,
            taskId: taskA.task.taskId,
            expectedVersion: PositiveInt.make(2),
            memberId: roomB.memberA,
          })
          .pipe(Effect.flip),
        // Cross-room decision link to Room A task
        ledger
          .createDecision({
            roomId: roomB.roomId,
            taskId: taskA.task.taskId,
            question: TrimmedNonEmptyString.make("Hijack task A?"),
          })
          .pipe(Effect.flip),
        // Cross-room decision answer
        ledger
          .answerDecision({
            roomId: roomB.roomId,
            decisionId: decA.decision.decisionId,
            answerText: "Hijacked",
          })
          .pipe(Effect.flip),
        // Cross-room decision list filter by foreign taskId
        ledger
          .listDecisions({
            roomId: roomB.roomId,
            taskId: taskA.task.taskId,
          })
          .pipe(Effect.flip),
      ]);

      for (const error of forbiddenCalls) {
        assert.strictEqual(error.code, "FORBIDDEN");
      }
    }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect(
    "exposes all 6 MCP v2 tools in both router and group_engine modes with session ACL and howToFix hints",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const routerRoom = yield* seedRoomWithMembers({
          roomId: "room:mcp-router",
          orchestrationMode: "router",
          prefix: "mcpr",
        });
        const groupRoom = yield* seedRoomWithMembers({
          roomId: "room:mcp-group",
          orchestrationMode: "group_engine",
          prefix: "mcpg",
        });
        const mcp = yield* McpServer.McpServer;

        const callTool = (
          name: string,
          args: Record<string, unknown>,
          threadId: ThreadId,
          roomId: RoomId,
          memberId: RoomMemberId,
        ) =>
          mcp.callTool({ name, arguments: args }).pipe(
            Effect.provideService(
              McpInvocationContext.McpInvocationContext,
              threadScope(threadId, {
                roomId,
                instanceId: RoomMemberInstanceId.make(memberId),
                allowedFolders: [],
                isScratchZeroFolder: false,
                boundProjectId: "proj:test" as never,
                allowMcp: true,
              }),
            ),
            Effect.provideService(McpSchema.McpServerClient, testMcpClient),
          );

        // Verify all 6 tools succeed in BOTH router and group_engine rooms.
        for (const room of [routerRoom, groupRoom]) {
          const created = yield* callTool(
            "n9_room_task_create",
            { title: "Deliver phase 2A", doneMeans: "All gates green" },
            room.threadA,
            room.roomId,
            room.memberA,
          );
          assert.isFalse(created.isError, JSON.stringify(created.content));
          const createdBody = parseMcpJson(created);
          const taskId = (createdBody.task as { readonly taskId: string }).taskId;

          const claimed = yield* callTool(
            "n9_room_task_claim",
            { taskId, expectedVersion: 1, leaseSeconds: 300 },
            room.threadA,
            room.roomId,
            room.memberA,
          );
          assert.isFalse(claimed.isError);
          const claimedBody = parseMcpJson(claimed);
          assert.strictEqual(
            (claimedBody.task as { readonly leaseOwner: string }).leaseOwner,
            room.memberA,
          );

          const updated = yield* callTool(
            "n9_room_task_update",
            { taskId, expectedVersion: 2, deliverableSummary: "Draft ready" },
            room.threadA,
            room.roomId,
            room.memberA,
          );
          assert.isFalse(updated.isError);

          const asked = yield* callTool(
            "n9_room_decision_ask",
            {
              taskId,
              question: "Approve rollout?",
              options: ["Yes", "Defer"],
              recommendedIndex: 0,
            },
            room.threadA,
            room.roomId,
            room.memberA,
          );
          assert.isFalse(asked.isError);
          const askedBody = parseMcpJson(asked);
          assert.strictEqual(
            (askedBody.decision as { readonly askerMemberId: string }).askerMemberId,
            room.memberA,
          );
          assert.strictEqual(
            (askedBody.task as { readonly status: string }).status,
            "waiting_owner",
          );

          const listedTasks = yield* callTool(
            "n9_room_task_list",
            { includeEvents: true },
            room.threadB,
            room.roomId,
            room.memberB,
          );
          assert.isFalse(listedTasks.isError);
          assert.strictEqual((parseMcpJson(listedTasks).tasks as Array<unknown>).length, 1);

          const listedDecisions = yield* callTool(
            "n9_room_decision_list",
            { statuses: ["open"] },
            room.threadB,
            room.roomId,
            room.memberB,
          );
          assert.isFalse(listedDecisions.isError);
          assert.strictEqual((parseMcpJson(listedDecisions).decisions as Array<unknown>).length, 1);
        }

        // Cross-room ACL: groupRoom member trying to pass routerRoom's roomId gets FORBIDDEN + howToFix.
        const crossRoom = yield* callTool(
          "n9_room_task_list",
          { roomId: routerRoom.roomId },
          groupRoom.threadA,
          groupRoom.roomId,
          groupRoom.memberA,
        );
        assert.isTrue(crossRoom.isError);
        const crossBody = parseMcpJson(crossRoom);
        assert.strictEqual(crossBody.code, "FORBIDDEN");
        assert.isString(crossBody.howToFix);

        // Validation / CAS errors return structured howToFix without crashing.
        const badOptions = yield* callTool(
          "n9_room_decision_ask",
          { question: "Invalid rec?", options: ["Only one"], recommendedIndex: 5 },
          groupRoom.threadA,
          groupRoom.roomId,
          groupRoom.memberA,
        );
        assert.isTrue(badOptions.isError);
        const badBody = parseMcpJson(badOptions);
        assert.strictEqual(badBody.code, "INVALID_REQUEST");
        assert.isString(badBody.howToFix);

        const groupTasks = parseMcpJson(
          yield* callTool(
            "n9_room_task_list",
            {},
            groupRoom.threadA,
            groupRoom.roomId,
            groupRoom.memberA,
          ),
        ).tasks as ReadonlyArray<{ readonly taskId: string }>;
        const casFailure = yield* callTool(
          "n9_room_task_update",
          { taskId: groupTasks[0]!.taskId, expectedVersion: 1, status: "done" },
          groupRoom.threadA,
          groupRoom.roomId,
          groupRoom.memberA,
        );
        assert.isTrue(casFailure.isError);
        const casBody = parseMcpJson(casFailure);
        assert.strictEqual(casBody.code, "VERSION_CONFLICT");
        assert.isString(casBody.howToFix);
        assert.isNumber(casBody.currentVersion);

        // Removed (tombstoned) member is denied live on subsequent MCP calls.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE room_member_instances
          SET status = 'removed', removed_at = ${NOW}
          WHERE instance_id = ${groupRoom.memberB}
        `;
        const tombstonedCall = yield* callTool(
          "n9_room_task_list",
          {},
          groupRoom.threadB,
          groupRoom.roomId,
          groupRoom.memberB,
        );
        assert.isTrue(tombstonedCall.isError);

        // P2-2: eventsLimit > 500 is rejected via MCP with structured howToFix.
        const overLimit = yield* callTool(
          "n9_room_task_list",
          { includeEvents: true, eventsLimit: 501 },
          groupRoom.threadA,
          groupRoom.roomId,
          groupRoom.memberA,
        );
        assert.isTrue(overLimit.isError);
        const overLimitBody = parseMcpJson(overLimit);
        assert.strictEqual(overLimitBody.code, "INVALID_REQUEST");
        assert.isString(overLimitBody.howToFix);
      }).pipe(Effect.provide(makeMcpHarnessLayer())),
  );

  it.effect(
    "keeps task in waiting_owner until all open decisions are answered and auto-cancels open decisions on terminal task status (P1-3, P2-3)",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const room = yield* seedRoomWithMembers({
          roomId: "room:multi-dec",
          orchestrationMode: "router",
          prefix: "mdec",
        });
        const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

        const created = yield* ledger.createTask({
          roomId: room.roomId,
          title: TrimmedNonEmptyString.make("Multi-decision task"),
          doneMeans: TrimmedNonEmptyString.make("Both questions resolved"),
          status: "working",
          ownerMemberId: room.memberA,
        });
        assert.strictEqual(created.task.version, 1);

        // First decision moves task working -> waiting_owner and bumps version 1 -> 2.
        const dec1 = yield* ledger.createDecision({
          roomId: room.roomId,
          taskId: created.task.taskId,
          askerMemberId: room.memberA,
          question: TrimmedNonEmptyString.make("Question 1?"),
          options: [TrimmedNonEmptyString.make("A"), TrimmedNonEmptyString.make("B")],
          recommendedIndex: NonNegativeInt.make(0),
        });
        assert.strictEqual(dec1.task?.status, "waiting_owner");
        assert.strictEqual(dec1.task?.version, 2);

        // P2-3: second decision on already waiting_owner task does NOT bump version needlessly.
        const dec2 = yield* ledger.createDecision({
          roomId: room.roomId,
          taskId: created.task.taskId,
          askerMemberId: room.memberA,
          question: TrimmedNonEmptyString.make("Question 2?"),
          options: [TrimmedNonEmptyString.make("X"), TrimmedNonEmptyString.make("Y")],
        });
        assert.strictEqual(dec2.task?.status, "waiting_owner");
        assert.strictEqual(dec2.task?.version, 2);

        // P1-3: answering dec1 while dec2 is still open MUST keep task in waiting_owner.
        const ans1 = yield* ledger.answerDecision({
          roomId: room.roomId,
          decisionId: dec1.decision.decisionId,
          selectedOptionIndex: NonNegativeInt.make(0),
        });
        assert.strictEqual(ans1.decision.status, "answered");
        assert.strictEqual(ans1.task?.status, "waiting_owner");
        assert.strictEqual(ans1.task?.version, 2);

        // Answering the final open decision dec2 transitions task waiting_owner -> working.
        const ans2 = yield* ledger.answerDecision({
          roomId: room.roomId,
          decisionId: dec2.decision.decisionId,
          selectedOptionIndex: NonNegativeInt.make(1),
        });
        assert.strictEqual(ans2.decision.status, "answered");
        assert.strictEqual(ans2.task?.status, "working");
        assert.strictEqual(ans2.task?.version, 3);

        // P2-3: creating another open decision then moving the task to terminal auto-cancels it.
        const dec3 = yield* ledger.createDecision({
          roomId: room.roomId,
          taskId: created.task.taskId,
          askerMemberId: room.memberA,
          question: TrimmedNonEmptyString.make("Question 3 before cancel?"),
        });
        assert.strictEqual(dec3.task?.status, "waiting_owner");
        assert.strictEqual(dec3.task?.version, 4);

        const canceledTask = yield* ledger.updateTask({
          roomId: room.roomId,
          taskId: created.task.taskId,
          expectedVersion: PositiveInt.make(4),
          status: "canceled",
        });
        assert.strictEqual(canceledTask.task.status, "canceled");
        assert.deepStrictEqual(canceledTask.event.payload.canceledDecisionIds, [
          dec3.decision.decisionId,
        ]);

        const dec3After = yield* ledger.listDecisions({
          roomId: room.roomId,
          taskId: created.task.taskId,
          statuses: ["canceled"],
        });
        assert.strictEqual(dec3After.decisions.length, 1);
        assert.strictEqual(dec3After.decisions[0]?.decisionId, dec3.decision.decisionId);

        const answerCanceled = yield* ledger
          .answerDecision({
            roomId: room.roomId,
            decisionId: dec3.decision.decisionId,
            answerText: "Too late",
          })
          .pipe(Effect.flip);
        assert.strictEqual(answerCanceled.code, "DECISION_ALREADY_CLOSED");
      }).pipe(Effect.provide(makeLedgerLayer())),
  );

  it.effect(
    "rejects cross-member/cross-room idempotency reuse, enforces bot lease protection on updateTask, bounds eventsLimit, allows historical removed member filter, and checks SQL version CAS (P1-4, P2-1, P2-2, P3-2, P3-3)",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const roomA = yield* seedRoomWithMembers({
          roomId: "room:hardening-a",
          orchestrationMode: "router",
          prefix: "hrda",
        });
        const roomB = yield* seedRoomWithMembers({
          roomId: "room:hardening-b",
          orchestrationMode: "router",
          prefix: "hrdb",
        });
        const ledger = yield* RoomTaskLedgerService.RoomTaskLedgerService;

        const botActorA = {
          kind: "bot" as const,
          memberId: roomA.memberA,
          instanceId: RoomMemberInstanceId.make(roomA.memberA),
          name: TrimmedNonEmptyString.make("Alpha-hrda"),
        };
        const botActorB = {
          kind: "bot" as const,
          memberId: roomA.memberB,
          instanceId: RoomMemberInstanceId.make(roomA.memberB),
          name: TrimmedNonEmptyString.make("Beta-hrda"),
        };

        const task = yield* ledger.createTask(
          {
            roomId: roomA.roomId,
            title: TrimmedNonEmptyString.make("Leased task"),
            doneMeans: TrimmedNonEmptyString.make("Protected"),
          },
          botActorA,
        );

        // Member A claims with idempotencyKey.
        const claimA = yield* ledger.claimTask(
          {
            roomId: roomA.roomId,
            taskId: task.task.taskId,
            expectedVersion: PositiveInt.make(1),
            memberId: roomA.memberA,
            leaseSeconds: 300,
            idempotencyKey: TrimmedNonEmptyString.make("claim-k1"),
          },
          botActorA,
        );
        assert.isFalse(claimA.replayed);

        // Exact retry by Member A replays cleanly.
        const claimAReplay = yield* ledger.claimTask(
          {
            roomId: roomA.roomId,
            taskId: task.task.taskId,
            expectedVersion: PositiveInt.make(1),
            memberId: roomA.memberA,
            leaseSeconds: 300,
            idempotencyKey: TrimmedNonEmptyString.make("claim-k1"),
          },
          botActorA,
        );
        assert.isTrue(claimAReplay.replayed);

        // P1-4: Member B reusing claim-k1 is rejected with INVALID_REQUEST + howToFix (not dirty replay).
        const crossMemberReplay = yield* ledger
          .claimTask(
            {
              roomId: roomA.roomId,
              taskId: task.task.taskId,
              expectedVersion: PositiveInt.make(1),
              memberId: roomA.memberB,
              leaseSeconds: 300,
              idempotencyKey: TrimmedNonEmptyString.make("claim-k1"),
            },
            botActorB,
          )
          .pipe(Effect.flip);
        assert.strictEqual(crossMemberReplay.code, "INVALID_REQUEST");
        assert.isDefined(crossMemberReplay.howToFix);

        // P1-4: foreign member from Room B reusing claim-k1 is rejected with FORBIDDEN BEFORE replay.
        const foreignMemberReplay = yield* ledger
          .claimTask({
            roomId: roomA.roomId,
            taskId: task.task.taskId,
            expectedVersion: PositiveInt.make(1),
            memberId: roomB.memberA,
            leaseSeconds: 300,
            idempotencyKey: TrimmedNonEmptyString.make("claim-k1"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(foreignMemberReplay.code, "FORBIDDEN");

        // P1-4: createDecision with different payload/task reusing idempotencyKey is rejected.
        const decFirst = yield* ledger.createDecision(
          {
            roomId: roomA.roomId,
            taskId: task.task.taskId,
            askerMemberId: roomA.memberA,
            question: TrimmedNonEmptyString.make("Original question?"),
            idempotencyKey: TrimmedNonEmptyString.make("dec-k1"),
          },
          botActorA,
        );
        assert.isFalse(decFirst.replayed);
        const decTampered = yield* ledger
          .createDecision(
            {
              roomId: roomA.roomId,
              taskId: null,
              askerMemberId: roomA.memberA,
              question: TrimmedNonEmptyString.make("Different question?"),
              idempotencyKey: TrimmedNonEmptyString.make("dec-k1"),
            },
            botActorA,
          )
          .pipe(Effect.flip);
        assert.strictEqual(decTampered.code, "INVALID_REQUEST");
        assert.isDefined(decTampered.howToFix);

        // P2-1: Bot B cannot releaseLease, hijack owner, or change status while Bot A holds active lease.
        for (const forbiddenPatch of [
          { releaseLease: true },
          { status: "canceled" as const },
          { ownerMemberId: roomA.memberB },
        ]) {
          const leaseDenied = yield* ledger
            .updateTask(
              {
                roomId: roomA.roomId,
                taskId: task.task.taskId,
                expectedVersion: PositiveInt.make(3),
                ...forbiddenPatch,
              },
              botActorB,
            )
            .pipe(Effect.flip);
          assert.strictEqual(leaseDenied.code, "LEASE_HELD");
          assert.strictEqual(leaseDenied.leaseOwner, roomA.memberA);
          assert.isDefined(leaseDenied.howToFix);
        }

        // P2-1: Human owner can override an active bot lease.
        const humanOverride = yield* ledger.updateTask({
          roomId: roomA.roomId,
          taskId: task.task.taskId,
          expectedVersion: PositiveInt.make(3),
          deliverableSummary: "Owner stepped in",
          releaseLease: true,
        });
        assert.strictEqual(humanOverride.task.leaseOwner, null);
        assert.strictEqual(humanOverride.task.version, 4);

        // P2-2: eventsLimit > 500 fails with INVALID_REQUEST + howToFix.
        const badLimit = yield* ledger
          .listTasks({
            roomId: roomA.roomId,
            includeEvents: true,
            eventsLimit: 501,
          })
          .pipe(Effect.flip);
        assert.strictEqual(badLimit.code, "INVALID_REQUEST");
        assert.isDefined(badLimit.howToFix);

        // P3-2: removing Member A still lets listTasks filter historical tasks owned by Member A,
        // while rejecting Room B's foreign member.
        yield* sql`
          UPDATE room_member_instances
          SET status = 'removed', removed_at = ${NOW}
          WHERE instance_id = ${roomA.memberA}
        `;
        const historicalList = yield* ledger.listTasks({
          roomId: roomA.roomId,
          ownerMemberId: roomA.memberA,
        });
        assert.strictEqual(historicalList.tasks.length, 1);
        assert.strictEqual(historicalList.tasks[0]?.taskId, task.task.taskId);

        const foreignFilter = yield* ledger
          .listTasks({
            roomId: roomA.roomId,
            ownerMemberId: roomB.memberA,
          })
          .pipe(Effect.flip);
        assert.strictEqual(foreignFilter.code, "FORBIDDEN");

        // P3-3: SQL-level saveTask CAS rejects stale expectedVersion directly.
        const sqlCasConflict = yield* saveTask(sql, humanOverride.task, 1).pipe(Effect.flip);
        assert.strictEqual(sqlCasConflict.code, "VERSION_CONFLICT");
        assert.strictEqual(sqlCasConflict.currentVersion, 4);
      }).pipe(Effect.provide(makeLedgerLayer())),
  );
});
