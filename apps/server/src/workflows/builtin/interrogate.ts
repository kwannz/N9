// 职责：内置 interrogate workflow：复述意图、多个评审者独立击破、验证者重跑命令、按根因合并。
// 边界：只依赖 workflow/agent 原语与 process 的 Verdict 词表；服务端从不直接执行提交的命令。
// 核心不变量：无 command 的发现丢弃；重跑未复现的计入 Dropped；没有评审者完成或存在验证
// 缺口时 INCONCLUSIVE；只有单一厂商时照常按存活发现裁决并标注（D17）。

import { ProviderOptionSelection, RuntimeMode } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { agent } from "../api.ts";
import {
  NO_CROSS_VENDOR_DIVERSITY,
  UNKNOWN_VENDOR,
  type InterrogationCheck,
} from "../process/gates.ts";
import { Verdict } from "../process/phase.ts";
import { type InRun, workflow } from "../workflow.ts";

/** 模型自身的选项（如 Ultracode 开关）；评审线程沿用父线程的画像时随模型启动参数带上。 */
const ModelRef = Schema.Struct({
  vendor: Schema.NonEmptyString,
  instanceId: Schema.NonEmptyString,
  model: Schema.NonEmptyString,
  options: Schema.optional(Schema.Array(ProviderOptionSelection)),
});
export type ModelRef = typeof ModelRef.Type;

const IntentReport = Schema.Struct({ intent: Schema.NonEmptyString });

/** 评审者的一条发现；command 缺失时整条丢弃，所以 schema 允许缺。 */
export const Finding = Schema.Struct({
  title: Schema.NonEmptyString,
  command: Schema.optional(Schema.String),
  output: Schema.optional(Schema.String),
  expected: Schema.optional(Schema.String),
  rootCause: Schema.optional(Schema.String),
});
export type Finding = typeof Finding.Type;

export const ReviewerReport = Schema.Struct({ findings: Schema.Array(Finding) });
export type ReviewerReport = typeof ReviewerReport.Type;

export const VerifierReport = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      command: Schema.String,
      /** 重跑的输出是否显示了坏行为并破坏意图；false 或缺失都算未复现。 */
      reproduced: Schema.Boolean,
      detail: Schema.optional(Schema.String),
    }),
  ),
});
export type VerifierReport = typeof VerifierReport.Type;

export const DroppedFinding = Schema.Struct({
  title: Schema.String,
  command: Schema.optional(Schema.String),
  reason: Schema.String,
});
export type DroppedFinding = typeof DroppedFinding.Type;

export const InterrogationResult = Schema.Struct({
  intent: Schema.String,
  findings: Schema.Array(Finding),
  dropped: Schema.Array(DroppedFinding),
  reviewers: Schema.Struct({
    completed: Schema.Number,
    vendors: Schema.Array(Schema.String),
  }),
  verdict: Verdict,
  note: Schema.optional(Schema.String),
});
export type InterrogationResult = typeof InterrogationResult.Type;

const InterrogatePayload = Schema.Struct({
  /** 要击破的目标；评审者据此复述意图。 */
  goal: Schema.NonEmptyString,
  project: Schema.NonEmptyString,
  /** 改动所在的分支或提交；每个评审者拿到自己的 worktree。 */
  baseRef: Schema.NonEmptyString,
  reviewers: Schema.Array(ModelRef).check(Schema.isMinLength(1)),
  /** 调用方的运行模式上限，所有评审与验证回合都不高于它。 */
  runtimeMode: RuntimeMode,
  verifier: Schema.optional(ModelRef),
});
export type InterrogatePayload = typeof InterrogatePayload.Type;

/** 沿用 pstack interrogate 原文：每条发现必须由一次针对真实代码的运行证明。 */
export const REVIEW_INSTRUCTION = [
  "Break this change.",
  "Every finding must be proved by a run against the real code: a failing test, a reproduction script, or command output that shows the bad behavior.",
  "Do not report what you have not run.",
  "Do not report style, naming, or structure.",
  "No finding is a valid result.",
].join("\n");

export const intentBrief = (goal: string): string =>
  [
    "Restate in one sentence the intent of the change under review. Do not judge it.",
    `Goal:\n${goal}`,
    'Return JSON: { "intent": "<one sentence>" }.',
  ].join("\n\n");

