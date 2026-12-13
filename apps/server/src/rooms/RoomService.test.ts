// 职责：房间后端的集成测试：重启后计数与队列从表恢复、成员等待时投递进入待投队列不丢、停止后迟到提问不唤醒、I7 提议与 I8 模式上限。
// 边界：用临时 SQLite 文件跑真实迁移与 RoomService；ThreadManagementService 只用一个测试替身记录投递并声明线程忙闲。
// 不变量：同一数据库两次构建服务得到同一路由状态；确定性投递 id 使重试不会产生第二份消息。
import { assert, describe, it } from "@effect/vitest";
import {
  ThreadId,
  type ModelSelection,
  type RoomError,
  type RuntimeMode,
} from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary SQLite file on the Node filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RoomService from "./RoomService.ts";

const projectId = "project:rooms" as never;
const hostThread = ThreadId.make("thread:host");
const redThread = ThreadId.make("thread:red");
const blueThread = ThreadId.make("thread:blue");
const model = { instanceId: "claudeAgent", model: "claude-opus-5-5" } as unknown as ModelSelection;

interface Harness {
  readonly rooms: RoomService.RoomService["Service"];
  readonly dispatched: Ref.Ref<ReadonlyArray<{ readonly threadId: string; readonly text: string }>>;
  readonly busy: Ref.Ref<ReadonlySet<string>>;
  readonly waiting: Ref.Ref<ReadonlySet<string>>;
  readonly modes: Ref.Ref<Readonly<Record<string, RuntimeMode>>>;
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

const withHarness = <A, E, R>(
  file: string,
  use: (harness: Harness) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | Error, R> =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<{ threadId: string; text: string }>>([]);
    const busy = yield* Ref.make<ReadonlySet<string>>(new Set());
    const waiting = yield* Ref.make<ReadonlySet<string>>(new Set());
    const modes = yield* Ref.make<Readonly<Record<string, RuntimeMode>>>({});
    const fake: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(modes);
          return shellFor(current, threadId);
        }),
      getThreadRecords: (threadId: ThreadId) =>
        Effect.gen(function* () {
          const [running, waitingThreads] = yield* Effect.all([Ref.get(busy), Ref.get(waiting)]);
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
          } as never;
        }),
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "message.dispatch") {
            yield* Ref.update(dispatched, (current) => [
              ...current,
              { threadId: command.threadId, text: command.text },
            ]);
          }
          return { sequence: 1, storedEvents: [] } as never;
        }),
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
      return yield* use({ rooms, dispatched, busy, waiting, modes });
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
});
