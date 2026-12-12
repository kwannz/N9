// 职责：把阶段提交与外部核查结果判成逐门禁的 Verdict，并给出可直接展示的说明。
// 边界：纯逻辑，不执行命令、不读文件；核查结果由验证者代理或调用方经 GateChecks 注入。
// 核心不变量：缺失证据与 INCONCLUSIVE 绝不判 VERIFIED；interrogate 在 P51 前一律落到人工门禁；
// lint 只允许引用阶段指令已内联的原则。

import * as Schema from "effect/Schema";

import {
  type EvidenceKind,
  type EvidenceRef,
  type Gate,
  type HumanAsk,
  type PhaseSubmission,
  type ReplyRule,
  type Verdict,
} from "./phase.ts";

export const INTERROGATE_NOT_ENABLED =
  "Interrogate is not enabled until P51 is merged; a person decides this gate instead.";

/** 验证者代理的结构化回报；只含核查结果，不含它自己的判断。 */
export const VerificationReport = Schema.Struct({
  evidence: Schema.optional(
    Schema.Array(
      Schema.Struct({
        ref: Schema.String,
        exists: Schema.Boolean,
        detail: Schema.optional(Schema.String),
      }),
    ),
  ),
  reruns: Schema.optional(
    Schema.Array(
      Schema.Struct({
        command: Schema.String,
        exitCode: Schema.NullOr(Schema.Number),
        detail: Schema.optional(Schema.String),
      }),
    ),
  ),
  scripts: Schema.optional(
    Schema.Array(
      Schema.Struct({
        scriptId: Schema.String,
        exitCode: Schema.NullOr(Schema.Number),
        detail: Schema.optional(Schema.String),
      }),
    ),
  ),
});
export type VerificationReport = typeof VerificationReport.Type;

export interface EvidenceCheck {
  readonly ref: string;
  readonly exists: boolean;
  readonly detail?: string | undefined;
}

export interface RerunCheck {
  readonly command: string;
  readonly exitCode: number | null;
  readonly detail?: string | undefined;
}

export interface ScriptCheck {
  readonly scriptId: string;
  readonly exitCode: number | null;
  readonly detail?: string | undefined;
}

/** 门禁判定所需的一切外部事实；缺哪项，相关门禁就是 INCONCLUSIVE，而不是通过。 */
export interface GateChecks {
  readonly schemaValid?: boolean;
  readonly evidence?: ReadonlyArray<EvidenceCheck>;
  readonly reruns?: ReadonlyArray<RerunCheck>;
  readonly scripts?: ReadonlyArray<ScriptCheck>;
  readonly human?: { readonly verified: boolean; readonly detail?: string };
}

export interface GateVerdict {
  readonly verdict: Verdict;
  readonly detail?: string;
}

const verified = (detail?: string): GateVerdict => ({
  verdict: "VERIFIED",
  ...(detail === undefined ? {} : { detail }),
});
const notVerified = (detail: string): GateVerdict => ({ verdict: "NOT VERIFIED", detail });
const inconclusive = (detail: string): GateVerdict => ({ verdict: "INCONCLUSIVE", detail });

const refsOf = (submission: PhaseSubmission | undefined): ReadonlyArray<EvidenceRef> =>
  (submission?.evidence ?? []).filter((ref) => ref.ref.trim() !== "");

const kindLabel = (kind: EvidenceKind): string =>
  kind === "file" ? "file path" : kind === "line" ? "path and line" : kind;

const judgeSchema = (submission: PhaseSubmission | undefined, checks: GateChecks): GateVerdict =>
  submission === undefined
    ? notVerified("The phase returned no structured result.")
    : checks.schemaValid === false
      ? notVerified("The structured result did not fit the phase schema.")
      : verified();

const judgeEvidence = (
  gate: Extract<Gate, { kind: "evidence" }>,
  submission: PhaseSubmission | undefined,
  checks: GateChecks,
): GateVerdict => {
  const refs = refsOf(submission);
  if (refs.length === 0) return notVerified("The result cited no evidence.");
  const missing = gate.requires.filter((kind) => !refs.some((ref) => ref.kind === kind));
  if (missing.length > 0) {
    return notVerified(`The result cites no ${missing.map(kindLabel).join(", ")}.`);
  }
  if (checks.evidence === undefined) {
    return inconclusive("The cited evidence was not checked against the workspace.");
  }
  const required = new Set(gate.requires);
  const needed = refs.filter((ref) => required.has(ref.kind));
  for (const ref of needed) {
    const check = checks.evidence.find((entry) => entry.ref === ref.ref);
    if (check === undefined) return inconclusive(`Nothing checked the reference ${ref.ref}.`);
    if (!check.exists) {
      return notVerified(
        `The reference ${ref.ref} does not exist${check.detail === undefined ? "" : `: ${check.detail}`}.`,
      );
    }
  }
  return verified();
};

const judgeScript = (gate: Extract<Gate, { kind: "script" }>, checks: GateChecks): GateVerdict => {
  if (checks.scripts === undefined) {
    return inconclusive(`The approved script ${gate.scriptId} was not run.`);
  }
  const run = checks.scripts.find((entry) => entry.scriptId === gate.scriptId);
  if (run === undefined) return inconclusive(`The approved script ${gate.scriptId} was not run.`);
  if (run.exitCode === null) {
    return inconclusive(
      `The approved script ${gate.scriptId} could not be run${run.detail === undefined ? "" : `: ${run.detail}`}.`,
    );
  }
  return run.exitCode === 0
    ? verified()
    : notVerified(`The approved script ${gate.scriptId} exited ${run.exitCode}.`);
};