export const reviewerBrief = (intent: string, baseRef: string): string =>
  [
    REVIEW_INSTRUCTION,
    `Intent of the change: ${intent}`,
    `The change is checked out from ${baseRef} in your worktree. Read the code there and run what you need.`,
    'Submit findings as JSON: { "findings": [{ "title", "command", "output", "expected", "rootCause"? }] }. ' +
      "A finding without a command is discarded.",
  ].join("\n\n");

export const verifierBrief = (intent: string, findings: ReadonlyArray<Finding>): string =>
  [
    "You are the verifier for one adversarial review. Re-run each command in this checkout.",
    "Keep a finding only when the output shows the bad behavior and that behavior breaks the intent.",
    `Intent: ${intent}`,
    "Findings:",
    ...findings.map(
      (finding, index) =>
        `${index + 1}. ${finding.title}\n   command: ${finding.command}\n   output: ${finding.output ?? ""}\n   expected: ${finding.expected ?? ""}`,
    ),
    'Return JSON: { "results": [{ "command", "reproduced", "detail"? }] }. ' +
      "A command you could not run, or whose output does not show the bad behavior, is not reproduced.",
  ].join("\n\n");

const hasCommand = (finding: Finding): finding is Finding & { command: string } =>
  typeof finding.command === "string" && finding.command.trim() !== "";

const commandOf = (finding: Finding & { command: string }): string => finding.command.trim();

/** 任何文字的字母与数字都保留；空白与标点归一化，中文标题不会被抹成空串。 */
const normalizeKey = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * 同根因的发现只留第一条。没有根因时用归一化标题代替，但标题是通用的
 * （如两条不同的 "Missing input validation"），所以还要求命令相同才视为重复；
 * 否则两条已复现的不同缺陷会被静默并成一条。
 */
export const rootCauseKey = (finding: Finding & { readonly command: string }): string => {
  const rootCause = normalizeKey(finding.rootCause ?? "");
  if (rootCause !== "") return rootCause;
  const title = normalizeKey(finding.title);
  return title === "" ? "" : `${title}|${finding.command.trim()}`;
};

/** 无 command 的发现直接丢弃；可运行的发现留下。 */
const partitionRunnable = (
  reports: ReadonlyArray<ReviewerReport | undefined>,
): {
  readonly runnable: ReadonlyArray<Finding & { command: string }>;
  readonly dropped: ReadonlyArray<DroppedFinding>;
} => {
  const runnable: Array<Finding & { command: string }> = [];
  const dropped: Array<DroppedFinding> = [];
  for (const report of reports) {
    for (const finding of report?.findings ?? []) {
      if (hasCommand(finding)) {
        runnable.push(finding);
      } else {
        dropped.push({
          title: finding.title,
          ...(finding.command === undefined ? {} : { command: finding.command }),
          reason: "The finding had no command.",
        });
      }
    }
  }
  return { runnable, dropped };
};

/**
 * 只有验证者明确复现的命令留下；没有结果的命令按缺口丢弃。
 * `missing` 列出验证者报告里没有结果条目的命令：空报告或部分报告都不是「未复现」，
 * 而是没验证过，调用方必须把这一轮判成缺口。
 */
const retainReproduced = (
  findings: ReadonlyArray<Finding & { command: string }>,
  report: VerifierReport | undefined,
): {
  readonly kept: ReadonlyArray<Finding & { command: string }>;
  readonly dropped: ReadonlyArray<DroppedFinding>;
  readonly missing: ReadonlyArray<string>;
} => {
  const results = new Map(
    (report?.results ?? []).map((result) => [result.command.trim(), result] as const),
  );
  const reproduced = new Set(
    [...results.values()]
      .filter((result) => result.reproduced)
      .map((result) => result.command.trim()),
  );
  const missing = new Set<string>();
  const kept: Array<Finding & { command: string }> = [];
  const dropped: Array<DroppedFinding> = [];
  for (const finding of findings) {
    const command = commandOf(finding);
    const result = results.get(command);
    if (result === undefined) {
      missing.add(command);
      dropped.push({
        title: finding.title,
        command: finding.command,
        reason: "The verifier did not report a result for the command.",
      });
      continue;
    }
    if (reproduced.has(command)) {
      kept.push(finding);
    } else {
      dropped.push({
        title: finding.title,
        command: finding.command,
        reason: "The verifier did not reproduce the finding.",
      });
    }
  }
  return { kept, dropped, missing: [...missing] };
};

