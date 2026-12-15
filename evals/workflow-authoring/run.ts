#!/usr/bin/env node
// An eval script, not server code: it reads and writes files directly.
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Cause from "effect/Cause";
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
  resolveMessagesTarget,
} from "../shared/messages.ts";
import { proxyConfig } from "../shared/proxy.ts";
import { cases } from "./cases.ts";
import { type Case, grade } from "./grade.ts";

const Row = Schema.Struct({
  model: Schema.String,
  case: Schema.String,
  sample: Schema.Number,
  problems: Schema.Array(Schema.String),
  tokens: Schema.Number,
});
const encodeRow = Schema.encodeSync(Schema.fromJsonString(Row));
const decodeRow = Schema.decodeUnknownSync(Schema.fromJsonString(Row));
const decodeResponse = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      output: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
      usage: Schema.optional(Schema.Struct({ total_tokens: Schema.optional(Schema.Number) })),
    }),
  ),
);

const isTextBlock = (block: { readonly type: string; readonly text?: string | undefined }) =>
  block.type === "text" && typeof block.text === "string";

export const callWorkflowAuthoringModel = Effect.fn("evaluateWorkflowAuthoring.callModel")(
  function* (options: {
    readonly model: string;
    readonly instructions: string;
    readonly task: string;
    readonly reasoning: string;
  }) {
    if (isMessagesModel(options.model)) {
      const response = yield* callMessagesModel({
        model: options.model,
        body: {
          model: options.model,
          max_tokens: 16_000,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: options.reasoning },
          system: options.instructions,
          messages: [{ role: "user", content: options.task }],
        },
      });
      const reply = response.content
        .filter(isTextBlock)
        .map((block) => block.text ?? "")
        .join("");
      const tokens =
        response.usage.input_tokens +
        response.usage.output_tokens +
        (response.usage.cache_creation_input_tokens ?? 0) +
        (response.usage.cache_read_input_tokens ?? 0);
      return { reply, tokens };
    }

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
        model: options.model,
        instructions: options.instructions,
        input: [{ role: "user", content: options.task }],
        reasoning: { effort: options.reasoning },
        store: false,
      }),
      Effect.flatMap(client.execute),
    );
    const body = yield* response.text;
    if (response.status !== 200) {
      const safeBody = redactEvalSecrets(body, Object.values(proxy.headers));
      return yield* Effect.die(new Error(`Model API ${response.status}: ${safeBody}`));
    }
    const decoded = decodeResponse(body);
    const reply = decoded.output
      .filter((item) => item.type === "message")
      .flatMap((item) => (item.content as Array<{ text?: string }>).map((part) => part.text ?? ""))
      .join("");
    return {
      reply,
      tokens: decoded.usage?.total_tokens ?? 0,
    };
  },
);

const extractCodeFence = (reply: string): string => {
  const fence = "```";
  const start = reply.indexOf(fence);
  if (start === -1) return reply;
  const firstNewline = reply.indexOf("\n", start + fence.length);
  if (firstNewline === -1) return reply;
  const end = reply.indexOf(fence, firstNewline + 1);
  if (end === -1) return reply;
  return reply.slice(firstNewline + 1, end);
};

/** Half or more of a case's samples failing is the case failing. */
const passes = (rows: ReadonlyArray<typeof Row.Type>, model: string, id: string) => {
  const own = rows.filter((row) => row.model === model && row.case === id);
  return own.length > 0 && own.filter((row) => row.problems.length > 0).length < own.length / 2;
};

