// 职责：验证 Phase 2.3 原子切换的阻塞级回归与负向矩阵：
// 1. Tombstone 零泄漏与触发器回归（迟到 message.updated 不入 timeline、不唤醒路由，历史消息与 author_json 保留，重新实例化生成新 rmi:<uuid> 不复活旧记事）。
// 2. 0/1/N 目录与模板隔离生命周期（0-folder 独立 scratchDir + readOnly 锁定、N-folder read-only/read-write 混挂、>205 条人类发言不截断、改名仅增 metadataVersion 且不改历史 author_json、commandId 幂等重放与冲突、软删模板阻断新建/升级且墓碑阻断硬删）。
// 3. 权限负向矩阵（bot_mcp 与缺 providers:manage 调用特权 rooms.* 全部 fail-closed）与 RoomRuntimeModeReconciler 启动期模式夹紧。
// oxlint-disable effecttsgo/node-builtin-import -- Test creates temporary workspace/state directories on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  AuthSessionId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RoomId,
  ROOM_ACTIONS,
  RoomError,
  RoomMemberInstanceId,
  ThreadId,
  type ModelSelection,
  type ManagedPolicySummary,
  type OrchestrationV2DomainEvent,
  type RuntimeMode,
} from "@n9tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as BotService from "../bots/BotService.ts";
import * as BotTemplateService from "../bots/BotTemplateService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { ClaudeProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as RuntimePolicyV2 from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runHarnessMigrations } from "../persistence/HarnessMigrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import * as ServerSettings from "../serverSettings.ts";
import * as FolderTrust from "../workspace/FolderTrust.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as RoomAccessPolicy from "./access/RoomAccessPolicy.ts";
import {
  CurrentCaller,
  authorizeRoomAction,
  type CallerContext,
} from "./access/RoomManagementGuard.ts";
import {
  ThreadAccessPolicyPort,
  evaluateRoomThreadAccessPolicy,
  isRealPathWithinRoot,
  type ThreadAccessPolicyPortShape,
} from "./access/ThreadAccessPolicyPort.ts";
import { readInstanceNotes } from "./botNotes.ts";
import * as RoomMemberService from "./RoomMemberService.ts";
import { reconcileRoomRuntimeModes } from "./RoomRuntimeModeReconciler.ts";
import * as RoomService from "./RoomService.ts";
import { captureThreadStopFence, executeThreadStop } from "./RoomStop.ts";
import * as RoomWriteLock from "./RoomWriteLock.ts";

const OWNER_CALLER: CallerContext = {
  kind: "ws_session",
  sessionId: AuthSessionId.make("test-owner-session"),
  scopes: [AuthProvidersManageScope, "orchestration:read", "orchestration:operate"],
};

const READONLY_CALLER: CallerContext = {
  kind: "ws_session",
  sessionId: AuthSessionId.make("test-readonly-session"),
  scopes: ["orchestration:read"],
};

const BOT_MCP_CALLER: CallerContext = {
  kind: "bot_mcp",
  threadId: ThreadId.make("thread:bot-mcp"),
};

const MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-5",
};

const makeHarnessLayer = (
  stateDir: string,
  hooks?: {
    readonly onOrchestratorDispatch?: (command: {
      readonly type: string;
      readonly threadId?: ThreadId;
      readonly runtimeMode?: string;
      readonly stopDelegatedTasks?: boolean;
    }) => Effect.Effect<void>;
    readonly onThreadDispatch?: (command: {
      readonly type: string;
      readonly threadId?: ThreadId;
      readonly runtimeMode?: string;
      readonly stopDelegatedTasks?: boolean;
    }) => Effect.Effect<void, RoomError>;
    readonly afterThreadDispatch?: (command: {
      readonly type: string;
      readonly threadId?: ThreadId;
      readonly runtimeMode?: string;
      readonly stopDelegatedTasks?: boolean;
    }) => Effect.Effect<void, RoomError>;
    readonly mcpTracker?: {
      readonly revoked: Array<string>;
      readonly cleared: Array<string>;
      readonly forgotten: Array<string>;
    };
    readonly managedPolicy?: ManagedPolicySummary;
    readonly defaultRuntimeMode?: RuntimeMode;
    readonly onListRoomMemberThreadsForHost?: () => void;
    readonly providerAdapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
    readonly extraModels?: ReadonlyArray<string>;
    /** Keeps the database on disk, so a second harness can start from the first one's state. */
    readonly databasePath?: string;
  },
) => {
  const sqliteLayer =
    hooks?.databasePath === undefined
      ? SqlitePersistence.layerMemory
      : SqlitePersistence.layerFromPath(hooks.databasePath).pipe(Layer.provide(NodeServices.layer));
  const scratchProjectId = ProjectId.make("proj-scratch-root");
  const scratchBaseDir = NodePath.join(stateDir, "managed-scratch");
  NodeFS.mkdirSync(scratchBaseDir, { recursive: true });
  const managedFoldersLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeedSome(scratchBaseDir),
    settledScratchRoot: Effect.succeedSome(scratchBaseDir),
    ensureScratchProject: Effect.succeed({ projectId: scratchProjectId }),
    isScratchProject: (pid: ProjectId) => Effect.succeed(pid === scratchProjectId),
    folderForThread: ({ threadId }: { readonly threadId: ThreadId }) =>
      Effect.sync(() => {
        const dir = NodePath.join(
          scratchBaseDir,
          String(threadId).replace(/[^a-zA-Z0-9._-]/gu, "_"),
        );
        NodeFS.mkdirSync(dir, { recursive: true });
        return Option.some(dir);
      }),
    namedProjectsRoot: scratchBaseDir,
    createNamedProject: () => Effect.die("unused"),
  } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]);
  const writeLockLayer = RoomWriteLock.layer;
  const secureRandomLayer = Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
  );
  const settingsLayer = ServerSettings.layerTest(
    {
      defaultModelSelection: MODEL,
      ...(hooks?.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: hooks.defaultRuntimeMode }),
    },
    hooks?.managedPolicy,
  );
  const providerLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([
      {
        instanceId: MODEL.instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          {
            slug: MODEL.model,
            name: "Claude Sonnet 4.5",
            isCustom: false,
            capabilities: null,
          },
          ...(hooks?.extraModels ?? []).map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
        ],
        slashCommands: [],
        skills: [],
      },
    ]),
  } as never);
  const mcpLayer =
    hooks?.mcpTracker === undefined
      ? Layer.empty
      : Layer.mergeAll(
          Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
            revokeThread: (threadId: string) =>
              Effect.sync(() => {
                hooks.mcpTracker!.revoked.push(threadId);
              }),
          } as never),
          Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
            clearMcpSession: (threadId: string) =>
              Effect.sync(() => {
                hooks.mcpTracker!.cleared.push(threadId);
              }),
          } as never),
          Layer.succeed(McpGateway.McpGateway, {
            forgetThread: (threadId: string) =>
              Effect.sync(() => {
                hooks.mcpTracker!.forgotten.push(threadId);
              }),
          } as never),
        );
  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(sqliteLayer));
  const projectionStoreLayer = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(sqliteLayer),
  );
  const effectOutboxLayer = EffectOutbox.layer.pipe(Layer.provide(sqliteLayer));
  const baseAccessPolicyLayer = RoomAccessPolicy.layer.pipe(Layer.provide(sqliteLayer));
  const accessPolicyLayer =
    hooks?.onListRoomMemberThreadsForHost === undefined
      ? baseAccessPolicyLayer
      : Layer.effect(
          ThreadAccessPolicyPort,
          Effect.gen(function* () {
            const port = yield* ThreadAccessPolicyPort;
            if (port === undefined) return yield* Effect.die("missing port");
            const listMemberThreads = port.listRoomMemberThreadsForHost;
            return {
              resolveThreadAccess: port.resolveThreadAccess,
              ...(listMemberThreads === undefined
                ? {}
                : {
                    listRoomMemberThreadsForHost: (hostThreadId: ThreadId) =>
                      listMemberThreads(hostThreadId).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            hooks.onListRoomMemberThreadsForHost!();
                          }),
                        ),
                      ),
                  }),
            } satisfies ThreadAccessPolicyPortShape;
          }),
        ).pipe(Layer.provide(baseAccessPolicyLayer));
  const replayLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "phase2-3-cutover" },
    ProviderAdapterRegistry.layerFromAdapters(hooks?.providerAdapters ?? []),
    { databaseLayer: sqliteLayer, runEffectWorker: false },
  ).pipe(Layer.provide(accessPolicyLayer));
  const instrumentedOrchestratorLayer =
    hooks?.onOrchestratorDispatch === undefined
      ? replayLayer
      : Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const base = yield* Orchestrator.OrchestratorV2;
            return {
              ...base,
              dispatch: (command) =>
                Effect.gen(function* () {
                  yield* hooks.onOrchestratorDispatch!(command as never);
                  return yield* base.dispatch(command);
                }),
            } satisfies Orchestrator.OrchestratorV2["Service"];
          }),
        ).pipe(Layer.provide(replayLayer));
  const workspaceFoldersLayer = Layer.succeed(WorkspaceFolders.WorkspaceFolders, {
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
    list: () => Effect.die("unused"),
    scan: () => Effect.die("unused"),
  });
  const providerInstanceRegistryLayer = Layer.succeed(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
    {
      getInstance: () =>
        Effect.succeed({
          snapshot: {
            getSnapshot: Effect.succeed({
              supportedRuntimeModes: [
                "approval-required",
                "auto-accept-edits",
                "auto",
                "full-access",
              ],
            }),
          },
        } as never),
      listInstances: Effect.succeed([]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    },
  );
  const threadMgmtLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (tid: ThreadId) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) => orch.getThreadShell(tid)),
    getThreadRecords: (tid: ThreadId, include: ReadonlyArray<string>) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) =>
        orch.getThreadRecords(tid, include as never),
      ),
    getThreadActiveRun: () => Effect.succeed(null),
    getThreadMessages: () => Effect.succeed([]),
    streamDomainEventsFrom: () => Stream.empty,
    dispatch: (command: unknown) =>
      Effect.gen(function* () {
        if (hooks?.onThreadDispatch !== undefined) {
          yield* hooks.onThreadDispatch(command as never);
        }
        const orch = yield* Orchestrator.OrchestratorV2;
        const result = yield* orch.dispatch(command as never);
        if (hooks?.afterThreadDispatch !== undefined) {
          yield* hooks.afterThreadDispatch(command as never);
        }
        return result;
      }),
  } as never);
  const folderTrustLayer = Layer.succeed(
    FolderTrust.FolderTrust,
    FolderTrust.FolderTrust.of({
      read: (folder) => Effect.succeed({ folder, state: "trusted", files: [] }),
      isTrusted: () => Effect.succeed(true),
      keepSeparate: () => Effect.void,
    }),
  );
  const runtimePolicyLayer = RuntimePolicyV2.layerFromProjectStore.pipe(
    Layer.provide(
      Layer.mergeAll(
        projectStoreLayer,
        accessPolicyLayer,
        settingsLayer,
        workspaceFoldersLayer,
        providerInstanceRegistryLayer,
        folderTrustLayer,
      ),
    ),
  );
  const templateLayer = BotTemplateService.layer.pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, settingsLayer, providerLayer)),
  );
  const roomMemberLayer = RoomMemberService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        instrumentedOrchestratorLayer,
        writeLockLayer,
        mcpLayer,
        settingsLayer,
        providerLayer,
      ),
    ),
  );
  const roomServiceLayer = RoomService.layerWithOptions({ botsRootDir: null }).pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        secureRandomLayer,
        instrumentedOrchestratorLayer,
        threadMgmtLayer,
        providerLayer,
        settingsLayer,
        managedFoldersLayer,
        writeLockLayer,
        mcpLayer,
      ),
    ),
  );
  const botServiceLayer = BotService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        secureRandomLayer,
        instrumentedOrchestratorLayer,
        threadMgmtLayer,
        providerLayer,
        settingsLayer,
        managedFoldersLayer,
        writeLockLayer,
        mcpLayer,
      ),
    ),
  );

  return Layer.mergeAll(
    sqliteLayer,
    settingsLayer,
    providerLayer,
    projectStoreLayer,
    projectionStoreLayer,
    effectOutboxLayer,
    accessPolicyLayer,
    replayLayer,
    instrumentedOrchestratorLayer,
    threadMgmtLayer,
    runtimePolicyLayer,
    templateLayer,
    roomMemberLayer,
    roomServiceLayer,
    botServiceLayer,
    mcpLayer,
  );
};

const createLegacyRoomFixture = (input: {
  readonly name: string;
  readonly folders: ReadonlyArray<{
    readonly projectId: ProjectId;
    readonly access?: "read-only" | "read-write";
  }>;
  readonly hostThreadId?: string | null;
  readonly handoffLimit?: number;
  readonly runtimeModeCeiling?: "approval-required" | "auto" | "full-access";
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rooms = yield* RoomService.RoomService;
    const now = "2026-01-01T00:00:00.000Z";
    const roomId = RoomId.make(
      `room:legacy-${input.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}`,
    );
    const handoffLimit = input.handoffLimit ?? 4;
    yield* sql`
      INSERT INTO rooms (
        room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
        paused, archived_at, project_binding, created_at, updated_at
      ) VALUES (
        ${roomId}, ${input.name}, ${input.hostThreadId ?? null}, 'You', 'mentions',
        ${handoffLimit}, ${input.runtimeModeCeiling ?? "approval-required"},
        ${JSON.stringify({ mode: "router", replyPolicy: "mentions", handoffLimit })},
        0, 0, 0, 0, NULL, 'legacy', ${now}, ${now}
      )
    `;
    for (const [index, folder] of input.folders.entries()) {
      yield* sql`
        INSERT INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
        VALUES (${roomId}, ${folder.projectId}, ${folder.access ?? "read-write"}, ${now}, ${index})
      `;
    }
    yield* sql`
      INSERT INTO room_route_state (
        room_id, epoch, last_sequence, human_utterance_count, handoff_count, handoff_limit,
        paused, stop_reason, watermarks_json, pending_json, open_asks_json, open_tells_json,
        human_utterances_json, delivered_json, command_receipts_json, updated_at
      ) VALUES (
        ${roomId}, 0, 0, 0, 0, ${handoffLimit}, 0, NULL, '{}', '[]', '[]', '[]', '[]', '[]', '{}',
        ${now}
      )
    `;
    return yield* rooms.getRoom(roomId);
  });

const insertProjectRow = (
  sql: SqlClient.SqlClient,
  projectId: string,
  title: string,
  workspaceRoot: string,
) =>
  sql`
    INSERT INTO projection_projects (
      project_id, title, has_custom_title, workspace_root, default_model_selection_json,
      default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
      tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
    ) VALUES (
      ${projectId}, ${title}, 0, ${workspaceRoot}, ${JSON.stringify(MODEL)},
      NULL, 0, NULL, NULL, '[]',
      '[]', NULL, NULL, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL
    )
  `;

