// 职责：房间后端的集成测试：重启后计数与队列从表恢复、成员等待时投递进入待投队列不丢、停止后迟到提问不唤醒、I7 提议与 I8 模式上限。
// 边界：用临时 SQLite 文件跑真实迁移与 RoomService；ThreadManagementService 只用一个测试替身记录投递并声明线程忙闲。
// 不变量：同一数据库两次构建服务得到同一路由状态；确定性投递 id 使重试不会产生第二份消息。
import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  RoomMemberId,
  RoomTellInput,
  ThreadId,
  roomContextBlockOf,
  type ModelSelection,
  type OrchestrationMessageContext,
  type RoomError,
  type RoomOpenTell,
  type RuntimeMode,
} from "@t4tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary SQLite file on the Node filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RoomService from "./RoomService.ts";
import { appendRoomPin, readRoomPins, ROOM_PIN_MAX_COUNT } from "./roomPins.ts";
import { buildRoomSummary } from "./roomSummary.ts";

const projectId = "project:rooms" as never;
const hostThread = ThreadId.make("thread:host");
const redThread = ThreadId.make("thread:red");
const blueThread = ThreadId.make("thread:blue");
const model = { instanceId: "claudeAgent", model: "claude-opus-5-5" } as unknown as ModelSelection;

interface DispatchedMessage {
  readonly threadId: string;
  readonly text: string;
  readonly freshContext: boolean;
  readonly context?: unknown;
}

interface ThreadUsage {
  readonly usedTokens: number;
  readonly maxTokens?: number;
  readonly autoCompactThreshold?: number;
}

interface ProviderThreadFixture {
  readonly id: string;
  readonly lastRunOrdinal: number | null;
  readonly contextUsage: ThreadUsage | null;
  readonly updatedAt: string;
}

interface Harness {
  readonly rooms: RoomService.RoomService["Service"];
  readonly dispatched: Ref.Ref<ReadonlyArray<DispatchedMessage>>;
  readonly busy: Ref.Ref<ReadonlySet<string>>;
  readonly waiting: Ref.Ref<ReadonlySet<string>>;
  readonly modes: Ref.Ref<Readonly<Record<string, RuntimeMode>>>;
  readonly usage: Ref.Ref<Readonly<Record<string, ThreadUsage>>>;
  readonly compactions: Ref.Ref<Readonly<Record<string, ReadonlyArray<string>>>>;
  readonly providerThreadFixtures: Ref.Ref<
    Readonly<Record<string, ReadonlyArray<ProviderThreadFixture>>>
  >;
}

const shellFor = (modes: Readonly<Record<string, RuntimeMode>>, threadId: ThreadId) => {
  if (![hostThread, redThread, blueThread].includes(threadId)) return null;
  return {
    id: threadId,
    projectId,
    title: threadId === hostThread ? "Room host" : threadId,
    runtimeMode: modes[threadId] ?? "full-access",
    archivedAt: null,
    deletedAt: null,
    interactionMode: "default",
    modelSelection: model,
    providerInstanceId: "claudeAgent",
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  } as never;
};

