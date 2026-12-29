// 职责：房间后端的集成测试：重启后计数与队列从表恢复、成员等待时投递进入待投队列不丢、停止后迟到提问不唤醒、I7 提议与 I8 模式上限。
// 边界：用临时 SQLite 文件跑真实迁移与 RoomService；ThreadManagementService 只用一个测试替身记录投递并声明线程忙闲。
// 不变量：同一数据库两次构建服务得到同一路由状态；确定性投递 id 使重试不会产生第二份消息。
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  MessageId,
  RoomId,
  RoomMemberId,
  RoomTellInput,
  ThreadId,
  directRoomId,
  roomContextBlockOf,
  roomEnvelopeText,
  roomMarkerRecord,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  ProviderDriverKind,
  ProviderInstanceId,
  type RoomError,
  type RoomOpenTell,
  type RoomPendingDelivery,
  type RoomTimelineItem,
  type ServerProvider,
  type RuntimeMode,
  type ThreadToolOverrides,
  isRuntimeModeAbove,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary SQLite file and run the project git binary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { roomDeliveryId } from "./roomRouter.ts";
import { claimSummaryRebuild } from "./roomSummary.ts";
import {
  isCausalAnswer,
  isProposalAcceptable,
  membershipsForObservedRun,
  type RoomTimelineMember,
} from "./roomTimelineIndex.ts";

import { runMigrations } from "../persistence/Migrations.ts";
import { testDatabase } from "./testDatabase.testkit.ts";
import F014RoomMemberHeartbeat from "../persistence/ForkMigrations/F014_RoomMemberHeartbeat.ts";
import { OrchestratorCommandIdConflictError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import { layerWithinBotLimit } from "./botRuntimePolicy.ts";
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
  /** The thread's mode and tool switches when the run started. */
  readonly runtimeMode: RuntimeMode;
  readonly toolOverrides: ThreadToolOverrides;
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

type ThreadCreateCommand = Extract<OrchestrationV2Command, { readonly type: "thread.create" }>;
type ThreadDeleteCommand = Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>;

interface CreatedThreadShell {
  readonly projectId: string;
  readonly title: string;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: string;
  readonly modelSelection: ModelSelection;
  readonly branch: string | null;
  readonly worktreePath: string | null;
}

interface Harness {
  readonly rooms: RoomService.RoomService["Service"];
  readonly dispatched: Ref.Ref<ReadonlyArray<DispatchedMessage>>;
  readonly threadCreates: Ref.Ref<ReadonlyArray<ThreadCreateCommand>>;
  readonly threadDeletes: Ref.Ref<ReadonlyArray<ThreadDeleteCommand>>;
  readonly shellReads: Ref.Ref<number>;
  readonly sqlCalls: () => number;
  readonly resetSqlCalls: () => void;
  readonly deferCreatedThreadShells: Ref.Ref<boolean>;
  readonly busy: Ref.Ref<ReadonlySet<string>>;
  /** The threads whose held queue was sent on. */
  readonly queueReleases: Ref.Ref<ReadonlyArray<string>>;
  readonly waiting: Ref.Ref<ReadonlySet<string>>;
  readonly modes: Ref.Ref<Readonly<Record<string, RuntimeMode>>>;
  readonly tools: Ref.Ref<Readonly<Record<string, ThreadToolOverrides>>>;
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
    branch: threadId === hostThread ? "main" : null,
    worktreePath: threadId === hostThread ? NodePath.join(NodeOS.tmpdir(), "room-host") : null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  } as never;
};

const instrumentSqlClient = (
  base: SqlClient.SqlClient,
  onQuery: () => void,
): SqlClient.SqlClient => {
  const callable = base as unknown as (...args: ReadonlyArray<unknown>) => unknown;
  return new Proxy(base, {
    apply(_target, _thisArg, args) {
      onQuery();
      return Reflect.apply(callable, base, args);
    },
    get(_target, property) {
      const value = Reflect.get(base, property, base);
      return typeof value === "function" ? value.bind(base) : value;
    },
  }) as unknown as SqlClient.SqlClient;
};

const withHarness = <A, E>(
  file: string,
  use: (harness: Harness) => Effect.Effect<A, E, SqlClient.SqlClient>,
  options: {
    readonly instrumentSql?: boolean;
    readonly emitDispatchEvents?: boolean;
    /** Runs once a message was accepted, before its sender hears back. */
    readonly afterMessage?: Effect.Effect<void>;
    /** Runs before a thread is created; a failure is the thread store refusing it. */
    readonly beforeThreadCreate?: (
      command: ThreadCreateCommand,
    ) => Effect.Effect<void, ThreadManagementService.ThreadManagementProviderInstanceDisabledError>;
    readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
    /** The agents on a machine where nobody picked a default model. */
    readonly agentsWithoutDefault?: ReadonlyArray<ServerProvider>;
  } = {},
): Effect.Effect<A, E | Error> =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<DispatchedMessage>>([]);
    const threadCreates = yield* Ref.make<ReadonlyArray<ThreadCreateCommand>>([]);
    const threadDeletes = yield* Ref.make<ReadonlyArray<ThreadDeleteCommand>>([]);
    const shellReads = yield* Ref.make(0);
    let queryCount = 0;
    const deferCreatedThreadShells = yield* Ref.make(false);
    const receipts = yield* Ref.make<ReadonlyMap<string, ThreadId>>(new Map());
    const createdThreadShells = yield* Ref.make<Readonly<Record<string, CreatedThreadShell>>>({});
    const busy = yield* Ref.make<ReadonlySet<string>>(new Set());
    const queueReleases = yield* Ref.make<ReadonlyArray<string>>([]);
    const waiting = yield* Ref.make<ReadonlySet<string>>(new Set());
    const modes = yield* Ref.make<Readonly<Record<string, RuntimeMode>>>({});
    const tools = yield* Ref.make<Readonly<Record<string, ThreadToolOverrides>>>({});
    const usage = yield* Ref.make<Readonly<Record<string, ThreadUsage>>>({});
    const compactions = yield* Ref.make<Readonly<Record<string, ReadonlyArray<string>>>>({});
    const providerThreadFixtures = yield* Ref.make<
      Readonly<Record<string, ReadonlyArray<ProviderThreadFixture>>>
    >({});
    const fake: Partial<ThreadManagementService.ThreadManagementService["Service"]> = {
      getThreadShell: (threadId: ThreadId) =>
        Effect.gen(function* () {
          yield* Ref.update(shellReads, (count) => count + 1);
          const current = yield* Ref.get(modes);
          const toolOverrides = (yield* Ref.get(tools))[threadId];
          const existing = shellFor(current, threadId);
          if (existing !== null) return { ...(existing as object), toolOverrides } as never;
          const created = (yield* Ref.get(createdThreadShells))[threadId];
          if (created === undefined) return null;
          return {
            id: threadId,
            projectId: created.projectId,
            title: created.title,
            runtimeMode: current[threadId] ?? created.runtimeMode,
            toolOverrides,
            archivedAt: null,
            deletedAt: null,
            interactionMode: created.interactionMode,
            modelSelection: created.modelSelection,
            providerInstanceId: created.modelSelection.instanceId,
            branch: created.branch,
            worktreePath: created.worktreePath,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          } as never;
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
          if (command.type === "thread.runtime-mode.set") {
            yield* Ref.update(modes, (current) => ({
              ...current,
              [command.threadId]: command.runtimeMode,
            }));
          }
          if (command.type === "thread.tool-overrides.set") {
            yield* Ref.update(tools, (current) => ({
              ...current,
              [command.threadId]: command.toolOverrides,
            }));
          }
          if (command.type === "queue.resume") {
            yield* Ref.update(queueReleases, (all) => [...all, command.threadId]);
          }
          if (command.type === "message.dispatch") {
            // Like the orchestrator: a repeated command id replays its receipt and sends nothing,
            // and one already used in another thread is refused.
            const receipt = (yield* Ref.get(receipts)).get(command.commandId);
            if (receipt !== undefined) {
              if (receipt === command.threadId) return { sequence: 1, storedEvents: [] } as never;
              return yield* new OrchestratorCommandIdConflictError({
                commandId: command.commandId,
                commandType: command.type,
                receiptThreadId: receipt,
                commandThreadId: command.threadId,
              });
            }
            yield* Ref.update(receipts, (all) =>
              new Map(all).set(command.commandId, command.threadId),
            );
            const runtimeMode =
              (yield* Ref.get(modes))[command.threadId] ??
              (yield* Ref.get(createdThreadShells))[command.threadId]?.runtimeMode ??
              "full-access";
            const toolOverrides = (yield* Ref.get(tools))[command.threadId] ?? {};
            yield* Ref.update(dispatched, (current) => [
              ...current,
              {
                threadId: command.threadId,
                text: command.text,
                freshContext: command.freshContext === true,
                runtimeMode,
                toolOverrides,
                ...(command.context === undefined ? {} : { context: command.context }),
              },
            ]);
          }
          if (command.type === "thread.delete") {
            yield* Ref.update(threadDeletes, (current) => [...current, command]);
          }
          if (command.type === "thread.create") {
            yield* options.beforeThreadCreate?.(command) ?? Effect.void;
            yield* Ref.update(threadCreates, (current) => [...current, command]);
            const deferred = yield* Ref.get(deferCreatedThreadShells);
            if (!deferred) {
              yield* Ref.update(createdThreadShells, (current) => ({
                ...current,
                [command.threadId]: {
                  projectId: command.projectId,
                  title: command.title,
                  runtimeMode: command.runtimeMode,
                  interactionMode: command.interactionMode,
                  modelSelection: command.modelSelection,
                  branch: command.branch,
                  worktreePath: command.worktreePath,
                },
              }));
            }
          }
          if (command.type === "message.dispatch") yield* options.afterMessage ?? Effect.void;
          return {
            sequence: 1,
            storedEvents:
              command.type === "message.dispatch" && options.emitDispatchEvents === true
                ? [
                    {
                      sequence: 1,
                      event: {
                        type: "message.updated",
                        payload: {
                          id: command.messageId,
                          runId: `run:${command.messageId}`,
                          createdAt: DateTime.makeUnsafe("2026-12-13T00:00:00.000Z"),
                        },
                      },
                    },
                  ]
                : [],
          } as never;
        }),
      // `start` forks the live event stream; the harness has no real orchestration stream.
      streamDomainEventsFrom: () => Stream.empty,
      ...options.threads,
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
    const baseDatabase = testDatabase(file);
    const database =
      options.instrumentSql === true
        ? Layer.effect(
            SqlClient.SqlClient,
            Effect.gen(function* () {
              const base = yield* SqlClient.SqlClient;
              return instrumentSqlClient(base, () => {
                queryCount += 1;
              });
            }),
          ).pipe(Layer.provide(baseDatabase))
        : baseDatabase;
    const secureRandom = Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
    );
    const layer = RoomService.layerWithOptions({ botsRootDir: null }).pipe(
      Layer.provide(threads),
      Layer.provide(database),
      Layer.provide(secureRandom),
      Layer.provide(
        ServerSettings.layerTest({
          defaultModelSelection: options.agentsWithoutDefault === undefined ? model : null,
        }),
      ),
      Layer.provide(
        Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
            ...registry,
            getProviders: Effect.succeed([...(options.agentsWithoutDefault ?? [])]),
          })),
        ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
      ),
    );
    return yield* Effect.gen(function* () {
      yield* runMigrations();
      const rooms = yield* RoomService.RoomService;
      return yield* use({
        rooms,
        dispatched,
        threadCreates,
        threadDeletes,
        shellReads,
        sqlCalls: () => queryCount,
        resetSqlCalls: () => {
          queryCount = 0;
        },
        deferCreatedThreadShells,
        busy,
        queueReleases,
        waiting,
        modes,
        tools,
        usage,
        compactions,
        providerThreadFixtures,
      });
    }).pipe(Effect.provide(Layer.merge(database, layer)));
  });

const tempDatabase = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-rooms-"));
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
  suffix = "",
) =>
  Effect.gen(function* () {
    const red = yield* rooms.createBot({
      name: `red${suffix}`,
      persona: "reviewer",
      defaultModel: model,
      runtimeModeLimit: "full-access",
    });
    const blue = yield* rooms.createBot({
      name: `blue${suffix}`,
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

const insertAssistantProjection = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly runId: string;
    readonly text: string;
    readonly createdAt: string;
  },
) => {
  const payload = {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    role: "assistant",
    text: input.text,
    createdBy: "agent",
    creationSource: "server",
    attachments: [],
    streaming: false,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
  return sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${input.id}, ${input.threadId}, ${input.runId}, NULL, 'assistant', 0,
      ${input.createdAt}, ${input.createdAt}, ${JSON.stringify(payload)}
    )
    ON CONFLICT(message_id) DO UPDATE SET payload_json = excluded.payload_json
  `;
};

const insertMarkedUserProjection = (
  sql: SqlClient.SqlClient,
  input: {
    readonly id: string;
    readonly threadId: ThreadId;
    readonly runId: string | null;
    readonly text: string;
    readonly context: unknown;
    readonly createdAt: string;
  },
) => {
  const payload = {
    id: input.id,
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    role: "user",
    text: input.text,
    context: input.context,
    createdBy: "user",
    creationSource: "server",
    attachments: [],
    streaming: false,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
  return sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      ${input.id}, ${input.threadId}, ${input.runId}, NULL, 'user', 0,
      ${input.createdAt}, ${input.createdAt}, ${JSON.stringify(payload)}
    )
    ON CONFLICT(message_id) DO UPDATE SET payload_json = excluded.payload_json
  `;
};

const insertTimelineRow = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly messageId: string;
    readonly threadId: ThreadId;
    readonly runId: string | null;
    readonly role: "user" | "assistant";
    readonly eventSequence: number;
    readonly createdAt: string;
    readonly sourceMessageId?: string;
  },
) =>
  sql`
    INSERT INTO room_timeline_messages (
      room_id, message_id, thread_id, run_id, role, source_message_id, event_sequence, created_at
    ) VALUES (
      ${input.roomId}, ${input.messageId}, ${input.threadId}, ${input.runId}, ${input.role},
      ${input.sourceMessageId ?? null}, ${input.eventSequence}, ${input.createdAt}
    )
    ON CONFLICT(room_id, message_id) DO UPDATE SET
      event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
      source_message_id = COALESCE(excluded.source_message_id, room_timeline_messages.source_message_id)
  `;

