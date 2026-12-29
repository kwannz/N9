// 职责：用属性测试与确定性用例验证房间路由器的三条不变量：至多投递一次、每次人类发言后的移交数不超上限、暂停后的迟到事件不再触发。
// 边界：只测纯状态机，不碰数据库、线程或编排；成员与线程用内存里的最小视图代替。
// 不变量：状态经过 JSON 往返后行为不变，因此重启不会重置计数或丢掉待投队列。
import { assert, describe, it } from "@effect/vitest";
import * as fc from "fast-check";
import {
  BotId,
  MessageId,
  ProjectId,
  RoomMemberId,
  RuntimeMode,
  isRuntimeModeAbove,
  type RoomPendingDelivery,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";

import {
  acceptProposal,
  applyAnswer,
  applyAskExpiry,
  applyAskNudge,
  applyBotDelivery,
  applyHeartbeat,
  applyHumanUtterance,
  commitDelivery,
  demoteToProposal,
  emptyRoomRouteState,
  humanRecipients,
  nextPendingForMember,
  parseRoomMentions,
  requiresProposal,
  resumeRoom,
  stopRoom,
  type RoomRouteMember,
  type RoomRouteState,
} from "./roomRouter.ts";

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

const BOTS = [bot("red"), bot("blue"), bot("green")];
const MEMBERS = [human, ...BOTS];

const roundTrip = (state: RoomRouteState): RoomRouteState =>
  JSON.parse(JSON.stringify(state)) as RoomRouteState;

interface Committed {
  readonly deliveryId: string;
  readonly targetMemberId: string;
  readonly kind: RoomPendingDelivery["kind"];
}

/** Delivers everything that is ready, mirroring RoomService's drain loop. */
function drain(state: RoomRouteState, ready: (memberId: string) => boolean) {
  let next = state;
  const committed: Committed[] = [];
  for (;;) {
    let progressed = false;
    for (const member of MEMBERS) {
      if (!ready(member.memberId)) continue;
      const entry = nextPendingForMember(next, member.memberId);
      if (entry === null) continue;
      committed.push({
        deliveryId: entry.deliveryId,
        targetMemberId: entry.targetMemberId,
        kind: entry.kind,
      });
      next = commitDelivery(next, entry);
      progressed = true;
      if (next.paused) return { state: next, committed };
    }
    if (!progressed) return { state: next, committed };
  }
}

const Step = Schema.Struct({
  kind: Schema.Literals(["human", "ask", "tell", "stop"]),
  target: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(2)),
  text: Schema.String,
});

const Steps = Arbitrary.array(Arbitrary.schema(Step), { maxLength: 24 });

