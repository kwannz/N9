#!/usr/bin/env node
// 职责：room-context 评测入口：按模型族各跑样本，用纯评分器写 results.ndjson 与 summary.md；--dry-run 只打印提示词。
// 边界：只在 evals/ 内运行；模型调用走 shared/messages.ts 与 CLIProxyAPI，上下文块来自被测源码。
// 核心不变量：密钥与端点按厂商配对后才发请求；同一用例过半样本失败才算失败；不把模型输出当代码执行。
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- 评测入口在 evals/ 内直接读写结果目录并向人打印提示词。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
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
import { gradeRoomReply } from "./grade.ts";
import type { RoomContextCase } from "./cases/types.ts";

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

const callGptModel = Effect.fn("roomContext.callGptModel")(function* (
  model: string,
  entry: RoomContextCase,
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
      instructions: entry.system,
      input: [{ role: "user", content: entry.user }],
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

const callModel = (model: string, entry: RoomContextCase) => {
  if (!isMessagesModel(model)) return callGptModel(model, entry);
  return callMessagesModel({
    model,
    body: {
      model,
      max_tokens: 1_024,
      system: entry.system,
      messages: [{ role: "user", content: entry.user }],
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
      "dry-run": { type: "boolean", default: false },
    },
  });
  const base = await import("./cases/room-context.ts");
  const rolling = await import("./cases/rolling-summary.ts");
  const cases = [...base.cases, ...rolling.rollingSummaryCases];
  const selected =
    values.case === undefined ? cases : cases.filter((entry) => values.case!.includes(entry.id));
  if (selected.length === 0) throw new Error("No cases selected.");
  if (values["dry-run"]) {
    for (const entry of selected) {
      console.log(
        JSON.stringify(
          {
            id: entry.id,
            source: entry.source,
            system: entry.system,
            user: entry.user,
            checks: entry.checks,
          },
          null,
          2,
        ),
      );
    }
    if (values.out !== undefined) {
      NodeFS.mkdirSync(values.out, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(values.out, "dry-run.json"),
        JSON.stringify(selected, null, 2),
      );
    }
    return;
  }
  if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--case <id>].");
  const outDirectory = values.out;
  NodeFS.mkdirSync(outDirectory, { recursive: true });
  const models = values.model ?? DEFAULT_MODELS;
  const samples = Math.max(1, Number(values.samples));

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
              problems: gradeRoomReply(answer.reply, entry.checks),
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
  const summary = [
    "# room-context",
    "",
    "| model | case | samples | failures | pass |",
    "| --- | --- | --- | --- | --- |",
    ...models.flatMap((model) =>
      selected.map((entry) => {
        const own = rows.filter((row) => row.model === model && row.case === entry.id);
        const failures = own.filter((row) => row.problems.length > 0).length;
        return `| ${model} | ${entry.id} | ${own.length} | ${failures} | ${passes(rows, model, entry.id) ? "yes" : "no"} |`;
      }),
    ),
    "",
    `Tokens: ${rows.reduce((sum, row) => sum + row.tokens, 0)}`,
    "",
  ].join("\n");
  NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), summary);
  console.log(summary);
};

await runCli();
