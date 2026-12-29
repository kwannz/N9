// 职责：房间后端的集成测试：重启后计数与队列从表恢复、成员等待时投递进入待投队列不丢、停止后迟到提问不唤醒、I7 提议与 I8 模式上限。
// 边界：用临时 SQLite 文件跑真实迁移与 RoomService；ThreadManagementService 只用一个测试替身记录投递并声明线程忙闲。
// 不变量：同一数据库两次构建服务得到同一路由状态；确定性投递 id 使重试不会产生第二份消息。
import { assert, describe, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  AuthSessionId,
  BotId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RoomId,
  RoomMemberId,
  RoomTellInput,
  RunId,
  ThreadId,
  canonicalJsonDigest,
  roomContextBlockOf,
  roomEnvelopeText,
  roomMarkerRecord,
  type BotTemplateSpec,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  type RoomError,
  type RoomMember,
  type RoomOpenTell,
  type RoomPendingDelivery,
  type RoomSummary,
  type RoomTimelineItem,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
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
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
import F014RoomMemberHeartbeat from "../persistence/ForkMigrations/F014_RoomMemberHeartbeat.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotService from "../bots/BotService.ts";
import * as RoomMemberService from "./RoomMemberService.ts";
import { CurrentCaller, type CallerContext } from "./access/RoomManagementGuard.ts";
import { executeThreadStop } from "./RoomStop.ts";
import * as RoomService from "./RoomService.ts";
import { appendRoomPin, readRoomPins, ROOM_PIN_MAX_COUNT } from "./roomPins.ts";
import { buildRoomSummary } from "./roomSummary.ts";

const TEST_OWNER_CALLER: CallerContext = {
  kind: "ws_session",
  sessionId: AuthSessionId.make("room-service-test-owner"),
  scopes: [AuthProvidersManageScope, "orchestration:read", "orchestration:operate"],
};

const projectId = "project:rooms" as never;
const hostThread = ThreadId.make("thread:host");
const redThread = ThreadId.make("thread:red");
const blueThread = ThreadId.make("thread:blue");
const model = { instanceId: "claudeAgent", model: "claude-opus-5-5" } as unknown as ModelSelection;
const providerFixture = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<
    string | (Partial<ServerProviderModel> & { readonly slug: string })
  >;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly availability?: string;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly workspaceSnapshots?: ServerProvider["workspaceSnapshots"];
}): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    status: input.status ?? "ready",
    auth: { status: input.authStatus ?? "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...(input.availability === undefined ? {} : { availability: input.availability }),
    ...(input.workspaceSnapshots === undefined
      ? {}
      : { workspaceSnapshots: input.workspaceSnapshots }),
    models: input.models.map((model) =>
      typeof model === "string"
        ? {
            slug: model,
            name: model,
            isCustom: false,
            capabilities: null,
          }
        : {
            name: model.slug,
            isCustom: false,
            capabilities: null,
            ...model,
          },
    ),
    slashCommands: [],
    skills: [],
  }) as unknown as ServerProvider;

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
  readonly bots: BotService.BotService["Service"];
  readonly members: RoomMemberService.RoomMemberService["Service"];
  readonly dispatched: Ref.Ref<ReadonlyArray<DispatchedMessage>>;
  readonly threadCreates: Ref.Ref<ReadonlyArray<ThreadCreateCommand>>;
  readonly threadDeletes: Ref.Ref<ReadonlyArray<ThreadDeleteCommand>>;
  readonly shellReads: Ref.Ref<number>;
  readonly sqlCalls: () => number;
  readonly resetSqlCalls: () => void;
  readonly deferCreatedThreadShells: Ref.Ref<boolean>;
  readonly busy: Ref.Ref<ReadonlySet<string>>;
  readonly waiting: Ref.Ref<ReadonlySet<string>>;
  readonly forceStopCalls: Ref.Ref<ReadonlyArray<unknown>>;
  readonly modes: Ref.Ref<Readonly<Record<string, RuntimeMode>>>;
  readonly usage: Ref.Ref<Readonly<Record<string, ThreadUsage>>>;
  readonly compactions: Ref.Ref<Readonly<Record<string, ReadonlyArray<string>>>>;
  readonly providerThreadFixtures: Ref.Ref<
    Readonly<Record<string, ReadonlyArray<ProviderThreadFixture>>>
  >;
  readonly threadModelSelections: Ref.Ref<Readonly<Record<string, ModelSelection>>>;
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
    readonly failMessageDispatchTimes?: number;
    readonly stopWaitTimeoutMs?: number;
    readonly forceStopClearsActive?: boolean;
    readonly trackMcp?: {
      readonly revoked: Array<string>;
      readonly cleared: Array<string>;
      readonly forgotten: Array<string>;
    };
    readonly activeSubagents?: ReadonlyArray<string>;
    readonly threads?: Partial<ThreadManagementService.ThreadManagementService["Service"]>;
    readonly defaultModelSelection?: ModelSelection | null;
    readonly settingsOverrides?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly providers?: ReadonlyArray<ServerProvider>;
  } = {},
): Effect.Effect<A, E | Error> =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<DispatchedMessage>>([]);
    const forceStopCalls = yield* Ref.make<ReadonlyArray<unknown>>([]);
    const threadCreates = yield* Ref.make<ReadonlyArray<ThreadCreateCommand>>([]);
    const threadDeletes = yield* Ref.make<ReadonlyArray<ThreadDeleteCommand>>([]);
    const shellReads = yield* Ref.make(0);
    let queryCount = 0;
    const deferCreatedThreadShells = yield* Ref.make(false);
    const threadModelSelections = yield* Ref.make<Readonly<Record<string, ModelSelection>>>({});
    const createdThreadShells = yield* Ref.make<Readonly<Record<string, CreatedThreadShell>>>({});
    let remainingMessageDispatchFailures = options.failMessageDispatchTimes ?? 0;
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
          yield* Ref.update(shellReads, (count) => count + 1);
          const current = yield* Ref.get(modes);
          const existing = shellFor(current, threadId);
          if (existing !== null) {
            const selections = yield* Ref.get(threadModelSelections);
            const existingShell = existing as { readonly modelSelection: unknown };
            return {
              ...(existingShell as Record<string, unknown>),
              modelSelection: selections[String(threadId)] ?? existingShell.modelSelection,
            } as never;
          }
          const created = (yield* Ref.get(createdThreadShells))[threadId];
          if (created === undefined) return null;
          return {
            id: threadId,
            projectId: created.projectId,
            title: created.title,
            runtimeMode: created.runtimeMode,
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
          const [
            running,
            waitingThreads,
            usages,
            compactionTimes,
            fixtures,
            currentModes,
            created,
            selections,
          ] = yield* Effect.all([
            Ref.get(busy),
            Ref.get(waiting),
            Ref.get(usage),
            Ref.get(compactions),
            Ref.get(providerThreadFixtures),
            Ref.get(modes),
            Ref.get(createdThreadShells),
            Ref.get(threadModelSelections),
          ]);
          if (
            String(threadId).startsWith("room-host:") ||
            String(threadId).startsWith("pending:") ||
            (shellFor(currentModes, threadId) === null && created[threadId] === undefined)
          ) {
            return yield* Effect.fail({
              _tag: "OrchestratorProjectionError",
              threadId,
              message: `Failed to load orchestration projection for thread ${threadId}.`,
              cause: {
                _tag: "ProjectionStoreThreadNotFoundError",
                threadId,
                message: `No orchestration projection exists for thread ${threadId}.`,
              },
            } as never);
          }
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
              modelSelection:
                selections[String(threadId)] ?? created[threadId]?.modelSelection ?? model,
            },
            runs: running.has(threadId)
              ? [{ id: RunId.make(`run:${threadId}:busy`), ordinal: 1, status: "running" }]
              : [],
            runtimeRequests: waitingThreads.has(threadId) ? [{ status: "pending" }] : [],
            subagents: (options.activeSubagents ?? []).includes(threadId)
              ? [{ id: `subagent:${threadId}`, status: "running" }]
              : [],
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
          if (command.type === "thread.model-selection.set") {
            yield* Ref.update(threadModelSelections, (current) => ({
              ...current,
              [String(command.threadId)]: command.modelSelection as ModelSelection,
            }));
          }
          if (command.type === "message.dispatch") {
            if (remainingMessageDispatchFailures > 0) {
              remainingMessageDispatchFailures -= 1;
              return yield* Effect.die("simulated message dispatch failure");
            }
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
          if (command.type === "thread.delete") {
            yield* Ref.update(threadDeletes, (current) => [...current, command]);
          }
          if (command.type === "thread.create") {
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
      ...(options.trackMcp === undefined && options.forceStopClearsActive !== true
        ? {}
        : {
            forceStopThread: (input: unknown) =>
              Effect.gen(function* () {
                yield* Ref.update(forceStopCalls, (current) => [...current, input]);
                if (options.forceStopClearsActive === true) {
                  const threadId = (input as { readonly threadId?: string } | undefined)?.threadId;
                  if (threadId !== undefined) {
                    yield* Ref.update(busy, (current) => {
                      const next = new Set(current);
                      next.delete(threadId);
                      return next;
                    });
                  }
                }
                return { outcome: "killed" as const, sharedWithThreadIds: [] };
              }),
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
    const baseDatabase = NodeSqliteClient.layer({ filename: file });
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
    const baseDir = NodePath.dirname(file);
    const projectServiceLayer = Layer.effect(
      ProjectService.ProjectService,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        type ProjectRow = {
          readonly project_id: string;
          readonly title: string;
          readonly workspace_root: string;
        };
        const projectOfRow = (row: ProjectRow) => ({
          id: row.project_id,
          title: row.title,
          workspaceRoot: row.workspace_root,
        });
        return {
          getById: (id: ProjectId) =>
            sql<ProjectRow>`
              SELECT project_id, title, workspace_root FROM projection_projects
              WHERE project_id = ${id} AND deleted_at IS NULL LIMIT 1
            `.pipe(
              Effect.map((rows) =>
                rows[0] === undefined ? Option.none() : Option.some(projectOfRow(rows[0])),
              ),
              Effect.mapError(
                (cause) =>
                  new ProjectService.ProjectOperationError({
                    operation: "read-project",
                    projectId: id,
                    cause,
                  }),
              ),
            ),
          getByWorkspaceRoot: (workspaceRoot: string) =>
            sql<ProjectRow>`
              SELECT project_id, title, workspace_root FROM projection_projects
              WHERE workspace_root = ${workspaceRoot} AND deleted_at IS NULL LIMIT 1
            `.pipe(
              Effect.map((rows) =>
                rows[0] === undefined ? Option.none() : Option.some(projectOfRow(rows[0])),
              ),
              Effect.mapError(
                (cause) =>
                  new ProjectService.ProjectOperationError({
                    operation: "read-project",
                    workspaceRoot,
                    cause,
                  }),
              ),
            ),
          bootstrap: () => Effect.die("scratch project bootstrap is not used in this test harness"),
          update: () => Effect.die("scratch project update is not used in this test harness"),
        } as unknown as ProjectService.ProjectService["Service"];
      }),
    ).pipe(Layer.provide(database));
    const managedFoldersLayer = ManagedProjectFolders.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          database,
          projectServiceLayer,
          NodeServices.layer,
          ServerConfig.layerTest(baseDir, baseDir).pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(GitWorkflow.GitWorkflowService, {
            repositoryRoot: () => Effect.succeed(null),
          } as never),
          Layer.succeed(GitVcsDriver.GitVcsDriver, {} as never),
          secureRandom,
        ),
      ),
    );
    const settingsLayer = ServerSettings.layerTest({
      defaultModelSelection:
        options.defaultModelSelection === undefined ? model : options.defaultModelSelection,
      ...options.settingsOverrides,
    });
    const providerLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed(
        options.providers ?? [
          providerFixture({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            models: ["claude-opus-5-5"],
          }),
        ],
      ),
    } as never);
    const baseLayer = RoomService.layerWithOptions({
      botsRootDir: null,
      ...(options.stopWaitTimeoutMs === undefined
        ? {}
        : { stopWaitTimeoutMs: options.stopWaitTimeoutMs }),
    }).pipe(
      Layer.provide(threads),
      Layer.provide(database),
      Layer.provide(secureRandom),
      Layer.provide(managedFoldersLayer),
      Layer.provide(settingsLayer),
      Layer.provide(providerLayer),
    );
    const mcpLayer =
      options.trackMcp === undefined
        ? Layer.empty
        : Layer.mergeAll(
            Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
              revokeThread: (threadId: string) =>
                Effect.sync(() => {
                  options.trackMcp!.revoked.push(threadId);
                }),
            } as never),
            Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
              clearMcpSession: (threadId: string) =>
                Effect.sync(() => {
                  options.trackMcp!.cleared.push(threadId);
                }),
            } as never),
            Layer.succeed(McpGateway.McpGateway, {
              forgetThread: (threadId: string) =>
                Effect.sync(() => {
                  options.trackMcp!.forgotten.push(threadId);
                }),
            } as never),
          );
    const layer = baseLayer.pipe(Layer.provide(mcpLayer));
    const botsLayer = BotService.layer.pipe(
      Layer.provide(database),
      Layer.provide(settingsLayer),
      Layer.provide(providerLayer),
      Layer.provide(threads),
    );
    const membersLayer = RoomMemberService.layer.pipe(
      Layer.provide(database),
      Layer.provide(settingsLayer),
      Layer.provide(providerLayer),
      Layer.provide(threads),
    );
    return yield* Effect.gen(function* () {
      yield* runMigrations();
      const setupSql = yield* SqlClient.SqlClient;
      yield* setupSql`
        INSERT OR IGNORE INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        ) VALUES (
          ${projectId}, 'Rooms', ${NodePath.join(NodeOS.tmpdir(), "project-rooms")}, NULL, '[]',
          '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL
        )
      `;
      const rooms = yield* RoomService.RoomService;
      const bots = yield* BotService.BotService;
      const members = yield* RoomMemberService.RoomMemberService;
      return yield* use({
        rooms,
        bots,
        members,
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
        waiting,
        modes,
        usage,
        compactions,
        providerThreadFixtures,
        forceStopCalls,
        threadModelSelections,
      });
    }).pipe(
      Effect.provideService(CurrentCaller, TEST_OWNER_CALLER),
      Effect.provide(
        Layer.mergeAll(
          database,
          layer,
          mcpLayer,
          botsLayer,
          membersLayer,
          settingsLayer,
          providerLayer,
          threads,
        ),
      ),
    );
  });

const tempDatabase = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-rooms-"));
  return { dir, file: NodePath.join(dir, "statev2.sqlite") };
};

const roomInput = (
  handoffLimit: number,
  replyPolicy: "mentions" | "all" = "all",
  allowHandoffWithinCeiling?: boolean,
) => ({
  name: "daily",
  projectId,
  hostThreadId: hostThread,
  replyPolicy,
  handoffLimit,
  runtimeModeCeiling: "full-access" as const,
  ...(allowHandoffWithinCeiling === undefined ? {} : { allowHandoffWithinCeiling }),
});

const seed = (
  rooms: RoomService.RoomService["Service"],
  handoffLimit: number,
  replyPolicy: "mentions" | "all" = "all",
  allowHandoffWithinCeiling?: boolean,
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
    const room = yield* rooms.createRoom(
      roomInput(handoffLimit, replyPolicy, allowHandoffWithinCeiling),
    );
    const afterRed = yield* rooms.addMember({
      roomId: room.room.id,
      botId: red.id,
      threadId: redThread,
    });
    const afterBlue = yield* rooms.addMember({
      roomId: room.room.id,
      botId: blue.id,
      threadId: blueThread,
    });
    const redMemberId = afterRed.members.find(
      (m) => m.kind === "bot" && m.threadId === redThread,
    )!.memberId;
    const blueMemberId = afterBlue.members.find(
      (m) => m.kind === "bot" && m.threadId === blueThread,
    )!.memberId;
    return { red, blue, redMemberId, blueMemberId, roomId: room.room.id };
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
          const { roomId } = yield* seed(harness.rooms, 5, "all", false);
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
          const { roomId, redMemberId } = yield* seed(harness.rooms, 10, "mentions");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO room_instance_sessions (
              room_id, instance_id, thread_id, wakes_since_rotation, delivered_bytes_since_rotation,
              rotation_count, pending_fresh_context, last_rotation_at, updated_at
            ) VALUES (${roomId}, ${redMemberId}, ${redThread}, 24, 0, 0, 0, NULL, '2026-12-13T00:00:00.000Z')
          `;
          yield* harness.rooms.postHumanMessage({ roomId, text: "@red go on" });
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.strictEqual(dispatches[0]?.freshContext, true);
          const [row] = yield* sql<{ readonly wakes: number; readonly rotations: number }>`
            SELECT wakes_since_rotation AS wakes, rotation_count AS rotations
            FROM room_instance_sessions WHERE room_id = ${roomId} AND instance_id = ${redMemberId} AND thread_id = ${redThread}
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
          const { roomId, blueMemberId } = yield* seed(harness.rooms, 10, "mentions");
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
          assert.strictEqual(room.state.pending[0]?.targetMemberId, blueMemberId);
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
          const { roomId } = yield* seed(harness.rooms, 10, "all", false);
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
          const { roomId, redMemberId } = yield* seed(harness.rooms, 10, "all", false);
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
            memberId: redMemberId,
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
          const { roomId, blueMemberId } = yield* seed(harness.rooms, 30, "mentions");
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
            memberId: blueMemberId,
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
          // F017 enforces exclusive host_thread_id and member thread_id across rooms.
          const duplicateHost = yield* harness.rooms.createRoom(roomInput(10)).pipe(Effect.flip);
          assert.strictEqual(errorCode(duplicateHost), "conflict");

          const second = yield* harness.rooms.createRoom({
            name: "second",
            projectId,
            replyPolicy: "all",
            handoffLimit: 10,
          });
          const duplicateThread = yield* harness.rooms
            .addMember({ roomId: second.room.id, botId: red.id, threadId: redThread })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(duplicateThread), "conflict");

          const asked = yield* harness.rooms.ask({
            room: roomId,
            target: "blue",
            question: "room one question",
            threadId: redThread,
          });
          assert.strictEqual(asked.status, "delivered");
          const sql = yield* SqlClient.SqlClient;
          yield* insertRunOwner(sql, {
            threadId: blueThread,
            runId: "run:one",
            roomId,
          });
          yield* harness.rooms.observeMemberMessage({
            type: "assistant_message",
            threadId: blueThread,
            runId: "run:one",
            text: "room one answer",
          });
          const after = yield* harness.rooms.getRoom(roomId);
          assert.lengthOf(after.state.openAsks, 0);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.isTrue(
            dispatches.some(
              (message) =>
                message.threadId === redThread && message.text.includes("room one answer"),
            ),
          );
          assert.isDefined(blue);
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
          const { roomId, redMemberId } = yield* seed(harness.rooms, 10, "mentions");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            INSERT INTO room_instance_sessions (
              room_id, instance_id, thread_id, wakes_since_rotation, delivered_bytes_since_rotation,
              rotation_count, pending_fresh_context, last_rotation_at, updated_at
            ) VALUES (${roomId}, ${redMemberId}, ${redThread}, 24, 0, 0, 0, NULL, '1970-01-01T00:00:00.000Z')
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
        const { roomId } = yield* seed(harness.rooms, 10);
        const firstAsk = yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "first room question",
          threadId: redThread,
        });
        assert.strictEqual(firstAsk.status, "delivered");

        const sql = yield* SqlClient.SqlClient;
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:owned",
          roomId,
        });
        // Unknown run id owned by another room must not route to roomId.
        const otherRoom = yield* harness.rooms.createRoom({
          name: "other",
          projectId,
          replyPolicy: "all",
          handoffLimit: 10,
        });
        yield* insertRunOwner(sql, {
          threadId: blueThread,
          runId: "run:other",
          roomId: otherRoom.room.id,
        });
        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          runId: "run:other",
          text: "other room answer",
        });
        assert.lengthOf((yield* harness.rooms.getRoom(roomId)).state.openAsks, 1);

        yield* harness.rooms.observeMemberMessage({
          type: "assistant_message",
          threadId: blueThread,
          runId: "run:owned",
          text: "first room answer",
        });
        assert.lengthOf((yield* harness.rooms.getRoom(roomId)).state.openAsks, 0);
        const dispatches = yield* Ref.get(harness.dispatched);
        assert.lengthOf(
          dispatches.filter(
            (message) =>
              message.threadId === redThread && message.text.includes("first room answer"),
          ),
          1,
        );
      }),
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

const runEnded = (threadId: ThreadId) =>
  ({ type: "run.updated", threadId, payload: { id: "run:ended", status: "completed" } }) as never;