describe("room router", () => {
  it.effect("parses only human @mentions and @everyone", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(parseRoomMentions("@Red fix this, @blue too", BOTS), {
        everyone: false,
        names: ["red", "blue"],
      });
      assert.deepStrictEqual(parseRoomMentions("> @blue said this\n@Red look", BOTS), {
        everyone: false,
        names: ["red"],
      });
      assert.deepStrictEqual(parseRoomMentions("@everyone standup", BOTS), {
        everyone: true,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@nobody hi", BOTS), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(
        humanRecipients("mentions", parseRoomMentions("@red hi", BOTS), MEMBERS),
        [BOTS[0]!.memberId],
      );
      assert.deepStrictEqual(humanRecipients("all", parseRoomMentions("hi", BOTS), MEMBERS), [
        BOTS[0]!.memberId,
        BOTS[1]!.memberId,
        BOTS[2]!.memberId,
      ]);
    }),
  );

  it.effect("keeps an entry pending until its member is ready, then delivers it once", () =>
    Effect.sync(() => {
      let state = emptyRoomRouteState("room:queue", 5);
      const routed = applyHumanUtterance(state, {
        roomName: "Test",
        text: "look at this",
        authorName: "You",
        messageId: MessageId.make("message:human:1"),
        recipients: [BOTS[0]!],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      state = routed.state;
      const busy = drain(state, () => false);
      assert.lengthOf(busy.committed, 0);
      assert.lengthOf(busy.state.pending, 1);
      const later = drain(busy.state, (memberId) => memberId === BOTS[0]!.memberId);
      assert.lengthOf(later.committed, 1);
      assert.lengthOf(later.state.pending, 0);
      const again = drain(later.state, () => true);
      assert.lengthOf(again.committed, 0);
    }),
  );

  it.effect("a stopped room ignores a late ask and does not advance its handoff count", () =>
    Effect.sync(() => {
      const started = emptyRoomRouteState("room:stop", 5);
      const stopped = stopRoom(started);
      const routed = applyBotDelivery(stopped, {
        tool: "ask",
        sourceKey: "late",
        sourceMessageId: MessageId.make("message:late"),
        target: BOTS[1]!,
        author: { kind: "bot", botId: BOTS[0]!.botId!, name: BOTS[0]!.name },
        authorMemberId: BOTS[0]!.memberId,
        authorRuntimeMode: "full-access",
        text: "late question",
        envelopeText: "late question",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: started.epoch,
      });
      assert.strictEqual(routed.refusal, "paused");
      assert.strictEqual(routed.state.handoffCount, stopped.handoffCount);
      assert.lengthOf(routed.state.pending, 0);
      const drained = drain(routed.state, () => true);
      assert.lengthOf(drained.committed, 0);
    }),
  );

  it.effect("allowSelf lets a bot tell itself but keeps every other refusal", () =>
    Effect.sync(() => {
      const red = BOTS[0]!;
      const selfTell = (state: RoomRouteState, allowSelf: boolean) =>
        applyBotDelivery(state, {
          tool: "tell",
          sourceKey: `self:${allowSelf}`,
          sourceMessageId: MessageId.make("message:self"),
          target: red,
          author: { kind: "bot", botId: red.botId!, name: red.name },
          authorMemberId: red.memberId,
          authorRuntimeMode: "full-access",
          text: "continue in docs",
          envelopeText: "continue in docs",
          createdAt: "2026-01-01T00:00:00.000Z",
          epoch: state.epoch,
          projectId: ProjectId.make("project:docs"),
          allowSelf,
        });
      const open = emptyRoomRouteState("room:self", 5);
      assert.strictEqual(selfTell(open, false).refusal, "same_member");
      const moved = selfTell(open, true);
      assert.isNull(moved.refusal);
      assert.strictEqual(moved.state.pending[0]?.targetMemberId, red.memberId);
      assert.strictEqual(moved.state.pending[0]?.projectId, "project:docs");
      assert.strictEqual(selfTell(stopRoom(open), true).refusal, "paused");
      const full = { ...open, handoffCount: 5 };
      assert.strictEqual(selfTell(full, true).refusal, "limit");
    }),
  );

  it.effect("downgrades a delivery to a proposal when the target runs in a broader mode", () =>
    Effect.sync(() => {
      const cautious = [bot("red", "approval-required"), bot("blue", "full-access")];
      let state = emptyRoomRouteState("room:proposal", 5);
      const routed = applyBotDelivery(state, {
        tool: "tell",
        sourceKey: "handoff",
        sourceMessageId: MessageId.make("message:handoff"),
        target: cautious[1]!,
        author: { kind: "bot", botId: cautious[0]!.botId!, name: cautious[0]!.name },
        authorMemberId: cautious[0]!.memberId,
        authorRuntimeMode: "approval-required",
        text: "take over",
        envelopeText: "take over",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: state.epoch,
      });
      assert.isNull(routed.refusal);
      state = routed.state;
      assert.strictEqual(state.pending[0]?.status, "proposal");
      const drained = drain(state, () => true);
      assert.lengthOf(drained.committed, 0);
      assert.strictEqual(drained.state.pending[0]?.status, "proposal");
    }),
  );

  it.effect("resuming drops stale bot deliveries but keeps human copies", () =>
    Effect.sync(() => {
      let state = emptyRoomRouteState("room:resume", 5);
      const first = applyHumanUtterance(state, {
        roomName: "Test",
        text: "hello",
        authorName: "You",
        messageId: MessageId.make("message:human:1"),
        recipients: [BOTS[0]!],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      state = stopRoom(first.state);
      const resumed = resumeRoom(state);
      assert.isFalse(resumed.paused);
      assert.lengthOf(resumed.pending, 1);
      assert.strictEqual(resumed.pending[0]?.kind, "human");
      assert.strictEqual(resumed.pending[0]?.epoch, resumed.epoch);
    }),
  );

  it.effect(
    "property: no duplicate delivery, handoff cap holds, and JSON round-trips behave the same",
    () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          Steps,
          (steps) => {
            let state = roundTrip(emptyRoomRouteState("room:property", 3));
            const committed: Committed[] = [];
            let botTurnsSinceHuman = 0;
            let pausedByLimit = false;
            for (const [index, step] of steps.entries()) {
              if (step.kind === "stop") {
                state = roundTrip(stopRoom(state));
                continue;
              }
              if (step.kind === "human") {
                if (pausedByLimit) {
                  // A human reply is the only way to continue a capped room.
                  pausedByLimit = false;
                }
                const routed = applyHumanUtterance(state, {
                  roomName: "Property",
                  text: step.text,
                  authorName: "You",
                  messageId: MessageId.make(`message:human:${index}`),
                  recipients: BOTS,
                  eventSequence: index,
                  createdAt: "2026-01-01T00:00:00.000Z",
                });
                if (routed.refusal !== null) return false;
                state = roundTrip(routed.state);
                botTurnsSinceHuman = 0;
                pausedByLimit = false;
              } else {
                const author = BOTS[(step.target + 1) % BOTS.length]!;
                const target = BOTS[step.target]!;
                if (author.memberId === target.memberId) continue;
                const routed = applyBotDelivery(state, {
                  tool: step.kind,
                  sourceKey: `step-${index}`,
                  sourceMessageId: MessageId.make(`message:step:${index}`),
                  target,
                  author: { kind: "bot", botId: author.botId!, name: author.name },
                  authorMemberId: author.memberId,
                  authorRuntimeMode: "full-access",
                  text: step.text,
                  envelopeText: step.text,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  epoch: pausedByLimit ? state.epoch - 1 : state.epoch,
                });
                if (routed.refusal !== null && routed.refusal !== "paused") return false;
                state = roundTrip(routed.state);
                if (pausedByLimit && routed.refusal === "paused" && routed.state.handoffCount > 3) {
                  return false;
                }
              }
              const drained = drain(state, () => true);
              state = roundTrip(drained.state);
              for (const entry of drained.committed) {
                committed.push(entry);
                if (entry.kind !== "human") botTurnsSinceHuman += 1;
              }
              if (botTurnsSinceHuman > 3) return false;
              if (state.handoffCount > state.handoffLimit) return false;
              if (state.paused && state.stopReason === "handoff_limit") pausedByLimit = true;
              if (pausedByLimit && state.handoffCount > state.handoffLimit) return false;
            }
            const deliveryIds = committed.map((entry) => entry.deliveryId);
            if (new Set(deliveryIds).size !== deliveryIds.length) return false;
            const pendingIds = state.pending.map((entry) => entry.deliveryId);
            if (new Set(pendingIds).size !== pendingIds.length) return false;
            for (const pending of pendingIds) {
              if (deliveryIds.includes(pending)) return false;
            }
            return true;
          },
          { runs: 120, seed: "room-router" },
        );
        assert.strictEqual(
          result._tag,
          "Passed",
          result._tag === "Passed" ? undefined : Arbitrary.formatCheckFailure(result),
        );
      }),
  );

  it.effect("property: a capped room never delivers another bot turn until a human replies", () =>
    Effect.gen(function* () {
      const result = yield* Arbitrary.checkEffect(
        Steps,
        (steps) => {
          let state = emptyRoomRouteState("room:cap", 1);
          let botTurns = 0;
          for (const [index, step] of steps.entries()) {
            if (step.kind === "human") {
              const routed = applyHumanUtterance(state, {
                roomName: "Cap",
                text: step.text,
                authorName: "You",
                messageId: MessageId.make(`message:cap-human:${index}`),
                recipients: BOTS,
                eventSequence: index,
                createdAt: "2026-01-01T00:00:00.000Z",
              });
              state = routed.state;
              botTurns = 0;
              continue;
            }
            if (step.kind === "stop") {
              state = stopRoom(state);
              continue;
            }
            const author = BOTS[(step.target + 1) % BOTS.length]!;
            const target = BOTS[step.target]!;
            const routed = applyBotDelivery(state, {
              tool: step.kind,
              sourceKey: `cap-${index}`,
              sourceMessageId: MessageId.make(`message:cap:${index}`),
              target,
              author: { kind: "bot", botId: author.botId!, name: author.name },
              authorMemberId: author.memberId,
              authorRuntimeMode: "full-access",
              text: step.text,
              envelopeText: step.text,
              createdAt: "2026-01-01T00:00:00.000Z",
              epoch: state.epoch,
            });
            state = routed.state;
            const drained = drain(state, () => true);
            state = drained.state;
            const botCommits = drained.committed.filter((entry) => entry.kind !== "human").length;
            botTurns += botCommits;
            if (botTurns > 1) return false;
            if (state.handoffCount > state.handoffLimit) return false;
          }
          return true;
        },
        { runs: 120, seed: "room-cap" },
      );
      assert.strictEqual(
        result._tag,
        "Passed",
        result._tag === "Passed" ? undefined : Arbitrary.formatCheckFailure(result),
      );
    }),
  );
});

