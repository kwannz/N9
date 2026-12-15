// 职责：I38 的属性测试：工作账本与类型化消息一致，未完成项恰等于未回答的提问加未回应的移交。
// 边界：只驱动纯路由器与账本推导，不碰数据库；随机序列由 Effect Schema Arbitrary 生成。
// 不变量：欠答复/等答复数各等于 openAsks；收到移交数等于 openTells；每个工作项唯一，停止后账本为空。
import { assert, describe, it } from "@effect/vitest";
import { BotId, MessageId, RoomMemberId, type RuntimeMode } from "@n9tools/contracts";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  applyAnswer,
  applyBotDelivery,
  applyHumanUtterance,
  commitDelivery,
  emptyRoomRouteState,
  nextPendingForMember,
  resumeRoom,
  stopRoom,
  type RoomRouteMember,
  type RoomRouteState,
} from "./roomRouter.ts";
import { countWorkLedger, deriveWorkLedger } from "./workLedger.ts";

const bot = (id: string, mode: RuntimeMode = "full-access"): RoomRouteMember => ({
  memberId: RoomMemberId.make(`bot:${id}`),
  botId: BotId.make(`bot-id:${id}`),
  name: id,
  threadId: `thread:${id}` as RoomRouteMember["threadId"],
  kind: "bot",
  runtimeMode: mode,
});

const human: RoomRouteMember = {
  memberId: RoomMemberId.make("human:host"),
  botId: null,
  name: "You",
  threadId: "thread:host" as RoomRouteMember["threadId"],
  kind: "human",
  runtimeMode: "full-access",
};

const BOTS = [bot("red"), bot("blue"), bot("green")] as const;
const MEMBERS = [human, ...BOTS] as const;

const createdAt = (index: number) => `2026-12-13T00:00:${String(index % 60).padStart(2, "0")}.000Z`;

/** Delivers everything ready, like RoomService's drain loop, so pending stays bounded. */
function drain(state: RoomRouteState): RoomRouteState {
  let next = state;
  for (;;) {
    let progressed = false;
    for (const member of MEMBERS) {
      const entry = nextPendingForMember(next, member.memberId);
      if (entry === null) continue;
      next = commitDelivery(next, entry);
      progressed = true;
    }
    if (!progressed || next.paused) return next;
  }
}

const Step = Schema.Struct({
  kind: Schema.Literals(["human", "ask", "tell", "answer", "stop", "resume"]),
  actor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2)),
  target: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2)),
  text: Schema.String,
});

const Steps = Arbitrary.array(Arbitrary.schema(Step), { maxLength: 32 });

function assertLedgerMatches(state: RoomRouteState) {
  const ledger = deriveWorkLedger(state);
  const counts = countWorkLedger(ledger);
  assert.strictEqual(counts.oweAnswer, state.openAsks.length);
  assert.strictEqual(counts.awaitAnswer, state.openAsks.length);
  assert.strictEqual(counts.receivedHandoff, state.openTells.length);
  const identities = ledger.items.map((item) => `${item.kind}:${item.workId}:${item.memberId}`);
  assert.strictEqual(new Set(identities).size, identities.length);
  // Two generations from one state are identical.
  assert.deepStrictEqual(deriveWorkLedger(state), ledger);
}