it.effect("keeps relaying after one event fails and one room fails", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    let events: Stream.Stream<never> = Stream.empty;
    yield* withHarness(
      db.file,
      (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId, red, blue } = yield* seed(harness.rooms, 10);
          yield* insertProject(sql, projectId, "Rooms");
          const second = yield* harness.rooms.createRoom({
            projectId,
            name: "second",
            replyPolicy: "all",
            handoffLimit: 10,
          });
          const withRed = yield* harness.rooms.addMember({
            roomId: second.room.id,
            botId: red.id,
          });
          const secondRed = withRed.members.find((m) => m.botId === red.id)!;
          const withBlue = yield* harness.rooms.addMember({
            roomId: second.room.id,
            botId: blue.id,
          });
          const secondBlue = withBlue.members.find((m) => m.botId === blue.id)!;
          const broken = roomId;
          const healthy = second.room.id;
          yield* Ref.set(harness.busy, new Set([blueThread, secondBlue.threadId]));
          const askedBroken = yield* harness.rooms.ask({
            room: broken,
            target: "blue",
            question: "broken room question",
            threadId: redThread,
          });
          assert.strictEqual(askedBroken.status, "queued");
          const askedHealthy = yield* harness.rooms.ask({
            room: healthy,
            target: "blue",
            question: "healthy room question",
            threadId: secondRed.threadId,
          });
          assert.strictEqual(askedHealthy.status, "queued");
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
            Stream.concat(Stream.fromEffect(Effect.sync(() => runEnded(secondBlue.threadId)))),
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
        const { roomId } = yield* seed(harness.rooms, 10);
        const second = yield* harness.rooms.createRoom({
          name: "second",
          projectId,
          replyPolicy: "all",
          handoffLimit: 10,
        });
        yield* harness.rooms.ask({
          room: "daily",
          target: "blue",
          question: "first fallback question",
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
        assert.lengthOf(firstRoom.state.openAsks, 1);
        assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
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
        const { roomId, redMemberId } = yield* seed(harness.rooms, 10, "all", false);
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
          memberId: redMemberId,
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
        // Phase 2.3 tombstone preserves historical room_timeline_messages while dropping run owners.
        assert.strictEqual(indexRows[0]?.count, 1);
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
        const { roomId, blue, blueMemberId } = yield* seed(harness.rooms, 10, "all", false);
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
          memberId: blueMemberId,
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
        const redMemberId = room.members.find(
          (m) => m.kind === "bot" && m.threadId === redThread,
        )!.memberId;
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
      // 缺必填项；空 evidence 与 workspace_file 证据已允许用于调研/未提交文件交接。
      assert.isTrue(Option.isNone(decode({ ...base, handoff: { ...base.handoff, done: "" } })));
      assert.isTrue(Option.isSome(decode({ ...base, handoff: { ...base.handoff, evidence: [] } })));
      assert.isTrue(
        Option.isSome(
          decode({
            ...base,
            handoff: {
              ...base.handoff,
              evidence: [{ kind: "workspace_file", path: "src/parser.ts", line: 42 }],
            },
          }),
        ),
      );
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
          const room = yield* harness.rooms.createRoom(roomInput(10, "mentions"));
          yield* harness.rooms.addMember({
            roomId: room.room.id,
            botId: bot.id,
            threadId: redThread,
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
            const room = yield* harness.rooms.createRoom({
              ...roomInput(5, "mentions"),
              runtimeModeCeiling: "full-access",
            });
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
            const room = yield* harness.rooms.createRoom({
              ...roomInput(5),
              runtimeModeCeiling: "full-access",
            });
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
              yield* sql`DELETE FROM room_instance_threads`;
              yield* sql`DELETE FROM room_member_instances`;
              yield* sql`DELETE FROM room_folders`;
              yield* sql`DELETE FROM rooms`;
              yield* sql`DELETE FROM bot_template_versions`;
              yield* sql`DELETE FROM bot_templates`;
              for (const [roomIndex, room] of sample.rooms.entries()) {
                const roomId = `room:${roomIndex}`;
                const createdAt = `2026-01-01T00:00:${String(roomIndex).padStart(2, "0")}.000Z`;
                const orchestrationJson = JSON.stringify({
                  mode: "router",
                  replyPolicy: room.replyPolicy,
                  handoffLimit: room.handoffLimit,
                });
                yield* sql`
                  INSERT INTO rooms (
                    room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
                    runtime_mode_ceiling, orchestration_json, epoch, route_generation,
                    metadata_version, paused, archived_at, created_at, updated_at
                  ) VALUES (
                    ${roomId}, ${room.name}, ${`thread:host-${roomIndex}`}, 'User',
                    ${room.replyPolicy}, ${room.handoffLimit}, 'approval-required',
                    ${orchestrationJson}, ${room.roomEpoch}, 0, 0,
                    ${room.roomPaused ? 1 : 0}, NULL, ${createdAt}, ${createdAt}
                  )
                `;
                yield* sql`
                  INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
                  VALUES (${roomId}, ${projectId}, 'read-write', ${createdAt}, 0)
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
                  if (member.kind !== "bot") continue;
                  const tplId = `tpl:prop:${roomIndex}:${memberIndex}`;
                  const botName = `Bot_${roomIndex}_${memberIndex}`;
                  const specJson = JSON.stringify({
                    persona: "persona",
                    defaultModel: { instanceId: "n9", model: "deepseek-chat" },
                    runtimeModeLimit: "full-access",
                    allowMcp: false,
                    seedNotes: [],
                  });
                  yield* sql`
                    INSERT INTO bot_templates (
                      template_id, name, name_key, status, head_version, source_json,
                      created_at, updated_at, deleted_at
                    ) VALUES (
                      ${tplId}, ${botName}, ${botName.toLowerCase()}, 'active', 1,
                      '{"kind":"manual"}', ${createdAt}, ${createdAt}, NULL
                    )
                  `;
                  yield* sql`
                    INSERT INTO bot_template_versions (
                      template_id, version, spec_json, content_hash, change_note, created_at
                    ) VALUES (
                      ${tplId}, 1, ${specJson}, 'prop-hash', NULL, ${createdAt}
                    )
                  `;
                  const instId = `rmi:prop-${roomIndex}-${memberIndex}`;
                  const threadId = `thread:${roomIndex}:${memberIndex}`;
                  yield* sql`
                    INSERT INTO room_member_instances (
                      instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
                      display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
                      current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
                      created_at, updated_at
                    ) VALUES (
                      ${instId}, ${roomId}, NULL, ${tplId}, 1, 'active',
                      ${botName}, ${specJson}, '{}', '{"kind":"all_mounted"}', '[]',
                      ${threadId}, NULL, ${`2026-01-01T00:00:0${member.joinedBucket}.000Z`},
                      NULL, NULL, ${createdAt}, ${createdAt}
                    )
                  `;
                  yield* sql`
                    INSERT INTO room_instance_threads (
                      room_id, instance_id, project_id, binding_kind, binding_status,
                      thread_id, scratch_dir, created_at
                    ) VALUES (
                      ${roomId}, ${instId}, ${projectId}, 'mounted', 'active',
                      ${threadId}, NULL, ${createdAt}
                    )
                  `;
                }
              }
              harness.resetSqlCalls();
              yield* Ref.set(harness.shellReads, 0);
              const listed = yield* harness.rooms.listRooms();
              assert.isAtMost(
                harness.sqlCalls(),
                sample.rooms.length === 0 ? 1 : 6,
                `case ${caseIndex}: batch query count`,
              );
              assert.strictEqual(yield* Ref.get(harness.shellReads), 0, `case ${caseIndex}`);
              assert.lengthOf(listed, sample.rooms.length);
              const withoutDerivedStatus = (members: ReadonlyArray<RoomMember>) =>
                members.map(
                  ({
                    health: _health,
                    lastActivityAt: _activity,
                    nextHeartbeatAt: _next,
                    ...member
                  }) => member,
                );
              for (const [listedIndex, summary] of listed.entries()) {
                const expectedRoomIndex = sample.rooms.length - 1 - listedIndex;
                assert.strictEqual(summary.room.id, RoomId.make(`room:${expectedRoomIndex}`));
                for (const member of summary.members) {
                  if (member.kind === "bot") assert.isDefined(member.health);
                }
                const single = yield* harness.rooms.getRoom(RoomId.make(summary.room.id));
                assert.deepStrictEqual(
                  { ...summary, members: withoutDerivedStatus(summary.members) },
                  { ...single, members: withoutDerivedStatus(single.members) },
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

it.effect("derives listRooms member health from runs, approvals and activity", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-23T01:00:00.000Z"));
        const { roomId } = yield* seed(harness.rooms, 8, "mentions");
        const sql = yield* SqlClient.SqlClient;
        const createdAt = "2026-12-23T00:00:00.000Z";
        const oldActivity = "2000-01-01T00:00:00.000Z";
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json
          ) VALUES (
            'run:health:red', ${redThread}, 1, 'claudeAgent', 'running', ${createdAt}, '{}'
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, status, requested_at, payload_json
          ) VALUES (
            'run:health:blue', ${blueThread}, 1, 'claudeAgent', 'failed', ${createdAt}, '{}'
          )
        `;
        const memberOf = (summary: RoomSummary, threadId: ThreadId) =>
          summary.members.find((member) => member.threadId === threadId)!;

        const working = yield* harness.rooms.listRooms();
        const workingRoom = working.find((summary) => summary.room.id === roomId)!;
        assert.strictEqual(memberOf(workingRoom, redThread).health, "working");
        assert.isNull(memberOf(workingRoom, redThread).lastActivityAt);
        assert.strictEqual(memberOf(workingRoom, blueThread).health, "crashed");

        yield* sql`
          INSERT INTO orchestration_v2_projection_runtime_requests (
            runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
          ) VALUES (
            'request:health:red', ${redThread}, 'node:health:red', 'approval', 'pending',
            ${createdAt}, '{}'
          )
        `;
        const waiting = yield* harness.rooms.listRooms();
        const waitingRoom = waiting.find((summary) => summary.room.id === roomId)!;
        assert.strictEqual(memberOf(waitingRoom, redThread).health, "waiting");

        yield* sql`
          UPDATE orchestration_v2_projection_runtime_requests
          SET status = 'completed'
          WHERE runtime_request_id = 'request:health:red'
        `;
        yield* sql`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
            actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            'event:health:activity', 'thread', ${redThread}, 1, 'message.updated', ${oldActivity},
            'server', '{}', '{}', 1
          )
        `;
        const stalled = yield* harness.rooms.listRooms();
        const stalledRoom = stalled.find((summary) => summary.room.id === roomId)!;
        assert.strictEqual(memberOf(stalledRoom, redThread).health, "stalled");
        assert.isNotNull(memberOf(stalledRoom, redThread).lastActivityAt);

        yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE thread_id = ${blueThread}`;
        const idle = yield* harness.rooms.listRooms();
        const idleRoom = idle.find((summary) => summary.room.id === roomId)!;
        assert.strictEqual(memberOf(idleRoom, blueThread).health, "idle");
        assert.isNull(memberOf(idleRoom, blueThread).lastActivityAt);
      }),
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
              name: `same-seq-${caseIndex}`,
              projectId,
              replyPolicy: "mentions",
              handoffLimit: 10,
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

it.effect("deletes an auto-created member thread when finalizing the room update fails", () =>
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
        // Pre-reservation fails before thread.create runs, leaving zero orphaned threads.
        yield* sql`
          CREATE TRIGGER fail_room_member_insert BEFORE INSERT ON room_member_instances
          BEGIN SELECT RAISE(ABORT, 'simulated member insert failure'); END
        `;
        const preFailure = yield* harness.rooms
          .addMember({ roomId: room.room.id, botId: bot.id })
          .pipe(Effect.flip);
        assert.strictEqual(errorCode(preFailure), "internal");
        assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
        yield* sql`DROP TRIGGER fail_room_member_insert`;

        // Failure after thread.create rolls back the reserved rows and deletes the created thread.
        yield* sql`
          CREATE TRIGGER fail_room_route_gen_update BEFORE UPDATE OF route_generation ON rooms
          BEGIN SELECT RAISE(ABORT, 'simulated room update failure'); END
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
        yield* sql`DROP TRIGGER fail_room_route_gen_update`;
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
            assert.strictEqual(item.author.name, "blue");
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
        const { roomId, red, blueMemberId } = yield* seed(harness.rooms, 10, "mentions");
        const sql = yield* SqlClient.SqlClient;
        const memberId = blueMemberId;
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
        const { roomId } = yield* seed(harness.rooms, 10, "mentions");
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

        const memberId = (yield* harness.rooms.getRoom(roomId)).members.find(
          (m) => m.kind === "bot" && m.threadId === redThread,
        )!.memberId;
        const rotated = yield* harness.rooms.rotateMemberSession({ roomId, memberId });
        assert.strictEqual(rotated.rotationCount, 1);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{
          readonly rotation_count: number;
          readonly last_rotation_at: string | null;
        }>`
          SELECT rotation_count, last_rotation_at FROM room_instance_sessions
          WHERE room_id = ${roomId} AND instance_id = ${memberId} AND thread_id = ${redThread}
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

const legacySpecJson = (persona: string) =>
  JSON.stringify({
    persona,
    defaultModel: model,
    runtimeModeLimit: "full-access",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  });

const insertLegacyRoom = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly name: string;
    readonly hostThreadId: string | null;
    readonly paused: boolean;
    readonly folders: ReadonlyArray<{
      readonly projectId: string;
      readonly access?: "read-only" | "read-write";
    }>;
    readonly utterances?: ReadonlyArray<{
      readonly utteranceNumber: number;
      readonly messageId: string;
      readonly text: string;
    }>;
    readonly pending?: ReadonlyArray<unknown>;
    readonly openAsks?: ReadonlyArray<unknown>;
    readonly openTells?: ReadonlyArray<unknown>;
    readonly epoch?: number;
    readonly archivedAt?: string | null;
  },
) =>
  Effect.gen(function* () {
    const now = "2026-12-13T00:00:00.000Z";
    const utterances = (input.utterances ?? []).map((utterance) => ({
      utteranceNumber: utterance.utteranceNumber,
      messageId: utterance.messageId,
      authorName: "You",
      text: utterance.text,
      eventSequence: utterance.utteranceNumber,
      createdAt: now,
    }));
    yield* sql`
      INSERT INTO rooms (
        room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
        paused, archived_at, project_binding, created_at, updated_at
      ) VALUES (
        ${input.roomId}, ${input.name}, ${input.hostThreadId}, 'You', 'mentions', 4,
        'approval-required',
        '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
        ${input.epoch ?? 0}, 0, 0, ${input.paused ? 1 : 0}, ${input.archivedAt ?? null}, 'legacy',
        ${now}, ${now}
      )
    `;
    for (const [index, folder] of input.folders.entries()) {
      yield* sql`
        INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
        VALUES (${input.roomId}, ${folder.projectId}, ${folder.access ?? "read-write"}, ${now}, ${index})
      `;
    }
    yield* sql`
      INSERT INTO room_route_state (
        room_id, epoch, last_sequence, human_utterance_count, handoff_count, handoff_limit,
        paused, stop_reason, watermarks_json, pending_json, open_asks_json, open_tells_json,
        human_utterances_json, delivered_json, command_receipts_json, updated_at
      ) VALUES (
        ${input.roomId}, ${input.epoch ?? 0}, ${utterances.length}, ${utterances.length}, 0, 4,
        ${input.paused ? 1 : 0}, ${input.paused ? "user" : null}, '{}',
        ${JSON.stringify(input.pending ?? [])}, ${JSON.stringify(input.openAsks ?? [])},
        ${JSON.stringify(input.openTells ?? [])}, ${JSON.stringify(utterances)},
        '[]', '{}', ${now}
      )
    `;
    for (const utterance of utterances) {
      yield* sql`
        INSERT INTO room_human_utterances (
          room_id, utterance_number, message_id, author_name, text, event_sequence, created_at
        ) VALUES (
          ${input.roomId}, ${utterance.utteranceNumber}, ${utterance.messageId},
          ${utterance.authorName}, ${utterance.text}, ${utterance.eventSequence},
          ${utterance.createdAt}
        )
      `;
    }
  });

const insertLegacyMember = (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly templateId: string;
    readonly displayName: string;
    readonly folderAccess: unknown;
    readonly currentThreadId: string | null;
    readonly threads: ReadonlyArray<{
      readonly projectId: string;
      readonly threadId: string;
      readonly bindingKind?: "mounted" | "scratch";
      readonly bindingStatus?: "active" | "detached";
      readonly scratchDir?: string | null;
    }>;
  },
) =>
  Effect.gen(function* () {
    const now = "2026-12-13T00:00:00.000Z";
    yield* sql`
      INSERT INTO room_member_instances (
        instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
        display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
        current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
        created_at, updated_at
      ) VALUES (
        ${input.instanceId}, ${input.roomId}, NULL, ${input.templateId}, 1, 'active',
        ${input.displayName}, ${legacySpecJson(input.displayName)}, '{}',
        ${JSON.stringify(input.folderAccess)},
        '["room.read_timeline","room.ask","room.tell","room.pin.write","room.note.write"]',
        ${input.currentThreadId}, NULL, ${now}, NULL, NULL, ${now}, ${now}
      )
    `;
    for (const thread of input.threads) {
      yield* sql`
        INSERT INTO room_instance_threads (
          room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir,
          created_at
        ) VALUES (
          ${input.roomId}, ${input.instanceId}, ${thread.projectId},
          ${thread.bindingKind ?? "mounted"}, ${thread.bindingStatus ?? "active"},
          ${thread.threadId}, ${thread.scratchDir ?? null}, ${now}
        )
      `;
    }
  });

describe("project-bound rooms and legacy binding", () => {
  it.effect("keeps bots inside the bound project and rejects folder structure changes", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const { roomId } = yield* seed(harness.rooms, 10);
          const room = yield* harness.rooms.getRoom(roomId);
          assert.strictEqual(room.room.projectBinding, "project");
          assert.isFalse(room.room.isZeroFolder);
          assert.strictEqual(room.room.hasHostThread, true);
          assert.deepStrictEqual(room.room.folders, [projectId]);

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

          const addRefused = yield* harness.rooms
            .addFolder({ roomId, projectId: docsProject })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(addRefused), "invalid_request");
          assert.include(addRefused.message, "one project");
          const removeRefused = yield* harness.rooms
            .removeFolder({ roomId, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(removeRefused), "invalid_request");

          const readOnly = yield* harness.rooms.setFolderAccess({
            roomId,
            projectId,
            access: "read-only",
          });
          assert.strictEqual(readOnly.room.mountedFolders?.[0]?.access, "read-only");
          const readWrite = yield* harness.rooms.setFolderAccess({
            roomId,
            projectId,
            access: "read-write",
          });
          assert.strictEqual(readWrite.room.mountedFolders?.[0]?.access, "read-write");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects new rooms without one active project matching every mount", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const base = {
            name: "bad room",
            replyPolicy: "mentions" as const,
            handoffLimit: 4,
          };
          assert.strictEqual(
            errorCode(yield* harness.rooms.createRoom(base).pipe(Effect.flip)),
            "invalid_request",
          );
          assert.strictEqual(
            errorCode(
              yield* harness.rooms
                .createRoom({ ...base, projectId, folders: [docsProject] })
                .pipe(Effect.flip),
            ),
            "invalid_request",
          );
          assert.strictEqual(
            errorCode(
              yield* harness.rooms
                .createRoom({
                  ...base,
                  projectId,
                  mountedFolders: [
                    { projectId, access: "read-write" },
                    { projectId: docsProject, access: "read-only" },
                  ],
                })
                .pipe(Effect.flip),
            ),
            "invalid_request",
          );
          const missing = yield* harness.rooms
            .createRoom({ ...base, projectId: "project:missing" as never })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(missing), "not_found");
          const wrongHost = yield* harness.rooms
            .createRoom({ ...base, projectId: docsProject, hostThreadId: hostThread })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(wrongHost), "not_found");
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          yield* sql`
            UPDATE projection_projects SET archived_at = '2026-12-14T00:00:00.000Z'
            WHERE project_id = ${docsProject}
          `;
          const archived = yield* harness.rooms
            .createRoom({ ...base, projectId: docsProject })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(archived), "invalid_request");
          assert.include(archived.message, "archived");

          const created = yield* harness.rooms.createRoom({ ...base, projectId });
          assert.strictEqual(created.room.projectBinding, "project");
          assert.strictEqual(created.room.hasHostThread, true);
          assert.deepStrictEqual(created.room.folders, [projectId]);
          const hostCreate = (yield* Ref.get(harness.threadCreates)).find(
            (command) => command.threadId === created.room.hostThreadId,
          );
          assert.strictEqual(hostCreate?.projectId, projectId);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects legacy room posting and member changes with bind guidance", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* harness.rooms.createBot({
            name: "legacybot",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          yield* insertLegacyRoom(sql, {
            roomId: "room:legacy-zero",
            name: "Legacy Zero",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          const posted = yield* harness.rooms
            .postHumanMessage({ roomId: RoomId.make("room:legacy-zero"), text: "hello" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(posted), "invalid_request");
          assert.include(posted.message, "not bound to a project");
          const added = yield* harness.rooms
            .addMember({
              roomId: RoomId.make("room:legacy-zero"),
              botId: bot.id,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(added), "invalid_request");
          assert.include(added.message, "not bound to a project");
          const resumed = yield* harness.rooms
            .resume(RoomId.make("room:legacy-zero"))
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(resumed), "invalid_request");

          const writesRoom = RoomId.make("room:legacy-writes");
          yield* insertLegacyRoom(sql, {
            roomId: writesRoom,
            name: "Legacy Writes",
            hostThreadId: hostThread,
            paused: true,
            folders: [{ projectId }],
          });
          yield* insertLegacyMember(sql, {
            roomId: writesRoom,
            instanceId: "rmi:legacy-member",
            templateId: String(bot.id),
            displayName: "Legacy Member",
            folderAccess: { kind: "all_mounted" },
            currentThreadId: redThread,
            threads: [{ projectId, threadId: redThread }],
          });
          const memberId = RoomMemberId.make("rmi:legacy-member");
          const ask = yield* harness.rooms
            .ask({ room: writesRoom, target: "legacybot", threadId: redThread, question: "hi" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(ask), "invalid_request");
          assert.include(ask.message, "not bound to a project");
          const summonExisting = yield* harness.rooms
            .summon({ threadId: hostThread, text: "@legacybot hi" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(summonExisting), "invalid_request");
          assert.include(summonExisting.message, "not bound to a project");
          const accept = yield* harness.rooms
            .acceptPending({ roomId: writesRoom, deliveryId: "delivery:none" as never })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(accept), "invalid_request");
          const removed = yield* harness.rooms
            .removeMember({ roomId: writesRoom, memberId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(removed), "invalid_request");
          const orchestration = yield* harness.rooms
            .updateOrchestration({
              roomId: writesRoom,
              orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(orchestration), "invalid_request");
          const access = yield* harness.rooms
            .setFolderAccess({ roomId: writesRoom, projectId, access: "read-only" })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(access), "invalid_request");
          const rotated = yield* harness.rooms
            .rotateMemberSession({ roomId: writesRoom, memberId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(rotated), "invalid_request");
          const heartbeat = yield* harness.rooms
            .updateMemberHeartbeat({
              roomId: writesRoom,
              memberId,
              heartbeat: { enabled: true, preset: "every-4h", weekdaysOnly: true },
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(heartbeat), "invalid_request");
          const heartbeatNow = yield* harness.rooms
            .runHeartbeatNow({ roomId: writesRoom, memberId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(heartbeatNow), "invalid_request");
          const statusPost = yield* harness.rooms
            .post({ room: writesRoom, text: "status", threadId: redThread })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(statusPost), "invalid_request");
          assert.include(statusPost.message, "not bound to a project");
          const rebuilt = yield* harness.rooms.rebuildSummary(writesRoom).pipe(Effect.flip);
          assert.strictEqual(errorCode(rebuilt), "invalid_request");
          assert.include(rebuilt.message, "not bound to a project");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("skips legacy rooms during startup recovery and due-work drain", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* harness.rooms.createBot({
            name: "legacydrain",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const roomId = RoomId.make("room:legacy-drain");
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Drain",
            hostThreadId: null,
            paused: false,
            folders: [],
            pending: [
              {
                deliveryId: "delivery:legacy-drain",
                sequence: 1,
                sourceKey: "human:1",
                sourceMessageId: "message:legacy-drain",
                targetMemberId: "rmi:legacy-drain",
                kind: "human",
                text: "do not dispatch",
                author: { kind: "human", name: "You" },
                runtimeModeCeiling: null,
                status: "pending",
                epoch: 0,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
            ],
          });
          yield* insertLegacyMember(sql, {
            roomId,
            instanceId: "rmi:legacy-drain",
            templateId: String(bot.id),
            displayName: "Legacy Drain Bot",
            folderAccess: { kind: "none" },
            currentThreadId: null,
            threads: [],
          });
          yield* Effect.scoped(harness.rooms.start());
          yield* harness.rooms.runDueWork();
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          const scratchRows = yield* sql<{ readonly cnt: number }>`
            SELECT COUNT(*) AS cnt FROM room_instance_threads WHERE room_id = ${roomId}
          `;
          assert.strictEqual(scratchRows[0]?.cnt, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("binds a legacy zero-folder room with a real host thread and keeps old history", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* harness.rooms.createBot({
            name: "legacyone",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const roomId = RoomId.make("room:legacy-zero");
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Zero",
            hostThreadId: null,
            paused: true,
            folders: [],
            utterances: [{ utteranceNumber: 1, messageId: "message:legacy-1", text: "old words" }],
          });
          yield* insertLegacyMember(sql, {
            roomId,
            instanceId: "rmi:legacy-one",
            templateId: String(bot.id),
            displayName: "Legacy One",
            folderAccess: { kind: "none" },
            currentThreadId: redThread,
            threads: [
              {
                projectId: "project:scratch",
                threadId: redThread,
                bindingKind: "scratch",
                scratchDir: "/tmp/legacy-scratch",
              },
            ],
          });

          const before = yield* harness.rooms.timeline({ roomId });
          const beforeItem = before.items.find((item) => item.type === "message");
          assert.strictEqual(beforeItem?.type, "message");
          if (beforeItem?.type === "message") assert.strictEqual(beforeItem.openable, false);
          const beforeRoom = (yield* harness.rooms.getRoom(roomId)).room;

          const bound = yield* harness.rooms.bindProject({
            roomId,
            projectId,
            commandId: "bind-legacy-zero",
          });
          assert.strictEqual(bound.room.projectBinding, "project");
          assert.isAbove(bound.room.routeGeneration ?? 0, beforeRoom.routeGeneration ?? 0);
          assert.strictEqual(bound.room.isZeroFolder, false);
          assert.strictEqual(bound.room.hasHostThread, true);
          assert.deepStrictEqual(bound.room.folders, [projectId]);
          assert.isFalse(String(bound.room.hostThreadId).startsWith("room-host:"));
          assert.strictEqual(bound.room.mountedFolders?.[0]?.access, "read-write");
          const hostCreates = (yield* Ref.get(harness.threadCreates)).filter(
            (command) => command.threadId === bound.room.hostThreadId,
          );
          assert.lengthOf(hostCreates, 1);
          assert.strictEqual(hostCreates[0]!.projectId, projectId);

          const member = bound.members.find(
            (candidate) => candidate.instanceId === "rmi:legacy-one",
          );
          assert.isDefined(member);
          assert.deepStrictEqual(member?.folderAccess, { kind: "all_mounted" });
          assert.isTrue(String(member?.threadId).startsWith("pending:"));
          assert.lengthOf(member?.threads ?? [], 0);
          const scratchRow = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${redThread}
          `;
          assert.strictEqual(scratchRow[0]?.binding_status, "detached");
          const tombstones = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${redThread}
          `;
          assert.lengthOf(tombstones, 1);

          const after = yield* harness.rooms.timeline({ roomId });
          const oldItem = after.items.find(
            (item) => item.type === "message" && item.messageId === "message:legacy-1",
          );
          assert.strictEqual(oldItem?.type, "message");
          if (oldItem?.type === "message") {
            assert.strictEqual(oldItem.openable, false);
            assert.strictEqual(oldItem.threadId, `room-host:${roomId}`);
          }

          const retried = yield* harness.rooms.bindProject({
            roomId,
            projectId,
            commandId: "bind-legacy-zero",
          });
          assert.strictEqual(retried.room.hostThreadId, bound.room.hostThreadId);
          assert.strictEqual(
            (yield* Ref.get(harness.threadCreates)).filter(
              (command) => command.projectId === projectId && command.title === "Legacy Zero",
            ).length,
            1,
          );
          const boundAgain = yield* harness.rooms
            .bindProject({ roomId, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(boundAgain), "conflict");

          yield* harness.rooms.postHumanMessage({ roomId, text: "@Legacy One new words" });
          const next = yield* harness.rooms.timeline({ roomId });
          const newItem = next.items.find(
            (item) => item.type === "message" && item.text === "@Legacy One new words",
          );
          assert.strictEqual(newItem?.type, "message");
          if (newItem?.type === "message") {
            assert.strictEqual(newItem.threadId, bound.room.hostThreadId);
            assert.isUndefined(newItem.openable);
          }
          const persistedUtterance = yield* sql<{ readonly thread_id: string | null }>`
            SELECT thread_id FROM room_human_utterances
            WHERE room_id = ${roomId} AND text = '@Legacy One new words'
            LIMIT 1
          `;
          assert.strictEqual(persistedUtterance[0]?.thread_id, bound.room.hostThreadId);
          const memberThread = (yield* Ref.get(harness.threadCreates)).find((command) =>
            command.title.includes("Legacy One"),
          );
          assert.isDefined(memberThread);
          assert.strictEqual(memberThread?.projectId, projectId);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("binds a legacy multi-folder room, reuses its host and detaches extra threads", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* harness.rooms.createBot({
            name: "legacytwo",
            persona: "implementer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const roomId = RoomId.make("room:legacy-multi");
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Multi",
            hostThreadId: hostThread,
            paused: true,
            folders: [
              { projectId, access: "read-only" },
              { projectId: docsProject, access: "read-write" },
            ],
            utterances: [
              { utteranceNumber: 1, messageId: "message:legacy-multi-1", text: "old multi" },
            ],
          });
          yield* insertLegacyMember(sql, {
            roomId,
            instanceId: "rmi:legacy-two",
            templateId: String(bot.id),
            displayName: "Legacy Two",
            folderAccess: {
              kind: "subset",
              folders: [{ projectId: docsProject, access: "read-write" }],
            },
            currentThreadId: redThread,
            threads: [
              { projectId, threadId: redThread },
              { projectId: docsProject, threadId: blueThread },
            ],
          });

          const bound = yield* harness.rooms.bindProject({
            roomId,
            projectId,
            modelSelection: { instanceId: "missing", model: "missing" } as never,
          });
          assert.strictEqual(bound.room.projectBinding, "project");
          assert.strictEqual(bound.room.hostThreadId, hostThread);
          assert.lengthOf(
            (yield* Ref.get(harness.threadCreates)).filter(
              (command) => command.title === "Legacy Multi",
            ),
            0,
          );
          assert.deepStrictEqual(bound.room.folders, [projectId]);
          assert.strictEqual(bound.room.mountedFolders?.[0]?.access, "read-only");
          const docsRow = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${blueThread}
          `;
          assert.strictEqual(docsRow[0]?.binding_status, "detached");
          const homeRow = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${redThread}
          `;
          assert.strictEqual(homeRow[0]?.binding_status, "active");
          const member = bound.members.find(
            (candidate) => candidate.instanceId === "rmi:legacy-two",
          );
          assert.deepStrictEqual(member?.folderAccess, { kind: "all_mounted" });
          assert.strictEqual(member?.threadId, redThread);
          assert.sameMembers(member?.threads.map((thread) => thread.threadId) ?? [], [redThread]);
          const oldItem = (yield* harness.rooms.timeline({ roomId })).items.find(
            (item) => item.type === "message" && item.messageId === "message:legacy-multi-1",
          );
          assert.strictEqual(oldItem?.type, "message");
          if (oldItem?.type === "message") {
            assert.strictEqual(oldItem.threadId, hostThread);
            assert.isUndefined(oldItem.openable);
          }
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("requires a stopped idle legacy room and an active project before binding", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE projection_projects SET archived_at = '2026-12-14T00:00:00.000Z'
            WHERE project_id = ${docsProject}
          `;
          const runningRoom = RoomId.make("room:legacy-running");
          yield* insertLegacyRoom(sql, {
            roomId: runningRoom,
            name: "Legacy Running",
            hostThreadId: null,
            paused: false,
            folders: [],
          });
          const running = yield* harness.rooms
            .bindProject({ roomId: runningRoom, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(running), "conflict");
          assert.include(running.message, "Stop the room");

          const archivedRoom = RoomId.make("room:legacy-archived");
          yield* insertLegacyRoom(sql, {
            roomId: archivedRoom,
            name: "Legacy Archived",
            hostThreadId: null,
            paused: true,
            archivedAt: "2026-12-14T00:00:00.000Z",
            folders: [],
          });
          const archived = yield* harness.rooms
            .bindProject({ roomId: archivedRoom, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(archived), "invalid_request");
          assert.include(archived.message, "Restore");

          const archivedProjectRoom = RoomId.make("room:legacy-archived-project");
          yield* insertLegacyRoom(sql, {
            roomId: archivedProjectRoom,
            name: "Legacy Archived Project",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          const archivedProject = yield* harness.rooms
            .bindProject({ roomId: archivedProjectRoom, projectId: docsProject })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(archivedProject), "invalid_request");
          assert.include(archivedProject.message, "archived");

          const missingProject = yield* harness.rooms
            .bindProject({ roomId: archivedProjectRoom, projectId: "project:missing" as never })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(missingProject), "not_found");

          const pendingRoom = RoomId.make("room:legacy-pending");
          yield* insertLegacyRoom(sql, {
            roomId: pendingRoom,
            name: "Legacy Pending",
            hostThreadId: null,
            paused: true,
            epoch: 1,
            folders: [],
            pending: [
              {
                deliveryId: "delivery:pending-1",
                sequence: 1,
                sourceKey: "human:1",
                sourceMessageId: "message:pending-1",
                targetMemberId: "rmi:legacy-three",
                kind: "human",
                text: "queued",
                author: { kind: "human", name: "You" },
                runtimeModeCeiling: null,
                status: "pending",
                epoch: 1,
                createdAt: "2026-12-13T00:00:00.000Z",
              },
            ],
            openAsks: [
              {
                askId: "ask:1",
                askerMemberId: "rmi:legacy-three",
                targetMemberId: "rmi:legacy-three",
                epoch: 1,
                sourceMessageId: "message:ask-1",
                question: "queued question?",
                createdAt: "2026-12-13T00:00:00.000Z",
              },
            ],
            openTells: [
              {
                tellId: "tell:1",
                senderMemberId: "rmi:legacy-three",
                targetMemberId: "rmi:legacy-three",
                epoch: 1,
                sourceMessageId: "message:tell-1",
                summary: "queued handoff",
                createdAt: "2026-12-13T00:00:00.000Z",
              },
            ],
          });
          const boundPending = yield* harness.rooms.bindProject({
            roomId: pendingRoom,
            projectId,
          });
          assert.strictEqual(boundPending.room.projectBinding, "project");
          const pendingAfterBind = yield* sql<{
            readonly pending_json: string;
            readonly open_asks_json: string;
            readonly open_tells_json: string;
          }>`
            SELECT pending_json, open_asks_json, open_tells_json
            FROM room_route_state WHERE room_id = ${pendingRoom}
          `;
          assert.strictEqual(pendingAfterBind[0]?.pending_json, "[]");
          assert.strictEqual(pendingAfterBind[0]?.open_asks_json, "[]");
          assert.strictEqual(pendingAfterBind[0]?.open_tells_json, "[]");

          const busyRoom = RoomId.make("room:legacy-busy");
          const bot = yield* harness.rooms.createBot({
            name: "legacythree",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          yield* insertLegacyRoom(sql, {
            roomId: busyRoom,
            name: "Legacy Busy",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          yield* insertLegacyMember(sql, {
            roomId: busyRoom,
            instanceId: "rmi:legacy-three",
            templateId: String(bot.id),
            displayName: "Legacy Three",
            folderAccess: { kind: "all_mounted" },
            currentThreadId: redThread,
            threads: [{ projectId, threadId: redThread }],
          });
          yield* Ref.set(harness.busy, new Set([redThread]));
          const busy = yield* harness.rooms
            .bindProject({ roomId: busyRoom, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(busy), "conflict");
          assert.include(busy.message, "active work");

          const hostBusyRoom = RoomId.make("room:legacy-host-busy");
          yield* insertLegacyRoom(sql, {
            roomId: hostBusyRoom,
            name: "Legacy Host Busy",
            hostThreadId: hostThread,
            paused: true,
            folders: [{ projectId }],
          });
          yield* Ref.set(harness.busy, new Set([hostThread]));
          const hostBusy = yield* harness.rooms
            .bindProject({ roomId: hostBusyRoom, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(hostBusy), "conflict");
          assert.include(hostBusy.message, "active work");
          yield* Ref.set(harness.busy, new Set());
          yield* Ref.set(harness.waiting, new Set([hostThread]));
          const hostWaiting = yield* harness.rooms
            .bindProject({ roomId: hostBusyRoom, projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(hostWaiting), "conflict");
          assert.include(hostWaiting.message, "active work");
          yield* Ref.set(harness.waiting, new Set());

          const alreadyBound = yield* harness.rooms.createRoom(roomInput(4)).pipe(
            Effect.flatMap((room) =>
              harness.rooms.bindProject({ roomId: room.room.id, projectId }),
            ),
            Effect.flip,
          );
          assert.strictEqual(errorCode(alreadyBound), "conflict");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "clears stale pending on bind and resume plus restart never dispatch it into the project",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const stalePendingRoom = RoomId.make("room:legacy-stale-pending");
        const pendingEntry = {
          deliveryId: "delivery:pending-old",
          sequence: 1,
          sourceKey: "human:1",
          sourceMessageId: "message:pending-old",
          targetMemberId: "rmi:legacy-three",
          kind: "human",
          text: "queued before stop",
          author: { kind: "human", name: "You" },
          runtimeModeCeiling: null,
          status: "pending",
          epoch: 0,
          createdAt: "2026-12-13T00:00:00.000Z",
        };
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const staleAsk = {
              askId: "ask:legacy-stale",
              askerMemberId: "rmi:legacy-three",
              targetMemberId: "rmi:legacy-three",
              epoch: 0,
              sourceMessageId: "message:ask-stale",
              question: "stale question?",
              createdAt: "2026-12-13T00:00:00.000Z",
            };
            const staleTell = {
              tellId: "tell:legacy-stale",
              senderMemberId: "rmi:legacy-three",
              targetMemberId: "rmi:legacy-three",
              epoch: 0,
              sourceMessageId: "message:tell-stale",
              summary: "stale handoff",
              createdAt: "2026-12-13T00:00:00.000Z",
            };
            yield* insertLegacyRoom(sql, {
              roomId: stalePendingRoom,
              name: "Legacy Stale Pending",
              hostThreadId: null,
              paused: false,
              epoch: 0,
              folders: [],
              pending: [pendingEntry],
              openAsks: [staleAsk],
              openTells: [staleTell],
            });
            const bot = yield* harness.rooms.createBot({
              name: "legacystale",
              persona: "reviewer",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            });
            yield* insertLegacyMember(sql, {
              roomId: stalePendingRoom,
              instanceId: "rmi:legacy-three",
              templateId: String(bot.id),
              displayName: "Legacy Stale",
              folderAccess: { kind: "all_mounted" },
              currentThreadId: redThread,
              threads: [{ projectId, threadId: redThread }],
            });
            yield* harness.rooms.stop(stalePendingRoom);
            yield* sql`
              UPDATE room_route_state
              SET open_asks_json = ${JSON.stringify([{ ...staleAsk, epoch: 1 }])},
                  open_tells_json = ${JSON.stringify([{ ...staleTell, epoch: 1 }])},
                  updated_at = ${"2026-12-13T00:00:00.000Z"}
              WHERE room_id = ${stalePendingRoom}
            `;
            const stoppedState = yield* sql<{
              readonly epoch: number;
              readonly pending_json: string;
              readonly open_asks_json: string;
              readonly open_tells_json: string;
            }>`
              SELECT epoch, pending_json, open_asks_json, open_tells_json
              FROM room_route_state WHERE room_id = ${stalePendingRoom}
            `;
            assert.strictEqual(stoppedState[0]?.epoch, 1);
            assert.include(stoppedState[0]?.pending_json, "delivery:pending-old");
            assert.include(stoppedState[0]?.open_asks_json, "ask:legacy-stale");
            assert.include(stoppedState[0]?.open_tells_json, "tell:legacy-stale");
            const bound = yield* harness.rooms.bindProject({
              roomId: stalePendingRoom,
              projectId,
            });
            assert.strictEqual(bound.room.projectBinding, "project");
            assert.deepStrictEqual(bound.state.pending, []);
            const cleared = yield* sql<{
              readonly pending_json: string;
              readonly open_asks_json: string;
              readonly open_tells_json: string;
            }>`
              SELECT pending_json, open_asks_json, open_tells_json
              FROM room_route_state WHERE room_id = ${stalePendingRoom}
            `;
            assert.strictEqual(cleared[0]?.pending_json, "[]");
            assert.strictEqual(cleared[0]?.open_asks_json, "[]");
            assert.strictEqual(cleared[0]?.open_tells_json, "[]");
            yield* harness.rooms.resume(stalePendingRoom);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          }),
        );
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.getRoom(stalePendingRoom);
            assert.strictEqual(room.room.projectBinding, "project");
            assert.deepStrictEqual(room.state.pending, []);
            yield* harness.rooms.resume(stalePendingRoom);
            yield* harness.rooms.start().pipe(Effect.scoped);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
            const pendingAfterRestart = yield* sql<{ readonly pending_json: string }>`
              SELECT pending_json FROM room_route_state WHERE room_id = ${stalePendingRoom}
            `;
            assert.strictEqual(pendingAfterRestart[0]?.pending_json, "[]");
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect(
    "cancels paused legacy rounds with running turns and persists stop fences on bind",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const roomId = RoomId.make("room:legacy-active-round");
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const bot = yield* harness.rooms.createBot({
              name: "legacyround",
              persona: "reviewer",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            });
            yield* insertLegacyRoom(sql, {
              roomId,
              name: "Legacy Active Round",
              hostThreadId: null,
              paused: true,
              folders: [],
            });
            yield* insertLegacyMember(sql, {
              roomId,
              instanceId: "rmi:legacy-three",
              templateId: String(bot.id),
              displayName: "Legacy Round",
              folderAccess: { kind: "all_mounted" },
              currentThreadId: redThread,
              threads: [{ projectId, threadId: redThread }],
            });
            const now = "2026-12-13T00:00:00.000Z";
            yield* sql`
              INSERT INTO room_rounds (
                round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
                max_turns, turns_used, status, budget_state, stop_reason, route_generation, epoch,
                lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
              ) VALUES (
                'rnd:legacy-paused', ${roomId}, 1, 'free_form', NULL, 3, 3, 'active', 'active',
                NULL, 0, 1, 'worker', '2026-12-13T00:02:00.000Z', ${now}, ${now}, ${now}
              )
            `;
            yield* sql`
              INSERT INTO room_round_turns (
                turn_id, round_id, room_id, ordinal, role, instance_id, isolation_mode, attempt,
                attempt_key, fencing_token, status, thread_id, run_id, created_at, updated_at
              ) VALUES
                ('turn:legacy-running', 'rnd:legacy-paused', ${roomId}, 0, 'speaker',
                 'rmi:legacy-three', NULL, 1,
                 'rr:rnd:legacy-paused:0:speaker:rmi:legacy-three:1', 0, 'running',
                 ${redThread}, 'run:legacy-running', ${now}, ${now}),
                ('turn:legacy-dispatching', 'rnd:legacy-paused', ${roomId}, 1, 'speaker',
                 'rmi:legacy-three', NULL, 1,
                 'rr:rnd:legacy-paused:1:speaker:rmi:legacy-three:1', 0, 'dispatching',
                 ${blueThread}, 'run:legacy-dispatching', ${now}, ${now}),
                ('turn:legacy-host-running', 'rnd:legacy-paused', ${roomId}, 2, 'speaker',
                 'rmi:legacy-three', NULL, 1,
                 'rr:rnd:legacy-paused:2:speaker:rmi:legacy-three:1', 0, 'running',
                 ${hostThread}, 'run:legacy-host-running', ${now}, ${now})
            `;
            const bound = yield* harness.rooms.bindProject({ roomId, projectId });
            assert.strictEqual(bound.room.projectBinding, "project");
            const rounds = yield* sql<{
              readonly round_id: string;
              readonly status: string;
              readonly stop_reason: string;
              readonly route_generation: number;
            }>`
              SELECT round_id, status, stop_reason, route_generation
              FROM room_rounds WHERE room_id = ${roomId}
            `;
            assert.strictEqual(rounds.length, 1);
            assert.strictEqual(rounds[0]?.status, "cancelled");
            assert.strictEqual(rounds[0]?.stop_reason, "room_bound");
            assert.isAtLeast(rounds[0]?.route_generation ?? 0, 1);
            const turns = yield* sql<{
              readonly status: string;
              readonly fencing_token: number;
            }>`
              SELECT status, fencing_token FROM room_round_turns WHERE room_id = ${roomId}
            `;
            assert.strictEqual(turns.length, 3);
            assert.isTrue(
              turns.every((row) => row.status === "cancelled" && row.fencing_token > 0),
            );
            const outbox = yield* sql<{ readonly thread_id: string }>`
              SELECT DISTINCT thread_id FROM orchestration_v2_effect_outbox
              WHERE effect_type = 'thread.stop'
            `;
            assert.sameMembers(
              outbox.map((row) => row.thread_id),
              [String(redThread), String(blueThread), String(hostThread)],
            );
          }),
        );
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.getRoom(roomId);
            assert.strictEqual(room.room.projectBinding, "project");
            const rounds = yield* sql<{ readonly status: string }>`
              SELECT status FROM room_rounds WHERE room_id = ${roomId}
            `;
            assert.strictEqual(rounds.length, 1);
            assert.strictEqual(rounds[0]?.status, "cancelled");
            yield* harness.rooms.resume(roomId);
            yield* harness.rooms.start().pipe(Effect.scoped);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("cancels a paused legacy room's needs_user round on bind", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const roomId = RoomId.make("room:legacy-needs-user-round");
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* harness.rooms.createBot({
            name: "legacywaiting",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Needs User",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          yield* insertLegacyMember(sql, {
            roomId,
            instanceId: "rmi:legacy-three",
            templateId: String(bot.id),
            displayName: "Legacy Waiting",
            folderAccess: { kind: "all_mounted" },
            currentThreadId: redThread,
            threads: [{ projectId, threadId: redThread }],
          });
          const now = "2026-12-13T00:00:00.000Z";
          yield* sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
              max_turns, turns_used, status, budget_state, stop_reason, route_generation, epoch,
              lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
            ) VALUES (
              'rnd:legacy-needs-user', ${roomId}, 1, 'moderated', 'rmi:legacy-three', 1, 1,
              'needs_user', 'active', NULL, 0, 1, 'worker', '2026-12-13T00:02:00.000Z', ${now}, ${now}, ${now}
            )
          `;
          const bound = yield* harness.rooms.bindProject({ roomId, projectId });
          assert.strictEqual(bound.room.projectBinding, "project");
          const rounds = yield* sql<{ readonly status: string }>`
            SELECT status FROM room_rounds WHERE room_id = ${roomId}
          `;
          assert.strictEqual(rounds.length, 1);
          assert.strictEqual(rounds[0]?.status, "cancelled");
          yield* harness.rooms.resume(roomId);
          yield* harness.rooms.start().pipe(Effect.scoped);
          assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("reports a missing real host thread as a diagnostic bind error", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          yield* insertLegacyRoom(sql, {
            roomId: "room:legacy-missing-host",
            name: "Legacy Missing Host",
            hostThreadId: "thread:missing-host",
            paused: true,
            folders: [{ projectId }],
          });
          const failed = yield* harness.rooms
            .bindProject({
              roomId: RoomId.make("room:legacy-missing-host"),
              projectId,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(failed), "invalid_request");
          assert.include(failed.message, "thread:missing-host");
          assert.include(failed.message, "no longer exists");
          assert.include(failed.message, "No orchestration projection exists");
          assert.include(failed.message, "Delete the room or repair");
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("maps a bare thread-not-found error to the same diagnostic", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            yield* insertLegacyRoom(sql, {
              roomId: "room:legacy-bare-host",
              name: "Legacy Bare Host",
              hostThreadId: hostThread,
              paused: true,
              folders: [{ projectId }],
            });
            const failed = yield* harness.rooms
              .bindProject({
                roomId: RoomId.make("room:legacy-bare-host"),
                projectId,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(failed), "invalid_request");
            assert.include(failed.message, String(hostThread));
            assert.include(failed.message, "No orchestration projection exists");
          }),
        {
          threads: {
            getThreadRecords: (threadId: ThreadId) =>
              Effect.fail({
                _tag: "ProjectionStoreThreadNotFoundError",
                threadId,
                message: `No orchestration projection exists for thread ${threadId}.`,
              } as never),
          },
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects binding while a live dispatch attempt exists", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const roomId = RoomId.make("room:legacy-live-dispatch");
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Live Dispatch",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          const now = "2026-12-13T00:00:00.000Z";
          yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-legacy-live', ${roomId}, 'owner', NULL, 1, 'run-legacy-live', 1, 1, 0,
              '{}', ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              'att-legacy-live', 'binding-legacy-live', ${roomId}, NULL, 'T1', 1, 'running', 1,
              NULL, 0, 1, 'null', ${projectId}, 'thread:dispatch-live', 'placed', 'none',
              ${now}, ${now}
            )
          `;
          const failed = yield* harness.rooms.bindProject({ roomId, projectId }).pipe(Effect.flip);
          assert.strictEqual(errorCode(failed), "conflict");
          assert.include(failed.message, "active work");
          assert.strictEqual((yield* harness.rooms.getRoom(roomId)).room.projectBinding, "legacy");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("checks removed members' leftover active threads when binding", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const bot = yield* harness.rooms.createBot({
            name: "legacyremoved",
            persona: "reviewer",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          const roomId = RoomId.make("room:legacy-removed-leftover");
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Removed Leftover",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          yield* insertLegacyMember(sql, {
            roomId,
            instanceId: "rmi:legacy-three",
            templateId: String(bot.id),
            displayName: "Legacy Three",
            folderAccess: { kind: "all_mounted" },
            currentThreadId: redThread,
            threads: [{ projectId, threadId: redThread }],
          });
          yield* sql`UPDATE room_member_instances SET status = 'removed' WHERE room_id = ${roomId}`;
          yield* Ref.set(harness.busy, new Set([redThread]));
          const failed = yield* harness.rooms.bindProject({ roomId, projectId }).pipe(Effect.flip);
          assert.strictEqual(errorCode(failed), "conflict");
          assert.include(failed.message, "active work");
          assert.strictEqual((yield* harness.rooms.getRoom(roomId)).room.projectBinding, "legacy");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("createRoom skips unused modelSelection validation when reusing a real host", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const created = yield* harness.rooms.createRoom({
            ...roomInput(4),
            modelSelection: { instanceId: "missing", model: "missing" } as never,
          });
          assert.strictEqual(created.room.hostThreadId, hostThread);
          assert.strictEqual(created.room.projectBinding, "project");
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("binds a multi-folder legacy room to a different project by creating a new host", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const roomId = RoomId.make("room:legacy-retarget");
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Retarget",
            hostThreadId: hostThread,
            paused: true,
            folders: [
              { projectId, access: "read-write" },
              { projectId: docsProject, access: "read-only" },
            ],
            utterances: [
              { utteranceNumber: 1, messageId: "message:legacy-retarget", text: "old host" },
            ],
          });
          const bound = yield* harness.rooms.bindProject({ roomId, projectId: docsProject });
          assert.strictEqual(bound.room.projectBinding, "project");
          assert.notStrictEqual(bound.room.hostThreadId, hostThread);
          assert.deepStrictEqual(bound.room.folders, [docsProject]);
          assert.strictEqual(bound.room.mountedFolders?.[0]?.access, "read-only");
          const creates = yield* Ref.get(harness.threadCreates);
          assert.isTrue(
            creates.some(
              (command) =>
                command.projectId === docsProject && command.threadId === bound.room.hostThreadId,
            ),
          );
          const oldItem = (yield* harness.rooms.timeline({ roomId })).items.find(
            (item) => item.type === "message" && item.messageId === "message:legacy-retarget",
          );
          assert.strictEqual(oldItem?.type, "message");
          if (oldItem?.type === "message") {
            assert.strictEqual(oldItem.threadId, hostThread);
            assert.isUndefined(oldItem.openable);
          }
          assert.isAbove(creates.length, 0);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects the scratch project for creating and binding rooms", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const scratchProject = "project:scratch";
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, default_model_selection_json, scripts_json,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${scratchProject}, 'No project', ${NodePath.join(db.dir, "scratch")}, NULL, '[]',
                '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL
              )
            `;
          const created = yield* harness.rooms
            .createRoom({
              name: "scratch attempt",
              projectId: scratchProject as never,
              mountedFolders: [{ projectId: scratchProject as never, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(created), "invalid_request");
          assert.include(created.message, "scratch");
          yield* insertLegacyRoom(sql, {
            roomId: "room:legacy-scratch-target",
            name: "Legacy Scratch Target",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          const bound = yield* harness.rooms
            .bindProject({
              roomId: RoomId.make("room:legacy-scratch-target"),
              projectId: scratchProject as never,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(bound), "invalid_request");
          assert.include(bound.message, "scratch");
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("fails closed when active-work queries error and cleans up a newly created host", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            yield* insertLegacyRoom(sql, {
              roomId: "room:legacy-query-error",
              name: "Legacy Query Error",
              hostThreadId: hostThread,
              paused: true,
              folders: [],
            });
            const failed = yield* harness.rooms
              .bindProject({
                roomId: RoomId.make("room:legacy-query-error"),
                projectId,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(failed), "internal");
            assert.include(failed.message, String(hostThread));
            assert.include(failed.message, "thread store down");
          }),
        { threads: { getThreadRecords: () => Effect.fail("thread store down" as never) } },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });

      const db2 = tempDatabase();
      yield* withHarness(db2.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE room_dispatch_attempts`;
          yield* insertLegacyRoom(sql, {
            roomId: "room:legacy-dispatch-error",
            name: "Legacy Dispatch Error",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          const failed = yield* harness.rooms
            .bindProject({ roomId: RoomId.make("room:legacy-dispatch-error"), projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(failed), "internal");
          assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
        }),
      );
      NodeFS.rmSync(db2.dir, { recursive: true, force: true });

      const db3 = tempDatabase();
      yield* withHarness(db3.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const sql = yield* SqlClient.SqlClient;
          const roomId = "room:legacy-bind-failure";
          yield* insertLegacyRoom(sql, {
            roomId,
            name: "Legacy Bind Failure",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          yield* sql`
            CREATE TRIGGER fail_bind_folder BEFORE INSERT ON room_folders
            WHEN NEW.room_id = 'room:legacy-bind-failure'
            BEGIN
              SELECT RAISE(ABORT, 'bind folder refusal');
            END
          `;
          const failed = yield* harness.rooms
            .bindProject({ roomId: RoomId.make(roomId), projectId })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(failed), "internal");
          const creates = yield* Ref.get(harness.threadCreates);
          assert.lengthOf(creates, 1);
          const deletes = yield* Ref.get(harness.threadDeletes);
          assert.isTrue(deletes.some((command) => command.threadId === creates[0]!.threadId));
          assert.strictEqual(
            (yield* harness.rooms.getRoom(RoomId.make(roomId))).room.projectBinding,
            "legacy",
          );
          const badModelRoom = "room:legacy-bad-model";
          yield* insertLegacyRoom(sql, {
            roomId: badModelRoom,
            name: "Legacy Bad Model",
            hostThreadId: null,
            paused: true,
            folders: [],
          });
          const beforeCreates = (yield* Ref.get(harness.threadCreates)).length;
          const badModel = yield* harness.rooms
            .bindProject({
              roomId: RoomId.make(badModelRoom),
              projectId,
              modelSelection: { instanceId: "missing", model: "missing" } as never,
            })
            .pipe(Effect.flip);
          assert.strictEqual(errorCode(badModel), "provider_disabled");
          assert.strictEqual((yield* Ref.get(harness.threadCreates)).length, beforeCreates);
          assert.strictEqual(
            (yield* harness.rooms.getRoom(RoomId.make(badModelRoom))).room.projectBinding,
            "legacy",
          );
        }),
      );
      NodeFS.rmSync(db3.dir, { recursive: true, force: true });
    }),
  );
});

describe("rooms without a host thread first", () => {
  it.effect("creates a project room's host thread with the project's defaults", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          yield* seedFolders;
          const room = yield* harness.rooms.createRoom({
            name: "standalone",
            projectId,
            replyPolicy: "mentions",
            handoffLimit: 4,
          });
          const creates = yield* Ref.get(harness.threadCreates);
          assert.lengthOf(creates, 1);
          assert.strictEqual(creates[0]!.title, "standalone");
          assert.strictEqual(creates[0]!.projectId, projectId);
          assert.deepStrictEqual(creates[0]!.modelSelection, model);
          assert.strictEqual(room.room.hostThreadId, creates[0]!.threadId);
          assert.deepStrictEqual(room.room.folders, [projectId]);
          assert.strictEqual(room.room.projectBinding, "project");
          assert.isFalse(room.room.isZeroFolder);
          assert.strictEqual(room.members.find((member) => member.kind === "human")?.name, "You");
          const unknown = yield* harness.rooms
            .createRoom({
              name: "nowhere",
              projectId: "project:missing" as never,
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
          assert.strictEqual(first.room.room.projectBinding, "project");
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

  it.effect("summoning an instantiated Bot fences active dispatch threads when it joins", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const room = yield* harness.rooms.createRoom(roomInput(5));
          const now = "2026-01-01T00:00:00.000Z";
          const spec = {
            persona: "Scout",
            defaultModel: model,
            runtimeModeLimit: "approval-required",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          };
          yield* sql`
            INSERT INTO bot_templates (
              template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
            ) VALUES (
              'tpl:scout', 'scout', 'scout', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO bot_template_versions (
              template_id, version, spec_json, content_hash, change_note, created_at
            ) VALUES (
              'tpl:scout', 1, ${JSON.stringify(spec)}, 'hash-scout', NULL, ${now}
            )
          `;
          yield* sql`
            INSERT INTO bots (
              bot_id, name, name_key, status, template_id, pinned_version, baseline_json,
              overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
            ) VALUES (
              'bot:scout', 'scout', 'scout', 'active', 'tpl:scout', 1, ${JSON.stringify(spec)},
              '{}', NULL, ${now}, ${now}, NULL
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-summon-bot', ${room.room.id}, 'owner', NULL, 1, 'run-summon', 1, 1, 0,
              '{}', ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              'att-summon-bot', 'binding-summon-bot', ${room.room.id}, NULL, 'T1', 1, 'running', 1,
              NULL, 0, 1, 'null', ${projectId}, 'thread:dispatch-summon-bot', 'placed', 'none',
              ${now}, ${now}
            )
          `;
          const summoned = yield* harness.rooms.summon({ threadId: hostThread, text: "@scout hi" });
          const member = summoned.room.members.find((candidate) => candidate.name === "scout");
          assert.isDefined(member);
          assert.strictEqual(member!.sourceBotId, "bot:scout");
          const tombstones = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM room_deleted_tombstoned_threads
            WHERE thread_id = 'thread:dispatch-summon-bot'
          `;
          assert.lengthOf(tombstones, 1);
          const fences = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = 'thread:dispatch-summon-bot' AND effect_type = 'thread.stop'
          `;
          assert.isAtLeast(fences.length, 1);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "hides snapshot templates from legacy bot listing, summoning, addMember and updateBot",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const now = "2026-01-01T00:00:00.000Z";
            const spec: BotTemplateSpec = {
              persona: "Hidden snapshot",
              defaultModel: model,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            };
            const legacySpec: BotTemplateSpec = {
              ...spec,
              persona: "Legacy",
            };
            yield* sql`
              INSERT INTO bot_templates (
                template_id, name, name_key, status, head_version, source_json,
                created_at, updated_at, deleted_at
              ) VALUES (
                'tpl:legacy', 'legacybot', 'legacybot', 'active', 1,
                '{"kind":"legacy_bot","legacyBotId":"bot:old"}', ${now}, ${now}, NULL
              )
            `;
            yield* sql`
              INSERT INTO bot_template_versions (
                template_id, version, spec_json, content_hash, change_note, created_at
              ) VALUES (
                'tpl:legacy', 1, ${JSON.stringify(legacySpec)}, 'hash-legacy', NULL, ${now}
              )
            `;

            const listed = yield* harness.rooms.listBots();
            assert.deepEqual(
              listed.bots.map((bot) => bot.id),
              [BotId.make("tpl:legacy")],
            );

            const created = yield* harness.bots.create({
              spec,
              name: "CustomBot",
              copySeedNotes: true,
            });
            const room = yield* harness.rooms.createRoom(roomInput(5));
            const addRejected = yield* harness.rooms
              .addMember({ roomId: room.room.id, botId: BotId.make(String(created.templateId)) })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(addRejected), "not_found");
            const updateRejected = yield* harness.rooms
              .updateBot({ botId: BotId.make(String(created.templateId)), name: "renamed" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(updateRejected), "not_found");
            const snapshotName = (yield* sql<{
              readonly name: string;
            }>`SELECT name FROM bot_templates WHERE template_id = ${created.templateId}`)[0]!.name;
            assert.strictEqual(snapshotName.startsWith("bot:"), true);
            const summonRejected = yield* harness.rooms
              .summon({ threadId: hostThread, text: `@${snapshotName} hello` })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(summonRejected), "invalid_request");
            assert.lengthOf(yield* harness.rooms.listRooms(), 1);
            const summoned = yield* harness.rooms.summon({
              threadId: hostThread,
              text: "@legacybot hello",
            });
            assert.isDefined(summoned.room.members.find((member) => member.name === "legacybot"));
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

          assert.strictEqual((yield* harness.rooms.deleteRoom(roomId)).roomId, roomId);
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

  it.effect("deleteRoom disables scheduled tasks targeting that room and replays commandId", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const first = yield* seed(harness.rooms, 4);
          const second = yield* harness.rooms.createRoom({
            name: "Other Room",
            projectId,
            replyPolicy: "mentions",
            handoffLimit: 4,
          });
          const insertTask = (taskId: string, roomId: RoomId) => sql`
            INSERT INTO scheduled_tasks (
              task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
              thread_mode, room_id, workspace_strategy_json, model_selection_json,
              runtime_mode, interaction_mode, created_by, creation_source, next_run_at,
              last_run_status, run_count, created_at, updated_at
            ) VALUES (
              ${taskId}, ${taskId}, 'ping', 1, '{"type":"interval","everyMs":60000}',
              ${projectId}, NULL, 'new_thread', ${roomId}, '{"type":"primary"}',
              '{"instanceId":"n9","model":"deepseek-chat"}', 'approval-required',
              'default', 'user', 'server', '2026-12-28T10:00:00.000Z',
              'idle', 0, '2026-12-28T09:00:00.000Z', '2026-12-28T09:00:00.000Z'
            )
          `;
          yield* insertTask("task:room-one", first.roomId);
          yield* insertTask("task:room-two", second.room.id);

          const commandId = "cmd:delete-room-once";
          const deleted = yield* harness.rooms.deleteRoom({ roomId: first.roomId, commandId });
          assert.strictEqual(deleted.roomId, first.roomId);
          const replayed = yield* harness.rooms.deleteRoom({ roomId: first.roomId, commandId });
          assert.strictEqual(replayed.roomId, first.roomId);

          const rows = yield* sql<{
            readonly task_id: string;
            readonly enabled: number;
            readonly next_run_at: string | null;
          }>`
            SELECT task_id, enabled, next_run_at
            FROM scheduled_tasks
            WHERE task_id IN ('task:room-one', 'task:room-two')
            ORDER BY task_id ASC
          `;
          assert.deepStrictEqual(rows, [
            { task_id: "task:room-one", enabled: 0, next_run_at: null },
            { task_id: "task:room-two", enabled: 1, next_run_at: "2026-12-28T10:00:00.000Z" },
          ]);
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

describe("Phase 2.4 ordered stop and MCP revocation", () => {
  it.effect("stopWithReceipt reports only observed-terminal threads and revokes MCP sessions", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId } = yield* seed(harness.rooms, 4);
            yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
            const receipt = yield* harness.rooms.stopWithReceipt(roomId);
            assert.sameMembers([...receipt.confirmedThreads].map(String), [String(blueThread)]);
            assert.sameMembers([...receipt.unconfirmed].map(String), [String(redThread)]);
            assert.include(tracker.revoked.map(String), String(redThread));
            assert.include(tracker.revoked.map(String), String(blueThread));
            assert.include(tracker.cleared.map(String), String(redThread));
            assert.include(tracker.cleared.map(String), String(blueThread));
            assert.include(tracker.forgotten.map(String), String(redThread));
            assert.include(tracker.forgotten.map(String), String(blueThread));
            const forced = yield* Ref.get(harness.forceStopCalls);
            assert.lengthOf(forced, 1);
            assert.strictEqual((forced[0] as { readonly threadId?: ThreadId }).threadId, redThread);
            assert.isTrue(
              String((forced[0] as { readonly commandId?: string }).commandId).endsWith(
                ":force-stop",
              ),
            );
          }),
        { stopWaitTimeoutMs: 0, trackMcp: tracker },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("archive revokes every member thread's MCP access", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId } = yield* seed(harness.rooms, 4);
            yield* harness.rooms.archive(roomId);
            assert.include(tracker.revoked.map(String), String(redThread));
            assert.include(tracker.revoked.map(String), String(blueThread));
            assert.include(tracker.cleared.map(String), String(redThread));
            assert.include(tracker.cleared.map(String), String(blueThread));
            assert.include(tracker.forgotten.map(String), String(redThread));
            assert.include(tracker.forgotten.map(String), String(blueThread));
          }),
        { stopWaitTimeoutMs: 0, trackMcp: tracker },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("removeMember revokes only the removed member's threads", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId, redMemberId } = yield* seed(harness.rooms, 4);
            yield* harness.rooms.removeMember({ roomId, memberId: redMemberId });
            assert.include(tracker.revoked.map(String), String(redThread));
            assert.include(tracker.cleared.map(String), String(redThread));
            assert.include(tracker.forgotten.map(String), String(redThread));
          }),
        { stopWaitTimeoutMs: 0, trackMcp: tracker },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "deleteRoom keeps pending outbox stop work and completes force stop for active runtime",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const tracker = {
          revoked: [] as Array<string>,
          cleared: [] as Array<string>,
          forgotten: [] as Array<string>,
        };
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              const { roomId } = yield* seed(harness.rooms, 4);
              yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
              const sql = yield* SqlClient.SqlClient;
              yield* sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id, command_id, thread_id, effect_type, payload_json,
                status, attempt_count, available_at, created_at, updated_at
              ) VALUES (
                'pending-stop-1', 'pending-stop-1', ${redThread}, 'thread.stop',
                '{"type":"thread.stop"}', 'pending', 0,
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
              )
            `;
              yield* harness.rooms.deleteRoom(roomId);
              const pending = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id FROM orchestration_v2_effect_outbox WHERE effect_id = 'pending-stop-1'
            `;
              assert.lengthOf(pending, 1);
              assert.include(tracker.revoked.map(String), String(redThread));
              assert.include(tracker.cleared.map(String), String(redThread));
              assert.include(tracker.forgotten.map(String), String(redThread));
              const forced = yield* Ref.get(harness.forceStopCalls);
              assert.lengthOf(forced, 1);
              assert.strictEqual(
                (forced[0] as { readonly threadId?: ThreadId }).threadId,
                redThread,
              );
            }),
          { stopWaitTimeoutMs: 0, forceStopClearsActive: true, trackMcp: tracker },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("setFolderAccess downgrade persists a concrete thread.stop fence on replay", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId } = yield* seed(harness.rooms, 4);
            yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
            const sql = yield* SqlClient.SqlClient;
            const input = {
              roomId,
              projectId,
              access: "read-only" as const,
              commandId: "cmd-downgrade-1",
            };
            yield* harness.rooms.setFolderAccess(input);
            const rows = yield* sql<{ readonly payload_json: string }>`
              SELECT payload_json FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${redThread} AND effect_type = 'thread.stop'
            `;
            assert.isAtLeast(rows.length, 1);
            const payload = JSON.parse(rows[0]!.payload_json) as {
              readonly type: string;
              readonly roomId: string;
              readonly epoch: number;
              readonly routeGeneration: number;
            };
            assert.strictEqual(payload.type, "thread.stop");
            assert.strictEqual(payload.roomId, String(roomId));
            yield* harness.rooms.setFolderAccess(input).pipe(Effect.ignore);
            const replayed = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${redThread} AND effect_type = 'thread.stop'
            `;
            assert.lengthOf(replayed, 1);
          }),
        { stopWaitTimeoutMs: 0 },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
  it.effect("stop fences detached room threads and revokes their MCP access", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId, redMemberId } = yield* seed(harness.rooms, 4);
            const detachedThread = ThreadId.make("thread:detached-room-member");
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${roomId}, ${redMemberId}, ${docsProject}, 'mounted', 'detached', ${detachedThread}, NULL,
                '2026-01-01T00:00:01.000Z'
              )
            `;
            yield* harness.rooms.stopWithReceipt(roomId);
            const rows = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'thread.stop'
            `;
            const fenced = rows.map((row) => row.thread_id);
            assert.include(fenced, String(redThread));
            assert.include(fenced, String(blueThread));
            assert.include(fenced, String(detachedThread));
            assert.include(tracker.revoked.map(String), String(detachedThread));
            assert.include(tracker.cleared.map(String), String(detachedThread));
            assert.include(tracker.forgotten.map(String), String(detachedThread));
          }),
        { stopWaitTimeoutMs: 0, trackMcp: tracker },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "room stop, folder access downgrade, and ceiling lowering roll back when fence persistence fails",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const { roomId } = yield* seed(harness.rooms, 4);
            const beforeStop = yield* harness.rooms.getRoom(roomId);
            yield* sql`
              CREATE TRIGGER fail_room_stop_outbox BEFORE INSERT ON orchestration_v2_effect_outbox
              BEGIN SELECT RAISE(ABORT, 'simulated outbox write failure'); END
            `;
            const stopFailure = yield* harness.rooms.stopWithReceipt(roomId).pipe(Effect.flip);
            assert.strictEqual(errorCode(stopFailure), "internal");
            const lowerFailure = yield* harness.rooms
              .updateOrchestration({
                roomId,
                orchestration: { mode: "router", replyPolicy: "all", handoffLimit: 4 },
                runtimeModeCeiling: "approval-required",
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(lowerFailure), "internal");
            const accessFailure = yield* harness.rooms
              .setFolderAccess({ roomId, projectId, access: "read-only" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(accessFailure), "internal");
            yield* sql`DROP TRIGGER fail_room_stop_outbox`;
            const afterFailure = yield* harness.rooms.getRoom(roomId);
            assert.strictEqual(afterFailure.room.paused, beforeStop.room.paused);
            assert.strictEqual(afterFailure.room.epoch, beforeStop.room.epoch);
            assert.strictEqual(afterFailure.room.runtimeModeCeiling, "full-access");
            assert.strictEqual(afterFailure.room.mountedFolders?.[0]?.access, "read-write");
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect(
    "unrelated room routeGeneration bump does not stale a persisted running stop fence",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const tracker = {
          revoked: [] as Array<string>,
          cleared: [] as Array<string>,
          forgotten: [] as Array<string>,
        };
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              const { roomId } = yield* seed(harness.rooms, 4);
              yield* Ref.update(harness.busy, (current) => new Set([...current, redThread]));
              const orchestration = {
                mode: "router" as const,
                replyPolicy: "all" as const,
                handoffLimit: 4,
              };
              yield* harness.rooms.updateOrchestration({
                roomId,
                orchestration,
                runtimeModeCeiling: "approval-required",
              });
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql<{
                readonly payload_json: string;
                readonly thread_id: string;
              }>`
              SELECT payload_json, thread_id FROM orchestration_v2_effect_outbox
              WHERE effect_type = 'thread.stop' AND thread_id = ${redThread}
              ORDER BY created_at ASC
              LIMIT 1
            `;
              assert.lengthOf(rows, 1);
              const fencePayload = JSON.parse(rows[0]!.payload_json) as {
                readonly runId?: string;
                readonly providerTurnId?: string;
                readonly providerSessionId?: string;
                readonly roomId?: string;
                readonly epoch?: number;
                readonly routeGeneration?: number;
              };
              assert.isString(fencePayload.runId);

              // An unrelated room update bumps route_generation after the fence was persisted.
              yield* harness.rooms.updateOrchestration({
                roomId,
                orchestration,
                runtimeModeCeiling: "approval-required",
              });
              tracker.revoked.length = 0;
              tracker.cleared.length = 0;
              tracker.forgotten.length = 0;
              let active = true;
              const stopCommands: Array<string> = [];
              const outcome = yield* executeThreadStop({
                fence: {
                  threadId: redThread,
                  ...(fencePayload.runId === undefined
                    ? {}
                    : { runId: RunId.make(fencePayload.runId) }),
                  ...(fencePayload.roomId === undefined
                    ? {}
                    : { roomId: fencePayload.roomId as never }),
                  ...(fencePayload.epoch === undefined ? {} : { epoch: fencePayload.epoch }),
                  ...(fencePayload.routeGeneration === undefined
                    ? {}
                    : { routeGeneration: fencePayload.routeGeneration }),
                },
                effectId: "effect:route-bump-race",
                threads: {
                  getThreadRecords: () =>
                    Effect.succeed({
                      thread: { id: redThread, deletedAt: null },
                      runs: [
                        {
                          id: RunId.make(`run:${redThread}:busy`),
                          ordinal: 1,
                          status: active ? "running" : "cancelled",
                        },
                      ],
                      providerThreads: [],
                      providerTurns: [],
                      subagents: [],
                    } as never),
                  dispatch: (command: { readonly type: string }) =>
                    Effect.sync(() => {
                      if (command.type === "thread.stop") active = false;
                      stopCommands.push(command.type);
                      return { sequence: 1, storedEvents: [] } as never;
                    }),
                  forceStopThread: () => Effect.die("unexpected force stop"),
                } as never,
                waitTimeoutMs: 0,
              });
              assert.equal(outcome.status, "stopped");
              assert.deepEqual(stopCommands, ["thread.stop"]);
              assert.include(tracker.revoked.map(String), String(redThread));
            }),
          { stopWaitTimeoutMs: 0, trackMcp: tracker },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("active subagents keep a thread unconfirmed in the stop receipt", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId } = yield* seed(harness.rooms, 4);
            const receipt = yield* harness.rooms.stopWithReceipt(roomId);
            assert.include(receipt.unconfirmed.map(String), String(redThread));
            assert.notInclude(receipt.confirmedThreads.map(String), String(redThread));
            assert.include(receipt.confirmedThreads.map(String), String(blueThread));
          }),
        { stopWaitTimeoutMs: 0, trackMcp: tracker, activeSubagents: [redThread] },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("setFolderAccess downgrade fences bound project threads and revokes MCP access", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const { roomId } = yield* seed(harness.rooms, 4);
            yield* harness.rooms.setFolderAccess({ roomId, projectId, access: "read-only" });
            const sql = yield* SqlClient.SqlClient;
            const rows = yield* sql<{ readonly thread_id: string }>`
                SELECT thread_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'thread.stop'
              `;
            const fenced = rows.map((row) => row.thread_id);
            assert.include(fenced, String(redThread));
            assert.include(fenced, String(blueThread));
            assert.include(tracker.revoked.map(String), String(redThread));
            assert.include(tracker.revoked.map(String), String(blueThread));
            assert.include(tracker.cleared.map(String), String(blueThread));
            assert.include(tracker.forgotten.map(String), String(redThread));
          }),
        { stopWaitTimeoutMs: 0, trackMcp: tracker },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("deleteRoom cascades Context Hub entries, SSOT, skills and their FTS rows", () => {
    const db = tempDatabase();
    const ts = "2026-01-01T00:00:00.000Z";
    return withHarness(db.file, (harness) =>
      Effect.gen(function* () {
        const { roomId } = yield* seed(harness.rooms, 4);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO context_hub_entries (
            room_id, owner, scope, key, title, summary, content, sections_json,
            char_count, author_instance_id, item_ref, expires_at, created_at, updated_at
          ) VALUES (
            ${roomId}, '', 'shared', 'entry', 'Cascade', 'cascade summary',
            'alpha cascade body', '[]', 18, 'rmi:test', NULL, NULL, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO context_hub_ssot (
            room_id, scope, version, record_json, updated_by_instance_id, updated_at
          ) VALUES (
            ${roomId}, 'main', 1,
            '{"scope":"main","goal":"cascade","decisions":[],"constraints":[],"open_questions":[]}',
            'rmi:test', ${ts}
          )
        `;
        yield* sql`
          INSERT INTO context_hub_skills_index (
            room_id, source_layer, owner_instance_id, skill_id, skill_name,
            description, content, sections_json, char_count, source_path, updated_at
          ) VALUES (
            ${roomId}, 'session', 'rmi:test', 'skill-cascade', 'skill-cascade',
            'desc', 'skill cascade body', '[]', 18, NULL, ${ts}
          )
        `;
        yield* harness.rooms.deleteRoom(roomId);
        const entries = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_entries WHERE room_id = ${roomId}
        `;
        const ssot = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_ssot WHERE room_id = ${roomId}
        `;
        const skills = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM context_hub_skills_index WHERE room_id = ${roomId}
        `;
        const entryFts = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_entries_fts WHERE context_hub_entries_fts MATCH 'alpha'
        `;
        const skillFts = yield* sql<{ readonly rowid: number }>`
          SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH 'skill'
        `;
        assert.strictEqual(Number(entries[0]!.count), 0);
        assert.strictEqual(Number(ssot[0]!.count), 0);
        assert.strictEqual(Number(skills[0]!.count), 0);
        assert.strictEqual(entryFts.length, 0);
        assert.strictEqual(skillFts.length, 0);
      }),
    ).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(db.dir, { recursive: true, force: true }))),
    );
  });
});

