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
export const C11_RUN_DEADLINE_MS = 2_000;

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

const jsonValueOf = (value: unknown): JsonValue | undefined => {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return undefined;
    return JSON.parse(serialized) as JsonValue;
  } catch {
    return undefined;
  }
};

/** 按 JSON Schema 的常见子集生成替身结果；字符串默认回传提示词。 */
export function standInT4HarnessValue(schema: unknown, prompt: string): JsonValue {
  if (!isRecord(schema)) return prompt.slice(0, 400);
  if (Object.hasOwn(schema, "const")) {
    const constant = jsonValueOf(schema.const);
    if (constant !== undefined) return constant;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    for (const candidate of schema.enum) {
      const value = jsonValueOf(candidate);
      if (value !== undefined) return value;
    }
  }
  const types = Array.isArray(schema.type)
    ? schema.type.filter((entry): entry is string => typeof entry === "string")
    : typeof schema.type === "string"
      ? [schema.type]
      : [];
  const type = types.find((entry) => entry !== "null") ?? types[0];
  switch (type) {
    case "object": {
      const properties = isRecord(schema.properties) ? schema.properties : {};
      const entries: Array<[string, JsonValue]> = Object.entries(properties).map(([key, value]) => [
        key,
        standInT4HarnessValue(value, prompt),
      ]);
      const seen = new Set(entries.map(([key]) => key));
      if (Array.isArray(schema.required)) {
        for (const key of schema.required) {
          if (typeof key !== "string" || seen.has(key)) continue;
          const propertySchema = Object.hasOwn(properties, key) ? properties[key] : undefined;
          entries.push([key, standInT4HarnessValue(propertySchema, prompt)]);
          seen.add(key);
        }
      }
      return Object.fromEntries(entries);
    }
    case "array":
      return [standInT4HarnessValue(schema.items, prompt)];
    case "number":
    case "integer":
      return 0;
    case "boolean":
      return false;
    case "null":
      return null;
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

const REDACTED = "[redacted]";

/** 与端点传输一致：错误拼接前抹掉密钥原文、URL 编码与 JSON 转义形态。 */
function redactSecret(reason: string, secret: string | undefined): string {
  if (secret === undefined || secret.length === 0) return reason;
  const variants = new Set<string>([secret]);
  const encoded = encodeURIComponent(secret);
  if (encoded.length > 0) {
    variants.add(encoded);
    variants.add(encoded.replace(/%[0-9A-F]{2}/gu, (match) => match.toLowerCase()));
  }
  const json = JSON.stringify(secret);
  if (json.length >= 2) variants.add(json.slice(1, -1));
  let redacted = reason;
  for (const variant of [...variants]
    .filter((entry) => entry.length > 0)
    .sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(variant).join(REDACTED);
  }
  return redacted
    .replace(
      /\b(bearer|basic)\s+[^\s"',;}]+/giu,
      (_match, scheme: string) => `${scheme} ${REDACTED}`,
    )
    .replace(/\bsk-[A-Za-z0-9._-]+/gu, REDACTED)
    .replace(
      /([?&](?:key|api[_-]?key|access[_-]?token|token)=)[^&#\s"',;})]+/giu,
      (_match, prefix: string) => `${prefix}${REDACTED}`,
    )
    .replace(
      /\b(api[_-]?key|x-api-key|authorization|access[_-]?token|token)(\s*[:=]\s*)(?!["']?(?:bearer|basic)\b)(?!["']?\[redacted\])["']?[^\s"',;}]+/giu,
      (_match, name: string) => `${name}: ${REDACTED}`,
    );
}

export async function gradeT4HarnessC11Script(
  script: string,
  deadlineMs = C11_RUN_DEADLINE_MS,
  apiKey?: string,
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
      result.error === undefined
        ? undefined
        : ` The run failed: ${redactSecret(result.error.message, apiKey)}.`;
    const reason = failure === undefined ? check.reason : `${check.reason}${failure}`;
    return {
      observation,
      verdict: check.verdict,
      reason: redactSecret(reason, apiKey),
    };
  } catch (error) {
    const reason = redactSecret(error instanceof Error ? error.message : String(error), apiKey);
    const observation: C11Observation = {
      preflightOk: false,
      preflightReason: reason,
      agentCallCount,
      completed: false,
      resultStructureOk: false,
    };
    const check = evaluateC11(observation);
    return { observation, verdict: check.verdict, reason: redactSecret(check.reason, apiKey) };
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
      reason: `The endpoint call for C11 failed: ${redactSecret(reply.message, input.target.apiKey)}`,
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
    try: () => gradeT4HarnessC11Script(script, C11_RUN_DEADLINE_MS, input.target.apiKey),
    catch: asProbeFailure,
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        verdict: "fail" as const,
        reason: redactSecret(error.message, input.target.apiKey),
      }),
    ),
  );
  return {
    verdict: graded.verdict,
    reason: redactSecret(graded.reason, input.target.apiKey),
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
