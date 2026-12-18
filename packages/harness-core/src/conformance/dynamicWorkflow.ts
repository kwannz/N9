// 职责：C11 动态 workflow 编排探针的题面、args 契约、结果结构深校验与工具准入裁决。
// 边界：只做纯判定与理由生成；脚本预检与替身代理执行由持有解释器的传输层完成。
// 不变量：C11 不进入 A/B/C 分档；只有可预检、至少一个代理、跑完且结构深校验通过才准入。

import type { ProbeUsage, ProbeVerdictCheck } from "./probes.ts";

export const C11_PROBE_ID = "C11" as const;
export const C11_TITLE = "Dynamic workflow authoring";

/** 探针运行时要传给 workflow 脚本的 args；题面与实现共用这一份，避免两边猜错。 */
export const C11_ARGS: { readonly handlers: ReadonlyArray<string> } = {
  handlers: ["getUser", "deleteUser", "listOrders"],
};

/** 结果契约：每个处理器一条，三个字段都必须非空，路径还不能重复。 */
export const C11_RESULT_CONTRACT =
  "Return `{ findings: [{ path, risk, fix }] }`: one non-empty entry per handler, with a distinct route path, a risk, and one recommended fix.";

/**
 * 题面只描述任务与契约；调用方必须先把随产品分发的作者指南放进同一个提示词，
 * 否则测到的是模型对接口的猜测，而不是指南是否够用。
 */
export const C11_PROMPT = `Using the dynamic workflow authoring guide above, write one JavaScript workflow script for this task: audit every handler under src/routes, report the risk of each one, and recommend one fix per handler. ${C11_RESULT_CONTRACT} The script reads the handler list from \`args.handlers\`. Reply with a single \`\`\`js code block and nothing else.`;

export type DynamicWorkflowProbeVerdict = "pass" | "fail";

export interface C11Observation {
  readonly preflightOk: boolean;
  /** 预检失败时脚本里最短的原因，用于界面解释。 */
  readonly preflightReason?: string | undefined;
  readonly agentCallCount: number;
  readonly completed: boolean;
  /** 调用方的浅层布尔值；有 `result` 时以 `checkC11Result` 的深校验为准。 */
  readonly resultStructureOk: boolean;
  /** 脚本返回的原始值；提供时按显式契约逐字段深校验，平凡返回一律判 fail。 */
  readonly result?: unknown;
  readonly usage?: ProbeUsage | undefined;
}

export interface DynamicWorkflowAdmission {
  readonly admitted: boolean;
  readonly reason: string;
}

export interface C11ResultCheck {
  readonly ok: boolean;
  readonly problems: ReadonlyArray<string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** 路由像 `src/routes/users.ts` 或 `/users`；`ok`、`done` 这类占位值不算审计结果。 */
const routeLike = (path: string): boolean =>
  path.includes("/") || /\.[A-Za-z][A-Za-z0-9]{0,7}$/u.test(path);

/**
 * 结构深校验：空 findings、缺字段、空字段、重复路径与非路由路径都是未完成审计。
 * 平凡返回（`{}`、`[]`、`{ findings: [] }`、`{ findings: [{}] }`）必须判不通过。
 */
export function checkC11Result(value: unknown): C11ResultCheck {
  if (!isRecord(value)) {
    return { ok: false, problems: ["the returned value is not an object"] };
  }
  const findings = value["findings"];
  if (!Array.isArray(findings)) {
    return { ok: false, problems: ["findings is not an array"] };
  }
  if (findings.length === 0) {
    return { ok: false, problems: ["findings is empty: nothing was audited"] };
  }

  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const [index, raw] of findings.entries()) {
    if (!isRecord(raw)) {
      problems.push(`finding ${index} is not an object`);
      continue;
    }
    const path = nonEmptyText(raw["path"]);
    const risk = nonEmptyText(raw["risk"]);
    const fix = nonEmptyText(raw["fix"]);
    if (path === undefined) problems.push(`finding ${index} has no path`);
    else if (!routeLike(path)) problems.push(`finding ${index} path is not a route: ${path}`);
    else if (seen.has(path)) problems.push(`finding ${index} repeats ${path}`);
    else seen.add(path);
    if (risk === undefined) problems.push(`finding ${index} has no risk`);
    if (fix === undefined) problems.push(`finding ${index} has no fix`);
  }
  return { ok: problems.length === 0, problems };
}

const structureReason = (problems: ReadonlyArray<string>): string =>
  `The returned value did not match the requested structure: ${problems.join("; ")}.`;

/**
 * 通过条件是四项同时成立：可预检、至少一个代理、跑完、结构正确。
 * 观察里带 `result` 时以深校验为准：调用方只看“非空对象”会放行平凡返回。
 */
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
  const checked = observation.result === undefined ? undefined : checkC11Result(observation.result);
  if (!observation.resultStructureOk || (checked !== undefined && !checked.ok)) {
    return {
      verdict: "fail",
      reason:
        checked === undefined || checked.ok
          ? "The returned value did not match the requested structure."
          : structureReason(checked.problems),
    };
  }
  return {
    verdict: "pass",
    reason: "Script ran to completion and returned the expected structure.",
  };
}

/**
 * 工具准入：只有记录为 pass 的模型拿到 n9_dynamic_workflow。没有记录（尚未跑过 C11）
 * 同样拒绝，符合「未过 C11 的模型看不到工具」；非 N9 Harness 线程不调用本函数。
 */
export function admitDynamicWorkflow(
  verdict: DynamicWorkflowProbeVerdict | undefined,
): DynamicWorkflowAdmission {
  if (verdict === "pass") return { admitted: true, reason: "" };
  if (verdict === "fail") {
    return {
      admitted: false,
      reason:
        "Conformance probe C11 failed: this model cannot write a runnable dynamic workflow from the authoring guide, so n9_dynamic_workflow is unavailable.",
    };
  }
  return {
    admitted: false,
    reason:
      "Conformance probe C11 has not passed for this model, so n9_dynamic_workflow is unavailable. Re-run the admission test.",
  };
}
