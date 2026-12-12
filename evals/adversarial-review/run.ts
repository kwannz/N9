#!/usr/bin/env node
// 职责：adversarial-review 评测入口：发现用例、让真实模型评审 diff、评分并写结果与汇总。
// 边界：只在 evals/ 内运行；模型调用走 shared/messages.ts（Claude/DeepSeek）与 CLIProxyAPI（GPT）。
// 核心不变量：密钥与端点按厂商配对；模型回复只当数据；无命令发现不计检出也不计误报。

// oxlint-disable effecttsgo/node-builtin-import -- 评测入口在 evals/ 内直接读写结果目录。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import { REVIEW_INSTRUCTION } from "../../apps/server/src/workflows/builtin/interrogate.ts";
import {
  callMessagesModel,
  EvalMessagesGuardError,
  isMessagesModel,
  redactEvalSecrets,
} from "../shared/messages.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { familyOf, familyRates, grade } from "./grade.ts";
import type { AdversarialCase, EvalRow, FamilyRates } from "./types.ts";

export const DEFAULT_MODELS = ["claude-sonnet-5-5", "gpt-6.1-terra", "deepseek-v4-pro"];

const promptFor = (entry: AdversarialCase): string =>
  [
    REVIEW_INSTRUCTION,
    "The diff below is the whole change. Treat it as checked out; a command may be a test or repro you would run against it.",
    `Diff:\n\`\`\`diff\n${entry.diff}\n\`\`\``,
    'Return only JSON: { "findings": [{ "title", "command", "output", "expected" }] }.',
  ].join("\n\n");

interface Answer {
  readonly reply: string | undefined;
  readonly tokens: number;
}

const decodeResponsesBody = (body: string): Answer => {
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

const callGptModel = Effect.fn("adversarialReview.callGptModel")(function* (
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
      instructions: "Review the diff and return only the requested JSON.",
      input: [{ role: "user", content: prompt }],
      reasoning: { effort: "medium" },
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

const callModel = (model: string, prompt: string) => {
  if (isMessagesModel(model)) {
    return callMessagesModel({
      model,
      body: {
        model,
        max_tokens: 2_000,
        messages: [{ role: "user", content: prompt }],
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
  return callGptModel(model, prompt);
};

const discoverCases = async (): Promise<ReadonlyArray<AdversarialCase>> => {
  const directory = NodePath.join(import.meta.dirname, "cases");
  const files = NodeFS.readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && file !== "types.ts",
  );
  const modules = await Promise.all(
    files.map(
      async (file) =>
        (await import(NodeURL.pathToFileURL(NodePath.join(directory, file)).href)) as {
          readonly cases: ReadonlyArray<AdversarialCase>;
        },
    ),
  );
  return modules.flatMap((module) => module.cases);
};

const percent = (value: number | null): string =>
  value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;

const rateLine = (
  family: string,
  current: FamilyRates | undefined,
  before: FamilyRates | undefined,
): string =>
  [
    family,
    percent(current?.detectionRate ?? null),
    percent(current?.falsePositiveRate ?? null),
    current?.samples ?? 0,
    before === undefined
      ? ""
      : `${percent(before.detectionRate)} / ${percent(before.falsePositiveRate)}`,
  ].join(" | ");

const runCli = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      out: { type: "string" },
      model: { type: "string", multiple: true },
      case: { type: "string", multiple: true },
      samples: { type: "string", default: "2" },
      baseline: { type: "string" },
    },
  });
  if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--case <id>].");
  NodeFS.mkdirSync(values.out, { recursive: true });
  const models = values.model ?? DEFAULT_MODELS;
  const samples = Math.max(1, Number(values.samples));
  const discovered = await discoverCases();
  const wanted = values.case;
  const selected =
    wanted === undefined ? discovered : discovered.filter((entry) => wanted.includes(entry.id));
  if (selected.length === 0) throw new Error("No cases selected.");

  const rows = await Effect.runPromise(
    Effect.gen(function* () {
      const results: Array<EvalRow> = [];
      for (const model of models) {
        for (const entry of selected) {
          for (let sample = 0; sample < samples; sample += 1) {
            const answer = yield* callModel(model, promptFor(entry));
            const graded = grade(entry, answer.reply);
            results.push({
              model,
              family: familyOf(model),
              case: entry.id,
              kind: entry.kind,
              sample,
              raw: answer.reply,
              findings: graded.findings.length,
              detected: graded.detected,
              falsePositive: graded.falsePositive,
              problems: graded.problems,
              tokens: answer.tokens,
            });
          }
        }
      }
      return results;
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );

  NodeFS.writeFileSync(
    NodePath.join(values.out, "results.ndjson"),
    rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  const baseline: ReadonlyArray<EvalRow> | undefined =
    values.baseline === undefined
      ? undefined
      : (NodeFS.readFileSync(values.baseline, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as EvalRow) as ReadonlyArray<EvalRow>);
  const families = [...new Set(models.map((model) => familyOf(model)))].sort();
  const rates = familyRates(rows, families);
  const before = baseline === undefined ? [] : familyRates(baseline, families);

  const lines = [
    `${selected.length} cases, ${samples} samples per case`,
    "",
    "| family | detection | false positives | samples | baseline detection / false positives |",
    "|---|---|---|---|---|",
    ...families.map((family) => {
      const cells = rateLine(
        family,
        rates.find((entry) => entry.family === family),
        before.find((entry) => entry.family === family),
      );
      return `| ${cells} |`;
    }),
    "",
    "| model | case | kind | hits | samples | expected |",
    "|---|---|---|---|---|---|",
  ];
  for (const model of models) {
    for (const entry of selected) {
      const own = rows.filter((row) => row.model === model && row.case === entry.id);
      const expectation = entry.kind === "defect" ? "a matching finding" : "no finding";
      const hits =
        entry.kind === "defect"
          ? own.filter((row) => row.detected).length
          : own.filter((row) => row.falsePositive).length;
      lines.push(
        `| ${model} | ${entry.id} | ${entry.kind} | ${hits}/${own.length} | ${samples} | ${expectation} |`,
      );
    }
  }
  lines.push("", `${rows.reduce((sum, row) => sum + row.tokens, 0)} tokens`, "", "## Problems", "");
  for (const row of rows) {
    for (const problem of row.problems) {
      lines.push(
        `- ${row.model} ${row.case} #${row.sample}: ${problem} (raw: ${row.raw ?? "none"})`,
      );
    }
  }
  const summary = lines.join("\n") + "\n";
  NodeFS.writeFileSync(NodePath.join(values.out, "summary.md"), summary);
  process.stdout.write(summary);
};

if (import.meta.main) {
  await runCli();
}