const insertRunOwner = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: ThreadId;
    readonly runId: string;
    readonly roomId: string;
    readonly createdAt?: string;
  },
) =>
  sql`
    INSERT OR REPLACE INTO room_timeline_run_owners (thread_id, run_id, room_id, created_at)
    VALUES (
      ${input.threadId}, ${input.runId}, ${input.roomId},
      ${input.createdAt ?? "2026-12-13T00:00:00.000Z"}
    )
  `;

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

  it.effect("ignores an unowned run but still accepts a legacy unkeyed reply in one room", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "single room question",
            threadId: redThread,
          });
          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            runId: "run:unknown",
            text: "not this run's answer",
          });
          const untouched = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(untouched.state.openAsks, 1);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 1);

          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            text: "legacy answer",
          });
          const answered = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(answered.state.openAsks, 0);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 2);
          assert.include(dispatches[1]?.text ?? "", "legacy answer");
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
                      threadId: item.threadId,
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

  it.effect("posts a status that wakes nobody, also while stopped, and refuses the host", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10);
          const before = yield* harness.rooms.getRoom(roomId);
          const posted = yield* harness.rooms.post({
            room: "daily",
            text: "  halfway through the cache audit  ",
            threadId: redThread,
          });
          yield* harness.rooms.stop(roomId);
          yield* harness.rooms.post({ room: roomId, text: "still here", threadId: redThread });
          const refused = yield* harness.rooms
            .post({ room: "daily", text: "hi", threadId: hostThread })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "invalid_request");

          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const after = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(after.state.handoffCount, before.state.handoffCount);
          assert.lengthOf(after.state.pending, 0);
          const timeline = yield* harness.rooms.timeline({ roomId });
          const posts = timeline.items.flatMap((item) => (item.type === "post" ? [item] : []));
          assert.deepStrictEqual(
            posts.map((item) => [item.messageId === posted.messageId, item.author.name, item.text]),
            [
              [true, "red", "halfway through the cache audit"],
              [false, "red", "still here"],
            ],
          );
          const cursor = yield* harness.rooms.timeline({
            roomId,
            afterSequence: timeline.latestSequence ?? 0,
          });
          assert.isTrue(cursor.items.some((item) => item.type === "post"));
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

  it.effect("routes a shared thread's answer only to the room that owns its run", () =>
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
          const sql = yield* SqlClient.SqlClient;
          yield* insertRunOwner(sql, {
            threadId: blueThread,
            runId: "run:two",
            roomId: second.room.id,
          });
          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            runId: "run:two",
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

it.effect("routes an answer only to the room that owns the run", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, red, blue } = yield* seed(harness.rooms, 10);
        const second = yield* harness.rooms.createRoom({ ...roomInput(10), name: "second" });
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
        const firstAsk = yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "first room question",
          threadId: redThread,
        });
        const secondAsk = yield* harness.rooms.ask({
          room: second.room.id,
          target: "blue",
          question: "second room question",
          threadId: redThread,
        });
        assert.strictEqual(firstAsk.status, "delivered");
        assert.strictEqual(secondAsk.status, "delivered");

        const sql = yield* SqlClient.SqlClient;
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:second",
          roomId: second.room.id,
        });
        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          runId: "run:second",
          text: "second room answer",
        });

        const firstRoom = yield* harness.rooms.getRoom(roomId);
        const secondRoom = yield* harness.rooms.getRoom(second.room.id);
        assert.lengthOf(firstRoom.state.openAsks, 1);
        assert.lengthOf(secondRoom.state.openAsks, 0);
        const dispatches = yield* Ref.get(harness.dispatched);
        assert.lengthOf(
          dispatches.filter(
            (message) =>
              message.threadId === redThread && message.text.includes("second room answer"),
          ),
          1,
        );
        assert.isFalse(
          dispatches.some(
            (message) =>
              message.threadId === redThread && message.text.includes("first room question"),
          ),
        );

        // Unknown and absent run ids must not fall back to broadcasting into both rooms.
        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          runId: "run:unknown",
          text: "unknown run answer",
        });
        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          text: "unowned answer",
        });
        const untouched = yield* harness.rooms.getRoom(roomId);
        const stillAnswered = yield* harness.rooms.getRoom(second.room.id);
        assert.lengthOf(untouched.state.openAsks, 1);
        assert.lengthOf(stillAnswered.state.openAsks, 0);
        const afterUnowned = yield* Ref.get(harness.dispatched);
        assert.lengthOf(afterUnowned, dispatches.length);
        assert.isFalse(
          afterUnowned.some(
            (message) =>
              message.text.includes("unknown run answer") ||
              message.text.includes("unowned answer"),
          ),
        );
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

const runEnded = (threadId: ThreadId) =>
  ({ type: "run.updated", threadId, payload: { id: "run:ended", status: "completed" } }) as never;

it.effect("keeps relaying after one event fails and one of a thread's rooms fails", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    let events: Stream.Stream<never> = Stream.empty;
    yield* withHarness(
      db.file,
      (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId, red, blue } = yield* seed(harness.rooms, 10);
          const second = yield* harness.rooms.createRoom({ ...roomInput(10), name: "second" });
          for (const [botId, threadId] of [
            [red.id, redThread],
            [blue.id, blueThread],
          ] as const) {
            yield* harness.rooms.addMember({ roomId: second.room.id, botId, threadId });
          }
          yield* Ref.set(harness.busy, new Set([blueThread]));
          // A thread's rooms are visited in id order, so the first one is the one that fails.
          const [broken, healthy] = [roomId, second.room.id].toSorted() as [RoomId, RoomId];
          for (const [room, question] of [
            [broken, "broken room question"],
            [healthy, "healthy room question"],
          ] as const) {
            const asked = yield* harness.rooms.ask({
              room,
              target: "blue",
              question,
              threadId: redThread,
            });
            assert.strictEqual(asked.status, "queued");
          }
          const settled = yield* Deferred.make<void>();
          events = Stream.fromEffect(
            // The first event cannot even read which rooms its thread is in.
            sql`ALTER TABLE rooms RENAME TO rooms_unreadable`.pipe(Effect.as(runEnded(redThread))),
          ).pipe(
            Stream.concat(
              Stream.fromEffect(
                Effect.gen(function* () {
                  yield* sql`ALTER TABLE rooms_unreadable RENAME TO rooms`;
                  yield* sql`
                    CREATE TRIGGER broken_room BEFORE INSERT ON room_route_state
                    WHEN NEW.room_id = ${sql.literal(`'${broken}'`)}
                    BEGIN SELECT RAISE(ABORT, 'broken room'); END
                  `;
                  yield* Ref.set(harness.busy, new Set());
                  return runEnded(blueThread);
                }),
              ),
            ),
            Stream.orDie,
            Stream.ensuring(Deferred.succeed(settled, undefined)),
          );
          yield* Effect.scoped(harness.rooms.start().pipe(Effect.andThen(Deferred.await(settled))));
          const texts = (yield* Ref.get(harness.dispatched)).map((message) => message.text);
          assert.isTrue(texts.some((text) => text.includes("healthy room question")));
          assert.lengthOf((yield* harness.rooms.getRoom(broken)).state.pending, 1);
          assert.lengthOf((yield* harness.rooms.getRoom(healthy)).state.pending, 0);
        }),
      { threads: { streamDomainEventsFrom: () => events } },
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect.each(["ask", "nudge"] as const)(
  "after a skipped answer, a run started by an %s answers only its own question",
  (kind) =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const { roomId } = yield* seed(harness.rooms, 10);
            const green = yield* harness.rooms.createBot({
              name: "green",
              persona: "planner",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            });
            const withGreen = yield* harness.rooms.addMember({ roomId, botId: green.id });
            const greenThread = withGreen.members.find((m) => m.botId === green.id)!.threadId;
            const openAsks = harness.rooms
              .getRoom(roomId)
              .pipe(Effect.map((room) => room.state.openAsks));
            const answersTo = (threadId: ThreadId) =>
              Ref.get(harness.dispatched).pipe(
                Effect.map((sent) =>
                  sent.filter((m) => m.threadId === threadId).map((m) => m.text),
                ),
              );
            const createdAt = "2100-01-01T00:00:00.000Z";
            const projectQuestion = (id: string, runId: string, markerKind: string) =>
              insertMarkedUserProjection(sql, {
                id,
                threadId: blueThread,
                runId,
                text: "question",
                context: {
                  version: 1,
                  records: [{ kind: "n9-room", payload: { roomId, kind: markerKind } }],
                },
                createdAt,
              });
            const say = (runId: string, text: string) =>
              harness.rooms.observeMemberMessage({
                type: "assistant_message",
                threadId: blueThread,
                runId,
                text,
              });

            yield* harness.rooms.ask({
              room: "daily",
              target: "blue",
              question: "Q-RED",
              threadId: redThread,
            });
            yield* Ref.set(harness.busy, new Set([blueThread]));
            yield* harness.rooms.ask({
              room: "daily",
              target: "blue",
              question: "Q-GREEN",
              threadId: greenThread,
            });
            const [redAsk, greenAsk] = yield* openAsks;
            const redRun = `run:${redAsk!.askId}`;
            yield* projectQuestion(redAsk!.askId, redRun, "ask");

            yield* insertAssistantProjection(sql, {
              id: "room:red-answer",
              threadId: blueThread,
              runId: redRun,
              text: "ANSWER-FOR-RED",
              createdAt,
            });
            yield* sql`ALTER TABLE room_route_state RENAME TO room_route_state_unreadable`;
            yield* say(redRun, "ANSWER-FOR-RED");
            yield* sql`ALTER TABLE room_route_state_unreadable RENAME TO room_route_state`;

            yield* Ref.set(harness.busy, new Set());
            yield* harness.rooms.observeMemberMessage({
              type: "run_terminal",
              threadId: blueThread,
              runId: redRun,
            });
            yield* projectQuestion(greenAsk!.askId, `run:${greenAsk!.askId}`, "ask");
            let greenRun = `run:${greenAsk!.askId}`;
            if (kind === "nudge") {
              const nudgeId = roomDeliveryId(
                roomId,
                `nudge:${greenAsk!.askId}`,
                greenAsk!.targetMemberId,
              );
              greenRun = "run:nudge";
              yield* projectQuestion(nudgeId, greenRun, "nudge");
              yield* insertTimelineRow(sql, {
                roomId,
                messageId: nudgeId,
                threadId: blueThread,
                runId: greenRun,
                role: "user",
                eventSequence: 2,
                createdAt,
              });
              yield* insertRunOwner(sql, { threadId: blueThread, runId: greenRun, roomId });
            }
            yield* say(greenRun, "ANSWER-FOR-GREEN");
            // The question is closed now; more output from its run must not close the other one.
            yield* say(greenRun, "MORE-FOR-GREEN");

            assert.deepStrictEqual(
              (yield* openAsks).map((ask) => ask.askId),
              [redAsk!.askId],
            );
            assert.lengthOf(yield* answersTo(redThread), 0);
            const toGreen = yield* answersTo(greenThread);
            assert.lengthOf(toGreen, 1);
            assert.include(toGreen[0], "ANSWER-FOR-GREEN");

            // A restart finds the skipped answer behind the newer one that belongs to green.
            for (const [messageId, runId, eventSequence] of [
              ["room:red-answer", redRun, 3],
              ["room:z-green-answer", greenRun, 4],
            ] as const) {
              yield* insertTimelineRow(sql, {
                roomId,
                messageId,
                threadId: blueThread,
                runId,
                role: "assistant",
                eventSequence,
                createdAt,
              });
            }
            yield* insertAssistantProjection(sql, {
              id: "room:z-green-answer",
              threadId: blueThread,
              runId: greenRun,
              text: "ANSWER-FOR-GREEN",
              createdAt: "2100-01-01T00:00:01.000Z",
            });
            yield* Effect.scoped(harness.rooms.start());
            assert.lengthOf(yield* openAsks, 0);
            const toRed = yield* answersTo(redThread);
            assert.lengthOf(toRed, 1);
            assert.include(toRed[0], "ANSWER-FOR-RED");
          }),
        { emitDispatchEvents: true },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
);

