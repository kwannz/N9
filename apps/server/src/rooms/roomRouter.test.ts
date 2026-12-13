// 职责：用属性测试与确定性用例验证房间路由器的三条不变量：至多投递一次、每次人类发言后的移交数不超上限、暂停后的迟到事件不再触发。
// 边界：只测纯状态机，不碰数据库、线程或编排；成员与线程用内存里的最小视图代替。
// 不变量：状态经过 JSON 往返后行为不变，因此重启不会重置计数或丢掉待投队列。
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  MessageId,
  RoomMemberId,
  type RoomPendingDelivery,
  type RuntimeMode,
} from "@t4tools/contracts";
import * as Schema from "effect/Schema";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";

import {
  applyBotDelivery,
  applyHumanUtterance,
  commitDelivery,
  emptyRoomRouteState,
  humanRecipients,
  nextPendingForMember,
  parseRoomMentions,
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