it.effect("direct room stop fences active dispatch attempt threads", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(
      db.file,
      (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId } = yield* seed(harness.rooms, 4);
          const now = "2026-01-01T00:00:01.000Z";
          const dispatchId = "att-room-stop-dispatch";
          const threadId = ThreadId.make(`dispatch-thread:${dispatchId}`);
          yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-room-stop', ${roomId}, 'owner', NULL, 1, 'run-stop', 1, 1, 0,
              '{}', ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              ${dispatchId}, 'binding-room-stop', ${roomId}, NULL, 'T1', 1, 'running', 1,
              NULL, 0, 1, 'null', ${projectId}, ${threadId}, 'placed', 'none', ${now}, ${now}
            )
          `;
          yield* harness.rooms.stopWithReceipt(roomId);
          const fences = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND effect_type = 'thread.stop'
          `;
          assert.isAtLeast(fences.length, 1);
        }),
      { stopWaitTimeoutMs: 0 },
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect("direct room delete fences and tombstones active dispatch attempt threads", () =>
  Effect.gen(function* () {
    const db = tempDatabase();
    yield* withHarness(
      db.file,
      (harness) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { roomId, redMemberId } = yield* seed(harness.rooms, 4);
          const now = "2026-01-01T00:00:01.000Z";
          const dispatchId = "att-room-delete-dispatch";
          const threadId = ThreadId.make(`dispatch-thread:${dispatchId}`);
          yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-room-delete', ${roomId}, ${redMemberId}, NULL, 1, 'run-delete', 1, 1, 0,
              '{}', ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              ${dispatchId}, 'binding-room-delete', ${roomId}, ${redMemberId}, 'T1', 1,
              'running', 1, NULL, 0, 1, 'null', ${projectId}, ${threadId}, 'placed', 'none',
              ${now}, ${now}
            )
          `;
          const compensatedId = "att-room-delete-compensated";
          const compensatedThreadId = ThreadId.make(`dispatch-thread:${compensatedId}`);
          yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-room-delete-compensated', ${roomId}, ${redMemberId}, NULL, 1,
              'run-delete-compensated', 1, 1, 0, '{}', ${now}, ${now}
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              thread_owned, placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              ${compensatedId}, 'binding-room-delete-compensated', ${roomId}, NULL, 'T2', 1,
              'failed', 1, NULL, 0, 1, 'null', ${projectId}, ${compensatedThreadId}, 1,
              'failed', 'failed', ${now}, ${now}
            )
          `;
          yield* harness.rooms.deleteRoom(roomId);
          const tombstones = yield* sql<{
            readonly thread_id: string;
            readonly room_id: string;
            readonly instance_id: string;
          }>`
            SELECT thread_id, room_id, instance_id FROM room_deleted_tombstoned_threads
            WHERE thread_id IN ${sql.in([threadId, compensatedThreadId])}
            ORDER BY thread_id
          `;
          assert.deepEqual(
            tombstones.map((row) => [row.thread_id, row.room_id, row.instance_id]),
            [
              [String(compensatedThreadId), String(roomId), `rmi:dispatch:${compensatedId}`],
              [String(threadId), String(roomId), String(redMemberId)],
            ].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
          );
          for (const target of [threadId, compensatedThreadId]) {
            const fences = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${target} AND effect_type = 'thread.stop'
            `;
            assert.isAtLeast(fences.length, 1);
          }
          const attempts = yield* sql`
            SELECT 1 FROM room_dispatch_attempts
            WHERE dispatch_id IN (${dispatchId}, ${compensatedId})
          `;
          assert.equal(attempts.length, 0);
        }),
      { stopWaitTimeoutMs: 0 },
    );
    NodeFS.rmSync(db.dir, { recursive: true, force: true });
  }),
);

it.effect(
  "direct room delete fences and tombstones dispatch rows retained for owned cleanup after retry",
  () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const { roomId, redMemberId } = yield* seed(harness.rooms, 4);
            const now = "2026-01-01T00:00:01.000Z";
            const oldDispatchId = "att-room-delete-retry-old";
            const newDispatchId = "att-room-delete-retry-new";
            const staleDispatchId = "att-room-delete-stale-owner";
            const oldThreadId = ThreadId.make(`dispatch-thread:${oldDispatchId}`);
            const newThreadId = ThreadId.make(`dispatch-thread:${newDispatchId}`);
            const staleThreadId = ThreadId.make(`dispatch-thread:${staleDispatchId}`);
            for (const [bindingId, owner, ownerInstanceId] of [
              ["binding-room-delete-retry-old", redMemberId, redMemberId],
              ["binding-room-delete-retry-new", redMemberId, redMemberId],
              ["binding-room-delete-stale-owner", "owner", null],
            ] as const) {
              yield* sql`
                INSERT INTO room_dispatch_bindings (
                  binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
                  version, closed, state_json, created_at, updated_at
                ) VALUES (
                  ${bindingId}, ${roomId}, ${owner}, ${ownerInstanceId},
                  1, 'run-delete-retry', 1, 1, 0, '{}', ${now}, ${now}
                )
              `;
            }
            yield* sql`
              INSERT INTO room_dispatch_attempts (
                dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
                lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
                thread_owned, worktree_owned, placement_status, cleanup_state, created_at,
                updated_at
              ) VALUES
                (${oldDispatchId}, 'binding-room-delete-retry-old', ${roomId}, ${redMemberId},
                 'T1', 1, 'failed', 1, NULL, 0, 1, 'null', ${projectId}, ${oldThreadId},
                 1, 1, 'placed', 'failed', ${now}, ${now}),
                (${newDispatchId}, 'binding-room-delete-retry-new', ${roomId}, ${redMemberId},
                 'T1', 2, 'placing', 1, NULL, 0, 1, 'null', ${projectId}, ${newThreadId},
                 0, 0, 'pending', 'none', ${now}, ${now}),
                (${staleDispatchId}, 'binding-room-delete-stale-owner', ${roomId}, NULL,
                 'T2', 1, 'failed', 0, NULL, 0, 1, 'null', ${projectId}, ${staleThreadId},
                 1, 0, 'placed', 'failed', ${now}, ${now})
            `;
            yield* harness.rooms.deleteRoom(roomId);
            const tombstones = yield* sql<{
              readonly thread_id: string;
              readonly room_id: string;
              readonly instance_id: string;
            }>`
              SELECT thread_id, room_id, instance_id
              FROM room_deleted_tombstoned_threads
              WHERE thread_id IN ${sql.in([oldThreadId, newThreadId, staleThreadId])}
              ORDER BY thread_id
            `;
            assert.deepEqual(
              tombstones.map((row) => [row.thread_id, row.room_id, row.instance_id]),
              [
                [String(oldThreadId), String(roomId), String(redMemberId)],
                [String(newThreadId), String(roomId), String(redMemberId)],
                [String(staleThreadId), String(roomId), `rmi:dispatch:${staleDispatchId}`],
              ].sort((left, right) => String(left[0]).localeCompare(String(right[0]))),
            );
            for (const target of [oldThreadId, newThreadId, staleThreadId]) {
              const fences = yield* sql<{ readonly effect_id: string }>`
                SELECT effect_id FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${target} AND effect_type = 'thread.stop'
              `;
              assert.isAtLeast(fences.length, 1);
            }
            const attempts = yield* sql`
              SELECT 1 FROM room_dispatch_attempts
              WHERE dispatch_id IN (${oldDispatchId}, ${newDispatchId}, ${staleDispatchId})
            `;
            assert.equal(attempts.length, 0);
          }),
        { stopWaitTimeoutMs: 0 },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
);

describe("room mentions with spaced full member names", () => {
  it.effect("posts @01 Lead（负责人） and dispatches into the member thread", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(db.file, (harness) =>
        Effect.gen(function* () {
          const spec: BotTemplateSpec = {
            persona: "owner",
            defaultModel: model,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          };
          yield* harness.bots.create({
            spec,
            name: "01 Lead（负责人）",
            copySeedNotes: false,
          });
          const summon = yield* harness.rooms.summon({
            threadId: hostThread,
            text: "@01 Lead（负责人） init",
          });
          assert.isDefined(
            summon.room.members.find(
              (candidate) => candidate.kind === "bot" && candidate.name === "01 Lead（负责人）",
            ),
          );
          const member = summon.room.members.find(
            (candidate) => candidate.kind === "bot" && candidate.name === "01 Lead（负责人）",
          )!;
          yield* Ref.set(harness.dispatched, []);
          const posted = yield* harness.rooms.postHumanMessage({
            roomId: summon.room.room.id,
            text: "@01 Lead（负责人）  测试点名",
          });
          assert.deepStrictEqual(posted.recipients, [member.memberId]);
          const dispatches = yield* Ref.get(harness.dispatched);
          assert.lengthOf(dispatches, 1);
          assert.include(dispatches[0]!.text, "@01 Lead（负责人）  测试点名");
          const timeline = yield* harness.rooms.timeline({ roomId: summon.room.room.id });
          assert.strictEqual(timeline.state.humanUtteranceCount, 2);
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("room host thread boundaries", () => {
  it.effect("keeps legacy zero-folder rooms readable without a real host until bound", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const legacyId = RoomId.make("room:legacy-readonly");
            yield* insertLegacyRoom(sql, {
              roomId: legacyId,
              name: "chat only",
              hostThreadId: null,
              paused: true,
              folders: [],
              utterances: [
                { utteranceNumber: 1, messageId: "message:legacy-chat", text: "hello legacy" },
              ],
            });
            const legacy = yield* harness.rooms.getRoom(legacyId);
            assert.strictEqual(legacy.room.projectBinding, "legacy");
            assert.strictEqual(legacy.room.isZeroFolder, true);
            assert.strictEqual(legacy.room.hasHostThread, false);
            assert.strictEqual(legacy.room.hostThreadId, `room-host:${legacyId}`);
            const timeline = yield* harness.rooms.timeline({ roomId: legacyId });
            const item = timeline.items.find((entry) => entry.type === "message");
            assert.strictEqual(item?.type, "message");
            if (item?.type === "message") {
              assert.strictEqual(item.openable, false);
              assert.strictEqual(item.threadId, legacy.room.hostThreadId);
            }
            const addRefused = yield* harness.rooms
              .addFolder({ roomId: legacyId, projectId })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(addRefused), "invalid_request");

            const hosted = yield* harness.rooms.createRoom({
              name: "with project",
              projectId,
              modelSelection: model,
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            assert.strictEqual(hosted.room.projectBinding, "project");
            assert.strictEqual(hosted.room.hasHostThread, true);
            assert.isFalse(String(hosted.room.hostThreadId).startsWith("room-host:"));
            yield* harness.rooms.postHumanMessage({ roomId: hosted.room.id, text: "hello hosted" });
            const hostedTimeline = yield* harness.rooms.timeline({ roomId: hosted.room.id });
            const hostedItem = hostedTimeline.items.find((entry) => entry.type === "message");
            assert.strictEqual(hostedItem?.type, "message");
            if (hostedItem?.type === "message") {
              assert.isUndefined(hostedItem.openable);
              assert.strictEqual(hostedItem.threadId, hosted.room.hostThreadId);
            }
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: ["claude-opus-5-5"],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("room create model selection", () => {
  it.effect("uses an explicitly chosen model when no default model exists", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const chosen = {
        instanceId: "codex",
        model: "gpt-explicit",
      } as unknown as ModelSelection;
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const refused = yield* harness.rooms
              .createRoom({
                name: "needs model",
                projectId,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(refused), "default_model_missing");
            assert.include(refused.message, "Choose a default model");

            const created = yield* harness.rooms.createRoom({
              name: "chosen model",
              projectId,
              modelSelection: chosen,
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            assert.strictEqual(created.room.hasHostThread, true);
            const creates = yield* Ref.get(harness.threadCreates);
            const hostCreate = creates.find(
              (command) => command.threadId === created.room.hostThreadId,
            );
            assert.isDefined(hostCreate);
            assert.deepStrictEqual(hostCreate!.modelSelection, chosen);
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({
              instanceId: "codex",
              driver: "codex",
              models: ["gpt-explicit", "gpt-other"],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("room create explicit model validation", () => {
  it.effect("rejects a provider instance disabled for the project", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const chosen = { instanceId: "codex", model: "gpt-explicit" } as unknown as ModelSelection;
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const refused = yield* harness.rooms
              .createRoom({
                name: "disabled provider",
                projectId,
                modelSelection: chosen,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(refused), "provider_disabled");
            assert.include(refused.message, "disabled for this project");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({ instanceId: "codex", driver: "codex", models: ["gpt-explicit"] }),
          ],
          settingsOverrides: {
            projectSettingsOverrides: {
              [String(projectId)]: {
                providerInstances: { codex: { enabled: false } },
              },
            },
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects an explicit model the provider does not advertise", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const refused = yield* harness.rooms
              .createRoom({
                name: "missing model",
                projectId,
                modelSelection: { instanceId: "codex", model: "gpt-missing" } as never,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(refused), "model_unavailable");
            assert.include(refused.message, "not available");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({ instanceId: "codex", driver: "codex", models: ["gpt-explicit"] }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("preserves project default model options when the dialog does not override it", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const projectDefault = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-explicit",
        options: [{ id: "reasoning_effort", value: "high" }],
      } as unknown as ModelSelection;
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const created = yield* harness.rooms.createRoom({
              name: "project default",
              projectId,
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            const creates = yield* Ref.get(harness.threadCreates);
            const hostCreate = creates.find(
              (command) => command.threadId === created.room.hostThreadId,
            );
            assert.isDefined(hostCreate);
            assert.deepStrictEqual(hostCreate!.modelSelection, projectDefault);
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({ instanceId: "codex", driver: "codex", models: ["gpt-explicit"] }),
          ],
          settingsOverrides: {
            projectSettingsOverrides: {
              [String(projectId)]: { defaultModelSelection: projectDefault },
            },
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("room host model validation closure", () => {
  const workspaceRoot = NodePath.join(NodeOS.tmpdir(), String(projectId).replace(":", "-"));
  const selection = (
    instanceId: string,
    model: string,
    options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>,
  ) =>
    ({
      instanceId,
      model,
      ...(options === undefined ? {} : { options }),
    }) as unknown as ModelSelection;

  it.effect("refuses a configured default whose provider is disabled for the project", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const refused = yield* harness.rooms
              .createRoom({
                name: "disabled default",
                projectId,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(refused), "provider_disabled");
            assert.include(refused.message, "disabled for this project");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        {
          defaultModelSelection: selection("codex", "gpt-explicit"),
          providers: [
            providerFixture({ instanceId: "codex", driver: "codex", models: ["gpt-explicit"] }),
          ],
          settingsOverrides: {
            projectSettingsOverrides: {
              [String(projectId)]: { providerInstances: { codex: { enabled: false } } },
            },
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects a configured legacy default with a model reason", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const refused = yield* harness.rooms
              .createRoom({
                name: "legacy default",
                projectId,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(refused), "model_unavailable");
            assert.include(refused.message, "legacy model");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        {
          defaultModelSelection: selection("codex", "gpt-legacy"),
          providers: [
            providerFixture({
              instanceId: "codex",
              driver: "codex",
              models: [{ slug: "gpt-legacy", isLegacy: true }],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("uses a valid fallback when the default selection has invalid options", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const fallback = selection("claudeAgent", "claude-fallback");
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const created = yield* harness.rooms.createRoom({
              name: "invalid default options",
              projectId,
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            const creates = yield* Ref.get(harness.threadCreates);
            const hostCreate = creates.find(
              (command) => command.threadId === created.room.hostThreadId,
            );
            assert.isDefined(hostCreate);
            assert.deepStrictEqual(hostCreate!.modelSelection, fallback);
          }),
        {
          defaultModelSelection: selection("codex", "gpt-explicit", [
            { id: "effort", value: "turbo" },
          ]),
          providers: [
            providerFixture({
              instanceId: "codex",
              driver: "codex",
              models: [
                {
                  slug: "gpt-explicit",
                  aliases: undefined,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
            }),
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: ["claude-fallback"],
            }),
          ],
          settingsOverrides: {
            fallbackModelSelection: fallback,
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "reports provider_disabled before provider_unavailable for an unknown project instance",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              yield* seedFolders;
              const refused = yield* harness.rooms
                .createRoom({
                  name: "disabled unknown instance",
                  projectId,
                  modelSelection: selection("codex", "gpt-explicit"),
                  replyPolicy: "mentions",
                  handoffLimit: 4,
                })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(refused), "provider_disabled");
              assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
            }),
          {
            defaultModelSelection: null,
            providers: [
              providerFixture({
                instanceId: "claudeAgent",
                driver: "claudeAgent",
                models: ["claude-fallback"],
              }),
            ],
            settingsOverrides: {
              projectSettingsOverrides: {
                [String(projectId)]: { providerInstances: { codex: { enabled: false } } },
              },
            } as never,
          },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("uses a usable fallback when the default provider is disabled for the project", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const fallback = selection("claudeAgent", "claude-fallback");
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const created = yield* harness.rooms.createRoom({
              name: "fallback default",
              projectId,
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            const creates = yield* Ref.get(harness.threadCreates);
            const hostCreate = creates.find(
              (command) => command.threadId === created.room.hostThreadId,
            );
            assert.isDefined(hostCreate);
            assert.deepStrictEqual(hostCreate!.modelSelection, fallback);
          }),
        {
          defaultModelSelection: selection("codex", "gpt-explicit"),
          providers: [
            providerFixture({ instanceId: "codex", driver: "codex", models: ["gpt-explicit"] }),
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: ["claude-fallback"],
            }),
          ],
          settingsOverrides: {
            fallbackModelSelection: fallback,
            projectSettingsOverrides: {
              [String(projectId)]: { providerInstances: { codex: { enabled: false } } },
            },
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "rejects explicit selection on a provider that is not installed, signed in or available",
    () =>
      Effect.gen(function* () {
        for (const providerInput of [
          providerFixture({
            instanceId: "codex",
            driver: "codex",
            models: ["gpt-explicit"],
            installed: false,
          }),
          providerFixture({
            instanceId: "codex",
            driver: "codex",
            models: ["gpt-explicit"],
            authStatus: "unauthenticated",
          }),
          providerFixture({
            instanceId: "codex",
            driver: "codex",
            models: ["gpt-explicit"],
            status: "error",
          }),
          providerFixture({
            instanceId: "codex",
            driver: "codex",
            models: ["gpt-explicit"],
            availability: "unavailable",
          }),
        ]) {
          const db = tempDatabase();
          yield* withHarness(
            db.file,
            (harness) =>
              Effect.gen(function* () {
                yield* seedFolders;
                const refused = yield* harness.rooms
                  .createRoom({
                    name: "unavailable provider",
                    projectId,
                    modelSelection: selection("codex", "gpt-explicit"),
                    replyPolicy: "mentions",
                    handoffLimit: 4,
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(errorCode(refused), "provider_unavailable");
                assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
              }),
            {
              defaultModelSelection: null,
              providers: [providerInput],
            },
          );
          NodeFS.rmSync(db.dir, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "accepts case-insensitive aliases and validated options, and rejects invalid options",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const provider = providerFixture({
          instanceId: "codex",
          driver: "codex",
          models: [
            {
              slug: "gpt-real",
              aliases: ["GPT-Alias"],
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
              },
            },
          ],
        });
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              yield* seedFolders;
              const created = yield* harness.rooms.createRoom({
                name: "alias model",
                projectId,
                modelSelection: selection("codex", "gpt-alias", [{ id: "effort", value: "high" }]),
                replyPolicy: "mentions",
                handoffLimit: 4,
              });
              const creates = yield* Ref.get(harness.threadCreates);
              const hostCreate = creates.find(
                (command) => command.threadId === created.room.hostThreadId,
              );
              assert.isDefined(hostCreate);
              assert.deepStrictEqual(hostCreate!.modelSelection, {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-real",
                options: [{ id: "effort", value: "high" }],
              });
              const before = creates.length;
              const refused = yield* harness.rooms
                .createRoom({
                  name: "bad options",
                  projectId,
                  modelSelection: selection("codex", "gpt-real", [
                    { id: "effort", value: "turbo" },
                  ]),
                  replyPolicy: "mentions",
                  handoffLimit: 4,
                })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(refused), "invalid_model_options");
              assert.lengthOf(yield* Ref.get(harness.threadCreates), before);
            }),
          { defaultModelSelection: null, providers: [provider] },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("accepts a model declared only by the project workspace snapshot", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const created = yield* harness.rooms.createRoom({
              name: "workspace model",
              projectId,
              modelSelection: selection("codex", "workspace-model"),
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            const creates = yield* Ref.get(harness.threadCreates);
            const hostCreate = creates.find(
              (command) => command.threadId === created.room.hostThreadId,
            );
            assert.isDefined(hostCreate);
            assert.strictEqual(hostCreate!.modelSelection.model, "workspace-model");
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({
              instanceId: "codex",
              driver: "codex",
              models: ["base-model"],
              workspaceSnapshots: [
                {
                  cwd: workspaceRoot,
                  checkedAt: "2026-01-01T00:00:00.000Z",
                  slashCommands: [],
                  skills: [],
                  models: [
                    {
                      slug: "workspace-model",
                      name: "Workspace Model",
                      isCustom: false,
                      capabilities: null,
                    },
                  ],
                },
              ],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("accepts an Antigravity thinking suffix and folds it into options", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            for (const [index, modelSelection] of [
              selection("antigravity", "gemini-3.8-flash-high"),
              selection("antigravity", "gemini-3.8-flash-high", []),
            ].entries()) {
              const created = yield* harness.rooms.createRoom({
                name: `antigravity suffix ${index}`,
                projectId,
                modelSelection,
                replyPolicy: "mentions",
                handoffLimit: 4,
              });
              const creates = yield* Ref.get(harness.threadCreates);
              const hostCreate = creates.find(
                (command) => command.threadId === created.room.hostThreadId,
              );
              assert.isDefined(hostCreate);
              assert.deepStrictEqual(hostCreate!.modelSelection, {
                instanceId: ProviderInstanceId.make("antigravity"),
                model: "gemini-3.8-flash",
                options: [{ id: "thinking", value: "high" }],
              });
            }
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({
              instanceId: "antigravity",
              driver: "antigravity",
              models: [
                {
                  slug: "gemini-3.8-flash",
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "thinking",
                        label: "Thinking",
                        type: "select",
                        role: "reasoning",
                        options: [
                          { id: "low", label: "Low" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
            }),
          ],
          settingsOverrides: {
            projectSettingsOverrides: {
              [String(projectId)]: { providerInstances: { antigravity: { enabled: true } } },
            },
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "summon validates and normalizes instantiated Bot models before inserting a member",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const effortDescriptor = {
          id: "effort",
          label: "Effort",
          type: "select" as const,
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          currentValue: "low",
        };
        const baseSpec: BotTemplateSpec = {
          persona: "Scout persona",
          defaultModel: selection("claudeAgent", "claude-opus-5-5"),
          runtimeModeLimit: "approval-required",
          allowMcp: true,
          skills: [],
          seedNotes: [],
        };
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const created = yield* harness.bots.create({
                spec: baseSpec,
                name: "Scout",
                copySeedNotes: false,
              });
              const setBotModel = (defaultModel: ModelSelection, overrides = {}) =>
                sql`
                  UPDATE bots
                  SET baseline_json = ${JSON.stringify({ ...baseSpec, defaultModel })},
                      overrides_json = ${JSON.stringify(overrides)}
                  WHERE bot_id = ${created.botId}
                `;
              yield* setBotModel(selection("claudeAgent", "gpt-image-1"));
              const imageError = yield* harness.rooms
                .summon({ threadId: hostThread, text: "@Scout hi" })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(imageError), "model_unavailable");
              assert.include(imageError.message, "gpt-image-1");

              yield* setBotModel(selection("claudeAgent", "claude-legacy"));
              const legacyError = yield* harness.rooms
                .summon({ threadId: hostThread, text: "@Scout hi" })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(legacyError), "model_unavailable");
              assert.include(legacyError.message, "claude-legacy");

              yield* setBotModel(
                selection("claudeAgent", "claude-opus-5-5", [{ id: "effort", value: "turbo" }]),
              );
              const optionsError = yield* harness.rooms
                .summon({ threadId: hostThread, text: "@Scout hi" })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(optionsError), "invalid_model_options");

              yield* setBotModel(selection("claudeAgent", "opus"));
              const summoned = yield* harness.rooms.summon({
                threadId: hostThread,
                text: "@Scout hi",
              });
              const member = summoned.room.members.find(
                (candidate) => candidate.kind === "bot" && candidate.name === "Scout",
              );
              assert.isDefined(member);
              assert.deepStrictEqual(
                member!.defaultModel,
                selection("claudeAgent", "claude-opus-5-5"),
              );
              const rows = yield* sql<{
                readonly baseline_json: string;
                readonly overrides_json: string;
              }>`
                SELECT baseline_json, overrides_json
                FROM room_member_instances
                WHERE room_id = ${summoned.room.room.id}
                LIMIT 1
              `;
              assert.lengthOf(rows, 1);
              assert.deepStrictEqual(
                (JSON.parse(rows[0]!.baseline_json) as BotTemplateSpec).defaultModel,
                selection("claudeAgent", "claude-opus-5-5"),
              );
              assert.strictEqual(rows[0]!.overrides_json, "{}");
            }),
          {
            providers: [
              providerFixture({
                instanceId: "claudeAgent",
                driver: "claudeAgent",
                models: [
                  {
                    slug: "claude-opus-5-5",
                    aliases: ["opus"],
                    capabilities: { optionDescriptors: [effortDescriptor] },
                  },
                  {
                    slug: "claude-legacy",
                    isLegacy: true,
                    capabilities: null,
                  },
                  {
                    slug: "gpt-image-1",
                    supportsTextGeneration: false,
                    capabilities: null,
                  },
                ],
              }),
            ],
          },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("accepts an ACP model switched by options", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const created = yield* harness.rooms.createRoom({
              name: "acp catalog",
              projectId,
              modelSelection: selection("acp", "unlisted-model", [{ id: "agent", value: "codex" }]),
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            const creates = yield* Ref.get(harness.threadCreates);
            const hostCreate = creates.find(
              (command) => command.threadId === created.room.hostThreadId,
            );
            assert.isDefined(hostCreate);
            assert.strictEqual(hostCreate!.modelSelection.model, "unlisted-model");
            assert.deepStrictEqual(hostCreate!.modelSelection.options, [
              { id: "agent", value: "codex" },
            ]);
          }),
        {
          defaultModelSelection: null,
          providers: [
            providerFixture({
              instanceId: "acp",
              driver: "acpRegistry",
              models: [
                {
                  slug: "listed-model",
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "agent",
                        label: "Agent",
                        type: "select",
                        currentValue: "claude",
                        options: [
                          { id: "claude", label: "Claude" },
                          { id: "codex", label: "Codex" },
                        ],
                      },
                    ],
                  },
                },
              ],
            }),
          ],
          settingsOverrides: {
            projectSettingsOverrides: {
              [String(projectId)]: { providerInstances: { acp: { enabled: true } } },
            },
          } as never,
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("persists normalized addMember selections in member spec and thread", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const effortDescriptor = {
        id: "effort",
        label: "Effort",
        type: "select" as const,
        options: [
          { id: "low", label: "Low" },
          { id: "high", label: "High" },
        ],
        currentValue: "low",
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const red = yield* harness.rooms.createBot({
              name: "red",
              persona: "reviewer",
              defaultModel: selection("claudeAgent", "claude-opus-5-5"),
              runtimeModeLimit: "approval-required",
            });
            const rejected = yield* harness.rooms
              .addMember({
                roomId: room.room.id,
                botId: red.id,
                modelSelection: selection("claudeAgent", "opus", [
                  { id: "effort", value: "turbo" },
                ]),
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(rejected), "invalid_model_options");
            const added = yield* harness.rooms.addMember({
              roomId: room.room.id,
              botId: red.id,
              modelSelection: selection("claudeAgent", "opus"),
            });
            const member = added.members.find((candidate) => candidate.kind === "bot");
            assert.isDefined(member);
            assert.deepStrictEqual(
              member!.defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            const createdThread = (yield* Ref.get(harness.threadCreates)).find(
              (command) => command.threadId === member!.threadId,
            );
            assert.isDefined(createdThread);
            assert.deepStrictEqual(
              createdThread!.modelSelection,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            const rows = yield* sql<{
              readonly baseline_json: string;
              readonly overrides_json: string;
            }>`
              SELECT baseline_json, overrides_json
              FROM room_member_instances
              WHERE room_id = ${room.room.id}
              LIMIT 1
            `;
            assert.lengthOf(rows, 1);
            assert.deepStrictEqual(
              (JSON.parse(rows[0]!.baseline_json) as BotTemplateSpec).defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            assert.strictEqual(rows[0]!.overrides_json, "{}");
          }),
        {
          providers: [
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: [
                {
                  slug: "claude-opus-5-5",
                  aliases: ["opus"],
                  capabilities: { optionDescriptors: [effortDescriptor] },
                },
              ],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects invalid member models before creating a new thread", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const red = yield* harness.rooms.createBot({
              name: "red",
              persona: "reviewer",
              defaultModel: selection("claudeAgent", "claude-opus-5-5"),
              runtimeModeLimit: "approval-required",
            });
            yield* harness.rooms.addMember({
              roomId: room.room.id,
              botId: red.id,
            });
            const invalidBaseline = JSON.stringify({
              persona: "reviewer",
              defaultModel: { instanceId: "claudeAgent", model: "claude-legacy" },
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            });
            yield* sql`
              UPDATE room_member_instances
              SET baseline_json = ${invalidBaseline}, current_thread_id = NULL
              WHERE room_id = ${room.room.id}
            `;
            yield* sql`
              DELETE FROM room_instance_threads
              WHERE room_id = ${room.room.id}
            `;
            const before = (yield* Ref.get(harness.threadCreates)).length;
            const rejected = yield* harness.rooms
              .postHumanMessage({ roomId: room.room.id, text: "@red hi" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(rejected), "model_unavailable");
            assert.include(rejected.message, "legacy model");
            assert.strictEqual((yield* Ref.get(harness.threadCreates)).length, before);
          }),
        {
          providers: [
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: [{ slug: "claude-opus-5-5" }, { slug: "claude-legacy", isLegacy: true }],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("summon validates and normalizes Bot overrides before inserting a member", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const baseSpec: BotTemplateSpec = {
        persona: "Scout persona",
        defaultModel: selection("claudeAgent", "claude-opus-5-5"),
        runtimeModeLimit: "approval-required",
        allowMcp: true,
        skills: [],
        seedNotes: [],
      };
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const created = yield* harness.bots.create({
              spec: baseSpec,
              name: "Scout",
              copySeedNotes: false,
            });
            const setBotState = (baseline: BotTemplateSpec["defaultModel"], overrides: unknown) =>
              sql`
                UPDATE bots
                SET baseline_json = ${JSON.stringify({ ...baseSpec, defaultModel: baseline })},
                    overrides_json = ${JSON.stringify(overrides)}
                WHERE bot_id = ${created.botId}
              `;
            yield* sql`
              UPDATE bots SET overrides_json = '{bad' WHERE bot_id = ${created.botId}
            `;
            const corrupt = yield* harness.rooms
              .summon({ threadId: hostThread, text: "@Scout hi" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(corrupt), "invalid_request");
            assert.include(corrupt.message, "overrides are unreadable");
            yield* setBotState(selection("claudeAgent", "claude-legacy"), {
              defaultModel: {
                mode: "override",
                value: selection("claudeAgent", "gpt-image-1"),
              },
            });
            const rejected = yield* harness.rooms
              .summon({ threadId: hostThread, text: "@Scout hi" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(rejected), "model_unavailable");
            const rejectedRows = yield* sql<{ readonly instance_id: string }>`
              SELECT instance_id FROM room_member_instances WHERE instance_id <> ''
            `;
            assert.lengthOf(rejectedRows, 0);

            yield* setBotState(selection("claudeAgent", "claude-legacy"), {
              defaultModel: { mode: "override", value: selection("claudeAgent", "opus") },
            });
            const summoned = yield* harness.rooms.summon({
              threadId: hostThread,
              text: "@Scout hi",
            });
            const member = summoned.room.members.find(
              (candidate) => candidate.kind === "bot" && candidate.name === "Scout",
            );
            assert.isDefined(member);
            assert.deepStrictEqual(
              member!.defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            const rows = yield* sql<{
              readonly baseline_json: string;
              readonly overrides_json: string;
            }>`
              SELECT baseline_json, overrides_json FROM room_member_instances LIMIT 1
            `;
            assert.lengthOf(rows, 1);
            assert.deepStrictEqual(
              (JSON.parse(rows[0]!.baseline_json) as BotTemplateSpec).defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            assert.deepStrictEqual(JSON.parse(rows[0]!.overrides_json), {});
          }),
        {
          providers: [
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: [
                {
                  slug: "claude-opus-5-5",
                  aliases: ["opus"],
                  capabilities: null,
                },
                { slug: "claude-legacy", isLegacy: true, capabilities: null },
                { slug: "gpt-image-1", supportsTextGeneration: false, capabilities: null },
              ],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("persists normalized addMember selections when binding an existing thread", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const red = yield* harness.rooms.createBot({
              name: "red",
              persona: "reviewer",
              defaultModel: selection("claudeAgent", "claude-opus-5-5"),
              runtimeModeLimit: "full-access",
            });
            const createsBefore = (yield* Ref.get(harness.threadCreates)).length;
            const added = yield* harness.rooms.addMember({
              roomId: room.room.id,
              botId: red.id,
              threadId: blueThread,
              modelSelection: selection("claudeAgent", "opus"),
            });
            assert.strictEqual((yield* Ref.get(harness.threadCreates)).length, createsBefore);
            const member = added.members.find((candidate) => candidate.kind === "bot");
            assert.isDefined(member);
            assert.strictEqual(member!.threadId, blueThread);
            assert.deepStrictEqual(
              member!.defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            const rows = yield* sql<{
              readonly baseline_json: string;
              readonly overrides_json: string;
            }>`
              SELECT baseline_json, overrides_json FROM room_member_instances LIMIT 1
            `;
            assert.lengthOf(rows, 1);
            assert.deepStrictEqual(
              (JSON.parse(rows[0]!.baseline_json) as BotTemplateSpec).defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            assert.strictEqual(rows[0]!.overrides_json, "{}");
            const bindings = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_instance_threads WHERE room_id = ${room.room.id}
            `;
            assert.deepStrictEqual(
              bindings.map((row) => row.thread_id),
              [String(blueThread)],
            );
          }),
        {
          providers: [
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: [{ slug: "claude-opus-5-5", aliases: ["opus"], capabilities: null }],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("validates and normalizes legacy bot create and update models", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const createRejected = yield* harness.rooms
              .createBot({
                name: "legacy-bot",
                persona: "reviewer",
                defaultModel: selection("claudeAgent", "claude-legacy"),
                runtimeModeLimit: "approval-required",
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(createRejected), "model_unavailable");
            const created = yield* harness.rooms.createBot({
              name: "created-bot",
              persona: "reviewer",
              defaultModel: selection("claudeAgent", "opus"),
              runtimeModeLimit: "approval-required",
            });
            assert.deepStrictEqual(
              created.defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            const updateRejected = yield* harness.rooms
              .updateBot({
                botId: created.id,
                defaultModel: selection("claudeAgent", "gpt-image-1"),
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(updateRejected), "model_unavailable");
            const updated = yield* harness.rooms.updateBot({
              botId: created.id,
              defaultModel: selection("claudeAgent", "opus"),
            });
            assert.deepStrictEqual(
              updated.defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
            const versions = yield* sql<{ readonly spec_json: string }>`
              SELECT spec_json FROM bot_template_versions
              WHERE template_id = ${String(created.id).replace(/^bot:/u, "")}
              ORDER BY version ASC
            `;
            assert.lengthOf(versions, 2);
            assert.deepStrictEqual(
              (JSON.parse(versions[1]!.spec_json) as BotTemplateSpec).defaultModel,
              selection("claudeAgent", "claude-opus-5-5"),
            );
          }),
        {
          providers: [
            providerFixture({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              models: [
                { slug: "claude-opus-5-5", aliases: ["opus"], capabilities: null },
                { slug: "claude-legacy", isLegacy: true, capabilities: null },
                { slug: "gpt-image-1", supportsTextGeneration: false, capabilities: null },
              ],
            }),
          ],
        },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
});

describe("RoomService wakeMember", () => {
  const selection = (
    instanceId: string,
    model: string,
    options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>,
  ) =>
    ({
      instanceId,
      model,
      ...(options === undefined ? {} : { options }),
    }) as unknown as ModelSelection;
  const effortDescriptor = {
    id: "effort",
    label: "Effort",
    type: "select" as const,
    options: [
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
    ],
    currentValue: "low",
  };
  const providers = [
    providerFixture({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: [
        {
          slug: "claude-opus-5-5",
          aliases: ["opus"],
          capabilities: { optionDescriptors: [effortDescriptor] },
        },
      ],
    }),
  ];
  const botSpec: BotTemplateSpec = {
    persona: "reviewer",
    defaultModel: selection("claudeAgent", "claude-opus-5-5"),
    runtimeModeLimit: "full-access",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  };

  it.effect(
    "creates a member thread with its effective model options and replays by commandId",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              yield* seedFolders;
              const room = yield* harness.rooms.createRoom(roomInput(4));
              const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
              const otherBot = yield* harness.bots.create({ name: "Quill", spec: botSpec });
              const member = yield* harness.members.addBotMember({
                roomId: room.room.id,
                botId: bot.botId as BotId,
                overrides: {
                  defaultModel: {
                    mode: "override",
                    value: selection("claudeAgent", "opus", [{ id: "effort", value: "high" }]),
                  },
                },
              });
              const otherMember = yield* harness.members.addBotMember({
                roomId: room.room.id,
                botId: otherBot.botId as BotId,
                modelSelection: selection("claudeAgent", "opus", [{ id: "effort", value: "low" }]),
              });
              assert.strictEqual(member.currentThreadId, null);
              assert.deepStrictEqual(otherMember.overrides.defaultModel, {
                mode: "override",
                value: selection("claudeAgent", "claude-opus-5-5", [
                  { id: "effort", value: "low" },
                ]),
              });
              const memberId = RoomMemberId.make(member.instanceId);
              const result = yield* harness.rooms.wakeMember({
                roomId: room.room.id,
                memberId,
                commandId: "wake-1",
              });
              assert.strictEqual(result.roomId, room.room.id);
              assert.strictEqual(result.memberId, memberId);
              assert.isFalse(String(result.threadId).startsWith("pending:"));
              const creates = yield* Ref.get(harness.threadCreates);
              assert.lengthOf(creates, 1);
              assert.strictEqual(creates[0]!.threadId, result.threadId);
              assert.deepStrictEqual(
                creates[0]!.modelSelection,
                selection("claudeAgent", "claude-opus-5-5", [{ id: "effort", value: "high" }]),
              );
              const dispatches = yield* Ref.get(harness.dispatched);
              assert.lengthOf(dispatches, 1);
              assert.strictEqual(dispatches[0]!.threadId, result.threadId);
              assert.include(dispatches[0]!.text, "Wake up, Scout");
              assert.include(JSON.stringify(dispatches[0]!.context), '"kind":"wake"');
              const sql = yield* SqlClient.SqlClient;
              const rows = yield* sql<{
                readonly current_thread_id: string | null;
                readonly overrides_json: string;
              }>`
              SELECT current_thread_id, overrides_json FROM room_member_instances
              WHERE room_id = ${room.room.id} AND instance_id = ${member.instanceId}
            `;
              assert.strictEqual(rows[0]?.current_thread_id, result.threadId);
              assert.deepStrictEqual(
                (
                  JSON.parse(rows[0]!.overrides_json) as {
                    readonly defaultModel?: unknown;
                  }
                ).defaultModel,
                {
                  mode: "override",
                  value: selection("claudeAgent", "claude-opus-5-5", [
                    { id: "effort", value: "high" },
                  ]),
                },
              );
              const bindings = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_instance_threads
              WHERE room_id = ${room.room.id} AND instance_id = ${member.instanceId}
                AND binding_status = 'active'
            `;
              assert.deepStrictEqual(
                bindings.map((row) => row.thread_id),
                [String(result.threadId)],
              );
              const after = yield* harness.rooms.getRoom(room.room.id);
              assert.strictEqual(after.state.handoffCount, 0);
              assert.lengthOf(after.state.pending, 0);
              const replayed = yield* harness.rooms.wakeMember({
                roomId: room.room.id,
                memberId,
                commandId: "wake-1",
              });
              assert.deepStrictEqual(replayed, result);
              assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
              assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
              const conflict = yield* harness.rooms
                .wakeMember({
                  roomId: room.room.id,
                  memberId: RoomMemberId.make(otherMember.instanceId),
                  commandId: "wake-1",
                })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(conflict), "conflict");
            }),
          { providers },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("reuses an active thread, rejects busy members, and applies room/folder bounds", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const sql = yield* SqlClient.SqlClient;
            const threadId = blueThread;
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
                scratch_dir, created_at
              ) VALUES (
                ${room.room.id}, ${member.instanceId}, ${projectId}, 'mounted', 'active',
                ${threadId}, NULL, '2026-01-01T00:00:00.000Z'
              )
            `;
            yield* sql`
              UPDATE room_member_instances SET current_thread_id = ${threadId}
              WHERE room_id = ${room.room.id} AND instance_id = ${member.instanceId}
            `;
            const memberId = RoomMemberId.make(member.instanceId);
            const beforeCreates = (yield* Ref.get(harness.threadCreates)).length;
            const reused = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
            });
            assert.strictEqual(reused.threadId, threadId);
            assert.strictEqual((yield* Ref.get(harness.threadCreates)).length, beforeCreates);
            const dispatches = yield* Ref.get(harness.dispatched);
            assert.lengthOf(dispatches, 1);
            assert.strictEqual(dispatches[0]!.threadId, threadId);

            yield* Ref.update(harness.busy, (current) => new Set([...current, threadId]));
            const busy = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-busy" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(busy), "conflict");
            assert.include(busy.message, "already running");
            yield* Ref.update(harness.busy, (current) => {
              const next = new Set(current);
              next.delete(threadId);
              return next;
            });
            yield* Ref.update(harness.waiting, (current) => new Set([...current, threadId]));
            const waiting = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-waiting" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(waiting), "conflict");
            yield* Ref.update(harness.waiting, () => new Set());

            yield* harness.rooms.setFolderAccess({
              roomId: room.room.id,
              projectId,
              access: "read-only",
            });
            const bot2 = yield* harness.bots.create({ name: "ReadOnly", spec: botSpec });
            const readOnlyMember = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot2.botId as BotId,
            });
            const readOnlyWake = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId: RoomMemberId.make(readOnlyMember.instanceId),
            });
            const creates = yield* Ref.get(harness.threadCreates);
            const created = creates.find((command) => command.threadId === readOnlyWake.threadId);
            assert.isDefined(created);
            assert.strictEqual(created!.runtimeMode, "approval-required");
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects human, removed, paused, archived, legacy, and unknown members", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const sql = yield* SqlClient.SqlClient;
            const human = yield* harness.rooms
              .wakeMember({
                roomId: room.room.id,
                memberId: RoomMemberId.make("human:room"),
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(human), "invalid_request");
            assert.include(human.message, "Only bot members");
            const unknown = yield* harness.rooms
              .wakeMember({
                roomId: room.room.id,
                memberId: RoomMemberId.make("rmi:missing"),
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(unknown), "not_found");
            yield* sql`
              UPDATE room_member_instances SET status = 'removed', removed_at = '2026-01-02T00:00:00.000Z'
              WHERE room_id = ${room.room.id} AND instance_id = ${member.instanceId}
            `;
            const removed = yield* harness.rooms
              .wakeMember({
                roomId: room.room.id,
                memberId: RoomMemberId.make(member.instanceId),
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(removed), "conflict");
            assert.include(removed.message, "removed");

            const activeBot = yield* harness.bots.create({ name: "Active", spec: botSpec });
            const activeMember = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: activeBot.botId as BotId,
            });
            const activeId = RoomMemberId.make(activeMember.instanceId);
            yield* harness.rooms.stop(room.room.id);
            const paused = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId: activeId })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(paused), "paused");
            yield* harness.rooms.resume(room.room.id);
            yield* harness.rooms.archive(room.room.id);
            const archived = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId: activeId })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(archived), "invalid_request");
            assert.include(archived.message, "archived");
            yield* harness.rooms.unarchive(room.room.id);
            yield* sql`
              UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${room.room.id}
            `;
            const legacy = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId: activeId })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(legacy), "invalid_request");
            assert.include(legacy.message, "not bound to a project");
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
  it.effect("rejects direct wake in group_engine rooms", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE rooms
              SET orchestration_json = '{"mode":"group_engine","engineMode":"free_form","moderatorInstanceId":null,"maxTurnsPerRound":2}'
              WHERE room_id = ${room.room.id}
            `;
            const failed = yield* harness.rooms
              .wakeMember({
                roomId: room.room.id,
                memberId: RoomMemberId.make(member.instanceId),
                commandId: "wake-group-engine",
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(failed), "invalid_request");
            assert.include(failed.message, "group_engine");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("allows only one room to consume a shared wake commandId under concurrency", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const roomA = yield* harness.rooms.createRoom(roomInput(4));
            const roomB = yield* harness.rooms.createRoom({
              ...roomInput(4),
              name: "second",
              hostThreadId: undefined,
            });
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const memberA = yield* harness.members.addBotMember({
              roomId: roomA.room.id,
              botId: bot.botId as BotId,
            });
            const memberB = yield* harness.members.addBotMember({
              roomId: roomB.room.id,
              botId: bot.botId as BotId,
            });
            const createsBefore = (yield* Ref.get(harness.threadCreates)).length;
            const dispatchesBefore = (yield* Ref.get(harness.dispatched)).length;
            const exits = yield* Effect.all(
              [
                harness.rooms
                  .wakeMember({
                    roomId: roomA.room.id,
                    memberId: RoomMemberId.make(memberA.instanceId),
                    commandId: "wake-shared",
                  })
                  .pipe(Effect.exit),
                harness.rooms
                  .wakeMember({
                    roomId: roomB.room.id,
                    memberId: RoomMemberId.make(memberB.instanceId),
                    commandId: "wake-shared",
                  })
                  .pipe(Effect.exit),
              ],
              { concurrency: 2 },
            );
            const successes = exits.filter((exit) => exit._tag === "Success");
            const failures = exits.filter((exit) => exit._tag === "Failure");
            assert.lengthOf(successes, 1);
            assert.lengthOf(failures, 1);
            const failure = failures[0]!;
            assert.strictEqual(failure._tag, "Failure");
            const cause = failure._tag === "Failure" ? failure.cause : undefined;
            const error = cause === undefined ? undefined : Cause.squash(cause);
            assert.strictEqual(errorCode(error as RoomError), "conflict");
            assert.strictEqual((yield* Ref.get(harness.threadCreates)).length, createsBefore + 1);
            assert.strictEqual((yield* Ref.get(harness.dispatched)).length, dispatchesBefore + 1);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("replays a completed same-room wake without duplicating counters or side effects", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            const exits = yield* Effect.all(
              [
                harness.rooms
                  .wakeMember({
                    roomId: room.room.id,
                    memberId,
                    commandId: "wake-same-room",
                  })
                  .pipe(Effect.exit),
                harness.rooms
                  .wakeMember({
                    roomId: room.room.id,
                    memberId,
                    commandId: "wake-same-room",
                  })
                  .pipe(Effect.exit),
              ],
              { concurrency: 2 },
            );
            assert.lengthOf(
              exits.filter((exit) => exit._tag === "Success"),
              2,
            );
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
            const sql = yield* SqlClient.SqlClient;
            const counters = () =>
              sql<{ readonly delivered: number | null }>`
                SELECT SUM(delivered_bytes_since_rotation) AS delivered
                FROM room_instance_sessions
                WHERE room_id = ${room.room.id} AND instance_id = ${memberId}
              `;
            const before = yield* counters();
            const replay = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-same-room",
            });
            const after = yield* counters();
            assert.deepStrictEqual(after, before);
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
            assert.strictEqual(replay.roomId, room.room.id);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "clears a failed wake receipt, re-checks guards, and resumes only confirmed deliveries",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              yield* seedFolders;
              const room = yield* harness.rooms.createRoom(roomInput(4));
              const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
              const member = yield* harness.members.addBotMember({
                roomId: room.room.id,
                botId: bot.botId as BotId,
              });
              const memberId = RoomMemberId.make(member.instanceId);
              const sql = yield* SqlClient.SqlClient;
              const firstExit = yield* harness.rooms
                .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-resume" })
                .pipe(Effect.exit);
              assert.strictEqual(firstExit._tag, "Failure");
              assert.lengthOf(
                yield* sql`SELECT result_json FROM room_command_receipts WHERE command_id = 'wake-resume'`,
                0,
              );
              const creates = yield* Ref.get(harness.threadCreates);
              assert.lengthOf(creates, 1);
              const createdThreadId = creates[0]!.threadId;
              assert.lengthOf(
                yield* sql`SELECT delivery_id FROM room_delivered_entries WHERE room_id = ${room.room.id}`,
                0,
              );
              yield* Ref.update(harness.busy, (current) => {
                const next = new Set(current);
                next.add(String(createdThreadId));
                return next;
              });
              const busyRetry = yield* harness.rooms
                .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-resume" })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(busyRetry), "conflict");
              assert.include(busyRetry.message, "already running");
              assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
              assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
              yield* Ref.update(harness.busy, (current) => {
                const next = new Set(current);
                next.delete(String(createdThreadId));
                return next;
              });
              const result = yield* harness.rooms.wakeMember({
                roomId: room.room.id,
                memberId,
                commandId: "wake-resume",
              });
              assert.strictEqual(result.threadId, createdThreadId);
              assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
              assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
              const counters = () =>
                sql<{ readonly delivered: number | null; readonly count: number }>`
                SELECT SUM(delivered_bytes_since_rotation) AS delivered, COUNT(*) AS count
                FROM room_instance_sessions
                WHERE room_id = ${room.room.id} AND instance_id = ${memberId}
              `;
              const countersBefore = yield* counters();
              assert.strictEqual(countersBefore[0]?.count, 1);
              assert.isTrue((countersBefore[0]?.delivered ?? 0) > 0);
              yield* sql`
              UPDATE room_command_receipts SET result_json = '{"__n9WakeReceiptPending":1}'
              WHERE command_id = 'wake-resume'
            `;
              yield* Ref.update(harness.busy, (current) => {
                const next = new Set(current);
                next.add(String(result.threadId));
                return next;
              });
              const resumed = yield* harness.rooms.wakeMember({
                roomId: room.room.id,
                memberId,
                commandId: "wake-resume",
              });
              assert.deepStrictEqual(resumed, result);
              assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
              const countersAfter = yield* counters();
              assert.deepStrictEqual(countersAfter, countersBefore);
              // Without a persisted delivery marker the pending receipt is discarded and guards run again.
              yield* sql`
              DELETE FROM room_delivered_entries
              WHERE room_id = ${room.room.id} AND member_id = ${memberId}
            `;
              yield* sql`
              UPDATE room_command_receipts SET result_json = '{"__n9WakeReceiptPending":1}'
              WHERE command_id = 'wake-resume'
            `;
              const unconfirmed = yield* harness.rooms
                .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-resume" })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(unconfirmed), "conflict");
              assert.include(unconfirmed.message, "already running");
              assert.lengthOf(
                yield* sql`SELECT result_json FROM room_command_receipts WHERE command_id = 'wake-resume'`,
                0,
              );
              assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
              assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
              assert.deepStrictEqual(yield* counters(), countersAfter);
            }),
          { providers, failMessageDispatchTimes: 1 },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect(
    "re-checks the queued guard when resuming a pending wake without a delivery marker",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              yield* seedFolders;
              const room = yield* harness.rooms.createRoom(roomInput(4));
              const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
              const member = yield* harness.members.addBotMember({
                roomId: room.room.id,
                botId: bot.botId as BotId,
              });
              const memberId = RoomMemberId.make(member.instanceId);
              const sql = yield* SqlClient.SqlClient;
              const receiptHash = canonicalJsonDigest({ roomId: room.room.id, memberId });
              yield* sql`
              INSERT INTO room_command_receipts (
                command_id, domain, scope_id, action, request_hash, result_json, created_at
              ) VALUES (
                'wake-queued', 'room', ${room.room.id}, 'rooms.wakeMember', ${receiptHash},
                '{"__n9WakeReceiptPending":1}', '2026-01-01T00:00:00.000Z'
              )
            `;
              const current = yield* harness.rooms.getRoom(room.room.id);
              const pending = {
                deliveryId: "delivery:queued-before-wake",
                sequence: current.state.lastSequence + 1,
                sourceKey: "human:queued",
                sourceMessageId: "message:queued",
                targetMemberId: member.instanceId,
                kind: "human",
                text: "already queued",
                author: { kind: "human", name: "User" },
                runtimeModeCeiling: null,
                status: "pending",
                epoch: current.state.epoch,
                createdAt: "2026-01-01T00:00:00.000Z",
              };
              yield* sql`
              UPDATE room_route_state SET pending_json = ${JSON.stringify([pending])}
              WHERE room_id = ${room.room.id}
            `;
              const queued = yield* harness.rooms
                .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-queued" })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(queued), "conflict");
              assert.include(queued.message, "already has queued work");
              assert.lengthOf(
                yield* sql`SELECT result_json FROM room_command_receipts WHERE command_id = 'wake-queued'`,
                0,
              );
              assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
              assert.lengthOf(yield* Ref.get(harness.dispatched), 0);
            }),
          { providers },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );
  it.effect("repairs a delivered-entry marker whose stored thread is gone", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            const sql = yield* SqlClient.SqlClient;
            const first = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-marker",
            });
            yield* sql`DELETE FROM room_command_receipts WHERE command_id = 'wake-marker'`;
            yield* sql`
              UPDATE room_delivered_entries SET thread_id = 'thread:ghost'
              WHERE room_id = ${room.room.id} AND member_id = ${memberId}
            `;
            const second = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-marker",
            });
            assert.strictEqual(second.threadId, first.threadId);
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 2);
            const [marker] = yield* sql<{
              readonly thread_id: string;
              readonly member_id: string;
            }>`
              SELECT thread_id, member_id FROM room_delivered_entries
              WHERE room_id = ${room.room.id} AND member_id = ${memberId}
            `;
            assert.strictEqual(marker?.thread_id, String(first.threadId));
            const [memberRow] = yield* sql<{ readonly current_thread_id: string | null }>`
              SELECT current_thread_id FROM room_member_instances
              WHERE room_id = ${room.room.id} AND instance_id = ${memberId}
            `;
            assert.strictEqual(memberRow?.current_thread_id, String(first.threadId));
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "defers Bot model updates in inactive rooms and applies them on resume, unarchive, and bindProject",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        const lifecycleProviders = [
          providerFixture({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            models: ["claude-opus-5-5", "claude-sonnet-5-6"],
          }),
        ];
        yield* withHarness(
          db.file,
          (harness) =>
            Effect.gen(function* () {
              yield* seedFolders;
              const sql = yield* SqlClient.SqlClient;
              const room = yield* harness.rooms.createRoom(roomInput(4));
              const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
              const member = yield* harness.members.addBotMember({
                roomId: room.room.id,
                botId: bot.botId as BotId,
              });
              yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status,
                thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.room.id}, ${member.instanceId}, ${projectId}, 'mounted', 'active',
                ${blueThread}, NULL, '2026-01-01T00:00:00.000Z'
              )
            `;
              yield* sql`
              UPDATE room_member_instances SET current_thread_id = ${blueThread}
              WHERE room_id = ${room.room.id} AND instance_id = ${member.instanceId}
            `;
              const threadModel = (threadId: ThreadId) =>
                Effect.map(
                  Ref.get(harness.threadModelSelections),
                  (map) => map[String(threadId)] ?? model,
                );
              const readPending = () =>
                sql<{
                  readonly thread_id: string;
                  readonly room_id: string | null;
                  readonly instance_id: string | null;
                  readonly previous_json: string;
                  readonly next_json: string;
                }>`
                SELECT thread_id, room_id, instance_id, previous_json, next_json
                FROM room_member_pending_model_sync
                ORDER BY thread_id ASC
              `;
              const sonnet = selection("claudeAgent", "claude-sonnet-5-6");
              const opus = selection("claudeAgent", "claude-opus-5-5");

              yield* harness.rooms.stop(room.room.id);
              yield* harness.bots.update({
                botId: bot.botId,
                overrides: { defaultModel: { mode: "override", value: sonnet } },
              });
              assert.deepStrictEqual(yield* threadModel(blueThread), opus);
              assert.lengthOf(yield* readPending(), 1);
              assert.strictEqual((yield* readPending())[0]?.room_id, room.room.id);

              yield* harness.rooms.unarchive(room.room.id);
              assert.lengthOf(yield* readPending(), 1);
              assert.deepStrictEqual(yield* threadModel(blueThread), opus);

              yield* harness.rooms.resume(room.room.id);
              assert.deepStrictEqual(yield* threadModel(blueThread), sonnet);
              assert.lengthOf(yield* readPending(), 0);

              yield* harness.rooms.archive(room.room.id);
              yield* harness.bots.update({
                botId: bot.botId,
                overrides: { defaultModel: { mode: "override", value: opus } },
              });
              const archivedPending = yield* readPending();
              assert.lengthOf(archivedPending, 1);
              assert.strictEqual(archivedPending[0]?.room_id, room.room.id);
              assert.deepStrictEqual(yield* threadModel(blueThread), sonnet);

              yield* harness.rooms.unarchive(room.room.id);
              assert.deepStrictEqual(yield* threadModel(blueThread), opus);

              const legacyRoomId = RoomId.make("room:legacy-model");
              yield* insertLegacyRoom(sql, {
                roomId: legacyRoomId,
                name: "Legacy Model",
                hostThreadId: null,
                paused: true,
                folders: [{ projectId }],
              });
              yield* insertLegacyMember(sql, {
                roomId: legacyRoomId,
                instanceId: "rmi:legacy-model",
                templateId: String(bot.templateId),
                displayName: "Scout",
                folderAccess: { kind: "all_mounted" },
                currentThreadId: redThread,
                threads: [{ projectId, threadId: redThread }],
              });
              yield* sql`
              UPDATE room_member_instances SET source_bot_id = ${bot.botId}
              WHERE room_id = ${legacyRoomId} AND instance_id = 'rmi:legacy-model'
            `;
              yield* harness.bots.update({
                botId: bot.botId,
                overrides: { defaultModel: { mode: "override", value: sonnet } },
              });
              const legacyPending = yield* sql`
              SELECT thread_id FROM room_member_pending_model_sync WHERE room_id = ${legacyRoomId}
            `;
              assert.lengthOf(legacyPending, 1);
              assert.deepStrictEqual(yield* threadModel(redThread), opus);
              const bound = yield* harness.rooms.bindProject({
                roomId: legacyRoomId,
                projectId: ProjectId.make(projectId),
                commandId: "bind-lifecycle",
              });
              assert.strictEqual(bound.room.projectBinding, "project");
              assert.deepStrictEqual(yield* threadModel(redThread), sonnet);
              assert.lengthOf(
                yield* sql`SELECT thread_id FROM room_member_pending_model_sync WHERE room_id = ${legacyRoomId}`,
                0,
              );
              yield* sql`
                INSERT INTO room_member_pending_model_sync (
                  thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
                ) VALUES (
                  ${String(redThread)}, ${legacyRoomId}, 'rmi:legacy-model',
                  ${JSON.stringify(sonnet)}, ${JSON.stringify(opus)},
                  '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
                )
              `;
              const replayed = yield* harness.rooms.bindProject({
                roomId: legacyRoomId,
                projectId: ProjectId.make(projectId),
                commandId: "bind-lifecycle",
              });
              assert.strictEqual(replayed.room.projectBinding, "project");
              assert.deepStrictEqual(yield* threadModel(redThread), sonnet);
              assert.lengthOf(
                yield* sql`SELECT thread_id FROM room_member_pending_model_sync WHERE room_id = ${legacyRoomId}`,
                1,
              );
              yield* harness.rooms.resume(legacyRoomId);
              assert.deepStrictEqual(yield* threadModel(redThread), opus);
              assert.lengthOf(
                yield* sql`SELECT thread_id FROM room_member_pending_model_sync WHERE room_id = ${legacyRoomId}`,
                0,
              );
            }),
          { providers: lifecycleProviders },
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect("defers member default model updates in stopped rooms until resume", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const modelProviders = [
        providerFixture({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: ["claude-opus-5-5", "claude-sonnet-5-6"],
        }),
      ];
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status,
                thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.room.id}, ${member.instanceId}, ${projectId}, 'mounted', 'active',
                ${blueThread}, NULL, '2026-01-01T00:00:00.000Z'
              )
            `;
            yield* sql`
              UPDATE room_member_instances SET current_thread_id = ${blueThread}
              WHERE room_id = ${room.room.id} AND instance_id = ${member.instanceId}
            `;
            const sonnet = selection("claudeAgent", "claude-sonnet-5-6");
            const opus = selection("claudeAgent", "claude-opus-5-5");

            yield* harness.rooms.stop(room.room.id);
            yield* harness.members.updateInstance({
              roomId: room.room.id,
              instanceId: member.instanceId,
              overrides: { defaultModel: { mode: "override", value: sonnet } },
            });
            assert.deepStrictEqual(
              (yield* sql`SELECT thread_id FROM room_member_pending_model_sync`).map(
                (row) => row.thread_id,
              ),
              [String(blueThread)],
            );
            assert.deepStrictEqual(
              (yield* Ref.get(harness.threadModelSelections))[String(blueThread)] ?? model,
              opus,
            );
            yield* harness.rooms.resume(room.room.id);
            assert.deepStrictEqual(
              (yield* Ref.get(harness.threadModelSelections))[String(blueThread)] ?? model,
              sonnet,
            );
            assert.deepStrictEqual(
              yield* sql`SELECT thread_id FROM room_member_pending_model_sync`,
              [],
            );
          }),
        { providers: modelProviders },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("removes pending model syncs and delivery markers with a member", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            const woken = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-cleanup",
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO room_member_pending_model_sync (
                thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
              ) VALUES (
                ${String(woken.threadId)}, ${room.room.id}, ${member.instanceId},
                ${JSON.stringify({ instanceId: "claudeAgent", model: "claude-opus-5-5" })},
                ${JSON.stringify({ instanceId: "claudeAgent", model: "claude-sonnet-5-6" })},
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
              )
            `;
            yield* harness.rooms.removeMember({ roomId: room.room.id, memberId });
            const pending =
              yield* sql`SELECT thread_id FROM room_member_pending_model_sync WHERE room_id = ${room.room.id}`;
            const delivered =
              yield* sql`SELECT delivery_id FROM room_delivered_entries WHERE room_id = ${room.room.id}`;
            assert.lengthOf(pending, 0);
            assert.lengthOf(delivered, 0);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("clears pending model syncs for threads detached by bindProject", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      const modelProviders = [
        providerFixture({
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          models: ["claude-opus-5-5", "claude-sonnet-5-6"],
        }),
      ];
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const legacyRoomId = RoomId.make("room:legacy-detach");
            yield* insertLegacyRoom(sql, {
              roomId: legacyRoomId,
              name: "Legacy Detach",
              hostThreadId: null,
              paused: true,
              folders: [{ projectId }],
            });
            yield* insertLegacyMember(sql, {
              roomId: legacyRoomId,
              instanceId: "rmi:legacy-detach",
              templateId: String(bot.templateId),
              displayName: "Scout",
              folderAccess: { kind: "all_mounted" },
              currentThreadId: redThread,
              threads: [
                { projectId, threadId: redThread },
                { projectId: docsProject, threadId: blueThread, bindingKind: "scratch" },
              ],
            });
            yield* sql`
              UPDATE room_member_instances SET source_bot_id = ${bot.botId}
              WHERE room_id = ${legacyRoomId} AND instance_id = 'rmi:legacy-detach'
            `;
            const sonnet = selection("claudeAgent", "claude-sonnet-5-6");
            yield* sql`
              INSERT INTO room_member_pending_model_sync (
                thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
              ) VALUES
                (${String(redThread)}, ${legacyRoomId}, 'rmi:legacy-detach', ${JSON.stringify(model)}, ${JSON.stringify(sonnet)}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
                (${String(blueThread)}, ${legacyRoomId}, 'rmi:legacy-detach', ${JSON.stringify(model)}, ${JSON.stringify(sonnet)}, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
            `;
            const bound = yield* harness.rooms.bindProject({
              roomId: legacyRoomId,
              projectId: ProjectId.make(projectId),
            });
            assert.strictEqual(bound.room.projectBinding, "project");
            const models = yield* Ref.get(harness.threadModelSelections);
            assert.deepStrictEqual(models[String(redThread)], sonnet);
            assert.isUndefined(models[String(blueThread)]);
            const pending = yield* sql`
              SELECT thread_id FROM room_member_pending_model_sync WHERE room_id = ${legacyRoomId}
            `;
            assert.lengthOf(pending, 0);
            yield* sql`
              INSERT INTO room_member_pending_model_sync (
                thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
              ) VALUES (
                ${String(blueThread)}, ${legacyRoomId}, 'rmi:legacy-detach',
                ${JSON.stringify(model)}, ${JSON.stringify(sonnet)},
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
              )
            `;
            yield* harness.rooms.resume(legacyRoomId);
            assert.lengthOf(
              yield* sql`SELECT thread_id FROM room_member_pending_model_sync WHERE thread_id = ${String(blueThread)}`,
              0,
            );
            assert.isUndefined((yield* Ref.get(harness.threadModelSelections))[String(blueThread)]);
          }),
        { providers: modelProviders },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rebuilds a wake whose delivered marker points at a ghost thread", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            const first = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-ghost",
            });
            yield* sql`
              UPDATE room_command_receipts SET result_json = '{"__n9WakeReceiptPending":1}'
              WHERE command_id = 'wake-ghost'
            `;
            yield* sql`
              UPDATE room_delivered_entries SET thread_id = 'thread:ghost'
              WHERE room_id = ${room.room.id} AND member_id = ${memberId}
            `;
            yield* Ref.update(
              harness.busy,
              (current) => new Set([...current, String(first.threadId)]),
            );
            const guarded = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-ghost" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(guarded), "conflict");
            assert.include(guarded.message, "already running");
            yield* Ref.update(harness.busy, (current) => {
              const next = new Set(current);
              next.delete(String(first.threadId));
              return next;
            });
            const rebuilt = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-ghost",
            });
            assert.strictEqual(rebuilt.threadId, first.threadId);
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 2);
            const [marker] = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_delivered_entries
              WHERE room_id = ${room.room.id} AND member_id = ${memberId}
            `;
            assert.strictEqual(marker?.thread_id, String(rebuilt.threadId));
            const [receipt] = yield* sql<{ readonly result_json: string }>`
              SELECT result_json FROM room_command_receipts WHERE command_id = 'wake-ghost'
            `;
            assert.notInclude(receipt?.result_json ?? "", "__n9WakeReceiptPending");
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
  it.effect("syncs current_thread_id when finalizing a surviving wake marker", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            const result = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-sync",
            });
            yield* sql`
              UPDATE room_command_receipts SET result_json = '{"__n9WakeReceiptPending":1}'
              WHERE command_id = 'wake-sync'
            `;
            yield* sql`
              UPDATE room_member_instances SET current_thread_id = 'thread:stale'
              WHERE room_id = ${room.room.id} AND instance_id = ${memberId}
            `;
            const resumed = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId,
              commandId: "wake-sync",
            });
            assert.strictEqual(resumed.threadId, result.threadId);
            const [memberRow] = yield* sql<{ readonly current_thread_id: string | null }>`
              SELECT current_thread_id FROM room_member_instances
              WHERE room_id = ${room.room.id} AND instance_id = ${memberId}
            `;
            assert.strictEqual(memberRow?.current_thread_id, String(result.threadId));
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 1);
            assert.lengthOf(yield* Ref.get(harness.dispatched), 1);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("fails closed when pending wake delivered marker read fails", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            const receiptHash = canonicalJsonDigest({ roomId: room.room.id, memberId });
            yield* sql`
              INSERT INTO room_command_receipts (
                command_id, domain, scope_id, action, request_hash, result_json, created_at
              ) VALUES (
                'wake-marker-read', 'room', ${room.room.id}, 'rooms.wakeMember', ${receiptHash},
                '{"__n9WakeReceiptPending":1}', '2026-01-01T00:00:00.000Z'
              )
            `;
            yield* sql`DROP TABLE room_delivered_entries`;
            const attempt = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-marker-read" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(attempt), "internal");
            assert.include(attempt.message, "read a room delivery marker");
            assert.lengthOf(
              yield* sql`SELECT command_id FROM room_command_receipts WHERE command_id = 'wake-marker-read'`,
              1,
            );
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("keeps a pending wake receipt when dispatch marker read fails", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const sql = yield* SqlClient.SqlClient;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const memberId = RoomMemberId.make(member.instanceId);
            yield* sql`DROP TABLE room_delivered_entries`;
            const attempt = yield* harness.rooms
              .wakeMember({ roomId: room.room.id, memberId, commandId: "wake-dispatch-read" })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(attempt), "internal");
            assert.include(attempt.message, "read a room delivery marker");
            const [receipt] = yield* sql<{ readonly result_json: string }>`
              SELECT result_json FROM room_command_receipts WHERE command_id = 'wake-dispatch-read'
            `;
            assert.include(receipt?.result_json ?? "", "__n9WakeReceiptPending");
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
            assert.lengthOf(yield* Ref.get(harness.threadCreates), 0);
          }),
        { providers },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );
  it.effect("hides wake prompts from the real timeline projection and keeps handoff zero", () =>
    Effect.gen(function* () {
      const db = tempDatabase();
      yield* withHarness(
        db.file,
        (harness) =>
          Effect.gen(function* () {
            yield* seedFolders;
            const room = yield* harness.rooms.createRoom(roomInput(4));
            const bot = yield* harness.bots.create({ name: "Scout", spec: botSpec });
            const member = yield* harness.members.addBotMember({
              roomId: room.room.id,
              botId: bot.botId as BotId,
            });
            const result = yield* harness.rooms.wakeMember({
              roomId: room.room.id,
              memberId: RoomMemberId.make(member.instanceId),
              commandId: "wake-projection",
            });
            const sql = yield* SqlClient.SqlClient;
            const [timelineRow] = yield* sql<{
              readonly message_id: string;
              readonly run_id: string | null;
            }>`
              SELECT message_id, run_id FROM room_timeline_messages
              WHERE room_id = ${room.room.id} AND thread_id = ${result.threadId}
                AND role = 'user'
              LIMIT 1
            `;
            assert.isDefined(timelineRow);
            const createdAt = "2026-12-13T00:00:00.000Z";
            yield* insertMarkedUserProjection(sql, {
              id: timelineRow!.message_id,
              threadId: result.threadId,
              runId: timelineRow!.run_id,
              text: `[Room ${room.room.name}] Wake up, Scout: the user woke you directly.`,
              context: {
                version: 1,
                records: [
                  roomMarkerRecord(
                    {
                      roomId: room.room.id,
                      epoch: 0,
                      kind: "wake",
                      author: { kind: "human", name: "User" },
                      sourceMessageId: MessageId.make(timelineRow!.message_id),
                    },
                    room.room.name,
                  ),
                ],
              },
              createdAt,
            });
            yield* insertAssistantProjection(sql, {
              id: "assistant:wake-reply",
              threadId: result.threadId,
              runId: timelineRow!.run_id ?? "run:wake",
              text: "Awake and ready.",
              createdAt: "2026-12-13T00:00:01.000Z",
            });
            yield* insertTimelineRow(sql, {
              roomId: room.room.id,
              messageId: "assistant:wake-reply",
              threadId: result.threadId,
              runId: timelineRow!.run_id,
              role: "assistant",
              eventSequence: 2,
              createdAt: "2026-12-13T00:00:01.000Z",
            });
            const timeline = yield* harness.rooms.timeline({ roomId: room.room.id });
            assert.isTrue(
              timeline.items.some(
                (item) => item.type === "message" && item.messageId === "assistant:wake-reply",
              ),
            );
            assert.isFalse(
              timeline.items.some(
                (item) =>
                  item.type === "message" &&
                  (item.messageId === timelineRow!.message_id ||
                    item.text.includes("Wake up, Scout")),
              ),
            );
            const after = yield* harness.rooms.getRoom(room.room.id);
            assert.strictEqual(after.state.handoffCount, 0);
            assert.lengthOf(after.state.pending, 0);
          }),
        { providers, emitDispatchEvents: true },
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect(
    "Slice 4 + R2: enforces I7 & host ceiling on handoffs, hardens workspace_file evidence, preserves group_engine allowHandoffWithinCeiling, and clears Lead on removal",
    () =>
      Effect.gen(function* () {
        const db = tempDatabase();
        yield* withHarness(db.file, (harness) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const now = "2026-12-13T00:00:00.000Z";
            // Seed workspace_root for projectId so workspace_file evidence can be validated.
            yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, default_model_selection_json, scripts_json,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${projectId}, 'Daily Project', '/tmp/n9-workspace', NULL, '[]',
                ${now}, ${now}, NULL
              )
              ON CONFLICT(project_id) DO UPDATE SET
                workspace_root = excluded.workspace_root,
                deleted_at = NULL
            `;

            // 1. I7 boundary: approval-required -> full-access MUST still yield proposal even with allowHandoffWithinCeiling=true.
            const { roomId } = yield* seed(harness.rooms, 6);
            yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
              ...current,
              [hostThread]: "full-access",
              [redThread]: "approval-required",
              [blueThread]: "full-access",
            }));
            const cautiousProposal = yield* harness.rooms.tell({
              room: "daily",
              target: "blue",
              threadId: redThread,
              handoff: {
                done: "Cautious bot proposing elevated work",
                evidence: [{ kind: "workspace_file", path: "src/index.ts", line: 12 }],
                openQuestions: [],
                nextStep: "Run tests",
              },
            });
            assert.strictEqual(cautiousProposal.status, "proposal");

            // 2. Non-approval-required (auto) -> full-access within effective ceiling (full-access) delivers directly.
            yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
              ...current,
              [hostThread]: "full-access",
              [redThread]: "auto",
              [blueThread]: "full-access",
            }));
            const toldWorkspace = yield* harness.rooms.tell({
              room: "daily",
              target: "blue",
              threadId: redThread,
              handoff: {
                done: "Drafted changes in workspace",
                evidence: [{ kind: "workspace_file", path: "src/index.ts", line: 12 }],
                openQuestions: [],
                nextStep: "Run tests",
              },
            });
            assert.strictEqual(toldWorkspace.status, "delivered");

            // 3. Empty evidence array succeeds for planning/research handoffs.
            const toldEmpty = yield* harness.rooms.tell({
              room: "daily",
              target: "blue",
              threadId: redThread,
              handoff: {
                done: "Outlined architecture options",
                evidence: [],
                openQuestions: ["Pick option A or B"],
                nextStep: "Confirm choice",
              },
            });
            assert.strictEqual(toldEmpty.status, "delivered");

            // 4. Effective ceiling respects hostThreadRuntimeMode: host=auto downgrades auto -> full-access to proposal.
            yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
              ...current,
              [hostThread]: "auto",
              [redThread]: "auto",
              [blueThread]: "full-access",
            }));
            const hostCapped = yield* harness.rooms.tell({
              room: "daily",
              target: "blue",
              threadId: redThread,
              handoff: {
                done: "Should respect host thread auto ceiling",
                evidence: [],
                openQuestions: [],
                nextStep: "Needs approval",
              },
            });
            assert.strictEqual(hostCapped.status, "proposal");
            yield* Ref.update(harness.modes, (current): Readonly<Record<string, RuntimeMode>> => ({
              ...current,
              [hostThread]: "full-access",
            }));

            // 5. Escaping and lexically obfuscated secret workspace_file paths are rejected.
            for (const badPath of [
              "../outside.txt",
              "secrets/./files/0123456789abcdef0123456789abcdef",
              "secrets/x/../files/0123456789abcdef0123456789abcdef",
              "/tmp/n9-workspace/secrets/./files/0123456789abcdef0123456789abcdef",
            ]) {
              const rejected = yield* harness.rooms
                .tell({
                  room: "daily",
                  target: "blue",
                  threadId: redThread,
                  handoff: {
                    done: "Bad path",
                    evidence: [{ kind: "workspace_file", path: badPath }],
                    openQuestions: [],
                    nextStep: "Should fail",
                  },
                })
                .pipe(Effect.flip);
              assert.strictEqual(errorCode(rejected), "invalid_request", badPath);
            }

            // 6. Missing workspace_root rejects even relative workspace_file paths.
            yield* sql`DELETE FROM projection_projects WHERE project_id = ${projectId}`;
            const missingRoot = yield* harness.rooms
              .tell({
                room: "daily",
                target: "blue",
                threadId: redThread,
                handoff: {
                  done: "No root",
                  evidence: [{ kind: "workspace_file", path: "src/index.ts" }],
                  openQuestions: [],
                  nextStep: "Should fail",
                },
              })
              .pipe(Effect.flip);
            assert.strictEqual(errorCode(missingRoot), "invalid_request");
            // Restore projection_projects row for step 7 room creation.
            yield* sql`
              INSERT INTO projection_projects (
                project_id, title, workspace_root, default_model_selection_json, scripts_json,
                created_at, updated_at, deleted_at
              ) VALUES (
                ${projectId}, 'Daily Project', '/tmp/n9-workspace', NULL, '[]',
                ${now}, ${now}, NULL
              )
            `;

            // 7. Moderated room preserves explicit allowHandoffWithinCeiling: false, auto-promotes first bot as Lead,
            //    allows n9_room_post, and clears Lead when removed so a new bot can take over.
            const leadBot = yield* harness.bots.create({
              name: "LeadBot",
              spec: {
                persona: "Coordinates the team",
                defaultModel: model,
                runtimeModeLimit: "full-access",
                allowMcp: true,
                skills: [],
                seedNotes: [],
              },
            });
            const backupBot = yield* harness.bots.create({
              name: "BackupLead",
              spec: {
                persona: "Takes over if Lead leaves",
                defaultModel: model,
                runtimeModeLimit: "full-access",
                allowMcp: true,
                skills: [],
                seedNotes: [],
              },
            });
            const secondRoom = yield* harness.rooms.createRoom({
              name: "coordinated",
              projectId,
              replyPolicy: "mentions",
              handoffLimit: 6,
              runtimeModeCeiling: "full-access",
              allowHandoffWithinCeiling: false,
              orchestration: {
                mode: "group_engine",
                engineMode: "moderated",
                moderatorInstanceId: null,
                maxTurnsPerRound: 4,
              },
            });
            assert.strictEqual(secondRoom.room.allowHandoffWithinCeiling, false);
            const added = yield* harness.members.addBotMember({
              roomId: secondRoom.room.id,
              botId: leadBot.botId as BotId,
            });
            const refreshed = yield* harness.rooms.getRoom(secondRoom.room.id);
            assert.strictEqual(refreshed.room.allowHandoffWithinCeiling, false);
            assert.strictEqual(refreshed.room.orchestration?.mode, "group_engine");
            if (refreshed.room.orchestration?.mode === "group_engine") {
              assert.strictEqual(
                refreshed.room.orchestration.moderatorInstanceId,
                added.instanceId,
              );
            }
            // Verify n9_room_post works in group_engine rooms once the member has a bound thread.
            const groupThreadId = ThreadId.make("thread:group-lead");
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, thread_id, binding_kind, binding_status, created_at
              ) VALUES (
                ${secondRoom.room.id}, ${added.instanceId}, ${projectId}, ${groupThreadId}, 'mounted', 'active', ${now}
              )
            `;
            const posted = yield* harness.rooms.post({
              room: secondRoom.room.id,
              threadId: groupThreadId,
              text: "Progress update from group_engine member",
            });
            assert.strictEqual(posted.roomId, secondRoom.room.id);

            // P3-1: Removing current Lead clears moderatorInstanceId and lets next added Bot take Lead.
            yield* harness.members.removeInstance({
              roomId: secondRoom.room.id,
              instanceId: added.instanceId,
            });
            const afterRemove = yield* harness.rooms.getRoom(secondRoom.room.id);
            assert.strictEqual(afterRemove.room.orchestration?.mode, "group_engine");
            if (afterRemove.room.orchestration?.mode === "group_engine") {
              assert.isNull(afterRemove.room.orchestration.moderatorInstanceId);
            }
            const replacement = yield* harness.members.addBotMember({
              roomId: secondRoom.room.id,
              botId: backupBot.botId as BotId,
            });
            const afterReplace = yield* harness.rooms.getRoom(secondRoom.room.id);
            if (afterReplace.room.orchestration?.mode === "group_engine") {
              assert.strictEqual(
                afterReplace.room.orchestration.moderatorInstanceId,
                replacement.instanceId,
              );
            }
            assert.isTrue(roomId.length > 0);
          }),
        );
        NodeFS.rmSync(db.dir, { recursive: true, force: true });
      }),
  );

  it.effect(
    "rejects tilde (~ / ~/...) paths, out-of-root absolute paths, and symlinks escaping workspaceRoot in workspace_file evidence",
    () =>
      Effect.gen(function* () {
        const tempRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-evidence-bounds-"));
        const workspaceDir = NodePath.join(tempRoot, "workspace");
        const srcDir = NodePath.join(workspaceDir, "src");
        const secretsDir = NodePath.join(workspaceDir, "secrets", "files");
        const outsideDir = NodePath.join(tempRoot, "outside");
        const insideFile = NodePath.join(srcDir, "index.ts");
        const insideSecret = NodePath.join(secretsDir, "0123456789abcdef0123456789abcdef");
        const outsideSecret = NodePath.join(outsideDir, "secret.txt");
        const insideLink = NodePath.join(srcDir, "alias.ts");
        const escapeFileLink = NodePath.join(srcDir, "escape-file.ts");
        const escapeDirLink = NodePath.join(workspaceDir, "escape-dir");
        const danglingEscapeLink = NodePath.join(srcDir, "dangling-escape.ts");
        const secretTargetLink = NodePath.join(srcDir, "secret-link.txt");
        const secretDirLink = NodePath.join(srcDir, "sec-dir-link");
        const danglingSecretLink = NodePath.join(srcDir, "dangling-sec-link");
        NodeFS.mkdirSync(srcDir, { recursive: true });
        NodeFS.mkdirSync(secretsDir, { recursive: true });
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        NodeFS.writeFileSync(insideFile, "export const ok = true;\n");
        NodeFS.writeFileSync(insideSecret, "secret-token\n");
        NodeFS.writeFileSync(outsideSecret, "outside-secret\n");
        NodeFS.symlinkSync(insideFile, insideLink);
        NodeFS.symlinkSync(outsideSecret, escapeFileLink);
        NodeFS.symlinkSync(outsideDir, escapeDirLink);
        NodeFS.symlinkSync(NodePath.join(outsideDir, "missing.txt"), danglingEscapeLink);
        NodeFS.symlinkSync(insideSecret, secretTargetLink);
        NodeFS.symlinkSync(secretsDir, secretDirLink);
        NodeFS.symlinkSync(
          NodePath.join(secretsDir, "fedcba9876543210fedcba9876543210"),
          danglingSecretLink,
        );

        const db = tempDatabase();
        try {
          // Pure helper boundary checks
          assert.isTrue(RoomService.isSafeWorkspaceFileEvidencePath("src/index.ts", workspaceDir));
          assert.isTrue(RoomService.isSafeWorkspaceFileEvidencePath("src/alias.ts", workspaceDir));
          assert.isTrue(RoomService.isSafeWorkspaceFileEvidencePath(insideFile, workspaceDir));

          for (const badPath of [
            "~",
            "~/.ssh/id_rsa",
            "~\\.ssh\\id_rsa",
            "~root/.bashrc",
            "./~/.ssh/config",
            "src/../~/.ssh/config",
            "/etc/passwd",
            `${workspaceDir}-other/file.ts`,
            "//fileserver/share/file.ts",
            "\\\\fileserver\\share\\file.ts",
            "C:secret.txt",
            "src/escape-file.ts",
            escapeFileLink,
            "escape-dir/secret.txt",
            "escape-dir/future.ts",
            "src/dangling-escape.ts",
            "src/secret-link.txt",
            // P1-4: POSIX backslashes must never bypass symlink containment.
            "src\\escape-file.ts",
            "escape-dir\\secret.txt",
            "escape-dir\\future.ts",
            `${workspaceDir}/src\\escape-file.ts`,
            // P2-1: uncreated leaf or dangling symlink resolving to secrets/files/<32hex>.
            "src/sec-dir-link/fedcba9876543210fedcba9876543210",
            "src/dangling-sec-link",
          ]) {
            assert.isFalse(
              RoomService.isSafeWorkspaceFileEvidencePath(badPath, workspaceDir),
              `expected isSafeWorkspaceFileEvidencePath to reject ${badPath}`,
            );
          }

          // End-to-end RoomService.tell enforcement against real workspace_root with symlinks
          yield* withHarness(db.file, (harness) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const now = "2026-12-13T00:00:00.000Z";
              yield* sql`
                INSERT INTO projection_projects (
                  project_id, title, workspace_root, default_model_selection_json, scripts_json,
                  created_at, updated_at, deleted_at
                ) VALUES (
                  ${projectId}, 'Real Workspace Project', ${workspaceDir}, NULL, '[]',
                  ${now}, ${now}, NULL
                )
                ON CONFLICT(project_id) DO UPDATE SET
                  workspace_root = excluded.workspace_root,
                  deleted_at = NULL
              `;
              yield* seed(harness.rooms, 6);
              yield* Ref.update(
                harness.modes,
                (current): Readonly<Record<string, RuntimeMode>> => ({
                  ...current,
                  [hostThread]: "full-access",
                  [redThread]: "auto",
                  [blueThread]: "full-access",
                }),
              );

              const validTell = yield* harness.rooms.tell({
                room: "daily",
                target: "blue",
                threadId: redThread,
                handoff: {
                  done: "Valid in-root symlink and file",
                  evidence: [{ kind: "workspace_file", path: "src/alias.ts", line: 1 }],
                  openQuestions: [],
                  nextStep: "Review",
                },
              });
              assert.strictEqual(validTell.status, "delivered");

              for (const rejectedPath of [
                "~/.ssh/config",
                "src/escape-file.ts",
                "escape-dir/secret.txt",
                "src/dangling-escape.ts",
                "src/secret-link.txt",
                "src\\escape-file.ts",
                "escape-dir\\future.ts",
                "src/sec-dir-link/fedcba9876543210fedcba9876543210",
                "src/dangling-sec-link",
              ]) {
                const failure = yield* harness.rooms
                  .tell({
                    room: "daily",
                    target: "blue",
                    threadId: redThread,
                    handoff: {
                      done: "Escaping evidence",
                      evidence: [{ kind: "workspace_file", path: rejectedPath }],
                      openQuestions: [],
                      nextStep: "Should fail",
                    },
                  })
                  .pipe(Effect.flip);
                assert.strictEqual(errorCode(failure), "invalid_request", rejectedPath);
              }
            }),
          );
        } finally {
          NodeFS.rmSync(tempRoot, { recursive: true, force: true });
          NodeFS.rmSync(db.dir, { recursive: true, force: true });
        }
      }),
  );
});
