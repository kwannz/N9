// 职责：防止连点批准时，第二下落在刚换到同一位置的下一张审批卡上。
// 边界：只拦截审批卡按钮的点击；审批请求仍由调用方发送。
// 不变量：任何审批卡出现、离开或被回答后的冷却期内，不执行新的审批动作。
import { createHitstopGate } from "@n9tools/client-runtime/ux/hitstopGate";
import { useLayoutEffect } from "react";

export function createApprovalTapGuard(now: () => number) {
  // One gate for every card: a card that leaves moves the cards beside it under the finger.
  const gate = createHitstopGate();
  const cardsMoved = () => gate.noteSlotChange(now());
  return {
    cardsMoved,
    answer: (run: () => void) => {
      if (gate.evaluate(now()).code !== "allow") return;
      cardsMoved();
      run();
    },
  };
}

const guard = createApprovalTapGuard(() => performance.now());

/**
 * Runs an approval card's answer, unless the cards changed too recently for it to be meant.
 * The card must be keyed by its request, so the next request mounts a new one.
 */
export function useApprovalTapGuard(): (run: () => void) => void {
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a card's arrival and departure are when the buttons under the finger change
  useLayoutEffect(() => {
    guard.cardsMoved();
    return guard.cardsMoved;
  }, []);
  return guard.answer;
}
