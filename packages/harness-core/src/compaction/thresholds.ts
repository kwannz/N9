// 职责：压缩阈值的唯一来源：所有阈值都是上下文窗口与预留量的纯函数。
// 边界：纯算术，不读设置、时间或 Pi 类型；窗口与预留量由绑定层从 Pi 事件里取出。
// 不变量：同一输入逐位相同；结果满足 0 < 单条结果预算 ≤ 微压缩保留量 ≤ 裁剪目标 ≤ 底座上限 ≤ 可用窗口。

/** 单条工具结果最多占可用窗口的这一比例；超出部分由结果预算守卫截断。 */
export const RESULT_BUDGET_RATIO = 0.1;

/** 最近这么多比例的窗口内，工具结果保持原文；更早的结果由微压缩折叠。 */
export const MICROCOMPACT_KEEP_RATIO = 0.3;

/** 裁剪后保留的尾部令牌上限占可用窗口的比例（摘要另算）。 */
export const PRUNE_TARGET_RATIO = 0.5;

/** 底座（不可压缩的系统开销与最后一条消息）达到压缩触发点（可用窗口）即快速失败。 */
export const BASE_LIMIT_RATIO = 1;

/** 摘要本身最多占可用窗口的比例；它从裁剪目标里扣除，避免摘要抵消裁剪效果。 */
export const SUMMARY_MAX_RATIO = 0.08;

export interface CompactionThresholds {
  readonly contextWindow: number;
  readonly reserveTokens: number;
  /** 窗口减去预留量后真正可用的令牌数。 */
  readonly usableTokens: number;
  /** 单条工具结果截断后的令牌上限。 */
  readonly resultBudgetTokens: number;
  /** 最近的工具结果保持原文的令牌预算。 */
  readonly microcompactKeepTokens: number;
  /** 裁剪后尾部（不含摘要）的令牌上限。 */
  readonly pruneTargetTokens: number;
  /** 底座（系统与工具开销 + 最后一条消息）达到压缩触发点时快速失败。 */
  readonly baseLimitTokens: number;
  /** 摘要输出的令牌上限。 */
  readonly summaryMaxTokens: number;
  /** 摘要请求里允许放入的对话内容令牌上限。 */
  readonly summaryInputTokens: number;
}

const clampInt = (value: number): number =>
  Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;

/**
 * 把上下文窗口与预留量换算成四阶段管线的全部阈值。
 * `reserveTokens` 来自 Pi 的压缩设置；为负或超过窗口时收敛到合法区间。
 */
export function thresholdsForWindow(
  contextWindow: number,
  reserveTokens: number,
): CompactionThresholds {
  const window = clampInt(contextWindow);
  const reserve = Number.isFinite(reserveTokens)
    ? Math.min(Math.max(0, Math.floor(reserveTokens)), window - 1)
    : 0;
  const usable = Math.max(1, window - reserve);

  const resultBudget = Math.max(
    1,
    Math.min(Math.floor(usable * RESULT_BUDGET_RATIO), Math.max(1, Math.floor(usable * 0.25))),
  );
  const microcompactKeep = Math.max(resultBudget, Math.floor(usable * MICROCOMPACT_KEEP_RATIO));
  const pruneTarget = Math.max(microcompactKeep, Math.floor(usable * PRUNE_TARGET_RATIO));
  const baseLimit = Math.max(pruneTarget, Math.floor(usable * BASE_LIMIT_RATIO));
  const summaryMax = Math.max(1, Math.min(Math.floor(usable * SUMMARY_MAX_RATIO), pruneTarget));
  const summaryInput = Math.max(summaryMax, Math.floor(usable * 0.5));

  return {
    contextWindow: window,
    reserveTokens: reserve,
    usableTokens: usable,
    resultBudgetTokens: resultBudget,
    microcompactKeepTokens: microcompactKeep,
    pruneTargetTokens: pruneTarget,
    baseLimitTokens: baseLimit,
    summaryMaxTokens: summaryMax,
    summaryInputTokens: summaryInput,
  };
}
