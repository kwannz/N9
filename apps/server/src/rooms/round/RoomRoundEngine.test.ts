import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSessionId,
  ProviderTurnId,
  RoomId,
  RoomMemberInstanceId,
  type RoomOrchestrationPolicy,
  ThreadId,
} from "@n9tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { makeRoomWriteLock } from "../RoomWriteLock.ts";
import type {
  IsolatedTurnRequest,
  IsolatedTurnSessionPortShape,
} from "./IsolatedTurnSessionPort.ts";
import {
  type LoadedRoomRoundContext,
  type RoundActiveMember,
  type RoundContextMessage,
  type RoundDispatchSpeakerInput,
  buildRoundContextDelta,
  makeRoomRoundEngine,
  parseModeratorDecision,
  validateModeratorDecisionForState,
} from "./RoomRoundEngine.ts";
import {
  cancelRoomRoundsInTransaction,
  makeRoundAttemptKey,
  readRoomRoundById,
} from "./roomRoundStore.ts";

const testLayer = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const insertTestRoom = (
  sql: SqlClient.SqlClient,
  roomId: RoomId,
  orchestration: RoomOrchestrationPolicy,
) => {
  const ts = "2026-03-01T00:00:00.000Z";
  return sql`
    INSERT INTO rooms (
      room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
      runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
      paused, archived_at, created_at, updated_at
    ) VALUES (
      ${roomId}, 'Engine Room', 'Alice', NULL, 'mentions', 8,
      'approval-required', ${JSON.stringify(orchestration)}, 0, 0, 0, 0, NULL, ${ts}, ${ts}
    )
  `;
};

const makeMember = (id: string, name: string, joinedAt: string): RoundActiveMember => ({
  instanceId: RoomMemberInstanceId.make(id),
  displayName: name,
  specialty: null,
  modelSelection: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-haiku-4-5",
  },
  joinedAt,
  hasReadFolderAccess: false,
});

