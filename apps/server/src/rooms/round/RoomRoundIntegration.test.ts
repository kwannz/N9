// 职责：端到端验证 RoomService + RoomMemberService + RoomRoundEngine + IsolatedTurnSessionPort 集成，覆盖 3 种引擎模式、r2-w1-01、GE-01、5 类级联停机与 router 模式回归。
// oxlint-disable effecttsgo/node-builtin-import -- Creates isolated temp directory for zero-folder scratch binding.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  AuthSessionId,
  CommandId,
  type ModelSelection,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RoomMemberId,
  RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
  ThreadId,
} from "@n9tools/contracts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import { turnScopedSelectionTransition } from "@n9tools/provider-core/server/selectionTransition";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as BotTemplateService from "../../bots/BotTemplateService.ts";
import * as McpGateway from "../../mcp/McpGateway.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import { ClaudeProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RoomAccessPolicy from "../access/RoomAccessPolicy.ts";
import { CurrentCaller, type CallerContext } from "../access/RoomManagementGuard.ts";
import * as RoomMemberService from "../RoomMemberService.ts";
import * as RoomService from "../RoomService.ts";
import * as RoomWriteLock from "../RoomWriteLock.ts";
import {
  IsolatedTurnSessionPort,
  type IsolatedTurnRequest,
  type IsolatedTurnSessionPortShape,
  layerFromAdapterRegistry as isolatedPortLayerFromAdapterRegistry,
} from "./IsolatedTurnSessionPort.ts";
import { makeRoundAttemptKey, readRoomRoundById } from "./roomRoundStore.ts";
import type { StopReceiptCarrier } from "../RoomStop.ts";

const OWNER_CALLER: CallerContext = {
  kind: "ws_session",
  sessionId: AuthSessionId.make("round-integ-owner"),
  scopes: [AuthProvidersManageScope, "orchestration:read", "orchestration:operate"],
};

const MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-4-5",
};

const providerSnapshotLayer = (selection: ModelSelection) =>
  Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([
      {
        instanceId: selection.instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-01-01T00:00:00.000Z",
        models: [
          {
            slug: selection.model,
            name: selection.model,
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ]),
  } as never);

const makeIntegrationLayer = (input: {
  readonly stateDir: string;
  readonly isolatedPort: IsolatedTurnSessionPortShape;
  readonly mcpRevoked?: Array<string>;
  readonly onStreamDomainEventsSubscribed?: () => void;
  readonly domainEventStream?: Stream.Stream<unknown>;
}) => {
  const sqliteLayer = SqlitePersistence.layerMemory;
  const scratchProjectId = ProjectId.make("proj-round-no-project");
  const scratchBaseDir = NodePath.join(input.stateDir, "scratch");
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
  const settingsLayer = ServerSettings.layerTest({ defaultModelSelection: MODEL });
  const providerLayer = providerSnapshotLayer(MODEL);
  const isolatedPortLayer = Layer.succeed(IsolatedTurnSessionPort, input.isolatedPort);
  const mcpLayer = Layer.mergeAll(
    Layer.succeed(McpSessionRegistry.McpSessionRegistry, {
      revokeThread: (threadId: string) =>
        Effect.sync(() => {
          input.mcpRevoked?.push(threadId);
        }),
    } as never),
    Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
      clearMcpSession: () => Effect.void,
    } as never),
    Layer.succeed(McpGateway.McpGateway, {
      forgetThread: () => Effect.void,
    } as never),
  );

  const stubClaudeAdapter = ProviderAdapter.ProviderAdapterV2.of({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    supportsIsolatedReadOnly: true,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
    openSession: () => Effect.die("effect worker is disabled in this test"),
  });

  const accessPolicyLayer = RoomAccessPolicy.layer.pipe(Layer.provide(sqliteLayer));
  const replayLayer = ProviderReplayHarness.layerWithRegistry(
    { name: "phase2-5-group-engine" },
    ProviderAdapterRegistry.layerFromAdapters([stubClaudeAdapter]),
    { databaseLayer: sqliteLayer, runEffectWorker: false },
  ).pipe(Layer.provide(accessPolicyLayer));

  const threadMgmtLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getThreadShell: (tid: ThreadId) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) =>
        orch.getThreadRecords(tid, []).pipe(
          Effect.map((r) => r.thread),
          Effect.orElseSucceed(() => null),
        ),
      ),
    getThreadRecords: (tid: ThreadId, include: ReadonlyArray<string>) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) =>
        orch.getThreadRecords(tid, include as never),
      ),
    getThreadActiveRun: () => Effect.succeed(null),
    getThreadMessages: () => Effect.succeed([]),
    streamDomainEventsFrom: () =>
      Stream.suspend(() => {
        input.onStreamDomainEventsSubscribed?.();
        return input.domainEventStream ?? Stream.never;
      }),
    dispatch: (command: unknown) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) => orch.dispatch(command as never)),
  } as never);

  const templateLayer = BotTemplateService.layer.pipe(
    Layer.provide(Layer.mergeAll(sqliteLayer, settingsLayer, providerLayer)),
  );
  const roomMemberLayer = RoomMemberService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        sqliteLayer,
        replayLayer,
        writeLockLayer,
        mcpLayer,
        isolatedPortLayer,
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
        replayLayer,
        threadMgmtLayer,
        providerLayer,
        settingsLayer,
        managedFoldersLayer,
        writeLockLayer,
        mcpLayer,
        isolatedPortLayer,
      ),
    ),
  );

  return Layer.mergeAll(
    sqliteLayer,
    replayLayer,
    templateLayer,
    roomMemberLayer,
    roomServiceLayer,
    isolatedPortLayer,
    NodeCrypto.layer,
    settingsLayer,
    providerLayer,
  );
};

