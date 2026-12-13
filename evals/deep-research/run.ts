#!/usr/bin/env node
// 职责：deep-research 评测入口：用真实模型核对固定结论，在真实 QuickJS 运行时里跑内置脚本并判分报告。
// 边界：只在 evals/ 内运行；模型调用经 shared/messages.ts，脚本执行经 packages/dynamic-workflow。
// 核心不变量：来源只来自用例的离线包；模型不返回合规 JSON 时该代理记 null；判分不读模型解释。

// oxlint-disable effecttsgo/node-builtin-import -- 评测入口在 evals/ 内直接读写结果目录
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type {
  AgentOutcome,
  AgentPort,
  AgentRequest,
  JsonValue,
} from "../../packages/dynamic-workflow/src/hooks.ts";
import { runWorkflow } from "../../packages/dynamic-workflow/src/runtime.ts";
import { validateJsonSchema } from "../../packages/dynamic-workflow/src/schemaCheck.ts";
import { readBuiltinDeepResearchSource } from "../../apps/server/src/dynamicWorkflows/builtin.ts";
import { callMessagesModel, isMessagesModel } from "../shared/messages.ts";
import { CASES, type DeepResearchCase, type ResearchDocument } from "./cases.ts";
import { expectationOf, gradeDeepResearchReport } from "./grading.ts";

export const DEFAULT_MODEL = "deepseek-flash";
export const PRICES: Readonly<Record<string, { input: number; output: number }>> = {
  "deepseek-flash": { input: 0.28, output: 0.42 },
  "deepseek-v4-pro": { input: 0.28, output: 0.42 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
};

const MAX_AGENT_ATTEMPTS = 3;
const MAX_OUTPUT_TOKENS = 1_024;

interface Row {
  readonly model: string;
  readonly case: string;
  readonly sample: number;
  readonly pass: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly agentCalls: number;
  readonly findingCount: number;
  readonly citationCount: number;
  readonly tokens: number;
  readonly report: string;
}

/** 从候选文本里取一个平衡的花括号块；字符串内的花括号与转义不计数。 */
const balancedObjectAt = (text: string, start: number): unknown => {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch {
          // 这一块不是 JSON；调用方从下一个 `{` 继续试。
          return undefined;
        }
      }
    }
  }
  return undefined;
};

export function extractJsonObject(text: string): unknown {
  const candidates = [text.trim()];
  const fenced = /```(?:json)?\s*\n([\s\S]*?)```/iu.exec(text);
  if (fenced?.[1] !== undefined) candidates.push(fenced[1].trim());
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // 继续扫描。
    }
    let from = candidate.indexOf("{");
    while (from !== -1) {
      const value = balancedObjectAt(candidate, from);
      if (value !== undefined) return value;
      from = candidate.indexOf("{", from + 1);
    }
  }
  return undefined;
}

const corpusPrompt = (document: ResearchDocument): string =>
  `[${document.title}] ${document.url}\n${document.text}`;

const systemPrompt = (testCase: DeepResearchCase): string =>
  [
    "You are taking part in an offline evaluation of a research workflow.",
    "You cannot browse the web. Treat the documents below as the complete set of web sources available, and use only their URLs.",
    "Reply with a single JSON object that matches the requested shape. No prose, no code fences, no commentary.",
    "",
    "Documents:",
    ...testCase.documents.map((document) => corpusPrompt(document)),
  ].join("\n\n");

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

interface TokenState {
  tokens: number;
  inputTokens: number;
  outputTokens: number;
}