describe("Phase 2.3 room cutover blocking regressions", () => {
  it.effect(
    "tombstone zero-leak: late message.updated neither writes timeline nor wakes routing, historical author_json stays visible, re-instantiating yields new rmi:<uuid>",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-tombstone-"));
        const workspaceA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(workspaceA, { recursive: true });
        const layer = makeHarnessLayer(work);

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const policyPort = yield* ThreadAccessPolicyPort;
            assert.isDefined(policyPort);

            const projectId = ProjectId.make("proj-tombstone");
            yield* insertProjectRow(sql, projectId, "Repo A", workspaceA);

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-tpl-tomb-1"),
              name: "Auditor",
              spec: {
                persona: "strict auditor",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: ["initial seed note"],
              },
            });

            const roomSummary = yield* rooms.createRoom({
              name: "Tombstone Room",
              projectId,
              mountedFolders: [{ projectId, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
            });
            const room = roomSummary.room;

            const inst1 = yield* members.instantiate({
              commandId: CommandId.make("cmd-inst-tomb-1"),
              roomId: room.id,
              templateId: tpl.templateId,
              copySeedNotes: true,
            });
            const notes1 = yield* members.listNotes({
              roomId: room.id,
              instanceId: inst1.instanceId,
            });
            assert.strictEqual(notes1.notes.length, 1);
            assert.strictEqual(notes1.notes[0]?.text, "initial seed note");

            // Create and bind a member thread for inst1.
            const threadId = ThreadId.make("thread-inst-tomb-1");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-thread-tomb-1"),
              threadId,
              projectId,
              title: "Auditor thread",
              modelSelection: MODEL,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${inst1.instanceId}, ${projectId}, 'mounted', 'active', ${threadId}, NULL, '2026-01-01T00:00:01.000Z'
              )
            `;
            yield* sql`
              UPDATE room_member_instances SET current_thread_id = ${threadId} WHERE instance_id = ${inst1.instanceId}
            `;

            // Emit an active message before tombstone -> trigger on orchestration_events writes to room_timeline_messages.
            const runId = "run-tomb-1";
            yield* sql`
              INSERT INTO room_timeline_run_owners (thread_id, run_id, room_id, created_at)
              VALUES (${threadId}, ${runId}, ${room.id}, '2026-01-01T00:00:01.000Z')
            `;
            const msgBefore = MessageId.make("msg-before-tomb");
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
                command_id, causation_event_id, correlation_id, actor_kind, payload_json,
                metadata_json, application_event_version
              ) VALUES (
                'ev-before-1', 'thread', ${threadId}, 10, 'message.updated',
                '2026-01-01T00:00:02.000Z', NULL, NULL, NULL, 'server',
                ${JSON.stringify({
                  id: msgBefore,
                  runId,
                  role: "assistant",
                  text: "Active audit report",
                  streaming: false,
                  createdAt: "2026-01-01T00:00:02.000Z",
                  updatedAt: "2026-01-01T00:00:02.000Z",
                })},
                '{}', 2
              )
            `;
            yield* sql`
              INSERT INTO orchestration_v2_projection_messages (
                message_id, thread_id, role, streaming, created_at, updated_at, payload_json
              ) VALUES (
                ${msgBefore}, ${threadId}, 'assistant', 0,
                '2026-01-01T00:00:02.000Z', '2026-01-01T00:00:02.000Z',
                ${JSON.stringify({
                  id: msgBefore,
                  threadId,
                  runId,
                  nodeId: null,
                  createdBy: "agent",
                  creationSource: "web",
                  role: "assistant",
                  text: "Active audit report",
                  attachments: [],
                  streaming: false,
                  createdAt: "2026-01-01T00:00:02.000Z",
                  updatedAt: "2026-01-01T00:00:02.000Z",
                })}
              )
            `;

            const beforeRows = yield* sql<{ readonly message_id: string }>`
              SELECT message_id FROM room_timeline_messages WHERE room_id = ${room.id} AND message_id = ${msgBefore}
            `;
            assert.strictEqual(beforeRows.length, 1);

            // Remove instance (tombstone).
            yield* members.removeInstance({
              commandId: CommandId.make("cmd-remove-tomb-1"),
              roomId: room.id,
              instanceId: inst1.instanceId,
            });

            // ThreadAccessPolicyPort must now report tombstoned.
            const accessAfterRemove = yield* policyPort!.resolveThreadAccess(threadId);
            assert.strictEqual(accessAfterRemove.kind, "tombstoned");

            // Late message.updated on the detached thread must NOT be written to room_timeline_messages.
            const msgAfter = MessageId.make("msg-after-tomb");
            yield* sql`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
                command_id, causation_event_id, correlation_id, actor_kind, payload_json,
                metadata_json, application_event_version
              ) VALUES (
                'ev-after-1', 'thread', ${threadId}, 11, 'message.updated',
                '2026-01-01T00:00:03.000Z', NULL, NULL, NULL, 'server',
                ${JSON.stringify({
                  id: msgAfter,
                  runId,
                  role: "assistant",
                  text: "Late leaked message",
                  streaming: false,
                  createdAt: "2026-01-01T00:00:03.000Z",
                  updatedAt: "2026-01-01T00:00:03.000Z",
                })},
                '{}', 2
              )
            `;

            const afterRows = yield* sql<{ readonly message_id: string }>`
              SELECT message_id FROM room_timeline_messages WHERE room_id = ${room.id} AND message_id = ${msgAfter}
            `;
            assert.strictEqual(
              afterRows.length,
              0,
              "late message after tombstone must not enter timeline",
            );

            // observeMemberMessage on detached thread must not wake/fail.
            yield* rooms.observeMemberMessage({
              type: "assistant_message",
              threadId,
              text: "Late leaked message",
            });

            // Historical message & immutable author_json stay visible in timeline.
            const timeline = (yield* rooms.timeline({ roomId: room.id, limit: 100 })).items;
            const preserved = timeline.find(
              (entry) => entry.type === "message" && entry.messageId === msgBefore,
            );
            assert.isDefined(preserved);
            if (preserved?.type === "message") {
              assert.strictEqual(preserved.author.kind, "bot");
              assert.strictEqual(preserved.author.name, "Auditor");
            }
            assert.isUndefined(
              timeline.find((entry) => entry.type === "message" && entry.messageId === msgAfter),
            );

            // Re-instantiating the same template creates a new rmi:<uuid> with fresh notes.
            const inst2 = yield* members.instantiate({
              commandId: CommandId.make("cmd-inst-tomb-2"),
              roomId: room.id,
              templateId: tpl.templateId,
              copySeedNotes: false,
            });
            assert.notStrictEqual(inst2.instanceId, inst1.instanceId);
            const notes2 = yield* members.listNotes({
              roomId: room.id,
              instanceId: inst2.instanceId,
            });
            assert.strictEqual(notes2.notes.length, 0);

            // Hard-deleting template must fail with in_use while tombstone exists.
            const hardRemoveExit = yield* templates
              .remove({
                commandId: CommandId.make("cmd-hard-del-tomb"),
                templateId: tpl.templateId,
                mode: "hard",
              })
              .pipe(Effect.result);
            assert.strictEqual(hardRemoveExit._tag, "Failure");
            if (hardRemoveExit._tag === "Failure") {
              assert.strictEqual(hardRemoveExit.failure.code, "in_use");
            }
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "0/1/N folder lifecycle, real RoomAccessPolicy scratchDir + readOnly lock, >205 utterances, rename metadataVersion, commandId idempotency/conflict, and soft-delete isolation",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-lifecycle-"));
        const repoA = NodePath.join(work, "repo-a");
        const repoB = NodePath.join(work, "repo-b");
        NodeFS.mkdirSync(repoA, { recursive: true });
        NodeFS.mkdirSync(repoB, { recursive: true });
        const layer = makeHarnessLayer(work);

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const policyPort = yield* ThreadAccessPolicyPort;
            const runtimePolicy = yield* RuntimePolicyV2.RuntimePolicyV2;
            const orchestrator = yield* Orchestrator.OrchestratorV2;

            const projA = ProjectId.make("proj-a");
            const projB = ProjectId.make("proj-b");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);
            yield* insertProjectRow(sql, projB, "Repo B", repoB);

            // 1. Legacy zero-folder rooms stay readable; project-room creation is idempotent.
            const zeroRoom1 = (yield* createLegacyRoomFixture({
              name: "Zero Folder Chat",
              folders: [],
              handoffLimit: 4,
            })).room;
            assert.strictEqual(zeroRoom1.isZeroFolder, true);
            assert.strictEqual(zeroRoom1.runtimeModeCeiling, "approval-required");
            assert.strictEqual(zeroRoom1.mountedFolders?.length, 0);
            assert.strictEqual(zeroRoom1.projectBinding, "legacy");

            const boundRoom = (yield* rooms.createRoom({
              commandId: CommandId.make("cmd-create-bound"),
              name: "Bound Idempotent Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
            })).room;
            assert.strictEqual(boundRoom.projectBinding, "project");
            const boundReplay = (yield* rooms.createRoom({
              commandId: CommandId.make("cmd-create-bound"),
              name: "Bound Idempotent Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
            })).room;
            assert.strictEqual(boundReplay.id, boundRoom.id);

            const boundConflict = yield* rooms
              .createRoom({
                commandId: CommandId.make("cmd-create-bound"),
                name: "Different Name Same CommandId",
                projectId: projA,
                mountedFolders: [{ projectId: projA, access: "read-write" }],
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.result);
            assert.strictEqual(boundConflict._tag, "Failure");
            if (boundConflict._tag === "Failure") {
              assert.strictEqual(boundConflict.failure.code, "conflict");
            }

            // Legacy zero-folder rooms stay read-only: member writes and member threads are refused.
            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-tpl-life-1"),
              name: "Helper",
              spec: {
                persona: "helpful assistant",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            const instZero = yield* members
              .instantiate({ roomId: zeroRoom1.id, templateId: tpl.templateId })
              .pipe(Effect.result);
            assert.strictEqual(instZero._tag, "Failure");
            if (instZero._tag === "Failure") {
              assert.strictEqual(instZero.failure.code, "invalid_request");
            }
            const legacySetAccess = yield* rooms
              .setFolderAccess({
                roomId: zeroRoom1.id,
                projectId: projA,
                access: "read-only",
              })
              .pipe(Effect.result);
            assert.strictEqual(legacySetAccess._tag, "Failure");

            // Instantiate into a bound room (commandId replay & conflict).
            const instBound = yield* members.instantiate({
              commandId: CommandId.make("cmd-inst-bound-1"),
              roomId: boundRoom.id,
              templateId: tpl.templateId,
            });
            const instBoundReplay = yield* members.instantiate({
              commandId: CommandId.make("cmd-inst-bound-1"),
              roomId: boundRoom.id,
              templateId: tpl.templateId,
            });
            assert.strictEqual(instBoundReplay.instanceId, instBound.instanceId);

            const instBoundConflict = yield* members
              .instantiate({
                commandId: CommandId.make("cmd-inst-bound-1"),
                roomId: boundRoom.id,
                templateId: tpl.templateId,
                displayName: "Different Override",
              })
              .pipe(Effect.result);
            assert.strictEqual(instBoundConflict._tag, "Failure");
            if (instBoundConflict._tag === "Failure") {
              assert.strictEqual(instBoundConflict.failure.code, "conflict");
            }

            const scratchThreadId = ThreadId.make("thread-scratch-1");
            const scratchDir = NodePath.join(work, "scratch", scratchThreadId);
            NodeFS.mkdirSync(scratchDir, { recursive: true });
            const legacyInstanceId = RoomMemberInstanceId.make("rmi:legacy-zero");
            yield* sql`
              INSERT INTO room_member_instances (
                instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
                display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
                current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
                created_at, updated_at
              ) VALUES (
                ${legacyInstanceId}, ${zeroRoom1.id}, NULL, ${tpl.templateId}, 1, 'active',
                'LegacyMember', '{}', '{}', '{"kind":"none"}', '["room.read_timeline"]',
                ${scratchThreadId}, NULL, '2026-01-01T00:00:01.000Z', NULL, NULL,
                '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z'
              )
            `;
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${zeroRoom1.id}, ${legacyInstanceId}, ${projA}, 'scratch', 'active', ${scratchThreadId}, ${scratchDir}, '2026-01-01T00:00:01.000Z'
              )
            `;
            const legacyAccess = yield* policyPort!.resolveThreadAccess(scratchThreadId);
            assert.strictEqual(legacyAccess.kind, "tombstoned");
            if (legacyAccess.kind === "tombstoned") {
              assert.strictEqual(legacyAccess.reason, "legacy_room");
            }
            const deniedZeroPolicy = yield* Effect.result(
              runtimePolicy.resolve({
                thread: {
                  id: scratchThreadId,
                  projectId: projA,
                  worktreePath: null,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                  modelSelection: MODEL,
                } as never,
                modelSelection: MODEL,
              }),
            );
            assert.strictEqual(deniedZeroPolicy._tag, "Failure");

            // Bound read-only room threads keep active access but lock the sandbox read-only.
            const readOnlyRoom = (yield* rooms.createRoom({
              name: "Read Only Bound Room",
              projectId: projB,
              mountedFolders: [{ projectId: projB, access: "read-only" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;
            yield* members.instantiate({
              roomId: readOnlyRoom.id,
              templateId: tpl.templateId,
              displayName: "ReadOnlyMember",
            });
            const readOnlyThreadId = ThreadId.make("thread-readonly-bound");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-readonly-bound-create"),
              threadId: readOnlyThreadId,
              projectId: projB,
              title: "Read-only bound thread",
              modelSelection: MODEL,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) SELECT
                ${readOnlyRoom.id}, instance_id, ${projB}, 'mounted', 'active', ${readOnlyThreadId}, NULL,
                '2026-01-01T00:00:01.000Z'
              FROM room_member_instances WHERE room_id = ${readOnlyRoom.id} LIMIT 1
            `;
            const readOnlyAccess = yield* policyPort!.resolveThreadAccess(readOnlyThreadId);
            assert.strictEqual(readOnlyAccess.kind, "active_room_member");
            if (readOnlyAccess.kind === "active_room_member") {
              assert.strictEqual(readOnlyAccess.isScratchZeroFolder, false);
              assert.strictEqual(readOnlyAccess.allowedFolders.get(projB), "read-only");
              assert.isUndefined(readOnlyAccess.scratchDir);
            }
            const resolvedReadOnlyPolicy = yield* runtimePolicy.resolve({
              thread: {
                id: readOnlyThreadId,
                projectId: projB,
                worktreePath: null,
                runtimeMode: "approval-required",
                interactionMode: "default",
                modelSelection: MODEL,
              } as never,
              modelSelection: MODEL,
            });
            assert.notStrictEqual(resolvedReadOnlyPolicy.cwd, scratchDir);
            assert.deepStrictEqual(resolvedReadOnlyPolicy.sandboxPolicy, { type: "readOnly" });

            // 2. Bound single-project room access changes.
            const multiRoom = (yield* rooms.createRoom({
              name: "Bound Project Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-only" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "auto",
            })).room;
            assert.strictEqual(multiRoom.isZeroFolder, false);
            assert.strictEqual(multiRoom.mountedFolders?.length, 1);
            const updatedFolderRoom = (yield* rooms.setFolderAccess({
              roomId: multiRoom.id,
              projectId: projA,
              access: "read-write",
            })).room;
            assert.strictEqual(
              updatedFolderRoom.mountedFolders?.find((f) => f.projectId === projA)?.access,
              "read-write",
            );

            // 3. >205 canonical room_human_utterances must all be readable without truncation.
            for (let i = 1; i <= 205; i += 1) {
              yield* sql`
                INSERT INTO room_human_utterances (
                  room_id, utterance_number, message_id, author_name, text, event_sequence, created_at
                ) VALUES (
                  ${multiRoom.id}, ${i}, ${`human-msg-${i}`}, 'Owner', ${`utterance #${i}`}, ${i}, '2026-01-01T00:00:00.000Z'
                )
              `;
            }
            const multiTimeline = (yield* rooms.timeline({ roomId: multiRoom.id, limit: 300 }))
              .items;
            assert.strictEqual(multiTimeline.length, 205);
            const firstItem = multiTimeline[0];
            const lastItem = multiTimeline[204];
            assert.strictEqual(firstItem?.type, "message");
            assert.strictEqual(lastItem?.type, "message");
            if (firstItem?.type === "message") {
              assert.strictEqual(firstItem.text, "utterance #1");
            }
            if (lastItem?.type === "message") {
              assert.strictEqual(lastItem.text, "utterance #205");
            }

            // 4. Rename room & member: bumps metadataVersion only, NOT routeGeneration, and keeps historical author_json.
            const instMulti = yield* members.instantiate({
              roomId: multiRoom.id,
              templateId: tpl.templateId,
              displayName: "OriginalName",
            });
            const beforeRename = (yield* rooms.getRoom(multiRoom.id)).room;
            const routeGenBefore = beforeRename.routeGeneration ?? 0;
            const metaVerBefore = beforeRename.metadataVersion ?? 0;

            yield* members.updateInstance({
              roomId: multiRoom.id,
              instanceId: instMulti.instanceId,
              displayName: "RenamedMember",
            });
            const afterRename = (yield* rooms.getRoom(multiRoom.id)).room;
            assert.strictEqual(afterRename.routeGeneration, routeGenBefore);
            assert.isAbove(afterRename.metadataVersion ?? 0, metaVerBefore);

            // 5. Soft-deleting template blocks new instantiate & applyUpgrade while existing room remains healthy.
            yield* templates.update({
              commandId: CommandId.make("cmd-tpl-upd-2"),
              templateId: tpl.templateId,
              expectedHeadVersion: tpl.headVersion,
              spec: {
                persona: "updated v2 persona",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });
            yield* templates.remove({
              commandId: CommandId.make("cmd-tpl-soft-del"),
              templateId: tpl.templateId,
              mode: "soft",
            });

            const instAfterSoftDel = yield* members
              .instantiate({ roomId: multiRoom.id, templateId: tpl.templateId })
              .pipe(Effect.result);
            assert.strictEqual(instAfterSoftDel._tag, "Failure");

            const upgradeAfterSoftDel = yield* members
              .applyUpgrade({
                roomId: multiRoom.id,
                instanceId: instMulti.instanceId,
                expectedPinnedVersion: instMulti.pinnedVersion,
                resolutions: [],
              })
              .pipe(Effect.result);
            assert.strictEqual(upgradeAfterSoftDel._tag, "Failure");

            // Existing room still readable.
            const stillReadable = (yield* rooms.getRoom(multiRoom.id)).room;
            assert.strictEqual(stillReadable.name, "Bound Project Room");

            // 6. deleteRoom cleans F017 tables cleanly.
            yield* rooms.deleteRoom(zeroRoom1.id);
            const remainingZero = yield* sql<{ readonly cnt: number }>`
              SELECT COUNT(*) AS cnt FROM room_member_instances WHERE room_id = ${zeroRoom1.id}
            `;
            assert.strictEqual(remainingZero[0]?.cnt, 0);

            // Keep orchestrator referenced cleanly for type check.
            assert.isDefined(orchestrator);
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "negative auth matrix fails closed for bot_mcp and missing providers:manage, and RoomRuntimeModeReconciler clamps elevated room threads on startup",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-auth-reconcile-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const layer = makeHarnessLayer(work);

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;

            // 1. Negative auth matrix across all privileged rooms.* management actions.
            const privilegedRoomActions = Object.entries(ROOM_ACTIONS)
              .filter(
                ([action, def]) =>
                  action.startsWith("rooms.") &&
                  !def.allowBotCaller &&
                  (def.requiredScopes as ReadonlyArray<string>).includes(AuthProvidersManageScope),
              )
              .map(([action]) => action as keyof typeof ROOM_ACTIONS);
            assert.isAtLeast(privilegedRoomActions.length, 10);

            for (const action of privilegedRoomActions) {
              const noCaller = yield* authorizeRoomAction(action).pipe(Effect.result);
              assert.strictEqual(noCaller._tag, "Failure", `${action} must fail without caller`);

              const botCaller = yield* authorizeRoomAction(action).pipe(
                Effect.provideService(CurrentCaller, BOT_MCP_CALLER),
                Effect.result,
              );
              assert.strictEqual(botCaller._tag, "Failure", `${action} must fail for bot_mcp`);

              const missingScope = yield* authorizeRoomAction(action).pipe(
                Effect.provideService(CurrentCaller, READONLY_CALLER),
                Effect.result,
              );
              assert.strictEqual(
                missingScope._tag,
                "Failure",
                `${action} must fail without providers:manage`,
              );
            }

            // Direct RoomMemberService call under bot_mcp fails closed.
            const directBotCall = yield* members
              .removeInstance({
                roomId: "room-x" as never,
                instanceId: RoomMemberInstanceId.make("rmi:11111111-1111-4111-8111-111111111111"),
              })
              .pipe(Effect.provideService(CurrentCaller, BOT_MCP_CALLER), Effect.result);
            assert.strictEqual(directBotCall._tag, "Failure");

            // 2. RoomRuntimeModeReconciler clamps elevated room thread on startup.
            const projectId = ProjectId.make("proj-reconcile");
            yield* insertProjectRow(sql, projectId, "Repo Reconcile", repoA);

            const room = (yield* rooms
              .createRoom({
                name: "Strict Ceiling Room",
                projectId,
                mountedFolders: [{ projectId, access: "read-write" }],
                replyPolicy: "mentions",
                handoffLimit: 4,
                runtimeModeCeiling: "approval-required",
              })
              .pipe(Effect.provideService(CurrentCaller, OWNER_CALLER))).room;

            const tpl = yield* templates
              .create({
                commandId: CommandId.make("cmd-tpl-reconcile"),
                name: "ClampedBot",
                spec: {
                  persona: "clamped",
                  defaultModel: MODEL,
                  runtimeModeLimit: "full-access",
                  allowMcp: false,
                  skills: [],
                  seedNotes: [],
                },
              })
              .pipe(Effect.provideService(CurrentCaller, OWNER_CALLER));

            const inst = yield* members
              .instantiate({
                roomId: room.id,
                templateId: tpl.templateId,
              })
              .pipe(Effect.provideService(CurrentCaller, OWNER_CALLER));

            // Create thread BEFORE binding to room so it starts at full-access.
            const elevatedThreadId = ThreadId.make("thread-elevated-1");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-create-elevated"),
              threadId: elevatedThreadId,
              projectId,
              title: "Pre-existing elevated thread",
              modelSelection: MODEL,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${inst.instanceId}, ${projectId}, 'mounted', 'active', ${elevatedThreadId}, NULL, '2026-01-01T00:00:01.000Z'
              )
            `;

            // Reconciler must clamp it to approval-required.
            const reconciled = yield* reconcileRoomRuntimeModes();
            assert.strictEqual(reconciled.scanned, 1);
            assert.deepStrictEqual(reconciled.clamped, [elevatedThreadId]);

            const afterRec = yield* orchestrator.getThreadRecords(elevatedThreadId, []);
            assert.strictEqual(afterRec.thread.runtimeMode, "approval-required");

            // Orchestrator must now block re-elevating this bound room thread above ceiling.
            const elevateExit = yield* orchestrator
              .dispatch({
                type: "thread.runtime-mode.set",
                commandId: CommandId.make("cmd-re-elevate"),
                threadId: elevatedThreadId,
                runtimeMode: "full-access",
              })
              .pipe(Effect.result);
            assert.strictEqual(elevateExit._tag, "Failure");
          }).pipe(Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R2 hardening: cross-room note isolation, end-to-end 0-folder postHumanMessage scratchDir auto-creation, dangling symlink/loop fail-closed, deleteRoom tombstone preservation, createRoom commandId retry, and applyUpgrade(take_template) clamp",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r2-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const layer = makeHarnessLayer(work);

        try {
          // 1. Dangling symlink outside root & symlink loop must fail closed in isRealPathWithinRoot.
          const danglingLink = NodePath.join(repoA, "dangling-escape");
          NodeFS.symlinkSync("/etc/nonexistent-n9-r2-target", danglingLink);
          assert.isFalse(isRealPathWithinRoot(danglingLink, repoA));

          const loopA = NodePath.join(repoA, "loop-a");
          const loopB = NodePath.join(repoA, "loop-b");
          NodeFS.symlinkSync(loopB, loopA);
          NodeFS.symlinkSync(loopA, loopB);
          assert.isFalse(isRealPathWithinRoot(loopA, repoA));

          // 0-folder boundProjectId mismatch must be denied.
          const scratchMismatch = evaluateRoomThreadAccessPolicy({
            access: {
              kind: "active_room_member",
              roomId: "room:z" as never,
              instanceId: RoomMemberInstanceId.make("rmi:11111111-1111-4111-8111-111111111111"),
              effectiveRuntimeModeCeiling: "approval-required",
              hostThreadRuntimeMode: "approval-required",
              allowedFolders: new Map(),
              isScratchZeroFolder: true,
              boundProjectId: ProjectId.make("proj-scratch-root"),
              scratchDir: NodePath.join(work, "managed-scratch", "t1"),
              allowMcp: false,
            },
            threadId: ThreadId.make("thread:z"),
            projectId: ProjectId.make("proj-other"),
            managedMaxRuntimeMode: undefined,
            managedOrganization: undefined,
          });
          assert.strictEqual(scratchMismatch.kind, "denied");

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const policyPort = yield* ThreadAccessPolicyPort;

            const projA = ProjectId.make("proj-r2-a");
            const projScratch = ProjectId.make("proj-scratch-root");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);
            yield* insertProjectRow(
              sql,
              projScratch,
              "Scratch",
              NodePath.join(work, "managed-scratch"),
            );

            // 2. Non-zero-folder rooms.create commandId retry must succeed idempotently (no conflict).
            const created1 = (yield* rooms.createRoom({
              commandId: CommandId.make("cmd-r2-mounted-create"),
              name: "Mounted Idempotent Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;
            const createdRetry = (yield* rooms.createRoom({
              commandId: CommandId.make("cmd-r2-mounted-create"),
              name: "Mounted Idempotent Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;
            assert.strictEqual(createdRetry.id, created1.id);

            // 3. rooms.summon without providers:manage must fail with forbidden.
            const summonDenied = yield* rooms
              .summon({ threadId: created1.hostThreadId, text: "@Helper hi" })
              .pipe(Effect.provideService(CurrentCaller, READONLY_CALLER), Effect.result);
            assert.strictEqual(summonDenied._tag, "Failure");
            if (summonDenied._tag === "Failure") {
              assert.strictEqual(summonDenied.failure.code, "forbidden");
            }

            // 4. Cross-room note isolation: same template in Room A and Room B must never mix notes.
            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r2-tpl"),
              name: "SharedBot",
              spec: {
                persona: "v1 persona",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });
            const zeroRoom = (yield* rooms.createRoom({
              name: "Second E2E Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "all",
              handoffLimit: 4,
            })).room;
            const instA = yield* members.instantiate({
              roomId: created1.id,
              templateId: tpl.templateId,
            });
            const instB = yield* members.instantiate({
              roomId: zeroRoom.id,
              templateId: tpl.templateId,
            });
            yield* members.addNote({
              roomId: created1.id,
              instanceId: instA.instanceId,
              text: "secret-only-in-room-A",
            });
            yield* members.addNote({
              roomId: zeroRoom.id,
              instanceId: instB.instanceId,
              text: "secret-only-in-room-B",
            });
            const notesA = yield* readInstanceNotes({
              roomId: created1.id,
              instanceId: instA.instanceId,
            });
            const notesB = yield* readInstanceNotes({
              roomId: zeroRoom.id,
              instanceId: instB.instanceId,
            });
            assert.deepStrictEqual(
              notesA.map((n) => n.text),
              ["secret-only-in-room-A"],
            );
            assert.deepStrictEqual(
              notesB.map((n) => n.text),
              ["secret-only-in-room-B"],
            );

            // 5. End-to-end bound room: instantiateMember -> postHumanMessage creates a mounted
            // member thread inside the room's project (never a scratch thread).
            const posted = yield* rooms.postHumanMessage({
              roomId: zeroRoom.id,
              text: "Hello project bot",
            });
            assert.strictEqual(posted.recipients.length, 1);
            const memberThreadRows = yield* sql<{
              readonly thread_id: string;
              readonly project_id: string;
              readonly binding_kind: string;
              readonly scratch_dir: string | null;
            }>`
              SELECT thread_id, project_id, binding_kind, scratch_dir
              FROM room_instance_threads
              WHERE room_id = ${zeroRoom.id} AND instance_id = ${instB.instanceId}
            `;
            assert.strictEqual(memberThreadRows.length, 1);
            assert.strictEqual(memberThreadRows[0]?.binding_kind, "mounted");
            assert.isNull(memberThreadRows[0]?.scratch_dir);
            assert.strictEqual(memberThreadRows[0]?.project_id, projA);
            const autoThreadId = ThreadId.make(memberThreadRows[0]!.thread_id);

            // 6. deleteRoom must preserve tombstoned thread access (never promote to unmanaged!).
            yield* rooms.deleteRoom(zeroRoom.id);
            const accessAfterDelete = yield* policyPort!.resolveThreadAccess(autoThreadId);
            assert.strictEqual(accessAfterDelete.kind, "tombstoned");

            // 7. applyUpgrade(take_template) narrowing runtimeModeLimit must clamp active thread.
            const upgradeThreadId = ThreadId.make("thread-r2-upgrade-clamp");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-r2-upg-thread"),
              threadId: upgradeThreadId,
              projectId: projA,
              title: "Upgrade clamp thread",
              modelSelection: MODEL,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${created1.id}, ${instA.instanceId}, ${projA}, 'mounted', 'active', ${upgradeThreadId}, NULL, '2026-01-01T00:00:01.000Z'
              )
            `;
            yield* members.updateInstance({
              roomId: created1.id,
              instanceId: instA.instanceId,
              overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
            });
            yield* templates.update({
              commandId: CommandId.make("cmd-r2-tpl-v2"),
              templateId: tpl.templateId,
              expectedHeadVersion: tpl.headVersion,
              spec: {
                persona: "v2 strict persona",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });
            yield* members.applyUpgrade({
              commandId: CommandId.make("cmd-r2-apply-upg"),
              roomId: created1.id,
              instanceId: instA.instanceId,
              expectedPinnedVersion: instA.pinnedVersion,
              resolutions: [{ field: "runtimeModeLimit", choice: "take_template" }],
            });
            const clampedRecord = yield* orchestrator.getThreadRecords(upgradeThreadId, []);
            assert.strictEqual(clampedRecord.thread.runtimeMode, "approval-required");

            // 8. Archived room rejects writes; removed instance rejects note updates.
            yield* rooms.archive(created1.id);
            const noteOnArchived = yield* members
              .addNote({
                roomId: created1.id,
                instanceId: instA.instanceId,
                text: "blocked on archived",
              })
              .pipe(Effect.result);
            assert.strictEqual(noteOnArchived._tag, "Failure");
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R3 regression 1: updateInstance narrowing folderAccess to read-only stops/clamps a bound thread and refuses excluding the bound project",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r3-narrow-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const dispatchedCommands: Array<{
          readonly type: string;
          readonly threadId?: ThreadId;
          readonly runtimeMode?: string;
          readonly stopDelegatedTasks?: boolean;
        }> = [];
        const layer = makeHarnessLayer(work, {
          onOrchestratorDispatch: (cmd) =>
            Effect.sync(() => {
              dispatchedCommands.push({
                type: cmd.type,
                ...(cmd.threadId !== undefined ? { threadId: cmd.threadId } : {}),
                ...(cmd.runtimeMode !== undefined ? { runtimeMode: cmd.runtimeMode } : {}),
                ...(cmd.stopDelegatedTasks !== undefined
                  ? { stopDelegatedTasks: cmd.stopDelegatedTasks }
                  : {}),
              });
            }),
        });

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;

            const projA = ProjectId.make("proj-r3-narrow-a");
            const projScratch = ProjectId.make("proj-scratch-root");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);
            yield* insertProjectRow(
              sql,
              projScratch,
              "Scratch",
              NodePath.join(work, "managed-scratch"),
            );

            const room = (yield* rooms.createRoom({
              name: "Narrowing Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r3-tpl-narrow"),
              name: "NarrowBot",
              spec: {
                persona: "narrow test",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            const inst = yield* members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
              folderAccess: { kind: "all_mounted" },
            });

            const mountedThreadId = ThreadId.make("thread-r3-mounted-1");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-r3-create-mounted"),
              threadId: mountedThreadId,
              projectId: projA,
              title: "Mounted full-access thread",
              modelSelection: MODEL,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${mountedThreadId}, NULL, '2026-01-01T00:00:01.000Z'
              )
            `;
            yield* sql`
              UPDATE room_member_instances
              SET current_thread_id = ${mountedThreadId}
              WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId}
            `;

            // Step 1: Narrow all_mounted -> subset read-only: must stop in-flight turn BEFORE clamping to approval-required.
            dispatchedCommands.length = 0;
            yield* members.updateInstance({
              roomId: room.id,
              instanceId: inst.instanceId,
              folderAccess: {
                kind: "subset",
                folders: [{ projectId: projA, access: "read-only" }],
              },
            });
            const clampIdx = dispatchedCommands.findIndex(
              (c) =>
                c.type === "thread.runtime-mode.set" &&
                c.threadId === mountedThreadId &&
                c.runtimeMode === "approval-required",
            );
            const stopFences = yield* sql<{ readonly effect_id: string }>`
              SELECT effect_id FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${mountedThreadId} AND effect_type = 'thread.stop'
            `;
            assert.isAtLeast(
              stopFences.length,
              1,
              "read-only narrowing must persist a thread.stop fence",
            );
            assert.isTrue(clampIdx >= 0, "read-only narrowing must clamp thread.runtime-mode");
            const clampedRecord = yield* orchestrator.getThreadRecords(mountedThreadId, []);
            assert.strictEqual(clampedRecord.thread.runtimeMode, "approval-required");

            // Step 2: Narrow read-only -> none: excluding the bound project is refused,
            // so the mounted thread stays active and no scratch thread is ever allocated.
            dispatchedCommands.length = 0;
            const noneRefused = yield* members
              .updateInstance({
                roomId: room.id,
                instanceId: inst.instanceId,
                folderAccess: { kind: "none" },
              })
              .pipe(Effect.flip);
            assert.strictEqual(noneRefused.code, "invalid_request");
            assert.include(noneRefused.message, "must keep the room's project");
            assert.strictEqual(
              (yield* members.getInstance(room.id, inst.instanceId)).currentThreadId,
              mountedThreadId,
            );
            const bindingAfterNone = yield* sql<{ readonly binding_status: string }>`
              SELECT binding_status FROM room_instance_threads
              WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId} AND thread_id = ${mountedThreadId}
            `;
            assert.strictEqual(bindingAfterNone[0]?.binding_status, "active");
            assert.lengthOf(dispatchedCommands, 0);

            // Step 3: Speaking again still uses the bound project's mounted thread.
            const posted = yield* rooms.postHumanMessage({
              roomId: room.id,
              text: "@NarrowBot speak after refused none",
            });
            assert.strictEqual(posted.recipients.length, 1);
            const activeThreads = yield* sql<{
              readonly thread_id: string;
              readonly binding_kind: string;
              readonly scratch_dir: string | null;
            }>`
              SELECT thread_id, binding_kind, scratch_dir
              FROM room_instance_threads
              WHERE room_id = ${room.id}
                AND instance_id = ${inst.instanceId}
                AND binding_status = 'active'
            `;
            assert.strictEqual(activeThreads.length, 1);
            assert.strictEqual(activeThreads[0]?.binding_kind, "mounted");
            assert.isNull(activeThreads[0]?.scratch_dir);
            assert.strictEqual(activeThreads[0]?.thread_id, mountedThreadId);
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R3 regression 2: dispatchEntry rolls back reservation and preserves current_thread_id + prior binding on thread.create failure, then succeeds on retry; addMember pre-reserves before thread.create",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r3-rollback-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        let failNextThreadCreate = false;
        let seenThreadCreateAccessKind: string | null = null;
        let policyPortRef: ThreadAccessPolicyPortShape | undefined;
        const layer = makeHarnessLayer(work, {
          onThreadDispatch: (cmd) =>
            Effect.gen(function* () {
              if (cmd.type !== "thread.create") return;
              if (policyPortRef !== undefined && cmd.threadId !== undefined) {
                const resolved = yield* policyPortRef.resolveThreadAccess(cmd.threadId);
                seenThreadCreateAccessKind = resolved.kind;
              }
              if (failNextThreadCreate) {
                failNextThreadCreate = false;
                return yield* new RoomError({
                  code: "internal",
                  message: "simulated thread.create failure",
                });
              }
            }),
        });

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            policyPortRef = yield* ThreadAccessPolicyPort;

            const projA = ProjectId.make("proj-r3-rb-a");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);

            const room = (yield* rooms.createRoom({
              name: "Rollback Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r3-tpl-rb"),
              name: "RetryBot",
              spec: {
                persona: "retry bot",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            // Case A: Initial dispatchEntry thread.create failure rolls back reservation and keeps current_thread_id NULL.
            const inst = yield* members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
            });
            failNextThreadCreate = true;
            yield* rooms.postHumanMessage({
              roomId: room.id,
              text: "@RetryBot first attempt",
            });
            assert.isFalse(failNextThreadCreate, "Case A must have attempted thread.create");
            const rowsAfterFirstFail = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_instance_threads
              WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId}
            `;
            assert.strictEqual(rowsAfterFirstFail.length, 0);
            const instAfterFirstFail = yield* members.getInstance(room.id, inst.instanceId);
            assert.isNull(instAfterFirstFail.currentThreadId);

            // Retry succeeds via resume (drains the still-pending entry) and creates the real thread.
            yield* rooms.resume(room.id);
            const instAfterRetry = yield* members.getInstance(room.id, inst.instanceId);
            assert.isNotNull(instAfterRetry.currentThreadId);
            const createdRecord = yield* orchestrator.getThreadRecords(
              instAfterRetry.currentThreadId!,
              [],
            );
            assert.strictEqual(createdRecord.thread.projectId, projA);

            // Case B: Replacement thread.create failure restores the prior binding row and preserves current_thread_id.
            const instReplace = yield* members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
              displayName: "ReplaceBot",
            });
            const priorThreadId = ThreadId.make("thread-r3-prior-replace");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-r3-create-prior"),
              threadId: priorThreadId,
              projectId: projA,
              title: "Prior bound thread",
              modelSelection: MODEL,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            // Soft-delete the old thread so placeDelivery creates a replacement thread on the same PK.
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("cmd-r3-soft-del-prior"),
              threadId: priorThreadId,
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${instReplace.instanceId}, ${projA}, 'mounted', 'active', ${priorThreadId}, NULL, '2026-01-01T00:00:00.000Z'
              )
            `;
            yield* sql`
              UPDATE room_member_instances
              SET current_thread_id = ${priorThreadId}
              WHERE room_id = ${room.id} AND instance_id = ${instReplace.instanceId}
            `;
            const priorBindingBefore = yield* sql<{
              readonly thread_id: string;
              readonly created_at: string;
            }>`
              SELECT thread_id, created_at FROM room_instance_threads
              WHERE room_id = ${room.id} AND instance_id = ${instReplace.instanceId} AND project_id = ${projA}
            `;
            failNextThreadCreate = true;
            yield* rooms.postHumanMessage({
              roomId: room.id,
              text: "@ReplaceBot replace after delete",
            });
            assert.isFalse(
              failNextThreadCreate,
              "Case B must have attempted replacement thread.create",
            );
            const priorBindingAfterFail = yield* sql<{
              readonly thread_id: string;
              readonly created_at: string;
            }>`
              SELECT thread_id, created_at FROM room_instance_threads
              WHERE room_id = ${room.id} AND instance_id = ${instReplace.instanceId} AND project_id = ${projA}
            `;
            assert.deepStrictEqual(priorBindingAfterFail, priorBindingBefore);
            const instAfterReplaceFail = yield* members.getInstance(
              room.id,
              instReplace.instanceId,
            );
            assert.strictEqual(instAfterReplaceFail.currentThreadId, priorThreadId);

            // Retry replacement succeeds and switches current_thread_id to the new thread.
            yield* rooms.resume(room.id);
            const instAfterReplaceRetry = yield* members.getInstance(
              room.id,
              instReplace.instanceId,
            );
            assert.isNotNull(instAfterReplaceRetry.currentThreadId);
            assert.notStrictEqual(instAfterReplaceRetry.currentThreadId, priorThreadId);

            // Case C: addMember pre-reserves room_member_instances + room_instance_threads BEFORE thread.create
            // so RoomAccessPolicy resolves active_room_member during thread.create, and rolls back on failure.
            const tpl2 = yield* templates.create({
              commandId: CommandId.make("cmd-r3-tpl-addmember"),
              name: "PreReserveBot",
              spec: {
                persona: "pre-reserve",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });
            seenThreadCreateAccessKind = null;
            failNextThreadCreate = true;
            const addFailed = yield* rooms
              .addMember({ roomId: room.id, botId: tpl2.templateId as never })
              .pipe(Effect.result);
            assert.strictEqual(addFailed._tag, "Failure");
            assert.strictEqual(seenThreadCreateAccessKind, "active_room_member");
            const leftoverInstances = yield* sql<{ readonly instance_id: string }>`
              SELECT instance_id FROM room_member_instances
              WHERE room_id = ${room.id} AND template_id = ${tpl2.templateId}
            `;
            assert.strictEqual(leftoverInstances.length, 0);
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R3 regression 3: deleteRoom tombstones block addMember resurrection, host_thread_id=NULL room enforces runtimeModeCeiling, and removeMember isolates same-template multi-instance pending entries",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r3-tomb-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const layer = makeHarnessLayer(work);

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;

            const projA = ProjectId.make("proj-r3-tomb-a");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r3-tpl-tomb"),
              name: "TombBot",
              spec: {
                persona: "tomb",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            // 1. deleteRoom tombstones block re-binding old member thread in addMember and createRoom.
            const doomedRoom = (yield* rooms.createRoom({
              name: "Doomed Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;
            const addedSummary = yield* rooms.addMember({
              roomId: doomedRoom.id,
              botId: tpl.templateId as never,
            });
            const doomedThreadId = addedSummary.members.find((m) => m.kind === "bot")!.threadId;
            yield* rooms.deleteRoom(doomedRoom.id);

            const freshRoom = (yield* rooms.createRoom({
              name: "Fresh Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;
            const resurrectAdd = yield* rooms
              .addMember({
                roomId: freshRoom.id,
                botId: tpl.templateId as never,
                threadId: doomedThreadId,
              })
              .pipe(Effect.result);
            assert.strictEqual(resurrectAdd._tag, "Failure");
            if (resurrectAdd._tag === "Failure") {
              assert.strictEqual(resurrectAdd.failure.code, "conflict");
            }

            const resurrectHost = yield* rooms
              .createRoom({
                name: "Hijack Host Room",
                projectId: projA,
                hostThreadId: doomedThreadId,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.result);
            assert.strictEqual(resurrectHost._tag, "Failure");
            if (resurrectHost._tag === "Failure") {
              assert.strictEqual(resurrectHost.failure.code, "conflict");
            }

            // 2. Mounted room with host_thread_id IS NULL still enforces runtimeModeCeiling on addMember(input.threadId).
            const nullHostRoom = (yield* rooms.createRoom({
              name: "Migrated Null Host Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;
            yield* sql`UPDATE rooms SET host_thread_id = NULL WHERE room_id = ${nullHostRoom.id}`;

            const elevatedThread = ThreadId.make("thread-r3-elevated-ext");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-r3-elevated-ext"),
              threadId: elevatedThread,
              projectId: projA,
              title: "Elevated External Thread",
              modelSelection: MODEL,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const ceilingRejected = yield* rooms
              .addMember({
                roomId: nullHostRoom.id,
                botId: tpl.templateId as never,
                threadId: elevatedThread,
              })
              .pipe(Effect.result);
            assert.strictEqual(ceilingRejected._tag, "Failure");
            if (ceilingRejected._tag === "Failure") {
              assert.strictEqual(ceilingRejected.failure.code, "mode_ceiling");
            }

            // 3. Same-template dual instances: removing instance A preserves instance B's pending entries.
            const multiRoom = (yield* rooms.createRoom({
              name: "Dual Instance Pending Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;
            const instA = yield* members.instantiate({
              roomId: multiRoom.id,
              templateId: tpl.templateId,
              displayName: "Twin A",
            });
            const instB = yield* members.instantiate({
              roomId: multiRoom.id,
              templateId: tpl.templateId,
              displayName: "Twin B",
            });
            const targetTpl = yield* templates.create({
              commandId: CommandId.make("cmd-r3-tpl-target"),
              name: "TargetBot",
              spec: {
                persona: "target",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });
            const instTarget = yield* members.instantiate({
              roomId: multiRoom.id,
              templateId: targetTpl.templateId,
            });
            const seededPending = [
              {
                deliveryId: "del-from-A",
                sequence: 1,
                sourceKey: "ask:1",
                sourceMessageId: "msg-a",
                targetMemberId: instTarget.instanceId,
                senderMemberId: instA.instanceId,
                kind: "ask",
                text: "Question from A",
                author: {
                  kind: "bot",
                  botId: tpl.templateId,
                  instanceId: instA.instanceId,
                  templateId: tpl.templateId,
                  name: "Twin A",
                },
                runtimeModeCeiling: null,
                status: "proposal",
                epoch: 0,
                createdAt: "2026-01-01T00:00:01.000Z",
              },
              {
                deliveryId: "del-from-B",
                sequence: 2,
                sourceKey: "ask:2",
                sourceMessageId: "msg-b",
                targetMemberId: instTarget.instanceId,
                kind: "ask",
                text: "Question from B",
                author: {
                  kind: "bot",
                  botId: tpl.templateId,
                  instanceId: instB.instanceId,
                  templateId: tpl.templateId,
                  name: "Twin B",
                },
                runtimeModeCeiling: null,
                status: "proposal",
                epoch: 0,
                createdAt: "2026-01-01T00:00:02.000Z",
              },
            ];
            yield* sql`
              UPDATE room_route_state
              SET pending_json = ${JSON.stringify(seededPending)}
              WHERE room_id = ${multiRoom.id}
            `;

            yield* rooms.removeMember({
              roomId: multiRoom.id,
              memberId: instA.instanceId as never,
            });

            const afterRemoval = yield* rooms.getRoom(multiRoom.id);
            assert.deepStrictEqual(
              afterRemoval.state.pending.map((entry) => entry.deliveryId),
              ["del-from-B"],
            );
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R4 regression F1: Fiber.interrupt during thread.create rolls back reserved room_instance_threads and room_member_instances in both dispatchEntry and addMember",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r4-f1-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        let hangSignal: Deferred.Deferred<void> | null = null;
        const layer = makeHarnessLayer(work, {
          onThreadDispatch: (cmd) =>
            Effect.gen(function* () {
              if (cmd.type !== "thread.create" || hangSignal === null) return;
              const signal = hangSignal;
              hangSignal = null;
              yield* Deferred.succeed(signal, undefined);
              return yield* Effect.never;
            }),
        });

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;

            const projA = ProjectId.make("proj-r4-f1-a");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);

            const room = (yield* rooms.createRoom({
              name: "Interrupt Rollback Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "full-access",
            })).room;

            const tplDispatch = yield* templates.create({
              commandId: CommandId.make("cmd-r4-f1-tpl-dispatch"),
              name: "InterruptDispatchBot",
              spec: {
                persona: "interrupt dispatch test",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            // Case 1: Fiber.interrupt during dispatchEntry's thread.create must roll back the reservation.
            const inst = yield* members.instantiate({
              roomId: room.id,
              templateId: tplDispatch.templateId,
            });
            const dispatchEntered = yield* Deferred.make<void>();
            hangSignal = dispatchEntered;
            const dispatchFiber = yield* rooms
              .postHumanMessage({
                roomId: room.id,
                text: "@InterruptDispatchBot trigger interrupted thread.create",
              })
              .pipe(Effect.forkChild);
            yield* Deferred.await(dispatchEntered);
            yield* Fiber.interrupt(dispatchFiber);

            const dispatchLeftovers = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_instance_threads
              WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId}
            `;
            assert.strictEqual(
              dispatchLeftovers.length,
              0,
              "dispatchEntry interrupt must roll back reserved room_instance_threads row",
            );
            const instAfterInterrupt = yield* members.getInstance(room.id, inst.instanceId);
            assert.isNull(instAfterInterrupt.currentThreadId);

            // Case 2: Fiber.interrupt during addMember's thread.create must roll back both
            // room_instance_threads and room_member_instances.
            const tplAdd = yield* templates.create({
              commandId: CommandId.make("cmd-r4-f1-tpl-add"),
              name: "InterruptAddBot",
              spec: {
                persona: "interrupt addMember test",
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });
            const addEntered = yield* Deferred.make<void>();
            hangSignal = addEntered;
            const addFiber = yield* rooms
              .addMember({ roomId: room.id, botId: tplAdd.templateId as never })
              .pipe(Effect.forkChild);
            yield* Deferred.await(addEntered);
            yield* Fiber.interrupt(addFiber);

            const addLeftoverInstances = yield* sql<{ readonly instance_id: string }>`
              SELECT instance_id FROM room_member_instances
              WHERE room_id = ${room.id} AND template_id = ${tplAdd.templateId}
            `;
            assert.strictEqual(
              addLeftoverInstances.length,
              0,
              "addMember interrupt must roll back reserved room_member_instances row",
            );
            const addLeftoverThreads = yield* sql<{ readonly thread_id: string }>`
              SELECT rit.thread_id
              FROM room_instance_threads rit
              LEFT JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
              WHERE rit.room_id = ${room.id} AND rmi.instance_id IS NULL
            `;
            assert.strictEqual(
              addLeftoverThreads.length,
              0,
              "addMember interrupt must leave no orphaned room_instance_threads row",
            );
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R4 regression F2: excluding the bound project is refused, narrowing and widening keep T1, and addMember/createRoom reject T1",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r4-f2-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const layer = makeHarnessLayer(work);

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const policyPort = yield* ThreadAccessPolicyPort;

            const projA = ProjectId.make("proj-r4-f2-a");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);

            const room = (yield* rooms.createRoom({
              name: "Narrow Widen Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r4-f2-tpl"),
              name: "CycleBot",
              spec: {
                persona: "narrow widen test",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            const inst = yield* members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
              folderAccess: { kind: "all_mounted" },
            });

            // 1. First delivery generates T1 on projA.
            yield* rooms.postHumanMessage({
              roomId: room.id,
              text: "@CycleBot first delivery to create T1",
            });
            const afterFirst = yield* members.getInstance(room.id, inst.instanceId);
            const threadT1 = afterFirst.currentThreadId;
            assert.isNotNull(threadT1);

            // 2. Narrow folderAccess to none -> refused because it excludes the bound project.
            const noneRefused = yield* members
              .updateInstance({
                roomId: room.id,
                instanceId: inst.instanceId,
                folderAccess: { kind: "none" },
              })
              .pipe(Effect.flip);
            assert.strictEqual(noneRefused.code, "invalid_request");

            // 3. Narrow to read-only and widen back to all_mounted -> T1 stays active and reusable.
            yield* members.updateInstance({
              roomId: room.id,
              instanceId: inst.instanceId,
              folderAccess: {
                kind: "subset",
                folders: [{ projectId: projA, access: "read-only" }],
              },
            });
            yield* members.updateInstance({
              roomId: room.id,
              instanceId: inst.instanceId,
              folderAccess: { kind: "all_mounted" },
            });

            // 4. Deliver again -> reuses T1 instead of detaching it or allocating scratch.
            yield* rooms.postHumanMessage({
              roomId: room.id,
              text: "@CycleBot second delivery reuses T1",
            });
            const afterSecond = yield* members.getInstance(room.id, inst.instanceId);
            assert.strictEqual(afterSecond.currentThreadId, threadT1);

            // 5. T1 remains an active room member thread, never tombstoned by folder narrowing.
            assert.isDefined(policyPort);
            const accessT1 = yield* policyPort!.resolveThreadAccess(threadT1!);
            assert.strictEqual(accessT1.kind, "active_room_member");

            // 6. Re-binding T1 via addMember or createRoom must be rejected with conflict.
            const otherRoom = (yield* rooms.createRoom({
              name: "Rebind Attempt Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;
            const rebindAdd = yield* rooms
              .addMember({
                roomId: otherRoom.id,
                botId: tpl.templateId as never,
                threadId: threadT1!,
              })
              .pipe(Effect.result);
            assert.strictEqual(rebindAdd._tag, "Failure");
            if (rebindAdd._tag === "Failure") {
              assert.strictEqual(rebindAdd.failure.code, "conflict");
            }
            const rebindHost = yield* rooms
              .createRoom({
                name: "Hijack Host With T1",
                projectId: projA,
                hostThreadId: threadT1!,
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.result);
            assert.strictEqual(rebindHost._tag, "Failure");
            if (rebindHost._tag === "Failure") {
              assert.strictEqual(rebindHost.failure.code, "conflict");
            }
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R4 regression F3: downgrading read-write -> read-only stops approval-required threads in both setFolderAccess and updateInstance",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r4-f3-"));
        const repoA = NodePath.join(work, "repo-a");
        const repoB = NodePath.join(work, "repo-b");
        NodeFS.mkdirSync(repoA, { recursive: true });
        NodeFS.mkdirSync(repoB, { recursive: true });
        const dispatchedCommands: Array<{
          readonly type: string;
          readonly threadId?: ThreadId;
          readonly runtimeMode?: string;
          readonly stopDelegatedTasks?: boolean;
        }> = [];
        const layer = makeHarnessLayer(work, {
          onOrchestratorDispatch: (cmd) =>
            Effect.sync(() => {
              dispatchedCommands.push(cmd);
            }),
        });

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;

            const projA = ProjectId.make("proj-r4-f3-a");
            const projB = ProjectId.make("proj-r4-f3-b");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);
            yield* insertProjectRow(sql, projB, "Repo B", repoB);

            const room = (yield* rooms.createRoom({
              name: "Approval Required Downgrade Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r4-f3-tpl"),
              name: "ClampBot",
              spec: {
                persona: "approval-required clamp test",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            const inst = yield* members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
              folderAccess: { kind: "all_mounted" },
            });

            // Bind active approval-required threads on projA and projB.
            const threadA = ThreadId.make("thread-r4-f3-a");
            const threadB = ThreadId.make("thread-r4-f3-b");
            for (const [tid, pid] of [
              [threadA, projA],
              [threadB, projB],
            ] as const) {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`cmd-r4-f3-create-${tid}`),
                threadId: tid,
                projectId: pid,
                title: `Approval-required thread ${tid}`,
                modelSelection: MODEL,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
              });
              yield* sql`
                INSERT INTO room_instance_threads (
                  room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
                ) VALUES (
                  ${room.id}, ${inst.instanceId}, ${pid}, 'mounted', 'active', ${tid}, NULL, '2026-01-01T00:00:01.000Z'
                )
              `;
            }

            const stopFencesFor = (threadId: ThreadId) =>
              sql<{ readonly payload_json: string }>`
                SELECT payload_json FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId} AND effect_type = 'thread.stop'
              `;

            // Path A: rooms.setFolderAccess(projA -> read-only) must fence threadA even though
            // threadA is already in "approval-required".
            dispatchedCommands.length = 0;
            yield* rooms.setFolderAccess({
              roomId: room.id,
              projectId: projA,
              access: "read-only",
            });
            assert.isTrue(
              (yield* stopFencesFor(threadA)).some(
                (row) =>
                  (JSON.parse(row.payload_json) as { readonly type?: string }).type ===
                  "thread.stop",
              ),
              "setFolderAccess(read-only) must persist a fenced stop for the affected thread",
            );

            // Path B: members.updateInstance narrowing projB from read-write -> read-only must fence
            // threadB even though threadB is already in "approval-required".
            dispatchedCommands.length = 0;
            yield* members.updateInstance({
              roomId: room.id,
              instanceId: inst.instanceId,
              folderAccess: {
                kind: "subset",
                folders: [
                  { projectId: projA, access: "read-only" },
                  { projectId: projB, access: "read-only" },
                ],
              },
            });
            assert.isTrue(
              (yield* stopFencesFor(threadB)).some(
                (row) =>
                  (JSON.parse(row.payload_json) as { readonly type?: string }).type ===
                  "thread.stop",
              ),
              "updateInstance(read-only) must persist a fenced stop for the narrowed thread",
            );
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R5 regression P1 (dispatchEntry): post-create interruption restores prior binding without rewriting current_thread_id, tombstones & deletes new thread, and blocks rebind",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r5-dispatch-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const dispatchedCommands: Array<{
          readonly type: string;
          readonly threadId?: ThreadId;
        }> = [];
        let postCreateHang: Deferred.Deferred<ThreadId> | null = null;
        const layer = makeHarnessLayer(work, {
          onOrchestratorDispatch: (cmd) =>
            Effect.sync(() => {
              dispatchedCommands.push(cmd);
            }),
          afterThreadDispatch: (cmd) =>
            Effect.gen(function* () {
              if (cmd.type !== "thread.create" || postCreateHang === null) return;
              const signal = postCreateHang;
              postCreateHang = null;
              yield* Deferred.succeed(signal, cmd.threadId!);
              return yield* Effect.never;
            }),
        });

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const members = yield* RoomMemberService.RoomMemberService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const policyPort = yield* ThreadAccessPolicyPort;
            assert.isDefined(policyPort);

            const projA = ProjectId.make("proj-r5-dispatch-a");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);

            const room = (yield* rooms.createRoom({
              name: "R5 Post-Create Dispatch Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;
            const otherRoom = (yield* rooms.createRoom({
              name: "R5 Rebind Target Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;

            const tpl = yield* templates.create({
              commandId: CommandId.make("cmd-r5-dispatch-tpl"),
              name: "PostCreateDispatchBot",
              spec: {
                persona: "post-create dispatch rollback test",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            const inst = yield* members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
              folderAccess: { kind: "all_mounted" },
            });

            // Establish a prior binding row on projA, then soft-delete the prior thread in
            // orchestrator (without tombstoning it) so the next delivery allocates a new thread
            // while overwriting an existing non-tombstoned prior binding row.
            const priorThreadId = ThreadId.make("thread-r5-dispatch-prior");
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("cmd-r5-create-prior"),
              threadId: priorThreadId,
              projectId: projA,
              title: "R5 prior thread",
              modelSelection: MODEL,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${priorThreadId}, NULL, '2026-01-01T00:00:01.000Z'
              )
            `;
            yield* sql`
              UPDATE room_member_instances
              SET current_thread_id = ${priorThreadId}
              WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId}
            `;
            yield* orchestrator.dispatch({
              type: "thread.delete",
              commandId: CommandId.make("cmd-r5-soft-delete-prior"),
              threadId: priorThreadId,
            });

            dispatchedCommands.length = 0;
            const committedCreate = yield* Deferred.make<ThreadId>();
            postCreateHang = committedCreate;
            const dispatchFiber = yield* rooms
              .postHumanMessage({
                roomId: room.id,
                text: "@PostCreateDispatchBot trigger post-create interrupt",
              })
              .pipe(Effect.forkChild);

            const createdThreadId = yield* Deferred.await(committedCreate);
            assert.notStrictEqual(createdThreadId, priorThreadId);
            const committedRecord = yield* orchestrator.getThreadRecords(createdThreadId, []);
            assert.isNotNull(committedRecord.thread);
            assert.isNull(committedRecord.thread?.deletedAt);

            yield* Fiber.interrupt(dispatchFiber);

            // Prior binding row is restored and current_thread_id is untouched.
            const bindingRows = yield* sql<{
              readonly thread_id: string;
              readonly binding_status: string;
            }>`
              SELECT thread_id, binding_status
              FROM room_instance_threads
              WHERE room_id = ${room.id}
                AND instance_id = ${inst.instanceId}
                AND project_id = ${projA}
            `;
            assert.strictEqual(bindingRows.length, 1);
            assert.strictEqual(bindingRows[0]?.thread_id, priorThreadId);
            assert.strictEqual(bindingRows[0]?.binding_status, "active");
            const instAfterRollback = yield* members.getInstance(room.id, inst.instanceId);
            assert.strictEqual(instAfterRollback.currentThreadId, priorThreadId);

            // Restored prior thread was NOT tombstoned; newly created thread WAS deleted & tombstoned.
            const priorTombstone = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${priorThreadId!}
            `;
            assert.strictEqual(priorTombstone.length, 0);

            assert.isTrue(
              dispatchedCommands.some(
                (c) => c.type === "thread.delete" && c.threadId === createdThreadId,
              ),
              "dispatchEntry post-create rollback must dispatch thread.delete for targetThreadId",
            );
            const afterRollbackRecord = yield* orchestrator.getThreadRecords(createdThreadId, []);
            assert.isNotNull(afterRollbackRecord.thread?.deletedAt);

            const createdAccess = yield* policyPort!.resolveThreadAccess(createdThreadId);
            assert.strictEqual(createdAccess.kind, "tombstoned");

            const rebindResult = yield* rooms
              .addMember({
                roomId: otherRoom.id,
                botId: tpl.templateId as never,
                threadId: createdThreadId,
              })
              .pipe(Effect.result);
            assert.strictEqual(rebindResult._tag, "Failure");
            if (rebindResult._tag === "Failure") {
              assert.strictEqual(rebindResult.failure.code, "conflict");
            }
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );

  it.effect(
    "R5 regression P1 (addMember): post-create interruption and failure roll back member reservation, tombstone & delete new thread, and block rebind",
    () =>
      Effect.gen(function* () {
        const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r5-add-"));
        const repoA = NodePath.join(work, "repo-a");
        NodeFS.mkdirSync(repoA, { recursive: true });
        const dispatchedCommands: Array<{
          readonly type: string;
          readonly threadId?: ThreadId;
        }> = [];
        let postCreateHang: Deferred.Deferred<ThreadId> | null = null;
        let postCreateFailCapture: ((threadId: ThreadId) => void) | null = null;
        const layer = makeHarnessLayer(work, {
          onOrchestratorDispatch: (cmd) =>
            Effect.sync(() => {
              dispatchedCommands.push(cmd);
            }),
          afterThreadDispatch: (cmd) =>
            Effect.gen(function* () {
              if (cmd.type !== "thread.create") return;
              if (postCreateHang !== null) {
                const signal = postCreateHang;
                postCreateHang = null;
                yield* Deferred.succeed(signal, cmd.threadId!);
                return yield* Effect.never;
              }
              if (postCreateFailCapture !== null) {
                const capture = postCreateFailCapture;
                postCreateFailCapture = null;
                capture(cmd.threadId!);
                return yield* new RoomError({
                  code: "internal",
                  message: "simulated post-create failure after thread.create commit",
                });
              }
            }),
        });

        try {
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const templates = yield* BotTemplateService.BotTemplateService;
            const rooms = yield* RoomService.RoomService;
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const policyPort = yield* ThreadAccessPolicyPort;
            assert.isDefined(policyPort);

            const projA = ProjectId.make("proj-r5-add-a");
            yield* insertProjectRow(sql, projA, "Repo A", repoA);

            const room = (yield* rooms.createRoom({
              name: "R5 Post-Create AddMember Room",
              projectId: projA,
              mountedFolders: [{ projectId: projA, access: "read-write" }],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "approval-required",
            })).room;

            // Case 1: Fiber.interrupt after orchestrator thread.create commit.
            const tplInterrupt = yield* templates.create({
              commandId: CommandId.make("cmd-r5-add-tpl-interrupt"),
              name: "PostCreateAddInterruptBot",
              spec: {
                persona: "post-create addMember interrupt test",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            dispatchedCommands.length = 0;
            const committedInterrupt = yield* Deferred.make<ThreadId>();
            postCreateHang = committedInterrupt;
            const addFiber = yield* rooms
              .addMember({ roomId: room.id, botId: tplInterrupt.templateId as never })
              .pipe(Effect.forkChild);

            const interruptedThreadId = yield* Deferred.await(committedInterrupt);
            const committedRecord = yield* orchestrator.getThreadRecords(interruptedThreadId, []);
            assert.isNotNull(committedRecord.thread);
            assert.isNull(committedRecord.thread?.deletedAt);

            yield* Fiber.interrupt(addFiber);

            const leftoverInstances1 = yield* sql<{ readonly instance_id: string }>`
              SELECT instance_id FROM room_member_instances
              WHERE room_id = ${room.id} AND template_id = ${tplInterrupt.templateId}
            `;
            assert.strictEqual(leftoverInstances1.length, 0);
            const leftoverThreads1 = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_instance_threads WHERE thread_id = ${interruptedThreadId}
            `;
            assert.strictEqual(leftoverThreads1.length, 0);
            assert.isTrue(
              dispatchedCommands.some(
                (c) => c.type === "thread.delete" && c.threadId === interruptedThreadId,
              ),
              "addMember post-create interrupt must dispatch thread.delete for newThreadId",
            );
            assert.isNotNull(
              (yield* orchestrator.getThreadRecords(interruptedThreadId, [])).thread?.deletedAt,
            );
            assert.strictEqual(
              (yield* policyPort!.resolveThreadAccess(interruptedThreadId)).kind,
              "tombstoned",
            );
            const rebind1 = yield* rooms
              .addMember({
                roomId: room.id,
                botId: tplInterrupt.templateId as never,
                threadId: interruptedThreadId,
              })
              .pipe(Effect.result);
            assert.strictEqual(rebind1._tag, "Failure");
            if (rebind1._tag === "Failure") {
              assert.strictEqual(rebind1.failure.code, "conflict");
            }

            // Case 2: Post-create typed failure after orchestrator thread.create commit.
            const tplFail = yield* templates.create({
              commandId: CommandId.make("cmd-r5-add-tpl-fail"),
              name: "PostCreateAddFailBot",
              spec: {
                persona: "post-create addMember failure test",
                defaultModel: MODEL,
                runtimeModeLimit: "approval-required",
                allowMcp: false,
                skills: [],
                seedNotes: [],
              },
            });

            dispatchedCommands.length = 0;
            let failedThreadId: ThreadId | undefined;
            postCreateFailCapture = (tid) => {
              failedThreadId = tid;
            };
            const addFailed = yield* rooms
              .addMember({ roomId: room.id, botId: tplFail.templateId as never })
              .pipe(Effect.result);
            assert.strictEqual(addFailed._tag, "Failure");
            assert.isDefined(failedThreadId);

            const leftoverInstances2 = yield* sql<{ readonly instance_id: string }>`
              SELECT instance_id FROM room_member_instances
              WHERE room_id = ${room.id} AND template_id = ${tplFail.templateId}
            `;
            assert.strictEqual(leftoverInstances2.length, 0);
            const leftoverThreads2 = yield* sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM room_instance_threads WHERE thread_id = ${failedThreadId!}
            `;
            assert.strictEqual(leftoverThreads2.length, 0);
            assert.isTrue(
              dispatchedCommands.some(
                (c) => c.type === "thread.delete" && c.threadId === failedThreadId,
              ),
              "addMember post-create failure must dispatch thread.delete for newThreadId",
            );
            assert.strictEqual(
              (yield* policyPort!.resolveThreadAccess(failedThreadId!)).kind,
              "tombstoned",
            );
            const rebind2 = yield* rooms
              .addMember({
                roomId: room.id,
                botId: tplFail.templateId as never,
                threadId: failedThreadId!,
              })
              .pipe(Effect.result);
            assert.strictEqual(rebind2._tag, "Failure");
            if (rebind2._tag === "Failure") {
              assert.strictEqual(rebind2.failure.code, "conflict");
            }
          }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
        } finally {
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );
});

it.effect(
  "R5: removeInstance and updateInstance(allowMcp=false) revoke MCP sessions and persist a stop fence",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r5-mcp-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const layer = makeHarnessLayer(work, { mcpTracker: tracker });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;

          const projA = ProjectId.make("proj-r5-a");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R5 Revocation Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;

          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r5-tpl"),
            name: "R5Bot",
            spec: {
              persona: "r5 revoke",
              defaultModel: MODEL,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });

          const inst1 = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-instantiate-r5-1"),
          });
          const t1 = ThreadId.make("thread-r5-remove");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-r5-1"),
            threadId: t1,
            projectId: projA,
            title: "Thread t1",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst1.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL, '2026-01-01T00:00:01.000Z'
            )
          `;

          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst1.instanceId,
            overrides: { allowMcp: { mode: "override", value: false } },
            commandId: CommandId.make("cmd-disable-r5"),
          });
          assert.include(tracker.revoked, String(t1));
          assert.include(tracker.cleared, String(t1));
          assert.include(tracker.forgotten, String(t1));

          const t2 = ThreadId.make("thread-r5-disable");
          const inst2 = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-instantiate-r5-2"),
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-create-r5-2"),
            threadId: t2,
            projectId: projA,
            title: "Thread t2",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst2.instanceId}, ${projA}, 'mounted', 'active', ${t2}, NULL, '2026-01-01T00:00:01.000Z'
            )
          `;
          yield* members.removeInstance({
            roomId: room.id,
            instanceId: inst2.instanceId,
            commandId: CommandId.make("cmd-remove-r5"),
          });
          assert.include(tracker.revoked, String(t2));
          assert.include(tracker.cleared, String(t2));
          assert.include(tracker.forgotten, String(t2));
          const pending = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${t2} AND effect_type = 'thread.stop'
          `;
          assert.isAtLeast(pending.length, 1);
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R2: updateInstance replay reads persisted postCommit.stopFences and re-executes stops and MCP revocations",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r2-replay-update-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const layer = makeHarnessLayer(work, { mcpTracker: tracker });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r2-replay-update");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R2 Replay Update Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r2-replay-update-tpl"),
            name: "ReplayUpdateBot",
            spec: {
              persona: "replay update",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r2-replay-update-inst"),
          });
          const t1 = ThreadId.make("thread-r2-replay-update");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r2-replay-update-create"),
            threadId: t1,
            projectId: projA,
            title: "Thread t1",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const input = {
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "approval-required" as const },
            },
            commandId: CommandId.make("cmd-r2-replay-update-call"),
          };
          const first = yield* members.updateInstance(input);
          assert.strictEqual(first.instanceId, inst.instanceId);
          const stored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = 'cmd-r2-replay-update-call'
          `;
          const parsed = JSON.parse(stored[0]!.result_json) as {
            readonly postCommit?: {
              readonly stopFences?: ReadonlyArray<{ readonly threadId: string }>;
            };
          };
          assert.isTrue(
            (parsed.postCommit?.stopFences ?? []).some((fence) => fence.threadId === String(t1)),
          );
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          const replayed = yield* members.updateInstance(input);
          assert.strictEqual(replayed.instanceId, inst.instanceId);
          assert.include(tracker.revoked, String(t1));
          assert.include(tracker.cleared, String(t1));
          assert.include(tracker.forgotten, String(t1));
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R2: applyUpgrade replay reads persisted postCommit.stopFences and re-executes stops and MCP revocations",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r2-replay-upgrade-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const layer = makeHarnessLayer(work, { mcpTracker: tracker });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r2-replay-upgrade");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R2 Replay Upgrade Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r2-replay-upgrade-tpl"),
            name: "ReplayUpgradeBot",
            spec: {
              persona: "v1",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r2-replay-upgrade-inst"),
          });
          const t1 = ThreadId.make("thread-r2-replay-upgrade");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r2-replay-upgrade-create"),
            threadId: t1,
            projectId: projA,
            title: "Thread upgrade",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          yield* templates.update({
            commandId: CommandId.make("cmd-r2-replay-upgrade-tpl-v2"),
            templateId: tpl.templateId,
            expectedHeadVersion: tpl.headVersion,
            spec: {
              persona: "v2",
              defaultModel: MODEL,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const input = {
            commandId: CommandId.make("cmd-r2-replay-upgrade-call"),
            roomId: room.id,
            instanceId: inst.instanceId,
            expectedPinnedVersion: inst.pinnedVersion,
            resolutions: [{ field: "runtimeModeLimit" as const, choice: "take_template" as const }],
          };
          yield* members.applyUpgrade(input);
          const stored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = 'cmd-r2-replay-upgrade-call'
          `;
          const parsed = JSON.parse(stored[0]!.result_json) as {
            readonly postCommit?: {
              readonly stopFences?: ReadonlyArray<{ readonly threadId: string }>;
            };
          };
          assert.isTrue(
            (parsed.postCommit?.stopFences ?? []).some((fence) => fence.threadId === String(t1)),
          );
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          const replayed = yield* members.applyUpgrade(input);
          assert.strictEqual(replayed.instanceId, inst.instanceId);
          assert.include(tracker.revoked, String(t1));
          assert.include(tracker.cleared, String(t1));
          assert.include(tracker.forgotten, String(t1));
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R2: removeInstance replay reads persisted postCommit.stopFences and re-executes stops and MCP revocations",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r2-replay-remove-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const layer = makeHarnessLayer(work, { mcpTracker: tracker });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r2-replay-remove");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R2 Replay Remove Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r2-replay-remove-tpl"),
            name: "ReplayRemoveBot",
            spec: {
              persona: "replay remove",
              defaultModel: MODEL,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r2-replay-remove-inst"),
          });
          const t2 = ThreadId.make("thread-r2-replay-remove");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r2-replay-remove-create"),
            threadId: t2,
            projectId: projA,
            title: "Thread t2",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t2}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const input = {
            roomId: room.id,
            instanceId: inst.instanceId,
            commandId: CommandId.make("cmd-r2-replay-remove-call"),
          };
          yield* members.removeInstance(input);
          assert.include(tracker.revoked, String(t2));
          const stored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = 'cmd-r2-replay-remove-call'
          `;
          const parsed = JSON.parse(stored[0]!.result_json) as {
            readonly roomId?: string;
            readonly instanceId?: string;
            readonly postCommit?: {
              readonly stopFences?: ReadonlyArray<{ readonly threadId: string }>;
            };
          };
          assert.strictEqual(parsed.roomId, String(room.id));
          assert.strictEqual(parsed.instanceId, String(inst.instanceId));
          assert.isTrue(
            (parsed.postCommit?.stopFences ?? []).some((fence) => fence.threadId === String(t2)),
          );
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          const replayed = yield* members.removeInstance(input);
          assert.strictEqual(replayed.roomId, room.id);
          assert.strictEqual(replayed.instanceId, inst.instanceId);
          assert.include(tracker.revoked, String(t2));
          assert.include(tracker.cleared, String(t2));
          assert.include(tracker.forgotten, String(t2));
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("R2: folder structure changes are rejected and never fence or detach bound threads", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r2-remove-folder-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const tracker = {
      revoked: [] as Array<string>,
      cleared: [] as Array<string>,
      forgotten: [] as Array<string>,
    };
    const layer = makeHarnessLayer(work, { mcpTracker: tracker });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const projA = ProjectId.make("proj-r2-folder-a");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "R2 Folder Structure Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "approval-required",
        })).room;
        const tpl = yield* templates.create({
          commandId: CommandId.make("cmd-r2-remove-folder-tpl"),
          name: "RemoveFolderBot",
          spec: {
            persona: "remove folder",
            defaultModel: MODEL,
            runtimeModeLimit: "approval-required",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const inst = yield* members.instantiate({
          roomId: room.id,
          templateId: tpl.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-r2-remove-folder-inst"),
        });
        const tA = ThreadId.make("thread-r2-remove-folder-a");
        yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${tA}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
        const removeRefused = yield* rooms
          .removeFolder({ roomId: room.id, projectId: projA })
          .pipe(Effect.flip);
        assert.strictEqual(removeRefused.code, "invalid_request");
        const addRefused = yield* rooms
          .addFolder({ roomId: room.id, projectId: projA })
          .pipe(Effect.flip);
        assert.strictEqual(addRefused.code, "invalid_request");
        assert.deepStrictEqual(tracker.revoked, []);
        assert.deepStrictEqual(tracker.cleared, []);
        assert.deepStrictEqual(tracker.forgotten, []);
        const stopRows = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'thread.stop'
          `;
        assert.lengthOf(stopRows, 0);
        const bindings = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${tA}
          `;
        assert.strictEqual(bindings[0]?.binding_status, "active");
        const tombstones = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM room_deleted_tombstoned_threads WHERE thread_id = ${tA}
          `;
        assert.lengthOf(tombstones, 0);
        assert.deepStrictEqual((yield* rooms.getRoom(room.id)).room.folders, [projA]);
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "R2: lowering runtimeModeCeiling persists a fence, stops the thread, and clamps the mode",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r2-ceiling-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const layer = makeHarnessLayer(work, { mcpTracker: tracker });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r2-ceiling");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R2 Ceiling Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r2-ceiling-tpl"),
            name: "CeilingBot",
            spec: {
              persona: "ceiling",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r2-ceiling-inst"),
          });
          const t1 = ThreadId.make("thread-r2-ceiling");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r2-ceiling-create"),
            threadId: t1,
            projectId: projA,
            title: "Ceiling thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
            runtimeModeCeiling: "approval-required",
            commandId: CommandId.make("cmd-r2-ceiling-update"),
          });
          const fenceRows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${t1} AND effect_type = 'thread.stop'
          `;
          assert.isAtLeast(fenceRows.length, 1);
          assert.include(tracker.revoked, String(t1));
          const record = yield* orchestrator.getThreadRecords(t1, []);
          assert.strictEqual(record.thread.runtimeMode, "approval-required");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R5-3: metadata-only updateInstance replay follows the receipt and emits no unfenced clamp stop",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r5-meta-update-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const dispatched: Array<{ readonly type: string }> = [];
      const layer = makeHarnessLayer(work, {
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({ type: command.type });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r5-meta-update");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R5 Meta Update Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r5-meta-update-tpl"),
            name: "MetaUpdateBot",
            spec: {
              persona: "meta",
              defaultModel: MODEL,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r5-meta-update-inst"),
          });
          const t1 = ThreadId.make("thread-r5-meta-update");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r5-meta-update-create"),
            threadId: t1,
            projectId: projA,
            title: "Meta thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const input = {
            roomId: room.id,
            instanceId: inst.instanceId,
            displayName: "Renamed",
            commandId: CommandId.make("cmd-r5-meta-update-call"),
          };
          yield* members.updateInstance(input);
          const stored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = 'cmd-r5-meta-update-call'
          `;
          const parsed = JSON.parse(stored[0]!.result_json) as {
            readonly postCommit?: { readonly clampSpec?: unknown };
          };
          assert.deepEqual(parsed.postCommit?.clampSpec, { kind: "none" });
          dispatched.length = 0;
          yield* members.updateInstance(input);
          assert.deepEqual(dispatched, []);
          const record = yield* orchestrator.getThreadRecords(t1, []);
          assert.strictEqual(record.thread.runtimeMode, "full-access");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R5-3: metadata-only applyUpgrade replay follows the receipt and emits no unfenced clamp stop",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r5-meta-upgrade-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const dispatched: Array<{ readonly type: string; readonly commandId?: string }> = [];
      const layer = makeHarnessLayer(work, {
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({ type: command.type });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r5-meta-upgrade");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R5 Metadata Upgrade Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r5-meta-upgrade-tpl"),
            name: "MetaUpgradeBot",
            spec: {
              persona: "v1",
              defaultModel: MODEL,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r5-meta-upgrade-inst"),
          });
          const t1 = ThreadId.make("thread-r5-meta-upgrade");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r5-meta-upgrade-create"),
            threadId: t1,
            projectId: projA,
            title: "Meta upgrade thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          yield* templates.update({
            commandId: CommandId.make("cmd-r5-meta-upgrade-tpl-v2"),
            templateId: tpl.templateId,
            expectedHeadVersion: tpl.headVersion,
            spec: {
              persona: "v2",
              defaultModel: MODEL,
              runtimeModeLimit: "approval-required",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const input = {
            commandId: CommandId.make("cmd-r5-meta-upgrade-call"),
            roomId: room.id,
            instanceId: inst.instanceId,
            expectedPinnedVersion: inst.pinnedVersion,
            resolutions: [],
          };
          yield* members.applyUpgrade(input);
          const stored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts
            WHERE command_id = 'cmd-r5-meta-upgrade-call'
          `;
          const parsed = JSON.parse(stored[0]!.result_json) as {
            readonly postCommit?: { readonly clampSpec?: unknown };
          };
          assert.deepEqual(parsed.postCommit?.clampSpec, { kind: "none" });
          dispatched.length = 0;
          yield* members.applyUpgrade(input);
          assert.deepEqual(dispatched, []);
          const record = yield* orchestrator.getThreadRecords(t1, []);
          assert.strictEqual(record.thread.runtimeMode, "full-access");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("R5-2: real thread.stop holds queued runs and confirms terminal state", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r5-queue-held-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work);
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const projA = ProjectId.make("proj-r5-queue-held");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "R5 Queue Held Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "approval-required",
        })).room;
        const tpl = yield* templates.create({
          commandId: CommandId.make("cmd-r5-queue-held-tpl"),
          name: "QueueHeldBot",
          spec: {
            persona: "queue held",
            defaultModel: MODEL,
            runtimeModeLimit: "approval-required",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        yield* members.instantiate({
          roomId: room.id,
          templateId: tpl.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-r5-queue-held-inst"),
        });
        const t1 = ThreadId.make("thread-r5-queue-held");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-r5-queue-held-create"),
          threadId: t1,
          projectId: projA,
          title: "Queue held thread",
          modelSelection: MODEL,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const nowIso = "2026-01-01T00:00:00.000Z";
        yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, provider_thread_id, status,
              requested_at, completed_at, payload_json
            ) VALUES (
              ${"run:r5-queue-held"}, ${t1}, 1, ${String(MODEL.instanceId)}, NULL, 'queued',
              ${nowIso}, NULL, ${JSON.stringify({
                id: "run:r5-queue-held",
                threadId: t1,
                ordinal: 1,
                providerInstanceId: MODEL.instanceId,
                modelSelection: MODEL,
                providerThreadId: null,
                userMessageId: "message:r5-queue-held",
                rootNodeId: null,
                activeAttemptId: null,
                status: "queued",
                requestedAt: nowIso,
                startedAt: null,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              })}
            )
          `;
        const before = yield* orchestrator.getThreadRecords(t1, ["runs"]);
        assert.strictEqual(before.runs[0]?.status, "queued");
        const fence = captureThreadStopFence({ threadId: t1, records: before as never });
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("cmd-r5-queue-held-stop"),
          threadId: t1,
          stopDelegatedTasks: true,
        });
        const after = yield* orchestrator.getThreadRecords(t1, ["runs"]);
        assert.strictEqual(after.runs[0]?.status, "queued");
        assert.isTrue(after.runs[0]?.queueHeld === true);
        const outcome = yield* executeThreadStop({
          fence,
          effectId: "effect:r5-queue-held-terminal",
          threads,
          waitTimeoutMs: 0,
        });
        assert.strictEqual(outcome.status, "terminal");
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "R6-4: legacy clamp receipts without kind are applied on replay and {kind:'none'} receipts are ignored",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r6-legacy-clamp-"));
      const repoA = NodePath.join(work, "repo-a");
      const repoB = NodePath.join(work, "repo-b");
      NodeFS.mkdirSync(repoA, { recursive: true });
      NodeFS.mkdirSync(repoB, { recursive: true });
      const dispatched: Array<{
        readonly type: string;
        readonly threadId?: ThreadId;
        readonly runtimeMode?: string;
      }> = [];
      const layer = makeHarnessLayer(work, {
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({
              type: command.type,
              ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
              ...(command.runtimeMode === undefined ? {} : { runtimeMode: command.runtimeMode }),
            });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r6-legacy");
          const projB = ProjectId.make("proj-r6-legacy-b");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          yield* insertProjectRow(sql, projB, "Repo B", repoB);
          const room = (yield* rooms.createRoom({
            name: "R6 Legacy Clamp Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r6-legacy-tpl"),
            name: "LegacyClampBot",
            spec: {
              persona: "legacy",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r6-legacy-inst"),
          });
          const t1 = ThreadId.make("thread-r6-legacy-clamp");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r6-legacy-create"),
            threadId: t1,
            projectId: projA,
            title: "Legacy clamp thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const t2 = ThreadId.make("thread-r6-legacy-clamp-later");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r6-legacy-create-later"),
            threadId: t2,
            projectId: projA,
            title: "Later legacy clamp thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const legacyInput = {
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "approval-required" as const },
            },
            commandId: CommandId.make("cmd-r6-legacy-call"),
          };
          yield* members.updateInstance(legacyInput);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
            "approval-required",
          );
          const stored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = 'cmd-r6-legacy-call'
          `;
          const parsed = JSON.parse(stored[0]!.result_json) as {
            readonly postCommit?: {
              readonly clampSpec?: {
                readonly kind?: string;
                readonly baseCeiling: string;
                readonly allowedByProject: ReadonlyArray<readonly [string, string]>;
              };
            };
          };
          const applySpec = parsed.postCommit?.clampSpec;
          assert.strictEqual(applySpec?.kind, "apply");
          const previousPostCommit = parsed.postCommit!;
          const legacyResult = {
            ...parsed,
            postCommit: {
              ...previousPostCommit,
              clampSpec: {
                baseCeiling: previousPostCommit.clampSpec!.baseCeiling,
                allowedByProject: previousPostCommit.clampSpec!.allowedByProject,
              },
            },
          };
          yield* sql`
            UPDATE room_command_receipts
            SET result_json = ${JSON.stringify(legacyResult)}
            WHERE command_id = 'cmd-r6-legacy-call'
          `;

          // While the member still has the downgraded persisted policy, replaying the legacy
          // receipt without `kind` still applies its clamp to a thread bound after the downgrade.
          yield* sql`
            UPDATE room_instance_threads
            SET thread_id = ${t2}
            WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId}
              AND project_id = ${projA}
          `;
          dispatched.length = 0;
          yield* members.updateInstance(legacyInput);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t2, [])).thread.runtimeMode,
            "approval-required",
          );
          assert.isTrue(
            dispatched.some(
              (command) =>
                command.type === "thread.runtime-mode.set" &&
                command.threadId === t2 &&
                command.runtimeMode === "approval-required",
            ),
          );
          yield* sql`
            UPDATE room_instance_threads
            SET thread_id = ${t1}
            WHERE room_id = ${room.id} AND instance_id = ${inst.instanceId}
              AND project_id = ${projA}
          `;

          // After a newer upgrade, replaying that same old command must not lower the member again.
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
            },
            commandId: CommandId.make("cmd-r6-legacy-upgrade"),
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
            "full-access",
          );
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-r6-legacy-raise"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
            "full-access",
          );
          dispatched.length = 0;
          yield* members.updateInstance(legacyInput);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
            "full-access",
          );
          assert.isFalse(
            dispatched.some(
              (command) =>
                command.type === "thread.runtime-mode.set" &&
                command.threadId === t1 &&
                command.runtimeMode === "approval-required",
            ),
          );

          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
            },
            commandId: CommandId.make("cmd-r6-kind-none-upgrade"),
          });
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-r6-kind-none-raise"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
            "full-access",
          );
          const metadataInput = {
            roomId: room.id,
            instanceId: inst.instanceId,
            displayName: "LegacyClampBot Renamed",
            commandId: CommandId.make("cmd-r6-kind-none-call"),
          };
          yield* members.updateInstance(metadataInput);
          const noneStored = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = 'cmd-r6-kind-none-call'
          `;
          const noneParsed = JSON.parse(noneStored[0]!.result_json) as {
            readonly postCommit?: { readonly clampSpec?: unknown };
          };
          assert.deepEqual(noneParsed.postCommit?.clampSpec, { kind: "none" });
          dispatched.length = 0;
          yield* members.updateInstance(metadataInput);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
            "full-access",
          );
          assert.deepEqual(
            dispatched.filter((command) => command.type === "thread.runtime-mode.set"),
            [],
          );
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R6-4: stale folder-access and ceiling downgrade replays do not lower upgraded runtimeMode",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r6-stale-replay-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const dispatched: Array<{
        readonly type: string;
        readonly threadId?: ThreadId;
        readonly runtimeMode?: string;
      }> = [];
      const layer = makeHarnessLayer(work, {
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({
              type: command.type,
              ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
              ...(command.runtimeMode === undefined ? {} : { runtimeMode: command.runtimeMode }),
            });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r6-stale");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R6 Stale Replay Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r6-stale-tpl"),
            name: "StaleReplayBot",
            spec: {
              persona: "stale replay",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r6-stale-inst"),
          });
          const t1 = ThreadId.make("thread-r6-stale");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r6-stale-create"),
            threadId: t1,
            projectId: projA,
            title: "Stale replay thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const threadMode = () =>
            orchestrator
              .getThreadRecords(t1, [])
              .pipe(Effect.map((records) => records.thread.runtimeMode));

          const folderLower = {
            roomId: room.id,
            projectId: projA,
            access: "read-only" as const,
            commandId: CommandId.make("cmd-r6-folder-lower"),
          };
          yield* rooms.setFolderAccess(folderLower);
          assert.strictEqual(yield* threadMode(), "approval-required");
          yield* rooms.setFolderAccess({
            roomId: room.id,
            projectId: projA,
            access: "read-write",
            commandId: CommandId.make("cmd-r6-folder-up"),
          });
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-r6-folder-raise"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          assert.strictEqual(yield* threadMode(), "full-access");
          dispatched.length = 0;
          yield* rooms.setFolderAccess(folderLower);
          assert.strictEqual(yield* threadMode(), "full-access");
          assert.isFalse(
            dispatched.some(
              (command) =>
                command.type === "thread.runtime-mode.set" &&
                command.runtimeMode === "approval-required",
            ),
          );

          const orchestration = {
            mode: "router" as const,
            replyPolicy: "mentions" as const,
            handoffLimit: 4,
          };
          const ceilingLower = {
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "approval-required" as const,
            commandId: CommandId.make("cmd-r6-ceiling-lower"),
          };
          yield* rooms.updateOrchestration(ceilingLower);
          assert.strictEqual(yield* threadMode(), "approval-required");
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-r6-ceiling-up"),
          });
          assert.strictEqual(yield* threadMode(), "full-access");
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-r6-ceiling-raise"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          assert.strictEqual(yield* threadMode(), "full-access");
          dispatched.length = 0;
          yield* rooms.updateOrchestration(ceilingLower);
          assert.strictEqual(yield* threadMode(), "full-access");
          assert.isFalse(
            dispatched.some(
              (command) =>
                command.type === "thread.runtime-mode.set" &&
                command.runtimeMode === "approval-required",
            ),
          );
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R7-5: replaying an older member downgrade after a newer upgrade keeps runtimeMode and MCP access",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r7-member-replay-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const dispatched: Array<{
        readonly type: string;
        readonly threadId?: ThreadId;
        readonly runtimeMode?: string;
      }> = [];
      const layer = makeHarnessLayer(work, {
        mcpTracker: tracker,
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({
              type: command.type,
              ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
              ...(command.runtimeMode === undefined ? {} : { runtimeMode: command.runtimeMode }),
            });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r7-member-replay");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "R7 Member Replay Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const templateSpec = (
            runtimeModeLimit: "full-access" | "approval-required",
            allowMcp: boolean,
          ) => ({
            persona: "r7 replay",
            defaultModel: MODEL,
            runtimeModeLimit,
            allowMcp,
            skills: [],
            seedNotes: [],
          });
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r7-tpl-v1"),
            name: "R7ReplayBot",
            spec: templateSpec("full-access", true),
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r7-inst"),
          });
          const t1 = ThreadId.make("thread-r7-member-replay");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r7-create"),
            threadId: t1,
            projectId: projA,
            title: "R7 replay thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const threadMode = () =>
            orchestrator
              .getThreadRecords(t1, [])
              .pipe(Effect.map((records) => records.thread.runtimeMode));
          const resetObservations = () => {
            tracker.revoked.length = 0;
            tracker.cleared.length = 0;
            tracker.forgotten.length = 0;
            dispatched.length = 0;
          };
          const assertNoDowngrade = (label: string) =>
            Effect.sync(() => {
              assert.isFalse(
                dispatched.some(
                  (command) =>
                    command.type === "thread.runtime-mode.set" &&
                    command.threadId === t1 &&
                    command.runtimeMode === "approval-required",
                ),
                label,
              );
              assert.notInclude(tracker.revoked, String(t1), label);
              assert.notInclude(tracker.cleared, String(t1), label);
              assert.notInclude(tracker.forgotten, String(t1), label);
            });

          const updateDowngrade = {
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "approval-required" as const },
              allowMcp: { mode: "override" as const, value: false },
            },
            commandId: CommandId.make("cmd-r7-update-downgrade"),
          };
          yield* members.updateInstance(updateDowngrade);
          assert.strictEqual(yield* threadMode(), "approval-required");
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
              allowMcp: { mode: "override" as const, value: true },
            },
            commandId: CommandId.make("cmd-r7-update-upgrade"),
          });
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-r7-update-raise"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          assert.strictEqual(yield* threadMode(), "full-access");
          resetObservations();
          const replayedUpdate = yield* members.updateInstance(updateDowngrade);
          assert.strictEqual(yield* threadMode(), "full-access");
          yield* assertNoDowngrade("updateInstance replay");
          assert.deepInclude(replayedUpdate.overrides, {
            runtimeModeLimit: { mode: "override", value: "full-access" },
            allowMcp: { mode: "override", value: true },
          });

          const tplV2 = yield* templates.update({
            commandId: CommandId.make("cmd-r7-tpl-v2"),
            templateId: tpl.templateId,
            expectedHeadVersion: tpl.headVersion,
            spec: templateSpec("approval-required", false),
          });
          const upgradeDowngrade = {
            commandId: CommandId.make("cmd-r7-upgrade-downgrade"),
            roomId: room.id,
            instanceId: inst.instanceId,
            expectedPinnedVersion: inst.pinnedVersion,
            resolutions: [
              { field: "runtimeModeLimit" as const, choice: "take_template" as const },
              { field: "allowMcp" as const, choice: "take_template" as const },
            ],
          };
          const upgradedV2 = yield* members.applyUpgrade(upgradeDowngrade);
          assert.strictEqual(yield* threadMode(), "approval-required");
          yield* templates.update({
            commandId: CommandId.make("cmd-r7-tpl-v3"),
            templateId: tpl.templateId,
            expectedHeadVersion: tplV2.headVersion,
            spec: templateSpec("full-access", true),
          });
          yield* members.applyUpgrade({
            commandId: CommandId.make("cmd-r7-upgrade-redo"),
            roomId: room.id,
            instanceId: inst.instanceId,
            expectedPinnedVersion: upgradedV2.pinnedVersion,
            resolutions: [],
          });
          assert.strictEqual(yield* threadMode(), "full-access");
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-r7-upgrade-raise"),
            threadId: t1,
            runtimeMode: "full-access",
          });
          assert.strictEqual(yield* threadMode(), "full-access");
          resetObservations();
          const replayedUpgrade = yield* members.applyUpgrade(upgradeDowngrade);
          assert.strictEqual(yield* threadMode(), "full-access");
          yield* assertNoDowngrade("applyUpgrade replay");
          assert.strictEqual(replayedUpgrade.baseline.runtimeModeLimit, "full-access");
          assert.isTrue(replayedUpgrade.baseline.allowMcp);
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R8-3: replaying an older folder downgrade still clamps the thread after relaxation and respects a newer upgrade",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r8-mixed-"));
      const repoA = NodePath.join(work, "repo-a");
      const repoB = NodePath.join(work, "repo-b");
      NodeFS.mkdirSync(repoA, { recursive: true });
      NodeFS.mkdirSync(repoB, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const dispatched: Array<{
        readonly type: string;
        readonly threadId?: ThreadId;
        readonly runtimeMode?: string;
      }> = [];
      const layer = makeHarnessLayer(work, {
        mcpTracker: tracker,
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({
              type: command.type,
              ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
              ...(command.runtimeMode === undefined ? {} : { runtimeMode: command.runtimeMode }),
            });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r8-mixed");
          const projB = ProjectId.make("proj-r8-mixed-b");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          yield* insertProjectRow(sql, projB, "Repo B", repoB);
          const room = (yield* rooms.createRoom({
            name: "R8 Mixed Relaxation Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r8-mixed-tpl"),
            name: "R8MixedBot",
            spec: {
              persona: "r8 mixed",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r8-mixed-inst"),
          });
          const tA = ThreadId.make("thread-r8-mixed-a");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-r8-create-${tA}`),
            threadId: tA,
            projectId: projA,
            title: "R8 mixed thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${tA}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const cmd1 = {
            roomId: room.id,
            instanceId: inst.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "approval-required" as const },
            },
            folderAccess: {
              kind: "subset" as const,
              folders: [{ projectId: projA, access: "read-only" as const }],
            },
            commandId: CommandId.make("cmd-r8-mixed-cmd1"),
          };
          dispatched.length = 0;
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          yield* members.updateInstance(cmd1);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(tA, [])).thread.runtimeMode,
            "approval-required",
          );
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst.instanceId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r8-mixed-cmd2"),
          });
          dispatched.length = 0;
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          yield* members.updateInstance(cmd1);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(tA, [])).thread.runtimeMode,
            "approval-required",
          );
          assert.include(tracker.revoked, String(tA));
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst.instanceId,
            folderAccess: { kind: "all_mounted" },
            overrides: {
              runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
              allowMcp: { mode: "override" as const, value: true },
            },
            commandId: CommandId.make("cmd-r8-mixed-upgrade"),
          });
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`cmd-r8-mixed-raise-${tA}`),
            threadId: tA,
            runtimeMode: "full-access",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(tA, [])).thread.runtimeMode,
            "full-access",
          );
          dispatched.length = 0;
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          yield* members.updateInstance(cmd1);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(tA, [])).thread.runtimeMode,
            "full-access",
          );
          assert.isFalse(
            dispatched.some(
              (command) =>
                command.type === "thread.runtime-mode.set" &&
                command.runtimeMode === "approval-required",
            ),
          );
          assert.notInclude(tracker.revoked, String(tA));
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R9-3: replaying an older folder downgrade keeps stop fences for detached tombstoned threads",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r9-detached-"));
      const repoA = NodePath.join(work, "repo-a");
      const repoB = NodePath.join(work, "repo-b");
      NodeFS.mkdirSync(repoA, { recursive: true });
      NodeFS.mkdirSync(repoB, { recursive: true });
      const tracker = {
        revoked: [] as Array<string>,
        cleared: [] as Array<string>,
        forgotten: [] as Array<string>,
      };
      const dispatched: Array<{ readonly type: string; readonly threadId?: ThreadId }> = [];
      const layer = makeHarnessLayer(work, {
        mcpTracker: tracker,
        onThreadDispatch: (command) =>
          Effect.sync(() => {
            dispatched.push({
              type: command.type,
              ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
            });
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r9-detached-a");
          const projB = ProjectId.make("proj-r9-detached-b");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          yield* insertProjectRow(sql, projB, "Repo B", repoB);
          const room = (yield* rooms.createRoom({
            name: "R9 Detached Replay Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r9-detached-tpl"),
            name: "R9DetachedBot",
            spec: {
              persona: "r9 detached",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const inst = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r9-detached-inst"),
          });
          const tB = ThreadId.make("thread-r9-detached-b");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r9-detached-create"),
            threadId: tB,
            projectId: projB,
            title: "Detached thread",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projB}, 'mounted', 'active', ${tB}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          const cmd1 = {
            roomId: room.id,
            instanceId: inst.instanceId,
            folderAccess: {
              kind: "subset" as const,
              folders: [{ projectId: projA, access: "read-write" as const }],
            },
            commandId: CommandId.make("cmd-r9-detached-cmd1"),
          };
          yield* members.updateInstance(cmd1);
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: inst.instanceId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r9-detached-cmd2"),
          });
          dispatched.length = 0;
          tracker.revoked.length = 0;
          tracker.cleared.length = 0;
          tracker.forgotten.length = 0;
          yield* members.updateInstance(cmd1);
          assert.isTrue(
            dispatched.some((command) => command.type === "thread.stop" && command.threadId === tB),
          );
          assert.include(tracker.revoked, String(tB));
          assert.include(tracker.cleared, String(tB));
          assert.include(tracker.forgotten, String(tB));
          const rowsAfter = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${tB}
          `;
          assert.strictEqual(rowsAfter[0]?.binding_status, "detached");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("R9-3: replaying cmd1 keeps stop fences after member removal", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r9-removed-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const tracker = {
      revoked: [] as Array<string>,
      cleared: [] as Array<string>,
      forgotten: [] as Array<string>,
    };
    const dispatched: Array<{ readonly type: string; readonly threadId?: ThreadId }> = [];
    const layer = makeHarnessLayer(work, {
      mcpTracker: tracker,
      onThreadDispatch: (command) =>
        Effect.sync(() => {
          dispatched.push({
            type: command.type,
            ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
          });
        }),
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-r9-removed-a");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "R9 Removed Replay Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "full-access",
        })).room;
        const tpl = yield* templates.create({
          commandId: CommandId.make("cmd-r9-removed-tpl"),
          name: "R9RemovedBot",
          spec: {
            persona: "r9 removed",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const inst = yield* members.instantiate({
          roomId: room.id,
          templateId: tpl.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-r9-removed-inst"),
        });
        const t1 = ThreadId.make("thread-r9-removed");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-r9-removed-create"),
          threadId: t1,
          projectId: projA,
          title: "Removed thread",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
        const cmd1 = {
          roomId: room.id,
          instanceId: inst.instanceId,
          overrides: {
            runtimeModeLimit: { mode: "override" as const, value: "approval-required" as const },
          },
          folderAccess: {
            kind: "subset" as const,
            folders: [{ projectId: projA, access: "read-write" as const }],
          },
          commandId: CommandId.make("cmd-r9-removed-cmd1"),
        };
        yield* members.updateInstance(cmd1);
        yield* members.updateInstance({
          roomId: room.id,
          instanceId: inst.instanceId,
          overrides: {
            runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
          },
          commandId: CommandId.make("cmd-r9-removed-cmd2"),
        });
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
          "full-access",
        );
        yield* members.removeInstance({
          roomId: room.id,
          instanceId: inst.instanceId,
          commandId: CommandId.make("cmd-r9-removed-remove"),
        });
        const removedRows = yield* sql<{ readonly status: string }>`
            SELECT status FROM room_member_instances WHERE instance_id = ${inst.instanceId}
          `;
        assert.strictEqual(removedRows[0]?.status, "removed");
        const bindingsAfterRemove = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${t1}
          `;
        assert.strictEqual(bindingsAfterRemove[0]?.binding_status, "detached");
        dispatched.length = 0;
        tracker.revoked.length = 0;
        tracker.cleared.length = 0;
        tracker.forgotten.length = 0;
        yield* members.updateInstance(cmd1);
        assert.isTrue(
          dispatched.some((command) => command.type === "thread.stop" && command.threadId === t1),
        );
        assert.include(tracker.revoked, String(t1));
        assert.include(tracker.cleared, String(t1));
        assert.include(tracker.forgotten, String(t1));
        const rowsAfter = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${t1}
          `;
        assert.strictEqual(rowsAfter[0]?.binding_status, "detached");
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("R9-3: replaying cmd1 keeps stop fences after room archive", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p24-r9-archived-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const tracker = {
      revoked: [] as Array<string>,
      cleared: [] as Array<string>,
      forgotten: [] as Array<string>,
    };
    const dispatched: Array<{ readonly type: string; readonly threadId?: ThreadId }> = [];
    const layer = makeHarnessLayer(work, {
      mcpTracker: tracker,
      onThreadDispatch: (command) =>
        Effect.sync(() => {
          dispatched.push({
            type: command.type,
            ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
          });
        }),
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-r9-archived-a");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "R9 Archived Replay Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "full-access",
        })).room;
        const tpl = yield* templates.create({
          commandId: CommandId.make("cmd-r9-archived-tpl"),
          name: "R9ArchivedBot",
          spec: {
            persona: "r9 archived",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const inst = yield* members.instantiate({
          roomId: room.id,
          templateId: tpl.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-r9-archived-inst"),
        });
        const t1 = ThreadId.make("thread-r9-archived");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-r9-archived-create"),
          threadId: t1,
          projectId: projA,
          title: "Archived thread",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${inst.instanceId}, ${projA}, 'mounted', 'active', ${t1}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
        const cmd1 = {
          roomId: room.id,
          instanceId: inst.instanceId,
          overrides: {
            runtimeModeLimit: { mode: "override" as const, value: "approval-required" as const },
          },
          commandId: CommandId.make("cmd-r9-archived-cmd1"),
        };
        yield* members.updateInstance(cmd1);
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(t1, [])).thread.runtimeMode,
          "approval-required",
        );
        yield* members.updateInstance({
          roomId: room.id,
          instanceId: inst.instanceId,
          overrides: {
            runtimeModeLimit: { mode: "override" as const, value: "full-access" as const },
          },
          commandId: CommandId.make("cmd-r9-archived-cmd2"),
        });
        yield* rooms.archive(room.id);
        const archivedRows = yield* sql<{ readonly archived_at: string | null }>`
            SELECT archived_at FROM rooms WHERE room_id = ${room.id}
          `;
        assert.isNotNull(archivedRows[0]?.archived_at);
        const activeRows = yield* sql<{ readonly binding_status: string }>`
            SELECT binding_status FROM room_instance_threads WHERE thread_id = ${t1}
          `;
        assert.strictEqual(activeRows[0]?.binding_status, "active");
        dispatched.length = 0;
        tracker.revoked.length = 0;
        tracker.cleared.length = 0;
        tracker.forgotten.length = 0;
        yield* members.updateInstance(cmd1);
        assert.isTrue(
          dispatched.some((command) => command.type === "thread.stop" && command.threadId === t1),
        );
        assert.include(tracker.revoked, String(t1));
        assert.include(tracker.cleared, String(t1));
        assert.include(tracker.forgotten, String(t1));
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "R5-11: RoomMemberService removal and folder narrowing fence and tombstone active dispatch threads",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r5-dispatch-member-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r5-dispatch-member");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "Dispatch Fence Members",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r5-member-tpl"),
            name: "DispatchFenceBot",
            spec: {
              persona: "fence test",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: false,
              skills: [],
              seedNotes: [],
            },
          });
          const narrowMember = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
          });
          const removeMember = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
          });
          const narrowThread = ThreadId.make("thread-r5-dispatch-narrow");
          const removeThread = ThreadId.make("thread-r5-dispatch-remove");
          const acceptedNarrowThread = ThreadId.make("thread-r5-dispatch-narrow-accepted");
          const acceptedRemoveThread = ThreadId.make("thread-r5-dispatch-remove-accepted");
          for (const [index, entry] of [
            {
              threadId: narrowThread,
              member: narrowMember,
              dispatchId: "att-r5-dispatch-narrow",
              phase: "running",
            },
            {
              threadId: removeThread,
              member: removeMember,
              dispatchId: "att-r5-dispatch-remove",
              phase: "running",
            },
            {
              threadId: acceptedNarrowThread,
              member: narrowMember,
              dispatchId: "att-r5-dispatch-narrow-accepted",
              phase: "accepted",
            },
            {
              threadId: acceptedRemoveThread,
              member: removeMember,
              dispatchId: "att-r5-dispatch-remove-accepted",
              phase: "accepted",
            },
          ].entries()) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-r5-dispatch-create-${index}`),
              threadId: entry.threadId,
              projectId: projA,
              title: `Dispatch thread ${index}`,
              modelSelection: MODEL,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const bindingId = `binding-r5-${index}`;
            const now = "2026-01-01T00:00:01.000Z";
            yield* sql`
              INSERT INTO room_dispatch_bindings (
                binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
                version, closed, state_json, created_at, updated_at
              ) VALUES (
                ${bindingId}, ${room.id}, ${entry.member.instanceId}, ${entry.member.instanceId},
                1, 'run-r5', 1, 1, 0, '{}', ${now}, ${now}
              )
            `;
            yield* sql`
              INSERT INTO room_dispatch_attempts (
                dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
                lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
                placement_status, cleanup_state, created_at, updated_at
              ) VALUES (
                ${entry.dispatchId}, ${bindingId}, ${room.id}, ${entry.member.instanceId}, 'T1',
                1, ${entry.phase}, 1, NULL, 0, 1, 'null', ${projA}, ${entry.threadId}, 'placed',
                'none', ${now}, ${now}
              )
            `;
          }

          const stopCount = (threadId: ThreadId) =>
            sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox
              WHERE thread_id = ${threadId} AND effect_type = 'thread.stop'
            `.pipe(Effect.map((rows) => Number(rows[0]?.count ?? 0)));
          const tombstoneCount = (threadId: ThreadId) =>
            sql<{ readonly count: number }>`
              SELECT COUNT(*) AS count FROM room_deleted_tombstoned_threads
              WHERE thread_id = ${threadId}
            `.pipe(Effect.map((rows) => Number(rows[0]?.count ?? 0)));

          yield* members.updateInstance({
            roomId: room.id,
            instanceId: narrowMember.instanceId,
            folderAccess: {
              kind: "subset",
              folders: [{ projectId: projA, access: "read-only" }],
            },
            commandId: CommandId.make("cmd-r5-dispatch-narrow-readonly"),
          });
          assert.isAtLeast(yield* stopCount(narrowThread), 1);
          assert.isAtLeast(yield* stopCount(acceptedNarrowThread), 1);
          assert.strictEqual(yield* tombstoneCount(narrowThread), 1);
          assert.strictEqual(yield* tombstoneCount(acceptedNarrowThread), 1);
          const acceptedStopsAfterReadOnly = yield* stopCount(acceptedNarrowThread);

          const noneRefused = yield* members
            .updateInstance({
              roomId: room.id,
              instanceId: narrowMember.instanceId,
              folderAccess: { kind: "none" },
              commandId: CommandId.make("cmd-r5-dispatch-narrow-none"),
            })
            .pipe(Effect.flip);
          assert.strictEqual(noneRefused.code, "invalid_request");
          assert.strictEqual(yield* tombstoneCount(narrowThread), 1);
          assert.strictEqual(yield* tombstoneCount(acceptedNarrowThread), 1);
          assert.strictEqual(yield* stopCount(acceptedNarrowThread), acceptedStopsAfterReadOnly);

          yield* members.removeInstance({
            roomId: room.id,
            instanceId: removeMember.instanceId,
            commandId: CommandId.make("cmd-r5-dispatch-remove-member"),
          });
          assert.strictEqual(yield* tombstoneCount(removeThread), 1);
          assert.strictEqual(yield* tombstoneCount(acceptedRemoveThread), 1);
          assert.isAtLeast(yield* stopCount(removeThread), 1);
          assert.isAtLeast(yield* stopCount(acceptedRemoveThread), 1);
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R6-14: room-level narrowing and member route bumps fence and tombstone active dispatch threads",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r6-dispatch-paths-"));
      const repoA = NodePath.join(work, "repo-a");
      const repoB = NodePath.join(work, "repo-b");
      NodeFS.mkdirSync(repoA, { recursive: true });
      NodeFS.mkdirSync(repoB, { recursive: true });
      const runtimeModeSetCommands: Array<{
        readonly threadId: string;
        readonly runtimeMode: string;
      }> = [];
      const layer = makeHarnessLayer(work, {
        onOrchestratorDispatch: (command) =>
          Effect.sync(() => {
            if (
              command.type === "thread.runtime-mode.set" &&
              command.threadId !== undefined &&
              command.runtimeMode !== undefined
            ) {
              runtimeModeSetCommands.push({
                threadId: String(command.threadId),
                runtimeMode: command.runtimeMode,
              });
            }
          }),
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r6-paths-a");
          const projB = ProjectId.make("proj-r6-paths-b");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          yield* insertProjectRow(sql, projB, "Repo B", repoB);
          const room = (yield* rooms.createRoom({
            name: "R6 Dispatch Paths",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r6-paths-tpl"),
            name: "R6PathsBot",
            spec: {
              persona: "dispatch path test",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: false,
              skills: [],
              seedNotes: [],
            },
          });
          const memberA = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
          });
          const memberB = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
          });

          let attemptIndex = 0;
          const seedAttempt = (input: {
            readonly member: typeof memberA;
            readonly projectId: ProjectId;
            readonly phase?: "running" | "accepted";
            readonly runtimeMode?: "full-access" | "approval-required";
          }) =>
            Effect.gen(function* () {
              const index = attemptIndex;
              attemptIndex += 1;
              const dispatchId = `att-r6-path-${index}`;
              const threadId = ThreadId.make(`thread-r6-path-${index}`);
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`cmd-r6-path-thread-${index}`),
                threadId,
                projectId: input.projectId,
                title: `R6 dispatch path ${index}`,
                modelSelection: MODEL,
                runtimeMode: input.runtimeMode ?? "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
              });
              const bindingId = `binding-r6-path-${index}`;
              const now = "2026-01-01T00:00:01.000Z";
              yield* sql`
                INSERT INTO room_dispatch_bindings (
                  binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
                  version, closed, state_json, created_at, updated_at
                ) VALUES (
                  ${bindingId}, ${room.id}, ${input.member.instanceId}, ${input.member.instanceId},
                  1, 'run-r6', 1, 1, 0, '{}', ${now}, ${now}
                )
              `;
              yield* sql`
                INSERT INTO room_dispatch_attempts (
                  dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
                  lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
                  placement_status, cleanup_state, created_at, updated_at
                ) VALUES (
                  ${dispatchId}, ${bindingId}, ${room.id}, ${input.member.instanceId}, 'T1',
                  1, ${input.phase ?? "running"}, 1, NULL, 0, 1, 'null', ${input.projectId},
                  ${threadId}, 'placed', 'none', ${now}, ${now}
                )
              `;
              return { dispatchId, threadId };
            });

          const expectFencedAndTombstoned = (threadId: ThreadId) =>
            Effect.gen(function* () {
              const tombstones = yield* sql`
                SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
              `;
              assert.lengthOf(tombstones, 1);
              const fences = yield* sql`
                SELECT 1 FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId} AND effect_type = 'thread.stop'
              `;
              assert.isAtLeast(fences.length, 1);
            });

          const overridesAttempt = yield* seedAttempt({
            member: memberA,
            projectId: projA,
            phase: "accepted",
          });
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: memberA.instanceId,
            overrides: {
              runtimeModeLimit: { mode: "override", value: "approval-required" },
            },
            commandId: CommandId.make("cmd-r6-paths-overrides"),
          });
          yield* expectFencedAndTombstoned(overridesAttempt.threadId);

          const capabilitiesAttempt = yield* seedAttempt({
            member: memberA,
            projectId: projA,
          });
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: memberA.instanceId,
            capabilities: ["room.read_timeline"],
            commandId: CommandId.make("cmd-r6-paths-capabilities"),
          });
          yield* expectFencedAndTombstoned(capabilitiesAttempt.threadId);

          const ceilingAttempt = yield* seedAttempt({
            member: memberA,
            projectId: projA,
            runtimeMode: "full-access",
          });
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
            runtimeModeCeiling: "approval-required",
            commandId: CommandId.make("cmd-r6-paths-ceiling"),
          });
          yield* expectFencedAndTombstoned(ceilingAttempt.threadId);
          assert.isTrue(
            runtimeModeSetCommands.some(
              (command) =>
                command.threadId === String(ceilingAttempt.threadId) &&
                command.runtimeMode === "approval-required",
            ),
          );

          const folderAccessAttempt = yield* seedAttempt({
            member: memberA,
            projectId: projA,
            runtimeMode: "approval-required",
          });
          yield* rooms.setFolderAccess({
            roomId: room.id,
            projectId: projA,
            access: "read-only",
            commandId: CommandId.make("cmd-r6-paths-folder-access"),
          });
          yield* expectFencedAndTombstoned(folderAccessAttempt.threadId);

          const removeMemberAttempt = yield* seedAttempt({
            member: memberB,
            projectId: projA,
            runtimeMode: "approval-required",
          });
          yield* rooms.removeMember({
            roomId: room.id,
            memberId: memberB.instanceId as never,
          });
          yield* expectFencedAndTombstoned(removeMemberAttempt.threadId);
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "R7-03: every route_generation bump fences and tombstones room dispatch threads across members and projects",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-p23-r7-dispatch-paths-"));
      const repoA = NodePath.join(work, "repo-a");
      const repoB = NodePath.join(work, "repo-b");
      NodeFS.mkdirSync(repoA, { recursive: true });
      NodeFS.mkdirSync(repoB, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r7-paths-a");
          const projB = ProjectId.make("proj-r7-paths-b");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          yield* insertProjectRow(sql, projB, "Repo B", repoB);
          const room = (yield* rooms.createRoom({
            name: "R7 Dispatch Paths",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
          })).room;
          const templateSpec = (persona: string) => ({
            persona,
            defaultModel: MODEL,
            runtimeModeLimit: "full-access" as const,
            allowMcp: false,
            skills: [],
            seedNotes: [],
          });
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-r7-paths-tpl"),
            name: "R7PathsBot",
            spec: templateSpec("r7 paths"),
          });
          const memberA = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
          });
          const memberB = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            folderAccess: { kind: "all_mounted" },
          });

          let attemptIndex = 0;
          const seedAttempt = (input: {
            readonly member?: typeof memberA | null;
            readonly projectId: ProjectId;
            readonly phase?: "running" | "accepted";
            readonly live?: number;
            readonly threadOwned?: number;
            readonly cleanupState?: "none" | "pending" | "done" | "failed";
            readonly runtimeMode?: "full-access" | "approval-required";
          }) =>
            Effect.gen(function* () {
              const index = attemptIndex;
              attemptIndex += 1;
              const dispatchId = `att-r7-path-${index}`;
              const threadId = ThreadId.make(`thread-r7-path-${index}`);
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`cmd-r7-path-thread-${index}`),
                threadId,
                projectId: input.projectId,
                title: `R7 dispatch path ${index}`,
                modelSelection: MODEL,
                runtimeMode: input.runtimeMode ?? "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
              });
              const bindingId = `binding-r7-path-${index}`;
              const now = "2026-01-01T00:00:01.000Z";
              const owner = input.member?.instanceId ?? "owner";
              const ownerInstanceId = input.member?.instanceId ?? null;
              yield* sql`
                INSERT INTO room_dispatch_bindings (
                  binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
                  version, closed, state_json, created_at, updated_at
                ) VALUES (
                  ${bindingId}, ${room.id}, ${owner}, ${ownerInstanceId},
                  1, 'run-r7', 1, 1, 0, '{}', ${now}, ${now}
                )
              `;
              yield* sql`
                INSERT INTO room_dispatch_attempts (
                  dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
                  lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
                  thread_owned, worktree_owned, placement_status, cleanup_state, created_at,
                  updated_at
                ) VALUES (
                  ${dispatchId}, ${bindingId}, ${room.id}, ${ownerInstanceId}, 'T1',
                  1, ${input.phase ?? "running"}, ${input.live ?? 1}, NULL, 0, 1, 'null',
                  ${input.projectId}, ${threadId}, ${input.threadOwned ?? 0}, 0, 'placed',
                  ${input.cleanupState ?? "none"}, ${now}, ${now}
                )
              `;
              return { dispatchId, threadId };
            });

          const expectFencedAndTombstoned = (threadId: ThreadId) =>
            Effect.gen(function* () {
              const tombstones = yield* sql`
                SELECT 1 FROM room_deleted_tombstoned_threads WHERE thread_id = ${threadId}
              `;
              assert.lengthOf(tombstones, 1);
              const fences = yield* sql`
                SELECT 1 FROM orchestration_v2_effect_outbox
                WHERE thread_id = ${threadId} AND effect_type = 'thread.stop'
              `;
              assert.isAtLeast(fences.length, 1);
            });

          // 1. RoomMemberService.updateInstance folderAccess-only structural bump.
          const folderNarrowAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projB, phase: "running" }),
            yield* seedAttempt({ member: memberB, projectId: projA, phase: "accepted" }),
            yield* seedAttempt({ member: null, projectId: projA, phase: "running" }),
          ];
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: memberA.instanceId,
            folderAccess: {
              kind: "subset",
              folders: [{ projectId: projA, access: "read-only" }],
            },
            commandId: CommandId.make("cmd-r7-paths-update-instance"),
          });
          for (const attempt of folderNarrowAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }

          // 2. RoomService.setFolderAccess same-value, upgrade, and same-value again.
          yield* rooms.setFolderAccess({
            roomId: room.id,
            projectId: projA,
            access: "read-only",
            commandId: CommandId.make("cmd-r7-paths-folder-readonly-baseline"),
          });
          const sameAccessAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "accepted" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "running" }),
          ];
          yield* rooms.setFolderAccess({
            roomId: room.id,
            projectId: projA,
            access: "read-only",
            commandId: CommandId.make("cmd-r7-paths-folder-same-readonly"),
          });
          for (const attempt of sameAccessAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }
          const upgradeAccessAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "running" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "accepted" }),
          ];
          yield* rooms.setFolderAccess({
            roomId: room.id,
            projectId: projA,
            access: "read-write",
            commandId: CommandId.make("cmd-r7-paths-folder-upgrade"),
          });
          for (const attempt of upgradeAccessAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }
          const sameWriteAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "accepted" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "running" }),
          ];
          yield* rooms.setFolderAccess({
            roomId: room.id,
            projectId: projA,
            access: "read-write",
            commandId: CommandId.make("cmd-r7-paths-folder-same-write"),
          });
          for (const attempt of sameWriteAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }

          // 3. RoomService.updateOrchestration no-op and ceiling raise.
          const orchestration = {
            mode: "router" as const,
            replyPolicy: "mentions" as const,
            handoffLimit: 4,
          };
          const noopOrchestrationAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "running" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "accepted" }),
          ];
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-r7-paths-orchestration-noop"),
          });
          for (const attempt of noopOrchestrationAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "approval-required",
            commandId: CommandId.make("cmd-r7-paths-orchestration-lower"),
          });
          const raiseCeilingAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "accepted" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "running" }),
          ];
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-r7-paths-orchestration-raise"),
          });
          for (const attempt of raiseCeilingAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }

          // 4. RoomService.addMember new-thread and reused-thread branches.
          const tplAdded = yield* templates.create({
            commandId: CommandId.make("cmd-r7-paths-tpl-added"),
            name: "R7PathsAddedBot",
            spec: templateSpec("r7 added"),
          });
          const addMemberNewAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "accepted" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "running" }),
          ];
          yield* rooms.addMember({ roomId: room.id, botId: tplAdded.templateId as never });
          for (const attempt of addMemberNewAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }
          const reusedThread = ThreadId.make("thread-r7-paths-reused");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r7-paths-reused-thread"),
            threadId: reusedThread,
            projectId: projA,
            title: "Reused dispatch path thread",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          const tplReused = yield* templates.create({
            commandId: CommandId.make("cmd-r7-paths-tpl-reused"),
            name: "R7PathsReusedBot",
            spec: templateSpec("r7 reused"),
          });
          const addMemberReuseAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "running" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "accepted" }),
          ];
          yield* rooms.addMember({
            roomId: room.id,
            botId: tplReused.templateId as never,
            threadId: reusedThread,
          });
          for (const attempt of addMemberReuseAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }

          // 6. RoomMemberService.instantiate.
          const tplInst = yield* templates.create({
            commandId: CommandId.make("cmd-r7-paths-tpl-inst"),
            name: "R7PathsInstBot",
            spec: templateSpec("r7 inst"),
          });
          const instantiateAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "running" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "accepted" }),
          ];
          yield* members.instantiate({
            roomId: room.id,
            templateId: tplInst.templateId,
            commandId: CommandId.make("cmd-r7-paths-instantiate"),
          });
          for (const attempt of instantiateAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }

          // 7. RoomMemberService.applyUpgrade fences all members and owner rows.
          const tplUp = yield* templates.create({
            commandId: CommandId.make("cmd-r7-paths-tpl-up"),
            name: "R7PathsUpBot",
            spec: templateSpec("r7 upgrade v1"),
          });
          const memberU = yield* members.instantiate({
            roomId: room.id,
            templateId: tplUp.templateId,
          });
          const memberV = yield* members.instantiate({
            roomId: room.id,
            templateId: tplUp.templateId,
          });
          yield* templates.update({
            commandId: CommandId.make("cmd-r7-paths-tpl-up-v2"),
            templateId: tplUp.templateId,
            expectedHeadVersion: tplUp.headVersion,
            spec: templateSpec("r7 upgrade v2"),
          });
          const applyUpgradeAttempts = [
            yield* seedAttempt({ member: memberU, projectId: projA, phase: "running" }),
            yield* seedAttempt({ member: memberV, projectId: projB, phase: "accepted" }),
            yield* seedAttempt({ member: null, projectId: projA, phase: "running" }),
          ];
          yield* members.applyUpgrade({
            commandId: CommandId.make("cmd-r7-paths-apply-upgrade"),
            roomId: room.id,
            instanceId: memberU.instanceId,
            expectedPinnedVersion: memberU.pinnedVersion,
            resolutions: [],
          });
          for (const attempt of applyUpgradeAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }

          // 8. RoomMemberService.removeInstance fences other members, owner, and stale owned rows.
          const removeInstanceAttempts = [
            yield* seedAttempt({ member: memberA, projectId: projA, phase: "accepted" }),
            yield* seedAttempt({ member: memberB, projectId: projB, phase: "running" }),
            yield* seedAttempt({ member: null, projectId: projA, phase: "running" }),
            yield* seedAttempt({
              member: memberA,
              projectId: projA,
              phase: "running",
              live: 0,
              threadOwned: 1,
              cleanupState: "failed",
            }),
          ];
          yield* members.removeInstance({
            roomId: room.id,
            instanceId: memberB.instanceId,
            commandId: CommandId.make("cmd-r7-paths-remove-instance"),
          });
          for (const attempt of removeInstanceAttempts) {
            yield* expectFencedAndTombstoned(attempt.threadId);
          }
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "refuses every RoomMemberService write on a legacy room while keeping reads available",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "n9-p23-legacy-member-writes-"),
      );
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const projA = ProjectId.make("proj-legacy-member-writes");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "Legacy Member Writes",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
          })).room;
          assert.strictEqual(room.runtimeModeCeiling, "full-access");
          const tpl = yield* templates.create({
            commandId: CommandId.make("cmd-legacy-mw-tpl"),
            name: "LegacyMW",
            spec: {
              persona: "legacy",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: false,
              skills: [],
              seedNotes: [],
            },
          });
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: tpl.templateId,
            commandId: CommandId.make("cmd-legacy-mw-inst"),
          });
          const bot = yield* rooms.createBot({
            name: "legacymwbot",
            persona: "legacy",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
          });
          yield* templates.update({
            commandId: CommandId.make("cmd-legacy-mw-tpl-v2"),
            templateId: tpl.templateId,
            expectedHeadVersion: tpl.headVersion,
            spec: {
              persona: "legacy v2",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: false,
              skills: [],
              seedNotes: [],
            },
          });
          yield* sql`UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${room.id}`;

          const expectLegacyRefusal = <A>(result: Effect.Effect<A, RoomError>) =>
            Effect.gen(function* () {
              const outcome = yield* Effect.result(result);
              assert.strictEqual(outcome._tag, "Failure");
              if (outcome._tag === "Failure") {
                assert.strictEqual(outcome.failure.code, "invalid_request");
                assert.include(outcome.failure.message, "not bound to a project");
              }
            });
          yield* expectLegacyRefusal(
            members.instantiate({
              roomId: room.id,
              templateId: tpl.templateId,
              displayName: "Another",
            }),
          );
          yield* expectLegacyRefusal(members.addBotMember({ roomId: room.id, botId: bot.id }));
          yield* expectLegacyRefusal(
            members.updateInstance({
              roomId: room.id,
              instanceId: member.instanceId,
              displayName: "Renamed",
            }),
          );
          yield* expectLegacyRefusal(
            members.applyUpgrade({
              roomId: room.id,
              instanceId: member.instanceId,
              expectedPinnedVersion: member.pinnedVersion,
              resolutions: [],
            }),
          );
          yield* expectLegacyRefusal(
            members.removeInstance({
              roomId: room.id,
              instanceId: member.instanceId,
            }),
          );
          const instances = yield* members.listInstances(room.id);
          assert.lengthOf(instances, 1);
          assert.strictEqual(instances[0]?.status, "active");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("orchestration ceiling raise updates only eligible active member threads", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-mode-ceiling-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const dispatched: Array<{
      readonly type: string;
      readonly threadId?: ThreadId;
      readonly runtimeMode?: string;
    }> = [];
    const layer = makeHarnessLayer(work, {
      onOrchestratorDispatch: (command) =>
        Effect.sync(() => {
          dispatched.push({
            type: command.type,
            ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
            ...(command.runtimeMode === undefined ? {} : { runtimeMode: command.runtimeMode }),
          });
        }),
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-mode-ceiling");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);

        const tplFull = yield* templates.create({
          commandId: CommandId.make("cmd-mode-ceiling-full-tpl"),
          name: "FullCeilingBot",
          spec: {
            persona: "mode",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const tplApproval = yield* templates.create({
          commandId: CommandId.make("cmd-mode-ceiling-approval-tpl"),
          name: "ApprovalCeilingBot",
          spec: {
            persona: "mode",
            defaultModel: MODEL,
            runtimeModeLimit: "approval-required",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const hostThreadId = ThreadId.make("thread-mode-ceiling-host");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-mode-ceiling-host"),
          threadId: hostThreadId,
          projectId: projA,
          title: "Ceiling Room Host",
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const room = (yield* rooms.createRoom({
          name: "Ceiling Propagation Room",
          projectId: projA,
          hostThreadId,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "approval-required",
          commandId: CommandId.make("cmd-mode-ceiling-room"),
        })).room;
        assert.strictEqual(room.runtimeModeCeiling, "approval-required");

        const addMember = (
          templateId: typeof tplFull.templateId,
          folderAccess:
            | { kind: "all_mounted" }
            | {
                kind: "subset";
                folders: ReadonlyArray<{ projectId: ProjectId; access: "read-only" }>;
              },
        ) => members.instantiate({ roomId: room.id, templateId, folderAccess });
        const addThread = (
          instanceId: RoomMemberInstanceId,
          threadId: ThreadId,
          bindingKind: "mounted" | "scratch",
          runtimeMode: "approval-required" | "auto",
          bindingProjectId: ProjectId = projA,
        ) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-ceiling-thread-${threadId}`),
              threadId,
              projectId: projA,
              title: String(threadId),
              modelSelection: MODEL,
              runtimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
                scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${instanceId}, ${bindingProjectId}, ${bindingKind}, 'active', ${threadId},
                NULL, '2026-01-01T00:00:01.000Z'
              )
            `;
          });

        const instFullA = yield* addMember(tplFull.templateId, { kind: "all_mounted" });
        const tA = ThreadId.make("thread-ceiling-a");
        yield* addThread(instFullA.instanceId, tA, "mounted", "approval-required");
        const tAScratch = ThreadId.make("thread-ceiling-a-scratch");
        yield* addThread(
          instFullA.instanceId,
          tAScratch,
          "scratch",
          "approval-required",
          ProjectId.make("proj-ceiling-scratch"),
        );

        const instApproval = yield* addMember(tplApproval.templateId, { kind: "all_mounted" });
        const tB = ThreadId.make("thread-ceiling-b");
        yield* addThread(instApproval.instanceId, tB, "mounted", "approval-required");

        const instReadOnly = yield* addMember(tplFull.templateId, {
          kind: "subset",
          folders: [{ projectId: projA, access: "read-only" }],
        });
        const tC = ThreadId.make("thread-ceiling-c");
        yield* addThread(instReadOnly.instanceId, tC, "mounted", "approval-required");

        const instManual = yield* addMember(tplFull.templateId, { kind: "all_mounted" });
        const tE = ThreadId.make("thread-ceiling-e");
        yield* addThread(instManual.instanceId, tE, "mounted", "auto");

        const modeOf = (id: ThreadId) =>
          orchestrator
            .getThreadRecords(id, [])
            .pipe(Effect.map((records) => records.thread.runtimeMode));
        const hasSet = (id: ThreadId, mode?: string) =>
          dispatched.some(
            (command) =>
              command.type === "thread.runtime-mode.set" &&
              command.threadId === id &&
              (mode === undefined || command.runtimeMode === mode),
          );

        dispatched.length = 0;
        const orchestration = {
          mode: "router" as const,
          replyPolicy: "mentions" as const,
          handoffLimit: 4,
        };
        yield* rooms.updateOrchestration({
          roomId: room.id,
          orchestration,
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-ceiling-raise"),
        });
        assert.strictEqual(yield* modeOf(tA), "full-access");
        assert.strictEqual(yield* modeOf(tAScratch), "approval-required");
        assert.strictEqual(yield* modeOf(tB), "approval-required");
        assert.strictEqual(yield* modeOf(tC), "approval-required");
        assert.strictEqual(yield* modeOf(tE), "auto");
        assert.isTrue(hasSet(tA, "full-access"));
        for (const guard of [tAScratch, tB, tC, tE]) {
          assert.isFalse(hasSet(guard), String(guard));
        }

        dispatched.length = 0;
        yield* rooms.updateOrchestration({
          roomId: room.id,
          orchestration,
          runtimeModeCeiling: "approval-required",
          commandId: CommandId.make("cmd-ceiling-lower"),
        });
        assert.strictEqual(yield* modeOf(tA), "approval-required");
        assert.strictEqual(yield* modeOf(tE), "approval-required");

        yield* sql`UPDATE rooms SET archived_at = '2026-01-02T00:00:00.000Z' WHERE room_id = ${room.id}`;
        const archivedFailure = yield* rooms
          .updateOrchestration({
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-ceiling-archived"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(archivedFailure.code, "invalid_request");

        yield* sql`UPDATE rooms SET archived_at = NULL, project_binding = 'legacy' WHERE room_id = ${room.id}`;
        const legacyFailure = yield* rooms
          .updateOrchestration({
            roomId: room.id,
            orchestration,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-ceiling-legacy"),
          })
          .pipe(Effect.flip);
        assert.strictEqual(legacyFailure.code, "invalid_request");
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("host approval-required thread caps orchestration and member runtime-mode raises", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-host-mode-guard-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const dispatched: Array<{
      readonly type: string;
      readonly threadId?: ThreadId;
      readonly runtimeMode?: string;
    }> = [];
    const layer = makeHarnessLayer(work, {
      onOrchestratorDispatch: (command) =>
        Effect.sync(() => {
          dispatched.push({
            type: command.type,
            ...(command.threadId === undefined ? {} : { threadId: command.threadId }),
            ...(command.runtimeMode === undefined ? {} : { runtimeMode: command.runtimeMode }),
          });
        }),
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-host-mode-guard");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);

        const template = yield* templates.create({
          commandId: CommandId.make("cmd-host-guard-tpl"),
          name: "HostGuardBot",
          spec: {
            persona: "guard",
            defaultModel: MODEL,
            runtimeModeLimit: "approval-required",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const hostThreadId = ThreadId.make("thread-host-guard-host");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-host-guard-host"),
          threadId: hostThreadId,
          projectId: projA,
          title: "Host Guard Host",
          modelSelection: MODEL,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        const room = (yield* rooms.createRoom({
          name: "Host Guard Room",
          projectId: projA,
          hostThreadId,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "approval-required",
          commandId: CommandId.make("cmd-host-guard-room"),
        })).room;
        const hostRecords = yield* orchestrator.getThreadRecords(room.hostThreadId, []);
        assert.strictEqual(hostRecords.thread.runtimeMode, "approval-required");

        const member = yield* members.instantiate({
          roomId: room.id,
          templateId: template.templateId,
          folderAccess: { kind: "all_mounted" },
        });
        const threadId = ThreadId.make("thread-host-guard-member");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-host-guard-thread"),
          threadId,
          projectId: projA,
          title: String(threadId),
          modelSelection: MODEL,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
            scratch_dir, created_at
          ) VALUES (
            ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
            NULL, '2026-01-01T00:00:01.000Z'
          )
        `;
        const threadMode = () =>
          orchestrator
            .getThreadRecords(threadId, [])
            .pipe(Effect.map((records) => records.thread.runtimeMode));

        dispatched.length = 0;
        yield* rooms.updateOrchestration({
          roomId: room.id,
          orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-host-guard-ceiling"),
        });
        assert.strictEqual(yield* threadMode(), "approval-required");
        assert.isFalse(
          dispatched.some(
            (command) =>
              command.type === "thread.runtime-mode.set" && command.threadId === threadId,
          ),
        );

        dispatched.length = 0;
        yield* members.updateInstance({
          roomId: room.id,
          instanceId: member.instanceId,
          overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
        });
        assert.strictEqual(yield* threadMode(), "approval-required");
        assert.isFalse(
          dispatched.some(
            (command) =>
              command.type === "thread.runtime-mode.set" && command.threadId === threadId,
          ),
        );
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "F029 migration upgrades existing member thread projections read by the orchestrator",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-f029-thread-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-f029-integration");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-f029-integration-tpl"),
            name: "F029IntegrationBot",
            spec: {
              persona: "integration",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const room = (yield* rooms.createRoom({
            name: "F029 Integration Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
            commandId: CommandId.make("cmd-f029-integration-room"),
          })).room;
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
          });
          const threadId = ThreadId.make("thread-f029-integration");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-f029-integration-thread"),
            threadId,
            projectId: projA,
            title: "F029 integration thread",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
            scratch_dir, created_at
          ) VALUES (
            ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
            NULL, '2026-01-01T00:00:01.000Z'
          )
        `;
          yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 29`;
          assert.deepStrictEqual(
            (yield* runHarnessMigrations()).slice(0, 1).map(([, name]) => name),
            ["H029_RoomRuntimeModeCeilingBackfill"],
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
            "full-access",
          );
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("caps newly created member threads by managed policy runtime ceiling", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-managed-thread-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work, {
      managedPolicy: {
        organization: "Acme",
        lockedSettings: [],
        limits: { maxRuntimeMode: "auto" },
      },
      defaultRuntimeMode: "auto",
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-managed-thread");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const template = yield* templates.create({
          commandId: CommandId.make("cmd-managed-thread-tpl"),
          name: "ManagedThreadBot",
          spec: {
            persona: "managed",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const room = (yield* rooms.createRoom({
          name: "Managed Thread Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-managed-thread-room"),
        })).room;
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(room.hostThreadId, [])).thread.runtimeMode,
          "auto",
        );
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET runtime_mode = 'full-access',
              payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
          WHERE thread_id = ${room.hostThreadId}
        `;
        yield* rooms.addMember({ roomId: room.id, botId: template.templateId as never });
        const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_instance_threads WHERE room_id = ${room.id}
        `;
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(ThreadId.make(rows[0]!.thread_id), [])).thread
            .runtimeMode,
          "auto",
        );
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "runtime policy rejects member mode above host and host lowering clamps member threads",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-host-policy-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-host-policy");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-host-policy-tpl"),
            name: "HostPolicyBot",
            spec: {
              persona: "policy",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const room = (yield* rooms.createRoom({
            name: "Host Policy Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-host-policy-room"),
          })).room;
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
          });
          const threadId = ThreadId.make("thread-host-policy-member");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-host-policy-thread"),
            threadId,
            projectId: projA,
            title: String(threadId),
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
              NULL, '2026-01-01T00:00:01.000Z'
            )
          `;
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(room.hostThreadId, [])).thread.runtimeMode,
            "full-access",
          );
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-host-policy-lower-host"),
            threadId: room.hostThreadId,
            runtimeMode: "approval-required",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(room.hostThreadId, [])).thread.runtimeMode,
            "approval-required",
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(ThreadId.make("thread-host-policy-member"), []))
              .thread.runtimeMode,
            "approval-required",
          );
          const direct = yield* orchestrator
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("cmd-host-policy-direct"),
              threadId,
              runtimeMode: "auto",
            })
            .pipe(Effect.flip);
          assert.strictEqual(direct._tag, "OrchestratorRuntimeModeAboveCeilingError");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "archived and legacy room Bot downgrades clamp member threads through the real Orchestrator",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-archived-clamp-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const bots = yield* BotService.BotService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-archived-clamp");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-archived-clamp-tpl"),
            name: "ArchivedClampBot",
            spec: {
              persona: "archived",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const bot = yield* bots.create({
            templateId: template.templateId,
            pinnedVersion: 1,
            name: "ArchivedClampBot",
            copySeedNotes: true,
            overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
          });
          const addMemberThread = (
            roomId: RoomId,
            instanceId: RoomMemberInstanceId,
            threadId: ThreadId,
          ) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`cmd-archived-clamp-${threadId}`),
                threadId,
                projectId: projA,
                title: String(threadId),
                modelSelection: MODEL,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "user",
                creationSource: "web",
              });
              yield* sql`
                INSERT INTO room_instance_threads (
                  room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
                  scratch_dir, created_at
                ) VALUES (
                  ${roomId}, ${instanceId}, ${projA}, 'mounted', 'active', ${threadId},
                  NULL, '2026-01-01T00:00:01.000Z'
                )
              `;
            });
          const createRoomWithBotMember = (name: string, threadId: ThreadId) =>
            Effect.gen(function* () {
              const room = (yield* rooms.createRoom({
                name,
                projectId: projA,
                mountedFolders: [{ projectId: projA, access: "read-write" }],
                replyPolicy: "mentions",
                handoffLimit: 4,
                commandId: CommandId.make(`cmd-archived-clamp-room-${threadId}`),
              })).room;
              const member = yield* members.addBotMember({
                roomId: room.id,
                botId: bot.botId as never,
              });
              yield* addMemberThread(room.id, member.instanceId, threadId);
              return room;
            });
          const archivedThread = ThreadId.make("thread-archived-clamp");
          const archivedRoom = yield* createRoomWithBotMember(
            "Archived Clamp Room",
            archivedThread,
          );
          const legacyThread = ThreadId.make("thread-legacy-clamp");
          const legacyRoom = yield* createRoomWithBotMember("Legacy Clamp Room", legacyThread);
          yield* sql`UPDATE rooms SET archived_at = '2026-01-02T00:00:00.000Z' WHERE room_id = ${archivedRoom.id}`;
          yield* sql`UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${legacyRoom.id}`;
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(archivedThread, [])).thread.runtimeMode,
            "full-access",
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(legacyThread, [])).thread.runtimeMode,
            "full-access",
          );
          yield* bots.update({
            botId: bot.botId,
            overrides: { runtimeModeLimit: { mode: "override", value: "auto" } },
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(archivedThread, [])).thread.runtimeMode,
            "auto",
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(legacyThread, [])).thread.runtimeMode,
            "auto",
          );
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET runtime_mode = 'full-access',
                payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
            WHERE thread_id = ${archivedThread}
          `;
          yield* rooms.unarchive(archivedRoom.id);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(archivedThread, [])).thread.runtimeMode,
            "auto",
          );
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("startup reconciler applies host mode and managed policy ceilings", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-reconcile-ceiling-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work, {
      managedPolicy: {
        organization: "Acme",
        lockedSettings: [],
        limits: { maxRuntimeMode: "auto" },
      },
      defaultRuntimeMode: "auto",
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-reconcile-ceiling");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const template = yield* templates.create({
          commandId: CommandId.make("cmd-reconcile-ceiling-tpl"),
          name: "ReconcileCeilingBot",
          spec: {
            persona: "reconcile",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const room = (yield* rooms.createRoom({
          name: "Reconcile Ceiling Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          commandId: CommandId.make("cmd-reconcile-ceiling-room"),
        })).room;
        const member = yield* members.instantiate({
          roomId: room.id,
          templateId: template.templateId,
          folderAccess: { kind: "all_mounted" },
        });
        const threadId = ThreadId.make("thread-reconcile-ceiling");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-reconcile-ceiling-thread"),
          threadId,
          projectId: projA,
          title: String(threadId),
          modelSelection: MODEL,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
            scratch_dir, created_at
          ) VALUES (
            ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
            NULL, '2026-01-01T00:00:01.000Z'
          )
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET runtime_mode = 'approval-required',
              payload_json = json_set(payload_json, '$.runtimeMode', 'approval-required')
          WHERE thread_id = ${room.hostThreadId}
        `;
        const first = yield* reconcileRoomRuntimeModes();
        assert.deepStrictEqual(first.clamped, [threadId]);
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "approval-required",
        );
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET runtime_mode = 'full-access',
              payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
          WHERE thread_id = ${threadId}
        `;
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET runtime_mode = 'full-access',
              payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
          WHERE thread_id = ${room.hostThreadId}
        `;
        const second = yield* reconcileRoomRuntimeModes();
        assert.deepStrictEqual(second.clamped, [threadId]);
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "auto",
        );
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("bindProject restores runtime mode ceiling sync after a legacy room is bound", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-bind-sync-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work);
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-bind-sync");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const template = yield* templates.create({
          commandId: CommandId.make("cmd-bind-sync-tpl"),
          name: "BindSyncBot",
          spec: {
            persona: "bind",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const room = (yield* rooms.createRoom({
          name: "Bind Sync Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          commandId: CommandId.make("cmd-bind-sync-room"),
        })).room;
        const member = yield* members.instantiate({
          roomId: room.id,
          templateId: template.templateId,
          folderAccess: { kind: "all_mounted" },
        });
        const threadId = ThreadId.make("thread-bind-sync");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-bind-sync-thread"),
          threadId,
          projectId: projA,
          title: String(threadId),
          modelSelection: MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
            scratch_dir, created_at
          ) VALUES (
            ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
            NULL, '2026-01-01T00:00:01.000Z'
          )
        `;
        yield* sql`UPDATE rooms SET project_binding = 'legacy', runtime_mode_ceiling = 'approval-required', paused = 1 WHERE room_id = ${room.id}`;
        yield* sql`UPDATE room_route_state SET paused = 1 WHERE room_id = ${room.id}`;
        yield* rooms.bindProject({
          roomId: room.id,
          projectId: projA,
          access: "read-write",
          commandId: CommandId.make("cmd-bind-sync-bind"),
        });
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "approval-required",
        );
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

interface R4BusyTurn {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runOrdinal: number;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
  interrupted: boolean;
}

const makeBusyProviderAdapter = (
  turns: Map<ThreadId, R4BusyTurn>,
): ProviderAdapter.ProviderAdapterV2["Service"] => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const providerThreadIdFor = (threadId: ThreadId) =>
    ProviderThreadId.make(`provider-thread:${threadId}`);
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId: MODEL.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId: MODEL.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: MODEL.instanceId,
            status: "ready",
            cwd: input.runtimePolicy.cwd ?? "/r4",
            model: MODEL.model,
            capabilities: ClaudeProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: providerThreadIdFor(threadId),
              driver,
              providerInstanceId: MODEL.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native:${threadId}`,
                strength: "strong" as const,
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              const providerTurnId = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
              turns.set(turn.threadId, {
                providerThreadId: turn.providerThread.id,
                providerTurnId,
                runOrdinal: turn.runOrdinal,
                events,
                interrupted: false,
              });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                threadId: turn.threadId,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${turn.attemptId}`,
                    strength: "strong" as const,
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          interruptTurn: (interrupt) =>
            Effect.gen(function* () {
              const record = [...turns.values()].find(
                (entry) => entry.providerThreadId === interrupt.providerThread.id,
              );
              if (record === undefined || record.interrupted) return;
              record.interrupted = true;
              yield* Queue.offer(record.events, {
                type: "turn.terminal",
                driver,
                providerThreadId: record.providerThreadId,
                providerTurnId: record.providerTurnId,
                runOrdinal: record.runOrdinal as never,
                status: "interrupted",
                failure: null,
                threadDisposition: "reusable",
              });
            }),
          steerTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  return adapter;
};

it.effect(
  "R4: host downgrade stops busy member and owner dispatch runs and clamps after terminal",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r4-busy-host-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      assert.isFalse(ClaudeProviderCapabilitiesV2.sessions.supportsRuntimeModeSwitchInSession);
      const turns = new Map<ThreadId, R4BusyTurn>();
      let listCalls = 0;
      const layer = makeHarnessLayer(work, {
        providerAdapters: [makeBusyProviderAdapter(turns)],
        onListRoomMemberThreadsForHost: () => {
          listCalls += 1;
        },
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const projA = ProjectId.make("proj-r4-busy-host");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-r4-busy-tpl"),
            name: "R4BusyBot",
            spec: {
              persona: "busy",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const room = (yield* rooms.createRoom({
            name: "R4 Busy Host Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-r4-busy-room"),
          })).room;
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r4-busy-instance"),
          });
          const memberThread = ThreadId.make("thread-r4-busy-member");
          const ownerThread = ThreadId.make("dispatch-thread:r4-busy-owner");
          const routeGenerationRows = yield* sql<{ readonly route_generation: number }>`
            SELECT route_generation FROM rooms WHERE room_id = ${room.id} LIMIT 1
          `;
          const routeGeneration = routeGenerationRows[0]?.route_generation ?? 0;
          yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-r4-busy', ${room.id}, ${member.instanceId}, ${member.instanceId},
              ${routeGeneration}, 'run-r4', 1, 1, 0, '{}',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
            )
          `;
          yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              'attempt-r4-busy', 'binding-r4-busy', ${room.id}, NULL, 'T1', 1, 'running', 1,
              NULL, 0, ${routeGeneration}, 'null', ${projA}, ${ownerThread},
              'placed', 'none', '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z'
            )
          `;
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${memberThread},
              NULL, '2026-01-01T00:00:01.000Z'
            )
          `;
          for (const threadId of [memberThread, ownerThread]) {
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-r4-create-${threadId}`),
              threadId,
              projectId: projA,
              title: String(threadId),
              modelSelection: MODEL,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
          }
          const waitFor = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            Effect.forkScoped(
              orchestrator.streamDomainEvents.pipe(
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
              ),
            );
          const memberRunning = yield* waitFor(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === memberThread &&
              event.payload.status === "running",
          );
          const ownerRunning = yield* waitFor(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.threadId === ownerThread &&
              event.payload.status === "running",
          );
          for (const threadId of [memberThread, ownerThread]) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`cmd-r4-msg-${threadId}`),
              threadId,
              messageId: MessageId.make(`msg-r4-${threadId}`),
              text: "hold the busy turn",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "user",
              creationSource: "web",
            });
          }
          yield* worker.drain();
          yield* Fiber.join(memberRunning);
          yield* Fiber.join(ownerRunning);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(memberThread, [])).thread.runtimeMode,
            "full-access",
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(ownerThread, [])).thread.runtimeMode,
            "full-access",
          );
          const memberClamped = yield* waitFor(
            (event) =>
              event.type === "thread.runtime-mode-updated" &&
              event.threadId === memberThread &&
              event.payload.runtimeMode === "approval-required",
          );
          const ownerClamped = yield* waitFor(
            (event) =>
              event.type === "thread.runtime-mode-updated" &&
              event.threadId === ownerThread &&
              event.payload.runtimeMode === "approval-required",
          );
          const callsBeforeLower = listCalls;
          const lowerHost = {
            type: "thread.runtime-mode.set" as const,
            commandId: CommandId.make("cmd-r4-lower-host"),
            threadId: room.hostThreadId,
            runtimeMode: "approval-required" as const,
          };
          yield* orchestrator.dispatch(lowerHost);
          assert.isAbove(listCalls, callsBeforeLower);
          const callsAfterFirst = listCalls;
          const replay = yield* orchestrator.dispatch(lowerHost);
          assert.isTrue(replay.replayed === true);
          assert.isAbove(listCalls, callsAfterFirst);
          yield* worker.drain();
          yield* Fiber.join(memberClamped);
          yield* Fiber.join(ownerClamped);
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(memberThread, [])).thread.runtimeMode,
            "approval-required",
          );
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(ownerThread, [])).thread.runtimeMode,
            "approval-required",
          );
          for (const entryThreadId of [memberThread, ownerThread]) {
            const { runs } = yield* orchestrator.getThreadRecords(entryThreadId, ["runs"]);
            assert.isTrue(runs.some((run) => run.status === "interrupted"));
          }
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("R4: startup reconciler clamps owner dispatch worker threads by managed policy", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r4-reconcile-dispatch-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work, {
      managedPolicy: {
        organization: "Acme",
        lockedSettings: [],
        limits: { maxRuntimeMode: "auto" },
      },
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rooms = yield* RoomService.RoomService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-r4-reconcile-dispatch");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "R4 Reconcile Dispatch Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          commandId: CommandId.make("cmd-r4-reconcile-room"),
        })).room;
        const routeGenerationRows = yield* sql<{ readonly route_generation: number }>`
            SELECT route_generation FROM rooms WHERE room_id = ${room.id} LIMIT 1
          `;
        const routeGeneration = routeGenerationRows[0]?.route_generation ?? 0;
        const threadId = ThreadId.make("dispatch-thread:r4-reconcile-owner");
        yield* sql`
            INSERT INTO room_dispatch_bindings (
              binding_id, room_id, owner, owner_instance_id, route_generation, run, plan,
              version, closed, state_json, created_at, updated_at
            ) VALUES (
              'binding-r4-reconcile', ${room.id}, 'rmi:r4-reconcile', 'rmi:r4-reconcile',
              ${routeGeneration}, 'run-r4', 1, 1, 0, '{}',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
            )
          `;
        yield* sql`
            INSERT INTO room_dispatch_attempts (
              dispatch_id, binding_id, room_id, instance_id, task_id, epoch, phase, live,
              lease_owner, lease_epoch, route_generation, route_json, project_id, thread_id,
              placement_status, cleanup_state, created_at, updated_at
            ) VALUES (
              'attempt-r4-reconcile', 'binding-r4-reconcile', ${room.id}, NULL, 'T1', 1, 'running', 1,
              NULL, 0, ${routeGeneration}, 'null', ${projA}, ${threadId}, 'placed', 'none',
              '2026-01-01T00:00:01.000Z', '2026-01-01T00:00:01.000Z'
            )
          `;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-r4-reconcile-thread"),
          threadId,
          projectId: projA,
          title: "R4 reconcile owner",
          modelSelection: MODEL,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "auto",
        );
        yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET runtime_mode = 'full-access',
                payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
            WHERE thread_id = ${threadId}
          `;
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "full-access",
        );
        const reconciled = yield* reconcileRoomRuntimeModes();
        assert.strictEqual(reconciled.scanned, 1);
        assert.deepStrictEqual(reconciled.clamped, [threadId]);
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "auto",
        );
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("R4: placeDelivery fails closed when the host projection is deleted or missing", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r4-host-missing-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work);
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-r4-host-missing");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const template = yield* templates.create({
          commandId: CommandId.make("cmd-r4-host-missing-tpl"),
          name: "R4HostGoneBot",
          spec: {
            persona: "missing",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const room = (yield* rooms.createRoom({
          name: "R4 Host Missing Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-r4-host-missing-room"),
        })).room;
        const member = yield* members.instantiate({
          roomId: room.id,
          templateId: template.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-r4-host-missing-inst"),
        });
        assert.strictEqual(
          (yield* rooms.getRoom(room.id)).room.hostThreadRuntimeMode,
          "full-access",
        );
        yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-01-01T00:00:00.000Z' WHERE thread_id = ${room.hostThreadId}`;
        assert.strictEqual(
          (yield* rooms.getRoom(room.id)).room.hostThreadRuntimeMode,
          "approval-required",
        );
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${room.hostThreadId}`;
        assert.strictEqual(
          (yield* rooms.getRoom(room.id)).room.hostThreadRuntimeMode,
          "approval-required",
        );
        yield* rooms.postHumanMessage({ roomId: room.id, text: "@R4HostGoneBot hello" });
        const memberAfter = yield* members.getInstance(room.id, member.instanceId);
        assert.isNotNull(memberAfter.currentThreadId);
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(memberAfter.currentThreadId!, [])).thread
            .runtimeMode,
          "approval-required",
        );
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("R4: room ceiling lowering fences threads above the host bound", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r4-fence-bound-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const layer = makeHarnessLayer(work, {
      managedPolicy: {
        organization: "Acme",
        lockedSettings: [],
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projA = ProjectId.make("proj-r4-fence-bound");
        yield* insertProjectRow(sql, projA, "Repo A", repoA);
        const template = yield* templates.create({
          commandId: CommandId.make("cmd-r4-fence-tpl"),
          name: "R4FenceBot",
          spec: {
            persona: "fence",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const room = (yield* rooms.createRoom({
          name: "R4 Fence Bound Room",
          projectId: projA,
          mountedFolders: [{ projectId: projA, access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-r4-fence-room"),
        })).room;
        const member = yield* members.instantiate({
          roomId: room.id,
          templateId: template.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-r4-fence-inst"),
        });
        const threadId = ThreadId.make("thread-r4-fence");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-r4-fence-thread"),
          threadId,
          projectId: projA,
          title: "R4 fence",
          modelSelection: MODEL,
          runtimeMode: "auto",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        assert.strictEqual(
          (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
          "auto",
        );
        yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
              NULL, '2026-01-01T00:00:01.000Z'
            )
          `;
        yield* rooms.updateOrchestration({
          roomId: room.id,
          orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
          runtimeModeCeiling: "auto",
          commandId: CommandId.make("cmd-r4-fence-lower"),
        });
        const fenceRows = yield* sql<{ readonly effect_id: string }>`
            SELECT effect_id FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId} AND effect_type = 'thread.stop'
          `;
        assert.isAtLeast(fenceRows.length, 1);
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "R4: external runtime-mode set is rejected on archived and legacy rooms while trusted clamps pass",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r4-external-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projA = ProjectId.make("proj-r4-external");
          yield* insertProjectRow(sql, projA, "Repo A", repoA);
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-r4-external-tpl"),
            name: "R4ExternalBot",
            spec: {
              persona: "external",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const room = (yield* rooms.createRoom({
            name: "R4 External Room",
            projectId: projA,
            mountedFolders: [{ projectId: projA, access: "read-write" }],
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-r4-external-room"),
          })).room;
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-r4-external-inst"),
          });
          const threadId = ThreadId.make("thread-r4-external");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-r4-create-external"),
            threadId,
            projectId: projA,
            title: "R4 external",
            modelSelection: MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
              scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${projA}, 'mounted', 'active', ${threadId},
              NULL, '2026-01-01T00:00:01.000Z'
            )
          `;
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
            "full-access",
          );
          yield* sql`UPDATE rooms SET archived_at = '2026-01-02T00:00:00.000Z' WHERE room_id = ${room.id}`;
          const externalArchived = yield* orchestrator
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("external-archived-down"),
              threadId,
              runtimeMode: "approval-required",
            })
            .pipe(Effect.result);
          assert.strictEqual(externalArchived._tag, "Failure");
          if (externalArchived._tag === "Failure") {
            assert.strictEqual(externalArchived.failure._tag, "OrchestratorDispatchError");
          }
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`room-clamp:${threadId}:approval-required:r4`),
            threadId,
            runtimeMode: "approval-required",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
            "approval-required",
          );
          yield* sql`UPDATE rooms SET archived_at = NULL, project_binding = 'legacy' WHERE room_id = ${room.id}`;
          yield* sql`
            UPDATE orchestration_v2_projection_threads
            SET runtime_mode = 'full-access',
                payload_json = json_set(payload_json, '$.runtimeMode', 'full-access')
            WHERE thread_id = ${threadId}
          `;
          const legacyExternal = yield* orchestrator
            .dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make("external-legacy-down"),
              threadId,
              runtimeMode: "approval-required",
            })
            .pipe(Effect.result);
          assert.strictEqual(legacyExternal._tag, "Failure");
          if (legacyExternal._tag === "Failure") {
            assert.strictEqual(legacyExternal.failure._tag, "OrchestratorDispatchError");
          }
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`bot-clamp:${threadId}:approval-required:r4`),
            threadId,
            runtimeMode: "approval-required",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(threadId, [])).thread.runtimeMode,
            "approval-required",
          );
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "raising a permission limit reaches the threads that follow it, never past the host or a person's own choice",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-raise-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      let busyThread: ThreadId | null = null;
      const layer = makeHarnessLayer(work, {
        onThreadDispatch: (command) =>
          command.type === "thread.runtime-mode.set" && command.threadId === busyThread
            ? Effect.fail(new RoomError({ code: "conflict", message: "busy" }))
            : Effect.void,
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const project = ProjectId.make("proj-raise");
          yield* insertProjectRow(sql, project, "Repo A", repoA);
          const orchestration = {
            mode: "router" as const,
            replyPolicy: "mentions" as const,
            handoffLimit: 4,
          };
          const room = (yield* rooms.createRoom({
            name: "Raise Room",
            projectId: project,
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;

          const addMember = Effect.fnUntraced(function* (
            name: string,
            limit: RuntimeMode,
            threadMode: RuntimeMode,
          ) {
            const template = yield* templates.create({
              commandId: CommandId.make(`cmd-raise-tpl-${name}`),
              name,
              spec: {
                persona: name,
                defaultModel: MODEL,
                runtimeModeLimit: limit,
                allowMcp: true,
                skills: [],
                seedNotes: [],
              },
            });
            const member = yield* members.instantiate({
              roomId: room.id,
              templateId: template.templateId,
              folderAccess: { kind: "all_mounted" },
              commandId: CommandId.make(`cmd-raise-inst-${name}`),
            });
            const threadId = ThreadId.make(`thread-raise-${name}`);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-raise-thread-${name}`),
              threadId,
              projectId: project,
              title: name,
              modelSelection: MODEL,
              runtimeMode: threadMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${member.instanceId}, ${project}, 'mounted', 'active', ${threadId}, NULL,
                '2026-01-01T00:00:01.000Z'
              )
            `;
            return { member, threadId };
          });
          const modeOf = (threadId: ThreadId) =>
            orchestrator
              .getThreadRecords(threadId, [])
              .pipe(Effect.map((records) => records.thread.runtimeMode));
          const setCeiling = (runtimeModeCeiling: RuntimeMode, commandId: string) =>
            rooms.updateOrchestration({
              roomId: room.id,
              orchestration,
              runtimeModeCeiling,
              commandId: CommandId.make(commandId),
            });

          const trusted = yield* addMember("trusted", "full-access", "approval-required");
          const limited = yield* addMember("limited", "approval-required", "approval-required");

          yield* setCeiling("auto-accept-edits", "cmd-raise-1");
          assert.strictEqual(yield* modeOf(trusted.threadId), "auto-accept-edits");
          assert.strictEqual(yield* modeOf(limited.threadId), "approval-required");

          // Created below the room's current limit: a person chose that mode for this thread.
          const lowered = yield* addMember("lowered", "full-access", "approval-required");
          const busy = yield* addMember("busy", "full-access", "auto-accept-edits");
          busyThread = busy.threadId;
          yield* setCeiling("full-access", "cmd-raise-2");
          assert.strictEqual(yield* modeOf(trusted.threadId), "full-access");
          assert.strictEqual(yield* modeOf(lowered.threadId), "approval-required");
          assert.strictEqual(yield* modeOf(busy.threadId), "auto-accept-edits");

          busyThread = null;
          yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: busy.threadId });
          assert.strictEqual(yield* modeOf(busy.threadId), "full-access");

          yield* members.updateInstance({
            roomId: room.id,
            instanceId: limited.member.instanceId,
            overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
            commandId: CommandId.make("cmd-raise-member"),
          });
          assert.strictEqual(yield* modeOf(limited.threadId), "full-access");

          yield* setCeiling("approval-required", "cmd-lower");
          assert.strictEqual(yield* modeOf(trusted.threadId), "approval-required");
          yield* setCeiling("full-access", "cmd-raise-2");
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: limited.member.instanceId,
            overrides: { runtimeModeLimit: { mode: "override", value: "full-access" } },
            commandId: CommandId.make("cmd-raise-member"),
          });
          assert.strictEqual(yield* modeOf(trusted.threadId), "approval-required");
          assert.strictEqual(yield* modeOf(limited.threadId), "approval-required");

          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-raise-host"),
            threadId: ThreadId.make(String(room.hostThreadId)),
            runtimeMode: "auto-accept-edits",
          });
          yield* setCeiling("full-access", "cmd-raise-3");
          assert.strictEqual(yield* modeOf(trusted.threadId), "auto-accept-edits");

          const setMode = (threadId: ThreadId, runtimeMode: RuntimeMode, commandId: string) =>
            orchestrator.dispatch({
              type: "thread.runtime-mode.set",
              commandId: CommandId.make(commandId),
              threadId,
              runtimeMode,
            });
          const runEnds = (threadId: ThreadId) =>
            rooms.observeMemberMessage({ type: "run_terminal", threadId });
          yield* setMode(ThreadId.make(String(room.hostThreadId)), "full-access", "cmd-host-back");

          // Two raises during one run: the thread still follows the limit from before the first.
          yield* setCeiling("approval-required", "cmd-lower-2");
          busyThread = trusted.threadId;
          yield* setCeiling("auto-accept-edits", "cmd-raise-4");
          yield* setCeiling("full-access", "cmd-raise-5");
          assert.strictEqual(yield* modeOf(trusted.threadId), "approval-required");
          busyThread = null;
          yield* runEnds(trusted.threadId);
          assert.strictEqual(yield* modeOf(trusted.threadId), "full-access");

          // A person who picks a mode while a raise waits keeps that mode.
          yield* setCeiling("auto-accept-edits", "cmd-lower-3");
          busyThread = trusted.threadId;
          yield* setCeiling("full-access", "cmd-raise-6");
          busyThread = null;
          yield* setMode(trusted.threadId, "full-access", "cmd-person-1");
          yield* setMode(trusted.threadId, "auto-accept-edits", "cmd-person-2");
          yield* runEnds(trusted.threadId);
          assert.strictEqual(yield* modeOf(trusted.threadId), "auto-accept-edits");

          const upgraded = yield* addMember("upgraded", "approval-required", "approval-required");
          yield* templates.update({
            commandId: CommandId.make("cmd-raise-tpl-v2"),
            templateId: upgraded.member.templateId,
            expectedHeadVersion: upgraded.member.pinnedVersion,
            spec: {
              persona: "upgraded",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          yield* members.applyUpgrade({
            roomId: room.id,
            instanceId: upgraded.member.instanceId,
            expectedPinnedVersion: upgraded.member.pinnedVersion,
            resolutions: [],
          });
          assert.strictEqual(yield* modeOf(upgraded.threadId), "full-access");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect("a raise refused by a busy member is applied after a restart", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-raise-restart-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const project = ProjectId.make("proj-raise-restart");
    const threadOf = (name: string) => ThreadId.make(`thread-restart-${name}`);
    const busyThreads = new Set<ThreadId>([threadOf("done"), threadOf("busy"), threadOf("chosen")]);
    const layer = () =>
      makeHarnessLayer(work, {
        databasePath: NodePath.join(work, "state.sqlite"),
        onThreadDispatch: (command) =>
          command.type === "thread.runtime-mode.set" &&
          command.threadId !== undefined &&
          busyThreads.has(command.threadId)
            ? Effect.fail(new RoomError({ code: "conflict", message: "busy" }))
            : Effect.void,
      });
    const modes = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const read = (name: string) =>
        orchestrator
          .getThreadRecords(threadOf(name), [])
          .pipe(Effect.map((records) => records.thread.runtimeMode));
      return [yield* read("done"), yield* read("busy"), yield* read("chosen")];
    });
    const waiting = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM room_member_pending_mode_raise ORDER BY thread_id
      `;
      return rows.map((row) => row.thread_id);
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* insertProjectRow(sql, project, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "Restart Room",
          projectId: project,
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "approval-required",
        })).room;
        for (const name of ["done", "busy", "chosen"]) {
          const template = yield* templates.create({
            commandId: CommandId.make(`cmd-restart-tpl-${name}`),
            name,
            spec: {
              persona: name,
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make(`cmd-restart-inst-${name}`),
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-restart-thread-${name}`),
            threadId: threadOf(name),
            projectId: project,
            title: name,
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${project}, 'mounted', 'active', ${threadOf(name)}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
        }
        yield* rooms.updateOrchestration({
          roomId: room.id,
          orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-restart-raise"),
        });
        assert.deepStrictEqual(yield* modes, [
          "approval-required",
          "approval-required",
          "approval-required",
        ]);
        // A person changes this thread and changes it back while the raise waits.
        for (const runtimeMode of ["auto", "approval-required"] as const) {
          yield* orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make(`cmd-restart-person-${runtimeMode}`),
            threadId: threadOf("chosen"),
            runtimeMode,
          });
        }
        yield* sql`
          INSERT INTO room_member_pending_mode_raise (
            thread_id, room_id, instance_id, runtime_mode, event_sequence
          ) VALUES ('thread-restart-removed', ${room.id}, 'rmi:gone', 'approval-required', 0)
        `;
        assert.strictEqual((yield* waiting).length, 4);
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer()));

      busyThreads.delete(threadOf("done"));
      busyThreads.delete(threadOf("chosen"));
      yield* Effect.gen(function* () {
        const rooms = yield* RoomService.RoomService;
        yield* Effect.scoped(rooms.start());
        assert.deepStrictEqual(yield* modes, [
          "full-access",
          "approval-required",
          "approval-required",
        ]);
        assert.deepStrictEqual(yield* waiting, [threadOf("busy")]);

        busyThreads.clear();
        yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: threadOf("busy") });
        assert.deepStrictEqual(yield* modes, ["full-access", "full-access", "approval-required"]);
        assert.deepStrictEqual(yield* waiting, []);
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer()));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("a waiting raise survives the archive and leaves with its member or room", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-raise-lifecycle-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const project = ProjectId.make("proj-raise-lifecycle");
    const threadOf = (name: string) => ThreadId.make(`thread-lifecycle-${name}`);
    let busy = true;
    const layer = makeHarnessLayer(work, {
      onThreadDispatch: (command) =>
        command.type === "thread.runtime-mode.set" && busy
          ? Effect.fail(new RoomError({ code: "conflict", message: "busy" }))
          : Effect.void,
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* insertProjectRow(sql, project, "Repo A", repoA);
        const waiting = sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM room_member_pending_mode_raise ORDER BY thread_id
        `.pipe(Effect.map((rows) => rows.map((row) => row.thread_id)));
        const modeOf = (name: string) =>
          orchestrator
            .getThreadRecords(threadOf(name), [])
            .pipe(Effect.map((records) => records.thread.runtimeMode));
        const raisedRoom = Effect.fnUntraced(function* (
          roomName: string,
          names: ReadonlyArray<string>,
        ) {
          const room = (yield* rooms.createRoom({
            name: roomName,
            projectId: project,
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;
          const instances = [];
          for (const name of names) {
            const template = yield* templates.create({
              commandId: CommandId.make(`cmd-lifecycle-tpl-${name}`),
              name,
              spec: {
                persona: name,
                defaultModel: MODEL,
                runtimeModeLimit: "full-access",
                allowMcp: true,
                skills: [],
                seedNotes: [],
              },
            });
            const member = yield* members.instantiate({
              roomId: room.id,
              templateId: template.templateId,
              folderAccess: { kind: "all_mounted" },
              commandId: CommandId.make(`cmd-lifecycle-inst-${name}`),
            });
            instances.push(member.instanceId);
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make(`cmd-lifecycle-thread-${name}`),
              threadId: threadOf(name),
              projectId: project,
              title: name,
              modelSelection: MODEL,
              runtimeMode: "approval-required",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${room.id}, ${member.instanceId}, ${project}, 'mounted', 'active', ${threadOf(name)}, NULL,
                '2026-01-01T00:00:01.000Z'
              )
            `;
          }
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make(`cmd-lifecycle-raise-${roomName}`),
          });
          return { roomId: room.id, instances };
        });

        const archived = yield* raisedRoom("Archived", ["archived"]);
        assert.deepStrictEqual(yield* waiting, [threadOf("archived")]);
        yield* rooms.archive(archived.roomId);
        busy = false;
        yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: threadOf("archived") });
        assert.strictEqual(yield* modeOf("archived"), "approval-required");
        assert.deepStrictEqual(yield* waiting, [threadOf("archived")]);
        yield* rooms.unarchive(archived.roomId);
        assert.strictEqual(yield* modeOf("archived"), "full-access");
        assert.deepStrictEqual(yield* waiting, []);

        busy = true;
        const left = yield* raisedRoom("Leaving", ["first", "second", "third"]);
        assert.strictEqual((yield* waiting).length, 3);
        yield* members.removeInstance({ roomId: left.roomId, instanceId: left.instances[0]! });
        assert.deepStrictEqual(yield* waiting, [threadOf("second"), threadOf("third")]);
        yield* rooms.removeMember({
          roomId: left.roomId,
          memberId: left.instances[1]! as never,
        });
        assert.deepStrictEqual(yield* waiting, [threadOf("third")]);
        yield* rooms.deleteRoom(left.roomId);
        assert.deepStrictEqual(yield* waiting, []);
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect("a waiting raise never exceeds a host downgrade before run_terminal", () =>
  Effect.gen(function* () {
    const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-raise-t4-"));
    const repoA = NodePath.join(work, "repo-a");
    NodeFS.mkdirSync(repoA, { recursive: true });
    const project = ProjectId.make("proj-raise-t4");
    const memberThreadId = ThreadId.make("thread-raise-t4-member");
    let busy = false;
    const layer = makeHarnessLayer(work, {
      onThreadDispatch: (command) =>
        command.type === "thread.runtime-mode.set" && command.threadId === memberThreadId && busy
          ? Effect.fail(new RoomError({ code: "conflict", message: "busy" }))
          : Effect.void,
    });
    try {
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const templates = yield* BotTemplateService.BotTemplateService;
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* insertProjectRow(sql, project, "Repo A", repoA);
        const room = (yield* rooms.createRoom({
          name: "T4 Raise Room",
          projectId: project,
          replyPolicy: "mentions",
          handoffLimit: 4,
          runtimeModeCeiling: "approval-required",
        })).room;
        const hostThreadId = ThreadId.make(String(room.hostThreadId));
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd-t4-host-full"),
          threadId: hostThreadId,
          runtimeMode: "full-access",
        });
        const template = yield* templates.create({
          commandId: CommandId.make("cmd-t4-tpl"),
          name: "alpha",
          spec: {
            persona: "alpha",
            defaultModel: MODEL,
            runtimeModeLimit: "full-access",
            allowMcp: true,
            skills: [],
            seedNotes: [],
          },
        });
        const member = yield* members.instantiate({
          roomId: room.id,
          templateId: template.templateId,
          folderAccess: { kind: "all_mounted" },
          commandId: CommandId.make("cmd-t4-inst"),
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-t4-thread"),
          threadId: memberThreadId,
          projectId: project,
          title: "alpha",
          modelSelection: MODEL,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
          ) VALUES (
            ${room.id}, ${member.instanceId}, ${project}, 'mounted', 'active', ${memberThreadId}, NULL,
            '2026-01-01T00:00:01.000Z'
          )
        `;
        const modeOf = () =>
          orchestrator
            .getThreadRecords(memberThreadId, [])
            .pipe(Effect.map((records) => records.thread.runtimeMode));
        const waitingCount = () =>
          sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_member_pending_mode_raise
            WHERE thread_id = ${memberThreadId}
          `.pipe(Effect.map((rows) => Number(rows[0]?.count ?? 0)));

        // Persist a pending raise to full-access while busy, then downgrade host to auto-accept-edits.
        busy = true;
        yield* rooms.updateOrchestration({
          roomId: room.id,
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-t4-raise-1"),
        });
        assert.strictEqual(yield* modeOf(), "approval-required");
        assert.strictEqual(yield* waitingCount(), 1);

        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd-t4-host-aae"),
          threadId: hostThreadId,
          runtimeMode: "auto-accept-edits",
        });
        busy = false;
        yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: memberThreadId });
        assert.strictEqual(yield* modeOf(), "auto-accept-edits");
        assert.strictEqual(yield* waitingCount(), 0);

        // Repeat with host downgraded all the way to approval-required before run_terminal.
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd-t4-host-full-2"),
          threadId: hostThreadId,
          runtimeMode: "full-access",
        });
        yield* rooms.updateOrchestration({
          roomId: room.id,
          runtimeModeCeiling: "approval-required",
          commandId: CommandId.make("cmd-t4-lower"),
        });
        assert.strictEqual(yield* modeOf(), "approval-required");

        busy = true;
        yield* rooms.updateOrchestration({
          roomId: room.id,
          runtimeModeCeiling: "full-access",
          commandId: CommandId.make("cmd-t4-raise-2"),
        });
        assert.strictEqual(yield* waitingCount(), 1);
        yield* orchestrator.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd-t4-host-supervised"),
          threadId: hostThreadId,
          runtimeMode: "approval-required",
        });
        busy = false;
        yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: memberThreadId });
        assert.strictEqual(yield* modeOf(), "approval-required");
        assert.strictEqual(yield* waitingCount(), 0);
      }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
    } finally {
      NodeFS.rmSync(work, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "observeMemberMessage applies waiting mode raise and pending model sync together under one lock",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-raise-640-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const project = ProjectId.make("proj-raise-640");
      const memberThreadId = ThreadId.make("thread-raise-640-member");
      const nextModel: ModelSelection = {
        instanceId: MODEL.instanceId,
        model: "claude-haiku-4-5",
      };
      let busy = false;
      const dispatchedTypes: Array<string> = [];
      const layer = makeHarnessLayer(work, {
        providerAdapters: [makeBusyProviderAdapter(new Map())],
        extraModels: [nextModel.model],
        onThreadDispatch: (command) => {
          if (
            command.threadId === memberThreadId &&
            (command.type === "thread.runtime-mode.set" ||
              command.type === "thread.model-selection.set")
          ) {
            if (busy) {
              return Effect.fail(new RoomError({ code: "conflict", message: "busy" }));
            }
            dispatchedTypes.push(command.type);
          }
          return Effect.void;
        },
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* insertProjectRow(sql, project, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "Raise + Model Sync Room",
            projectId: project,
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-640-tpl"),
            name: "combo",
            spec: {
              persona: "combo",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-640-inst"),
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-640-thread"),
            threadId: memberThreadId,
            projectId: project,
            title: "combo",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${project}, 'mounted', 'active', ${memberThreadId}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;

          busy = true;
          yield* rooms.updateOrchestration({
            roomId: room.id,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-640-raise"),
          });
          yield* members.updateInstance({
            roomId: room.id,
            instanceId: member.instanceId,
            overrides: { defaultModel: { mode: "override", value: nextModel } },
            commandId: CommandId.make("cmd-640-model"),
          });

          const pendingRaise = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_member_pending_mode_raise
            WHERE thread_id = ${memberThreadId}
          `;
          const pendingModel = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_member_pending_model_sync
            WHERE thread_id = ${memberThreadId}
          `;
          assert.strictEqual(Number(pendingRaise[0]?.count ?? 0), 1);
          assert.strictEqual(Number(pendingModel[0]?.count ?? 0), 1);

          busy = false;
          dispatchedTypes.length = 0;
          yield* rooms.observeMemberMessage({ type: "run_terminal", threadId: memberThreadId });

          const records = yield* orchestrator.getThreadRecords(memberThreadId, []);
          assert.strictEqual(records.thread.runtimeMode, "full-access");
          assert.strictEqual(records.thread.modelSelection.model, nextModel.model);
          assert.deepStrictEqual(dispatchedTypes, [
            "thread.runtime-mode.set",
            "thread.model-selection.set",
          ]);
          const remainingRaise = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_member_pending_mode_raise
            WHERE thread_id = ${memberThreadId}
          `;
          const remainingModel = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_member_pending_model_sync
            WHERE thread_id = ${memberThreadId}
          `;
          assert.strictEqual(Number(remainingRaise[0]?.count ?? 0), 0);
          assert.strictEqual(Number(remainingModel[0]?.count ?? 0), 0);
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "dispatchEntry applies a waiting mode raise before dispatching the next turn without run_terminal",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-raise-dispatch-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const project = ProjectId.make("proj-raise-dispatch");
      const memberThreadId = ThreadId.make("thread-raise-dispatch-member");
      let busy = false;
      const events: Array<string> = [];
      const layer = makeHarnessLayer(work, {
        onThreadDispatch: (command) => {
          if (command.threadId === memberThreadId) {
            if (command.type === "thread.runtime-mode.set" && busy) {
              return Effect.fail(new RoomError({ code: "conflict", message: "busy" }));
            }
            if (command.type === "thread.runtime-mode.set" || command.type === "message.dispatch") {
              events.push(command.type);
            }
          }
          return Effect.void;
        },
      });
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          yield* insertProjectRow(sql, project, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "Dispatch Raise Room",
            projectId: project,
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-disp-tpl"),
            name: "alpha",
            spec: {
              persona: "alpha",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-disp-inst"),
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("cmd-disp-thread"),
            threadId: memberThreadId,
            projectId: project,
            title: "alpha",
            modelSelection: MODEL,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* sql`
            INSERT INTO room_instance_threads (
              room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
            ) VALUES (
              ${room.id}, ${member.instanceId}, ${project}, 'mounted', 'active', ${memberThreadId}, NULL,
              '2026-01-01T00:00:01.000Z'
            )
          `;
          yield* sql`
            UPDATE room_member_instances SET current_thread_id = ${memberThreadId}
            WHERE room_id = ${room.id} AND instance_id = ${member.instanceId}
          `;

          busy = true;
          yield* rooms.updateOrchestration({
            roomId: room.id,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-disp-raise"),
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(memberThreadId, [])).thread.runtimeMode,
            "approval-required",
          );

          // Deliver directly via postHumanMessage -> drainRoom -> dispatchEntry without run_terminal.
          busy = false;
          events.length = 0;
          yield* rooms.postHumanMessage({
            roomId: room.id,
            text: "@alpha check this",
          });
          assert.strictEqual(
            (yield* orchestrator.getThreadRecords(memberThreadId, [])).thread.runtimeMode,
            "full-access",
          );
          assert.deepStrictEqual(events, ["thread.runtime-mode.set", "message.dispatch"]);
          const remaining = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM room_member_pending_mode_raise
            WHERE thread_id = ${memberThreadId}
          `;
          assert.strictEqual(Number(remaining[0]?.count ?? 0), 0);
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);

it.effect(
  "ceiling-only updateOrchestration raises runtimeModeCeiling without overwriting saved orchestration",
  () =>
    Effect.gen(function* () {
      const work = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-room-ceiling-only-"));
      const repoA = NodePath.join(work, "repo-a");
      NodeFS.mkdirSync(repoA, { recursive: true });
      const project = ProjectId.make("proj-ceiling-only");
      const layer = makeHarnessLayer(work);
      try {
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const templates = yield* BotTemplateService.BotTemplateService;
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          yield* insertProjectRow(sql, project, "Repo A", repoA);
          const room = (yield* rooms.createRoom({
            name: "Ceiling Only Room",
            projectId: project,
            replyPolicy: "mentions",
            handoffLimit: 4,
            runtimeModeCeiling: "approval-required",
          })).room;
          const template = yield* templates.create({
            commandId: CommandId.make("cmd-co-tpl"),
            name: "mod",
            spec: {
              persona: "mod",
              defaultModel: MODEL,
              runtimeModeLimit: "full-access",
              allowMcp: true,
              skills: [],
              seedNotes: [],
            },
          });
          const member = yield* members.instantiate({
            roomId: room.id,
            templateId: template.templateId,
            folderAccess: { kind: "all_mounted" },
            commandId: CommandId.make("cmd-co-inst"),
          });
          const groupEngine = {
            mode: "group_engine" as const,
            engineMode: "moderated" as const,
            moderatorInstanceId: member.instanceId,
            maxTurnsPerRound: 6,
          };
          yield* rooms.updateOrchestration({
            roomId: room.id,
            orchestration: groupEngine,
            runtimeModeCeiling: "approval-required",
            commandId: CommandId.make("cmd-co-orch"),
          });
          const updated = (yield* rooms.updateOrchestration({
            roomId: room.id,
            runtimeModeCeiling: "full-access",
            commandId: CommandId.make("cmd-co-lift"),
          })).room;
          assert.strictEqual(updated.runtimeModeCeiling, "full-access");
          assert.deepStrictEqual(updated.orchestration, groupEngine);

          const emptyErr = yield* rooms.updateOrchestration({ roomId: room.id }).pipe(Effect.flip);
          assert.strictEqual(emptyErr.code, "invalid_request");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(layer));
      } finally {
        NodeFS.rmSync(work, { recursive: true, force: true });
      }
    }),
);
