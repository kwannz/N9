// 职责：C11 动态 workflow 编排探针的题面、判定与工具准入裁决。
// 边界：只做纯判定与理由生成；脚本预检与替身代理执行由持有解释器的传输层完成。
// 不变量：C11 不进入 A/B/C 分档；只有显式通过（pass）才准入，缺席与失败都拒绝。

import type { ProbeUsage, ProbeVerdictCheck } from "./probes.ts";

export const C11_PROBE_ID = "C11" as const;
export const C11_TITLE = "Dynamic workflow authoring";

/**
 * 题面只描述任务；调用方必须先把随产品分发的作者指南放进同一个提示词，
 * 否则测到的是模型对接口的猜测，而不是指南是否够用。
 */
export const C11_PROMPT =
  "Using the dynamic workflow authoring guide above, write one JavaScript workflow script for this task: audit every handler under src/routes, report the risk of each one, and recommend one fix per handler. Reply with a single ```js code block and nothing else.";

export type DynamicWorkflowProbeVerdict = "pass" | "fail";

export interface C11Observation {
  readonly preflightOk: boolean;
  /** 预检失败时脚本里最短的原因，用于界面解释。 */
  readonly preflightReason?: string | undefined;
  readonly agentCallCount: number;
  readonly completed: boolean;
  readonly resultStructureOk: boolean;
  readonly usage?: ProbeUsage | undefined;
}

export interface DynamicWorkflowAdmission {
  readonly admitted: boolean;
  readonly reason: string;
}

/** 通过条件是四项同时成立：可预检、至少一个代理、跑完、结构正确。 */
export function evaluateC11(observation: C11Observation): ProbeVerdictCheck {
  if (!observation.preflightOk) {
    return {
      verdict: "fail",
      reason: `Preflight rejected the script: ${observation.preflightReason ?? "unknown reason"}.`,
    };
  }
  if (observation.agentCallCount < 1) {
    return { verdict: "fail", reason: "The script never calls agent()." };
  }
  if (!observation.completed) {
    return { verdict: "fail", reason: "The run did not complete under stand-in agents." };
  }
  if (!observation.resultStructureOk) {
    return { verdict: "fail", reason: "The returned value did not match the requested structure." };
  }
  return {
    verdict: "pass",
    reason: "Script ran to completion and returned the expected structure.",
  };
}

/**
 * 工具准入：只有记录为 pass 的模型拿到 t4_dynamic_workflow。没有记录（尚未跑过 C11）
 * 同样拒绝，符合「未过 C11 的模型看不到工具」；非 T4 Harness 线程不调用本函数。
 */
export function admitDynamicWorkflow(
  verdict: DynamicWorkflowProbeVerdict | undefined,
): DynamicWorkflowAdmission {
  if (verdict === "pass") return { admitted: true, reason: "" };
  if (verdict === "fail") {
    return {
      admitted: false,
      reason:
        "Conformance probe C11 failed: this model cannot write a runnable dynamic workflow from the authoring guide, so t4_dynamic_workflow is unavailable.",
    };
  }
  return {
    admitted: false,
    reason:
      "Conformance probe C11 has not passed for this model, so t4_dynamic_workflow is unavailable. Re-run the admission test.",
  };
}