describe("work ledger", () => {
  it.effect("I38: unfinished work equals unanswered asks plus unresponded handoffs", () =>
    Effect.gen(function* () {
      const steps = yield* Arbitrary.sampleEffect(Steps, { count: 60, seed: "work-ledger" });
      for (const sequence of steps) {
        let state = emptyRoomRouteState("room:ledger", 1_000);
        let index = 0;
        for (const step of sequence) {
          index += 1;
          const actor = BOTS[step.actor]!;
          const target = BOTS[step.target]!;
          if (step.kind === "human") {
            state = drain(
              applyHumanUtterance(state, {
                roomName: "daily",
                text: step.text,
                authorName: "You",
                messageId: MessageId.make(`human:${index}`),
                recipients: [target],
                eventSequence: index,
                createdAt: createdAt(index),
              }).state,
            );
          } else if (step.kind === "ask" || step.kind === "tell") {
            if (actor.memberId !== target.memberId) {
              state = drain(
                applyBotDelivery(state, {
                  tool: step.kind,
                  sourceKey: `${step.kind}:${index}`,
                  sourceMessageId: MessageId.make(`source:${index}`),
                  target,
                  author: {
                    kind: "bot",
                    botId: actor.botId ?? BotId.make(actor.memberId),
                    name: actor.name,
                  },
                  authorMemberId: actor.memberId,
                  authorRuntimeMode: actor.runtimeMode,
                  text: step.text,
                  envelopeText: `<room-data-${"a".repeat(16)}>${step.text}</room-data-${"a".repeat(16)}>`,
                  createdAt: createdAt(index),
                  epoch: state.epoch,
                }).state,
              );
            }
          } else if (step.kind === "answer") {
            const ask = state.openAsks[0];
            if (ask !== undefined) {
              const asker = MEMBERS.find((member) => member.memberId === ask.askerMemberId);
              const answerer = MEMBERS.find((member) => member.memberId === ask.targetMemberId);
              if (asker !== undefined && answerer !== undefined) {
                const input = {
                  askId: ask.askId,
                  targetMemberId: answerer.memberId,
                  asker,
                  author: {
                    kind: "bot" as const,
                    botId: answerer.botId ?? BotId.make(answerer.memberId),
                    name: answerer.name,
                  },
                  authorRuntimeMode: answerer.runtimeMode,
                  answerText: step.text,
                  envelopeText: step.text,
                  createdAt: createdAt(index),
                };
                const answered = applyAnswer(state, input);
                state = drain(answered.state);
                // Answering the same ask again never closes a second item.
                const retried = applyAnswer(state, input);
                assert.strictEqual(retried.refusal, "stale");
                assert.deepStrictEqual(retried.state, state);
              }
            }
          } else if (step.kind === "stop") {
            state = stopRoom(state);
          } else {
            state = drain(resumeRoom(state));
          }
          assertLedgerMatches(state);
          if (state.paused) assert.strictEqual(deriveWorkLedger(state).items.length, 0);
        }
      }
    }),
  );

  it.effect("stop closes every open item exactly once", () =>
    Effect.sync(() => {
      let state = emptyRoomRouteState("room:stop", 10);
      const routed = applyBotDelivery(state, {
        tool: "ask",
        sourceKey: "ask:1",
        sourceMessageId: MessageId.make("source:1"),
        target: BOTS[1]!,
        author: { kind: "bot", botId: BOTS[0]!.botId!, name: BOTS[0]!.name },
        authorMemberId: BOTS[0]!.memberId,
        authorRuntimeMode: "full-access",
        text: "check this",
        envelopeText: "check this",
        createdAt: createdAt(1),
        epoch: state.epoch,
      });
      state = routed.state;
      assert.deepStrictEqual(countWorkLedger(deriveWorkLedger(state)), {
        oweAnswer: 1,
        awaitAnswer: 1,
        receivedHandoff: 0,
      });
      const stopped = stopRoom(state);
      assert.deepStrictEqual(deriveWorkLedger(stopped).items, []);
      // A second stop cannot close anything twice because nothing is open.
      assert.deepStrictEqual(deriveWorkLedger(stopRoom(stopped)).items, []);
    }),
  );

  it.effect("a queued handoff is not closed before it is delivered", () =>
    Effect.sync(() => {
      let state = emptyRoomRouteState("room:queued-tell", 10);
      state = applyBotDelivery(state, {
        tool: "tell",
        sourceKey: "tell:queued",
        sourceMessageId: MessageId.make("source:queued"),
        target: BOTS[1]!,
        author: { kind: "bot", botId: BOTS[0]!.botId!, name: BOTS[0]!.name },
        authorMemberId: BOTS[0]!.memberId,
        authorRuntimeMode: "full-access",
        text: "first handoff",
        envelopeText: "first handoff",
        createdAt: createdAt(1),
        epoch: state.epoch,
      }).state;
      // The target never received it (still pending), so passing on must not close it.
      state = applyBotDelivery(state, {
        tool: "tell",
        sourceKey: "tell:pass-on",
        sourceMessageId: MessageId.make("source:pass-on"),
        target: BOTS[2]!,
        author: { kind: "bot", botId: BOTS[1]!.botId!, name: BOTS[1]!.name },
        authorMemberId: BOTS[1]!.memberId,
        authorRuntimeMode: "full-access",
        text: "passed on",
        envelopeText: "passed on",
        createdAt: createdAt(2),
        epoch: state.epoch,
      }).state;
      assert.lengthOf(state.openTells, 2);
      assert.isTrue(state.pending.some((entry) => entry.sourceKey === "tell:tell:queued"));
    }),
  );

  it.effect("a tell opens a received handoff that its target closes by answering", () =>
    Effect.sync(() => {
      let state = emptyRoomRouteState("room:tell", 10);
      const first = applyBotDelivery(state, {
        tool: "tell",
        sourceKey: "tell:1",
        sourceMessageId: MessageId.make("source:1"),
        target: BOTS[1]!,
        author: { kind: "bot", botId: BOTS[0]!.botId!, name: BOTS[0]!.name },
        authorMemberId: BOTS[0]!.memberId,
        authorRuntimeMode: "full-access",
        text: "handoff",
        envelopeText: "handoff",
        createdAt: createdAt(1),
        epoch: state.epoch,
      });
      // Deliver it first: an undelivered handoff cannot be closed by the target (I38).
      state = commitDelivery(
        first.state,
        first.state.pending.find((entry) => entry.sourceKey === "tell:tell:1")!,
      );
      assert.strictEqual(deriveWorkLedger(state).items[0]?.kind, "received_handoff");
      // The target's new handoff closes its own oldest received handoff before opening another.
      state = applyBotDelivery(state, {
        tool: "tell",
        sourceKey: "tell:2",
        sourceMessageId: MessageId.make("source:2"),
        target: BOTS[2]!,
        author: { kind: "bot", botId: BOTS[1]!.botId!, name: BOTS[1]!.name },
        authorMemberId: BOTS[1]!.memberId,
        authorRuntimeMode: "full-access",
        text: "passed on",
        envelopeText: "passed on",
        createdAt: createdAt(2),
        epoch: state.epoch,
      }).state;
      const tells = deriveWorkLedger(state).items.filter(
        (item) => item.kind === "received_handoff",
      );
      assert.strictEqual(tells.length, 1);
      assert.strictEqual(tells[0]?.memberId, BOTS[2]!.memberId);
    }),
  );
});