const setupGroupRoom = (
  stateDir: string,
  orchestrationFor: (modId: RoomMemberInstanceId) => RoomOrchestrationPolicy,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const templates = yield* BotTemplateService.BotTemplateService;
    const members = yield* RoomMemberService.RoomMemberService;
    const rooms = yield* RoomService.RoomService;
    const now = DateTime.formatIso(yield* DateTime.now);
    const scratchDir = NodePath.join(stateDir, "scratch");
    yield* sql`
      INSERT OR IGNORE INTO projection_projects (
        project_id, title, workspace_root, default_model_selection_json, scripts_json,
        created_at, updated_at, deleted_at
      ) VALUES (
        'proj-round-group', 'Group Repo', ${scratchDir}, NULL, '[]', ${now}, ${now}, NULL
      )
    `;

    const modTpl = yield* templates.create({
      commandId: CommandId.make(`cmd-tpl-mod-${yield* random.uuidV4()}`),
      name: `Mod-${(yield* random.uuidV4()).slice(0, 6)}`,
      spec: {
        persona: "Moderator",
        defaultModel: MODEL,
        runtimeModeLimit: "approval-required",
        allowMcp: false,
        skills: [],
        seedNotes: [],
      },
    });
    const alphaTpl = yield* templates.create({
      commandId: CommandId.make(`cmd-tpl-alpha-${yield* random.uuidV4()}`),
      name: `Alpha-${(yield* random.uuidV4()).slice(0, 6)}`,
      spec: {
        persona: "Alpha engineer",
        defaultModel: MODEL,
        runtimeModeLimit: "approval-required",
        allowMcp: true,
        skills: [],
        seedNotes: [],
      },
    });
    const betaTpl = yield* templates.create({
      commandId: CommandId.make(`cmd-tpl-beta-${yield* random.uuidV4()}`),
      name: `Beta-${(yield* random.uuidV4()).slice(0, 6)}`,
      spec: {
        persona: "Beta reviewer",
        defaultModel: MODEL,
        runtimeModeLimit: "approval-required",
        allowMcp: true,
        skills: [],
        seedNotes: [],
      },
    });

    const roundProjectId = ProjectId.make("proj-round-group");
    const created = yield* rooms.createRoom({
      name: "Wave1 Group Room",
      projectId: roundProjectId,
      mountedFolders: [{ projectId: roundProjectId, access: "read-write" }],
      replyPolicy: "mentions",
      handoffLimit: 8,
      runtimeModeCeiling: "approval-required",
    });
    const roomId = created.room.id;

    const modInst = yield* members.instantiate({
      commandId: CommandId.make(`cmd-inst-mod-${yield* random.uuidV4()}`),
      roomId,
      templateId: modTpl.templateId,
      displayName: "Moderator",
    });
    const alphaInst = yield* members.instantiate({
      commandId: CommandId.make(`cmd-inst-alpha-${yield* random.uuidV4()}`),
      roomId,
      templateId: alphaTpl.templateId,
      displayName: "Alpha",
    });
    const betaInst = yield* members.instantiate({
      commandId: CommandId.make(`cmd-inst-beta-${yield* random.uuidV4()}`),
      roomId,
      templateId: betaTpl.templateId,
      displayName: "Beta",
    });

    yield* rooms.updateOrchestration({
      commandId: CommandId.make(`cmd-orch-${yield* random.uuidV4()}`),
      roomId,
      orchestration: orchestrationFor(modInst.instanceId),
    });

    return {
      roomId,
      modId: modInst.instanceId,
      alphaId: alphaInst.instanceId,
      betaId: betaInst.instanceId,
    };
  });

