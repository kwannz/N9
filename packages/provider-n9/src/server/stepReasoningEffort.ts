// 职责：根据单步上下文计算只降不升的推理档位覆盖值。
// 边界：纯函数策略模块；不依赖 Pi/HTTP/环境状态，不修改既有传输适配器。
// 不变量：输出档位永远不高于 requestedEffort；lockEffort 或 "none" 时原样透传；异常或空工具名安全回退。

export type ReasoningEffortLevel = "none" | "minimal" | "low" | "medium" | "high" | "max";

export const EFFORT_RANK: Readonly<Record<ReasoningEffortLevel, number>> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  max: 5,
};

export const DEFAULT_RETRIEVAL_TOOLS: ReadonlySet<string> = new Set([
  "search",
  "web_search",
  "crawl",
  "crawlSinglePage",
  "crawlMultiPages",
  "fetch",
  "read",
  "list",
  "grep",
  "glob",
  "find",
]);

export interface StepReasoningEffortInput {
  readonly requestedEffort: ReasoningEffortLevel;
  readonly step?: number | undefined;
  readonly depth?: "L1" | "L2" | "L3" | undefined;
  readonly allowWeb?: boolean | undefined;
  readonly hasImages?: boolean | undefined;
  readonly hasImageScanPending?: boolean | undefined;
  readonly hasSubagentReport?: boolean | undefined;
  readonly lockEffort?: boolean | undefined;
  readonly lastStepToolNames?: ReadonlyArray<string> | undefined;
  readonly retrievalTools?: ReadonlySet<string> | ReadonlyArray<string> | undefined;
}

function capEffort(
  current: ReasoningEffortLevel,
  ceiling: ReasoningEffortLevel,
): ReasoningEffortLevel {
  return EFFORT_RANK[current] > EFFORT_RANK[ceiling] ? ceiling : current;
}

function resolveRetrievalToolSet(
  override: ReadonlySet<string> | ReadonlyArray<string> | undefined,
): ReadonlySet<string> | undefined {
  if (override === undefined) return DEFAULT_RETRIEVAL_TOOLS;
  if (override instanceof Set) return override;
  if (Array.isArray(override)) {
    const toolSet = new Set<string>();
    for (const item of override) {
      if (typeof item === "string" && item.trim().length > 0) {
        toolSet.add(item);
      }
    }
    return toolSet;
  }
  return undefined;
}

function isPureRetrievalStep(
  lastStepToolNames: ReadonlyArray<string> | undefined,
  retrievalTools: ReadonlySet<string> | ReadonlyArray<string> | undefined,
): boolean {
  if (!Array.isArray(lastStepToolNames) || lastStepToolNames.length === 0) {
    return false;
  }
  const toolSet = resolveRetrievalToolSet(retrievalTools);
  if (toolSet === undefined || toolSet.size === 0) {
    return false;
  }
  for (const name of lastStepToolNames) {
    if (typeof name !== "string" || name.trim().length === 0 || !toolSet.has(name)) {
      return false;
    }
  }
  return true;
}

/** 优先顺序：锁档/"none" -> hasImageScanPending(<=low) -> hasSubagentReport(<=medium) -> 首步纯联网(<=low) -> 上步纯检索(L1<=low / 其余<=medium)。 */
export function computeStepReasoningEffort(input: StepReasoningEffortInput): ReasoningEffortLevel {
  const { requestedEffort } = input;
  if (!Object.hasOwn(EFFORT_RANK, requestedEffort)) {
    return requestedEffort;
  }
  if (requestedEffort === "none" || input.lockEffort === true) {
    return requestedEffort;
  }
  if (input.hasImageScanPending === true) {
    return capEffort(requestedEffort, "low");
  }
  if (input.hasSubagentReport === true) {
    return capEffort(requestedEffort, "medium");
  }
  if (input.step === 1 && input.allowWeb === true && input.hasImages !== true) {
    return capEffort(requestedEffort, "low");
  }
  if (isPureRetrievalStep(input.lastStepToolNames, input.retrievalTools)) {
    return capEffort(requestedEffort, input.depth === "L1" ? "low" : "medium");
  }
  return requestedEffort;
}
