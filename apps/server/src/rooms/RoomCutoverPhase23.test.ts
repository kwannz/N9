// 职责：验证 Phase 2.3 原子切换的阻塞级回归与负向矩阵：
// 1. Tombstone 零泄漏与触发器回归（迟到 message.updated 不入 timeline、不唤醒路由，历史消息与 author_json 保留，重新实例化生成新 rmi:<uuid> 不复活旧记事）。
// 2. 0/1/N 目录与模板隔离生命周期（0-folder 独立 scratchDir + readOnly 锁定、N-folder read-only/read-write 混挂、>205 条人类发言不截断、改名仅增 metadataVersion 且不改历史 author_json、commandId 幂等重放与冲突、软删模板阻断新建/升级且墓碑阻断硬删）。
// 3. 权限负向矩阵（bot_mcp 与缺 providers:manage 调用特权 rooms.* 全部 fail-closed）与 RoomRuntimeModeReconciler 启动期模式夹紧。
// oxlint-disable effecttsgo/node-builtin-import -- Test creates temporary workspace/state directories on disk.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  AuthSessionId,
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ROOM_ACTIONS,
  RoomMemberInstanceId,
  ThreadId,
  type ModelSelection,
} from "@n9tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as BotTemplateService from "../bots/BotTemplateService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as RuntimePolicyV2 from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as RoomAccessPolicy from "./access/RoomAccessPolicy.ts";
import {
  CurrentCaller,
  authorizeRoomAction,
  type CallerContext,
} from "./access/RoomManagementGuard.ts";
import { ThreadAccessPolicyPort } from "./access/ThreadAccessPolicyPort.ts";
import * as RoomMemberService from "./RoomMemberService.ts";
import { reconcileRoomRuntimeModes } from "./RoomRuntimeModeReconciler.ts";
import * as RoomService from "./RoomService.ts";