describe("RoomRoundEngine pure decision & context helpers", () => {
  it.effect(
    "parses valid ModeratorDecision JSON (raw & fenced) and rejects malformed payloads",
    () =>
      Effect.gen(function* () {
        const nextSpeaker = yield* parseModeratorDecision(
          '{"kind":"next_speaker","instanceId":"rmi:alpha","instruction":"Focus on API"}',
        );
        assert.deepStrictEqual(nextSpeaker, {
          kind: "next_speaker",
          instanceId: RoomMemberInstanceId.make("rmi:alpha"),
          instruction: "Focus on API",
        });

        const concluded = yield* parseModeratorDecision(
          '```json\n{"kind":"conclude","summary":"All agreed."}\n```',
        );
        assert.deepStrictEqual(concluded, { kind: "conclude", summary: "All agreed." });

        const needsUser = yield* parseModeratorDecision(
          '{"kind":"needs_user","question":"Should we deploy?"}',
        );
        assert.deepStrictEqual(needsUser, { kind: "needs_user", question: "Should we deploy?" });

        for (const invalid of [
          "",
          "plain text without json",
          '{"kind":"unknown"}',
          '{"kind":"conclude","summary":"   "}',
          '{"kind":"needs_user","question":""}',
          '{"kind":"next_speaker","instanceId":"not-an-rmi"}',
        ]) {
          const exit = yield* Effect.exit(parseModeratorDecision(invalid));
          assert.isTrue(Exit.isFailure(exit), `should reject: ${invalid}`);
        }
      }),
  );

  it.effect("enforces r2-w1-01 and active member validation on ModeratorDecision", () =>
    Effect.gen(function* () {
      const activeIds = new Set([RoomMemberInstanceId.make("rmi:alpha")]);
      const finalNextExit = yield* Effect.exit(
        validateModeratorDecisionForState({
          decision: {
            kind: "next_speaker",
            instanceId: RoomMemberInstanceId.make("rmi:alpha"),
          },
          budgetState: "moderator_final_decision",
          turnsUsed: 2,
          maxTurns: 2,
          activeMemberIds: activeIds,
        }),
      );
      assert.isTrue(Exit.isFailure(finalNextExit));

      const inactiveExit = yield* Effect.exit(
        validateModeratorDecisionForState({
          decision: {
            kind: "next_speaker",
            instanceId: RoomMemberInstanceId.make("rmi:removed"),
          },
          budgetState: "active",
          turnsUsed: 0,
          maxTurns: 2,
          activeMemberIds: activeIds,
        }),
      );
      assert.isTrue(Exit.isFailure(inactiveExit));

      const finalConclude = yield* validateModeratorDecisionForState({
        decision: { kind: "conclude", summary: "Done" },
        budgetState: "moderator_final_decision",
        turnsUsed: 2,
        maxTurns: 2,
        activeMemberIds: activeIds,
      });
      assert.strictEqual(finalConclude.kind, "conclude");
    }),
  );

  it("deduplicates round context by messageId and utteranceNumber without re-injecting prior turns", () => {
    const firstBatch: ReadonlyArray<RoundContextMessage> = [
      { messageId: "m1", utteranceNumber: 1, authorName: "Alice", text: "Hello team" },
      { messageId: "m1", utteranceNumber: 1, authorName: "Alice", text: "Hello team" },
      { messageId: "m1-alt", utteranceNumber: 1, authorName: "Alice", text: "Hello team" },
      { messageId: "m2", authorName: "Alpha", text: "First reply" },
    ];
    const delta1 = buildRoundContextDelta({
      messages: firstBatch,
      alreadyDeliveredKeys: new Set(),
      instruction: "Review carefully",
    });
    assert.strictEqual(delta1.entries.length, 2);
    assert.include(delta1.text, "[#1] Alice: Hello team");
    assert.include(delta1.text, "Alpha: First reply");
    assert.include(delta1.text, "Moderator instruction: Review carefully");

    const delivered = new Set(delta1.newDeliveredKeys);
    const delta2 = buildRoundContextDelta({
      messages: [...firstBatch, { messageId: "m3", authorName: "Beta", text: "Second reply" }],
      alreadyDeliveredKeys: delivered,
    });
    assert.strictEqual(delta2.entries.length, 1);
    assert.strictEqual(delta2.entries[0]?.messageId, "m3");
    assert.notInclude(delta2.text, "Hello team");
    assert.notInclude(delta2.text, "First reply");
    assert.include(delta2.text, "Beta: Second reply");
  });
});

