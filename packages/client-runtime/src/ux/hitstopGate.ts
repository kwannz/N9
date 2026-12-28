// 职责：槽位切换防穿透冷却与确认微顿的纯时间窗内核，不依赖 React、DOM 或定时器。
// 边界：调用方注入单调毫秒时钟，并在事件发生时调用 noteSlotChange / noteConfirm，只读 evaluate 返回结构化决策。
// 不变量：冷却窗钳位在 350–500ms、确认微顿钳位在 50–180ms；时钟回退按高水位钳制，绝不提前放行或拉长剩余时间。
export const HITSTOP_COOLDOWN_MIN_MS = 350;
export const HITSTOP_COOLDOWN_MAX_MS = 500;
export const HITSTOP_CONFIRM_HOLD_MIN_MS = 50;
export const HITSTOP_CONFIRM_HOLD_MAX_MS = 180;
export const HITSTOP_COOLDOWN_DEFAULT_MS = 420;
export const HITSTOP_CONFIRM_HOLD_DEFAULT_MS = 110;

/** A repeat click can still be under way this long after an answer. */
const HITSTOP_ARRIVAL_WINDOW_MS = 3_000;

export type HitstopGateDecisionCode = "allow" | "cooldown" | "confirm_hold";

export type HitstopGateDecision =
  | { readonly code: "allow"; readonly remainingMs: 0 }
  | { readonly code: "cooldown"; readonly remainingMs: number }
  | { readonly code: "confirm_hold"; readonly remainingMs: number };

export interface HitstopGateOptions {
  readonly cooldownMs?: number | undefined;
  readonly confirmHoldMs?: number | undefined;
}

export interface HitstopGate {
  readonly options: { readonly cooldownMs: number; readonly confirmHoldMs: number };
  readonly noteSlotChange: (nowMs: number) => void;
  /**
   * Something new took the slot. Right after an answer that restarts the cooldown: the next
   * request arrives a round trip later, when the cooldown from the answer has already run out.
   */
  readonly noteSlotArrival: (nowMs: number) => void;
  readonly noteConfirm: (nowMs: number) => void;
  readonly evaluate: (nowMs: number) => HitstopGateDecision;
  readonly reset: () => void;
}

function clampWindow(
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

export function createHitstopGate(options: HitstopGateOptions = {}): HitstopGate {
  const cooldownMs = clampWindow(
    options.cooldownMs,
    HITSTOP_COOLDOWN_DEFAULT_MS,
    HITSTOP_COOLDOWN_MIN_MS,
    HITSTOP_COOLDOWN_MAX_MS,
  );
  const confirmHoldMs = clampWindow(
    options.confirmHoldMs,
    HITSTOP_CONFIRM_HOLD_DEFAULT_MS,
    HITSTOP_CONFIRM_HOLD_MIN_MS,
    HITSTOP_CONFIRM_HOLD_MAX_MS,
  );
  let clockMs: number | null = null;
  let slotChangedAtMs: number | null = null;
  let cooldownUntilMs: number | null = null;
  let confirmUntilMs: number | null = null;

  const observe = (rawNowMs: number): number | null => {
    if (!Number.isFinite(rawNowMs)) return clockMs;
    if (clockMs === null || rawNowMs > clockMs) clockMs = rawNowMs;
    return clockMs;
  };

  return {
    options: { cooldownMs, confirmHoldMs },
    noteSlotChange: (nowMs) => {
      const at = observe(nowMs);
      if (at === null) return;
      slotChangedAtMs = at;
      cooldownUntilMs = at + cooldownMs;
    },
    noteSlotArrival: (nowMs) => {
      const at = observe(nowMs);
      if (at === null || slotChangedAtMs === null) return;
      if (at - slotChangedAtMs <= HITSTOP_ARRIVAL_WINDOW_MS) cooldownUntilMs = at + cooldownMs;
    },
    noteConfirm: (nowMs) => {
      const at = observe(nowMs);
      if (at === null) return;
      confirmUntilMs = at + confirmHoldMs;
    },
    evaluate: (nowMs) => {
      const at = observe(nowMs);
      if (at === null) return { code: "allow", remainingMs: 0 };
      const cooldownRemaining =
        cooldownUntilMs === null ? 0 : Math.max(0, Math.ceil(cooldownUntilMs - at));
      const confirmRemaining =
        confirmUntilMs === null ? 0 : Math.max(0, Math.ceil(confirmUntilMs - at));
      if (cooldownRemaining > confirmRemaining) {
        return { code: "cooldown", remainingMs: cooldownRemaining };
      }
      if (confirmRemaining > 0) {
        return { code: "confirm_hold", remainingMs: confirmRemaining };
      }
      return { code: "allow", remainingMs: 0 };
    },
    reset: () => {
      clockMs = null;
      slotChangedAtMs = null;
      cooldownUntilMs = null;
      confirmUntilMs = null;
    },
  };
}