describe("Wave 1 group-engine integration (RoomService + RoomMemberService)", () => {
  it.effect(
    "drives moderated round through RoomService.postHumanMessage + observeMemberMessage(run_terminal) to r2-w1-01 final summary and keeps router mode unchanged",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-round-integ-mod-"));
      const modCalls: Array<IsolatedTurnRequest> = [];
      let replyIdx = 0;
      let alphaTargetId = "";

      const isolatedPort: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: (req) =>
          Effect.sync(() => {
            modCalls.push(req);
            replyIdx += 1;
            const text =
              replyIdx === 1
                ? JSON.stringify({
                    kind: "next_speaker",
                    instanceId: alphaTargetId,
                    instruction: "Summarize key risks",
                  })
                : JSON.stringify({
                    kind: "conclude",
                    summary: "Integrated final summary after max turns.",
                  });
            return {
              text,
              providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
              providerTurnId: ProviderTurnId.make(`pt:${req.attemptKey}`),
            };
          }),
        stopSessionsForRoom: () => Effect.succeed([]),
      };

      return Effect.gen(function* () {
        const rooms = yield* RoomService.RoomService;
        const { roomId, alphaId } = yield* setupGroupRoom(stateDir, (modId) => ({
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: modId,
          maxTurnsPerRound: 1,
        }));
        alphaTargetId = alphaId;

        const posted = yield* rooms.postHumanMessage({
          roomId,
          text: "Review the rollout plan",
        });
        assert.strictEqual(posted.utteranceNumber, 1);
        assert.strictEqual(modCalls.length, 1);

        const active = yield* rooms.getActiveRound(roomId);
        assert.isNotNull(active, JSON.stringify(yield* rooms.listRounds(roomId)));
        assert.strictEqual(active!.status, "active");
        const speakerTurn = active!.turns.find((t) => t.role === "speaker");
        assert.isDefined(speakerTurn);
        assert.strictEqual(speakerTurn!.instanceId, alphaId);
        assert.isNotNull(speakerTurn!.threadId);
        assert.isNotNull(speakerTurn!.runId);

        // Complete speaker run -> triggers r2-w1-01 moderator_final_decision -> concludes with summary!
        yield* rooms.observeMemberMessage({
          type: "run_terminal",
          threadId: speakerTurn!.threadId!,
          runId: speakerTurn!.runId,
          status: "completed",
        });
        assert.strictEqual(modCalls.length, 2);
        assert.include(modCalls[1]!.prompt, "remainingTurns=0");

        assert.isNull(yield* rooms.getActiveRound(roomId));
        const history = yield* rooms.listRounds(roomId);
        assert.strictEqual(history.length, 1);
        assert.strictEqual(history[0]!.status, "completed");
        assert.strictEqual(history[0]!.budgetState, "moderator_final_decision");
        assert.strictEqual(history[0]!.summary, "Integrated final summary after max turns.");

        // Router mode regression: unchanged routing, zero room_rounds rows created.
        const routerRoom = yield* rooms.createRoom({
          name: "Router Regression Room",
          projectId: ProjectId.make("proj-round-group"),
          mountedFolders: [{ projectId: ProjectId.make("proj-round-group"), access: "read-write" }],
          replyPolicy: "mentions",
          handoffLimit: 8,
          runtimeModeCeiling: "approval-required",
        });
        const routerPost = yield* rooms.postHumanMessage({
          roomId: routerRoom.room.id,
          text: "Hello router",
        });
        assert.strictEqual(routerPost.utteranceNumber, 1);
        assert.strictEqual((yield* rooms.listRounds(routerRoom.room.id)).length, 0);
      }).pipe(
        Effect.provideService(CurrentCaller, OWNER_CALLER),
        Effect.provide(makeIntegrationLayer({ stateDir, isolatedPort })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "cascades round cancellation on stop, archive, updateOrchestration, removeMember, removeInstance, and deleteRoom, and runs GE-01 recovery in RoomService.start()",
    () => {
      const stateDir = NodeFS.mkdtempSync(
        NodePath.join(NodeOS.tmpdir(), "n9-round-integ-cascade-"),
      );
      const mcpRevoked: Array<string> = [];
      const stoppedIsolatedRooms: Array<string> = [];
      let blockModeratorDeferred: Deferred.Deferred<void> | null = null;
      let modEnteredDeferred: Deferred.Deferred<void> | null = null;
      let nextModReply = "";

      const isolatedPort: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: (req) =>
          Effect.gen(function* () {
            if (modEnteredDeferred !== null) {
              yield* Deferred.succeed(modEnteredDeferred, undefined);
            }
            if (blockModeratorDeferred !== null) {
              yield* Deferred.await(blockModeratorDeferred);
            }
            return {
              text: nextModReply,
              providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
              providerTurnId: null,
            };
          }),
        stopSessionsForRoom: (roomId) =>
          Effect.sync(() => {
            stoppedIsolatedRooms.push(roomId);
            return [ProviderSessionId.make(`iso:stopped:${roomId}`)];
          }),
      };

      return Effect.gen(function* () {
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;
        const random = yield* SecureRandom.SecureRandom;

        // 1. stopRoom cancels active round + reports confirmedIsolatedSessions + fences stale run_terminal
        const rStop = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "round_robin",
          moderatorInstanceId: null,
          maxTurnsPerRound: 3,
        }));
        yield* rooms.postHumanMessage({ roomId: rStop.roomId, text: "Start round_robin" });
        const activeBeforeStop = yield* rooms.getActiveRound(rStop.roomId);
        assert.strictEqual(activeBeforeStop?.status, "active");
        const activeTurn = activeBeforeStop!.turns[0]!;

        const stopRes = yield* rooms.stop(rStop.roomId);
        assert.isNull(yield* rooms.getActiveRound(rStop.roomId));
        const afterStop = yield* readRoomRoundById(sql, activeBeforeStop!.roundId);
        assert.strictEqual(afterStop?.status, "cancelled");
        assert.strictEqual(afterStop?.stopReason, "room_stopped");
        assert.include(stoppedIsolatedRooms, rStop.roomId);
        assert.isDefined(stopRes);

        // Stale run_terminal after stop must be fenced (does NOT advance turnsUsed or re-dispatch).
        yield* rooms.observeMemberMessage({
          type: "run_terminal",
          threadId: activeTurn.threadId!,
          runId: activeTurn.runId,
          status: "completed",
        });
        const afterStale = yield* readRoomRoundById(sql, activeBeforeStop!.roundId);
        assert.strictEqual(afterStale?.status, "cancelled");
        assert.strictEqual(afterStale?.turnsUsed, 0);

        // 2. archive cancels needs_user round
        const rArchive = yield* setupGroupRoom(stateDir, (modId) => ({
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: modId,
          maxTurnsPerRound: 2,
        }));
        nextModReply = JSON.stringify({ kind: "needs_user", question: "Need input?" });
        yield* rooms.postHumanMessage({ roomId: rArchive.roomId, text: "Ask user" });
        const needsUserRound = yield* rooms.getActiveRound(rArchive.roomId);
        assert.strictEqual(needsUserRound?.status, "needs_user");

        yield* rooms.archive(rArchive.roomId);
        const afterArchive = yield* readRoomRoundById(sql, needsUserRound!.roundId);
        assert.strictEqual(afterArchive?.status, "cancelled");
        assert.strictEqual(afterArchive?.stopReason, "room_archived");

        // 3. updateOrchestration cancels active round
        const rOrch = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rOrch.roomId, text: "Run free_form" });
        const activeOrch = yield* rooms.getActiveRound(rOrch.roomId);
        assert.strictEqual(activeOrch?.status, "active");

        yield* rooms.updateOrchestration({
          commandId: CommandId.make(`cmd-switch-${yield* random.uuidV4()}`),
          roomId: rOrch.roomId,
          orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 8 },
        });
        const afterOrch = yield* readRoomRoundById(sql, activeOrch!.roundId);
        assert.strictEqual(afterOrch?.status, "cancelled");
        assert.strictEqual(afterOrch?.stopReason, "orchestration_updated");

        // 4. removeMember (active speaker) via RoomService cancels active round
        const rRemSpeaker = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rRemSpeaker.roomId, text: "@Alpha investigate" });
        const activeSpk = yield* rooms.getActiveRound(rRemSpeaker.roomId);
        assert.strictEqual(activeSpk?.turns[0]?.instanceId, rRemSpeaker.alphaId);

        yield* rooms.removeMember({
          roomId: rRemSpeaker.roomId,
          memberId: rRemSpeaker.alphaId as unknown as RoomMemberId,
        });
        const afterRemSpk = yield* readRoomRoundById(sql, activeSpk!.roundId);
        assert.strictEqual(afterRemSpk?.status, "cancelled");
        assert.strictEqual(afterRemSpk?.stopReason, "member_removed");
        assert.isTrue(mcpRevoked.length > 0);

        // 5. removeInstance (moderator) via RoomMemberService cancels in-flight moderated round!
        const rRemMod = yield* setupGroupRoom(stateDir, (modId) => ({
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: modId,
          maxTurnsPerRound: 2,
        }));
        modEnteredDeferred = yield* Deferred.make<void>();
        blockModeratorDeferred = yield* Deferred.make<void>();
        nextModReply = JSON.stringify({ kind: "next_speaker", instanceId: rRemMod.alphaId });

        const postFiber = yield* Effect.forkChild(
          rooms.postHumanMessage({ roomId: rRemMod.roomId, text: "Moderator thinking..." }),
        );
        yield* Deferred.await(modEnteredDeferred);

        const activeMod = yield* rooms.getActiveRound(rRemMod.roomId);
        assert.strictEqual(activeMod?.status, "active");

        yield* members.removeInstance({
          commandId: CommandId.make(`cmd-rem-mod-${yield* random.uuidV4()}`),
          roomId: rRemMod.roomId,
          instanceId: rRemMod.modId,
        });
        yield* Deferred.succeed(blockModeratorDeferred, undefined);
        yield* Fiber.await(postFiber);
        modEnteredDeferred = null;
        blockModeratorDeferred = null;

        const afterRemMod = yield* readRoomRoundById(sql, activeMod!.roundId);
        assert.strictEqual(afterRemMod?.status, "cancelled");
        assert.strictEqual(afterRemMod?.stopReason, "member_removed");

        // 6. deleteRoom cancels & deletes active rounds cleanly
        const rDel = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rDel.roomId, text: "Will delete" });
        assert.isNotNull(yield* rooms.getActiveRound(rDel.roomId));
        yield* rooms.deleteRoom(rDel.roomId);
        const remainingRounds = yield* sql<{ readonly round_id: string }>`
          SELECT round_id FROM room_rounds WHERE room_id = ${rDel.roomId}
        `;
        assert.strictEqual(remainingRounds.length, 0);

        // 7. Startup recovery via RoomService.start(): cancels 0-turn active round (GE-01)
        const rStart = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        const ts = DateTime.formatIso(yield* DateTime.now);
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
          ) VALUES (
            'rnd-start-zero', ${rStart.roomId}, 1, 'free_form',
            2, 0, 'active', 'active', 0, 0,
            'crashed-host', ${ts}, ${ts}, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO room_round_turns (
            turn_id, round_id, room_id, ordinal, role, instance_id, attempt, attempt_key,
            fencing_token, status, created_at, updated_at
          ) VALUES (
            'turn-start-zero', 'rnd-start-zero', ${rStart.roomId}, 0, 'speaker',
            ${rStart.alphaId}, 1,
            ${makeRoundAttemptKey({
              roundId: "rnd-start-zero",
              ordinal: 0,
              role: "speaker",
              instanceId: rStart.alphaId,
              attempt: 1,
            })},
            0, 'running', ${ts}, ${ts}
          )
        `;

        yield* rooms.start().pipe(Effect.scoped);
        const afterStart = yield* readRoomRoundById(sql, "rnd-start-zero");
        assert.strictEqual(afterStart?.status, "cancelled");
        assert.strictEqual(afterStart?.stopReason, "recovery_zero_turn");
        assert.strictEqual(afterStart?.routeGeneration, 1);
      }).pipe(
        Effect.provideService(CurrentCaller, OWNER_CALLER),
        Effect.provide(makeIntegrationLayer({ stateDir, isolatedPort, mcpRevoked })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "shares one memoized RoomWriteLock + IsolatedTurnSessionPort across RoomService and RoomMemberService in production build order so removeInstance interrupts a live isolated moderator",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-round-prod-wire-"));
      return Effect.gen(function* () {
        const modStarted = yield* Deferred.make<void>();
        const modInterrupted = yield* Deferred.make<void>();

        const sqliteLayer = SqlitePersistence.layerMemory;
        const scratchProjectId = ProjectId.make("proj-round-no-project");
        const scratchBaseDir = NodePath.join(stateDir, "scratch");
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

        const hangingClaudeAdapter = ProviderAdapter.ProviderAdapterV2.of({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          supportsIsolatedReadOnly: true,
          getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
          planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
          openSession: (openInput) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              const eventsQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
              yield* Effect.addFinalizer(() =>
                Deferred.succeed(modInterrupted, undefined).pipe(Effect.ignore),
              );
              const providerSession = {
                id: openInput.providerSessionId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                driver: ProviderDriverKind.make("claudeAgent"),
                status: "ready",
                cwd: openInput.runtimePolicy.cwd ?? "/tmp",
                model: openInput.modelSelection.model,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              } as unknown as OrchestrationV2ProviderSession;
              const providerThread = {
                id: ProviderThreadId.make(`pt:${openInput.providerSessionId}`),
                threadId: openInput.threadId,
                providerSessionId: openInput.providerSessionId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeThreadId: `native:${openInput.providerSessionId}`,
                status: "ready",
                createdAt: now,
                updatedAt: now,
              } as unknown as OrchestrationV2ProviderThread;
              return {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                driver: ProviderDriverKind.make("claudeAgent"),
                providerSessionId: openInput.providerSessionId,
                providerSession,
                events: Stream.fromQueue(eventsQueue),
                ensureThread: () => Effect.succeed(providerThread),
                resumeThread: () => Effect.succeed(providerThread),
                startTurn: () => Deferred.succeed(modStarted, undefined).pipe(Effect.asVoid),
                steerTurn: () => Effect.void,
                interruptTurn: () => Effect.void,
                respondToRuntimeRequest: () => Effect.void,
                readThreadSnapshot: () => Effect.die("unused"),
                rollbackThread: () => Effect.die("unused"),
                forkThread: () => Effect.die("unused"),
              } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
            }),
        });

        const adapterRegistryLayer = ProviderAdapterRegistry.layerFromAdapters([
          hangingClaudeAdapter,
        ]);
        const accessPolicyLayer = RoomAccessPolicy.layer.pipe(Layer.provide(sqliteLayer));
        const replayLayer = ProviderReplayHarness.layerWithRegistry(
          { name: "phase2-5-prod-wire" },
          adapterRegistryLayer,
          { databaseLayer: sqliteLayer, runEffectWorker: false },
        ).pipe(Layer.provide(accessPolicyLayer));
        const threadMgmtLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (tid: ThreadId) =>
            Effect.flatMap(Orchestrator.OrchestratorV2, (orch) =>
              orch.getThreadRecords(tid, []).pipe(
                Effect.map((r) => r.thread),
                Effect.orElseSucceed(() => null),
              ),
            ),
          getThreadRecords: (tid: ThreadId, include: ReadonlyArray<string>) =>
            Effect.flatMap(Orchestrator.OrchestratorV2, (orch) =>
              orch.getThreadRecords(tid, include as never),
            ),
          getThreadActiveRun: () => Effect.succeed(null),
          getThreadMessages: () => Effect.succeed([]),
          streamDomainEventsFrom: () => Stream.never,
          dispatch: (command: unknown) =>
            Effect.flatMap(Orchestrator.OrchestratorV2, (orch) => orch.dispatch(command as never)),
        } as never);

        // Mirror RuntimeLayer.layerProduction exact build order:
        // 1. Shared RoomWriteLock.layer + IsolatedTurnSessionPort.layerFromAdapterRegistry built BEFORE
        //    the early RoomService.layer consumer (ScheduledTaskService) and BEFORE layerRoomRouter.
        // 2. RoomService.layer is memoized by the early consumer BEFORE RoomMemberService.layer builds.
        const sharedRoomInfra = Layer.mergeAll(
          RoomWriteLock.layer,
          isolatedPortLayerFromAdapterRegistry,
        );
        const earlyRoomConsumer = Layer.effectDiscard(RoomService.RoomService).pipe(
          Layer.provide(
            RoomService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  sharedRoomInfra,
                  managedFoldersLayer,
                  threadMgmtLayer,
                  ServerSettings.layerTest({ defaultModelSelection: MODEL }),
                  providerSnapshotLayer(MODEL),
                ),
              ),
            ),
          ),
        );
        const routerLikeLayer = Layer.mergeAll(
          RoomService.layer,
          RoomMemberService.layer,
          BotTemplateService.layer,
        ).pipe(
          Layer.provideMerge(sharedRoomInfra),
          Layer.provide(managedFoldersLayer),
          Layer.provide(threadMgmtLayer),
          Layer.provide(ServerSettings.layerTest({ defaultModelSelection: MODEL })),
          Layer.provide(providerSnapshotLayer(MODEL)),
        );

        const prodLikeLayer = Layer.mergeAll(routerLikeLayer, earlyRoomConsumer).pipe(
          Layer.provideMerge(sharedRoomInfra),
          Layer.provideMerge(adapterRegistryLayer),
          Layer.provideMerge(
            Layer.mergeAll(
              sqliteLayer,
              replayLayer,
              providerSnapshotLayer(MODEL),
              ServerSettings.layerTest({ defaultModelSelection: MODEL }),
              NodeCrypto.layer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const rooms = yield* RoomService.RoomService;
          const members = yield* RoomMemberService.RoomMemberService;
          const sql = yield* SqlClient.SqlClient;
          const random = yield* SecureRandom.SecureRandom;

          const { roomId, modId } = yield* setupGroupRoom(stateDir, (mId) => ({
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: mId,
            maxTurnsPerRound: 2,
          }));

          const postFiber = yield* Effect.forkChild(
            rooms.postHumanMessage({ roomId, text: "Run real isolated moderator" }),
          );
          yield* Deferred.await(modStarted);

          const activeBefore = yield* rooms.getActiveRound(roomId);
          assert.strictEqual(activeBefore?.status, "active");

          // removeInstance MUST interrupt the real in-flight isolated session started via RoomService.
          const removed = yield* members.removeInstance({
            commandId: CommandId.make(`cmd-prod-rem-${yield* random.uuidV4()}`),
            roomId,
            instanceId: modId,
          });
          yield* Deferred.await(modInterrupted);

          const stopReceipt = (removed as StopReceiptCarrier<typeof removed>).receipt;
          assert.isDefined(stopReceipt);
          assert.strictEqual(stopReceipt.confirmedIsolatedSessions.length, 1);

          // The postHumanMessage fiber must settle cleanly (typed error handled inside engine, never an uncaught Interrupt).
          const postExit = yield* Fiber.await(postFiber);
          assert.isTrue(Exit.isSuccess(postExit));

          const after = yield* readRoomRoundById(sql, activeBefore!.roundId);
          assert.strictEqual(after?.status, "cancelled");
          assert.strictEqual(after?.stopReason, "member_removed");
        }).pipe(Effect.provideService(CurrentCaller, OWNER_CALLER), Effect.provide(prodLikeLayer));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "atomically rolls back postHumanMessage on startRound failure, cancels+stops isolated sessions on removeFolder/updateInstance/replay, gates router-only paths, and subscribes in start() before deferred recovery",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-round-r2-integ-"));
      const folderADir = NodePath.join(stateDir, "folder-a");
      const folderBDir = NodePath.join(stateDir, "folder-b");
      NodeFS.mkdirSync(folderADir, { recursive: true });
      NodeFS.mkdirSync(folderBDir, { recursive: true });

      const stoppedIsolatedRooms: Array<string> = [];
      let streamSubscribed = false;
      let streamSubscribedBeforeRecoveryRun: boolean | null = null;
      let recoveryModEntered: Deferred.Deferred<void> | null = null;
      let recoveryModRelease: Deferred.Deferred<void> | null = null;

      const isolatedPort: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: (req) =>
          Effect.gen(function* () {
            if (req.roundId === "rnd-async-recovery") {
              streamSubscribedBeforeRecoveryRun = streamSubscribed;
              if (recoveryModEntered !== null) {
                yield* Deferred.succeed(recoveryModEntered, undefined);
              }
              if (recoveryModRelease !== null) {
                yield* Deferred.await(recoveryModRelease);
              }
              return {
                text: JSON.stringify({ kind: "conclude", summary: "Async recovered summary." }),
                providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
                providerTurnId: null,
              };
            }
            return {
              text: JSON.stringify({ kind: "conclude", summary: "ok" }),
              providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
              providerTurnId: null,
            };
          }),
        stopSessionsForRoom: (roomId) =>
          Effect.sync(() => {
            stoppedIsolatedRooms.push(roomId);
            return [ProviderSessionId.make(`iso:stopped:${roomId}`)];
          }),
      };

      return Effect.gen(function* () {
        const rooms = yield* RoomService.RoomService;
        const members = yield* RoomMemberService.RoomMemberService;
        const sql = yield* SqlClient.SqlClient;
        const random = yield* SecureRandom.SecureRandom;
        const now = DateTime.formatIso(yield* DateTime.now);

        yield* sql`
          INSERT OR IGNORE INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json, scripts_json,
            created_at, updated_at, deleted_at
          ) VALUES
            ('proj-a', 'Folder A', ${folderADir}, NULL, '[]', ${now}, ${now}, NULL),
            ('proj-b', 'Folder B', ${folderBDir}, NULL, '[]', ${now}, ${now}, NULL)
        `;

        // 1. Atomic postHumanMessage rollback: when active round exists, failed post must NOT
        //    persist an orphaned utterance or burn the commandId receipt.
        const rAtomic = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "round_robin",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rAtomic.roomId, text: "First round" });
        const retryCmdId = `cmd-atomic-retry-${yield* random.uuidV4()}`;
        const conflictExit = yield* Effect.exit(
          rooms.postHumanMessage({
            roomId: rAtomic.roomId,
            text: "Should roll back cleanly",
            commandId: retryCmdId,
          }),
        );
        assert.isTrue(Exit.isFailure(conflictExit));
        const utterancesAfterFail = yield* sql<{ readonly utterance_number: number }>`
          SELECT utterance_number FROM room_human_utterances WHERE room_id = ${rAtomic.roomId}
        `;
        assert.strictEqual(
          utterancesAfterFail.length,
          1,
          "failed post must not leave orphan utterance",
        );

        // Stop active round, then retry with the EXACT same commandId -> must succeed (not burned!).
        yield* rooms.stop(rAtomic.roomId);
        const retried = yield* rooms.postHumanMessage({
          roomId: rAtomic.roomId,
          text: "Should roll back cleanly",
          commandId: retryCmdId,
        });
        assert.strictEqual(retried.utteranceNumber, 2);
        assert.isNotNull(yield* rooms.getActiveRound(rAtomic.roomId));

        // 2. Router-only entry points are gated in group_engine mode (no extra drainRoom runs).
        const hbUpdateExit = yield* Effect.exit(
          rooms.updateMemberHeartbeat({
            roomId: rAtomic.roomId,
            memberId: rAtomic.alphaId as unknown as RoomMemberId,
            heartbeat: { enabled: true, preset: "every-2h", weekdaysOnly: false },
          }),
        );
        assert.isTrue(Exit.isFailure(hbUpdateExit));
        const hbNowExit = yield* Effect.exit(
          rooms.runHeartbeatNow({
            roomId: rAtomic.roomId,
            memberId: rAtomic.alphaId as unknown as RoomMemberId,
          }),
        );
        assert.isTrue(Exit.isFailure(hbNowExit));
        const activeSpeakerThread = (yield* rooms.getActiveRound(rAtomic.roomId))!.turns[0]!
          .threadId!;
        const askExit = yield* Effect.exit(
          rooms.ask({
            room: rAtomic.roomId,
            target: "Beta",
            question: "Bypass group engine?",
            threadId: activeSpeakerThread,
          }),
        );
        assert.isTrue(Exit.isFailure(askExit));

        // 3. setFolderAccess downgrade cancels active round and calls stopSessionsForRoom.
        const rFolder = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rFolder.roomId, text: "Work with folders" });
        const folderRound = yield* rooms.getActiveRound(rFolder.roomId);
        assert.strictEqual(folderRound?.status, "active");
        stoppedIsolatedRooms.length = 0;

        yield* rooms.setFolderAccess({
          commandId: CommandId.make(`cmd-rm-folder-${yield* random.uuidV4()}`),
          roomId: rFolder.roomId,
          projectId: ProjectId.make("proj-round-group"),
          access: "read-only",
        });
        const afterRmFolder = yield* readRoomRoundById(sql, folderRound!.roundId);
        assert.strictEqual(afterRmFolder?.status, "cancelled");
        assert.strictEqual(afterRmFolder?.stopReason, "room_folder_access_downgraded");
        assert.include(stoppedIsolatedRooms, rFolder.roomId);

        // 4. updateInstance narrowing folderAccess cancels active round and calls stopSessionsForRoom.
        const rNarrow = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rNarrow.roomId, text: "@Alpha inspect" });
        const narrowRound = yield* rooms.getActiveRound(rNarrow.roomId);
        assert.strictEqual(narrowRound?.status, "active");
        stoppedIsolatedRooms.length = 0;

        yield* members.updateInstance({
          commandId: CommandId.make(`cmd-narrow-${yield* random.uuidV4()}`),
          roomId: rNarrow.roomId,
          instanceId: rNarrow.alphaId,
          folderAccess: {
            kind: "subset",
            folders: [{ projectId: ProjectId.make("proj-round-group"), access: "read-only" }],
          },
        });
        const afterNarrow = yield* readRoomRoundById(sql, narrowRound!.roundId);
        assert.strictEqual(afterNarrow?.status, "cancelled");
        assert.strictEqual(afterNarrow?.stopReason, "member_folder_access_narrowed");
        assert.include(stoppedIsolatedRooms, rNarrow.roomId);

        // 5. Idempotent replay of updateOrchestration & removeInstance STILL invokes stopSessionsForRoom.
        const rReplay = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rReplay.roomId, text: "@Alpha replay test" });
        const orchReplayCmd = CommandId.make(`cmd-orch-replay-${yield* random.uuidV4()}`);
        stoppedIsolatedRooms.length = 0;
        yield* rooms.updateOrchestration({
          commandId: orchReplayCmd,
          roomId: rReplay.roomId,
          orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 8 },
        });
        assert.strictEqual(stoppedIsolatedRooms.filter((id) => id === rReplay.roomId).length, 1);
        // Replay with identical commandId MUST still invoke stopSessionsForRoom!
        yield* rooms.updateOrchestration({
          commandId: orchReplayCmd,
          roomId: rReplay.roomId,
          orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 8 },
        });
        assert.strictEqual(stoppedIsolatedRooms.filter((id) => id === rReplay.roomId).length, 2);

        const rRemReplay = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: rRemReplay.roomId, text: "@Alpha remove replay" });
        const remReplayCmd = CommandId.make(`cmd-rem-replay-${yield* random.uuidV4()}`);
        stoppedIsolatedRooms.length = 0;
        yield* members.removeInstance({
          commandId: remReplayCmd,
          roomId: rRemReplay.roomId,
          instanceId: rRemReplay.alphaId,
        });
        assert.strictEqual(stoppedIsolatedRooms.filter((id) => id === rRemReplay.roomId).length, 1);
        // Replay removeInstance with identical commandId MUST still invoke stopSessionsForRoom!
        yield* members.removeInstance({
          commandId: remReplayCmd,
          roomId: rRemReplay.roomId,
          instanceId: rRemReplay.alphaId,
        });
        assert.strictEqual(stoppedIsolatedRooms.filter((id) => id === rRemReplay.roomId).length, 2);

        // 6. RoomService.start() subscribes to streamDomainEventsFrom BEFORE deferred recovery runs
        //    and returns without blocking on a slow recovered moderator call.
        const rStartAsync = yield* setupGroupRoom(stateDir, (modId) => ({
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: modId,
          maxTurnsPerRound: 1,
        }));
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
          ) VALUES (
            'rnd-async-recovery', ${rStartAsync.roomId}, 1, 'moderated', ${rStartAsync.modId},
            1, 1, 'active', 'moderator_final_decision', 2, 0,
            'dead-server', ${now}, ${now}, ${now}, ${now}
          )
        `;
        recoveryModEntered = yield* Deferred.make<void>();
        recoveryModRelease = yield* Deferred.make<void>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            // start() must return immediately EVEN THOUGH recoveryModRelease has not been resolved!
            yield* rooms.start();
            yield* Deferred.await(recoveryModEntered!);
            assert.strictEqual(
              streamSubscribedBeforeRecoveryRun,
              true,
              "streamDomainEventsFrom must be subscribed before deferred recovery runs",
            );
            yield* Deferred.succeed(recoveryModRelease!, undefined);
            const recovered = yield* Effect.yieldNow.pipe(
              Effect.andThen(readRoomRoundById(sql, "rnd-async-recovery")),
              Effect.filterOrFail(
                (snap): snap is NonNullable<typeof snap> => snap?.status === "completed",
                () => "waiting_for_async_recovery_completion" as const,
              ),
              Effect.retry({ times: 200 }),
            );
            assert.strictEqual(recovered.status, "completed");
            assert.strictEqual(recovered.summary, "Async recovered summary.");
          }),
        );
      }).pipe(
        Effect.provideService(CurrentCaller, OWNER_CALLER),
        Effect.provide(
          makeIntegrationLayer({
            stateDir,
            isolatedPort,
            onStreamDomainEventsSubscribed: () => {
              streamSubscribed = true;
            },
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "stale updateOrchestration replay does not kill a newly launched group_engine moderator, and RoomService.start() isolates per-event stream errors",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-round-r3-replay-"));
      const stoppedIsolatedRooms: Array<string> = [];
      let round2ModEntered: Deferred.Deferred<void> | null = null;
      let round2ModRelease: Deferred.Deferred<void> | null = null;
      let round2ModActive = false;

      const isolatedPort: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: (req) =>
          Effect.gen(function* () {
            if (round2ModEntered !== null && round2ModRelease !== null) {
              round2ModActive = true;
              yield* Deferred.succeed(round2ModEntered, undefined);
              yield* Deferred.await(round2ModRelease);
              round2ModActive = false;
              return {
                text: JSON.stringify({
                  kind: "conclude",
                  summary: "Round 2 survived stale replay.",
                }),
                providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
                providerTurnId: null,
              };
            }
            return {
              text: JSON.stringify({
                kind: "needs_user",
                question: "Initial round question",
              }),
              providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
              providerTurnId: null,
            };
          }),
        stopSessionsForRoom: (roomId) =>
          Effect.sync(() => {
            stoppedIsolatedRooms.push(roomId);
            return [ProviderSessionId.make(`iso:stopped:${roomId}`)];
          }),
      };

      return Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<unknown>();
        yield* Effect.gen(function* () {
          const rooms = yield* RoomService.RoomService;
          const sql = yield* SqlClient.SqlClient;
          const random = yield* SecureRandom.SecureRandom;

          // 1. Stale updateOrchestration replay after switching back to group_engine MUST NOT kill Round 2's moderator!
          const { roomId, modId } = yield* setupGroupRoom(stateDir, (mId) => ({
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: mId,
            maxTurnsPerRound: 2,
          }));

          // Start Round 1 (enters needs_user).
          yield* rooms.postHumanMessage({ roomId, text: "Start Round 1" });
          const round1 = yield* rooms.getActiveRound(roomId);
          assert.strictEqual(round1?.status, "needs_user");

          // Command 1: switch to router -> cancels Round 1, bumps route_generation, stops isolated sessions.
          const staleCmdId = CommandId.make(`cmd-stale-to-router-${yield* random.uuidV4()}`);
          stoppedIsolatedRooms.length = 0;
          yield* rooms.updateOrchestration({
            commandId: staleCmdId,
            roomId,
            orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 8 },
          });
          assert.strictEqual(stoppedIsolatedRooms.filter((id) => id === roomId).length, 1);

          // Command 2: switch back to group_engine (moderated) -> bumps route_generation past staleCmdId!
          yield* rooms.updateOrchestration({
            commandId: CommandId.make(`cmd-back-to-ge-${yield* random.uuidV4()}`),
            roomId,
            orchestration: {
              mode: "group_engine",
              engineMode: "moderated",
              moderatorInstanceId: modId,
              maxTurnsPerRound: 2,
            },
          });

          // Launch Round 2 with a live in-flight isolated moderator.
          round2ModEntered = yield* Deferred.make<void>();
          round2ModRelease = yield* Deferred.make<void>();
          const round2Fiber = yield* Effect.forkChild(
            rooms.postHumanMessage({ roomId, text: "Start Round 2" }),
          );
          yield* Deferred.await(round2ModEntered);
          assert.isTrue(round2ModActive);

          // Replay stale Command 1 -> MUST NOT invoke stopSessionsForRoom or kill Round 2's live moderator!
          stoppedIsolatedRooms.length = 0;
          yield* rooms.updateOrchestration({
            commandId: staleCmdId,
            roomId,
            orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 8 },
          });
          assert.strictEqual(
            stoppedIsolatedRooms.filter((id) => id === roomId).length,
            0,
            "stale updateOrchestration replay must not call stopSessionsForRoom after newer route_generation",
          );
          assert.isTrue(round2ModActive, "Round 2 live moderator must remain running");

          // Release Round 2's moderator and verify clean completion.
          yield* Deferred.succeed(round2ModRelease, undefined);
          yield* Fiber.join(round2Fiber);
          const roundsAfter = yield* rooms.listRounds(roomId);
          assert.strictEqual(roundsAfter[0]?.status, "completed");
          assert.strictEqual(roundsAfter[0]?.summary, "Round 2 survived stale replay.");

          // 2. RoomService.start() isolates per-event errors in Stream.runForEach and keeps consuming later events!
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* rooms.start();

              const rBroken = yield* setupGroupRoom(stateDir, () => ({
                mode: "group_engine",
                engineMode: "round_robin",
                moderatorInstanceId: null,
                maxTurnsPerRound: 1,
              }));
              yield* rooms.postHumanMessage({ roomId: rBroken.roomId, text: "Trigger RoomError" });
              const brokenRound = yield* rooms.getActiveRound(rBroken.roomId);
              assert.isNotNull(brokenRound);
              const brokenTurn = brokenRound!.turns[0]!;

              const rStream = yield* setupGroupRoom(stateDir, () => ({
                mode: "group_engine",
                engineMode: "round_robin",
                moderatorInstanceId: null,
                maxTurnsPerRound: 1,
              }));
              yield* rooms.postHumanMessage({
                roomId: rStream.roomId,
                text: "Run stream resilience",
              });
              const activeStreamRound = yield* rooms.getActiveRound(rStream.roomId);
              assert.isNotNull(activeStreamRound);
              const spkTurn = activeStreamRound!.turns[0]!;

              // Force Event 1's UPDATE in rBroken to fail with a SQLite error -> RoomRoundError -> RoomError.
              yield* sql.unsafe(
                `CREATE TRIGGER fail_broken_round_turn BEFORE UPDATE ON room_round_turns
                 WHEN NEW.room_id = '${rBroken.roomId}'
                 BEGIN SELECT RAISE(ABORT, 'simulated room stream error'); END`,
              );

              // Event 1: fails inside observeMemberMessage with RoomError.
              yield* Queue.offer(eventQueue, {
                type: "run.updated",
                threadId: brokenTurn.threadId!,
                payload: { id: brokenTurn.runId, status: "completed" },
              });
              // Event 2: valid run_terminal for rStream's speaker turn -> MUST still be processed!
              yield* Queue.offer(eventQueue, {
                type: "run.updated",
                threadId: spkTurn.threadId!,
                payload: { id: spkTurn.runId, status: "completed" },
              });

              const completed = yield* Effect.yieldNow.pipe(
                Effect.andThen(readRoomRoundById(sql, activeStreamRound!.roundId)),
                Effect.filterOrFail(
                  (snap): snap is NonNullable<typeof snap> => snap?.status === "completed",
                  () => "waiting_for_stream_event_after_error" as const,
                ),
                Effect.retry({ times: 200 }),
              );
              assert.strictEqual(completed.status, "completed");
              assert.strictEqual(completed.turnsUsed, 1);
            }),
          );
        }).pipe(
          Effect.provideService(CurrentCaller, OWNER_CALLER),
          Effect.provide(
            makeIntegrationLayer({
              stateDir,
              isolatedPort,
              domainEventStream: Stream.fromQueue(eventQueue),
            }),
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "same-generation replay does not kill a newly launched Round 2, still stops when no newer round exists (including legacy routeGeneration: null), and stream survives malformed event payloads",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-round-r4-replay-"));
      const stoppedIsolatedRooms: Array<string> = [];
      let round2ModEntered: Deferred.Deferred<void> | null = null;
      let round2ModRelease: Deferred.Deferred<void> | null = null;
      let round2ModActive = false;

      const isolatedPort: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: (req) =>
          Effect.gen(function* () {
            if (round2ModEntered !== null && round2ModRelease !== null) {
              round2ModActive = true;
              yield* Deferred.succeed(round2ModEntered, undefined);
              yield* Deferred.await(round2ModRelease);
              round2ModActive = false;
              return {
                text: JSON.stringify({
                  kind: "conclude",
                  summary: "Round 2 survived same-generation replay.",
                }),
                providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
                providerTurnId: null,
              };
            }
            return {
              text: JSON.stringify({
                kind: "needs_user",
                question: "Waiting on user before cancel",
              }),
              providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
              providerTurnId: null,
            };
          }),
        stopSessionsForRoom: (roomId) =>
          Effect.sync(() => {
            stoppedIsolatedRooms.push(roomId);
            return [ProviderSessionId.make(`iso:stopped:${roomId}`)];
          }),
      };

      return Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<unknown>();
        yield* Effect.gen(function* () {
          const rooms = yield* RoomService.RoomService;
          const sql = yield* SqlClient.SqlClient;
          const random = yield* SecureRandom.SecureRandom;

          // 1. Same-generation replay MUST NOT kill a newly launched Round 2 (P1-1).
          const { roomId, modId } = yield* setupGroupRoom(stateDir, (mId) => ({
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: mId,
            maxTurnsPerRound: 2,
          }));

          yield* rooms.postHumanMessage({ roomId, text: "Start Round 1" });
          const round1 = yield* rooms.getActiveRound(roomId);
          assert.strictEqual(round1?.status, "needs_user");

          const cmd1 = CommandId.make(`cmd-same-gen-${yield* random.uuidV4()}`);
          const cmd1Orchestration: RoomOrchestrationPolicy = {
            mode: "group_engine",
            engineMode: "moderated",
            moderatorInstanceId: modId,
            maxTurnsPerRound: 3,
          };
          stoppedIsolatedRooms.length = 0;
          yield* rooms.updateOrchestration({
            commandId: cmd1,
            roomId,
            orchestration: cmd1Orchestration,
          });
          assert.strictEqual(stoppedIsolatedRooms.filter((id) => id === roomId).length, 1);

          const genRowsAfterCmd1 = yield* sql<{ readonly route_generation: number }>`
            SELECT route_generation FROM rooms WHERE room_id = ${roomId} LIMIT 1
          `;
          const genAfterCmd1 = genRowsAfterCmd1[0]!.route_generation;

          // 2. Same-generation legitimate replay with NO newer round STILL triggers stopSessionsForRoom.
          stoppedIsolatedRooms.length = 0;
          yield* rooms.updateOrchestration({
            commandId: cmd1,
            roomId,
            orchestration: cmd1Orchestration,
          });
          assert.strictEqual(
            stoppedIsolatedRooms.filter((id) => id === roomId).length,
            1,
            "same-generation replay with no newer open round must still call stopSessionsForRoom",
          );

          // Launch Round 2 at the EXACT SAME rooms.route_generation with a live in-flight moderator.
          round2ModEntered = yield* Deferred.make<void>();
          round2ModRelease = yield* Deferred.make<void>();
          const round2Fiber = yield* Effect.forkChild(
            rooms.postHumanMessage({ roomId, text: "Start Round 2 at same generation" }),
          );
          yield* Deferred.await(round2ModEntered);
          assert.isTrue(round2ModActive);

          const genRowsDuringRound2 = yield* sql<{ readonly route_generation: number }>`
            SELECT route_generation FROM rooms WHERE room_id = ${roomId} LIMIT 1
          `;
          assert.strictEqual(genRowsDuringRound2[0]!.route_generation, genAfterCmd1);
          const activeRound2 = yield* rooms.getActiveRound(roomId);
          assert.strictEqual(activeRound2?.status, "active");
          assert.notStrictEqual(activeRound2?.roundId, round1!.roundId);

          // Replay old cmd1 at the SAME route_generation -> MUST NOT call stopSessionsForRoom or kill Round 2!
          stoppedIsolatedRooms.length = 0;
          yield* rooms.updateOrchestration({
            commandId: cmd1,
            roomId,
            orchestration: cmd1Orchestration,
          });
          assert.strictEqual(
            stoppedIsolatedRooms.filter((id) => id === roomId).length,
            0,
            "same-generation replay must not call stopSessionsForRoom while newer Round 2 is open",
          );
          assert.isTrue(round2ModActive, "Round 2 live moderator must remain active");
          assert.strictEqual((yield* rooms.getActiveRound(roomId))?.status, "active");

          yield* Deferred.succeed(round2ModRelease, undefined);
          yield* Fiber.join(round2Fiber);
          round2ModEntered = null;
          round2ModRelease = null;
          const roundsAfterRound2 = yield* rooms.listRounds(roomId);
          assert.strictEqual(roundsAfterRound2[0]?.status, "completed");
          assert.strictEqual(
            roundsAfterRound2[0]?.summary,
            "Round 2 survived same-generation replay.",
          );

          // 3. Legacy receipt (routeGeneration: null, non-empty cancelledRoundIds) with no newer open round STILL calls stopSessionsForRoom (P2-2).
          const receiptRows = yield* sql<{ readonly result_json: string }>`
            SELECT result_json FROM room_command_receipts WHERE command_id = ${cmd1} LIMIT 1
          `;
          const parsedReceipt = JSON.parse(receiptRows[0]!.result_json) as {
            postCommit: {
              routeGeneration: number | null;
              cancelledRoundIds: ReadonlyArray<string>;
            };
          };
          assert.isAbove(parsedReceipt.postCommit.cancelledRoundIds.length, 0);
          parsedReceipt.postCommit.routeGeneration = null;
          yield* sql`
            UPDATE room_command_receipts
            SET result_json = ${JSON.stringify(parsedReceipt)}
            WHERE command_id = ${cmd1}
          `;
          stoppedIsolatedRooms.length = 0;
          yield* rooms.updateOrchestration({
            commandId: cmd1,
            roomId,
            orchestration: cmd1Orchestration,
          });
          assert.strictEqual(
            stoppedIsolatedRooms.filter((id) => id === roomId).length,
            1,
            "legacy receipt replay with routeGeneration: null and no newer round must still call stopSessionsForRoom",
          );

          // 4. Stream.runForEach survives malformed payloads and keeps processing subsequent valid run.updated terminal events (P2-3).
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* rooms.start();

              const rMalformed = yield* setupGroupRoom(stateDir, () => ({
                mode: "group_engine",
                engineMode: "round_robin",
                moderatorInstanceId: null,
                maxTurnsPerRound: 1,
              }));
              yield* rooms.postHumanMessage({
                roomId: rMalformed.roomId,
                text: "Test malformed event payload isolation",
              });
              const activeRound = yield* rooms.getActiveRound(rMalformed.roomId);
              assert.isNotNull(activeRound);
              const spkTurn = activeRound!.turns[0]!;

              // Emit malformed events that synchronously throw TypeError during payload decoding.
              yield* Queue.offer(eventQueue, {
                type: "run.updated",
                threadId: spkTurn.threadId!,
                payload: null,
              });
              yield* Queue.offer(eventQueue, {
                type: "message.updated",
                threadId: spkTurn.threadId!,
                payload: undefined,
              });
              // Follow immediately with a valid run.updated terminal event -> MUST still be processed!
              yield* Queue.offer(eventQueue, {
                type: "run.updated",
                threadId: spkTurn.threadId!,
                payload: { id: spkTurn.runId, status: "completed" },
              });

              const completed = yield* Effect.yieldNow.pipe(
                Effect.andThen(readRoomRoundById(sql, activeRound!.roundId)),
                Effect.filterOrFail(
                  (snap): snap is NonNullable<typeof snap> => snap?.status === "completed",
                  () => "waiting_for_stream_event_after_malformed_payload" as const,
                ),
                Effect.retry({ times: 200 }),
              );
              assert.strictEqual(completed.status, "completed");
              assert.strictEqual(completed.turnsUsed, 1);
            }),
          );
        }).pipe(
          Effect.provideService(CurrentCaller, OWNER_CALLER),
          Effect.provide(
            makeIntegrationLayer({
              stateDir,
              isolatedPort,
              domainEventStream: Stream.fromQueue(eventQueue),
            }),
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );

  it.effect(
    "skips legacy room observation and cancels its active group-engine round on startup recovery",
    () => {
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-round-legacy-"));
      const isolatedPort: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: () => Effect.die("unused"),
        stopSessionsForRoom: () => Effect.succeed([]),
      };
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rooms = yield* RoomService.RoomService;
        const setup = yield* setupGroupRoom(stateDir, () => ({
          mode: "group_engine",
          engineMode: "free_form",
          moderatorInstanceId: null,
          maxTurnsPerRound: 2,
        }));
        yield* rooms.postHumanMessage({ roomId: setup.roomId, text: "legacy round" });
        const active = yield* rooms.getActiveRound(setup.roomId);
        assert.isNotNull(active);
        const speaker = active!.turns[0]!;
        yield* sql`UPDATE rooms SET project_binding = 'legacy' WHERE room_id = ${setup.roomId}`;
        yield* rooms.observeMemberMessage({
          type: "run_terminal",
          threadId: speaker.threadId!,
          runId: speaker.runId,
          status: "completed",
        });
        const stillActive = yield* readRoomRoundById(sql, active!.roundId);
        assert.strictEqual(stillActive?.status, "active");
        yield* rooms.start().pipe(Effect.scoped);
        const recovered = yield* readRoomRoundById(sql, active!.roundId);
        assert.strictEqual(recovered?.status, "cancelled");
        assert.strictEqual(recovered?.stopReason, "room_legacy");
      }).pipe(
        Effect.provideService(CurrentCaller, OWNER_CALLER),
        Effect.provide(makeIntegrationLayer({ stateDir, isolatedPort })),
        Effect.ensuring(
          Effect.sync(() => NodeFS.rmSync(stateDir, { recursive: true, force: true })),
        ),
      );
    },
  );
});