const withHarness = <A, E>(
  file: string,
  use: (harness: Harness) => Effect.Effect<A, E, SqlClient.SqlClient>,
): Effect.Effect<A, E | Error> =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<DispatchedMessage>>([]);
    const busy = yield* Ref.make<ReadonlySet<string>>(new Set());
    const waiting = yield* Ref.make<ReadonlySet<string>>(new Set());
    const modes = yield* Ref.make<Readonly<Record<string, RuntimeMode>>>({});
    const usage = yield* Ref.make<Readonly<Record<string, ThreadUsage>>>({});
    const compactions = yield* Ref.make<Readonly<Record<string, ReadonlyArray<string>>>>({});
    const providerThreadFixtures = yield* Ref.make<
      Readonly<Record<string, ReadonlyArray<ProviderThreadFixture>>>
    >({});
    const fake: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(modes);
          return shellFor(current, threadId);
        }),
      getThreadRecords: (threadId: ThreadId) =>
        Effect.gen(function* () {
          const [running, waitingThreads, usages, compactionTimes, fixtures] = yield* Effect.all([
            Ref.get(busy),
            Ref.get(waiting),
            Ref.get(usage),
            Ref.get(compactions),
            Ref.get(providerThreadFixtures),
          ]);
          const threadUsage = usages[threadId];
          const providerThreads =
            fixtures[threadId] ??
            (threadUsage === undefined
              ? []
              : [
                  {
                    id: `pt:${threadId}`,
                    lastRunOrdinal: 1,
                    contextUsage: threadUsage,
                    updatedAt: "1970-01-01T00:00:00.000Z",
                  },
                ]);
          return {
            thread: {
              id: threadId,
              projectId,
              title: String(threadId),
              runtimeMode: "full-access",
              deletedAt: null,
              archivedAt: null,
            },
            runs: running.has(threadId) ? [{ status: "running" }] : [],
            runtimeRequests: waitingThreads.has(threadId) ? [{ status: "pending" }] : [],
            providerThreads: providerThreads.map((providerThread) => ({
              ...providerThread,
              updatedAt: DateTime.makeUnsafe(providerThread.updatedAt),
            })),
            turnItems: (compactionTimes[threadId] ?? []).map((completedAt) => ({
              type: "compaction",
              status: "completed",
              completedAt: DateTime.makeUnsafe(completedAt),
            })),
          } as never;
        }),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "message.dispatch") {
            yield* Ref.update(dispatched, (current) => [
              ...current,
              {
                threadId: command.threadId,
                text: command.text,
                freshContext: command.freshContext === true,
                ...(command.context === undefined ? {} : { context: command.context }),
              },
            ]);
          }
          return { sequence: 1, storedEvents: [] } as never;
        }),
      // `start` forks the live event stream; the harness has no real orchestration stream.
      streamDomainEventsFrom: () => Stream.empty,
    };
    const threads = Layer.succeed(
      ThreadManagementService.ThreadManagementService,
      new Proxy(fake as ThreadManagementService.ThreadManagementService["Service"], {
        get: (target, property, receiver) =>
          Reflect.has(target, property)
            ? Reflect.get(target, property, receiver)
            : () => Effect.die(`ThreadManagementService.${String(property)} is not used here.`),
      }),
    );
    const database = NodeSqliteClient.layer({ filename: file });
    const secureRandom = Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
    );
    const layer = RoomService.layer.pipe(
      Layer.provide(threads),
      Layer.provide(database),
      Layer.provide(secureRandom),
    );
    return yield* Effect.gen(function* () {
      yield* runMigrations();
      const rooms = yield* RoomService.RoomService;
      return yield* use({
        rooms,
        dispatched,
        busy,
        waiting,
        modes,
        usage,
        compactions,
        providerThreadFixtures,
      });
    }).pipe(Effect.provide(Layer.merge(database, layer)));
  });

const tempDatabase = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-rooms-"));
  return { dir, file: NodePath.join(dir, "statev2.sqlite") };
};

const roomInput = (handoffLimit: number, replyPolicy: "mentions" | "all" = "all") => ({
  name: "daily",
  projectId,
  hostThreadId: hostThread,
  replyPolicy,
  handoffLimit,
});

const seed = (
  rooms: RoomService.RoomService["Service"],
  handoffLimit: number,
  replyPolicy: "mentions" | "all" = "all",
) =>
  Effect.gen(function* () {
    const red = yield* rooms.createBot({
      name: "red",
      persona: "reviewer",
      defaultModel: model,
      runtimeModeLimit: "full-access",
    });
    const blue = yield* rooms.createBot({
      name: "blue",
      persona: "implementer",
      defaultModel: model,
      runtimeModeLimit: "full-access",
    });
    const room = yield* rooms.createRoom(roomInput(handoffLimit, replyPolicy));
    yield* rooms.addMember({ roomId: room.room.id, botId: red.id, threadId: redThread });
    yield* rooms.addMember({ roomId: room.room.id, botId: blue.id, threadId: blueThread });
    return { red, blue, roomId: room.room.id };
  });

const errorCode = (error: RoomError) => error.code;