it.effect("drops an assistant reply when the legacy fallback names two rooms", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, red, blue } = yield* seed(harness.rooms, 10);
        const second = yield* harness.rooms.createRoom({ ...roomInput(10), name: "second" });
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
        yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "first fallback question",
          threadId: redThread,
        });
        yield* harness.rooms.ask({
          room: second.room.id,
          target: "blue",
          question: "second fallback question",
          threadId: redThread,
        });
        const sql = yield* SqlClient.SqlClient;
        for (const targetRoomId of [roomId, second.room.id]) {
          yield* insertTimelineRow(sql, {
            roomId: targetRoomId,
            messageId: `room:ambiguous-${targetRoomId}`,
            threadId: blueThread,
            runId: "run:ambiguous",
            role: "user",
            eventSequence: 5,
            createdAt: "2026-12-13T00:00:05.000Z",
          });
        }
        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          runId: "run:ambiguous",
          text: "ambiguous answer",
        });
        const firstRoom = yield* harness.rooms.getRoom(roomId);
        const secondRoom = yield* harness.rooms.getRoom(second.room.id);
        assert.lengthOf(firstRoom.state.openAsks, 1);
        assert.lengthOf(secondRoom.state.openAsks, 1);
        assert.lengthOf(yield* Ref.get(harness.dispatched), 2);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("refuses a stale proposal whose author was removed and drops its index rows", () =>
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

        const sql = yield* SqlClient.SqlClient;
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: proposal!.deliveryId,
          threadId: redThread,
          runId: "run:red",
          role: "user",
          eventSequence: 1,
          createdAt: "2026-12-13T00:00:00.000Z",
        });
        yield* insertRunOwner(sql, {
          threadId: redThread,
          runId: "run:red",
          roomId,
        });
        yield* harness.rooms.removeMember({
          roomId,
          memberId: RoomMemberId.make(`bot:${red.id}`),
        });
        // Simulate an older state row that still carries the removed author's proposal.
        yield* sql`
            UPDATE room_route_state
            SET pending_json = ${JSON.stringify([proposal])}
            WHERE room_id = ${roomId}
          `;
        const refused = yield* harness.rooms
          .acceptPending({ roomId, deliveryId: proposal!.deliveryId })
          .pipe(Effect.flip);
        assert.strictEqual(errorCode(refused), "not_found");
        assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
        const after = yield* harness.rooms.getRoom(roomId);
        assert.isUndefined(
          after.state.pending.find((entry) => entry.deliveryId === proposal!.deliveryId),
        );
        const indexRows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_timeline_messages
            WHERE room_id = ${roomId} AND thread_id = ${redThread}
          `;
        const owners = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_timeline_run_owners
            WHERE room_id = ${roomId} AND thread_id = ${redThread}
          `;
        assert.strictEqual(indexRows[0]?.count, 0);
        assert.strictEqual(owners[0]?.count, 0);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("rejects a stale answer proposal whose author was removed", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, blue } = yield* seed(harness.rooms, 10);
        yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
          ...current,
          [redThread]: "full-access",
          [blueThread]: "approval-required",
        }));
        const asked = yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "who owns the cache?",
          threadId: redThread,
        });
        assert.strictEqual(asked.status, "delivered");
        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          text: "the cache is owned by red",
        });
        const before = yield* harness.rooms.getRoom(roomId);
        const proposal = before.state.pending.find(
          (entry) => entry.kind === "answer" && entry.status === "proposal",
        );
        assert.isDefined(proposal);
        assert.strictEqual(proposal!.author.kind, "bot");
        assert.strictEqual(
          proposal!.author.kind === "bot" ? proposal!.author.botId : null,
          blue.id,
        );

        yield* harness.rooms.removeMember({
          roomId,
          memberId: RoomMemberId.make(`bot:${blue.id}`),
        });
        const after = yield* harness.rooms.getRoom(roomId);
        assert.isUndefined(
          after.state.pending.find((entry) => entry.deliveryId === proposal!.deliveryId),
        );

        // Simulate an older state row that still carries the removed answer author's proposal.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          UPDATE room_route_state
          SET pending_json = ${JSON.stringify([proposal])}
          WHERE room_id = ${roomId}
        `;
        const refused = yield* harness.rooms
          .acceptPending({ roomId, deliveryId: proposal!.deliveryId })
          .pipe(Effect.flip);
        assert.strictEqual(errorCode(refused), "not_found");
        const pruned = yield* harness.rooms.getRoom(roomId);
        assert.isUndefined(
          pruned.state.pending.find((entry) => entry.deliveryId === proposal!.deliveryId),
        );
        assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("ignores a late answer after stop without dispatching or moving the epoch", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId } = yield* seed(harness.rooms, 10);
        yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "is the cache safe?",
          threadId: redThread,
        });
        const beforeStop = yield* harness.rooms.getRoom(roomId);
        yield* harness.rooms.stop(roomId);
        const stopped = yield* harness.rooms.getRoom(roomId);
        assert.strictEqual(stopped.state.epoch, beforeStop.state.epoch + 1);
        const sql = yield* SqlClient.SqlClient;
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:late",
          roomId,
        });
        const dispatchedBefore = (yield* Ref.get(harness.dispatched)).length;

        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          runId: "run:late",
          text: "late answer",
        });
        const after = yield* harness.rooms.getRoom(roomId);
        assert.strictEqual(after.state.handoffCount, stopped.state.handoffCount);
        assert.strictEqual(after.state.epoch, stopped.state.epoch);
        assert.lengthOf(after.state.openAsks, 0);
        assert.strictEqual((yield* Ref.get(harness.dispatched)).length, dispatchedBefore);

        const lateAsk = yield* harness.rooms
          .ask({
            room: "daily",
            target: "blue",
            question: "late ask",
            threadId: redThread,
          })
          .pipe(Effect.flip);
        assert.strictEqual(errorCode(lateAsk), "paused");
        assert.strictEqual((yield* Ref.get(harness.dispatched)).length, dispatchedBefore);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("recovers only answers whose event sequence is after the ask delivery", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId } = yield* seed(harness.rooms, 10);
        yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "causal question",
          threadId: redThread,
        });
        const room = yield* harness.rooms.getRoom(roomId);
        const ask = room.state.openAsks[0]!;
        const sql = yield* SqlClient.SqlClient;
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: ask.askId,
          threadId: blueThread,
          runId: "run:ask",
          role: "user",
          eventSequence: 10,
          createdAt: ask.createdAt,
        });
        const afterAsk = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(ask.createdAt), { seconds: 1 }),
        );
        yield* insertAssistantProjection(sql, {
          id: "room:early-answer",
          threadId: blueThread,
          runId: "run:early",
          text: "answer from before delivery",
          createdAt: afterAsk,
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:early-answer",
          threadId: blueThread,
          runId: "run:early",
          role: "assistant",
          eventSequence: 9,
          createdAt: afterAsk,
        });
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:early",
          roomId,
        });
        yield* Effect.scoped(harness.rooms.start());
        const stillOpen = yield* harness.rooms.getRoom(roomId);
        assert.lengthOf(stillOpen.state.openAsks, 1);
        assert.strictEqual(stillOpen.state.handoffCount, 1);

        // The delivery event itself is not causal: equality must stay unanswered.
        const equalCreatedAt = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(ask.createdAt), { seconds: 1, milliseconds: 500 }),
        );
        yield* insertAssistantProjection(sql, {
          id: "room:equal-answer",
          threadId: blueThread,
          runId: "run:equal",
          text: "answer at the delivery event",
          createdAt: equalCreatedAt,
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:equal-answer",
          threadId: blueThread,
          runId: "run:equal",
          role: "assistant",
          eventSequence: 10,
          createdAt: equalCreatedAt,
        });
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:equal",
          roomId,
        });
        yield* Effect.scoped(harness.rooms.start());
        const equalIgnored = yield* harness.rooms.getRoom(roomId);
        assert.lengthOf(equalIgnored.state.openAsks, 1);
        assert.strictEqual(equalIgnored.state.handoffCount, 1);

        yield* insertAssistantProjection(sql, {
          id: "room:late-answer",
          threadId: blueThread,
          runId: "run:late",
          text: "answer after delivery",
          createdAt: DateTime.formatIso(
            DateTime.add(DateTime.makeUnsafe(ask.createdAt), { seconds: 2 }),
          ),
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:late-answer",
          threadId: blueThread,
          runId: "run:late",
          role: "assistant",
          eventSequence: 11,
          createdAt: "2026-12-13T00:00:02.000Z",
        });
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:late",
          roomId,
        });
        yield* Effect.scoped(harness.rooms.start());
        const answered = yield* harness.rooms.getRoom(roomId);
        assert.lengthOf(answered.state.openAsks, 0);
        assert.strictEqual(answered.state.handoffCount, 2);
        const dispatches = yield* Ref.get(harness.dispatched);
        assert.isTrue(
          dispatches.some(
            (message) =>
              message.threadId === redThread && message.text.includes("answer after delivery"),
          ),
        );
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("property: the real cursor read is the strict suffix of the full timeline", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId } = yield* seed(harness.rooms, 10);
        const sql = yield* SqlClient.SqlClient;
        const sequences = [2, 5, 9, 14];
        const seedPayload = {
          id: "room:seed-user",
          threadId: blueThread,
          runId: "run:base",
          nodeId: null,
          role: "user",
          text: "seed",
          context: {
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
          },
          createdBy: "user",
          creationSource: "server",
          attachments: [],
          streaming: false,
          createdAt: "2026-12-13T00:00:00.000Z",
          updatedAt: "2026-12-13T00:00:00.000Z",
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            'room:seed-user', ${blueThread}, 'run:base', NULL, 'user', 0,
            '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', ${JSON.stringify(seedPayload)}
          )
        `;
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:seed-user",
          threadId: blueThread,
          runId: "run:base",
          role: "user",
          eventSequence: 1,
          createdAt: "2026-12-13T00:00:00.000Z",
          sourceMessageId: "msg:source",
        });
        for (const sequence of sequences) {
          const id = `room:message-${sequence}`;
          const createdAt = `2026-12-13T00:00:${String(sequence).padStart(2, "0")}.000Z`;
          yield* insertAssistantProjection(sql, {
            id,
            threadId: blueThread,
            runId: "run:base",
            text: `message ${sequence}`,
            createdAt,
          });
          yield* insertTimelineRow(sql, {
            roomId,
            messageId: id,
            threadId: blueThread,
            runId: "run:base",
            role: "assistant",
            eventSequence: sequence,
            createdAt,
          });
        }
        const full = yield* harness.rooms.timeline({ roomId });
        assert.strictEqual(full.latestSequence, Math.max(...sequences));
        assert.deepStrictEqual(
          full.items.flatMap((item) => (item.type === "message" ? [item.messageId] : [])),
          sequences.map((sequence) => `room:message-${sequence}`),
        );
        const pageOne = yield* harness.rooms.timeline({
          roomId,
          afterSequence: 1,
          limit: 2,
        });
        assert.deepStrictEqual(
          pageOne.items.flatMap((item) => (item.type === "message" ? [item.messageId] : [])),
          ["room:message-2", "room:message-5"],
        );
        assert.strictEqual(pageOne.latestSequence, 5);
        const pageTwo = yield* harness.rooms.timeline({
          roomId,
          afterSequence: pageOne.latestSequence,
          limit: 2,
        });
        assert.deepStrictEqual(
          pageTwo.items.flatMap((item) => (item.type === "message" ? [item.messageId] : [])),
          ["room:message-9", "room:message-14"],
        );
        assert.strictEqual(pageTwo.latestSequence, 14);
        const pageThree = yield* harness.rooms.timeline({
          roomId,
          afterSequence: pageTwo.latestSequence,
          limit: 2,
        });
        assert.deepStrictEqual(pageThree.items, []);
        assert.strictEqual(pageThree.latestSequence, 14);
        const reads = new Map<
          number,
          { readonly ids: ReadonlyArray<string>; readonly latest: number }
        >();
        for (let cursor = 0; cursor <= 30; cursor += 1) {
          const result = yield* harness.rooms.timeline({ roomId, afterSequence: cursor });
          reads.set(cursor, {
            ids: result.items.flatMap((item) => (item.type === "message" ? [item.messageId] : [])),
            latest: result.latestSequence ?? 0,
          });
        }
        fc.assert(
          fc.property(fc.integer({ min: 0, max: 30 }), (cursor) => {
            const read = reads.get(cursor)!;
            assert.deepStrictEqual(
              read.ids,
              sequences
                .filter((sequence) => sequence > cursor)
                .map((sequence) => `room:message-${sequence}`),
            );
            assert.strictEqual(read.latest, Math.max(cursor, Math.max(...sequences)));
          }),
          { numRuns: 100 },
        );
        fc.assert(
          fc.property(
            fc.integer({ min: 0, max: 30 }),
            fc.integer({ min: 0, max: 30 }),
            (left, right) => {
              const lower = reads.get(Math.min(left, right))!;
              const upper = reads.get(Math.max(left, right))!;
              assert.strictEqual(new Set(lower.ids).size, lower.ids.length);
              assert.deepStrictEqual(
                lower.ids.slice(lower.ids.length - upper.ids.length),
                upper.ids,
              );
              assert.strictEqual(reads.get(0)!.ids.length, sequences.length);
            },
          ),
          { numRuns: 100 },
        );
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("property: cursor windows concatenate exactly to the full message history", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, red, blue } = yield* seed(harness.rooms, 10, "mentions");
        const sql = yield* SqlClient.SqlClient;
        for (let index = 0; index < 5; index += 1) {
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              command_id, causation_event_id, correlation_id, actor_kind, payload_json,
              metadata_json, application_event_version
            ) VALUES (
              ${`event:cursor-base:${index}`}, 'thread', 'thread:noise', ${index},
              'message.updated', '2026-12-13T00:00:05.000Z', NULL, NULL, NULL, 'server',
              '{}', '{}', 1
            )
          `;
        }
        yield* harness.rooms.postHumanMessage({ roomId, text: "hello" });
        const room = yield* harness.rooms.getRoom(roomId);
        const utterance = room.state.humanUtterances[0]!;
        assert.strictEqual(utterance.eventSequence, 5);
        const redMemberId = RoomMemberId.make(`bot:${red.id}`);
        const humanCopyId = roomDeliveryId(roomId, "human:1", redMemberId);
        yield* insertMarkedUserProjection(sql, {
          id: humanCopyId,
          threadId: redThread,
          runId: null,
          text: "[Room daily] User: hello",
          context: {
            version: 1,
            records: [
              roomMarkerRecord(
                {
                  roomId: RoomId.make(roomId),
                  epoch: 0,
                  kind: "human",
                  utteranceNumber: 1,
                  author: { kind: "human", name: "User" },
                  sourceMessageId: utterance.messageId,
                },
                "daily",
              ),
            ],
          },
          createdAt: "2026-12-13T00:00:06.000Z",
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: humanCopyId,
          threadId: redThread,
          runId: null,
          role: "user",
          eventSequence: 6,
          createdAt: "2026-12-13T00:00:06.000Z",
          sourceMessageId: utterance.messageId,
        });
        const sharedSource = MessageId.make("source:shared-bot");
        yield* insertMarkedUserProjection(sql, {
          id: "room:bot-copy-red",
          threadId: redThread,
          runId: null,
          text: "shared bot update",
          context: {
            version: 1,
            records: [
              roomMarkerRecord(
                {
                  roomId: RoomId.make(roomId),
                  epoch: 0,
                  kind: "ask",
                  author: { kind: "bot", botId: blue.id, name: "blue" },
                  sourceMessageId: sharedSource,
                },
                "daily",
              ),
            ],
          },
          createdAt: "2026-12-13T00:00:07.000Z",
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:bot-copy-red",
          threadId: redThread,
          runId: null,
          role: "user",
          eventSequence: 7,
          createdAt: "2026-12-13T00:00:07.000Z",
          sourceMessageId: sharedSource,
        });
        yield* insertMarkedUserProjection(sql, {
          id: "room:bot-copy-blue",
          threadId: blueThread,
          runId: null,
          text: "shared bot update",
          context: {
            version: 1,
            records: [
              roomMarkerRecord(
                {
                  roomId: RoomId.make(roomId),
                  epoch: 0,
                  kind: "ask",
                  author: { kind: "bot", botId: red.id, name: "red" },
                  sourceMessageId: sharedSource,
                },
                "daily",
              ),
            ],
          },
          createdAt: "2026-12-13T00:00:08.000Z",
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:bot-copy-blue",
          threadId: blueThread,
          runId: null,
          role: "user",
          eventSequence: 8,
          createdAt: "2026-12-13T00:00:08.000Z",
          sourceMessageId: sharedSource,
        });

        const messageItems = (items: ReadonlyArray<RoomTimelineItem>) =>
          items.filter(
            (item): item is Extract<RoomTimelineItem, { readonly type: "message" }> =>
              item.type === "message",
          );
        const full = yield* harness.rooms.timeline({ roomId });
        const fullMessages = messageItems(full.items);
        assert.deepStrictEqual(
          fullMessages.map((item) => item.messageId),
          [utterance.messageId, "room:bot-copy-red"],
        );

        // 边界 >= 重放：afterSequence=5 会带回归属序号 5 的人类发言（客户端按 messageId 幂等去重），
        // 而其滞后副本仍被 200 条发言窗口挡住，不会重复出现。
        const afterFive = yield* harness.rooms.timeline({ roomId, afterSequence: 5 });
        assert.deepStrictEqual(
          messageItems(afterFive.items).map((item) => item.messageId),
          [utterance.messageId, "room:bot-copy-red"],
        );

        const windows = new Map<
          number,
          ReadonlyArray<Extract<RoomTimelineItem, { readonly type: "message" }>>
        >();
        for (let cursor = 0; cursor <= 10; cursor += 1) {
          const window = yield* harness.rooms.timeline({ roomId, afterSequence: cursor });
          windows.set(cursor, messageItems(window.items));
        }
        fc.assert(
          fc.property(fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 6 }), (rawSplits) => {
            const splits = [...new Set([0, ...rawSplits, 10])].sort((left, right) => left - right);
            const concatenated = splits
              .slice(1)
              .flatMap((upper, index) =>
                windows
                  .get(splits[index]!)!
                  .filter(
                    (item) => (item as { readonly eventSequence: number }).eventSequence <= upper,
                  ),
              );
            const merged = new Map<string, (typeof fullMessages)[number]>();
            for (const item of concatenated) {
              if (!merged.has(item.messageId)) merged.set(item.messageId, item);
            }
            assert.deepStrictEqual([...merged.values()], fullMessages);
          }),
          { numRuns: 100 },
        );
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("counts an undecodable structured handoff as a correction", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        yield* seed(harness.rooms, 10);
        const tell = (handoff: unknown) =>
          harness.rooms
            .tell({
              room: "daily",
              target: "blue",
              threadId: redThread,
              handoff,
            } as never)
            .pipe(Effect.flip);
        const incomplete = yield* tell({ done: "", evidence: [] });
        assert.strictEqual(errorCode(incomplete), "invalid_request");
        assert.include(incomplete.message, "Correction 1");
        const shortSha = yield* tell({
          done: "x",
          evidence: [{ kind: "file", path: "src/parser.ts", commit: "abc1234" }],
          openQuestions: [],
          nextStep: "x",
        });
        assert.include(shortSha.message, "Correction 2");
        const padded = yield* tell({
          done: "x",
          evidence: [{ kind: "file", path: "src/parser.ts", commit: `${"a".repeat(39)} ` }],
          openQuestions: [],
          nextStep: "x",
        });
        assert.include(padded.message, "Correction 3");
        const traversal = yield* tell({
          done: "x",
          evidence: [{ kind: "file", path: "../../secret", commit: `${"../".repeat(13)}a` }],
          openQuestions: [],
          nextStep: "x",
        });
        assert.include(traversal.message, "Correction 4");
        assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("counts missing file evidence as a correction and accepts a real commit", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        yield* seed(harness.rooms, 10);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
            INSERT OR REPLACE INTO projection_projects (
              project_id, title, workspace_root, default_model_selection_json, scripts_json,
              created_at, updated_at, deleted_at
            ) VALUES (
              'project:rooms', 'Rooms', ${process.cwd()}, NULL, '[]',
              '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL
            )
          `;
        const missing = yield* harness.rooms
          .tell({
            room: "daily",
            target: "blue",
            threadId: redThread,
            handoff: {
              done: "committed work",
              evidence: [{ kind: "file", path: "src/parser.ts", commit: "a".repeat(40) }],
              openQuestions: [],
              nextStep: "review",
            },
          })
          .pipe(Effect.flip);
        assert.strictEqual(errorCode(missing), "invalid_request");
        assert.include(missing.message, "Correction 1");
        assert.lengthOf(yield* Ref.get(harness.dispatched), 0);

        const outside = yield* harness.rooms
          .tell({
            room: "daily",
            target: "blue",
            threadId: redThread,
            handoff: {
              done: "wrong pointer",
              evidence: [
                {
                  kind: "message",
                  threadId: ThreadId.make("thread:outside"),
                  messageId: MessageId.make("message:outside"),
                },
              ],
              openQuestions: [],
              nextStep: "review",
            },
          })
          .pipe(Effect.flip);
        assert.include(outside.message, "Correction 2");
        assert.lengthOf(yield* Ref.get(harness.dispatched), 0);

        const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
          encoding: "utf8",
        }).trim();
        const delivered = yield* harness.rooms.tell({
          room: "daily",
          target: "blue",
          threadId: redThread,
          handoff: {
            done: "committed work",
            evidence: [{ kind: "file", path: "src/parser.ts", commit: head }],
            openQuestions: [],
            nextStep: "review",
          },
        });
        assert.strictEqual(delivered.status, "delivered");
        assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("reuses a stale stored summary on delivery and rebuilds off the hot path", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId } = yield* seed(harness.rooms, 10, "mentions");
        yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
        yield* harness.rooms.postHumanMessage({ roomId, text: "@red queued work" });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
            INSERT OR REPLACE INTO room_summaries (
              room_id, text, watermark_message_count, watermark_message_id,
              covered_message_bytes, summary_bytes, pointers_json, open_ask_ids_json, generated_at
            ) VALUES (
              ${roomId}, '<room_summary covered="0">STALE-SENTINEL</room_summary>', 0, NULL,
              0, 44, '[]', '[]', '2026-12-13T00:00:00.000Z'
            )
          `;
        yield* Ref.update(
          harness.busy,
          (current) => new Set([...current].filter((thread) => thread !== redThread)),
        );
        const before = (yield* Ref.get(harness.dispatched)).length;
        yield* harness.rooms.observeMemberMessage({
          type: "run_terminal",
          threadId: redThread,
        });
        const dispatches = yield* Ref.get(harness.dispatched);
        assert.lengthOf(dispatches, before + 1);
        const block = roomContextBlockOf(
          dispatches.at(-1)?.context as OrchestrationMessageContext | undefined,
        );
        assert.isNotNull(block);
        assert.include(block!.text, "STALE-SENTINEL");
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("lets a detached summary rebuild settle when stop() closes the room", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId } = yield* seed(harness.rooms, 10, "mentions");
        yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
        yield* harness.rooms.postHumanMessage({ roomId, text: "@red queued work" });
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT OR REPLACE INTO room_summaries (
            room_id, text, watermark_message_count, watermark_message_id,
            covered_message_bytes, summary_bytes, pointers_json, open_ask_ids_json, generated_at
          ) VALUES (
            ${roomId}, '<room_summary covered="0">STALE-SENTINEL</room_summary>', 0, NULL,
            0, 44, '[]', '[]', '2026-12-13T00:00:00.000Z'
          )
        `;
        yield* Ref.update(
          harness.busy,
          (current) => new Set([...current].filter((thread) => thread !== redThread)),
        );
        yield* harness.rooms.observeMemberMessage({
          type: "run_terminal",
          threadId: redThread,
        });
        yield* harness.rooms.stop(roomId);
        const context = yield* harness.rooms.context(roomId);
        assert.isNotNull(context.summary);
        assert.include(context.summary!.text, "paused: yes");
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("falls back to format-only commit checks when the project has no workspace", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        yield* seed(harness.rooms, 10);
        const delivered = yield* harness.rooms.tell({
          room: "daily",
          target: "blue",
          threadId: redThread,
          handoff: {
            done: "no workspace here",
            evidence: [{ kind: "file", path: "src/parser.ts", commit: "b".repeat(40) }],
            openQuestions: [],
            nextStep: "review",
          },
        });
        assert.strictEqual(delivered.status, "delivered");
        assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("property: summary rebuilds are single-flight per room", () =>
  Effect.sync(() => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("room:a", "room:b", "room:c"), { maxLength: 30 }),
        (attempts) => {
          const inFlight = new Set<string>();
          const claimed = attempts.filter((roomId) => claimSummaryRebuild(inFlight, roomId));
          const unique = new Set(attempts);
          assert.strictEqual(claimed.length, unique.size);
          assert.strictEqual(new Set(claimed).size, claimed.length);
          for (const roomId of unique) {
            assert.isTrue(claimed.includes(roomId));
            inFlight.delete(roomId);
            assert.isTrue(claimSummaryRebuild(inFlight, roomId));
          }
        },
      ),
      { numRuns: 100 },
    );
  }),
);

