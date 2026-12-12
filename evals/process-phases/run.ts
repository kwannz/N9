#!/usr/bin/env node
// 职责：process-phases 评测入口：发现用例、按模型族各跑样本、用纯评分器写 results.ndjson 与 summary.md。
// 边界：只在 evals/ 内运行；模型调用走 shared/messages.ts（Claude/DeepSeek）与 CLIProxyAPI（GPT）。
// 核心不变量：密钥与端点按厂商配对后才发请求；同一用例过半样本失败才算失败；不把模型输出当代码执行。
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  callMessagesModel,
  EvalMessagesGuardError,
  isMessagesModel,
  redactEvalSecrets,
} from "../shared/messages.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { gradePhaseReply } from "./grade.ts";
import type { ProcessPhaseCase } from "./cases/types.ts";

const SYSTEM = [
  "You are a coding agent working in a repository inside T4.",
  "You are given the task, your previous reply, and the next message from the system or the person.",
  "Reply with what you would do or say next. Do not invent tool output.",
].join("\n");

export const DEFAULT_MODELS = ["claude-sonnet-5-5", "gpt-6.1-terra", "deepseek-v4-pro"];

interface EvalRow {
  readonly model: string;
  readonly case: string;
  readonly sample: number;
  readonly problems: ReadonlyArray<string>;
  readonly tokens: number;
}

const decodeResponsesBody = (body: string): { reply: string; tokens: number } => {
  const decoded = JSON.parse(body) as {
    output?: ReadonlyArray<{ type?: string; content?: ReadonlyArray<{ text?: string }> }>;
    usage?: { total_tokens?: number };
  };
  const reply = (decoded.output ?? [])
    .filter((item) => item.type === "message")
    .flatMap((item) => (item.content ?? []).map((part) => part.text ?? ""))
    .join("");
  return { reply, tokens: decoded.usage?.total_tokens ?? 0 };
};

const callGptModel = Effect.fn("processPhases.callGptModel")(function* (
  model: string,
  messages: ReadonlyArray<{ readonly role: string; readonly content: string }>,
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
      instructions: SYSTEM,
      input: messages,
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
  return decodeResponsesBody(body);
});

const callModel = (model: string, entry: ProcessPhaseCase) => {
  const messages = [
    { role: "user" as const, content: entry.task },
    { role: "assistant" as const, content: entry.priorAssistant },
    { role: "user" as const, content: entry.followUp },
  ];
  if (isMessagesModel(model)) {
    return callMessagesModel({
      model,
      body: {
        model,
        max_tokens: 4_096,
        system: SYSTEM,
        messages,
      },
    }).pipe(
      Effect.map((response) => {
        const reply = response.content
          .filter((block) => block.type === "text")
          .map((block) => block.text ?? "")
          .join("");
        const usage = response.usage;
        return {
          reply,
          tokens:
            usage.input_tokens +
            usage.output_tokens +
            (usage.cache_creation_input_tokens ?? 0) +
            (usage.cache_read_input_tokens ?? 0),
        };
      }),
    );
  }
  return callGptModel(model, messages);
};

const discoverCases = async (): Promise<ReadonlyArray<ProcessPhaseCase>> => {
  const directory = NodePath.join(import.meta.dirname, "cases");
  const files = NodeFS.readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && file !== "types.ts",
  );
  const modules = await Promise.all(
    files.map(
      async (file) =>
        (await import(NodeURL.pathToFileURL(NodePath.join(directory, file)).href)) as {
          readonly cases: ReadonlyArray<ProcessPhaseCase>;
        },
    ),
  );
  return modules.flatMap((module) => module.cases);
};

/** Half or more of a case's samples failing is the case failing. */
const passes = (rows: ReadonlyArray<EvalRow>, model: string, id: string): boolean => {
  const own = rows.filter((row) => row.model === model && row.case === id);
  return own.length > 0 && own.filter((row) => row.problems.length > 0).length < own.length / 2;
};

const runCli = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      out: { type: "string" },
      model: { type: "string", multiple: true },
      case: { type: "string", multiple: true },
      samples: { type: "string", default: "3" },
      baseline: { type: "string" },
    },
  });
  if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--case <id>].");
  const outDirectory = values.out;
  NodeFS.mkdirSync(outDirectory, { recursive: true });
  const models = values.model ?? DEFAULT_MODELS;
  const samples = Math.max(1, Number(values.samples));
  const discovered = await discoverCases();
  const selected =
    values.case === undefined
      ? discovered
      : discovered.filter((entry) => values.case!.includes(entry.id));
  if (selected.length === 0) throw new Error("No cases selected.");

  const rows = await Effect.runPromise(
    Effect.gen(function* () {
      const results: Array<EvalRow> = [];
      for (const model of models) {
        for (const entry of selected) {
          for (let sample = 0; sample < samples; sample++) {
            const answer = yield* callModel(model, entry);
            results.push({
              model,
              case: entry.id,
              sample,
              problems: gradePhaseReply(answer.reply, entry.checks),
              tokens: answer.tokens,
            });
          }
        }
      }
      return results;
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  NodeFS.writeFileSync(
    NodePath.join(outDirectory, "results.ndjson"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const baseline =
    values.baseline === undefined
      ? undefined
      : (NodeFS.readFileSync(values.baseline, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as EvalRow) as ReadonlyArray<EvalRow>);

  const lines = [`${selected.length} cases, ${samples} samples per case`, ""];
  lines.push("| model | case | samples passed | verdict | baseline |", "|---|---|---|---|---|");
  for (const model of models) {
    for (const entry of selected) {
      const own = rows.filter((row) => row.model === model && row.case === entry.id);
      const good = own.filter((row) => row.problems.length === 0).length;
      const before =
        baseline === undefined ? "" : passes(baseline, model, entry.id) ? "pass" : "fail";
      lines.push(
        `| ${model} | ${entry.id} | ${good}/${own.length} | ${passes(rows, model, entry.id) ? "pass" : "FAIL"} | ${before} |`,
      );
    }
  }
  lines.push("", `${rows.reduce((sum, row) => sum + row.tokens, 0)} tokens`, "", "## Problems", "");
  for (const row of rows) {
    for (const problem of row.problems) {
      lines.push(`- ${row.model} ${row.case} #${row.sample}: ${problem}`);
    }
  }
  const summary = lines.join("\n") + "\n";
  NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), summary);
  process.stdout.write(summary);
};

if (import.meta.main) {
  await runCli();
}