describe("RoomService", () => {
  it.effect("restores handoff counts and the paused epoch from the tables after a restart", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const first = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 2);
          const ask = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "can you check?",
            threadId: redThread,
          });
          assert.strictEqual(ask.status, "delivered");
          assert.strictEqual(ask.handoffCount, 1);
          const second = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "still there?",
            threadId: redThread,
          });
          assert.strictEqual(second.handoffCount, 2);
          assert.isTrue(second.paused);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(room.state.handoffCount, 2);
          assert.strictEqual(room.state.stopReason, "handoff_limit");
          assert.isTrue(room.room.paused);
          assert.strictEqual(room.room.epoch, room.state.epoch);
          return { roomId, epoch: room.state.epoch };
        }),
      );

      const second = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const room = yield* harness.rooms.getRoom(first.roomId);
          assert.strictEqual(room.state.handoffCount, 2);
          assert.isTrue(room.state.paused);
          assert.isTrue(room.room.paused);
          assert.strictEqual(room.state.epoch, first.epoch);
          const refused = yield* harness.rooms
            .ask({
              room: "daily",
              target: "blue",
              question: "late",
              threadId: redThread,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "paused");
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 0);
          return room;
        }),
      );
      assert.isTrue(second.state.paused);
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("queues a delivery for a waiting member and delivers it after a restart", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const first = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 5, "mentions");
          yield* Ref.update(harness.waiting, (current) => new Set([...current, redThread]));
          const posted = yield* harness.rooms.postHumanMessage({
            roomId,
            text: "@red look at the failing test",
            commandId: "command:human:1",
          });
          assert.lengthOf(posted.queued, 1);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 0);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 1);
          assert.strictEqual(room.state.humanUtteranceCount, 1);
          return { roomId };
        }),
      );

      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const room = yield* harness.rooms.getRoom(first.roomId);
          assert.lengthOf(room.state.pending, 1);
          yield* harness.rooms.resume(first.roomId);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 1);
          assert.include(dispatches[0]?.text ?? "", "look at the failing test");
          const after = yield* harness.rooms.getRoom(first.roomId);
          assert.lengthOf(after.state.pending, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("keeps a broader target as a proposal until a human accepts it (I7)", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 5);
          yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
            ...current,
            [redThread]: "approval-required",
            [blueThread]: "full-access",
          }));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "take this over",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "proposal");
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const room = yield* harness.rooms.getRoom(roomId);
          const proposal = room.state.pending.find((entry) => entry.status === "proposal");
          assert.isDefined(proposal);
          yield* harness.rooms.acceptPending({
            roomId,
            deliveryId: proposal!.deliveryId,
          });
          assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("refuses to adopt a member thread broader than the room host (I8)", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const failure = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const blue = yield* harness.rooms.createBot({
            name: "blue",
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const room = yield* harness.rooms.createRoom(roomInput(5));
          yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
            ...current,
            [hostThread]: "approval-required",
            [blueThread]: "full-access",
          }));
          return yield* harness.rooms
            .addMember({ roomId: room.room.id, botId: blue.id, threadId: blueThread })
            .pipe(Effect.flip);
        }),
      );
      assert.strictEqual(errorCode(failure), "mode_ceiling");
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("wakes the asker with the target's answer and counts it as a handoff", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 5);
          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "is the cache safe?",
            threadId: redThread,
          });
          const afterAsk = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(afterAsk.state.handoffCount, 1);
          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            text: "yes, the cache is safe",
          });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 2);
          assert.strictEqual(dispatches[1]?.threadId, redThread);
          assert.include(dispatches[1]?.text ?? "", "yes, the cache is safe");
          const afterAnswer = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(afterAnswer.state.handoffCount, 2);
          assert.lengthOf(afterAnswer.state.openAsks, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("dedupes a retried human command instead of speaking twice", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 5, "mentions");
          const first = yield* harness.rooms.postHumanMessage({
            roomId,
            text: "hello @red",
            commandId: "command:repeat",
          });
          const second = yield* harness.rooms.postHumanMessage({
            roomId,
            text: "hello @red",
            commandId: "command:repeat",
          });
          assert.strictEqual(second.utteranceNumber, first.utteranceNumber);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(room.state.humanUtteranceCount, 1);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("requires a bot name unique in the environment, case-insensitively", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const failure = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* harness.rooms.createBot({
            name: "Reviewer",
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          return yield* harness.rooms
            .createBot({
              name: "reviewer",
              persona: "",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            })
            .pipe(Effect.flip);
        }),
      );
      assert.strictEqual(errorCode(failure), "conflict");
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rebuilds the work ledger identically from routing state after a restart", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const first = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "review the patch",
            threadId: redThread,
          });
          yield* harness.rooms.tell({
            room: "daily",
            target: "blue",
            handoff: {
              done: "the parser is ready",
              evidence: [{ kind: "file", path: "src/parser.ts", commit: "a".repeat(40) }],
              openQuestions: [],
              nextStep: "review it",
            },
            threadId: redThread,
          });
          return { roomId, ledger: yield* harness.rooms.workLedger(roomId) };
        }),
      );
      assert.strictEqual(first.ledger.items.filter((item) => item.kind === "owe_answer").length, 1);
      assert.strictEqual(
        first.ledger.items.filter((item) => item.kind === "received_handoff").length,
        1,
      );
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const rebuilt = yield* harness.rooms.workLedger(first.roomId);
          assert.deepStrictEqual(rebuilt, first.ledger);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects a handoff whose evidence points outside the room and counts corrections", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seed(harness.rooms, 10);
          const tell = (messageId: string) =>
            harness.rooms
              .tell({
                room: "daily",
                target: "blue",
                handoff: {
                  done: "the parser is ready",
                  evidence: [
                    {
                      kind: "message",
                      threadId: ThreadId.make("thread:outside"),
                      messageId: MessageId.make(messageId),
                    },
                  ],
                  openQuestions: [],
                  nextStep: "review it",
                },
                threadId: redThread,
              })
              .pipe(Effect.flip);
          const first = yield* tell("message:outside-1");
          assert.strictEqual(errorCode(first), "invalid_request");
          assert.include(first.message, "Correction 1");
          const second = yield* tell("message:outside-2");
          assert.include(second.message, "Correction 2");
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("carries persona and server-managed notes in the delivered context block", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, red } = yield* seed(harness.rooms, 10, "mentions");
          yield* harness.rooms.addBotNote({
            botId: red.id,
            text: "always cite the failing test",
            source: "person",
          });
          yield* harness.rooms.postHumanMessage({
            roomId,
            text: "@red continue the review",
          });
          const dispatches = yield* Ref.get(harness.dispatched);
          const context = dispatches[0]?.context as OrchestrationMessageContext | undefined;
          const block = roomContextBlockOf(context);
          assert.isNotNull(block);
          assert.include(block!.text, "reviewer");
          assert.include(block!.text, "always cite the failing test");
          // The block is generated at dispatch, so a second, identical run reproduces it.
          const again = roomContextBlockOf(context);
          assert.deepStrictEqual(again, block);
          assert.isAtMost(block!.incrementalBytes, 4_096);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rotates on reported context usage before the provider compacts", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10, "mentions");
          yield* Ref.set(harness.usage, {
            [redThread]: { usedTokens: 900, maxTokens: 1_000, autoCompactThreshold: 950 },
          });
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red go on" });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.strictEqual(dispatches[0]?.freshContext, true);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("falls back to the wake counter when the provider reports no usage", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, red } = yield* seed(harness.rooms, 10, "mentions");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO room_member_sessions (
              room_id, member_id, wakes_since_rotation, delivered_bytes_since_rotation,
              rotation_count, last_rotation_at, updated_at
            ) VALUES (${roomId}, ${`bot:${red.id}`}, 24, 0, 0, NULL, '2026-12-13T00:00:00.000Z')
          `;
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red go on" });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.strictEqual(dispatches[0]?.freshContext, true);
          const [row] = yield* sql<{ readonly wakes: number; readonly rotations: number }>`
            SELECT wakes_since_rotation AS wakes, rotation_count AS rotations
            FROM room_member_sessions WHERE room_id = ${roomId} AND member_id = ${`bot:${red.id}`}
          `;
          assert.strictEqual(row?.wakes, 0);
          assert.strictEqual(row?.rotations, 1);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rotates after a provider compaction observed since the last rotation", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10, "mentions");
          yield* Ref.set(harness.compactions, {
            [redThread]: ["2026-12-13T00:00:02.000Z"],
          });
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red go on" });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.strictEqual(dispatches[0]?.freshContext, true);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rotates one member without touching another member's queued delivery", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, blue } = yield* seed(harness.rooms, 10, "mentions");
          yield* Ref.update(harness.busy, (current) => new Set([...current, blueThread]));
          yield* Ref.set(harness.usage, {
            [redThread]: { usedTokens: 900, maxTokens: 1_000 },
          });
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red @blue go on" });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 1);
          assert.strictEqual(dispatches[0]?.threadId, redThread);
          assert.strictEqual(dispatches[0]?.freshContext, true);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 1);
          assert.strictEqual(room.state.pending[0]?.targetMemberId, `bot:${blue.id}`);
          assert.strictEqual(room.state.pending[0]?.kind, "human");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("keeps a delivery queued while its member is mid-turn instead of rotating", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10, "mentions");
          yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
          yield* Ref.set(harness.usage, {
            [redThread]: { usedTokens: 900, maxTokens: 1_000 },
          });
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red go on" });
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 1);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("writes a rolling summary after enough messages and restores it after a restart", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const first = yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 30, "mentions");
          const sql = yield* SqlClient.SqlClient;
          for (let index = 0; index < 12; index += 1) {
            yield* harness.rooms.postHumanMessage({ roomId, text: `@red update ${index}` });
          }
          const rows = yield* sql<{
            readonly text: string;
            readonly watermark_message_count: number;
          }>`
            SELECT text, watermark_message_count FROM room_summaries WHERE room_id = ${roomId}
          `;
          assert.lengthOf(rows, 1);
          assert.include(rows[0]!.text, "update");
          assert.strictEqual(rows[0]!.watermark_message_count, 12);
          const dispatches = yield* Ref.get(harness.dispatched);
          const block = roomContextBlockOf(
            dispatches.at(-1)?.context as OrchestrationMessageContext | undefined,
          );
          assert.isNotNull(block);
          assert.include(block!.text, "<room_summary");
          assert.include(block!.text, "update");
          return { roomId, text: rows[0]!.text };
        }),
      );
      yield* withHarness(db.file, (_harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly text: string }>`
            SELECT text FROM room_summaries WHERE room_id = ${first.roomId}
          `;
          assert.lengthOf(rows, 1);
          assert.strictEqual(rows[0]!.text, first.text);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rebuilds the stored summary byte-identically from the raw room state", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 30, "mentions");
          const sql = yield* SqlClient.SqlClient;
          for (let index = 0; index < 12; index += 1) {
            yield* harness.rooms.postHumanMessage({ roomId, text: `@red step ${index}` });
          }
          const [stored] = yield* sql<{
            readonly text: string;
            readonly watermark_message_count: number;
          }>`
            SELECT text, watermark_message_count FROM room_summaries WHERE room_id = ${roomId}
          `;
          const timeline = yield* harness.rooms.timeline({ roomId, limit: 1_000 });
          const ledger = yield* harness.rooms.workLedger(roomId);
          const [route] = yield* sql<{ readonly open_tells_json: string }>`
            SELECT open_tells_json FROM room_route_state WHERE room_id = ${roomId}
          `;
          const rebuilt = buildRoomSummary({
            room: {
              roomId: timeline.room.id,
              roomName: timeline.room.name,
              replyPolicy: timeline.room.replyPolicy,
              handoffLimit: timeline.room.handoffLimit,
            },
            members: timeline.members,
            status: {
              epoch: timeline.state.epoch,
              paused: timeline.state.paused,
              stopReason: timeline.state.stopReason,
            },
            ledger,
            openAsks: timeline.state.openAsks,
            openTells: JSON.parse(route?.open_tells_json ?? "[]") as ReadonlyArray<RoomOpenTell>,
            messages: timeline.items.flatMap((item) =>
              item.type === "message"
                ? [
                    {
                      messageId: item.messageId,
                      author: item.author,
                      role: item.role,
                      text: item.text,
                      createdAt: item.createdAt,
                    },
                  ]
                : [],
            ),
            pins: [],
          });
          assert.strictEqual(rebuilt.text, stored?.text);
          assert.strictEqual(rebuilt.watermark.messageCount, stored?.watermark_message_count);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("writes a room pin from a handoff's pin field and shows it to the target", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 30, "mentions");
          const sql = yield* SqlClient.SqlClient;
          const told = yield* harness.rooms.tell({
            room: "daily",
            target: "blue",
            threadId: redThread,
            handoff: {
              done: "shared the parser fix",
              evidence: [{ kind: "url", url: "https://example.com/pr/7" }],
              openQuestions: [],
              nextStep: "verify it",
              pin: "keep the parser tests green",
            },
          });
          assert.strictEqual(told.status, "delivered");
          const pins = yield* readRoomPins({ roomId }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          assert.lengthOf(pins, 1);
          assert.strictEqual(pins[0]?.text, "keep the parser tests green");
          assert.strictEqual(pins[0]?.author.kind, "bot");
          assert.strictEqual(pins[0]?.author.name, "red");
          const dispatches = yield* Ref.get(harness.dispatched);
          const block = roomContextBlockOf(
            dispatches.find((entry) => entry.threadId === blueThread)?.context as
              | OrchestrationMessageContext
              | undefined,
          );
          assert.isNotNull(block);
          assert.include(block!.text, "<room_pins>");
          assert.include(block!.text, "keep the parser tests green");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects a handoff pin past the room's pin limit before routing anything", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 30, "mentions");
          const sql = yield* SqlClient.SqlClient;
          for (let index = 0; index < ROOM_PIN_MAX_COUNT; index += 1) {
            yield* appendRoomPin({
              pinId: `pin:${index}`,
              roomId,
              text: `pin ${index}`,
              author: { kind: "human", name: "You" },
              createdAt: `2026-12-13T00:00:${String(index).padStart(2, "0")}.000Z`,
            }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
          }
          const refused = yield* harness.rooms
            .tell({
              room: "daily",
              target: "blue",
              threadId: redThread,
              handoff: {
                done: "one more",
                evidence: [{ kind: "url", url: "https://example.com/pr/8" }],
                openQuestions: [],
                nextStep: "verify",
                pin: "one too many",
              },
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "limit");
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 0);
          assert.strictEqual(room.state.handoffCount, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("keeps delivering when the summary table is unavailable", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 30, "mentions");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE room_summaries`;
          for (let index = 0; index < 12; index += 1) {
            yield* harness.rooms.postHumanMessage({ roomId, text: `@red keep going ${index}` });
          }
          assert.lengthOf(yield* Ref.get(harness.dispatched), 12);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("start() keeps the state recovery persisted instead of the pre-recovery snapshot", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 2);
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "can you check?",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "delivered");
          const sql = yield* SqlClient.SqlClient;
          const [route] = yield* sql<{ readonly open_asks_json: string }>`
            SELECT open_asks_json FROM room_route_state WHERE room_id = ${roomId}
          `;
          const askCreatedAt = (
            JSON.parse(route?.open_asks_json ?? "[]") as ReadonlyArray<{ createdAt: string }>
          )[0]!.createdAt;
          const createdAt = DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(askCreatedAt), { seconds: 1 }),
          );
          const payload = {
            id: "room:recovered-answer",
            threadId: blueThread,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: "here is the answer",
            createdBy: "agent",
            creationSource: "server",
            attachments: [],
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          };
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages
              (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (
              'room:recovered-answer', ${blueThread}, NULL, NULL, 'assistant', 0,
              ${createdAt}, ${createdAt}, ${JSON.stringify(payload)}
            )
          `;
          yield* Effect.scoped(harness.rooms.start());
          const room = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(room.state.handoffCount, 2);
          assert.isTrue(room.state.paused);
          assert.strictEqual(room.state.stopReason, "handoff_limit");
          assert.lengthOf(room.state.openAsks, 0);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.strictEqual(dispatches.at(-1)?.threadId, redThread);
          assert.include(dispatches.at(-1)?.text ?? "", "here is the answer");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("start() ignores an answer-shaped message for a still-queued ask", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* Ref.update(harness.busy, (current) => new Set([...current, blueThread]));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "is the cache safe?",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "queued");
          const sql = yield* SqlClient.SqlClient;
          const [route] = yield* sql<{ readonly open_asks_json: string }>`
            SELECT open_asks_json FROM room_route_state WHERE room_id = ${roomId}
          `;
          const askCreatedAt = (
            JSON.parse(route?.open_asks_json ?? "[]") as ReadonlyArray<{ createdAt: string }>
          )[0]!.createdAt;
          const createdAt = DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(askCreatedAt), { seconds: 1 }),
          );
          const payload = {
            id: "room:pre-delivery-output",
            threadId: blueThread,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: "output from the run that was already running",
            createdBy: "agent",
            creationSource: "server",
            attachments: [],
            streaming: false,
            createdAt,
            updatedAt: createdAt,
          };
          yield* sql`
            INSERT INTO orchestration_v2_projection_messages
              (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
            VALUES (
              'room:pre-delivery-output', ${blueThread}, NULL, NULL, 'assistant', 0,
              ${createdAt}, ${createdAt}, ${JSON.stringify(payload)}
            )
          `;
          yield* Effect.scoped(harness.rooms.start());
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.openAsks, 1);
          assert.lengthOf(room.state.pending, 1);
          assert.strictEqual(room.state.handoffCount, 0);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("a queued ask is not answered by the target's pre-delivery output", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* Ref.update(harness.busy, (current) => new Set([...current, blueThread]));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "is the cache safe?",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "queued");
          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            text: "output from the run that was already running",
          });
          let room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.openAsks, 1);
          assert.lengthOf(room.state.pending, 1);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);

          // Once the ask is actually delivered, the target's next output is the answer.
          yield* Ref.update(
            harness.busy,
            (current) => new Set([...current].filter((thread) => thread !== blueThread)),
          );
          yield* harness.rooms.observeMemberMessage({
            type: "run_terminal",
            threadId: blueThread,
          });
          const delivered = yield* Ref.get(harness.dispatched);
          assert.lengthOf(delivered, 1);
          assert.include(delivered[0]?.text ?? "", "is the cache safe?");

          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            text: "the cache is safe",
          });
          room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.openAsks, 0);
          const after = yield* Ref.get(harness.dispatched);
          assert.lengthOf(after, 2);
          assert.strictEqual(after[1]?.threadId, redThread);
          assert.include(after[1]?.text ?? "", "the cache is safe");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("demotes a queued delivery to a proposal when the target's mode rises (I7)", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
            ...current,
            [redThread]: "auto",
            [blueThread]: "auto",
          }));
          yield* Ref.update(harness.busy, (current) => new Set([...current, blueThread]));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "take this over",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "queued");
          yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
            ...current,
            [blueThread]: "full-access",
          }));
          yield* Ref.update(
            harness.busy,
            (current) => new Set([...current].filter((thread) => thread !== blueThread)),
          );
          yield* harness.rooms.observeMemberMessage({
            type: "run_terminal",
            threadId: blueThread,
          });
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const room = yield* harness.rooms.getRoom(roomId);
          const proposal = room.state.pending.find((entry) => entry.status === "proposal");
          assert.isDefined(proposal);
          assert.lengthOf(room.state.openAsks, 0);

          // The human click still delivers it.
          yield* harness.rooms.acceptPending({
            roomId,
            deliveryId: proposal!.deliveryId,
          });
          const delivered = yield* Ref.get(harness.dispatched);
          assert.lengthOf(delivered, 1);
          assert.strictEqual(delivered[0]?.threadId, blueThread);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("removes a removed member's outgoing proposal and refuses its acceptance", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, red } = yield* seed(harness.rooms, 10);
          yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
            ...current,
            [redThread]: "approval-required",
            [blueThread]: "full-access",
          }));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "take this over",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "proposal");
          const before = yield* harness.rooms.getRoom(roomId);
          const proposal = before.state.pending.find((entry) => entry.status === "proposal");
          assert.isDefined(proposal);

          yield* harness.rooms.removeMember({
            roomId,
            memberId: RoomMemberId.make(`bot:${red.id}`),
          });
          const after = yield* harness.rooms.getRoom(roomId);
          assert.isUndefined(
            after.state.pending.find((entry) => entry.deliveryId === proposal!.deliveryId),
          );
          const refused = yield* harness.rooms
            .acceptPending({ roomId, deliveryId: proposal!.deliveryId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "not_found");
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rebuilt summaries drop a removed member's work and its dead pointers", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, blue } = yield* seed(harness.rooms, 30, "mentions");
          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "is the cache safe?",
            threadId: redThread,
          });
          for (let index = 0; index < 12; index += 1) {
            yield* harness.rooms.postHumanMessage({ roomId, text: `@red update ${index}` });
          }
          const sql = yield* SqlClient.SqlClient;
          const [before] = yield* sql<{ readonly text: string }>`
            SELECT text FROM room_summaries WHERE room_id = ${roomId}
          `;
          assert.include(before?.text ?? "", "is the cache safe?");

          yield* harness.rooms.removeMember({
            roomId,
            memberId: RoomMemberId.make(`bot:${blue.id}`),
          });
          const context = yield* harness.rooms.context(roomId);
          assert.isNotNull(context.summary);
          assert.notInclude(context.summary!.text, "is the cache safe?");
          assert.lengthOf(context.ledger.items, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rebuilt summaries include added pins and drop removed ones", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 30, "mentions");
          for (let index = 0; index < 12; index += 1) {
            yield* harness.rooms.postHumanMessage({ roomId, text: `@red update ${index}` });
          }
          const board = yield* harness.rooms.addPin({
            roomId,
            text: "keep the tests green",
          });
          const added = yield* harness.rooms.context(roomId);
          assert.include(added.summary?.text ?? "", "keep the tests green");
          yield* harness.rooms.removePin({ roomId, pinId: board.pins[0]!.pinId });
          const removed = yield* harness.rooms.context(roomId);
          assert.notInclude(removed.summary?.text ?? "", "keep the tests green");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("refuses room tools called from the human host thread", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          const refused = yield* harness.rooms
            .ask({
              room: "daily",
              target: "blue",
              question: "please take this",
              threadId: hostThread,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "invalid_request");
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 0);
          assert.lengthOf(room.state.openAsks, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects the reserved bot name everyone, case-insensitively", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const refused = yield* harness.rooms
            .createBot({
              name: "everyone",
              persona: "",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "invalid_request");
          const mixed = yield* harness.rooms
            .createBot({
              name: "Everyone",
              persona: "",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(mixed), "invalid_request");
          const bot = yield* harness.rooms.createBot({
            name: "reviewer",
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const renamed = yield* harness.rooms
            .updateBot({ botId: bot.id, name: "everyone" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(renamed), "invalid_request");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
  it.effect("persists the pause when a room tool hits the handoff limit", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 0);
          const refused = yield* harness.rooms
            .ask({
              room: "daily",
              target: "blue",
              question: "too soon",
              threadId: redThread,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "limit");
          const room = yield* harness.rooms.getRoom(roomId);
          assert.isTrue(room.state.paused);
          assert.isTrue(room.room.paused);
          assert.strictEqual(room.state.stopReason, "handoff_limit");
          assert.lengthOf(room.state.openAsks, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("an answer closes a shared thread's open ask in every room, not only the first", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, red, blue } = yield* seed(harness.rooms, 10);
          const second = yield* harness.rooms.createRoom(roomInput(10));
          yield* harness.rooms.addMember({
            roomId: second.room.id,
            botId: red.id,
            threadId: redThread,
          });
          yield* harness.rooms.addMember({
            roomId: second.room.id,
            botId: blue.id,
            threadId: blueThread,
          });
          const asked = yield* harness.rooms.ask({
            room: second.room.id,
            target: "blue",
            question: "room two question",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "delivered");
          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            text: "room two answer",
          });
          const after = yield* harness.rooms.getRoom(second.room.id);
          assert.lengthOf(after.state.openAsks, 0);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.isTrue(
            dispatches.some(
              (message) =>
                message.threadId === redThread && message.text.includes("room two answer"),
            ),
          );
          const firstRoom = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(firstRoom.state.openAsks, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("ignores a replaced provider thread's usage so the wake counter still rotates", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId, red } = yield* seed(harness.rooms, 10, "mentions");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO room_member_sessions (
              room_id, member_id, wakes_since_rotation, delivered_bytes_since_rotation,
              rotation_count, last_rotation_at, updated_at
            ) VALUES (${roomId}, ${`bot:${red.id}`}, 24, 0, 0, NULL, '1970-01-01T00:00:00.000Z')
          `;
          yield* Ref.set(harness.providerThreadFixtures, {
            [redThread]: [
              {
                id: "pt:old",
                lastRunOrdinal: 1,
                contextUsage: { usedTokens: 100, maxTokens: 100_000 },
                updatedAt: "1970-01-01T00:00:01.000Z",
              },
              {
                id: "pt:new",
                lastRunOrdinal: null,
                contextUsage: null,
                updatedAt: "1970-01-01T00:00:02.000Z",
              },
            ],
          });
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red go on" });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.strictEqual(dispatches[0]?.freshContext, true);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("records the rotation at dispatch time, so a queued entry is not rotated twice", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10, "mentions");
          yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red first" });
          yield* TestClock.adjust("1 second");
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red second" });
          // The compaction completes after the first entry was queued but before the rotation runs.
          yield* Ref.set(harness.compactions, {
            [redThread]: ["1970-01-01T00:00:00.500Z"],
          });
          yield* Ref.update(
            harness.busy,
            (current) => new Set([...current].filter((thread) => thread !== redThread)),
          );
          yield* harness.rooms.observeMemberMessage({
            type: "run_terminal",
            threadId: redThread,
          });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 2);
          assert.strictEqual(dispatches[0]?.freshContext, true);
          assert.strictEqual(dispatches[1]?.freshContext, false);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("structured handoff schema", () => {
  const decode = Schema.decodeUnknownOption(RoomTellInput);
  const base = {
    room: "daily",
    target: "blue",
    handoff: {
      done: "the parser is ready",
      evidence: [{ kind: "file" as const, path: "src/parser.ts", commit: "a".repeat(40) }],
      openQuestions: [],
      nextStep: "review it",
    },
  };

  it.effect("accepts a complete handoff and rejects every way of being incomplete", () =>
    Effect.sync(() => {
      assert.isTrue(Option.isSome(decode(base)));
      // 缺必填项。
      assert.isTrue(Option.isNone(decode({ ...base, handoff: { ...base.handoff, done: "" } })));
      assert.isTrue(Option.isNone(decode({ ...base, handoff: { ...base.handoff, evidence: [] } })));
      assert.isTrue(Option.isNone(decode({ ...base, handoff: { ...base.handoff, nextStep: "" } })));
      // 证据指针类型不对：短提交号、空网址、未知 kind。
      assert.isTrue(
        Option.isNone(
          decode({
            ...base,
            handoff: {
              ...base.handoff,
              evidence: [{ kind: "file", path: "src/parser.ts", commit: "abc1234" }],
            },
          }),
        ),
      );
      assert.isTrue(
        Option.isNone(
          decode({
            ...base,
            handoff: { ...base.handoff, evidence: [{ kind: "url", url: "" }] },
          }),
        ),
      );
      assert.isTrue(
        Option.isNone(
          decode({
            ...base,
            handoff: { ...base.handoff, evidence: [{ kind: "workspaceDiff", diff: "x" }] },
          }),
        ),
      );
    }),
  );
});
