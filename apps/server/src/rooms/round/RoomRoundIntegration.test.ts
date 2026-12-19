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
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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
} from "./IsolatedTurnSessionPort.ts";
import { makeRoundAttemptKey, readRoomRoundById } from "./roomRoundStore.ts";

const OWNER_CALLER: CallerContext = {
  kind: "ws_session",
  sessionId: AuthSessionId.make("round-integ-owner"),
  scopes: [AuthProvidersManageScope, "orchestration:read", "orchestration:operate"],
};

const MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-4-5",
};

const makeIntegrationLayer = (input: {
  readonly stateDir: string;
  readonly isolatedPort: IsolatedTurnSessionPortShape;
  readonly mcpRevoked?: Array<string>;
}) => {
  const sqliteLayer = SqlitePersistence.layerMemory;
  const scratchProjectId = ProjectId.make("proj-round-scratch");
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
  const providerLayer = ProviderRegistry.layerEmpty;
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
    streamDomainEventsFrom: () => Stream.empty,
    dispatch: (command: unknown) =>
      Effect.flatMap(Orchestrator.OrchestratorV2, (orch) => orch.dispatch(command as never)),
  } as never);

  const templateLayer = BotTemplateService.layer.pipe(Layer.provide(sqliteLayer));
  const roomMemberLayer = RoomMemberService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(sqliteLayer, replayLayer, writeLockLayer, mcpLayer, isolatedPortLayer),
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
        'proj-round-scratch', 'Scratch', ${scratchDir}, NULL, '[]', ${now}, ${now}, NULL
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

    const created = yield* rooms.createRoom({
      name: "Wave1 Group Room",
      folders: [],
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
          folders: [],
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
});
