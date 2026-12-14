// 职责：T4 Harness 准入探针的生产 runner：端点协议传输跑 C1–C10，真实运行时替身代理跑 C11。
// 边界：不读写缓存，只返回结果；设置校验、合并与写盘在 t4HarnessConformance.ts。
// 不变量：C11 的结果按 harness-core 的 checkC11Result 深校验，平凡返回一律 fail。

import {
  C11_PROBE_ID,
  C11_PROMPT,
  checkC11Result,
  evaluateC11,
  type C11Observation,
} from "@t4tools/harness-core/conformance/dynamicWorkflow";
import type { ProbeResult } from "@t4tools/harness-core/conformance/probes";
import {
  makeT4HarnessEndpointTransport,
  requestT4HarnessModelText,
  runT4HarnessConformance,
} from "@t4tools/provider-t4/server";
import { T4HarnessConformanceError } from "@t4tools/contracts";
import type { AgentPort, JsonValue } from "@t4tools/dynamic-workflow/hooks";
import { preflight } from "@t4tools/dynamic-workflow/preflight";
import { runWorkflow } from "@t4tools/dynamic-workflow/runtime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";

import { DYNAMIC_WORKFLOW_GUIDE } from "../mcp/toolkits/dynamicWorkflow/guide.ts";
import {
  isConformanceProbeId,
  type T4HarnessProbeRunOutput,
  type T4HarnessProbeRunner,
} from "./t4HarnessConformance.ts";

/** A model-authored script runs in-process; a loop without a deadline would hang the server. */
const C11_RUN_DEADLINE_MS = 60_000;

const C11_SYSTEM = `${DYNAMIC_WORKFLOW_GUIDE}

---
You are writing one dynamic workflow for the task in the next message. Reply with a single
\`\`\`js code block containing the complete script, and nothing else.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 从回复里取第一个 ```js 代码块；没有围栏时接受整段以 meta 开头的回复。 */
export function extractT4HarnessC11Script(reply: string): string | undefined {
  const fenced = /```(?:js|javascript)\s*\n([\s\S]*?)```/iu.exec(reply);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  const trimmed = reply.trim();
  return /^\s*export\s+const\s+meta\b/u.test(trimmed) ? trimmed : undefined;
}

/** 按 JSON Schema 的常见子集生成替身结果；字符串默认回传提示词。 */
function standInT4HarnessValue(schema: unknown, prompt: string): JsonValue {
  if (!isRecord(schema)) return prompt;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const first = schema.enum[0];
    return first === undefined || typeof first === "object" ? prompt : (first as JsonValue);
  }
  switch (schema.type) {
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      return Object.fromEntries(
        Object.entries(properties).map(([key, value]) => [
          key,
          standInT4HarnessValue(value, prompt),
        ]),
      );
    }
    case "array":
      return [standInT4HarnessValue(schema.items, prompt)];
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    default:
      return prompt.slice(0, 400);
  }
}

const standInT4HarnessAgents: AgentPort = {
  agent: (request) =>
    Promise.resolve(
      request.options.schema === undefined
        ? { status: "ok" as const, value: request.prompt }
        : {
            status: "ok" as const,
            value: standInT4HarnessValue(request.options.schema, request.prompt),
          },
    ),
};

