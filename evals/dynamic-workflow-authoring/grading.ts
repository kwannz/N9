// 职责：dynamic-workflow-authoring 的判分器：取脚本、真运行时替身代理执行、按结构判分。
// 边界：不读模型解释；脚本只经 packages/dynamic-workflow 的预检与隔离运行时执行。
// 不变量：语法错误、零代理、未跑完、结构不符任一出现即判失败；替身值只按 schema 生成。

import type { AgentPort, JsonValue } from "../../packages/dynamic-workflow/src/hooks.ts";
import { preflight } from "../../packages/dynamic-workflow/src/preflight.ts";
import { runWorkflow } from "../../packages/dynamic-workflow/src/runtime.ts";
import type { AuthoringCase, AuthoringExpectation } from "./cases.ts";

/** 从回复里取第一个 ```js / ```javascript 代码块；没有围栏时接受整段以 meta 开头的回复。 */
export function extractScript(reply: string): string | undefined {
  const fenced = /```(?:js|javascript)\s*\n([\s\S]*?)```/iu.exec(reply);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  const trimmed = reply.trim();
  return /^\s*export\s+const\s+meta\b/u.test(trimmed) ? trimmed : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 按 JSON Schema 的常见子集生成替身结果；字符串默认回传提示词，便于结构检查看到输入项。 */
export function standInValue(schema: unknown, prompt: string): JsonValue {
  if (!isRecord(schema)) return prompt;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const first = schema.enum[0];
    return first === undefined || typeof first === "object" ? prompt : (first as JsonValue);
  }
  switch (schema.type) {
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      return Object.fromEntries(
        Object.entries(properties).map(([key, value]) => [key, standInValue(value, prompt)]),
      );
    }
    case "array":
      return [standInValue(schema.items, prompt)];
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    default:
      return prompt.slice(0, 400);
  }
}

/** 替身代理：有 schema 时回一个符合 schema 的值，否则回提示词本身。 */
export const standInAgents: AgentPort = {
  agent: (request) =>
    Promise.resolve(
      request.options.schema === undefined
        ? { status: "ok" as const, value: request.prompt }
        : {
            status: "ok" as const,
            value: standInValue(request.options.schema, request.prompt),
          },
    ),
};

const matchesShape = (value: JsonValue | undefined, expectation: AuthoringExpectation): boolean => {
  if (expectation.resultShape === "string")
    return typeof value === "string" && value.trim().length > 0;
  if (expectation.resultShape === "array") return Array.isArray(value) && value.length > 0;
  return isRecord(value) && Object.keys(value).length > 0;
};

const includesAll = (value: JsonValue | undefined, needles: ReadonlyArray<string>): boolean => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return needles.every((needle) => text.includes(needle));
};

interface AuthoringObservation {
  readonly preflightOk: boolean;
  /** 预检失败时脚本里最短的原因。 */
  readonly preflightReason?: string | undefined;
  readonly agentCallCount: number;
  readonly completed: boolean;
  readonly resultStructureOk: boolean;
}

export interface AuthoringGrade {
  /** 没有成功预检时 agentCallCount 为 0。 */
  readonly observation: AuthoringObservation;
  readonly passed: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly phases: number;
  readonly value?: JsonValue | undefined;
}

/** 判分：预检 → 隔离运行时 + 替身代理 → 结构检查。 */
export async function gradeAuthoringScript(
  script: string,
  testCase: AuthoringCase,
): Promise<AuthoringGrade> {
  let agentCallCount = 0;
  try {
    const prepared = preflight(script, { filename: "script.js" });
    const result = await runWorkflow({
      script,
      args: testCase.args as JsonValue,
      agentPort: standInAgents,
      filename: "script.js",
    });
    // The runtime counts actual calls, including calls made inside a pipeline or parallel body.
    agentCallCount = result.agentCalls;
    const completed = result.status === "completed";
    const resultStructureOk =
      completed &&
      matchesShape(result.value, testCase.expect) &&
      (testCase.expect.resultIncludes === undefined ||
        includesAll(result.value, testCase.expect.resultIncludes));
    const reasons: Array<string> = [];
    if (!completed)
      reasons.push(`Run ended ${result.status}: ${result.error?.message ?? "no error"}`);
    if (agentCallCount < testCase.expect.minAgentCalls) {
      reasons.push(
        `Expected at least ${testCase.expect.minAgentCalls} agent calls, saw ${agentCallCount}.`,
      );
    }
    if (completed && !matchesShape(result.value, testCase.expect)) {
      reasons.push(`Returned value is not a non-empty ${testCase.expect.resultShape}.`);
    }
    if (
      completed &&
      testCase.expect.resultIncludes !== undefined &&
      !includesAll(result.value, testCase.expect.resultIncludes)
    ) {
      reasons.push(
        `Returned value is missing: ${testCase.expect.resultIncludes.filter((needle) => !includesAll(result.value, [needle])).join(", ")}.`,
      );
    }
    const phases = prepared.meta.phases?.length ?? 0;
    if (testCase.expect.minPhases !== undefined && phases < testCase.expect.minPhases) {
      reasons.push(`Expected at least ${testCase.expect.minPhases} meta phases, saw ${phases}.`);
    }
    return {
      observation: {
        preflightOk: true,
        agentCallCount,
        completed,
        resultStructureOk,
      },
      passed: reasons.length === 0,
      reasons,
      phases,
      value: result.value,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      observation: {
        preflightOk: false,
        preflightReason: reason,
        agentCallCount,
        completed: false,
        resultStructureOk: false,
      },
      passed: false,
      reasons: [reason],
      phases: 0,
    };
  }
}