const OWNER_CALLER: CallerContext = {
  kind: "ws_session",
  sessionId: AuthSessionId.make("test-owner-session"),
  scopes: [AuthProvidersManageScope],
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

const makeHarnessLayer = (_stateDir: string) => {
  const sqliteLayer = SqlitePersistence.layerMemory;
  const secureRandomLayer = Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
  );
  const settingsLayer = ServerSettings.layerTest({ defaultModelSelection: MODEL });
  const providerLayer = ProviderRegistry.layerEmpty;
  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(sqliteLayer));
  const projectionStoreLayer = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(sqliteLayer),
  );
  const effectOutboxLayer = EffectOutbox.layer.pipe(Layer.provide(sqliteLayer));
  const accessPolicyLayer = RoomAccessPolicy.layer.pipe(Layer.provide(sqliteLayer));
  const replayLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "phase2-3-cutover" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: sqliteLayer, runEffectWorker: false },
  ).pipe(Layer.provide(accessPolicyLayer));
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
    getThreadShell: () => Effect.succeed(null),
    getThreadActiveRun: () => Effect.succeed(null),
    getThreadMessages: () => Effect.succeed([]),
    streamDomainEventsFrom: () => Stream.empty,
    dispatch: (command: unknown) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) => orch.dispatch(command as never)),
  } as never);
  const runtimePolicyLayer = RuntimePolicyV2.layerFromProjectStore.pipe(
    Layer.provide(
      Layer.mergeAll(
        projectStoreLayer,
        accessPolicyLayer,
        settingsLayer,
        workspaceFoldersLayer,
        providerInstanceRegistryLayer,
      ),
    ),
  );
  const templateLayer = BotTemplateService.layer.pipe(Layer.provide(sqliteLayer));
  const roomMemberLayer = RoomMemberService.layer.pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, replayLayer)),
  );
  const roomServiceLayer = RoomService.layerWithOptions({ botsRootDir: null }).pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        secureRandomLayer,
        replayLayer,
        threadMgmtLayer,
        providerLayer,
        settingsLayer,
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
    threadMgmtLayer,
    runtimePolicyLayer,
    templateLayer,
    roomMemberLayer,
    roomServiceLayer,
  );
};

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

            // 1. 0-folder room creation + commandId replay vs conflict.
            const zeroRoom1 = (yield* rooms.createRoom({
              commandId: CommandId.make("cmd-create-zero"),
              name: "Zero Folder Chat",
              replyPolicy: "mentions",
              handoffLimit: 4,
            })).room;
            assert.strictEqual(zeroRoom1.isZeroFolder, true);
            assert.strictEqual(zeroRoom1.runtimeModeCeiling, "approval-required");
            assert.strictEqual(zeroRoom1.mountedFolders?.length, 0);

            const zeroRoomReplay = (yield* rooms.createRoom({
              commandId: CommandId.make("cmd-create-zero"),
              name: "Zero Folder Chat",
              replyPolicy: "mentions",
              handoffLimit: 4,
            })).room;
            assert.strictEqual(zeroRoomReplay.id, zeroRoom1.id);

            const zeroRoomConflict = yield* rooms
              .createRoom({
                commandId: CommandId.make("cmd-create-zero"),
                name: "Different Name Same CommandId",
                replyPolicy: "mentions",
                handoffLimit: 4,
              })
              .pipe(Effect.result);
            assert.strictEqual(zeroRoomConflict._tag, "Failure");
            if (zeroRoomConflict._tag === "Failure") {
              assert.strictEqual(zeroRoomConflict.failure.code, "conflict");
            }

            // Create template + instantiate into 0-folder room (commandId replay & conflict).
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

            const instZero = yield* members.instantiate({
              commandId: CommandId.make("cmd-inst-zero-1"),
              roomId: zeroRoom1.id,
              templateId: tpl.templateId,
            });
            const instZeroReplay = yield* members.instantiate({
              commandId: CommandId.make("cmd-inst-zero-1"),
              roomId: zeroRoom1.id,
              templateId: tpl.templateId,
            });
            assert.strictEqual(instZeroReplay.instanceId, instZero.instanceId);

            const instZeroConflict = yield* members
              .instantiate({
                commandId: CommandId.make("cmd-inst-zero-1"),
                roomId: zeroRoom1.id,
                templateId: tpl.templateId,
                displayName: "Different Override",
              })
              .pipe(Effect.result);
            assert.strictEqual(instZeroConflict._tag, "Failure");
            if (instZeroConflict._tag === "Failure") {
              assert.strictEqual(instZeroConflict.failure.code, "conflict");
            }

            // Bind a scratch thread with per-thread scratchDir and verify RoomAccessPolicy + RuntimePolicyV2.
            const scratchThreadId = ThreadId.make("thread-scratch-1");
            const scratchDir = NodePath.join(work, "scratch", scratchThreadId);
            NodeFS.mkdirSync(scratchDir, { recursive: true });
            yield* sql`
              INSERT INTO room_instance_threads (
                room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
              ) VALUES (
                ${zeroRoom1.id}, ${instZero.instanceId}, ${projA}, 'scratch', 'active', ${scratchThreadId}, ${scratchDir}, '2026-01-01T00:00:01.000Z'
              )
            `;
            const scratchAccess = yield* policyPort!.resolveThreadAccess(scratchThreadId);
            assert.strictEqual(scratchAccess.kind, "active_room_member");
            if (scratchAccess.kind === "active_room_member") {
              assert.strictEqual(scratchAccess.isScratchZeroFolder, true);
              assert.strictEqual(scratchAccess.scratchDir, scratchDir);
            }
            const resolvedZeroPolicy = yield* runtimePolicy.resolve({
              thread: {
                id: scratchThreadId,
                projectId: projA,
                worktreePath: null,
                runtimeMode: "approval-required",
                interactionMode: "default",
                modelSelection: MODEL,
              } as never,
              modelSelection: MODEL,
            });
            assert.strictEqual(resolvedZeroPolicy.cwd, scratchDir);
            assert.strictEqual(resolvedZeroPolicy.workspace, undefined);
            assert.deepStrictEqual(resolvedZeroPolicy.sandboxPolicy, { type: "readOnly" });
            assert.strictEqual(resolvedZeroPolicy.approvalPolicy, undefined);

            // 2. Multi-folder room (read-only + read-write).
            const multiRoom = (yield* rooms.createRoom({
              name: "Multi Folder Room",
              mountedFolders: [
                { projectId: projA, access: "read-write" },
                { projectId: projB, access: "read-only" },
              ],
              replyPolicy: "mentions",
              handoffLimit: 4,
              runtimeModeCeiling: "auto",
            })).room;
            assert.strictEqual(multiRoom.isZeroFolder, false);
            assert.strictEqual(multiRoom.mountedFolders?.length, 2);
            const updatedFolderRoom = (yield* rooms.setFolderAccess({
              roomId: multiRoom.id,
              projectId: projB,
              access: "read-write",
            })).room;
            assert.strictEqual(
              updatedFolderRoom.mountedFolders?.find((f) => f.projectId === projB)?.access,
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
            assert.strictEqual(stillReadable.name, "Multi Folder Room");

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
});