const commandOf = (submission: PhaseSubmission | undefined, field: string) =>
  (submission?.commands ?? []).find((command) => command.name === field);

const judgeRerun = (
  gate: Extract<Gate, { kind: "rerun" }>,
  submission: PhaseSubmission | undefined,
  checks: GateChecks,
): GateVerdict => {
  const command = commandOf(submission, gate.field);
  if (command === undefined) {
    return notVerified(`The result has no command named "${gate.field}".`);
  }
  if (checks.reruns === undefined) {
    return inconclusive(`The verifier did not re-run "${gate.field}".`);
  }
  const run = checks.reruns.find((entry) => entry.command === command.command);
  if (run === undefined) {
    return inconclusive(`The verifier did not re-run "${gate.field}".`);
  }
  if (run.exitCode === null) {
    return inconclusive(
      `The verifier could not re-run "${gate.field}"${run.detail === undefined ? "" : `: ${run.detail}`}.`,
    );
  }
  const failed = run.exitCode !== 0;
  const matches = gate.expect === "fails" ? failed : !failed;
  return matches
    ? verified(run.detail)
    : notVerified(
        `"${gate.field}" exited ${run.exitCode}; the gate expected it to ${gate.expect === "fails" ? "fail" : "pass"}.`,
      );
};

const PRINCIPLE_ID = /principle-[a-z0-9][a-z0-9-]*/gu;

const lintProblem = (rule: ReplyRule, text: string): string | undefined => {
  if (rule.kind === "inlined-principles") {
    const cited = text.match(PRINCIPLE_ID) ?? [];
    const unknown = [...new Set(cited)].filter((id) => !rule.inlined.includes(id));
    return unknown.length === 0 ? undefined : `${rule.problem} (${unknown.join(", ")})`;
  }
  const pattern = new RegExp(rule.pattern, "iu");
  const matched = pattern.test(text);
  if (rule.kind === "requires") return matched ? undefined : rule.problem;
  return matched ? rule.problem : undefined;
};

const judgeLint = (
  gate: Extract<Gate, { kind: "lint" }>,
  submission: PhaseSubmission | undefined,
): GateVerdict => {
  const text = submission?.report ?? submission?.summary ?? "";
  if (text.trim() === "") return notVerified("The result has no report text to lint.");
  const problems = gate.rules
    .map((rule) => lintProblem(rule, text))
    .filter((problem): problem is string => problem !== undefined);
  return problems.length === 0 ? verified() : notVerified(problems.join(" "));
};

const judgeHuman = (checks: GateChecks): GateVerdict => {
  if (checks.human === undefined) return inconclusive("No person has answered this gate yet.");
  return checks.human.verified
    ? verified(checks.human.detail)
    : notVerified(checks.human.detail ?? "The person did not approve this gate.");
};

/** 判一个门禁。interrogate 没有 P51 的评审服务，只用人工答案。 */
export const evaluateGate = (
  gate: Gate,
  submission: PhaseSubmission | undefined,
  checks: GateChecks,
): GateVerdict => {
  switch (gate.kind) {
    case "schema":
      return judgeSchema(submission, checks);
    case "evidence":
      return judgeEvidence(gate, submission, checks);
    case "script":
      return judgeScript(gate, checks);
    case "rerun":
      return judgeRerun(gate, submission, checks);
    case "interrogate":
      return judgeHuman(checks);
    case "lint":
      return judgeLint(gate, submission);
    case "human":
      return judgeHuman(checks);
  }
};

/** interrogate 的说明；runner 把门禁裁决与它一起写进运行日志。 */
const interrogateDetail = (reviewers: number): string =>
  `${INTERROGATE_NOT_ENABLED} It asked for ${reviewers} reviewer${reviewers === 1 ? "" : "s"}.`;

export const evaluateGates = (
  gates: ReadonlyArray<Gate>,
  submission: PhaseSubmission | undefined,
  checks: GateChecks,
): ReadonlyArray<GateVerdict> =>
  gates.map((gate) => {
    const judged = evaluateGate(gate, submission, checks);
    return gate.kind === "interrogate"
      ? {
          ...judged,
          detail: [interrogateDetail(gate.reviewers), judged.detail].filter(Boolean).join(" "),
        }
      : judged;
  });

/** 把 interrogate 门禁换成人工门禁；P51 合入后用同一个函数打开评审服务。 */
export const resolveGates = (gates: ReadonlyArray<Gate>): ReadonlyArray<Gate> =>
  gates.map((gate): Gate =>
    gate.kind === "interrogate" ? { kind: "human", ask: humanAskFor(gate.kind) } : gate,
  );

const humanAskFor = (kind: Gate["kind"]): HumanAsk => ({
  title:
    kind === "interrogate"
      ? "Interrogate is not enabled yet. Decide this gate yourself."
      : "Decide this gate.",
  kind: "process",
});

/** 需要外部核查的门禁种类；runner 据此决定是否运行验证者代理。 */
export const needsVerification = (gates: ReadonlyArray<Gate>): boolean =>
  gates.some((gate) => gate.kind === "evidence" || gate.kind === "script" || gate.kind === "rerun");