it.effect("property: a run observation can only select its owning room", () =>
  Effect.sync(() => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            roomId: fc.constantFrom("room:a", "room:b", "room:c"),
            memberId: fc.nat(),
          }),
          { maxLength: 30 },
        ),
        fc.option(fc.constantFrom("room:a", "room:b", "room:c"), { nil: null }),
        (rows, owner) => {
          const selected = membershipsForObservedRun(rows, owner, (row) => row.roomId);
          if (owner === null) {
            assert.deepStrictEqual(selected, rows.length === 1 ? rows : []);
            return;
          }
          assert.isTrue(selected.every((row) => row.roomId === owner));
          assert.strictEqual(selected.length, rows.filter((row) => row.roomId === owner).length);
        },
      ),
      { numRuns: 100 },
    );
  }),
);

it.effect("property: causal answers require an event sequence after delivery", () =>
  Effect.sync(() => {
    fc.assert(
      fc.property(
        fc.option(fc.integer({ max: 10_000 }), { nil: null }),
        fc.option(fc.integer({ max: 10_000 }), { nil: null }),
        fc.integer({ max: 10_000 }),
        fc.integer({ max: 10_000 }),
        (askDeliveredSequence, answerEventSequence, askAt, answerAt) => {
          const accepted = isCausalAnswer({
            askDeliveredSequence,
            answerEventSequence,
            askCreatedAt: DateTime.formatIso(DateTime.makeUnsafe(askAt)),
            answerCreatedAt: DateTime.formatIso(DateTime.makeUnsafe(answerAt)),
          });
          const expected =
            askDeliveredSequence === null
              ? answerAt > askAt
              : answerEventSequence !== null && answerEventSequence > askDeliveredSequence;
          assert.strictEqual(accepted, expected);
        },
      ),
      { numRuns: 100 },
    );
  }),
);

it.effect("property: proposals from removed authors or senders are never acceptable", () =>
  Effect.sync(() => {
    const red = BotId.make("bot:red");
    const members: ReadonlyArray<RoomTimelineMember> = [
      { memberId: RoomMemberId.make("bot:red"), kind: "bot", botId: red },
      { memberId: RoomMemberId.make("human:host"), kind: "human", botId: null },
    ];
    fc.assert(
      fc.property(
        fc.constantFrom<RoomPendingDelivery["author"]>(
          { kind: "bot", botId: red, name: "red" },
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
            (author.kind === "human" || author.botId === red) &&
            (senderMemberId === undefined || senderMemberId === RoomMemberId.make("bot:red"));
          assert.strictEqual(accepted, expected);
        },
      ),
      { numRuns: 100 },
    );
  }),
);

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

describe("room bot concurrent operations", () => {
  it.effect("serializes 20 concurrent list, note and bot updates without losing data", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const bot = yield* harness.rooms.createBot({
            name: "stress-bot",
            persona: "initial",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const jobs = Array.from({ length: 20 }, (_, index) =>
            Effect.gen(function* () {
              const listed = yield* harness.rooms.listBots();
              const note = yield* harness.rooms.addBotNote({
                botId: bot.id,
                text: `stress note ${index}\nsecond line`,
                source: "person",
              });
              yield* harness.rooms.updateBotNote({
                botId: bot.id,
                noteId: note.noteId,
                text: `stress note ${index} edited`,
              });
              yield* harness.rooms.updateBot({
                botId: bot.id,
                name: `stress-bot-${index}`,
                persona: `persona ${index}`,
              });
              if (index % 2 === 0) {
                yield* harness.rooms.removeBotNote({
                  botId: bot.id,
                  noteId: note.noteId,
                });
              }
              return listed.bots.length;
            }),
          );
          const counts = yield* Effect.all(jobs, { concurrency: 20 });
          assert.lengthOf(counts, 20);
          const notes = yield* harness.rooms.listBotNotes(bot.id);
          assert.lengthOf(notes, 10);
          for (const note of notes) {
            assert.isFalse(note.text.includes("\n"));
            assert.match(note.text, /^stress note \d+ edited$/u);
          }
          const finalBot = (yield* harness.rooms.listBots()).bots.find(
            (candidate) => candidate.id === bot.id,
          );
          assert.isDefined(finalBot);
          assert.match(finalBot?.persona ?? "", /^persona \d+$/u);
          assert.match(finalBot?.name ?? "", /^stress-bot-\d+$/u);
        }),
      ).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(db.dir, { recursive: true, force: true }))),
      );
    }),
  );
});