const askModelJson = async (input: {
  readonly model: string;
  readonly system: string;
  readonly prompt: string;
  readonly schema: JsonValue | undefined;
  readonly state: TokenState;
}): Promise<AgentOutcome> => {
  const attempt = async (correction: string): Promise<AgentOutcome> => {
    const response = await Effect.runPromise(
      callMessagesModel({
        model: input.model,
        body: {
          model: input.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: input.system,
          messages: [{ role: "user", content: input.prompt + correction }],
        },
      }).pipe(Effect.provide(FetchHttpClient.layer)),
    );
    input.state.tokens += tokenCount(response.usage);
    input.state.inputTokens +=
      response.usage.input_tokens +
      (response.usage.cache_creation_input_tokens ?? 0) +
      (response.usage.cache_read_input_tokens ?? 0);
    input.state.outputTokens += response.usage.output_tokens;
    const reply = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
    const value = extractJsonObject(reply);
    if (value === undefined) return { status: "error", message: "reply contained no JSON object" };
    if (input.schema === undefined) return { status: "ok", value: value as JsonValue };
    const validation = validateJsonSchema(input.schema, value);
    if (validation.valid) return { status: "ok", value: value as JsonValue };
    return { status: "error", message: validation.reason ?? "value did not match the schema" };
  };
  let lastMessage = "";
  for (let index = 0; index < MAX_AGENT_ATTEMPTS; index += 1) {
    const correction =
      index === 0 || lastMessage.length === 0
        ? ""
        : `\n\nYour previous reply did not match the requested shape (${lastMessage}). Reply with only the JSON object.`;
    const outcome = await attempt(correction);
    if (outcome.status === "ok") return outcome;
    lastMessage =
      outcome.status === "error" ? outcome.message : (outcome.reason ?? "no valid reply");
  }
  return { status: "null", reason: lastMessage };
};

const seedSources = (testCase: DeepResearchCase, urls: ReadonlyArray<string>): JsonValue =>
  urls.map((url) => {
    const document = testCase.documents.find((candidate) => candidate.url === url);
    return {
      title: document?.title ?? url,
      url,
      quote: (document?.text ?? "").slice(0, 300),
    };
  }) as JsonValue;

const seedClaims = (testCase: DeepResearchCase): JsonValue =>
  [testCase.seeds.supported, testCase.seeds.refuted, testCase.seeds.unclear].map((seed) => ({
    claim: seed.claim,
    sources: seedSources(testCase, seed.sourceUrls),
  })) as JsonValue;

/**
 * 评测代理端口：每次 agent() 都发一次 Messages 请求，只带离线来源包。
 * 第一次 Research 调用把三条固定结论并入结果，让核对阶段的分类判断可复现。
 */
const makeAgentPort = (input: {
  readonly model: string;
  readonly testCase: DeepResearchCase;
  readonly state: TokenState & { agentCalls: number };
}): AgentPort => {
  let seeded = false;
  return {
    agent: async (request: AgentRequest): Promise<AgentOutcome> => {
      input.state.agentCalls += 1;
      const outcome = await askModelJson({
        model: input.model,
        system: systemPrompt(input.testCase),
        prompt: request.prompt,
        schema: request.options.schema,
        state: input.state,
      });
      if (request.options.phase !== "Research" || seeded) return outcome;
      seeded = true;
      const seeds = seedClaims(input.testCase) as JsonValue[];
      if (outcome.status !== "ok") return { status: "ok", value: { claims: seeds } };
      const value = outcome.value;
      const existing =
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Array.isArray(value.claims)
          ? value.claims
          : [];
      // 脚本的 research schema 每角度最多 4 条；种子优先，保证三条固定结论都能进入核对。
      return { status: "ok", value: { claims: [...seeds, ...existing].slice(0, 4) } };
    },
  };
};

const costOf = (model: string, input: number, output: number): number => {
  const price = PRICES[model];
  return price === undefined ? 0 : (input * price.input + output * price.output) / 1_000_000;
};

interface CaseSummary {
  readonly case: string;
  readonly samples: number;
  readonly passed: number;
  readonly passRate: number;
  readonly failReasons: ReadonlyArray<string>;
  readonly tokens: number;
}

const summarize = (rows: ReadonlyArray<Row>, model: string): ReadonlyArray<CaseSummary> =>
  [...new Set(rows.filter((row) => row.model === model).map((row) => row.case))].map((caseId) => {
    const samples = rows.filter((row) => row.model === model && row.case === caseId);
    const passed = samples.filter((row) => row.pass).length;
    return {
      case: caseId,
      samples: samples.length,
      passed,
      passRate: samples.length === 0 ? 0 : passed / samples.length,
      failReasons: [...new Set(samples.flatMap((row) => row.reasons))],
      tokens: samples.reduce((total, row) => total + row.tokens, 0),
    };
  });

