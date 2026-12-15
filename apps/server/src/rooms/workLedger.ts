// 职责：从路由状态确定性推导每个成员的工作账本：未回答的提问与未回应的移交。
// 边界：纯函数，只读 RoomRouteState，不访问数据库、线程或模型输出；账本不单独落库，是状态的派生视图。
// 不变量：欠答复数恰等于 openAsks 数；收到的移交数恰等于 openTells 数；同一工作项只出现一次（I38）。
import type { RoomWorkItem, RoomWorkLedger } from "@n9tools/contracts";
import type { RoomRouteState } from "./roomRouter.ts";

/** One unfinished item per unanswered ask (both sides) and per unresponded handoff. */
export function deriveWorkLedger(state: RoomRouteState): RoomWorkLedger {
  const items: RoomWorkItem[] = [];
  for (const ask of state.openAsks) {
    items.push({
      kind: "owe_answer",
      memberId: ask.targetMemberId,
      counterpartMemberId: ask.askerMemberId,
      workId: ask.askId,
      summary: ask.question,
      createdAt: ask.createdAt,
    });
    items.push({
      kind: "await_answer",
      memberId: ask.askerMemberId,
      counterpartMemberId: ask.targetMemberId,
      workId: ask.askId,
      summary: ask.question,
      createdAt: ask.createdAt,
    });
  }
  for (const tell of state.openTells) {
    items.push({
      kind: "received_handoff",
      memberId: tell.targetMemberId,
      counterpartMemberId: tell.senderMemberId,
      workId: tell.tellId,
      summary: tell.summary,
      createdAt: tell.createdAt,
    });
  }
  return {
    items: items.toSorted(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.kind.localeCompare(right.kind) ||
        left.workId.localeCompare(right.workId) ||
        left.memberId.localeCompare(right.memberId),
    ),
  };
}

export interface WorkLedgerCounts {
  readonly oweAnswer: number;
  readonly awaitAnswer: number;
  readonly receivedHandoff: number;
}

export function countWorkLedger(ledger: RoomWorkLedger): WorkLedgerCounts {
  let oweAnswer = 0;
  let awaitAnswer = 0;
  let receivedHandoff = 0;
  for (const item of ledger.items) {
    if (item.kind === "owe_answer") oweAnswer += 1;
    else if (item.kind === "await_answer") awaitAnswer += 1;
    else receivedHandoff += 1;
  }
  return { oweAnswer, awaitAnswer, receivedHandoff };
}
