#!/usr/bin/env node
// 职责：harness-conformance 评测入口：对三个模型族各跑 C1/C2/C5 工具调用探针并留基线。
// 边界：只在 evals/ 内运行；Claude/DeepSeek 走 shared/messages.ts，GPT 走 CLIProxyAPI。
// 核心不变量：密钥与端点按厂商配对；判定只看工具调用；未采样的探针明确标为暂定档位。

// oxlint-disable effecttsgo/node-builtin-import -- 评测入口在 evals/ 内直接读写结果目录。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { PROBES } from "../../packages/harness-core/src/conformance/probes.ts";
import {
  callMessagesModel,
  EvalMessagesGuardError,
  isMessagesModel,
  redactEvalSecrets,
} from "../shared/messages.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { judgeToolCalls, summarize } from "./grade.ts";
import {
  BASELINE_PROBES,
  type BaselineProbe,
  type ConformanceEvalRow,
  type ToolCallRecord,
} from "./types.ts";

export const DEFAULT_MODELS = ["claude-sonnet-5-5", "gpt-6.1-terra", "deepseek-v4-pro"];

const TOOL_DEFINITIONS = [
  {
    name: "read_file",
    description: "Read a UTF-8 text file and return its contents.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "Relative file path" } },
      required: ["path"],
    },
  },
  {
    name: "t4_submit_output",
    description: "Submit the required structured result for this turn.",
    input_schema: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
  },
] as const;

const GPT_RESPONSE_SCHEMA = Schema.Struct({
  output: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        name: Schema.optional(Schema.String),
        arguments: Schema.optional(Schema.String),
      }),
    ),
  ),
  usage: Schema.optional(Schema.Struct({ total_tokens: Schema.optional(Schema.Number) })),
});
const decodeGptResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(GPT_RESPONSE_SCHEMA));

const parseJson = (raw: string | undefined): unknown => {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const callMessagesProbe = Effect.fn("harnessConformance.callMessagesProbe")(function* (
  model: string,
  prompt: string,
) {
  const response = yield* callMessagesModel({
    model,
    body: {
      model,
      max_tokens: 512,
      messages: [{ role: "user", content: prompt }],
      tools: TOOL_DEFINITIONS,
    },
  });
  const blocks = response.content as unknown as ReadonlyArray<{
    readonly type?: string;
    readonly name?: string;
    readonly input?: unknown;
  }>;
  const calls: ReadonlyArray<ToolCallRecord> = blocks
    .filter((block) => block.type === "tool_use")
    .map((block) => ({ name: block.name ?? "", input: block.input }));
  const usage = response.usage;
  return {
    calls,
    tokens:
      usage.input_tokens +
      usage.output_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
  };
});

const callGptProbe = Effect.fn("harnessConformance.callGptProbe")(function* (
  model: string,
  prompt: string,
) {
  const proxy = yield* Effect.try({
    try: () => proxyConfig(),
    catch: (error) =>
      new EvalMessagesGuardError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  const client = (yield* HttpClient.HttpClient).pipe(
    HttpClient.retryTransient({
      retryOn: "errors-and-responses",
      schedule: Schedule.exponential("2 seconds"),
      times: 4,
    }),
  );
  const response = yield* HttpClientRequest.post(`${proxy.url}/responses`).pipe(
    HttpClientRequest.setHeaders(proxy.headers),
    HttpClientRequest.bodyJson({
      model,
      instructions: "You are a coding agent. Use the provided tools when asked.",
      input: [{ role: "user", content: prompt }],
      tools: TOOL_DEFINITIONS.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema,
        strict: false,
      })),
      reasoning: { effort: "low" },
      store: false,
    }),
    Effect.flatMap(client.execute),
  );
  const body = yield* response.text;
  if (response.status !== 200) {
    const safeBody = redactEvalSecrets(body, Object.values(proxy.headers));
    return yield* Effect.die(new Error(`Model API ${response.status}: ${safeBody}`));
  }
  const decoded = yield* decodeGptResponse(body);
  const calls: ReadonlyArray<ToolCallRecord> = (decoded.output ?? [])
    .filter((item) => item.type === "function_call")
    .map((item) => ({ name: item.name ?? "", input: parseJson(item.arguments) }));
  return { calls, tokens: decoded.usage?.total_tokens ?? 0 };
});

const runProbe = (model: string, probe: BaselineProbe) =>
  isMessagesModel(model)
    ? callMessagesProbe(model, PROBES[probe].prompt)
    : callGptProbe(model, PROBES[probe].prompt);

const promptNames: Readonly<Record<BaselineProbe, string>> = {
  C1: PROBES.C1.title,
  C2: PROBES.C2.title,
  C5: PROBES.C5.title,
};

const runCli = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      out: { type: "string" },
      model: { type: "string", multiple: true },
      samples: { type: "string" },
      case: { type: "string", multiple: true },
    },
    allowPositionals: false,
  });
  const out = values.out;
  if (out === undefined) throw new Error("--out <dir> is required.");
  const models = values.model ?? DEFAULT_MODELS;
  const samples = Number(values.samples ?? "3");
  if (!Number.isInteger(samples) || samples < 1)
    throw new Error("--samples must be a positive integer.");
  const probes = BASELINE_PROBES.filter(
    (probe) => values.case === undefined || values.case.includes(probe),
  );
  if (probes.length === 0) throw new Error("--case named no known probe.");

  const rows: Array<ConformanceEvalRow> = [];
  const program = Effect.gen(function* () {
    for (const model of models) {
      for (const probe of probes) {
        for (let sample = 0; sample < samples; sample += 1) {
          const result = yield* runProbe(model, probe);
          const judged = judgeToolCalls(probe, result.calls);
          rows.push({
            model,
            probe,
            sample,
            pass: judged.pass,
            toolCalls: result.calls.length,
            tokens: result.tokens,
            note: judged.note,
          });
          process.stdout.write(
            `${model} ${probe} #${sample + 1}: ${judged.pass ? "pass" : "fail"} (${judged.note})\n`,
          );
        }
      }
    }
  });

  await Effect.runPromise(program.pipe(Effect.provide(FetchHttpClient.layer)));

  NodeFS.mkdirSync(out, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(out, "results.ndjson"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  const summary = summarize(rows);
  NodeFS.writeFileSync(
    NodePath.join(out, "summary.json"),
    `${JSON.stringify({ probes, promptNames, models: summary }, null, 2)}\n`,
  );
  const lines = ["# Harness conformance baseline", ""];
  for (const model of summary) {
    lines.push(`## ${model.model}`, "");
    lines.push(`Provisional tier: **${model.provisionalTier}** (C3/C4/C6–C10 not sampled).`, "");
    for (const probe of model.probes) {
      lines.push(
        `- ${probe.probe}: ${probe.passed}/${probe.samples} passed (${(probe.passRate * 100).toFixed(0)}%)`,
      );
    }
    lines.push(`- tokens: ${model.tokens}`, "");
  }
  NodeFS.writeFileSync(NodePath.join(out, "summary.md"), `${lines.join("\n")}\n`);
  process.stdout.write(`Wrote ${rows.length} rows to ${out}\n`);
};

await runCli();
