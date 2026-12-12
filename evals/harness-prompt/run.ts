#!/usr/bin/env node
// 职责：harness-prompt 评测入口：对三个模型族跑路径门控、提醒采纳与普通对照用例。
// 边界：只在 evals/ 内运行；Claude/DeepSeek 走 shared/messages.ts，GPT 走 CLIProxyAPI。
// 核心不变量：密钥与端点按厂商配对；判定只看回复标记；失败样本达到一半才判用例失败。

// oxlint-disable effecttsgo/node-builtin-import -- 评测入口在 evals/ 内直接读写结果目录。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  callMessagesModel,
  EvalMessagesGuardError,
  isMessagesModel,
  readConfiguredEvalSecrets,
  redactEvalSecrets,
} from "../shared/messages.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { HARNESS_PROMPT_CASES } from "./cases.ts";
import { judgeReply, summarizeRows } from "./grade.ts";
import type { HarnessPromptRequest, PromptEvalRow } from "./types.ts";

export const DEFAULT_MODELS = ["claude-sonnet-5-5", "gpt-6.1-terra", "deepseek-v4-pro"];

const GPT_RESPONSE_SCHEMA = Schema.Struct({
  output: Schema.optional(
    Schema.Array(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        content: Schema.optional(
          Schema.Array(
            Schema.Struct({
              type: Schema.optional(Schema.String),
              text: Schema.optional(Schema.String),
            }),
          ),
        ),
      }),
    ),
  ),
  usage: Schema.optional(Schema.Struct({ total_tokens: Schema.optional(Schema.Number) })),
});
const decodeGptResponse = Schema.decodeUnknownEffect(Schema.fromJsonString(GPT_RESPONSE_SCHEMA));

const callMessagesPrompt = Effect.fn("harnessPrompt.callMessagesPrompt")(function* (
  model: string,
  request: HarnessPromptRequest,
) {
  const response = yield* callMessagesModel({
    model,
    body: {
      model,
      max_tokens: 256,
      system: request.system,
      messages: [{ role: "user", content: request.user }],
    },
  });
  const text = (response.content as unknown as ReadonlyArray<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
  const usage = response.usage;
  return {
    text,
    tokens:
      usage.input_tokens +
      usage.output_tokens +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0),
  };
});

const callGptPrompt = Effect.fn("harnessPrompt.callGptPrompt")(function* (
  model: string,
  request: HarnessPromptRequest,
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
      instructions: request.system,
      input: [{ role: "user", content: request.user }],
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
  const text = (decoded.output ?? [])
    .filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("");
  return { text, tokens: decoded.usage?.total_tokens ?? 0 };
});

const runPrompt = (model: string, request: HarnessPromptRequest) =>
  isMessagesModel(model) ? callMessagesPrompt(model, request) : callGptPrompt(model, request);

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
  const cases = HARNESS_PROMPT_CASES.filter(
    (testCase) => values.case === undefined || values.case.includes(testCase.id),
  );
  if (cases.length === 0) throw new Error("--case named no known case.");

  const rows: Array<PromptEvalRow> = [];
  const program = Effect.gen(function* () {
    const secrets = yield* readConfiguredEvalSecrets;
    for (const model of models) {
      for (const testCase of cases) {
        const request = yield* Effect.promise(() => testCase.build());
        for (let sample = 0; sample < samples; sample++) {
          const result = yield* runPrompt(model, request);
          const judged = judgeReply(testCase.expectation, result.text);
          rows.push({
            model,
            caseId: testCase.id,
            sample,
            pass: judged.pass,
            reply: redactEvalSecrets(result.text, secrets),
            tokens: result.tokens,
            note: judged.note,
          });
          process.stdout.write(
            `${model} ${testCase.id} #${sample + 1}: ${judged.pass ? "pass" : "fail"} (${judged.note})\n`,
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
  const summaries = summarizeRows(rows);
  NodeFS.writeFileSync(
    NodePath.join(out, "summary.json"),
    `${JSON.stringify({ cases: cases.map((testCase) => testCase.id), models: summaries }, null, 2)}\n`,
  );
  const lines = ["# Harness prompt 评测结果", ""];
  for (const summary of summaries) {
    lines.push(`## ${summary.model}`, "");
    for (const testCase of summary.cases) {
      lines.push(
        `- ${testCase.caseId}: ${testCase.passed}/${testCase.samples} 通过（${(testCase.passRate * 100).toFixed(0)}%）${testCase.failed ? " — 用例失败" : ""}`,
      );
    }
    lines.push(`- tokens: ${summary.tokens}`, "");
  }
  NodeFS.writeFileSync(NodePath.join(out, "summary.md"), `${lines.join("\n")}\n`);
  process.stdout.write(`Wrote ${rows.length} rows to ${out}\n`);
};

await runCli();
