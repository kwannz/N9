#!/usr/bin/env node
// 职责：dynamic-workflow-authoring 评测入口：模型只凭作者指南写脚本，判分器在真实运行时里跑。
// 边界：只在 evals/ 内运行；模型调用经 shared/messages.ts，脚本执行经隔离的 QuickJS 运行时。
// 核心不变量：回复必须只是一个 JS 脚本；判分不读模型解释；语法错误与结构不符都判失败。

// oxlint-disable effecttsgo/node-builtin-import -- 评测入口在 evals/ 内直接读写结果目录。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Effect from "effect/Effect";

import { DYNAMIC_WORKFLOW_GUIDE } from "../../apps/server/src/mcp/toolkits/dynamicWorkflow/guide.ts";
import { callMessagesModel, isMessagesModel } from "../shared/messages.ts";
import { CASES, type AuthoringCase } from "./cases.ts";
import { extractScript, gradeAuthoringScript } from "./grading.ts";

export const DEFAULT_MODEL = "deepseek-flash";
export const PRICES: Readonly<Record<string, { input: number; output: number }>> = {
  "deepseek-flash": { input: 0.28, output: 0.42 },
  "deepseek-v4-pro": { input: 0.28, output: 0.42 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
};

interface Row {
  readonly model: string;
  readonly case: string;
  readonly sample: number;
  readonly pass: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly agentCalls: number;
  readonly phases: number;
  readonly tokens: number;
  readonly script?: string | undefined;
}

const SYSTEM_PROMPT = `${DYNAMIC_WORKFLOW_GUIDE}

---
You are writing one dynamic workflow for the task in the next message. Reply with a single
\`\`\`js code block containing the complete script, and nothing else.`;

const askModel = (model: string, testCase: AuthoringCase) =>
  callMessagesModel({
    model,
    body: {
      model,
      max_tokens: 4096,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: testCase.task }],
    },
  });

const tokenCount = (usage: {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null | undefined;
  cache_read_input_tokens?: number | null | undefined;
}) =>
  usage.input_tokens +
  usage.output_tokens +
  (usage.cache_creation_input_tokens ?? 0) +
  (usage.cache_read_input_tokens ?? 0);

const costOf = (model: string, input: number, output: number) => {
  const price = PRICES[model];
  return price === undefined ? 0 : (input * price.input + output * price.output) / 1_000_000;
};

const summarize = (rows: ReadonlyArray<Row>, models: ReadonlyArray<string>) =>
  models.map((model) => {
    const cases = [
      ...new Set(rows.filter((row) => row.model === model).map((row) => row.case)),
    ].map((caseId) => {
      const samples = rows.filter((row) => row.model === model && row.case === caseId);
      const passed = samples.filter((row) => row.pass).length;
      return {
        case: caseId,
        samples: samples.length,
        passed,
        passRate: samples.length === 0 ? 0 : passed / samples.length,
        failReasons: [...new Set(samples.flatMap((row) => row.reasons))],
      };
    });
    const samples = rows.filter((row) => row.model === model);
    const passed = samples.filter((row) => row.pass).length;
    const passRate = samples.length === 0 ? 0 : passed / samples.length;
    // 阈值与 evals/README 的“过半失败即失败”一致。
    const verdict = passRate >= 0.5 ? "pass" : "fail";
    return {
      model,
      cases,
      samples: samples.length,
      passed,
      passRate,
      verdict,
      tokens: samples.reduce((total, row) => total + row.tokens, 0),
    };
  });

const runCli = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      out: { type: "string" },
      model: { type: "string" },
      samples: { type: "string" },
      case: { type: "string", multiple: true },
    },
    allowPositionals: false,
  });
  const out = values.out;
  if (out === undefined) throw new Error("--out <dir> is required.");
  const model = values.model ?? DEFAULT_MODEL;
  if (!isMessagesModel(model)) {
    throw new Error(
      `Unsupported model "${model}". This eval uses the Messages API (DeepSeek or Claude).`,
    );
  }
  const samples = Number(values.samples ?? "3");
  if (!Number.isInteger(samples) || samples < 1)
    throw new Error("--samples must be a positive integer.");
  const selected = CASES.filter(
    (testCase) => values.case === undefined || values.case.includes(testCase.id),
  );
  if (selected.length === 0) throw new Error("--case named no known case.");

  let inputTokens = 0;
  let outputTokens = 0;
  const rows: Array<Row> = [];
  for (const testCase of selected) {
    for (let sample = 0; sample < samples; sample += 1) {
      const response = await Effect.runPromise(
        askModel(model, testCase).pipe(Effect.provide(FetchHttpClient.layer)),
      );
      inputTokens += response.usage.input_tokens;
      outputTokens += response.usage.output_tokens;
      const reply = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");
      const script = extractScript(reply);
      const grade =
        script === undefined
          ? {
              passed: false,
              reasons: ["Reply contained no JavaScript code block."],
              observation: {
                preflightOk: false,
                preflightReason: "no script",
                agentCallCount: 0,
                completed: false,
                resultStructureOk: false,
              },
              phases: 0,
            }
          : await gradeAuthoringScript(script, testCase);
      rows.push({
        model,
        case: testCase.id,
        sample,
        pass: grade.passed,
        reasons: grade.reasons,
        agentCalls: grade.observation.agentCallCount,
        phases: grade.phases,
        tokens: tokenCount(response.usage),
        script,
      });
      process.stdout.write(
        `${model} ${testCase.id} #${sample + 1}: ${grade.passed ? "pass" : "fail"}${
          grade.reasons.length === 0 ? "" : ` (${grade.reasons.join("; ")})`
        }\n`,
      );
    }
  }

  const summary = summarize(rows, [model]);
  NodeFS.mkdirSync(out, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(out, "results.ndjson"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(out, "summary.json"),
    `${JSON.stringify(
      {
        eval: "dynamic-workflow-authoring",
        model,
        summary,
        usage: {
          inputTokens,
          outputTokens,
          costUsd: costOf(model, inputTokens, outputTokens),
        },
      },
      null,
      2,
    )}\n`,
  );
  const lines = ["# Dynamic workflow authoring", "", `Model: ${model}`, ""];
  for (const result of summary) {
    lines.push(
      `Verdict: **${result.verdict}** (${result.passed}/${result.samples} samples passed).`,
      "",
    );
    for (const testCase of result.cases) {
      lines.push(
        `- ${testCase.case}: ${testCase.passed}/${testCase.samples} passed (${(testCase.passRate * 100).toFixed(0)}%)`,
      );
      for (const reason of testCase.failReasons) lines.push(`  - ${reason}`);
    }
    lines.push(
      "",
      `Tokens: ${result.tokens}; estimated cost: $${costOf(model, inputTokens, outputTokens).toFixed(4)}`,
      "",
    );
  }
  NodeFS.writeFileSync(NodePath.join(out, "summary.md"), `${lines.join("\n")}\n`);
  process.stdout.write(`Wrote ${rows.length} rows to ${out}\n`);
};

await runCli();
