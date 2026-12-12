#!/usr/bin/env node
// 职责：process-routing 评测入口：发现用例、让真实模型分类一次（非法枚举重试一次）、写结果与汇总。
// 边界：只在 evals/ 内运行；模型调用走 shared/messages.ts（Claude/DeepSeek）与 CLIProxyAPI（GPT）。
// 核心不变量：密钥与端点按厂商配对后才发请求；不把模型输出当代码执行；判定只看固定枚举。

// oxlint-disable effecttsgo/node-builtin-import -- 评测入口在 evals/ 内直接读写结果目录。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import {
  PROCESS_ROUTES,
  ROUTE_SYSTEM,
  readRoute,
  routePrompt,
} from "../../apps/server/src/workflows/process/router.ts";
import {
  callMessagesModel,
  EvalMessagesGuardError,
  isMessagesModel,
  redactEvalSecrets,
} from "../shared/messages.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { gradeRoute } from "./grade.ts";
import type { RouteCase } from "./types.ts";

export const DEFAULT_MODELS = ["claude-sonnet-5-5", "gpt-6.1-terra", "deepseek-v4-pro"];

interface EvalRow {
  readonly model: string;
  readonly case: string;
  readonly sample: number;
  readonly raw: string | undefined;
  readonly route: string | undefined;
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

const callGptModel = Effect.fn("processRouting.callGptModel")(function* (
  model: string,
  task: string,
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
      instructions: ROUTE_SYSTEM,
      input: [{ role: "user", content: routePrompt(task) }],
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

const callModel = (model: string, task: string) => {
  if (isMessagesModel(model)) {
    return callMessagesModel({
      model,
      body: {
        model,
        max_tokens: 128,
        system: ROUTE_SYSTEM,
        messages: [{ role: "user", content: routePrompt(task) }],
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
  return callGptModel(model, task);
};

/** 与线上路由一致：非法枚举重试一次；仍非法则记为无路由，交给测试计失败。 */
const classify = Effect.fn("processRouting.classify")(function* (model: string, task: string) {
  let tokens = 0;
  let raw: string | undefined;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = yield* callModel(model, task);
    tokens += answer.tokens;
    raw = answer.reply;
    if (readRoute(raw) !== undefined) return { route: readRoute(raw), raw, tokens };
  }
  return { route: undefined, raw, tokens };
});

const discoverCases = async (): Promise<ReadonlyArray<RouteCase>> => {
  const directory = NodePath.join(import.meta.dirname, "cases");
  const files = NodeFS.readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && file !== "types.ts",
  );
  const modules = await Promise.all(
    files.map(
      async (file) =>
        (await import(NodeURL.pathToFileURL(NodePath.join(directory, file)).href)) as {
          readonly cases: ReadonlyArray<RouteCase>;
        },
    ),
  );
  return modules.flatMap((module) => module.cases);
};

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
  NodeFS.mkdirSync(values.out, { recursive: true });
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
          for (let sample = 0; sample < samples; sample += 1) {
            const answer = yield* classify(model, entry.task);
            results.push({
              model,
              case: entry.id,
              sample,
              raw: answer.raw,
              route: answer.route,
              problems: gradeRoute(answer.route, entry, PROCESS_ROUTES),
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
  const baseline =
    values.baseline === undefined
      ? undefined
      : (NodeFS.readFileSync(values.baseline, "utf8")
          .trim()
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as EvalRow) as ReadonlyArray<EvalRow>);

  const lines = [`${selected.length} cases, ${samples} samples per case`, ""];
  lines.push("| model | case | correct | verdict | baseline |", "|---|---|---|---|---|");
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
