// 职责：T4 Harness 的运行模式、严格度排序与 auto 归一化。
// 边界：纯数据与纯函数，不读环境变量、不依赖 Pi 类型。
// 不变量：auto 与未知值一律归为 approval-required（fail closed）；排序越靠后自主权越大。

export type T4HarnessRuntimeMode = "approval-required" | "auto-accept-edits" | "full-access";

/** 对外提供的模式集合；刻意不含 auto（P23）。 */
export const T4_HARNESS_RUNTIME_MODES: ReadonlyArray<T4HarnessRuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const MODE_RANK: Record<T4HarnessRuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  "full-access": 2,
};

/**
 * 线程模式与托管上限都走这里。Pi 把 `auto` 当审批模式，但 T4 Harness 不提供 auto；
 * 未知值同样降为 approval-required，避免拼写错误变成放行。
 */
export function normalizeT4HarnessRuntimeMode(
  value: string | null | undefined,
): T4HarnessRuntimeMode {
  return value === "auto-accept-edits" || value === "full-access" ? value : "approval-required";
}

export function t4HarnessRuntimeModeRank(mode: T4HarnessRuntimeMode): number {
  return MODE_RANK[mode];
}

/** 两个模式中更严格的一个；用于把托管上限压在线程模式之上。 */
export function stricterT4HarnessRuntimeMode(
  left: string | null | undefined,
  right: string | null | undefined,
): T4HarnessRuntimeMode {
  const a = normalizeT4HarnessRuntimeMode(left);
  const b = right === undefined || right === null ? a : normalizeT4HarnessRuntimeMode(right);
  return MODE_RANK[a] <= MODE_RANK[b] ? a : b;
}

/** 规范值是否不高于上限；未知上限按 approval-required 处理。 */
export function isT4HarnessRuntimeModeWithin(
  mode: string | null | undefined,
  ceiling: string | null | undefined,
): boolean {
  return (
    MODE_RANK[normalizeT4HarnessRuntimeMode(mode)] <=
    MODE_RANK[normalizeT4HarnessRuntimeMode(ceiling)]
  );
}