export async function gradeT4HarnessC11Script(
  script: string,
  deadlineMs = C11_RUN_DEADLINE_MS,
): Promise<{
  readonly observation: C11Observation;
  readonly verdict: "pass" | "fail";
  readonly reason: string;
}> {
  let agentCallCount = 0;
  try {
    preflight(script, { filename: "script.js" });
    const result = await runWorkflow({
      script,
      // 与 C11 任务和作者评测一致：脚本可以像指南示例那样从 args 读取处理器清单。
      args: { handlers: ["getUser", "deleteUser", "listOrders"] },
      agentPort: standInT4HarnessAgents,
      filename: "script.js",
      deadlineMs,
    });
    agentCallCount = result.agentCalls;
    const completed = result.status === "completed";
    // 调用方的浅层“非空”判定会放行 `{}`、`[]` 与 `{ findings: [] }`；契约深校验只看 checkC11Result。
    const checked = completed ? checkC11Result(result.value) : undefined;
    const observation: C11Observation = {
      preflightOk: true,
      agentCallCount,
      completed,
      resultStructureOk: checked?.ok === true,
      ...(completed ? { result: result.value } : {}),
    };
    const check = evaluateC11(observation);
    const failure =
      result.error === undefined ? undefined : ` The run failed: ${result.error.message}.`;
    return {
      observation,
      verdict: check.verdict,
      reason: failure === undefined ? check.reason : `${check.reason}${failure}`,
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const observation: C11Observation = {
      preflightOk: false,
      preflightReason: reason,
      agentCallCount,
      completed: false,
      resultStructureOk: false,
    };
    const check = evaluateC11(observation);
    return { observation, verdict: check.verdict, reason: check.reason };
  }
}

const isT4HarnessConformanceError = Schema.is(T4HarnessConformanceError);

const asProbeFailure = (error: unknown): T4HarnessConformanceError =>
  new T4HarnessConformanceError({
    reason: "probe_failed",
    message: error instanceof Error ? error.message : String(error),
  });

const runC11 = Effect.fn("t4HarnessProbeRunner.runC11")(function* (input: {
  readonly target: Parameters<T4HarnessProbeRunner>[0]["target"];
}) {
  const startedAt = yield* Clock.currentTimeMillis;
  const reply = yield* requestT4HarnessModelText({
    target: {
      baseUrl: input.target.baseUrl,
      protocol: input.target.protocol,
      model: input.target.model,
      apiKey: input.target.apiKey,
    },
    system: C11_SYSTEM,
    prompt: C11_PROMPT,
    maxTokens: 8192,
  }).pipe(
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
  );
  const durationMs = (yield* Clock.currentTimeMillis) - startedAt;
  if (!reply.ok) {
    return {
      verdict: "fail" as const,
      reason: `The endpoint call for C11 failed: ${reply.message}`,
      durationMs,
      tokens: 0,
    };
  }
  const script = extractT4HarnessC11Script(reply.value.text);
  if (script === undefined) {
    return {
      verdict: "fail" as const,
      reason: "The reply contained no JavaScript code block.",
      durationMs,
      tokens: reply.value.usage.tokens,
    };
  }
  const graded = yield* Effect.tryPromise({
    try: () => gradeT4HarnessC11Script(script),
    catch: asProbeFailure,
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        verdict: "fail" as const,
        reason: error.message,
      }),
    ),
  );
  return {
    verdict: graded.verdict,
    reason: graded.reason,
    durationMs,
    tokens: reply.value.usage.tokens,
  };
});

export const productionT4HarnessProbeRunner: T4HarnessProbeRunner = Effect.fn(
  "productionT4HarnessProbeRunner",
)(
  function* (input) {
    const conformanceProbes = input.probes.filter(isConformanceProbeId);
    const report =
      conformanceProbes.length === 0
        ? undefined
        : yield* makeT4HarnessEndpointTransport({
            baseUrl: input.target.baseUrl,
            protocol: input.target.protocol,
            model: input.target.model,
            apiKey: input.target.apiKey,
          }).pipe(
            Effect.flatMap((transport) =>
              runT4HarnessConformance({
                model: input.target.model,
                transport,
                probes: conformanceProbes,
              }),
            ),
          );
    const results: ReadonlyArray<ProbeResult> = report?.results ?? [];
    const unobservedProbes = report?.unobservedProbes ?? [];
    const c11 = input.probes.includes(C11_PROBE_ID)
      ? yield* runC11({ target: input.target })
      : undefined;
    return {
      results,
      ...(unobservedProbes.length === 0 ? {} : { unobservedProbes }),
      ...(c11 === undefined ? {} : { c11 }),
    } satisfies T4HarnessProbeRunOutput;
  },
  Effect.provide(FetchHttpClient.layer),
  Effect.mapError((error) => (isT4HarnessConformanceError(error) ? error : asProbeFailure(error))),
);