describe("room routing review fixes", () => {
  const state = () => emptyRoomRouteState("room:review", 5);
  const low = bot("low", "approval-required");
  const high = bot("high", "full-access");

  it.effect("a proposal never registers an open ask, so its target's output is not an answer", () =>
    Effect.sync(() => {
      const routed = applyBotDelivery(state(), {
        tool: "ask",
        sourceKey: "ask-1",
        sourceMessageId: MessageId.make("message:ask-1"),
        target: high,
        author: { kind: "bot", botId: low.botId!, name: low.name },
        authorMemberId: low.memberId,
        authorRuntimeMode: low.runtimeMode,
        text: "do the thing",
        envelopeText: "do the thing",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: 0,
      });
      assert.isNull(routed.refusal);
      assert.strictEqual(routed.state.pending[0]?.status, "proposal");
      assert.lengthOf(routed.state.openAsks, 0);
      const answered = applyAnswer(routed.state, {
        askId: routed.state.pending[0]!.deliveryId,
        targetMemberId: high.memberId,
        asker: low,
        author: { kind: "bot", botId: high.botId!, name: high.name },
        authorRuntimeMode: high.runtimeMode,
        answerText: "done",
        envelopeText: "done",
        createdAt: "2026-01-01T00:01:00.000Z",
      });
      assert.strictEqual(answered.refusal, "stale");
    }),
  );

  it.effect("an answer carries its own source id, so the timeline keeps both deliveries", () =>
    Effect.sync(() => {
      const asked = applyBotDelivery(state(), {
        tool: "ask",
        sourceKey: "ask-2",
        sourceMessageId: MessageId.make("message:ask-2"),
        target: high,
        author: { kind: "bot", botId: low.botId!, name: low.name },
        authorMemberId: low.memberId,
        // The target's mode equals the author's: this delivery is not a proposal.
        authorRuntimeMode: "full-access",
        text: "question",
        envelopeText: "question",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: 0,
      });
      const ask = asked.state.pending[0]!;
      const answered = applyAnswer(asked.state, {
        askId: ask.deliveryId,
        targetMemberId: high.memberId,
        asker: low,
        author: { kind: "bot", botId: high.botId!, name: high.name },
        authorRuntimeMode: "full-access",
        answerText: "answer",
        envelopeText: "answer",
        createdAt: "2026-01-01T00:01:00.000Z",
      });
      const answer = answered.state.pending.find((entry) => entry.kind === "answer");
      assert.isDefined(answer);
      assert.strictEqual(answer?.sourceMessageId, answer?.deliveryId);
      assert.notStrictEqual(answer?.sourceMessageId, ask.sourceMessageId);
    }),
  );

  it.effect("mentions inside an email address do not wake anyone", () =>
    Effect.sync(() => {
      const parsed = parseRoomMentions("mail a@everyone.com or b@red.example", [
        { name: "red" },
        { name: "blue" },
      ]);
      assert.isFalse(parsed.everyone);
      assert.deepStrictEqual(parsed.names, []);
      const direct = parseRoomMentions("please ask @red about it", [{ name: "red" }]);
      assert.deepStrictEqual(direct.names, ["red"]);
    }),
  );

  it.effect("a command id that names an object prototype key is not a receipt", () =>
    Effect.sync(() => {
      const routed = applyHumanUtterance(state(), {
        roomName: "Test",
        text: "hello",
        authorName: "You",
        messageId: MessageId.make("message:human:proto"),
        recipients: [low],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        commandId: "constructor",
      });
      assert.isNull(routed.refusal);
      assert.lengthOf(routed.state.humanUtterances, 1);
    }),
  );
});

const MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const lowerMode = (left: RuntimeMode, right: RuntimeMode): RuntimeMode =>
  MODE_RANK[left] <= MODE_RANK[right] ? left : right;

const AnswerShape = Schema.Struct({
  askerMode: RuntimeMode,
  answerMode: RuntimeMode,
  currentAuthorMode: RuntimeMode,
});
const AnswerShapes = Arbitrary.schema(AnswerShape);

describe("room routing answer authority (I7)", () => {
  const asker = bot("asker", "auto");
  const answerer = bot("answerer", "auto");

  const answered = (answerMode: RuntimeMode) => {
    const asked = applyBotDelivery(emptyRoomRouteState("room:answer", 10), {
      tool: "ask",
      sourceKey: "ask:answer",
      sourceMessageId: MessageId.make("message:ask:answer"),
      target: answerer,
      author: { kind: "bot", botId: asker.botId!, name: asker.name },
      authorMemberId: asker.memberId,
      // 全权作者：提问本身不是提议，回答才进入待投队列。
      authorRuntimeMode: "full-access",
      text: "question",
      envelopeText: "question",
      createdAt: "2026-01-01T00:00:00.000Z",
      epoch: 0,
    });
    assert.isNull(asked.refusal);
    return applyAnswer(asked.state, {
      askId: asked.state.pending[0]!.deliveryId,
      targetMemberId: answerer.memberId,
      asker,
      author: { kind: "bot", botId: answerer.botId!, name: answerer.name },
      authorRuntimeMode: answerMode,
      answerText: "answer",
      envelopeText: "answer",
      createdAt: "2026-01-01T00:01:00.000Z",
    });
  };

  it.effect("an answer names its author, so a downgraded answerer needs a human click", () =>
    Effect.sync(() => {
      const routed = answered("auto");
      assert.isNull(routed.refusal);
      const answer = routed.state.pending.find((entry) => entry.kind === "answer");
      assert.isDefined(answer);
      // 回答者是回答的产出者；回答投递给当初的提问者。
      assert.strictEqual(answer?.senderMemberId, answerer.memberId);
      assert.strictEqual(answer?.targetMemberId, asker.memberId);
      assert.strictEqual(answer?.runtimeModeCeiling, "auto");
      // 排队期间回答者被降为 approval-required：目标（提问者）的 auto 高过作者现权。
      assert.isTrue(requiresProposal(answer!, asker.runtimeMode, "approval-required"));
      assert.isTrue(requiresProposal(answer!, asker.runtimeMode, "auto-accept-edits"));
      assert.isFalse(requiresProposal(answer!, asker.runtimeMode, "auto"));
      const demoted = demoteToProposal(routed.state, answer!.deliveryId);
      assert.strictEqual(
        demoted.pending.find((entry) => entry.deliveryId === answer!.deliveryId)?.status,
        "proposal",
      );
    }),
  );

  it.effect(
    "property: the queued answer is demoted exactly by the answerer's live ceiling (I7)",
    () =>
      Effect.gen(function* () {
        const result = yield* Arbitrary.checkEffect(
          AnswerShapes,
          (shape) => {
            const routed = answered(shape.answerMode);
            if (routed.refusal !== null) return false;
            const answer = routed.state.pending.find((entry) => entry.kind === "answer");
            if (answer === undefined || answer.senderMemberId !== answerer.memberId) return false;
            if (answer.runtimeModeCeiling !== shape.answerMode) return false;
            // 派发时用作者此刻的模式复核：降级后的有效上限是两者中较低者，而不是排队时冻结的值。
            const liveCeiling = lowerMode(shape.answerMode, shape.currentAuthorMode);
            return (
              requiresProposal(answer, shape.askerMode, shape.currentAuthorMode) ===
              isRuntimeModeAbove(shape.askerMode, liveCeiling)
            );
          },
          { runs: 80, seed: "answer-authority" },
        );
        assert.strictEqual(
          result._tag,
          "Passed",
          result._tag === "Passed" ? undefined : Arbitrary.formatCheckFailure(result),
        );
      }),
  );
});