const runCli = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      out: { type: "string" },
      model: { type: "string", multiple: true },
      skill: { type: "string" },
      case: { type: "string", multiple: true },
      samples: { type: "string", default: "3" },
      reasoning: { type: "string", default: "low" },
      baseline: { type: "string" },
    },
  });
  if (!values.out) throw new Error("Use --out <directory> [--model <id>] [--skill <file>].");
  const outDirectory = values.out;
  const models = values.model ?? ["gpt-6.1-terra", "gpt-6-luna"];
  const skillFile =
    values.skill ?? NodePath.resolve(import.meta.dirname, "../../skills/t4-workflows/SKILL.md");
  // An agent is given the skill's body; the front matter only decides when it loads.
  const skill = NodeFS.readFileSync(skillFile, "utf8")
    .replace(/^---\n[\s\S]*?\n---\n/, "")
    .trim();
  const selected = values.case ? cases.filter((entry) => values.case!.includes(entry.id)) : cases;

  const instructions = [
    "You write workflow definitions files for N9. This is everything you know about them:",
    "",
    "<skill>",
    skill,
    "</skill>",
    "",
    "Reply with the complete definitions file in one ```ts code block and nothing else.",
  ].join("\n");

  const sample = Effect.fn("evaluateWorkflowAuthoring.sample")(function* (
    entry: Case,
    model: string,
    index: number,
  ) {
    const { reply, tokens } = yield* callWorkflowAuthoringModel({
      model,
      instructions,
      task: entry.task,
      reasoning: values.reasoning,
    });
    const code = extractCodeFence(reply);
    const file = NodePath.join(outDirectory, `${entry.id}.${model}.${index}.ts`);
    NodeFS.writeFileSync(file, code);
    const problems = yield* Effect.promise(() => grade(file, entry));
    return {
      model,
      case: entry.id,
      sample: index,
      problems,
      tokens,
    };
  });

  // Read before the run: the baseline may be the results file this run overwrites.
  const baseline = values.baseline
    ? NodeFS.readFileSync(values.baseline, "utf8")
        .trim()
        .split("\n")
        .map((line) => decodeRow(line))
    : undefined;
  NodeFS.mkdirSync(outDirectory, { recursive: true });
  const summary = await Effect.runPromise(
    Effect.gen(function* () {
      for (const model of models) {
        if (isMessagesModel(model)) {
          yield* resolveMessagesTarget(model);
        } else {
          yield* Effect.sync(() => proxyConfig());
        }
      }
      const envSecrets = yield* readConfiguredEvalSecrets;
      const proxySecrets = models.some((m) => !isMessagesModel(m))
        ? Object.values(proxyConfig().headers)
        : [];
      const allSecrets = [...envSecrets, ...proxySecrets];
      const count = Number(values.samples);
      const rows = yield* Effect.forEach(
        models.flatMap((model) =>
          selected.flatMap((entry) =>
            Array.from({ length: count }, (_, index) => ({ model, entry, index })),
          ),
        ),
        ({ model, entry, index }) =>
          sample(entry, model, index).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed({
                model,
                case: entry.id,
                sample: index,
                problems: [
                  `The sample did not run: ${redactEvalSecrets(Cause.pretty(cause), allSecrets)}`,
                ],
                tokens: 0,
              }),
            ),
          ),
        // The grader starts an engine per scenario; a few at a time keeps their timings honest.
        { concurrency: 3 },
      );
      NodeFS.writeFileSync(
        NodePath.join(outDirectory, "results.ndjson"),
        rows.map((row) => encodeRow(row)).join("\n") + "\n",
      );
      const words = skill.split(/\s+/).length;
      const lines = [`skill ${skillFile}, ${words} words, ${count} samples per case`, ""];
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
      const tokens = rows.reduce((sum, row) => sum + row.tokens, 0);
      lines.push("", `${tokens} tokens`, "", "## Problems", "");
      for (const row of rows) {
        for (const problem of row.problems) {
          lines.push(`- ${row.model} ${row.case} #${row.sample}: ${problem}`);
        }
      }
      const report = lines.join("\n") + "\n";
      NodeFS.writeFileSync(NodePath.join(outDirectory, "summary.md"), report);
      return report;
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  process.stdout.write(summary);
};

if (import.meta.main) {
  await runCli();
}
