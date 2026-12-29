// 职责：验证 F008 房间时间线索引的建表、回填、触发器与幂等性，以及游标/因果序/提议成员规则的属性。
// 边界：只使用真实主迁移 + F008；属性测试覆盖纯规则，SQL 行为用内存 SQLite 集成验证。
// 不变量：同一消息在一个房间只有一行；触发器回填与显式回填得到相同结果；游标严格大于。
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  roomMarkerRecord,
  type RoomPendingDelivery,
} from "@n9tools/contracts";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as fc from "fast-check";

import { runMigrations } from "../persistence/Migrations.ts";
import F008_RoomTimelineIndex from "../persistence/ForkMigrations/F008_RoomTimelineIndex.ts";
import {
  isCausalAnswer,
  isProposalAcceptable,
  timelineRowsAfter,
  type RoomTimelineMember,
} from "./roomTimelineIndex.ts";

const now = "2026-12-13T00:00:00.000Z";

const rollbackToPreF017 = Effect.fn("roomTimelineIndexTest.rollbackToPreF017")(function* (
  sql: SqlClient.SqlClient,
) {
  const hasLegacySchema = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('rooms') WHERE name = 'project_id'
  `;
  if (hasLegacySchema.length > 0) return;
  yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;
  yield* sql`DROP TABLE IF EXISTS room_human_utterances`;
  yield* sql`DROP TABLE IF EXISTS room_instance_sessions`;
  yield* sql`DROP TABLE IF EXISTS room_instance_notes`;
  yield* sql`DROP TABLE IF EXISTS room_instance_threads`;
  yield* sql`DROP TABLE IF EXISTS room_member_instances`;
  yield* sql`DROP TABLE IF EXISTS room_folders`;
  yield* sql`DROP TABLE IF EXISTS rooms`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_id TEXT NOT NULL,
      host_thread_id TEXT NOT NULL,
      reply_policy TEXT NOT NULL CHECK (reply_policy IN ('mentions', 'all')),
      handoff_limit INTEGER NOT NULL CHECK (handoff_limit >= 0),
      epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
      paused INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      folders_json TEXT NOT NULL DEFAULT '[]',
      archived_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_members (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('human', 'bot')),
      bot_id TEXT,
      thread_id TEXT NOT NULL,
      name TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      heartbeat_json TEXT,
      PRIMARY KEY (room_id, member_id),
      UNIQUE (room_id, thread_id)
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_threads (
      room_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, member_id, project_id),
      UNIQUE (room_id, thread_id)
    )
  `;
  yield* F008_RoomTimelineIndex;
});

const insertRoom = (sql: SqlClient.SqlClient, roomId: string, hostThreadId: string) =>
  rollbackToPreF017(sql).pipe(
    Effect.andThen(
      sql`
        INSERT INTO rooms (
          room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
          epoch, paused, created_at, updated_at
        ) VALUES (
          ${roomId}, 'daily', 'project:rooms', ${hostThreadId}, 'all', 10,
          0, 0, ${now}, ${now}
        )
      `,
    ),
  );

const insertMember = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly memberId: string;
    readonly threadId: string;
    readonly botId: string;
  },
) =>
  sql`
    INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
    VALUES (
      ${input.roomId}, ${input.memberId}, 'bot', ${input.botId}, ${input.threadId},
      'red', ${now}
    )
  `.pipe(
    Effect.andThen(
      sql`
        INSERT INTO room_member_threads (room_id, member_id, project_id, thread_id, created_at)
        VALUES (${input.roomId}, ${input.memberId}, 'project', ${input.threadId}, ${now})
      `,
    ),
  );

const roomContext = (roomId: string) => ({
  version: 1,
  records: [
    roomMarkerRecord(
      {
        roomId: RoomId.make(roomId),
        epoch: 0,
        kind: "human",
        author: { kind: "human", name: "User" },
        sourceMessageId: MessageId.make("msg:source"),
      },
      "daily",
    ),
  ],
});

const messagePayload = (input: {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly roomId?: string;
}) => ({
  id: input.id,
  threadId: input.threadId,
  runId: input.runId,
  nodeId: null,
  role: input.role,
  text: input.text,
  createdBy: "agent",
  creationSource: "server",
  attachments: [],
  streaming: false,
  createdAt: now,
  updatedAt: now,
  ...(input.roomId === undefined ? {} : { context: roomContext(input.roomId) }),
});