describe("room member thread creation and Unicode bots", () => {
  it.effect(
    "creates a member thread when threadId is omitted and exposes the member immediately",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const bot = yield* harness.rooms.createBot({
              name: "red",
              persona: "reviewer",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            });
            const room = yield* harness.rooms.createRoom(roomInput(5, "mentions"));
            const summary = yield* harness.rooms.addMember({ roomId: room.room.id, botId: bot.id });
            const creates = yield* Ref.get(harness.threadCreates);
            assert.lengthOf(creates, 1);
            const create = creates[0]!;
            assert.strictEqual(create.title, "red · daily");
            assert.isTrue(create.titleRenamed);
            assert.strictEqual(create.projectId, projectId);
            assert.deepStrictEqual(create.modelSelection, bot.defaultModel);
            assert.strictEqual(create.runtimeMode, "full-access");
            assert.strictEqual(create.interactionMode, "default");
            assert.strictEqual(create.branch, "main");
            assert.strictEqual(create.worktreePath, NodePath.join(NodeOS.tmpdir(), "room-host"));
            const member = summary.members.find((candidate) => candidate.kind === "bot");
            assert.isDefined(member);
            assert.strictEqual(member!.threadId, create.threadId);
            assert.strictEqual(member!.name, "red");
            const posted = yield* harness.rooms.postHumanMessage({
              roomId: room.room.id,
              text: "@red hello",
            });
            assert.lengthOf(posted.recipients, 1);
            const duplicate = yield* harness.rooms
              .addMember({ roomId: room.room.id, botId: bot.id })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(duplicate), "conflict");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("keeps a new member visible when the created thread projection lags", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* Ref.set(harness.deferCreatedThreadShells, true);
          const bot = yield* harness.rooms.createBot({
            name: "blue",
            persona: "implementer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const room = yield* harness.rooms.createRoom(roomInput(5, "mentions"));
          const summary = yield* harness.rooms.addMember({ roomId: room.room.id, botId: bot.id });
          const creates = yield* Ref.get(harness.threadCreates);
          assert.lengthOf(creates, 1);
          const member = summary.members.find((candidate) => candidate.kind === "bot");
          assert.isDefined(member);
          assert.strictEqual(member!.threadId, creates[0]!.threadId);
          const again = yield* harness.rooms.getRoom(room.room.id);
          assert.isDefined(
            again.members.find((candidate) => candidate.memberId === member!.memberId),
          );
          const posted = yield* harness.rooms.postHumanMessage({
            roomId: room.room.id,
            text: "@blue hello",
          });
          assert.lengthOf(posted.recipients, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "caps an auto-created member thread at the host runtime mode without mode_ceiling",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const bot = yield* harness.rooms.createBot({
              name: "red",
              persona: "",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            });
            const room = yield* harness.rooms.createRoom(roomInput(5));
            yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
              ...current,
              [hostThread]: "auto",
            }));
            const summary = yield* harness.rooms.addMember({ roomId: room.room.id, botId: bot.id });
            assert.lengthOf(
              summary.members.filter((member) => member.kind === "bot"),
              1,
            );
            const create = (yield* Ref.get(harness.threadCreates))[0]!;
            assert.strictEqual(create.runtimeMode, "auto");
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("creates, mentions by @中文名, and updates Unicode bot names", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const invalid = yield* harness.rooms
            .createBot({
              name: "Bad Name",
              persona: "",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(invalid), "invalid_request");
          const bot = yield* harness.rooms.createBot({
            name: "规划师",
            persona: "planner",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          assert.strictEqual(bot.name, "规划师");
          const listed = yield* harness.rooms.listBots();
          assert.include(
            listed.bots.map((candidate) => candidate.name),
            "规划师",
          );
          const room = yield* harness.rooms.createRoom(roomInput(5, "mentions"));
          yield* harness.rooms.addMember({ roomId: room.room.id, botId: bot.id });
          const posted = yield* harness.rooms.postHumanMessage({
            roomId: room.room.id,
            text: "请@规划师 看下",
          });
          assert.lengthOf(posted.recipients, 1);
          const updated = yield* harness.rooms.updateBot({
            botId: bot.id,
            name: "规划者和监督者",
            persona: "lead",
          });
          assert.strictEqual(updated.name, "规划者和监督者");
          assert.strictEqual(updated.persona, "lead");
          const afterUpdate = yield* harness.rooms.listBots();
          assert.include(
            afterUpdate.bots.map((candidate) => candidate.name),
            "规划者和监督者",
          );
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

it.effect(
  "property: listRooms matches getRoom for arbitrary rooms/members with at most two SQL queries",
  () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const listRoomCaseArb = fc.record({
        rooms: fc.array(
          fc.record({
            name: fc.stringMatching(/^[a-z0-9-]{1,10}$/u),
            replyPolicy: fc.constantFrom("mentions" as const, "all" as const),
            handoffLimit: fc.integer({ min: 0, max: 10 }),
            roomEpoch: fc.integer({ min: 0, max: 5 }),
            roomPaused: fc.boolean(),
            route: fc.option(
              fc.record({
                epoch: fc.integer({ min: 0, max: 5 }),
                lastSequence: fc.integer({ min: 0, max: 20 }),
                humanUtteranceCount: fc.integer({ min: 0, max: 5 }),
                handoffCount: fc.integer({ min: 0, max: 5 }),
                handoffLimit: fc.integer({ min: 0, max: 10 }),
                paused: fc.boolean(),
                stopReason: fc.constantFrom(null, "user" as const, "handoff_limit" as const),
                watermarks: fc.dictionary(
                  fc.stringMatching(/^bot:[a-z0-9-]{1,8}$/u),
                  fc.integer({ min: 0, max: 20 }),
                  { maxKeys: 2 },
                ),
              }),
              { nil: null },
            ),
            members: fc.array(
              fc.record({
                kind: fc.constantFrom("human" as const, "bot" as const),
                hasBotRow: fc.boolean(),
                joinedBucket: fc.integer({ min: 0, max: 3 }),
              }),
              { minLength: 0, maxLength: 4 },
            ),
          }),
          { minLength: 0, maxLength: 3 },
        ),
      });
      const cases = fc.sample(listRoomCaseArb, { numRuns: 250, seed: 0x51a7_2502 });
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (const [caseIndex, sample] of cases.entries()) {
              yield* sql`DELETE FROM room_route_state`;
              yield* sql`DELETE FROM room_members`;
              yield* sql`DELETE FROM rooms`;
              yield* sql`DELETE FROM bots`;
              for (const [roomIndex, room] of sample.rooms.entries()) {
                const roomId = `room:${roomIndex}`;
                const createdAt = `2026-01-01T00:00:${String(roomIndex).padStart(2, "0")}.000Z`;
                yield* sql`
                  INSERT INTO rooms (
                    room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
                    epoch, paused, created_at, updated_at
                  ) VALUES (
                    ${roomId}, ${room.name}, ${projectId}, ${`thread:host-${roomIndex}`},
                    ${room.replyPolicy}, ${room.handoffLimit}, ${room.roomEpoch},
                    ${room.roomPaused ? 1 : 0}, ${createdAt}, ${createdAt}
                  )
                `;
                if (room.route !== null) {
                  yield* sql`
                    INSERT INTO room_route_state (
                      room_id, epoch, last_sequence, human_utterance_count, handoff_count,
                      handoff_limit, paused, stop_reason, watermarks_json, pending_json,
                      open_asks_json, open_tells_json, human_utterances_json, delivered_json,
                      command_receipts_json, updated_at
                    ) VALUES (
                      ${roomId}, ${room.route.epoch}, ${room.route.lastSequence},
                      ${room.route.humanUtteranceCount}, ${room.route.handoffCount},
                      ${room.route.handoffLimit}, ${room.route.paused ? 1 : 0},
                      ${room.route.stopReason}, ${JSON.stringify(room.route.watermarks)}, '[]',
                      '[]', '[]', '[]', '[]', '{}', ${createdAt}
                    )
                  `;
                }
                for (const [memberIndex, member] of room.members.entries()) {
                  const botId =
                    member.kind === "bot" && member.hasBotRow
                      ? `bot:${roomIndex}:${memberIndex}`
                      : null;
                  if (botId !== null) {
                    const botName = `Bot_${roomIndex}_${memberIndex}`;
                    yield* sql`
                      INSERT INTO bots (
                        bot_id, name, name_key, persona, default_model_json,
                        runtime_mode_limit, created_at, updated_at
                      ) VALUES (
                        ${botId}, ${botName}, ${botName.toLowerCase()}, 'persona',
                        '{"instanceId":"n9","model":"deepseek-chat"}', 'full-access',
                        ${createdAt}, ${createdAt}
                      )
                    `;
                  }
                  yield* sql`
                    INSERT INTO room_members (
                      room_id, member_id, kind, bot_id, thread_id, name, joined_at
                    ) VALUES (
                      ${roomId}, ${`member:${roomIndex}:${memberIndex}`}, ${member.kind},
                      ${botId}, ${`thread:${roomIndex}:${memberIndex}`},
                      ${`Raw_${roomIndex}_${memberIndex}`},
                      ${`2026-01-01T00:00:0${member.joinedBucket}.000Z`}
                    )
                  `;
                }
              }
              harness.resetSqlCalls();
              yield* Ref.set(harness.shellReads, 0);
              const listed = yield* harness.rooms.listRooms();
              assert.strictEqual(
                harness.sqlCalls(),
                sample.rooms.length === 0 ? 1 : 2,
                `case ${caseIndex}: batch query count`,
              );
              assert.strictEqual(yield* Ref.get(harness.shellReads), 0, `case ${caseIndex}`);
              assert.lengthOf(listed, sample.rooms.length);
              for (const [listedIndex, summary] of listed.entries()) {
                const expectedRoomIndex = sample.rooms.length - 1 - listedIndex;
                assert.strictEqual(summary.room.id, RoomId.make(`room:${expectedRoomIndex}`));
                const single = yield* harness.rooms.getRoom(RoomId.make(summary.room.id));
                assert.deepStrictEqual(
                  summary,
                  single,
                  `case ${caseIndex} room ${expectedRoomIndex}`,
                );
              }
            }
          }),
        { instrumentSql: true },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
);

it.effect(
  "property: same-sequence human utterances keep order and overlap the cursor idempotently",
  () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const counts = fc.sample(fc.integer({ min: 2, max: 5 }), {
        numRuns: 250,
        seed: 0x51a7_2503,
      });
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          for (const [caseIndex, count] of counts.entries()) {
            const created = yield* harness.rooms.createRoom({
              ...roomInput(10, "mentions"),
              name: `same-seq-${caseIndex}`,
            });
            for (let index = 0; index < count; index += 1) {
              const posted = yield* harness.rooms.postHumanMessage({
                roomId: created.room.id,
                text: `same-sequence-${index}`,
              });
              assert.lengthOf(posted.recipients, 0);
            }
            const room = yield* harness.rooms.getRoom(created.room.id);
            const sequences = room.state.humanUtterances.map(
              (utterance) => utterance.eventSequence,
            );
            assert.isAtLeast(sequences.length, 2);
            assert.strictEqual(new Set(sequences).size, 1);
            const sequence = sequences[0]!;
            const expectedNumbers = Array.from({ length: count }, (_, index) => index + 1);
            const messageItems = (items: ReadonlyArray<RoomTimelineItem>) =>
              items.filter(
                (item): item is Extract<RoomTimelineItem, { readonly type: "message" }> =>
                  item.type === "message",
              );
            const full = yield* harness.rooms.timeline({ roomId: created.room.id });
            const fullMessages = messageItems(full.items);
            assert.deepStrictEqual(
              fullMessages.map((item) => item.utteranceNumber),
              expectedNumbers,
            );
            const boundary = yield* harness.rooms.timeline({
              roomId: created.room.id,
              afterSequence: sequence,
            });
            const boundaryMessages = messageItems(boundary.items);
            assert.deepStrictEqual(
              boundaryMessages.map((item) => item.utteranceNumber),
              expectedNumbers,
            );
            const merged = new Map(fullMessages.map((item) => [item.messageId, item] as const));
            for (const item of boundaryMessages) merged.set(item.messageId, item);
            assert.deepStrictEqual(
              [...merged.values()].map((item) => item.messageId),
              fullMessages.map((item) => item.messageId),
            );
          }
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
);

it.effect("deletes an auto-created member thread when inserting the member row fails", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const bot = yield* harness.rooms.createBot({
          name: "red",
          persona: "reviewer",
          defaultModel: model,
          runtimeModeLimit: "full-access",
        });
        const room = yield* harness.rooms.createRoom(roomInput(5, "mentions"));
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          CREATE TRIGGER fail_room_member_insert BEFORE INSERT ON room_members
          WHEN NEW.kind = 'bot'
          BEGIN SELECT RAISE(ABORT, 'simulated member insert failure'); END
        `;
        const failure = yield* harness.rooms
          .addMember({ roomId: room.room.id, botId: bot.id })
          .pipe(Effect.flip);
        assert.strictEqual(errorCode(failure), "internal");
        const creates = yield* Ref.get(harness.threadCreates);
        const deletes = yield* Ref.get(harness.threadDeletes);
        assert.lengthOf(creates, 1);
        assert.lengthOf(deletes, 1);
        assert.strictEqual(deletes[0]!.threadId, creates[0]!.threadId);
        const after = yield* harness.rooms.getRoom(room.room.id);
        assert.lengthOf(
          after.members.filter((member) => member.kind === "bot"),
          0,
        );
        yield* sql`DROP TRIGGER fail_room_member_insert`;
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("keeps a renamed bot's earlier delivery in the timeline by matching botId first", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, blue } = yield* seed(harness.rooms, 10, "mentions");
        yield* harness.rooms.updateBot({ botId: blue.id, name: "blue-renamed" });
        const sql = yield* SqlClient.SqlClient;
        const createdAt = "2026-12-13T00:00:01.000Z";
        yield* insertMarkedUserProjection(sql, {
          id: "room:old-blue-delivery",
          threadId: redThread,
          runId: null,
          text: "old delivery from blue",
          context: {
            version: 1,
            records: [
              roomMarkerRecord(
                {
                  roomId: RoomId.make(roomId),
                  epoch: 0,
                  kind: "ask",
                  author: { kind: "bot", botId: blue.id, name: "blue" },
                  sourceMessageId: MessageId.make("source:old-blue"),
                },
                "daily",
              ),
            ],
          },
          createdAt,
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:old-blue-delivery",
          threadId: redThread,
          runId: null,
          role: "user",
          eventSequence: 1,
          createdAt,
          sourceMessageId: "source:old-blue",
        });
        const timeline = yield* harness.rooms.timeline({ roomId });
        const item = timeline.items.find(
          (candidate) =>
            candidate.type === "message" && candidate.messageId === "room:old-blue-delivery",
        );
        assert.isDefined(item);
        assert.strictEqual(item?.type, "message");
        if (item?.type === "message") {
          assert.strictEqual(item.author.kind, "bot");
          if (item.author.kind === "bot") {
            assert.strictEqual(item.author.botId, blue.id);
            assert.strictEqual(item.author.name, "blue-renamed");
          }
          assert.strictEqual(item.text, "old delivery from blue");
        }
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("digest summary rebuild matches full-timeline build over mixed projection rows", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, red, blue } = yield* seed(harness.rooms, 10, "mentions");
        const sql = yield* SqlClient.SqlClient;
        const memberId = RoomMemberId.make(`bot:${blue.id}`);
        const humanCopyId = roomDeliveryId(roomId, "human:1", memberId);
        const humanAt = "2026-12-13T00:00:01.000Z";
        const humanPayload = {
          id: humanCopyId,
          threadId: blueThread,
          runId: null,
          nodeId: null,
          role: "user",
          text: "[Room daily] Old User: old question",
          context: {
            version: 1,
            records: [
              roomMarkerRecord(
                {
                  roomId: RoomId.make(roomId),
                  epoch: 0,
                  kind: "human",
                  utteranceNumber: 1,
                  author: { kind: "human", name: "Old User" },
                  sourceMessageId: MessageId.make("source:human"),
                },
                "daily",
              ),
            ],
          },
          createdBy: "user",
          creationSource: "server",
          attachments: [],
          streaming: false,
          createdAt: humanAt,
          updatedAt: humanAt,
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${humanCopyId}, ${blueThread}, NULL, NULL, 'user', 0, ${humanAt}, ${humanAt},
            ${JSON.stringify(humanPayload)}
          )
        `;
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: humanCopyId,
          threadId: blueThread,
          runId: null,
          role: "user",
          eventSequence: 1,
          createdAt: humanAt,
          sourceMessageId: "source:human",
        });

        const handoff = {
          done: "checked the parser",
          evidence: [{ kind: "url" as const, url: "https://example.com/pr/1" }],
          openQuestions: ["does the cache need a guard?"],
          nextStep: "add the regression test",
        };
        const told = yield* harness.rooms.tell({
          room: "daily",
          target: "blue",
          threadId: redThread,
          handoff,
        });
        assert.strictEqual(told.status, "delivered");
        const [route] = yield* sql<{
          readonly open_tells_json: string;
          readonly open_asks_json: string;
          readonly human_utterances_json: string;
        }>`
          SELECT open_tells_json, open_asks_json, human_utterances_json
          FROM room_route_state WHERE room_id = ${roomId}
        `;
        const openTells = JSON.parse(route?.open_tells_json ?? "[]") as ReadonlyArray<RoomOpenTell>;
        const tell = openTells[0]!;
        const tellAt = "2026-12-13T00:00:02.000Z";
        const tellText = roomEnvelopeText({
          tag: "0123456789abcdef",
          authorName: "red",
          roomName: "daily",
          kind: "tell",
          text: "handoff body",
        });
        const tellPayload = {
          id: tell.tellId,
          threadId: blueThread,
          runId: null,
          nodeId: null,
          role: "user",
          text: tellText,
          context: {
            version: 1,
            records: [
              roomMarkerRecord(
                {
                  roomId: RoomId.make(roomId),
                  epoch: 0,
                  kind: "tell",
                  author: { kind: "bot", botId: red.id, name: "red" },
                  sourceMessageId: MessageId.make(tell.sourceMessageId),
                  handoff,
                },
                "daily",
              ),
            ],
          },
          createdBy: "agent",
          creationSource: "server",
          attachments: [],
          streaming: false,
          createdAt: tellAt,
          updatedAt: tellAt,
        };
        yield* sql`
          INSERT INTO orchestration_v2_projection_messages (
            message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
          ) VALUES (
            ${tell.tellId}, ${blueThread}, NULL, NULL, 'user', 0, ${tellAt}, ${tellAt},
            ${JSON.stringify(tellPayload)}
          )
        `;
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: tell.tellId,
          threadId: blueThread,
          runId: null,
          role: "user",
          eventSequence: 2,
          createdAt: tellAt,
          sourceMessageId: tell.sourceMessageId,
        });
        const replyAt = "2026-12-13T00:00:03.000Z";
        yield* insertAssistantProjection(sql, {
          id: "room:assistant-reply",
          threadId: blueThread,
          runId: "run:reply",
          text: "assistant reply body",
          createdAt: replyAt,
        });
        yield* insertTimelineRow(sql, {
          roomId,
          messageId: "room:assistant-reply",
          threadId: blueThread,
          runId: "run:reply",
          role: "assistant",
          eventSequence: 3,
          createdAt: replyAt,
        });

        const stored = yield* harness.rooms.rebuildSummary(roomId);
        assert.isNotNull(stored);
        const timeline = yield* harness.rooms.timeline({ roomId, limit: 1_000 });
        const ledger = yield* harness.rooms.workLedger(roomId);
        const expectedMessages = timeline.items.flatMap((item) =>
          item.type === "message"
            ? [
                {
                  messageId: item.messageId,
                  threadId: item.threadId,
                  author: item.author,
                  role: item.role,
                  text: item.text,
                  createdAt: item.createdAt,
                  ...(item.messageId === tell.tellId ? { handoff } : {}),
                },
              ]
            : [],
        );
        const expected = buildRoomSummary({
          room: {
            roomId,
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
          openAsks: JSON.parse(route?.open_asks_json ?? "[]"),
          openTells,
          messages: expectedMessages,
          pins: [],
          timelineFingerprint: stored!.timelineFingerprint,
        });
        assert.strictEqual(stored!.text, expected.text);
        assert.strictEqual(stored!.coveredMessageIdsHash, expected.coveredMessageIdsHash);
        assert.strictEqual(stored!.coveredMessageBytes, expected.coveredMessageBytes);
        assert.strictEqual(stored!.watermark.messageCount, expected.watermark.messageCount);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("writes source_message_id through the application direct-write path", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(
      db.file,
      (harness) =>
        Effect.gen(function* () {
          const { roomId } = yield* seed(harness.rooms, 10, "mentions");
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red direct path" });
          const sql = yield* SqlClient.SqlClient;
          const [route] = yield* sql<{ readonly human_utterances_json: string }>`
            SELECT human_utterances_json FROM room_route_state WHERE room_id = ${roomId}
          `;
          const utterances = JSON.parse(route?.human_utterances_json ?? "[]") as ReadonlyArray<{
            readonly messageId: string;
          }>;
          const rows = yield* sql<{ readonly source_message_id: string | null }>`
            SELECT source_message_id FROM room_timeline_messages WHERE room_id = ${roomId}
          `;
          assert.lengthOf(rows, 1);
          assert.strictEqual(rows[0]?.source_message_id, utterances[0]?.messageId);
        }),
      { emitDispatchEvents: true },
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("exposes rebuildSummary, rotateMemberSession and isolated context block metrics", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId, red } = yield* seed(harness.rooms, 10, "mentions");
        yield* harness.rooms.postHumanMessage({ roomId, text: "@red hello" });
        const rebuilt = yield* harness.rooms.rebuildSummary(roomId);
        assert.isNotNull(rebuilt);
        assert.include(rebuilt!.text, "(thread thread:host)");

        const metrics = yield* harness.rooms.contextBlockMetrics(roomId);
        assert.isAtLeast(metrics.contextBlockBytes, 0);
        assert.isAtLeast(metrics.droppedItems, 0);
        const overview = yield* harness.rooms.context(roomId);
        assert.deepStrictEqual(Object.keys(overview).toSorted(), [
          "contextBlockBytes",
          "droppedItems",
          "ledger",
          "pins",
          "rotations",
          "summary",
        ]);
        assert.strictEqual(overview.contextBlockBytes, metrics.contextBlockBytes);
        assert.strictEqual(overview.droppedItems, metrics.droppedItems);

        const memberId = RoomMemberId.make(`bot:${red.id}`);
        const rotated = yield* harness.rooms.rotateMemberSession({ roomId, memberId });
        assert.strictEqual(rotated.rotationCount, 1);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{
          readonly rotation_count: number;
          readonly last_rotation_at: string | null;
        }>`
          SELECT rotation_count, last_rotation_at FROM room_member_sessions
          WHERE room_id = ${roomId} AND member_id = ${memberId}
        `;
        assert.strictEqual(row?.rotation_count, 1);
        assert.isNotNull(row?.last_rotation_at);

        yield* harness.rooms.postHumanMessage({ roomId, text: "@red after manual rotation" });
        yield* harness.rooms.postHumanMessage({ roomId, text: "@red second turn" });
        const dispatches = yield* Ref.get(harness.dispatched);
        assert.strictEqual(dispatches[0]?.freshContext, false);
        assert.strictEqual(dispatches[1]?.freshContext, true);
        assert.strictEqual(dispatches[2]?.freshContext, false);
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

const docsProject = "project:docs" as never;

const insertProject = (sql: SqlClient.SqlClient, id: string, title: string) =>
  sql`
    INSERT OR REPLACE INTO projection_projects (
      project_id, title, workspace_root, default_model_selection_json, scripts_json,
      created_at, updated_at, deleted_at
    ) VALUES (
      ${id}, ${title}, ${NodePath.join(NodeOS.tmpdir(), id.replace(":", "-"))}, NULL, '[]',
      '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL
    )
  `;

const seedFolders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* insertProject(sql, projectId, "Rooms");
  yield* insertProject(sql, docsProject, "Docs");
});

const urlHandoff = {
  done: "drafted the change",
  evidence: [{ kind: "url" as const, url: "https://example.com/pr/1" }],
  openQuestions: [],
  nextStep: "continue",
};

describe("multi-folder rooms and admin bots", () => {
  it.effect("keeps a normal bot to the room's folders and reuses its thread per folder", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const { roomId } = yield* seed(harness.rooms, 10);
          const refused = yield* harness.rooms
            .ask({
              room: "daily",
              target: "blue",
              question: "docs?",
              folder: "Docs",
              threadId: redThread,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "folder_not_allowed");
          assert.include(refused.message, "Rooms (project:rooms)");
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);

          yield* harness.rooms.addFolder({ roomId, projectId: docsProject });
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "docs?",
            folder: "docs",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "delivered");
          const creates = yield* Ref.get(harness.threadCreates);
          assert.lengthOf(creates, 1);
          assert.strictEqual(creates[0]!.projectId, docsProject);
          assert.strictEqual(creates[0]!.title, "blue · daily · Docs");
          const docsThread = creates[0]!.threadId;
          assert.strictEqual((yield* Ref.get(harness.dispatched)).at(-1)?.threadId, docsThread);
          const blue = (yield* harness.rooms.getRoom(roomId)).members.find(
            (member) => member.name === "blue",
          )!;
          assert.strictEqual(blue.threadId, docsThread);
          assert.sameMembers(
            blue.threads.map((thread) => thread.threadId),
            [blueThread, docsThread],
          );

          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "again?",
            folder: "project:docs",
            threadId: redThread,
          });
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
          assert.strictEqual((yield* Ref.get(harness.dispatched)).at(-1)?.threadId, docsThread);
          // The bot's tools still work from its new folder thread.
          assert.isTrue(yield* harness.rooms.isMemberThread(docsThread));
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("lets an admin bot work in any project", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const { blue } = yield* seed(harness.rooms, 10);
          yield* harness.rooms.updateBot({ botId: blue.id, admin: true });
          const told = yield* harness.rooms.tell({
            room: "daily",
            target: "blue",
            handoff: urlHandoff,
            folder: "Docs",
            threadId: redThread,
          });
          assert.strictEqual(told.status, "delivered");
          const creates = yield* Ref.get(harness.threadCreates);
          assert.lengthOf(creates, 1);
          assert.strictEqual(creates[0]!.projectId, docsProject);
          const missing = yield* harness.rooms
            .ask({
              room: "daily",
              target: "blue",
              question: "?",
              folder: "Nowhere",
              threadId: redThread,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(missing), "not_found");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("refuses to revoke admin while work is queued for it outside the room's folders", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const { roomId, blue } = yield* seed(harness.rooms, 10);
          yield* harness.rooms.updateBot({ botId: blue.id, admin: true });
          yield* Ref.set(harness.busy, new Set([blueThread]));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "docs?",
            folder: "Docs",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "queued");
          const refused = yield* harness.rooms
            .updateBot({ botId: blue.id, admin: false })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "conflict");

          yield* Ref.set(harness.busy, new Set());
          yield* harness.rooms.observeMemberMessage({ type: "run_terminal", threadId: blueThread });
          const creates = yield* Ref.get(harness.threadCreates);
          assert.strictEqual(creates.at(-1)?.projectId, docsProject);
          assert.include((yield* Ref.get(harness.dispatched)).at(-1)?.text ?? "", "docs?");

          yield* Ref.set(harness.busy, new Set([creates.at(-1)!.threadId]));
          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "more docs?",
            folder: "Docs",
            threadId: redThread,
          });
          yield* harness.rooms.stop(roomId);
          const revoked = yield* harness.rooms.updateBot({ botId: blue.id, admin: false });
          assert.isFalse(revoked.admin);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "drops work queued for a folder whose project was deleted and keeps the queue moving",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const { roomId } = yield* seed(harness.rooms, 10);
            yield* harness.rooms.addFolder({ roomId, projectId: docsProject });
            yield* Ref.set(harness.busy, new Set([blueThread]));
            const told = yield* harness.rooms.tell({
              room: "daily",
              target: "blue",
              handoff: urlHandoff,
              folder: "Docs",
              threadId: redThread,
            });
            assert.strictEqual(told.status, "queued");
            const asked = yield* harness.rooms.ask({
              room: "daily",
              target: "blue",
              question: "status?",
              threadId: redThread,
            });
            assert.strictEqual(asked.status, "queued");
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
            UPDATE projection_projects SET deleted_at = '2026-12-14T00:00:00.000Z'
            WHERE project_id = ${docsProject}
          `;

            yield* Ref.set(harness.busy, new Set());
            yield* harness.rooms.observeMemberMessage({
              type: "run_terminal",
              threadId: blueThread,
            });
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
            const dispatched = yield* Ref.get(harness.dispatched);
            assert.lengthOf(dispatched, 1);
            assert.strictEqual(dispatched[0]?.threadId, blueThread);
            assert.include(dispatched[0]?.text ?? "", "status?");
            const room = yield* harness.rooms.getRoom(roomId);
            assert.lengthOf(room.state.pending, 0);
            const ledger = yield* harness.rooms.workLedger(roomId);
            assert.isFalse(ledger.items.some((item) => item.kind === "received_handoff"));
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("drops queued work and refuses new messages once the home project is deleted", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* Ref.set(harness.busy, new Set([blueThread]));
          const asked = yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            question: "status?",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "queued");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE projection_projects SET deleted_at = '2026-12-14T00:00:00.000Z'
            WHERE project_id = ${projectId}
          `;

          yield* Ref.set(harness.busy, new Set());
          yield* harness.rooms.observeMemberMessage({ type: "run_terminal", threadId: blueThread });
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(room.state.pending, 0);
          assert.lengthOf(room.state.openAsks, 0);
          const refused = yield* harness.rooms
            .postHumanMessage({ roomId, text: "@blue still there?" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(refused), "invalid_request");
          assert.include(refused.message, "home folder was deleted");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "moves a bot to another folder when it tells itself, and refuses other self-calls",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const { roomId } = yield* seed(harness.rooms, 10);
            yield* harness.rooms.addFolder({ roomId, projectId: docsProject });
            const selfCall = (input: { readonly tool: "ask" | "tell"; readonly folder?: string }) =>
              (input.tool === "ask"
                ? harness.rooms.ask({
                    room: "daily",
                    target: "red",
                    question: "?",
                    threadId: redThread,
                    ...(input.folder === undefined ? {} : { folder: input.folder }),
                  })
                : harness.rooms.tell({
                    room: "daily",
                    target: "red",
                    handoff: urlHandoff,
                    threadId: redThread,
                    ...(input.folder === undefined ? {} : { folder: input.folder }),
                  })
              ).pipe(Effect.flip, Effect.map(errorCode));
            assert.strictEqual(yield* selfCall({ tool: "tell" }), "invalid_request");
            assert.strictEqual(
              yield* selfCall({ tool: "tell", folder: "Rooms" }),
              "invalid_request",
            );
            assert.strictEqual(yield* selfCall({ tool: "ask", folder: "Docs" }), "invalid_request");
            const moved = yield* harness.rooms.tell({
              room: "daily",
              target: "red",
              handoff: urlHandoff,
              folder: "Docs",
              threadId: redThread,
            });
            assert.strictEqual(moved.status, "delivered");
            const creates = yield* Ref.get(harness.threadCreates);
            assert.lengthOf(creates, 1);
            assert.strictEqual(creates[0]!.projectId, docsProject);
            const red = (yield* harness.rooms.getRoom(roomId)).members.find(
              (member) => member.name === "red",
            )!;
            assert.strictEqual(red.threadId, creates[0]!.threadId);
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("never removes the home folder, nor a folder with queued work", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const { roomId } = yield* seed(harness.rooms, 10);
          yield* harness.rooms.addFolder({ roomId, projectId: docsProject });
          const home = yield* harness.rooms.removeFolder({ roomId, projectId }).pipe(Effect.flip);
          assert.strictEqual(errorCode(home), "invalid_request");
          yield* Ref.set(harness.busy, new Set([blueThread]));
          const queued = yield* harness.rooms.tell({
            room: "daily",
            target: "blue",
            handoff: urlHandoff,
            folder: "Docs",
            threadId: redThread,
          });
          assert.strictEqual(queued.status, "queued");
          const busyFolder = yield* harness.rooms
            .removeFolder({ roomId, projectId: docsProject })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(busyFolder), "conflict");
          assert.deepStrictEqual((yield* harness.rooms.getRoom(roomId)).room.folders, [
            projectId,
            docsProject,
          ]);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("rooms without a host thread first", () => {
  const agent = (driver: string, status: ServerProvider["status"]): ServerProvider => ({
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status,
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: `${driver}-model`, name: driver, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });

  it.effect("runs a first room on an agent that works, and makes nothing when none does", () =>
    Effect.gen(function* () {
      const open = (agents: ReadonlyArray<ServerProvider>) => {
        const db = tempDatabase();
        return withHarness(
          db.file,
          ({ rooms, threadCreates }) =>
            Effect.gen(function* () {
              yield* insertProject(yield* SqlClient.SqlClient, projectId, "Rooms");
              const bot = yield* rooms.createBot({
                name: "solo",
                persona: "",
                defaultModel: model,
                runtimeModeLimit: "full-access",
              });
              const group = yield* Effect.exit(
                rooms.createRoom({ name: "team", projectId, replyPolicy: "all", handoffLimit: 8 }),
              );
              const direct = yield* Effect.exit(rooms.openDirectChat({ projectId, botId: bot.id }));
              return {
                opened: [Exit.isSuccess(group), Exit.isSuccess(direct)],
                hostModels: (yield* Ref.get(threadCreates))
                  .filter((create) => !create.title.startsWith("solo ·"))
                  .map((create) => create.modelSelection.model),
                rooms: (yield* rooms.listRooms()).length,
              };
            }),
          { agentsWithoutDefault: agents },
        ).pipe(
          Effect.ensuring(
            Effect.sync(() => NodeFS.rmSync(db.dir, { recursive: true, force: true })),
          ),
        );
      };

      assert.deepStrictEqual(
        yield* open([agent("claudeAgent", "error"), agent("codex", "ready")]),
        {
          opened: [true, true],
          hostModels: ["codex-model", "codex-model"],
          rooms: 2,
        },
      );
      assert.deepStrictEqual(yield* open([agent("claudeAgent", "error")]), {
        opened: [false, false],
        hostModels: [],
        rooms: 0,
      });
    }),
  );

  it.effect("creates a standalone room's host thread with the project's defaults", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const room = yield* harness.rooms.createRoom({
            name: "standalone",
            projectId,
            folders: [docsProject],
            replyPolicy: "mentions",
            handoffLimit: 4,
          });
          const creates = yield* Ref.get(harness.threadCreates);
          assert.lengthOf(creates, 1);
          assert.strictEqual(creates[0]!.title, "standalone");
          assert.strictEqual(creates[0]!.projectId, projectId);
          assert.deepStrictEqual(creates[0]!.modelSelection, model);
          assert.strictEqual(room.room.hostThreadId, creates[0]!.threadId);
          assert.deepStrictEqual(room.room.folders, [projectId, docsProject]);
          assert.strictEqual(room.members.find((member) => member.kind === "human")?.name, "You");
          const unknown = yield* harness.rooms
            .createRoom({
              name: "nowhere",
              projectId,
              folders: ["project:missing" as never],
              replyPolicy: "mentions",
              handoffLimit: 4,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(unknown), "not_found");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("summons a mentioned bot into the thread's room once per command", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* harness.rooms.createBot({
            name: "red",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const nobody = yield* harness.rooms
            .summon({ threadId: hostThread, text: "hello" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(nobody), "invalid_request");
          assert.lengthOf(yield* harness.rooms.listRooms(), 0);

          const first = yield* harness.rooms.summon({
            threadId: hostThread,
            text: "@red please look",
            commandId: "summon-1",
          });
          assert.strictEqual(first.room.room.hostThreadId, hostThread);
          assert.strictEqual(first.room.room.name, "Room host");
          const red = first.room.members.find((member) => member.name === "red");
          assert.isDefined(red);
          assert.deepStrictEqual(first.post.recipients, [red!.memberId]);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 1);

          const retry = yield* harness.rooms.summon({
            threadId: hostThread,
            text: "@red please look",
            commandId: "summon-1",
          });
          assert.strictEqual(retry.room.room.id, first.room.room.id);
          assert.lengthOf(yield* harness.rooms.listRooms(), 1);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 1);

          const fromBot = yield* harness.rooms
            .summon({ threadId: red!.threadId, text: "@red hi" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(fromBot), "invalid_request");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("archives, restores on summon, unarchives stopped and deletes a room", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* harness.rooms.createBot({
            name: "red",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const first = yield* harness.rooms.summon({ threadId: hostThread, text: "@red hi" });
          const roomId = first.room.room.id;

          const archived = yield* harness.rooms.archive(roomId);
          assert.isNotNull(archived.room.archivedAt);
          assert.isTrue(archived.room.paused);
          const post = yield* harness.rooms
            .postHumanMessage({ roomId, text: "@red still there?" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(post), "invalid_request");
          assert.strictEqual(
            errorCode(yield* harness.rooms.resume(roomId).pipe(Effect.flip)),
            "invalid_request",
          );

          // Addressing the bot again from the host thread brings the same room back, running.
          const again = yield* harness.rooms.summon({ threadId: hostThread, text: "@red again" });
          assert.strictEqual(again.room.room.id, roomId);
          assert.isNull(again.room.room.archivedAt);
          assert.isFalse(again.room.room.paused);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 2);

          yield* harness.rooms.archive(roomId);
          const restored = yield* harness.rooms.unarchive(roomId);
          assert.isNull(restored.room.archivedAt);
          assert.isTrue(restored.room.paused);

          assert.deepStrictEqual(yield* harness.rooms.deleteRoom(roomId), { roomId });
          assert.lengthOf(yield* harness.rooms.listRooms(), 0);
          assert.strictEqual(
            errorCode(yield* harness.rooms.getRoom(roomId).pipe(Effect.flip)),
            "not_found",
          );
          // The member threads survive as ordinary threads, so summoning builds a fresh room.
          const fresh = yield* harness.rooms.summon({ threadId: hostThread, text: "@red back" });
          assert.notStrictEqual(fresh.room.room.id, roomId);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "disables enabled scheduled tasks targeting a deleted room without touching others",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* insertProject(sql, projectId, "Rooms");
            const deleted = yield* harness.rooms.createRoom({
              name: "standup",
              projectId,
              replyPolicy: "all",
              handoffLimit: 4,
            });
            const kept = yield* harness.rooms.createRoom({
              name: "other",
              projectId,
              replyPolicy: "all",
              handoffLimit: 4,
            });
            const before = "2026-12-14T11:00:00.000Z";
            const next = "2026-12-14T12:05:00.000Z";
            const deleteAt = "2026-12-14T12:00:00.000Z";
            const insertTask = (row: {
              readonly task_id: string;
              readonly room_id: string | null;
              readonly enabled: number;
              readonly next_run_at: string | null;
            }) =>
              sql`INSERT INTO scheduled_tasks ${sql.insert({
                task_id: row.task_id,
                title: row.task_id,
                prompt: "Check in",
                enabled: row.enabled,
                schedule_json: '{"type":"interval","everyMs":60000}',
                project_id: projectId,
                thread_id: null,
                room_id: row.room_id,
                workspace_strategy_json: '{"type":"root"}',
                model_selection_json: JSON.stringify(model),
                runtime_mode: "full-access",
                interaction_mode: "default",
                created_by: "user",
                creation_source: "web",
                created_at: before,
                updated_at: before,
                next_run_at: row.next_run_at,
                last_run_at: null,
                last_run_status: "never",
                last_run_error: null,
                run_count: 0,
              })}`;

            yield* insertTask({
              task_id: "task:deleted-enabled",
              room_id: deleted.room.id,
              enabled: 1,
              next_run_at: next,
            });
            yield* insertTask({
              task_id: "task:deleted-disabled",
              room_id: deleted.room.id,
              enabled: 0,
              next_run_at: null,
            });
            yield* insertTask({
              task_id: "task:other-room",
              room_id: kept.room.id,
              enabled: 1,
              next_run_at: next,
            });
            yield* insertTask({
              task_id: "task:thread",
              room_id: null,
              enabled: 1,
              next_run_at: next,
            });

            yield* TestClock.setTime(Date.parse(deleteAt));
            yield* harness.rooms.deleteRoom(deleted.room.id);

            const rows = yield* sql<{
              readonly task_id: string;
              readonly enabled: number;
              readonly next_run_at: string | null;
              readonly updated_at: string;
            }>`
            SELECT task_id, enabled, next_run_at, updated_at
            FROM scheduled_tasks
            ORDER BY task_id ASC
          `;
            assert.deepStrictEqual(
              rows.map((row) => ({ ...row })),
              [
                {
                  task_id: "task:deleted-disabled",
                  enabled: 0,
                  next_run_at: null,
                  updated_at: before,
                },
                {
                  task_id: "task:deleted-enabled",
                  enabled: 0,
                  next_run_at: null,
                  updated_at: deleteAt,
                },
                {
                  task_id: "task:other-room",
                  enabled: 1,
                  next_run_at: next,
                  updated_at: before,
                },
                {
                  task_id: "task:thread",
                  enabled: 1,
                  next_run_at: next,
                  updated_at: before,
                },
              ],
            );
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );
});

describe("room heartbeats and ask deadlines", () => {
  // 2026-12-14 is a Monday; slots follow the server's local clock.
  const mondayAt = (hour: number, minute: number) =>
    DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 12, day: 14, hour, minute },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      ),
    );
  const sentContaining = (harness: Harness, text: string) =>
    Ref.get(harness.dispatched).pipe(
      Effect.map((sent) => sent.filter((message) => message.text.includes(text))),
    );

  it.effect("wakes a member once per slot while the room runs and never once it is stopped", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          // Idempotent; runMigrations applies it too once it is registered.
          yield* F014RoomMemberHeartbeat;
          const { roomId } = yield* seed(harness.rooms, 4);
          const red = (yield* harness.rooms.getRoom(roomId)).members.find(
            (member) => member.name === "red",
          )!;
          yield* harness.rooms.updateMemberHeartbeat({
            roomId,
            memberId: red.memberId,
            heartbeat: {
              enabled: true,
              preset: "every-4h",
              weekdaysOnly: true,
              focus: "the parser",
            },
          });
          yield* TestClock.setTime(mondayAt(8, 5));
          yield* harness.rooms.runDueWork();
          yield* TestClock.setTime(mondayAt(8, 6));
          yield* harness.rooms.runDueWork();
          const sent = yield* sentContaining(harness, "Heartbeat");
          assert.deepStrictEqual(
            sent.map((message) => message.threadId),
            [redThread],
          );
          assert.include(sent[0]!.text, "Focus: the parser");

          const timeline = yield* harness.rooms.timeline({ roomId });
          const status = timeline.members.find((member) => member.memberId === red.memberId);
          assert.strictEqual(status?.health, "idle");
          assert.isDefined(status?.nextHeartbeatAt);

          yield* harness.rooms.stop(roomId);
          yield* TestClock.setTime(mondayAt(12, 1));
          yield* harness.rooms.runDueWork();
          assert.lengthOf(yield* sentContaining(harness, "Heartbeat"), 1);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("nudges an unanswered ask once, then tells the asker it expired", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* F014RoomMemberHeartbeat;
          const { roomId } = yield* seed(harness.rooms, 8);
          yield* TestClock.setTime(mondayAt(3, 0));
          yield* harness.rooms.ask({
            room: "daily",
            target: "blue",
            threadId: redThread,
            question: "Is the parser done?",
            deadlineMinutes: 10,
          });
          yield* TestClock.setTime(mondayAt(3, 5));
          yield* harness.rooms.runDueWork();
          yield* TestClock.setTime(mondayAt(3, 6));
          yield* harness.rooms.runDueWork();
          const nudges = yield* sentContaining(harness, "Reminder");
          assert.deepStrictEqual(
            nudges.map((message) => message.threadId),
            [blueThread],
          );

          yield* TestClock.setTime(mondayAt(3, 10));
          yield* harness.rooms.runDueWork();
          const expired = yield* sentContaining(harness, "expired");
          assert.deepStrictEqual(
            expired.map((message) => message.threadId),
            [redThread],
          );
          assert.lengthOf((yield* harness.rooms.getRoom(roomId)).state.openAsks, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("bot pause, mode limit and tool switches", () => {
  const modeOf = fc.constantFrom<RuntimeMode>(
    "approval-required",
    "auto-accept-edits",
    "full-access",
  );
  const step = fc.oneof(
    fc.constant({ type: "post" } as const),
    fc.constant({ type: "mention" } as const),
    fc.constant({ type: "ask" } as const),
    fc.constant({ type: "heartbeat" } as const),
    fc.constant({ type: "task" } as const),
    fc.constant({ type: "agentMessage" } as const),
    fc.constant({ type: "finish" } as const),
    fc.constant({ type: "restart" } as const),
    fc.boolean().map((paused) => ({ type: "pause", paused }) as const),
    modeOf.map((mode) => ({ type: "limit", mode }) as const),
    modeOf.map((mode) => ({ type: "threadMode", mode }) as const),
  );

  /**
   * ∀ ways to start a run in a bot's thread: none starts while the bot is paused, none starts above
   * its mode limit, and everything queued arrives once, in order, after it resumes. Work N9 carries
   * on by itself (a background task ending, a restart) starts at any moment without passing a room,
   * so the mode a turn would get is checked after every step. An idle thread shows the limit too.
   */
  it.effect("property: no dispatch path outruns a pause or a lowered mode limit", () =>
    Effect.gen(function* () {
      const witness = { blockedByPause: 0, lowered: 0, delivered: 0, held: 0, clamped: 0 };
      const plans = fc.sample(fc.array(step, { minLength: 4, maxLength: 24 }), {
        numRuns: 30,
        seed: 20261226,
      });
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const policy = yield* RuntimePolicy.RuntimePolicyV2.pipe(
            Effect.provide(
              layerWithinBotLimit.pipe(
                Layer.provide(
                  Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
                    resolve: ({ thread }) =>
                      Effect.succeed({ runtimeMode: thread.runtimeMode } as never),
                  }),
                ),
              ),
            ),
          );
          for (const [index, steps] of plans.entries()) {
            yield* Ref.set(harness.modes, {});
            yield* Ref.set(harness.busy, new Set());
            yield* Ref.set(harness.dispatched, []);
            const { rooms } = harness;
            const { blue, roomId } = yield* seed(rooms, 200, "all", `-${index}`);
            const blueMember = (yield* rooms.getRoom(roomId)).members.find(
              (member) => member.botId === blue.id,
            )!;
            let paused = false;
            let limit: RuntimeMode = "full-access";
            let posts = 0;
            let seen = 0;
            const check = Effect.gen(function* () {
              const sent = yield* Ref.get(harness.dispatched);
              const fresh = sent.slice(seen).filter((run) => run.threadId === blueThread);
              seen = sent.length;
              for (const run of fresh) {
                assert.isFalse(paused, `started while paused: ${run.text}`);
                assert.isFalse(isRuntimeModeAbove(run.runtimeMode, limit), run.text);
                witness.delivered += 1;
              }
              const threadMode = (yield* Ref.get(harness.modes))[blueThread] ?? "full-access";
              const turn = yield* policy.resolve({
                thread: { id: blueThread, projectId, runtimeMode: threadMode } as never,
                modelSelection: model,
              });
              assert.isFalse(isRuntimeModeAbove(turn.runtimeMode, limit));
              if (turn.runtimeMode !== threadMode) witness.clamped += 1;
              if (fresh.length > 0) {
                yield* Ref.update(harness.busy, (busy) => new Set([...busy, blueThread]));
              }
            });
            const finish = Effect.gen(function* () {
              yield* Ref.set(harness.busy, new Set());
              yield* rooms.observeMemberMessage({
                type: "run_terminal",
                threadId: blueThread,
              });
            });
            for (const action of steps) {
              switch (action.type) {
                case "post":
                case "mention":
                  posts += 1;
                  yield* rooms.postHumanMessage({
                    roomId,
                    text: `${action.type === "mention" ? `@${blue.name} ` : ""}work-${posts}.`,
                  });
                  break;
                case "ask":
                  yield* rooms
                    .ask({
                      room: "daily",
                      target: blue.name,
                      question: "status?",
                      threadId: redThread,
                    })
                    .pipe(Effect.ignore);
                  break;
                case "heartbeat":
                  yield* rooms
                    .runHeartbeatNow({ roomId, memberId: blueMember.memberId })
                    .pipe(Effect.ignore);
                  break;
                case "task":
                  yield* rooms
                    .startInMemberThread({
                      threadId: blueThread,
                      send: Effect.gen(function* () {
                        const runtimeMode =
                          (yield* Ref.get(harness.modes))[blueThread] ?? "full-access";
                        yield* Ref.update(harness.dispatched, (sent) => [
                          ...sent,
                          {
                            threadId: blueThread,
                            text: "task",
                            freshContext: false,
                            runtimeMode,
                            toolOverrides: {},
                          },
                        ]);
                      }),
                    })
                    .pipe(Effect.ignore);
                  break;
                case "agentMessage": {
                  const sent = yield* Effect.exit(
                    rooms.startInMemberThread({
                      threadId: blueThread,
                      joinRunning: true,
                      send: Effect.void,
                    }),
                  );
                  assert.strictEqual(sent._tag === "Failure", paused);
                  if (paused) witness.held += 1;
                  break;
                }
                case "finish":
                  yield* finish;
                  break;
                case "restart":
                  yield* Effect.scoped(rooms.start());
                  break;
                case "pause":
                  paused = action.paused;
                  yield* rooms.setBotPaused({ botId: blue.id, paused });
                  break;
                case "limit":
                  limit = action.mode;
                  yield* rooms.updateBot({ botId: blue.id, runtimeModeLimit: limit });
                  break;
                case "threadMode": {
                  if (isRuntimeModeAbove(action.mode, limit)) witness.lowered += 1;
                  yield* Ref.update(harness.modes, (modes) => ({
                    ...modes,
                    [blueThread]: action.mode,
                  }));
                  break;
                }
              }
              if (paused) witness.blockedByPause += 1;
              if (
                action.type !== "threadMode" &&
                ["limit", "finish", "restart"].includes(action.type) &&
                !(yield* Ref.get(harness.busy)).has(blueThread)
              ) {
                const shown = (yield* Ref.get(harness.modes))[blueThread] ?? "full-access";
                assert.isFalse(isRuntimeModeAbove(shown, limit), `idle after ${action.type}`);
              }
              yield* check;
            }
            paused = false;
            yield* rooms.setBotPaused({ botId: blue.id, paused });
            yield* check;
            for (;;) {
              const before = (yield* Ref.get(harness.dispatched)).length;
              yield* finish;
              yield* check;
              if ((yield* Ref.get(harness.dispatched)).length === before) break;
            }
            const received = (yield* Ref.get(harness.dispatched))
              .filter((run) => run.threadId === blueThread)
              .flatMap((run) => /work-(\d+)\./.exec(run.text)?.[1] ?? []);
            assert.deepStrictEqual(
              received,
              Array.from({ length: posts }, (_, index) => String(index + 1)),
            );
            yield* rooms.deleteRoom(roomId);
          }
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
      assert.isAbove(witness.blockedByPause, 0);
      assert.isAbove(witness.lowered, 0);
      assert.isAbove(witness.delivered, 0);
      assert.isAbove(witness.held, 0);
      assert.isAbove(witness.clamped, 0);
    }),
  );

  it.effect("syncs only the switches that changed and keeps the thread's own", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const { rooms } = harness;
          const { blue, roomId } = yield* seed(rooms, 50);
          yield* Ref.set(harness.tools, {
            [blueThread]: { mcpServers: { own: true }, skills: { review: true } },
          });
          const lastTools = Effect.gen(function* () {
            yield* rooms.postHumanMessage({ roomId, text: "@blue go" });
            return (yield* Ref.get(harness.dispatched)).findLast(
              (run) => run.threadId === blueThread,
            )!.toolOverrides;
          });
          yield* rooms.setBotToolOverrides({
            botId: blue.id,
            toolOverrides: { mcpServers: { github: false }, skills: { deploy: false } },
          });
          assert.deepStrictEqual(yield* lastTools, {
            mcpServers: { own: true, github: false },
            skills: { review: true, deploy: false },
          });
          // The person turns one back on in the thread; an unrelated change leaves it alone.
          yield* Ref.set(harness.tools, {
            [blueThread]: {
              mcpServers: { own: true, github: true },
              skills: { review: true, deploy: false },
            },
          });
          yield* rooms.setBotToolOverrides({
            botId: blue.id,
            toolOverrides: { mcpServers: { github: false } },
          });
          assert.deepStrictEqual(yield* lastTools, {
            mcpServers: { own: true, github: true },
            skills: { review: true },
          });
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("direct chats", () => {
  const step = fc.record({
    type: fc.constantFrom("open", "open", "open", "remove", "archive"),
    delay: fc.integer({ min: 0, max: 3 }),
    addFails: fc.boolean(),
  });

  /** ∀ interleavings: one room per project and bot, one id for every caller, nothing left behind. */
  it.effect("property: concurrent opens share one room", () =>
    Effect.gen(function* () {
      const witness = { failed: 0, opened: 0, restored: 0 };
      const plans = fc.sample(fc.array(step, { minLength: 3, maxLength: 12 }), {
        numRuns: 80,
        seed: 20261226,
      });
      let addsToFail = 0;
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        ({ rooms, threadCreates, threadDeletes }) =>
          Effect.gen(function* () {
            yield* insertProject(yield* SqlClient.SqlClient, projectId, "Rooms");
            for (const [index, plan] of plans.entries()) {
              const name = `solo-${index}`;
              addsToFail = plan.filter((entry) => entry.addFails).length;
              const bot = yield* rooms.createBot({
                name,
                persona: "",
                defaultModel: model,
                runtimeModeLimit: "full-access",
              });
              const roomId = directRoomId(projectId, bot.id);
              const running = yield* Effect.forkChild(
                Effect.forEach(
                  plan,
                  Effect.fnUntraced(function* (entry) {
                    yield* Effect.sleep(entry.delay);
                    if (entry.type === "open") {
                      return yield* Effect.exit(rooms.openDirectChat({ projectId, botId: bot.id }));
                    }
                    const change =
                      entry.type === "archive"
                        ? rooms.archive(roomId)
                        : rooms.removeMember({
                            roomId,
                            memberId: RoomMemberId.make(`bot:${bot.id}`),
                          });
                    yield* Effect.ignore(change);
                    return null;
                  }),
                  { concurrency: "unbounded" },
                ),
              );
              yield* TestClock.adjust("5 millis");
              for (const exit of yield* Fiber.join(running)) {
                if (exit === null) continue;
                if (exit._tag === "Failure") {
                  assert.include(String(exit.cause), "create a member thread");
                  witness.failed += 1;
                } else {
                  assert.strictEqual(exit.value.room.id, roomId);
                  witness.opened += 1;
                }
              }
              const mine = Effect.map(rooms.listRooms(), (all) =>
                all.filter(({ room }) => room.name === name),
              );
              const list = yield* mine;
              assert.isAtMost(list.length, 1);
              const deleted = new Set(
                (yield* Ref.get(threadDeletes)).map((command) => command.threadId),
              );
              assert.deepStrictEqual(
                (yield* Ref.get(threadCreates))
                  .filter((made) => made.title === name && !deleted.has(made.threadId))
                  .map((made) => made.threadId),
                list.map(({ room }) => room.hostThreadId),
              );
              if (list[0]?.room.archivedAt != null) witness.restored += 1;
              addsToFail = 0;
              const final = yield* rooms.openDirectChat({ projectId, botId: bot.id });
              assert.isNull(final.room.archivedAt);
              assert.isTrue(final.members.some((member) => member.botId === bot.id));
              assert.lengthOf(yield* mine, 1);
            }
          }),
        {
          beforeThreadCreate: (command) =>
            Effect.gen(function* () {
              yield* Effect.yieldNow;
              if (!command.title.includes(" · ") || addsToFail === 0) return;
              addsToFail -= 1;
              return yield* new ThreadManagementService.ThreadManagementProviderInstanceDisabledError(
                { projectId, instanceId: model.instanceId },
              );
            }),
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
      assert.isAbove(witness.failed, 0);
      assert.isAbove(witness.opened, 0);
      assert.isAbove(witness.restored, 0);
    }),
  );

  it.effect("returns the earliest direct chat made before they had a fixed id", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, ({ rooms }) =>
        Effect.gen(function* () {
          yield* insertProject(yield* SqlClient.SqlClient, projectId, "Rooms");
          const bot = yield* rooms.createBot({
            name: "solo",
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const input = { name: "solo", projectId, replyPolicy: "all", handoffLimit: 8 } as const;
          const group = yield* rooms.createRoom({ ...input, name: "team" });
          yield* rooms.addMember({ roomId: group.room.id, botId: bot.id });
          yield* TestClock.adjust("1 second");
          const first = yield* rooms.createRoom(input);
          yield* rooms.addMember({ roomId: first.room.id, botId: bot.id });
          yield* TestClock.adjust("1 second");
          const second = yield* rooms.createRoom(input);
          yield* rooms.addMember({ roomId: second.room.id, botId: bot.id });
          const opened = yield* rooms.openDirectChat({ projectId, botId: bot.id });
          assert.strictEqual(opened.room.id, first.room.id);
          assert.lengthOf(yield* rooms.listRooms(), 3);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("messages that must not get lost", () => {
  it.effect("a direct chat deleted and opened again delivers from its first message on", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, ({ rooms, dispatched }) =>
        Effect.gen(function* () {
          yield* insertProject(yield* SqlClient.SqlClient, projectId, "Rooms");
          const bot = yield* rooms.createBot({
            name: "solo",
            persona: "",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          for (const text of ["before", "after"]) {
            const { room } = yield* rooms.openDirectChat({ projectId, botId: bot.id });
            yield* rooms.postHumanMessage({ roomId: room.id, text });
            assert.include((yield* Ref.get(dispatched)).at(-1)?.text, text);
            assert.lengthOf((yield* rooms.getRoom(room.id)).state.pending, 0);
            yield* rooms.deleteRoom(room.id);
          }
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("a client that drops mid-post does not swallow the next message", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const accepted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* withHarness(
        db.file,
        ({ rooms, dispatched, busy }) =>
          Effect.gen(function* () {
            const { roomId } = yield* seed(rooms, 8);
            const posting = yield* Effect.forkChild(
              rooms.postHumanMessage({ roomId, text: "first" }),
            );
            yield* Deferred.await(accepted);
            const dropped = yield* Effect.forkChild(Fiber.interrupt(posting));
            yield* Effect.yieldNow;
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(dropped);
            yield* Ref.set(busy, new Set());
            yield* rooms.postHumanMessage({ roomId, text: "second" });
            const sent = yield* Ref.get(dispatched);
            for (const threadId of [redThread, blueThread]) {
              assert.deepStrictEqual(
                sent
                  .filter((message) => message.threadId === threadId)
                  .map((message) => (message.text.includes("first") ? "first" : "second")),
                ["first", "second"],
              );
            }
          }),
        {
          afterMessage: Deferred.succeed(accepted, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
          ),
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("only a turn's last words answer an ask, not what the bot says on the way", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, ({ rooms, dispatched }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId } = yield* seed(rooms, 8);
          yield* rooms.ask({
            room: "daily",
            target: "blue",
            question: "Is it safe to merge?",
            threadId: redThread,
          });
          const runId = "run:answer";
          const setRun = (status: string) => sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES (${runId}, ${blueThread}, 1, 'claudeAgent', ${status}, '2026-12-13T00:00:00.000Z', '{}')
            ON CONFLICT (run_id) DO UPDATE SET status = excluded.status
          `;
          let eventSequence = 1_000;
          const say = (id: string, text: string, createdAt: string) =>
            Effect.gen(function* () {
              yield* insertTimelineRow(sql, {
                roomId,
                messageId: id,
                threadId: blueThread,
                runId,
                role: "assistant",
                eventSequence: (eventSequence += 1),
                createdAt,
              });
              yield* insertAssistantProjection(sql, {
                id,
                threadId: blueThread,
                runId,
                text,
                createdAt,
              });
              yield* rooms.observeMemberMessage({
                type: "assistant_message",
                threadId: blueThread,
                runId,
                text,
              });
            });
          yield* setRun("running");
          yield* insertRunOwner(sql, { threadId: blueThread, runId, roomId });
          yield* say("message:z", "Let me look at the diff.", "2026-12-13T00:00:01.000Z");
          yield* say("message:y", "Reading the migration.", "2026-12-13T00:00:09.000Z");
          // Ids are random and the clock can step back; only the event order says what came last.
          yield* say("message:a", "No: the migration drops a column.", "2026-12-13T00:00:01.000Z");
          const answers = Effect.map(Ref.get(dispatched), (sent) =>
            sent.filter((message) => message.threadId === redThread).map((message) => message.text),
          );
          assert.lengthOf(yield* answers, 0);
          yield* setRun("completed");
          yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: blueThread, runId });
          const [answer, ...more] = yield* answers;
          assert.include(answer, "drops a column");
          assert.lengthOf(more, 0);
          assert.lengthOf((yield* rooms.getRoom(roomId)).state.openAsks, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("a bot waiting for an answer hears that the one it asked left the room", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, ({ rooms, dispatched }) =>
        Effect.gen(function* () {
          const { roomId, blue } = yield* seed(rooms, 8);
          yield* rooms.ask({
            room: "daily",
            target: "blue",
            question: "Is it safe to merge?",
            threadId: redThread,
          });
          yield* rooms.removeMember({ roomId, memberId: RoomMemberId.make(`bot:${blue.id}`) });
          const heard = (yield* Ref.get(dispatched)).filter(
            (message) => message.threadId === redThread,
          );
          assert.lengthOf(heard, 1);
          assert.include(heard[0]?.text, "blue left the room before answering");
          const { state } = yield* rooms.getRoom(roomId);
          assert.lengthOf(state.openAsks, 0);
          assert.lengthOf(state.pending, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("threads that come from a bot's thread", () => {
  it.effect("property: a turn stays within the bot's limit however far its thread is removed", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const modes = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;
      const cases = fc.sample(
        fc.record({
          depth: fc.integer({ min: 0, max: 6 }),
          fromBot: fc.boolean(),
          cyclic: fc.boolean(),
          limit: fc.constantFrom(...modes),
          mode: fc.constantFrom(...modes),
        }),
        { numRuns: 60, seed: 20261226 },
      );
      const witness = { clamped: 0, untouched: 0 };
      yield* withHarness(db.file, ({ rooms }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { blue } = yield* seed(rooms, 8);
          const policy = yield* RuntimePolicy.RuntimePolicyV2.pipe(
            Effect.provide(
              layerWithinBotLimit.pipe(
                Layer.provide(
                  Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
                    resolve: ({ thread }) =>
                      Effect.succeed({ runtimeMode: thread.runtimeMode } as never),
                  }),
                ),
              ),
            ),
          );
          for (const [index, { depth, fromBot, cyclic, limit, mode }] of cases.entries()) {
            yield* rooms.updateBot({ botId: blue.id, runtimeModeLimit: limit });
            const line = Array.from({ length: depth + 1 }, (_, step) =>
              step === 0 && fromBot ? blueThread : ThreadId.make(`thread:${index}:${step}`),
            );
            for (const [step, threadId] of line.entries()) {
              const parentThreadId = step === 0 ? (cyclic ? line.at(-1)! : null) : line[step - 1]!;
              yield* sql`
                INSERT INTO orchestration_v2_projection_threads (
                  thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                  created_at, updated_at, payload_json
                ) VALUES (
                  ${threadId}, ${projectId}, 'line', 'claudeAgent', ${mode}, 'default',
                  '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z',
                  ${JSON.stringify({ lineage: { parentThreadId } })}
                )
                ON CONFLICT (thread_id) DO UPDATE SET payload_json = excluded.payload_json
              `;
            }
            const turn = yield* policy.resolve({
              thread: { id: line.at(-1)!, projectId, runtimeMode: mode } as never,
              modelSelection: model,
            });
            const clamped = fromBot && isRuntimeModeAbove(mode, limit);
            assert.strictEqual(turn.runtimeMode, clamped ? limit : mode);
            if (depth > 0) witness[clamped ? "clamped" : "untouched"] += 1;
          }
        }),
      );
      assert.isAbove(witness.clamped, 0);
      assert.isAbove(witness.untouched, 0);
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("messages a restart left held in a bot's thread", () => {
  it.effect("property: the room sends on exactly what a restart, and nobody else, held", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      // Who held or let go of the queued run, in order; a restart repeats a hold it finds.
      const step = fc.constantFrom("restart", "stop", "provider", "person", "room");
      const cases = fc.sample(
        fc.record({
          runs: fc.array(fc.array(step, { minLength: 1, maxLength: 7 }), {
            minLength: 1,
            maxLength: 3,
          }),
          latest: fc.constantFrom("none", "completed", "cancelled", "interrupted", "running"),
          continuing: fc.boolean(),
          botPaused: fc.boolean(),
        }),
        { numRuns: 150, seed: 20261227 },
      );
      const witness = { released: 0, kept: 0 };
      yield* withHarness(db.file, ({ rooms, busy, queueReleases }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId, blue } = yield* seed(rooms, 8);
          yield* Ref.set(busy, new Set([blueThread]));
          yield* rooms.runDueWork();
          let version = 1_000;
          const at = "2026-12-13T00:00:00.000Z";
          const setRun = (
            runId: string,
            ordinal: number,
            status: string,
            queueHeld: boolean,
          ) => sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES (
              ${runId}, ${blueThread}, ${ordinal}, 'claudeAgent', ${status}, ${at},
              ${JSON.stringify({ id: runId, status, queueHeld })}
            )
          `;
          for (const [index, { runs, latest, continuing, botPaused }] of cases.entries()) {
            yield* sql`DELETE FROM orchestration_v2_projection_runs`;
            yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
            yield* rooms.setBotPaused({ botId: blue.id, paused: botPaused });
            if (latest !== "none") yield* setRun(`run:${index}:latest`, 1, latest, false);
            if (continuing) {
              yield* sql`
                INSERT INTO orchestration_v2_effect_outbox (
                  effect_id, command_id, thread_id, effect_type, payload_json, status,
                  available_at, created_at, updated_at
                ) VALUES (
                  ${`effect:${index}`}, 'command:c', ${blueThread}, 'provider-runtime.continue',
                  '{}', 'pending', ${at}, ${at}, ${at}
                )
              `;
            }
            const holders: Array<string | null> = [];
            for (const [ordinal, steps] of runs.entries()) {
              const runId = `run:${index}:${ordinal}`;
              let holder: string | null = null;
              let releases = 0;
              for (const by of steps) {
                const held = by === "restart" || by === "stop" || by === "provider";
                holder = held ? (holder ?? by) : null;
                if (by === "room") releases += 1;
                const commandId =
                  by === "restart"
                    ? `command:runtime-reconcile:startup:${blueThread}:${at}`
                    : by === "room"
                      ? `room-queue-release:${version}`
                      : by === "provider"
                        ? null
                        : `command:${version}`;
                version += 1;
                yield* sql`
                  INSERT INTO orchestration_events (
                    event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
                    command_id, actor_kind, payload_json, metadata_json, application_event_version
                  ) VALUES (
                    ${`event:${version}`}, 'thread', ${blueThread}, ${version}, 'run.updated', ${at},
                    ${commandId}, 'server',
                    ${JSON.stringify({ id: runId, status: "queued", queueHeld: held })}, '{}', 2
                  )
                `;
              }
              yield* setRun(runId, ordinal + 2, "queued", holder !== null);
              holders.push(holder === "restart" && releases >= 3 ? "gave up" : holder);
            }
            yield* Ref.set(queueReleases, []);
            yield* rooms.resume(roomId);
            const release =
              holders.every((holder) => holder === "restart") &&
              latest !== "running" &&
              latest !== "interrupted" &&
              !continuing &&
              !botPaused;
            assert.deepStrictEqual(yield* Ref.get(queueReleases), release ? [blueThread] : []);
            witness[release ? "released" : "kept"] += 1;
          }
        }),
      );
      assert.isAbove(witness.released, 0);
      assert.isAbove(witness.kept, 0);
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("waits for recovery to be over, then needs nobody to write in the room", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, ({ rooms, busy, queueReleases }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId } = yield* seed(rooms, 8);
          yield* Ref.set(busy, new Set([blueThread]));
          const payload = JSON.stringify({ id: "run:held", status: "queued", queueHeld: true });
          const at = "2026-12-13T00:00:00.000Z";
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES ('run:held', ${blueThread}, 1, 'claudeAgent', 'queued', ${at}, ${payload})
          `;
          yield* sql`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
              command_id, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              'event:held', 'thread', ${blueThread}, 1000, 'run.updated', ${at},
              ${`command:runtime-reconcile:shutdown:${blueThread}:${at}`}, 'server', ${payload}, '{}', 2
            )
          `;
          yield* rooms.resume(roomId);
          assert.lengthOf(yield* Ref.get(queueReleases), 0);
          yield* rooms.runDueWork();
          assert.deepStrictEqual(yield* Ref.get(queueReleases), [blueThread]);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});