describe("RoomRoundEngine stateful orchestration, r2-w1-01, GE-01, and fencing", () => {
  it.effect("runs free_form and round_robin modes cleanly within maxTurnsPerRound", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const writeLock = makeRoomWriteLock();
      const alpha = makeMember("rmi:alpha", "Alpha", "2026-03-01T00:00:01.000Z");
      const beta = makeMember("rmi:beta", "Beta", "2026-03-01T00:00:02.000Z");
      const freeFormRoom = RoomId.make("room-ff");
      const rrRoom = RoomId.make("room-rr");

      const ffOrch: RoomOrchestrationPolicy = {
        mode: "group_engine",
        engineMode: "free_form",
        moderatorInstanceId: null,
        maxTurnsPerRound: 3,
      };
      const rrOrch: RoomOrchestrationPolicy = {
        mode: "group_engine",
        engineMode: "round_robin",
        moderatorInstanceId: null,
        maxTurnsPerRound: 3,
      };
      yield* insertTestRoom(sql, freeFormRoom, ffOrch);
      yield* insertTestRoom(sql, rrRoom, rrOrch);

      const dispatches: Array<RoundDispatchSpeakerInput> = [];
      let runSeq = 0;
      const isolatedStub: IsolatedTurnSessionPortShape = {
        runIsolatedTurn: () => Effect.die("not used in free_form/round_robin"),
        stopSessionsForRoom: () => Effect.succeed([]),
      };

      const engine = yield* makeRoomRoundEngine({
        sql,
        writeLock,
        isolatedSessions: isolatedStub,
        callbacks: {
          loadRoomContext: (roomId) =>
            Effect.succeed({
              roomName: "Test Room",
              archived: false,
              paused: false,
              epoch: 0,
              routeGeneration: 0,
              orchestration: roomId === freeFormRoom ? ffOrch : rrOrch,
              activeMembers: [beta, alpha], // unsorted to prove deterministic sorting by joinedAt
              mountedReadRoots: [],
            }),
          readRoundMessages: () => Effect.succeed([]),
          dispatchSpeakerTurn: (input) =>
            Effect.sync(() => {
              dispatches.push(input);
              runSeq += 1;
              return {
                threadId: ThreadId.make(`thread:${input.instanceId}`),
                runId: `run-${runSeq}`,
              };
            }),
        },
      });

      // 1. free_form with mentions: dispatches [beta, alpha] and completes after both finish.
      const ffRound = yield* engine.startRound({
        roomId: freeFormRoom,
        triggerUtteranceNumber: 1,
        triggerMessageId: "hu-ff-1",
        triggerAuthorName: "Alice",
        triggerText: "@Beta @Alpha please check",
        mentionedInstanceIds: [beta.instanceId, alpha.instanceId],
      });
      assert.strictEqual(ffRound.status, "active");
      assert.strictEqual(dispatches[0]?.instanceId, beta.instanceId);

      const after1 = yield* engine.onRunTerminal({
        roomId: freeFormRoom,
        threadId: ThreadId.make(`thread:${beta.instanceId}`),
        runId: "run-1",
        status: "completed",
      });
      assert.isTrue(after1.handled);
      assert.strictEqual(after1.round?.turnsUsed, 1);
      assert.strictEqual(dispatches[1]?.instanceId, alpha.instanceId);

      const after2 = yield* engine.onRunTerminal({
        roomId: freeFormRoom,
        threadId: ThreadId.make(`thread:${alpha.instanceId}`),
        runId: "run-2",
        status: "completed",
      });
      assert.strictEqual(after2.round?.status, "completed");
      assert.strictEqual(after2.round?.stopReason, "all_targets_completed");
      assert.strictEqual(after2.round?.turnsUsed, 2);

      // 2. round_robin with maxTurnsPerRound=3 over [alpha, beta] -> alpha, beta, alpha -> completed.
      const rrStartIdx = dispatches.length;
      const rrRound = yield* engine.startRound({
        roomId: rrRoom,
        triggerUtteranceNumber: 1,
        triggerMessageId: "hu-rr-1",
        triggerAuthorName: "Alice",
        triggerText: "Go around",
      });
      assert.strictEqual(rrRound.status, "active");
      assert.strictEqual(dispatches[rrStartIdx]?.instanceId, alpha.instanceId);

      yield* engine.onRunTerminal({
        roomId: rrRoom,
        threadId: ThreadId.make(`thread:${alpha.instanceId}`),
        runId: "run-3",
        status: "completed",
      });
      assert.strictEqual(dispatches[rrStartIdx + 1]?.instanceId, beta.instanceId);

      yield* engine.onRunTerminal({
        roomId: rrRoom,
        threadId: ThreadId.make(`thread:${beta.instanceId}`),
        runId: "run-4",
        status: "completed",
      });
      assert.strictEqual(dispatches[rrStartIdx + 2]?.instanceId, alpha.instanceId);
      // Context dedup: alpha's second turn in the same round must NOT re-inject hu-rr-1.
      assert.notInclude(dispatches[rrStartIdx + 2]?.promptText ?? "", "Go around");

      const rrFinal = yield* engine.onRunTerminal({
        roomId: rrRoom,
        threadId: ThreadId.make(`thread:${alpha.instanceId}`),
        runId: "run-5",
        status: "completed",
      });
      assert.strictEqual(rrFinal.round?.status, "completed");
      assert.strictEqual(rrFinal.round?.stopReason, "max_turns_reached");
      assert.strictEqual(rrFinal.round?.turnsUsed, 3);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "enforces r2-w1-01 moderated final decision: accepts conclude & needs_user, rejects next_speaker at remainingTurns=0, and retires needs_user on next human utterance",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const writeLock = makeRoomWriteLock();
        const mod = makeMember("rmi:mod", "Moderator", "2026-03-01T00:00:00.000Z");
        const alpha = makeMember("rmi:alpha", "Alpha", "2026-03-01T00:00:01.000Z");
        const roomId = RoomId.make("room-mod");
        const orch: RoomOrchestrationPolicy = {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: mod.instanceId,
          maxTurnsPerRound: 1,
        };
        yield* insertTestRoom(sql, roomId, orch);

        const modRequests: Array<IsolatedTurnRequest> = [];
        const modReplies: Array<string> = [
          // Round 1: pick alpha -> final decision concludes
          JSON.stringify({
            kind: "next_speaker",
            instanceId: alpha.instanceId,
            instruction: "Analyze",
          }),
          JSON.stringify({ kind: "conclude", summary: "Final verified conclusion." }),
          // Round 2: pick alpha -> final decision asks user
          JSON.stringify({ kind: "next_speaker", instanceId: alpha.instanceId }),
          JSON.stringify({ kind: "needs_user", question: "Approve migration?" }),
          // Round 3: pick alpha -> final decision illegally outputs next_speaker -> rejected!
          JSON.stringify({ kind: "next_speaker", instanceId: alpha.instanceId }),
          JSON.stringify({ kind: "next_speaker", instanceId: alpha.instanceId }),
        ];
        const speakerDispatches: Array<RoundDispatchSpeakerInput> = [];
        const roundMessages: Array<RoundContextMessage> = [];
        let runSeq = 0;

        const isolatedPort: IsolatedTurnSessionPortShape = {
          runIsolatedTurn: (req) =>
            Effect.sync(() => {
              modRequests.push(req);
              const reply = modReplies.shift() ?? '{"kind":"conclude","summary":"fallback"}';
              return {
                text: reply,
                providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
                providerTurnId: ProviderTurnId.make(`pt:${req.attemptKey}`),
              };
            }),
          stopSessionsForRoom: () => Effect.succeed([]),
        };

        const engine = yield* makeRoomRoundEngine({
          sql,
          writeLock,
          isolatedSessions: isolatedPort,
          callbacks: {
            loadRoomContext: () =>
              Effect.succeed({
                roomName: "Mod Room",
                archived: false,
                paused: false,
                epoch: 0,
                routeGeneration: 0,
                orchestration: orch,
                activeMembers: [mod, alpha],
                mountedReadRoots: [],
              }),
            readRoundMessages: () => Effect.succeed([...roundMessages]),
            dispatchSpeakerTurn: (input) =>
              Effect.sync(() => {
                speakerDispatches.push(input);
                runSeq += 1;
                return {
                  threadId: ThreadId.make(`thread:${input.instanceId}`),
                  runId: `mod-run-${runSeq}`,
                };
              }),
          },
        });

        // Round 1: concludes cleanly via moderator_final_decision
        const r1 = yield* engine.startRound({
          roomId,
          triggerUtteranceNumber: 1,
          triggerMessageId: "hu-1",
          triggerAuthorName: "Alice",
          triggerText: "Check status",
        });
        assert.strictEqual(r1.status, "active");
        assert.strictEqual(modRequests[0]?.policy.mcpAllowed, false);
        assert.strictEqual(speakerDispatches.length, 1);

        roundMessages.push({ messageId: "reply-1", authorName: "Alpha", text: "All green" });
        const r1Done = yield* engine.onRunTerminal({
          roomId,
          threadId: ThreadId.make(`thread:${alpha.instanceId}`),
          runId: "mod-run-1",
          status: "completed",
        });
        assert.strictEqual(r1Done.round?.status, "completed");
        assert.strictEqual(r1Done.round?.budgetState, "moderator_final_decision");
        assert.strictEqual(r1Done.round?.turnsUsed, 1);
        assert.strictEqual(r1Done.round?.summary, "Final verified conclusion.");
        assert.include(modRequests[1]?.prompt ?? "", "remainingTurns=0");
        // Moderator context dedup: second moderator turn receives Alpha's reply but NOT duplicate hu-1.
        assert.include(modRequests[1]?.prompt ?? "", "Alpha: All green");
        assert.notInclude(modRequests[1]?.prompt ?? "", "Alice: Check status");

        // Round 2: moderator_final_decision returns needs_user
        yield* engine.startRound({
          roomId,
          triggerUtteranceNumber: 2,
          triggerMessageId: "hu-2",
          triggerAuthorName: "Alice",
          triggerText: "Prepare migration",
        });
        const r2Needs = yield* engine.onRunTerminal({
          roomId,
          threadId: ThreadId.make(`thread:${alpha.instanceId}`),
          runId: "mod-run-2",
          status: "completed",
        });
        assert.strictEqual(r2Needs.round?.status, "needs_user");
        assert.strictEqual(r2Needs.round?.pendingQuestion, "Approve migration?");

        // Overlapping start without retiring needs_user fails closed
        const overlapExit = yield* Effect.exit(
          engine.startRound({
            roomId,
            triggerUtteranceNumber: 3,
            triggerMessageId: "hu-3-blocked",
            triggerAuthorName: "Alice",
            triggerText: "Overlap",
            retireNeedsUser: false,
          }),
        );
        assert.isTrue(Exit.isFailure(overlapExit));

        // Round 3: human reply atomically retires needs_user and starts new round;
        // illegal next_speaker at remainingTurns=0 is rejected fail-closed without exceeding max_turns!
        const dispatchesBeforeR3 = speakerDispatches.length;
        const r3 = yield* engine.startRound({
          roomId,
          triggerUtteranceNumber: 3,
          triggerMessageId: "hu-3",
          triggerAuthorName: "Alice",
          triggerText: "Yes proceed",
        });
        const r2AfterRetire = yield* readRoomRoundById(sql, r2Needs.round!.roundId);
        assert.strictEqual(r2AfterRetire?.status, "completed");
        assert.strictEqual(r2AfterRetire?.stopReason, "user_replied");
        assert.strictEqual(speakerDispatches.length, dispatchesBeforeR3 + 1);

        const r3Final = yield* engine.onRunTerminal({
          roomId,
          threadId: ThreadId.make(`thread:${alpha.instanceId}`),
          runId: "mod-run-3",
          status: "completed",
        });
        assert.strictEqual(r3Final.round?.roundId, r3.roundId);
        assert.strictEqual(r3Final.round?.status, "failed");
        assert.strictEqual(
          r3Final.round?.stopReason,
          "moderator_final_decision_rejected_next_speaker",
        );
        assert.strictEqual(r3Final.round?.turnsUsed, 1);
        assert.strictEqual(
          speakerDispatches.length,
          dispatchesBeforeR3 + 1,
          "illegal next_speaker at remainingTurns=0 must NEVER dispatch another speaker",
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "GE-01 crash recovery cancels 0-turn active rounds across all 3 modes and re-dispatches crashed moderator_final_decision with bumped attempt",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const writeLock = makeRoomWriteLock();
        const mod = makeMember("rmi:mod", "Moderator", "2026-03-01T00:00:00.000Z");
        const alpha = makeMember("rmi:alpha", "Alpha", "2026-03-01T00:00:01.000Z");
        const ts = "2026-03-01T00:00:00.000Z";
        const oldLeaseExp = "2026-03-01T00:01:00.000Z";

        const roomFF = RoomId.make("room-rec-ff");
        const roomRR = RoomId.make("room-rec-rr");
        const roomModZero = RoomId.make("room-rec-mod0");
        const roomModFinal = RoomId.make("room-rec-mod-final");
        const roomModLastSpeakerDone = RoomId.make("room-rec-mod-last-done");

        const orchMap = new Map<RoomId, RoomOrchestrationPolicy>([
          [
            roomFF,
            {
              mode: "group_engine",
              engineMode: "free_form",
              moderatorInstanceId: null,
              maxTurnsPerRound: 2,
            },
          ],
          [
            roomRR,
            {
              mode: "group_engine",
              engineMode: "round_robin",
              moderatorInstanceId: null,
              maxTurnsPerRound: 2,
            },
          ],
          [
            roomModZero,
            {
              mode: "group_engine",
              engineMode: "moderated",
              moderatorInstanceId: mod.instanceId,
              maxTurnsPerRound: 2,
            },
          ],
          [
            roomModFinal,
            {
              mode: "group_engine",
              engineMode: "moderated",
              moderatorInstanceId: mod.instanceId,
              maxTurnsPerRound: 1,
            },
          ],
          [
            roomModLastSpeakerDone,
            {
              mode: "group_engine",
              engineMode: "moderated",
              moderatorInstanceId: mod.instanceId,
              maxTurnsPerRound: 2,
            },
          ],
        ]);

        for (const [id, orch] of orchMap) {
          yield* insertTestRoom(sql, id, orch);
        }

        // Seed 3 zero-turn active rounds (one per engine mode)
        for (const [roundId, roomId, mode, modId] of [
          ["rnd-zero-ff", roomFF, "free_form", null],
          ["rnd-zero-rr", roomRR, "round_robin", null],
          ["rnd-zero-mod", roomModZero, "moderated", mod.instanceId],
        ] as const) {
          yield* sql`
            INSERT INTO room_rounds (
              round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
              max_turns, turns_used, status, budget_state, route_generation, epoch,
              lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
            ) VALUES (
              ${roundId}, ${roomId}, 1, ${mode}, ${modId},
              2, 0, 'active', 'active', 2, 0,
              'dead-server', ${oldLeaseExp}, ${ts}, ${ts}, ${ts}
            )
          `;
          yield* sql`
            INSERT INTO room_round_turns (
              turn_id, round_id, room_id, ordinal, role, instance_id, attempt, attempt_key,
              fencing_token, status, created_at, updated_at
            ) VALUES (
              ${`turn-${roundId}`}, ${roundId}, ${roomId}, 0,
              ${mode === "moderated" ? "moderator_decision" : "speaker"},
              ${modId ?? alpha.instanceId}, 1,
              ${makeRoundAttemptKey({
                roundId,
                ordinal: 0,
                role: mode === "moderated" ? "moderator_decision" : "speaker",
                instanceId: modId ?? alpha.instanceId,
                attempt: 1,
              })},
              2, 'running', ${ts}, ${ts}
            )
          `;
        }

        // Seed crashed moderator_final_decision round (attempt 1 died before finishing)
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
          ) VALUES (
            'rnd-crashed-final', ${roomModFinal}, 1, 'moderated', ${mod.instanceId},
            1, 1, 'active', 'moderator_final_decision', 5, 0,
            'dead-server', ${oldLeaseExp}, ${ts}, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO room_round_turns (
            turn_id, round_id, room_id, ordinal, role, instance_id, isolation_mode, attempt, attempt_key,
            fencing_token, status, created_at, updated_at
          ) VALUES (
            'turn-crashed-final-1', 'rnd-crashed-final', ${roomModFinal}, 1,
            'moderator_final_decision', ${mod.instanceId}, 'reply_only', 1,
            ${makeRoundAttemptKey({
              roundId: "rnd-crashed-final",
              ordinal: 1,
              role: "moderator_final_decision",
              instanceId: mod.instanceId,
              attempt: 1,
            })},
            5, 'dispatching', ${ts}, ${ts}
          )
        `;

        // Seed round where last speaker's run completed right before crash (turns_used=1, max_turns=2, speaker #2 run finished)
        yield* sql`
          INSERT INTO room_rounds (
            round_id, room_id, trigger_utterance_number, engine_mode, moderator_instance_id,
            max_turns, turns_used, status, budget_state, route_generation, epoch,
            lease_owner, lease_expires_at, heartbeat_at, created_at, updated_at
          ) VALUES (
            'rnd-last-speaker-done', ${roomModLastSpeakerDone}, 1, 'moderated', ${mod.instanceId},
            2, 1, 'active', 'active', 3, 0,
            'dead-server', ${oldLeaseExp}, ${ts}, ${ts}, ${ts}
          )
        `;
        yield* sql`
          INSERT INTO room_round_turns (
            turn_id, round_id, room_id, ordinal, role, instance_id, attempt, attempt_key,
            fencing_token, status, thread_id, run_id, created_at, updated_at
          ) VALUES (
            'turn-last-spk', 'rnd-last-speaker-done', ${roomModLastSpeakerDone}, 1,
            'speaker', ${alpha.instanceId}, 1,
            ${makeRoundAttemptKey({
              roundId: "rnd-last-speaker-done",
              ordinal: 1,
              role: "speaker",
              instanceId: alpha.instanceId,
              attempt: 1,
            })},
            3, 'running', 'thread:alpha', 'run-completed-before-crash', ${ts}, ${ts}
          )
        `;

        const recoveredIsolatedCalls: Array<IsolatedTurnRequest> = [];
        const engine = yield* makeRoomRoundEngine({
          sql,
          writeLock,
          leaseOwner: "restarted-server",
          isolatedSessions: {
            runIsolatedTurn: (req) =>
              Effect.sync(() => {
                recoveredIsolatedCalls.push(req);
                const text =
                  req.roundId === "rnd-crashed-final"
                    ? '{"kind":"conclude","summary":"Recovered final summary"}'
                    : '{"kind":"needs_user","question":"Recovered question?"}';
                return {
                  text,
                  providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
                  providerTurnId: null,
                };
              }),
            stopSessionsForRoom: () => Effect.succeed([]),
          },
          callbacks: {
            loadRoomContext: (roomId) =>
              Effect.succeed({
                roomName: "Recovery Room",
                archived: false,
                paused: false,
                epoch: 0,
                routeGeneration: 0,
                orchestration: orchMap.get(roomId)!,
                activeMembers: [mod, alpha],
                mountedReadRoots: [],
              } satisfies LoadedRoomRoundContext),
            readRoundMessages: () => Effect.succeed([]),
            dispatchSpeakerTurn: () => Effect.die("no speaker dispatch expected during recovery"),
            readRunStatus: ({ runId }) =>
              Effect.succeed(runId === "run-completed-before-crash" ? "completed" : null),
          },
        });

        const summary = yield* engine.recoverPendingRounds();
        assert.deepStrictEqual([...summary.cancelledZeroTurnRounds].sort(), [
          "rnd-zero-ff",
          "rnd-zero-mod",
          "rnd-zero-rr",
        ]);
        assert.deepStrictEqual([...summary.recoveredFinalDecisionRounds].sort(), [
          "rnd-crashed-final",
          "rnd-last-speaker-done",
        ]);

        // Verify all 3 zero-turn rounds cancelled with bumped fencing_token & released leases
        for (const roundId of ["rnd-zero-ff", "rnd-zero-rr", "rnd-zero-mod"]) {
          const snap = yield* readRoomRoundById(sql, roundId);
          assert.strictEqual(snap?.status, "cancelled", roundId);
          assert.strictEqual(snap?.stopReason, "recovery_zero_turn", roundId);
          assert.strictEqual(snap?.routeGeneration, 3, roundId);
          assert.isNull(snap?.leaseOwner, roundId);
          assert.isNull(snap?.leaseExpiresAt, roundId);
          assert.strictEqual(snap?.turns[0]?.status, "cancelled", roundId);
          assert.strictEqual(snap?.turns[0]?.fencingToken, 3, roundId);
        }

        // Verify crashed moderator_final_decision bumped attempt to 2 and persisted summary
        const recoveredFinal = yield* readRoomRoundById(sql, "rnd-crashed-final");
        assert.strictEqual(recoveredFinal?.status, "completed");
        assert.strictEqual(recoveredFinal?.summary, "Recovered final summary");
        assert.strictEqual(recoveredFinal?.routeGeneration, 6);
        assert.strictEqual(recoveredFinal?.turns.length, 2);
        assert.strictEqual(recoveredFinal?.turns[0]?.status, "cancelled");
        assert.strictEqual(recoveredFinal?.turns[1]?.attempt, 2);
        assert.strictEqual(
          recoveredFinal?.turns[1]?.attemptKey,
          `rr:rnd-crashed-final:1:moderator_final_decision:${mod.instanceId}:2`,
        );
        assert.strictEqual(recoveredFinal?.turns[1]?.status, "completed");

        // Verify post-last-speaker crash settled speaker turn and produced needs_user
        const recoveredLast = yield* readRoomRoundById(sql, "rnd-last-speaker-done");
        assert.strictEqual(recoveredLast?.status, "needs_user");
        assert.strictEqual(recoveredLast?.pendingQuestion, "Recovered question?");
        assert.strictEqual(recoveredLast?.turnsUsed, 2);
        assert.strictEqual(recoveredLast?.budgetState, "moderator_final_decision");
        assert.strictEqual(recoveredIsolatedCalls.length, 2);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "fences stale moderator callbacks and stale run_terminal events after cascade cancellation",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const writeLock = makeRoomWriteLock();
        const mod = makeMember("rmi:mod", "Moderator", "2026-03-01T00:00:00.000Z");
        const alpha = makeMember("rmi:alpha", "Alpha", "2026-03-01T00:00:01.000Z");
        const roomId = RoomId.make("room-fence");
        const orch: RoomOrchestrationPolicy = {
          mode: "group_engine",
          engineMode: "moderated",
          moderatorInstanceId: mod.instanceId,
          maxTurnsPerRound: 2,
        };
        yield* insertTestRoom(sql, roomId, orch);

        const modEntered = yield* Deferred.make<void>();
        const releaseMod = yield* Deferred.make<void>();
        let speakerDispatches = 0;

        const engine = yield* makeRoomRoundEngine({
          sql,
          writeLock,
          isolatedSessions: {
            runIsolatedTurn: (req) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(modEntered, undefined);
                yield* Deferred.await(releaseMod);
                return {
                  text: JSON.stringify({ kind: "next_speaker", instanceId: alpha.instanceId }),
                  providerSessionId: ProviderSessionId.make(`iso:${req.attemptKey}`),
                  providerTurnId: null,
                };
              }),
            stopSessionsForRoom: () => Effect.succeed([]),
          },
          callbacks: {
            loadRoomContext: () =>
              Effect.succeed({
                roomName: "Fence Room",
                archived: false,
                paused: false,
                epoch: 0,
                routeGeneration: 0,
                orchestration: orch,
                activeMembers: [mod, alpha],
                mountedReadRoots: [],
              }),
            readRoundMessages: () => Effect.succeed([]),
            dispatchSpeakerTurn: () =>
              Effect.sync(() => {
                speakerDispatches += 1;
                return { threadId: ThreadId.make("thread:alpha"), runId: "stale-run" };
              }),
          },
        });

        const startFiber = yield* Effect.forkChild(
          engine.startRound({
            roomId,
            triggerUtteranceNumber: 1,
            triggerMessageId: "hu-fence-1",
            triggerAuthorName: "Alice",
            triggerText: "Start fenced round",
          }),
        );
        yield* Deferred.await(modEntered);

        // Cancel the round while the isolated moderator call is still in flight.
        const cancelled = yield* writeLock.withRoomWrite(
          roomId,
          sql.withTransaction(
            cancelRoomRoundsInTransaction(sql, {
              roomId,
              stopReason: "room_stopped",
              nowIso: "2026-03-01T00:05:00.000Z",
            }),
          ),
        );
        assert.strictEqual(cancelled.cancelledRoundIds.length, 1);

        // Now let the stale moderator return; it MUST be fenced and MUST NOT dispatch alpha.
        yield* Deferred.succeed(releaseMod, undefined);
        const snap = yield* Fiber.join(startFiber);
        assert.strictEqual(snap.status, "cancelled");
        assert.strictEqual(snap.stopReason, "room_stopped");
        assert.strictEqual(speakerDispatches, 0);
      }).pipe(Effect.provide(testLayer)),
  );
});