const mergeByRootCause = (
  findings: ReadonlyArray<Finding & { command: string }>,
): ReadonlyArray<Finding & { command: string }> => {
  const seen = new Set<string>();
  const merged: Array<Finding & { command: string }> = [];
  for (const finding of findings) {
    const key = rootCauseKey(finding);
    if (key !== "" && seen.has(key)) continue;
    if (key !== "") seen.add(key);
    merged.push(finding);
  }
  return merged;
};

const vendorsOf = (reviewers: ReadonlyArray<ModelRef>): ReadonlyArray<string> => {
  const vendors = new Set<string>();
  for (const reviewer of reviewers) {
    const vendor = reviewer.vendor.trim().toLowerCase();
    // 端点与模型都认不出时厂商是 unknown；它不能凑出“跨厂商”多样性。
    if (vendor !== "" && vendor !== UNKNOWN_VENDOR) vendors.add(vendor);
  }
  return [...vendors].sort();
};

export interface ReviewInput {
  readonly reviewer: ModelRef;
  readonly index: number;
  readonly intent: string;
}

export interface VerifyInput {
  readonly intent: string;
  readonly findings: ReadonlyArray<Finding>;
  readonly model: ModelRef;
}

/** 假的代理实现可以替换这组函数；workflow 主体只依赖它。 */
export interface InterrogateExecutor<R = never> {
  readonly restate: (goal: string) => Effect.Effect<string | undefined, never, R>;
  readonly review: (input: ReviewInput) => Effect.Effect<ReviewerReport | undefined, never, R>;
  readonly verify: (input: VerifyInput) => Effect.Effect<VerifierReport | undefined, never, R>;
}

/** 评审者与验证者的启动参数；验证者绝不高于 payload 的运行模式上限。 */
export const reviewerOptions = (
  payload: InterrogatePayload,
  reviewer: ModelRef,
  intent: string,
) => ({
  project: payload.project,
  workspace: { type: "worktree" as const, baseRef: payload.baseRef },
  runtimeMode: payload.runtimeMode,
  model: {
    instanceId: reviewer.instanceId,
    model: reviewer.model,
    ...(reviewer.options === undefined ? {} : { options: reviewer.options }),
  },
  brief: reviewerBrief(intent, payload.baseRef),
  returns: ReviewerReport,
});

export const verifierOptions = (
  payload: InterrogatePayload,
  model: ModelRef,
  intent: string,
  findings: ReadonlyArray<Finding>,
) => ({
  project: payload.project,
  // 验证者必须重跑评审者看到的那份代码，而不是项目当前的检出。
  workspace: { type: "worktree" as const, baseRef: payload.baseRef },
  runtimeMode: payload.runtimeMode,
  model: {
    instanceId: model.instanceId,
    model: model.model,
    ...(model.options === undefined ? {} : { options: model.options }),
  },
  brief: verifierBrief(intent, findings),
  returns: VerifierReport,
});

const realExecutor = (payload: InterrogatePayload): InterrogateExecutor<InRun> => {
  const verifier = payload.verifier ?? payload.reviewers[0];
  return {
    restate: (goal) =>
      agent
        .try("intent", {
          project: payload.project,
          runtimeMode: payload.runtimeMode,
          ...(verifier === undefined
            ? {}
            : { model: { instanceId: verifier.instanceId, model: verifier.model } }),
          brief: intentBrief(goal),
          returns: IntentReport,
        })
        .pipe(
          Effect.map((result) => (result.outcome === "done" ? result.value.intent : undefined)),
        ),
    review: (input) =>
      agent
        .try(`review/${input.index}`, reviewerOptions(payload, input.reviewer, input.intent))
        .pipe(Effect.map((result) => (result.outcome === "done" ? result.value : undefined))),
    verify: (input) =>
      verifier === undefined
        ? Effect.undefined
        : agent
            .try("verify", verifierOptions(payload, verifier, input.intent, input.findings))
            .pipe(Effect.map((result) => (result.outcome === "done" ? result.value : undefined))),
  };
};