const insertProjectionMessage = (
  sql: SqlClient.SqlClient,
  payload: ReturnType<typeof messagePayload>,
) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${payload.id}, ${payload.threadId}, ${payload.runId}, NULL, ${payload.role}, 0,
      ${now}, ${now}, ${JSON.stringify(payload)}
    )
  `;

const insertEvent = (
  sql: SqlClient.SqlClient,
  input: {
    readonly eventId: string;
    readonly threadId: string;
    readonly runId: string | null;
    readonly type: string;
    readonly payload: unknown;
  },
) =>
  sql<{ readonly sequence: number }>`
    INSERT INTO orchestration_events (
      event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
      command_id, causation_event_id, correlation_id, actor_kind, payload_json,
      metadata_json, application_event_version
    ) VALUES (
      ${input.eventId}, 'thread', ${input.threadId},
      COALESCE(
        (
          SELECT MAX(stream_version) + 1 FROM orchestration_events
          WHERE aggregate_kind = 'thread' AND stream_id = ${input.threadId}
        ),
        0
      ),
      ${input.type}, ${now},
      NULL, NULL, NULL, 'server', ${JSON.stringify(input.payload)},
      ${JSON.stringify(input.runId === null ? {} : { runId: input.runId })}, 2
    )
    RETURNING sequence
  `.pipe(Effect.map((rows) => rows[0]!.sequence));

const seedBackfillFixture = Effect.fn("test.seedBackfillFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* insertRoom(sql, "room:one", "thread:host");
  yield* insertMember(sql, {
    roomId: "room:one",
    memberId: "bot:red",
    threadId: "thread:red",
    botId: "bot:red",
  });
  const user = messagePayload({
    id: "msg:user",
    threadId: "thread:red",
    runId: "run:one",
    role: "user",
    text: "[Room daily] User: hello",
    roomId: "room:one",
  });
  const assistant = messagePayload({
    id: "msg:assistant",
    threadId: "thread:red",
    runId: "run:one",
    role: "assistant",
    text: "hello back",
  });
  yield* insertProjectionMessage(sql, user);
  yield* insertProjectionMessage(sql, assistant);
  const userSequence = yield* insertEvent(sql, {
    eventId: "event:user",
    threadId: "thread:red",
    runId: "run:one",
    type: "message.updated",
    payload: user,
  });
  const assistantSequence = yield* insertEvent(sql, {
    eventId: "event:assistant",
    threadId: "thread:red",
    runId: "run:one",
    type: "message.updated",
    payload: assistant,
  });
  return { sql, userSequence, assistantSequence };
});

describe("F008 room timeline index", () => {
  it.effect("backs up legacy messages and assistant replies exactly once", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      // Simulate an installation that predates F008: no trigger and no derived rows.
      yield* sql`DROP TRIGGER room_timeline_message_updated`;
      yield* sql`DELETE FROM room_timeline_messages`;
      yield* sql`DELETE FROM room_timeline_run_owners`;
      const { userSequence, assistantSequence } = yield* seedBackfillFixture();
      yield* F008_RoomTimelineIndex;
      const rows = yield* sql<{
        readonly message_id: string;
        readonly event_sequence: number;
        readonly run_id: string | null;
      }>`
        SELECT message_id, event_sequence, run_id FROM room_timeline_messages
        WHERE room_id = 'room:one' ORDER BY event_sequence, message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "msg:user", event_sequence: userSequence, run_id: "run:one" },
        {
          message_id: "msg:assistant",
          event_sequence: assistantSequence,
          run_id: "run:one",
        },
      ]);
      const owners = yield* sql<{ readonly room_id: string }>`
        SELECT room_id FROM room_timeline_run_owners
        WHERE thread_id = 'thread:red' AND run_id = 'run:one'
      `;
      assert.deepStrictEqual(owners, [{ room_id: "room:one" }]);

      yield* F008_RoomTimelineIndex;
      const again = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_timeline_messages WHERE room_id = 'room:one'
      `;
      assert.strictEqual(again[0]?.count, 2);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes new events through the trigger and keeps the first sequence", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, "room:one", "thread:host");
      yield* insertMember(sql, {
        roomId: "room:one",
        memberId: "bot:red",
        threadId: "thread:red",
        botId: "bot:red",
      });
      yield* insertMember(sql, {
        roomId: "room:one",
        memberId: "bot:blue",
        threadId: "thread:blue",
        botId: "bot:blue",
      });
      const user = messagePayload({
        id: "msg:user",
        threadId: "thread:red",
        runId: "run:one",
        role: "user",
        text: "hello",
        roomId: "room:one",
      });
      const assistant = messagePayload({
        id: "msg:assistant",
        threadId: "thread:red",
        runId: "run:one",
        role: "assistant",
        text: "hi",
      });
      const first = yield* insertEvent(sql, {
        eventId: "event:user",
        threadId: "thread:red",
        runId: "run:one",
        type: "message.updated",
        payload: user,
      });
      yield* insertEvent(sql, {
        eventId: "event:assistant",
        threadId: "thread:red",
        runId: "run:one",
        type: "message.updated",
        payload: assistant,
      });
      yield* insertEvent(sql, {
        eventId: "event:assistant-again",
        threadId: "thread:red",
        runId: "run:one",
        type: "message.updated",
        payload: { ...assistant, text: "hi again" },
      });
      // A non-room thread's message must not enter any room index.
      yield* insertEvent(sql, {
        eventId: "event:outside",
        threadId: "thread:outside",
        runId: "run:outside",
        type: "message.updated",
        payload: {
          ...assistant,
          id: "msg:outside",
          threadId: "thread:outside",
          runId: "run:outside",
        },
      });
      const rows = yield* sql<{
        readonly message_id: string;
        readonly event_sequence: number;
      }>`
        SELECT message_id, event_sequence FROM room_timeline_messages
        WHERE room_id = 'room:one' ORDER BY event_sequence, message_id
      `;
      assert.deepStrictEqual(rows, [
        { message_id: "msg:user", event_sequence: first },
        { message_id: "msg:assistant", event_sequence: first + 1 },
      ]);
      const owner = yield* sql<{ readonly room_id: string }>`
        SELECT room_id FROM room_timeline_run_owners
        WHERE thread_id = 'thread:red' AND run_id = 'run:one'
      `;
      assert.deepStrictEqual(owner, [{ room_id: "room:one" }]);
      const outside = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM room_timeline_messages WHERE thread_id = 'thread:outside'
      `;
      assert.strictEqual(outside[0]?.count, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

it.effect("backfills an assistant reply only into its run owner, never a forged marker room", () =>
  Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DROP TRIGGER room_timeline_message_updated`;
    yield* sql`DELETE FROM room_timeline_messages`;
    yield* sql`DELETE FROM room_timeline_run_owners`;
    yield* insertRoom(sql, "room:one", "thread:host");
    yield* insertRoom(sql, "room:two", "thread:host");
    yield* insertMember(sql, {
      roomId: "room:one",
      memberId: "bot:red",
      threadId: "thread:red",
      botId: "bot:red",
    });
    yield* insertMember(sql, {
      roomId: "room:two",
      memberId: "bot:red",
      threadId: "thread:red",
      botId: "bot:red",
    });
    const user = messagePayload({
      id: "msg:user",
      threadId: "thread:red",
      runId: "run:one",
      role: "user",
      text: "owned by room one",
      roomId: "room:one",
    });
    const forgedAssistant = messagePayload({
      id: "msg:assistant",
      threadId: "thread:red",
      runId: "run:one",
      role: "assistant",
      text: "assistant reply",
      roomId: "room:two",
    });
    const orphanAssistant = messagePayload({
      id: "msg:orphan",
      threadId: "thread:red",
      runId: "run:orphan",
      role: "assistant",
      text: "orphan reply",
      roomId: "room:two",
    });
    yield* insertProjectionMessage(sql, user);
    yield* insertProjectionMessage(sql, forgedAssistant);
    yield* insertProjectionMessage(sql, orphanAssistant);
    yield* insertEvent(sql, {
      eventId: "event:user",
      threadId: "thread:red",
      runId: "run:one",
      type: "message.updated",
      payload: user,
    });
    yield* insertEvent(sql, {
      eventId: "event:assistant",
      threadId: "thread:red",
      runId: "run:one",
      type: "message.updated",
      payload: forgedAssistant,
    });
    yield* insertEvent(sql, {
      eventId: "event:orphan",
      threadId: "thread:red",
      runId: "run:orphan",
      type: "message.updated",
      payload: orphanAssistant,
    });

    yield* F008_RoomTimelineIndex;
    const one = yield* sql<{ readonly message_id: string }>`
        SELECT message_id FROM room_timeline_messages
        WHERE room_id = 'room:one' ORDER BY event_sequence, message_id
      `;
    const two = yield* sql<{ readonly message_id: string }>`
        SELECT message_id FROM room_timeline_messages WHERE room_id = 'room:two'
      `;
    assert.deepStrictEqual(one, [{ message_id: "msg:user" }, { message_id: "msg:assistant" }]);
    assert.deepStrictEqual(two, []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "the trigger keeps assistant replies with their owner when a marker names another room",
  () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* insertRoom(sql, "room:one", "thread:host");
      yield* insertRoom(sql, "room:two", "thread:host");
      yield* insertMember(sql, {
        roomId: "room:one",
        memberId: "bot:red",
        threadId: "thread:red",
        botId: "bot:red",
      });
      yield* insertMember(sql, {
        roomId: "room:two",
        memberId: "bot:red",
        threadId: "thread:red",
        botId: "bot:red",
      });
      const user = messagePayload({
        id: "msg:user",
        threadId: "thread:red",
        runId: "run:one",
        role: "user",
        text: "owned by room one",
        roomId: "room:one",
      });
      const forgedAssistant = messagePayload({
        id: "msg:assistant",
        threadId: "thread:red",
        runId: "run:one",
        role: "assistant",
        text: "assistant reply",
        roomId: "room:two",
      });
      const unownedAssistant = messagePayload({
        id: "msg:unowned",
        threadId: "thread:red",
        runId: null,
        role: "assistant",
        text: "no run",
      });
      yield* insertEvent(sql, {
        eventId: "event:user",
        threadId: "thread:red",
        runId: "run:one",
        type: "message.updated",
        payload: user,
      });
      yield* insertEvent(sql, {
        eventId: "event:assistant",
        threadId: "thread:red",
        runId: "run:one",
        type: "message.updated",
        payload: forgedAssistant,
      });
      yield* insertEvent(sql, {
        eventId: "event:unowned",
        threadId: "thread:red",
        runId: null,
        type: "message.updated",
        payload: unownedAssistant,
      });
      const one = yield* sql<{ readonly message_id: string }>`
        SELECT message_id FROM room_timeline_messages
        WHERE room_id = 'room:one' ORDER BY event_sequence, message_id
      `;
      const two = yield* sql<{ readonly message_id: string }>`
        SELECT message_id FROM room_timeline_messages WHERE room_id = 'room:two'
      `;
      assert.deepStrictEqual(one, [{ message_id: "msg:user" }, { message_id: "msg:assistant" }]);
      assert.deepStrictEqual(two, []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

describe("room timeline pure rules", () => {
  it.effect("property: the cursor is a strict partition of indexed rows", () =>
    Effect.sync(() => {
      fc.assert(
        fc.property(
          fc.array(fc.record({ messageId: fc.string(), eventSequence: fc.integer({ max: 500 }) }), {
            maxLength: 60,
          }),
          fc.integer({ max: 500 }),
          (rows, cursor) => {
            const after = timelineRowsAfter(rows, cursor);
            const before = rows.filter((row) => row.eventSequence <= cursor);
            assert.isTrue(after.every((row) => row.eventSequence > cursor));
            assert.isTrue(before.every((row) => row.eventSequence <= cursor));
            assert.strictEqual(after.length + before.length, rows.length);
            assert.deepStrictEqual(
              after.map((row) => row.messageId),
              rows.filter((row) => row.eventSequence > cursor).map((row) => row.messageId),
            );
          },
        ),
        { numRuns: 100 },
      );
    }),
  );

  it.effect("property: an answer is causal only after the ask's delivery event", () =>
    Effect.sync(() => {
      fc.assert(
        fc.property(
          fc.option(fc.integer({ max: 10_000 }), { nil: null }),
          fc.option(fc.integer({ max: 10_000 }), { nil: null }),
          fc.integer({ max: 10_000 }),
          fc.integer({ max: 10_000 }),
          (askDeliveredSequence, answerEventSequence, askAt, answerAt) => {
            const asksAt = DateTime.formatIso(DateTime.makeUnsafe(askAt));
            const answersAt = DateTime.formatIso(DateTime.makeUnsafe(answerAt));
            const accepted = isCausalAnswer({
              answerEventSequence,
              askDeliveredSequence,
              answerCreatedAt: answersAt,
              askCreatedAt: asksAt,
            });
            const expected =
              askDeliveredSequence === null
                ? answersAt > asksAt
                : answerEventSequence !== null && answerEventSequence > askDeliveredSequence;
            assert.strictEqual(accepted, expected);
          },
        ),
        { numRuns: 100 },
      );
    }),
  );

  it.effect("property: a proposal is acceptable only while author and sender remain members", () =>
    Effect.sync(() => {
      const members: ReadonlyArray<RoomTimelineMember> = [
        { memberId: RoomMemberId.make("bot:red"), kind: "bot", botId: BotId.make("bot:red") },
        {
          memberId: RoomMemberId.make("bot:blue"),
          kind: "bot",
          botId: BotId.make("bot:blue"),
        },
        { memberId: RoomMemberId.make("human:host"), kind: "human", botId: null },
      ];
      fc.assert(
        fc.property(
          fc.constantFrom<RoomPendingDelivery["author"]>(
            { kind: "bot", botId: BotId.make("bot:red"), name: "red" },
            { kind: "bot", botId: BotId.make("bot:gone"), name: "gone" },
            { kind: "human", name: "User" },
          ),
          fc.option(fc.constantFrom(RoomMemberId.make("bot:red"), RoomMemberId.make("bot:gone")), {
            nil: undefined,
          }),
          (author, senderMemberId) => {
            const accepted = isProposalAcceptable(
              { author, ...(senderMemberId === undefined ? {} : { senderMemberId }) },
              members,
            );
            const expected =
              (author.kind === "human" || author.botId === BotId.make("bot:red")) &&
              (senderMemberId === undefined || senderMemberId === RoomMemberId.make("bot:red"));
            assert.strictEqual(accepted, expected);
          },
        ),
        { numRuns: 100 },
      );
    }),
  );
});