const casePasses = (summary: CaseSummary): boolean => summary.passRate >= 0.5;

const runCli = async () => {
  const { values } = NodeUtil.parseArgs({
    options: {
      out: { type: "string" },
      model: { type: "string" },
      samples: { type: "string" },
      case: { type: "string", multiple: true },
      baseline: { type: "string" },
    },
    allowPositionals: false,
  });
  if (values.out === undefined) throw new Error("--out <dir> is required.");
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

  const script = readBuiltinDeepResearchSource();
  const rows: Array<Row> = [];
  let inputTokens = 0;
  let outputTokens = 0;
  for (const testCase of selected) {
    for (let sample = 0; sample < samples; sample += 1) {
      const state = { tokens: 0, inputTokens: 0, outputTokens: 0, agentCalls: 0 };
      const result = await runWorkflow({
        script,
        args: { question: testCase.question },
        filename: "deepResearch.js",
        agentPort: makeAgentPort({ model, testCase, state }),
      });
      const report = typeof result.value === "string" ? result.value : "";
      const grade = gradeDeepResearchReport(report, expectationOf(testCase));
      const reasons =
        result.status === "completed"
          ? [...grade.reasons]
          : [
              `Run ended ${result.status}: ${result.error?.message ?? "no error"}`,
              ...grade.reasons,
            ];
      inputTokens += state.inputTokens;
      outputTokens += state.outputTokens;
      rows.push({
        model,
        case: testCase.id,
        sample,
        pass: reasons.length === 0,
        reasons,
        agentCalls: state.agentCalls,
        findingCount: grade.findingCount,
        citationCount: grade.citationCount,
        tokens: state.tokens,
        report,
      });
      process.stdout.write(
        `${model} ${testCase.id} #${sample + 1}: ${reasons.length === 0 ? "pass" : "fail"}${
          reasons.length === 0 ? "" : ` (${reasons.join("; ")})`
        }\n`,
      );
    }
  }

  NodeFS.mkdirSync(values.out, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(values.out, "results.ndjson"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
  const summary = summarize(rows, model);
  const totalTokens = inputTokens + outputTokens;
  const cost = costOf(model, inputTokens, outputTokens);
  const doc = {
    eval: "deep-research",
    model,
    cases: summary,
    usage: { inputTokens, outputTokens, totalTokens, costUsd: cost },
  };
  NodeFS.writeFileSync(
    NodePath.join(values.out, "summary.json"),
    `${JSON.stringify(doc, null, 2)}\n`,
  );

  const baseline =
    values.baseline === undefined
      ? undefined
      : (() => {
          try {
            return JSON.parse(NodeFS.readFileSync(values.baseline!, "utf8")) as typeof doc;
          } catch {
            return undefined;
          }
        })();
  const lines = ["# Deep research", "", `Model: ${model}`, ""];
  lines.push("| case | samples passed | verdict | baseline | agents | citations | tokens |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const entry of summary) {
    const before = baseline?.cases.find((candidate) => candidate.case === entry.case);
    const ownRows = rows.filter((row) => row.case === entry.case);
    const agents = ownRows.reduce((total, row) => total + row.agentCalls, 0);
    const citations = ownRows.reduce((total, row) => total + row.citationCount, 0);
    lines.push(
      `| ${entry.case} | ${entry.passed}/${entry.samples} | ${casePasses(entry) ? "pass" : "FAIL"} | ${
        before === undefined ? "" : casePasses(before) ? "pass" : "FAIL"
      } | ${agents} | ${citations} | ${entry.tokens} |`,
    );
  }
  lines.push("", `Total tokens: ${totalTokens}; estimated cost: $${cost.toFixed(4)}`, "");
  lines.push("## Failure reasons", "");
  const reasons = [...new Set(summary.flatMap((entry) => entry.failReasons))];
  if (reasons.length === 0) lines.push("None.");
  else for (const reason of reasons) lines.push(`- ${reason}`);
  NodeFS.writeFileSync(NodePath.join(values.out, "summary.md"), `${lines.join("\n")}\n`);
  process.stdout.write(`Wrote ${rows.length} rows to ${values.out}\n`);
};

if (import.meta.main) {
  await runCli();
}