describe("room routing delivery-time fixes", () => {
  const authored = (
    routed: ReturnType<typeof applyBotDelivery>,
    sourceKey: string,
    target: RoomRouteMember,
  ) =>
    routed.state.pending.find(
      (entry) => entry.sourceKey === sourceKey && entry.targetMemberId === target.memberId,
    )!;

  it.effect("Resume keeps the per-utterance handoff count until a human speaks (I20)", () =>
    Effect.sync(() => {
      const red = bot("red", "full-access");
      const blue = bot("blue", "full-access");
      let state = emptyRoomRouteState("room:resume-cap", 1);
      state = applyHumanUtterance(state, {
        roomName: "Cap",
        text: "go",
        authorName: "You",
        messageId: MessageId.make("message:human:cap"),
        recipients: [blue],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      }).state;
      const told = applyBotDelivery(state, {
        tool: "tell",
        sourceKey: "tell:cap",
        sourceMessageId: MessageId.make("message:tell:cap"),
        target: blue,
        author: { kind: "bot", botId: red.botId!, name: red.name },
        authorMemberId: red.memberId,
        authorRuntimeMode: red.runtimeMode,
        text: "handoff",
        envelopeText: "handoff",
        createdAt: "2026-01-01T00:00:01.000Z",
        epoch: state.epoch,
      });
      assert.isNull(told.refusal);
      state = commitDelivery(told.state, authored(told, "tell:tell:cap", blue));
      assert.isTrue(state.paused);
      assert.strictEqual(state.handoffCount, 1);

      const resumed = resumeRoom(state);
      assert.isFalse(resumed.paused);
      assert.strictEqual(resumed.handoffCount, 1, "a bare Resume must not reset the budget");
      const blocked = applyBotDelivery(resumed, {
        tool: "tell",
        sourceKey: "tell:after-resume",
        sourceMessageId: MessageId.make("message:tell:after-resume"),
        target: blue,
        author: { kind: "bot", botId: red.botId!, name: red.name },
        authorMemberId: red.memberId,
        authorRuntimeMode: red.runtimeMode,
        text: "more",
        envelopeText: "more",
        createdAt: "2026-01-01T00:00:02.000Z",
        epoch: resumed.epoch,
      });
      assert.strictEqual(blocked.refusal, "limit");

      // A human utterance is the only reset.
      const spoke = applyHumanUtterance(resumed, {
        roomName: "Cap",
        text: "continue",
        authorName: "You",
        messageId: MessageId.make("message:human:cap-2"),
        recipients: [blue],
        eventSequence: 2,
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      assert.strictEqual(spoke.state.handoffCount, 0);
    }),
  );

  it.effect("an accepted proposal drains even after a newer delivery raised the watermark", () =>
    Effect.sync(() => {
      const low = bot("low", "approval-required");
      const high = bot("high", "full-access");
      let state = emptyRoomRouteState("room:accept", 10);
      const proposal = applyBotDelivery(state, {
        tool: "ask",
        sourceKey: "ask:proposal",
        sourceMessageId: MessageId.make("message:ask:proposal"),
        target: high,
        author: { kind: "bot", botId: low.botId!, name: low.name },
        authorMemberId: low.memberId,
        authorRuntimeMode: low.runtimeMode,
        text: "take this",
        envelopeText: "take this",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: state.epoch,
      });
      assert.strictEqual(proposal.state.pending[0]?.status, "proposal");
      state = proposal.state;
      const spoke = applyHumanUtterance(state, {
        roomName: "Accept",
        text: "newer instruction",
        authorName: "You",
        messageId: MessageId.make("message:human:newer"),
        recipients: [high],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      const humanCopy = spoke.state.pending.find((entry) => entry.kind === "human")!;
      state = commitDelivery(spoke.state, humanCopy);
      assert.strictEqual(state.watermarks[high.memberId], humanCopy.sequence);
      const proposalId = state.pending.find((entry) => entry.status === "proposal")!.deliveryId;
      const accepted = acceptProposal(state, proposalId);
      assert.isNull(accepted.refusal);
      const acceptedEntry = accepted.state.pending.find(
        (entry) => entry.deliveryId === proposalId,
      )!;
      assert.strictEqual(acceptedEntry.status, "pending");
      assert.isNull(acceptedEntry.runtimeModeCeiling);
      assert.strictEqual(
        nextPendingForMember(accepted.state, high.memberId)?.deliveryId,
        proposalId,
      );
      const committed = commitDelivery(accepted.state, acceptedEntry);
      assert.strictEqual(committed.pending.length, 0);
    }),
  );

  it.effect("delivery-time I7: queued deliveries follow the target's current mode", () =>
    Effect.sync(() => {
      const author = bot("author", "auto");
      const target = bot("target", "auto");
      const routed = applyBotDelivery(emptyRoomRouteState("room:ceiling", 10), {
        tool: "ask",
        sourceKey: "ask:ceiling",
        sourceMessageId: MessageId.make("message:ask:ceiling"),
        target,
        author: { kind: "bot", botId: author.botId!, name: author.name },
        authorMemberId: author.memberId,
        authorRuntimeMode: author.runtimeMode,
        text: "do it",
        envelopeText: "do it",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: 0,
      });
      const entry = routed.state.pending[0]!;
      assert.strictEqual(entry.status, "pending");
      assert.isTrue(requiresProposal(entry, "full-access", "auto"));
      // A later downgrade of the author also lowers the ceiling.
      assert.isTrue(requiresProposal(entry, "auto", "approval-required"));
      assert.isFalse(requiresProposal(entry, "auto", "auto"));
      const demoted = demoteToProposal(routed.state, entry.deliveryId);
      assert.strictEqual(demoted.pending[0]?.status, "proposal");
      assert.lengthOf(demoted.openAsks, 0, "a proposal must not register unfinished work");
      const accepted = acceptProposal(demoted, entry.deliveryId);
      assert.isNull(accepted.refusal);
      assert.isFalse(
        requiresProposal(accepted.state.pending[0]!, "full-access", "auto"),
        "a human click clears the ceiling",
      );
      const humanCopy = applyHumanUtterance(emptyRoomRouteState("room:ceiling", 10), {
        roomName: "Ceiling",
        text: "hello",
        authorName: "You",
        messageId: MessageId.make("message:human:ceiling"),
        recipients: [target],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
      }).state.pending[0]!;
      assert.isFalse(requiresProposal(humanCopy, "full-access", null));
    }),
  );

  it.effect("refuses a human utterance that would grow the pending queue past its cap", () =>
    Effect.sync(() => {
      let state = emptyRoomRouteState("room:human-pending-cap", 1_000_000);
      for (let index = 0; index < 200; index += 1) {
        const routed = applyHumanUtterance(state, {
          roomName: "Cap",
          text: `message ${index}`,
          authorName: "You",
          messageId: MessageId.make(`message:human-cap:${index}`),
          recipients: [BOTS[0]!],
          eventSequence: index,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        assert.isNull(routed.refusal);
        state = routed.state;
      }
      assert.lengthOf(state.pending, 200);
      const over = applyHumanUtterance(state, {
        roomName: "Cap",
        text: "one too many",
        authorName: "You",
        messageId: MessageId.make("message:human-cap:over"),
        recipients: [BOTS[0]!],
        eventSequence: 201,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      assert.strictEqual(over.refusal, "limit");
      assert.strictEqual(over.state.humanUtteranceCount, 200);
      assert.lengthOf(over.state.pending, 200);
      assert.notInclude(
        over.state.humanUtterances.map((utterance) => utterance.text),
        "one too many",
      );
    }),
  );

  it.effect(
    "property: a member whose queue is full never keeps the others from being reached",
    () =>
      Effect.sync(() => {
        const [stuck, ...others] = BOTS as [RoomRouteMember, ...Array<RoomRouteMember>];
        const say = (
          state: RoomRouteState,
          id: string,
          recipients: ReadonlyArray<RoomRouteMember>,
        ) =>
          applyHumanUtterance(state, {
            roomName: "Full",
            text: id,
            authorName: "You",
            messageId: MessageId.make(`message:${id}`),
            recipients,
            eventSequence: 1,
            createdAt: "2026-01-01T00:00:00.000Z",
          });
        let full = emptyRoomRouteState("room:full-member", 1_000_000);
        for (let index = 0; index < 200; index += 1)
          full = say(full, `fill-${index}`, [stuck]).state;
        const waiting = (state: RoomRouteState, member: RoomRouteMember) =>
          state.pending.filter((entry) => entry.targetMemberId === member.memberId).length;
        fc.assert(
          fc.property(
            fc.array(fc.constantFrom("everyone", "others", "ask-full", "ask-other", "heartbeat"), {
              minLength: 1,
              maxLength: 30,
            }),
            (steps) => {
              let state = full;
              for (const [index, step] of steps.entries()) {
                const before = state;
                if (step === "everyone" || step === "others") {
                  const routed = say(state, `${step}-${index}`, step === "others" ? others : BOTS);
                  assert.isNull(routed.refusal);
                  state = routed.state;
                  for (const member of others) {
                    assert.strictEqual(waiting(state, member), waiting(before, member) + 1);
                  }
                } else if (step === "heartbeat") {
                  state = applyHeartbeat(state, {
                    memberId: others[0]!.memberId,
                    slotKey: `slot-${index}`,
                    text: "look around",
                    author: { kind: "human", name: "You" },
                    createdAt: "2026-01-01T00:00:00.000Z",
                  }).state;
                } else {
                  const target = step === "ask-full" ? stuck : others[1]!;
                  const author = others[0]!;
                  const routed = applyBotDelivery(state, {
                    tool: "ask",
                    sourceKey: `${step}-${index}`,
                    sourceMessageId: MessageId.make(`message:${step}-${index}`),
                    target,
                    author: { kind: "bot", botId: author.botId!, name: author.name },
                    authorMemberId: author.memberId,
                    authorRuntimeMode: author.runtimeMode,
                    text: "question",
                    envelopeText: "question",
                    createdAt: "2026-01-01T00:00:00.000Z",
                    epoch: state.epoch,
                  });
                  assert.strictEqual(routed.refusal, step === "ask-full" ? "busy" : null);
                  state = routed.state;
                }
                assert.isFalse(state.paused);
                assert.strictEqual(waiting(state, stuck), 200);
              }
            },
          ),
          { numRuns: 60, seed: 20261226 },
        );
      }),
  );

  it.effect("the open-work cap pauses instead of silently evicting an unanswered ask (I38)", () =>
    Effect.sync(() => {
      const author = bot("author", "full-access");
      const target = bot("target", "full-access");
      const ask = (state: RoomRouteState, index: number) =>
        applyBotDelivery(state, {
          tool: "ask",
          sourceKey: `cap-${index}`,
          sourceMessageId: MessageId.make(`message:cap:${index}`),
          target,
          author: { kind: "bot", botId: author.botId!, name: author.name },
          authorMemberId: author.memberId,
          authorRuntimeMode: author.runtimeMode,
          text: `question ${index}`,
          envelopeText: `question ${index}`,
          createdAt: "2026-01-01T00:00:00.000Z",
          epoch: state.epoch,
        });
      let state = emptyRoomRouteState("room:open-cap", 1_000_000);
      for (let index = 0; index < 200; index += 1) {
        const routed = ask(state, index);
        assert.isNull(routed.refusal);
        const entry = authored(routed, `ask:cap-${index}`, target);
        state = commitDelivery(routed.state, entry);
      }
      assert.lengthOf(state.openAsks, 200);
      const over = ask(state, 200);
      assert.strictEqual(over.refusal, "limit");
      assert.isTrue(over.state.paused);
    }),
  );
});

describe("room mention prefix, code block and normalization support", () => {
  const members = [{ name: "规划师" }, { name: "多并行开发者" }, { name: "leon" }] as const;

  it.effect("matches Chinese concatenated @names and punctuation-separated lists", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(parseRoomMentions("@规划师请评估", members), {
        everyone: false,
        names: ["规划师"],
      });
      assert.deepStrictEqual(parseRoomMentions("请@多并行开发者处理", members), {
        everyone: false,
        names: ["多并行开发者"],
      });
      assert.deepStrictEqual(parseRoomMentions("@规划师、@多并行开发者", members), {
        everyone: false,
        names: ["规划师", "多并行开发者"],
      });
      assert.deepStrictEqual(parseRoomMentions("@规划师”…—～ 请看", members), {
        everyone: false,
        names: ["规划师"],
      });
      // Longest known name wins when one name is a prefix of another.
      assert.deepStrictEqual(
        parseRoomMentions("@规划师助理请处理", [{ name: "规划师" }, { name: "规划师助理" }]),
        { everyone: false, names: ["规划师助理"] },
      );
    }),
  );

  it.effect("ignores @mentions inside fenced and inline code blocks", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(parseRoomMentions("`@规划师` 请看", members), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(
        parseRoomMentions("```ts\n@规划师\n```\n请 @多并行开发者 处理", members),
        { everyone: false, names: ["多并行开发者"] },
      );
      assert.deepStrictEqual(parseRoomMentions("~~~\n@规划师\n~~~\n@leon", members), {
        everyone: false,
        names: ["leon"],
      });
      assert.deepStrictEqual(parseRoomMentions("`@everyone` 不算", members), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(
        parseRoomMentions("> @everyone\n~~~\n@everyone\n~~~\n``@everyone``", members),
        { everyone: false, names: [] },
      );
    }),
  );

  it.effect("normalizes NFC and NFD member names and text in both directions", () =>
    Effect.sync(() => {
      const decomposed = "cafe\u0301";
      const composed = "café";
      assert.deepStrictEqual(parseRoomMentions(`@${composed} 请看`, [{ name: decomposed }]), {
        everyone: false,
        names: [composed],
      });
      assert.deepStrictEqual(parseRoomMentions(`@${decomposed} 请看`, [{ name: composed }]), {
        everyone: false,
        names: [composed],
      });
      const nfdMember: RoomRouteMember = {
        ...bot("accent"),
        name: decomposed,
      };
      assert.deepStrictEqual(
        humanRecipients("mentions", parseRoomMentions(`@${composed} 请看`, [nfdMember]), [
          human,
          nfdMember,
        ]),
        [nfdMember.memberId],
      );
    }),
  );

  it.effect("property: arbitrary Chinese prefixes, lists and code blocks route precisely", () =>
    Effect.sync(() => {
      const names = ["规划师", "多并行开发者", "规划者与监督者", "发布就绪", "leon"] as const;
      const prefixes = ["", " ", "请", "麻烦", "请看。", "hello ", "\n"] as const;
      const suffixes = [" 看下", "请评估", "处理", "、", "。", "”", "…", "—", "～"] as const;
      fc.assert(
        fc.property(
          fc.constantFrom(...names),
          fc.constantFrom(...prefixes),
          fc.constantFrom(...suffixes),
          (name, prefix, suffix) => {
            const parsed = parseRoomMentions(`${prefix}@${name}${suffix}`, [{ name }]);
            assert.deepStrictEqual(parsed, { everyone: false, names: [name.toLowerCase()] });
          },
        ),
        { numRuns: 250 },
      );
      fc.assert(
        fc.property(
          fc.constantFrom(...names),
          fc.constantFrom("`", "```", "~~~"),
          (name, fence) => {
            const text =
              fence === "`"
                ? `${fence}@${name}${fence}`
                : `${fence}\n@${name}\n${fence}\noutside @${name} 请处理`;
            const parsed = parseRoomMentions(text, [{ name }]);
            if (fence === "`") {
              assert.deepStrictEqual(parsed, { everyone: false, names: [] });
            } else {
              assert.deepStrictEqual(parsed, { everyone: false, names: [name.toLowerCase()] });
            }
          },
        ),
        { numRuns: 250 },
      );
      fc.assert(
        fc.property(
          fc.constantFrom("café", "naïve", "规划师", "leon"),
          fc.constantFrom<"NFC" | "NFD">("NFC", "NFD"),
          fc.constantFrom<"NFC" | "NFD">("NFC", "NFD"),
          (rawName, memberForm, textForm) => {
            const memberName = rawName.normalize(memberForm);
            const textName = rawName.normalize(textForm);
            const parsed = parseRoomMentions(`@${textName} 请看`, [{ name: memberName }]);
            assert.deepStrictEqual(parsed, {
              everyone: false,
              names: [rawName.normalize("NFC").toLowerCase()],
            });
          },
        ),
        { numRuns: 250 },
      );
    }),
  );
});

describe("room mention spaced, punctuation and prefix-overlap names", () => {
  it.effect("matches full member names containing spaces, CJK and full-width punctuation", () =>
    Effect.sync(() => {
      const members = [
        { name: "01 Lead（负责人）" },
        { name: "02 Researcher（调研工程师）" },
        { name: "Ann" },
        { name: "Ann Lee" },
      ] as const;
      assert.deepStrictEqual(parseRoomMentions("@01 Lead（负责人）  测试点名", members), {
        everyone: false,
        names: ["01 lead（负责人）"],
      });
      assert.deepStrictEqual(
        parseRoomMentions("请 @02 Researcher（调研工程师），并看看 @01 Lead（负责人）！", members),
        { everyone: false, names: ["02 researcher（调研工程师）", "01 lead（负责人）"] },
      );
      assert.deepStrictEqual(parseRoomMentions("（@Ann Lee）请回复", members), {
        everyone: false,
        names: ["ann lee"],
      });
      assert.deepStrictEqual(parseRoomMentions("前 @Ann Lee，后 @Ann。", members), {
        everyone: false,
        names: ["ann lee", "ann"],
      });
      assert.deepStrictEqual(
        humanRecipients("mentions", parseRoomMentions("@Ann Lee hi", members), [
          human,
          { ...bot("ann"), name: "Ann" },
          { ...bot("ann-lee"), name: "Ann Lee" },
        ]),
        [RoomMemberId.make("bot:ann-lee")],
      );
    }),
  );

  it.effect("prefers the longest known name at each @ and validates the tail boundary", () =>
    Effect.sync(() => {
      const members = [
        { name: "Ann" },
        { name: "Ann Lee" },
        { name: "01 Lead（负责人）" },
      ] as const;
      assert.deepStrictEqual(parseRoomMentions("@Ann Lee please", members), {
        everyone: false,
        names: ["ann lee"],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann please", members), {
        everyone: false,
        names: ["ann"],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann LeeX", members), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann LeeX", [{ name: "Ann Lee" }]), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann.Lee", [{ name: "Ann Lee" }]), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann Lee.", members), {
        everyone: false,
        names: ["ann lee"],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann Lee.Next", members), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann Lee.Next", [{ name: "Ann Lee" }]), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann Lee!", members), {
        everyone: false,
        names: ["ann lee"],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann.请回复", members), {
        everyone: false,
        names: ["ann"],
      });
      assert.deepStrictEqual(parseRoomMentions("@01 Lead（负责人）.请回复", members), {
        everyone: false,
        names: ["01 lead（负责人）"],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann.Lee", members), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann Lee.请回复", members), {
        everyone: false,
        names: ["ann lee"],
      });
      assert.deepStrictEqual(parseRoomMentions("@Ann.Next", members), {
        everyone: false,
        names: [],
      });
    }),
  );

  it.effect("keeps @everyone reserved and ignores emails and code blocks", () =>
    Effect.sync(() => {
      const members = [{ name: "01 Lead（负责人）" }, { name: "everyone" }] as const;
      assert.deepStrictEqual(parseRoomMentions("@everyone 大家好", members), {
        everyone: true,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Everyone， 大家好", members), {
        everyone: true,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@Everyone，", members), {
        everyone: true,
        names: [],
      });
      const plain = [{ name: "01 Lead（负责人）" }] as const;
      assert.deepStrictEqual(parseRoomMentions("mail a@everyone.com", plain), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("@everyone's", plain), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(parseRoomMentions("`@01 Lead（负责人）` 请 `@everyone`", plain), {
        everyone: false,
        names: [],
      });
      assert.deepStrictEqual(
        parseRoomMentions("```\n@01 Lead（负责人）\n```\n@everyone 请看", members),
        { everyone: true, names: [] },
      );
    }),
  );
});

describe("room mention Unicode and email routing", () => {
  it.effect("property: Chinese names match without a space while email addresses never do", () =>
    Effect.sync(() => {
      const names = ["规划师", "多并行开发者", "规划者与监督者", "发布就绪", "leon"] as const;
      fc.assert(
        fc.property(
          fc.constantFrom(...names),
          fc.constantFrom("", " ", "请", "麻烦", "请看。", "hello ", "\n"),
          (name, prefix) => {
            const parsed = parseRoomMentions(`${prefix}@${name} 看下`, [{ name }]);
            assert.deepStrictEqual(parsed, { everyone: false, names: [name.toLowerCase()] });
          },
        ),
      );
      fc.assert(
        fc.property(
          fc.stringMatching(/^[A-Za-z0-9._+-]+$/u),
          fc.stringMatching(/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u),
          (local, domain) => {
            const parsed = parseRoomMentions(`mail ${local}@${domain}`, [
              { name: "leon" },
              { name: local },
              { name: domain },
            ]);
            assert.deepStrictEqual(parsed, { everyone: false, names: [] });
          },
        ),
      );
    }),
  );
});

describe("room routing proposal acceptance queue order", () => {
  const lowA = bot("low-a", "approval-required");
  const lowB = bot("low-b", "approval-required");
  const high = bot("high", "full-access");

  it.effect("accepting a proposal moves it behind later deliveries for the same target", () =>
    Effect.sync(() => {
      const state = emptyRoomRouteState("room:accept-order", 100);
      const proposal = applyBotDelivery(state, {
        tool: "ask",
        sourceKey: "ask:first",
        sourceMessageId: MessageId.make("message:ask:first"),
        target: high,
        author: { kind: "bot", botId: lowA.botId!, name: lowA.name },
        authorMemberId: lowA.memberId,
        authorRuntimeMode: lowA.runtimeMode,
        text: "first",
        envelopeText: "first",
        createdAt: "2026-01-01T00:00:00.000Z",
        epoch: 0,
      });
      assert.isNull(proposal.refusal);
      const withHuman = applyHumanUtterance(proposal.state, {
        roomName: "Order",
        text: "later human",
        authorName: "You",
        messageId: MessageId.make("message:human:later"),
        recipients: [high],
        eventSequence: 1,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      assert.isNull(withHuman.refusal);
      const proposalId = proposal.state.pending[0]!.deliveryId;
      const accepted = acceptProposal(withHuman.state, proposalId);
      assert.isNull(accepted.refusal);
      assert.strictEqual(accepted.state.pending.at(-1)?.deliveryId, proposalId);
      const delivered: Array<string> = [];
      let next = accepted.state;
      for (;;) {
        const entry = nextPendingForMember(next, high.memberId);
        if (entry === null) break;
        delivered.push(entry.deliveryId);
        next = commitDelivery(next, entry);
      }
      assert.lengthOf(delivered, 2);
      assert.notStrictEqual(delivered[0], proposalId);
      assert.strictEqual(delivered[1], proposalId);
      assert.lengthOf(next.pending, 0);
    }),
  );

  it.effect(
    "property: accepting mixed proposal/pending queues never starves entries and drains in order",
    () =>
      Effect.sync(() => {
        const members = [lowA, lowB, high];
        const Op = fc.record({
          kind: fc.constantFrom(
            "human",
            "proposal-a",
            "proposal-b",
            "pending-a",
            "pending-b",
            "accept",
            "drain",
          ),
          pick: fc.nat({ max: 999 }),
        });
        const drain = (start: RoomRouteState) => {
          let current = start;
          const committed: Array<RoomPendingDelivery> = [];
          for (;;) {
            let progressed = false;
            for (const member of members) {
              const entry = nextPendingForMember(current, member.memberId);
              if (entry === null) continue;
              committed.push(entry);
              current = commitDelivery(current, entry);
              progressed = true;
              if (current.paused) return { state: current, committed };
            }
            if (!progressed) return { state: current, committed };
          }
        };
        fc.assert(
          fc.property(fc.array(Op, { maxLength: 16 }), (ops) => {
            let state = emptyRoomRouteState("room:starvation", 10_000);
            const committed: Array<RoomPendingDelivery> = [];
            for (const [index, op] of ops.entries()) {
              if (op.kind === "human") {
                const routed = applyHumanUtterance(state, {
                  roomName: "Starvation",
                  text: `human ${index}`,
                  authorName: "You",
                  messageId: MessageId.make(`message:human:${index}`),
                  recipients: members,
                  eventSequence: index,
                  createdAt: "2026-01-01T00:00:00.000Z",
                });
                if (routed.refusal !== null) return false;
                state = routed.state;
              } else if (op.kind === "proposal-a" || op.kind === "proposal-b") {
                const author = op.kind === "proposal-a" ? lowA : lowB;
                const routed = applyBotDelivery(state, {
                  tool: "ask",
                  sourceKey: `ask:${index}`,
                  sourceMessageId: MessageId.make(`message:ask:${index}`),
                  target: high,
                  author: { kind: "bot", botId: author.botId!, name: author.name },
                  authorMemberId: author.memberId,
                  authorRuntimeMode: author.runtimeMode,
                  text: `proposal ${index}`,
                  envelopeText: `proposal ${index}`,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  epoch: state.epoch,
                });
                if (routed.refusal !== null) return false;
                state = routed.state;
              } else if (op.kind === "pending-a" || op.kind === "pending-b") {
                const target = op.kind === "pending-a" ? lowA : lowB;
                const routed = applyBotDelivery(state, {
                  tool: "ask",
                  sourceKey: `ask:${index}`,
                  sourceMessageId: MessageId.make(`message:ask:${index}`),
                  target,
                  author: { kind: "bot", botId: high.botId!, name: high.name },
                  authorMemberId: high.memberId,
                  authorRuntimeMode: high.runtimeMode,
                  text: `pending ${index}`,
                  envelopeText: `pending ${index}`,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  epoch: state.epoch,
                });
                if (routed.refusal !== null) return false;
                state = routed.state;
              } else if (op.kind === "accept") {
                const proposals = state.pending.filter((entry) => entry.status === "proposal");
                if (proposals.length === 0) continue;
                const chosen = proposals[op.pick % proposals.length]!;
                const accepted = acceptProposal(state, chosen.deliveryId);
                if (accepted.refusal !== null) return false;
                const tail = accepted.state.pending.at(-1);
                if (tail?.deliveryId !== chosen.deliveryId) return false;
                if (tail.sequence !== accepted.state.lastSequence) return false;
                state = accepted.state;
              } else {
                const drained = drain(state);
                committed.push(...drained.committed);
                state = drained.state;
              }
              const sequences = state.pending.map((entry) => entry.sequence);
              for (let index = 1; index < sequences.length; index += 1) {
                if (!(sequences[index - 1]! < sequences[index]!)) return false;
              }
            }
            for (;;) {
              const proposal = state.pending.find((entry) => entry.status === "proposal");
              if (proposal === undefined) break;
              const accepted = acceptProposal(state, proposal.deliveryId);
              if (accepted.refusal !== null) return false;
              const tail = accepted.state.pending.at(-1);
              if (tail?.deliveryId !== proposal.deliveryId) return false;
              state = accepted.state;
            }
            const finalDrain = drain(state);
            committed.push(...finalDrain.committed);
            state = finalDrain.state;
            if (state.pending.length !== 0) return false;
            if (state.paused) return false;
            const lastSequenceByTarget = new Map<string, number>();
            const seen = new Set<string>();
            for (const entry of committed) {
              if (seen.has(entry.deliveryId)) return false;
              seen.add(entry.deliveryId);
              const previous = lastSequenceByTarget.get(entry.targetMemberId) ?? 0;
              if (!(entry.sequence > previous)) return false;
              lastSequenceByTarget.set(entry.targetMemberId, entry.sequence);
            }
            return true;
          }),
          { numRuns: 250, seed: 0x51a7_2504 },
        );
      }),
  );
});

describe("room heartbeats and ask deadlines", () => {
  const [red, blue] = BOTS as [RoomRouteMember, RoomRouteMember];
  const host = { kind: "human" as const, name: "You" };
  const heartbeat = (state: RoomRouteState, memberId: RoomMemberId, slotKey = "2026-12-14T08") =>
    applyHeartbeat(state, {
      memberId,
      slotKey,
      text: "look around",
      author: host,
      createdAt: "2026-12-14T08:00:00.000Z",
    });
  const ask = (state: RoomRouteState) =>
    applyBotDelivery(state, {
      tool: "ask",
      sourceKey: "ask-deadline",
      sourceMessageId: MessageId.make("message:ask-deadline"),
      target: blue,
      author: { kind: "bot", botId: red.botId!, name: red.name },
      authorMemberId: red.memberId,
      authorRuntimeMode: red.runtimeMode,
      text: "question",
      envelopeText: "question",
      createdAt: "2026-12-14T08:00:00.000Z",
      epoch: state.epoch,
      deadlineAt: "2026-12-14T08:30:00.000Z",
    });

  it.effect("a heartbeat neither spends nor is blocked by the handoff budget, once per slot", () =>
    Effect.sync(() => {
      const atLimit = { ...emptyRoomRouteState("room:hb", 1), handoffCount: 1 };
      const first = heartbeat(atLimit, red.memberId);
      assert.isNull(first.refusal);
      const entry = nextPendingForMember(first.state, red.memberId);
      assert.strictEqual(entry?.kind, "heartbeat");
      const committed = commitDelivery(first.state, entry!);
      assert.strictEqual(committed.handoffCount, 1);
      assert.isFalse(committed.paused);
      assert.strictEqual(heartbeat(committed, red.memberId).refusal, "duplicate");
      assert.isNull(heartbeat(committed, red.memberId, "2026-12-14T12").refusal);
    }),
  );

  it.effect("a heartbeat never reaches a stopped room or stacks on queued work", () =>
    Effect.sync(() => {
      const state = emptyRoomRouteState("room:hb", 4);
      assert.strictEqual(heartbeat(stopRoom(state), red.memberId).refusal, "paused");
      const queued = heartbeat(state, red.memberId).state;
      assert.strictEqual(heartbeat(queued, red.memberId, "2026-12-14T12").refusal, "busy");
      // Resuming drops the old epoch's heartbeat instead of catching it up.
      assert.lengthOf(resumeRoom(stopRoom(queued)).pending, 0);
    }),
  );

  it.effect(
    "an unanswered ask is nudged once, then expires to the asker and refuses a late answer",
    () =>
      Effect.sync(() => {
        const asked = ask(emptyRoomRouteState("room:ask", 8));
        const askId = asked.state.openAsks[0]!.askId;
        assert.strictEqual(asked.state.openAsks[0]?.deadlineAt, "2026-12-14T08:30:00.000Z");
        // Still queued: the askee never received it, so there is nothing to remind it about.
        const author = { kind: "bot" as const, botId: red.botId!, name: red.name };
        const nudgeInput = {
          askId,
          author,
          text: "reminder",
          createdAt: "2026-12-14T08:15:00.000Z",
        };
        assert.strictEqual(applyAskNudge(asked.state, nudgeInput).refusal, "busy");
        const delivered = commitDelivery(asked.state, asked.state.pending[0]!);
        const nudged = applyAskNudge(delivered, nudgeInput);
        assert.isNull(nudged.refusal);
        assert.strictEqual(nudged.state.pending.at(-1)?.kind, "nudge");
        assert.strictEqual(applyAskNudge(nudged.state, nudgeInput).refusal, "duplicate");

        const expired = applyAskExpiry(nudged.state, {
          askId,
          askerPresent: true,
          author: { kind: "bot", botId: blue.botId!, name: blue.name },
          text: "expired",
          createdAt: "2026-12-14T08:30:00.000Z",
        });
        assert.isNull(expired.refusal);
        assert.lengthOf(expired.state.openAsks, 0);
        assert.deepStrictEqual(
          expired.state.pending.map((entry) => [entry.kind, entry.targetMemberId]),
          [["ask_expired", red.memberId]],
        );
        assert.strictEqual(expired.state.handoffCount, 1);
        const late = applyAnswer(expired.state, {
          askId,
          targetMemberId: blue.memberId,
          asker: red,
          author: { kind: "bot", botId: blue.botId!, name: blue.name },
          authorRuntimeMode: blue.runtimeMode,
          answerText: "late",
          envelopeText: "late",
          createdAt: "2026-12-14T08:31:00.000Z",
        });
        assert.strictEqual(late.refusal, "stale");
      }),
  );

  it.effect("an answer drops the queued nudge for its ask", () =>
    Effect.sync(() => {
      const asked = ask(emptyRoomRouteState("room:ask", 8));
      const askId = asked.state.openAsks[0]!.askId;
      const delivered = commitDelivery(asked.state, asked.state.pending[0]!);
      const nudged = applyAskNudge(delivered, {
        askId,
        author: { kind: "bot", botId: red.botId!, name: red.name },
        text: "reminder",
        createdAt: "2026-12-14T08:15:00.000Z",
      }).state;
      const answered = applyAnswer(nudged, {
        askId,
        targetMemberId: blue.memberId,
        asker: red,
        author: { kind: "bot", botId: blue.botId!, name: blue.name },
        authorRuntimeMode: blue.runtimeMode,
        answerText: "answer",
        envelopeText: "answer",
        createdAt: "2026-12-14T08:16:00.000Z",
      });
      assert.deepStrictEqual(
        answered.state.pending.map((entry) => entry.kind),
        ["answer"],
      );
    }),
  );

  it.effect(
    "allowHandoffWithinCeiling lets auto bots hand off within room ceiling while preserving I7 for approval-required and above-ceiling targets",
    () =>
      Effect.sync(() => {
        const cautious = bot("red", "approval-required");
        const autoBot = bot("blue", "auto");
        const fullBot = bot("green", "full-access");
        const base = emptyRoomRouteState("room:ceiling", 5);

        // I7: approval-required sender can NEVER silently elevate to a broader target even when allowHandoffWithinCeiling=true.
        const cautiousToAuto = applyBotDelivery(base, {
          tool: "tell",
          sourceKey: "cautious-to-auto",
          sourceMessageId: MessageId.make("message:cautious-to-auto"),
          target: autoBot,
          author: { kind: "bot", botId: cautious.botId!, name: cautious.name },
          authorMemberId: cautious.memberId,
          authorRuntimeMode: cautious.runtimeMode,
          text: "continue implementation",
          envelopeText: "continue implementation",
          createdAt: "2026-12-14T08:16:00.000Z",
          epoch: base.epoch,
          allowHandoffWithinCeiling: true,
          roomRuntimeModeCeiling: "full-access",
        });
        assert.isNull(cautiousToAuto.refusal);
        assert.strictEqual(cautiousToAuto.state.pending[0]?.status, "proposal");
        assert.isTrue(
          requiresProposal(
            cautiousToAuto.state.pending[0]!,
            autoBot.runtimeMode,
            cautious.runtimeMode,
            {
              allowHandoffWithinCeiling: true,
              roomRuntimeModeCeiling: "full-access",
            },
          ),
        );

        // Non-approval-required (auto) sender -> full-access target within full-access ceiling hands off directly.
        const withinCeiling = applyBotDelivery(base, {
          tool: "tell",
          sourceKey: "within",
          sourceMessageId: MessageId.make("message:within"),
          target: fullBot,
          author: { kind: "bot", botId: autoBot.botId!, name: autoBot.name },
          authorMemberId: autoBot.memberId,
          authorRuntimeMode: autoBot.runtimeMode,
          text: "continue implementation",
          envelopeText: "continue implementation",
          createdAt: "2026-12-14T08:16:30.000Z",
          epoch: base.epoch,
          allowHandoffWithinCeiling: true,
          roomRuntimeModeCeiling: "full-access",
        });
        assert.isNull(withinCeiling.refusal);
        assert.strictEqual(withinCeiling.state.pending[0]?.status, "pending");
        assert.isFalse(
          requiresProposal(
            withinCeiling.state.pending[0]!,
            fullBot.runtimeMode,
            autoBot.runtimeMode,
            {
              allowHandoffWithinCeiling: true,
              roomRuntimeModeCeiling: "full-access",
            },
          ),
        );
        // Live downgrade of author to approval-required still forces proposal at delivery time.
        assert.isTrue(
          requiresProposal(
            withinCeiling.state.pending[0]!,
            fullBot.runtimeMode,
            "approval-required",
            {
              allowHandoffWithinCeiling: true,
              roomRuntimeModeCeiling: "full-access",
            },
          ),
        );

        // Above effective room ceiling (e.g. host thread ceiling is auto) still forces proposal.
        const aboveCeiling = applyBotDelivery(base, {
          tool: "tell",
          sourceKey: "above",
          sourceMessageId: MessageId.make("message:above"),
          target: fullBot,
          author: { kind: "bot", botId: autoBot.botId!, name: autoBot.name },
          authorMemberId: autoBot.memberId,
          authorRuntimeMode: autoBot.runtimeMode,
          text: "needs full access",
          envelopeText: "needs full access",
          createdAt: "2026-12-14T08:17:00.000Z",
          epoch: base.epoch,
          allowHandoffWithinCeiling: true,
          roomRuntimeModeCeiling: "auto",
        });
        assert.isNull(aboveCeiling.refusal);
        assert.strictEqual(aboveCeiling.state.pending[0]?.status, "proposal");
      }),
  );
});