/** 跑一轮对抗评审；评审者与验证者都是注入的执行者，测试用假实现。 */
export const runInterrogate = Effect.fn("interrogate.run")(function* <R>(
  payload: InterrogatePayload,
  executor: InterrogateExecutor<R>,
) {
  const restated = yield* executor.restate(payload.goal);
  const intent = restated === undefined || restated.trim() === "" ? payload.goal : restated.trim();
  const reports = yield* Effect.forEach(
    payload.reviewers,
    (reviewer, index) => executor.review({ reviewer, index, intent }),
    { concurrency: 4 },
  );
  const completed = payload.reviewers.filter((_, index) => reports[index] !== undefined);
  const runnable = partitionRunnable(reports);
  const verifier = payload.verifier ?? payload.reviewers[0];
  const verified =
    runnable.runnable.length === 0 || verifier === undefined
      ? undefined
      : yield* executor.verify({ intent, findings: runnable.runnable, model: verifier });
  const survived: {
    readonly kept: ReadonlyArray<Finding & { command: string }>;
    readonly dropped: ReadonlyArray<DroppedFinding>;
    readonly missing: ReadonlyArray<string>;
  } =
    verified === undefined
      ? {
          kept: [],
          dropped: runnable.runnable.map((finding) => ({
            title: finding.title,
            command: finding.command,
            reason: "No verifier was available to reproduce the finding.",
          })),
          missing: runnable.runnable.map(commandOf),
        }
      : retainReproduced(runnable.runnable, verified);
  const findings = mergeByRootCause(survived.kept);
  const dropped = [...runnable.dropped, ...survived.dropped];
  const vendors = vendorsOf(completed);
  // 验证者没跑成、报告为空或漏掉某条命令时，发现是未验证的缺口，不是「未复现」；缺口不能变成通过。
  const verificationGap =
    runnable.runnable.length > 0 && (verified === undefined || survived.missing.length > 0);
  // 席位要求由调用方的门禁（gate.reviewers）与 payload 决定：一轮至少要有评审者完成，
  // 但不在这里硬编码两席，否则单评审者的合法调用永远到不了裁决（D17 的单厂商默认）。
  const verdict: Verdict =
    completed.length === 0 || verificationGap
      ? "INCONCLUSIVE"
      : findings.length > 0
        ? "NOT VERIFIED"
        : "VERIFIED";
  // D17 默认值：单厂商照常按存活发现裁决，只标注未建立跨厂商多样性；验证缺口仍判 INCONCLUSIVE。
  const note = verificationGap
    ? verified === undefined
      ? "The verifier did not report, so the findings are unverified."
      : `The verifier left ${survived.missing.length} command${survived.missing.length === 1 ? "" : "s"} unanswered, so the findings are unverified.`
    : vendors.length < 2
      ? NO_CROSS_VENDOR_DIVERSITY
      : undefined;
  return {
    intent,
    findings,
    dropped,
    reviewers: { completed: completed.length, vendors },
    verdict,
    ...(note === undefined ? {} : { note }),
  } satisfies InterrogationResult;
});

/**
 * 给流程门禁的汇总。裁决与缺口说明必须一起带上：门禁不能只看发现数，
 * 否则 INCONCLUSIVE 的轮次会被当成干净通过。存活发现摘要供纠正指令点名。
 */
export const interrogationCheck = (result: InterrogationResult): InterrogationCheck => ({
  reviewers: result.reviewers.completed,
  vendors: result.reviewers.vendors,
  findings: result.findings.length,
  verdict: result.verdict,
  ...(result.note === undefined ? {} : { note: result.note }),
  ...(result.findings.length === 0
    ? {}
    : {
        surviving: result.findings.map(
          (finding) =>
            `${finding.title}${finding.command === undefined ? "" : ` (${finding.command})`}`,
        ),
      }),
});

export const interrogate = workflow(
  "interrogate",
  {
    version: 1,
    payload: InterrogatePayload,
    returns: InterrogationResult,
  },
  (payload) => runInterrogate(payload, realExecutor(payload)),
);
