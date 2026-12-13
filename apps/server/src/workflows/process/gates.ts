// 职责：把阶段提交与外部核查结果判成逐门禁的 Verdict，并给出可直接展示的说明。
// 边界：纯逻辑，不执行命令、不读文件；核查结果由验证者代理或调用方经 GateChecks 注入。
// 核心不变量：缺失证据与 INCONCLUSIVE 绝不判 VERIFIED；interrogate 至少一席完成且有结论时
// 才按存活发现裁决，unknown 厂商不计多样性；lint 只允许引用阶段指令已内联的原则。

import * as Schema from "effect/Schema";

import {
  type EvidenceKind,
  type EvidenceRef,
  type Gate,
  type PhaseSubmission,
  type ReplyRule,
  type Verdict,
} from "./phase.ts";

/** 评审者不足两个厂商时的标注：D17 默认照常裁决，只说明多样性未建立。 */
export const NO_CROSS_VENDOR_DIVERSITY = "No cross-vendor diversity was established.";

/** 端点和模型都认不出时的厂商值；它不参与多样性计数（D17）。 */
export const UNKNOWN_VENDOR = "unknown";

/** 一次对抗评审的汇总；由 interrogate 工作流产出后注入。 */
export interface InterrogationCheck {
  /** 完成并提交了结果的评审者数。 */
  readonly reviewers: number;
  /** 这些评审者声明的厂商；去重与大小写归一由判定方完成。 */
  readonly vendors: ReadonlyArray<string>;
  /** 重跑后仍然存活的发现数。 */
  readonly findings: number;
  /**
   * 这一轮自己的裁决。缺失（旧调用方或没跑成）按缺口处理，绝不因为发现数为 0 就通过；
   * INCONCLUSIVE 表示评审本身没完成（如验证者没回报），必须原样传给门禁。
   */
  readonly verdict?: Verdict;
  /** 这一轮为何是缺口；给门禁与纠正说明用。 */
  readonly note?: string;
  /** 存活发现的摘要；纠正指令据此点名要修的问题。 */
  readonly surviving?: ReadonlyArray<string>;
}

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
  /** 更早阶段通过门禁的命令，按命令名索引；`rerun.sameAs` 用它绑定同一条命令。 */
  readonly sameCommands?: Readonly<Record<string, string>> | undefined;
  readonly scripts?: ReadonlyArray<ScriptCheck>;
  readonly interrogation?: InterrogationCheck;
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
  if (gate.sameAs !== undefined) {
    const bound = checks.sameCommands?.[gate.sameAs];
    if (bound === undefined) {
      return inconclusive(
        `The command named "${gate.sameAs}" is not on record, so this gate cannot bind to it.`,
      );
    }
    if (command.command !== bound) {
      return notVerified(
        `This gate re-runs the command named "${gate.sameAs}" (${bound}); "${command.command}" is a different command.`,
      );
    }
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
    // Case and Unicode dashes must not let a cited principle slip past the check.
    const normalized = text.toLowerCase().replace(/[\u2010-\u2015\u2212]/gu, "-");
    const cited = normalized.match(PRINCIPLE_ID) ?? [];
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

const judgeInterrogate = (
  gate: Extract<Gate, { kind: "interrogate" }>,
  checks: GateChecks,
): GateVerdict => {
  const report = checks.interrogation;
  // 没有评审结果时仍接受人工裁决：runner 还没接评审服务，不能让门禁静默通过。
  if (report === undefined) return judgeHuman(checks);
  // One seat is a legitimate round (D17): a missing seat is noted, not turned into a gap.
  if (report.reviewers <= 0) {
    return inconclusive(
      "The interrogation completed no reviewer, so there is no finding to judge.",
    );
  }
  const vendors = new Set(
    report.vendors
      .map((vendor) => vendor.trim().toLowerCase())
      .filter((vendor) => vendor !== "" && vendor !== UNKNOWN_VENDOR),
  );
  const notes = [
    report.reviewers < gate.reviewers
      ? `Only ${report.reviewers} of the ${gate.reviewers} requested reviewers completed.`
      : undefined,
    vendors.size < 2 ? NO_CROSS_VENDOR_DIVERSITY : undefined,
  ].filter((note): note is string => note !== undefined);
  const note = notes.length === 0 ? undefined : notes.join(" ");
  const annotate = (detail: string): string =>
    note === undefined ? detail : `${detail} (${note})`;
  // A round that did not reach a verdict is a gap, whatever its finding count says.
  if (report.verdict === undefined) {
    return inconclusive("The interrogation result did not say whether the round was conclusive.");
  }
  if (report.verdict === "INCONCLUSIVE") {
    return inconclusive(report.note ?? "The interrogation was inconclusive.");
  }
  if (report.verdict === "NOT VERIFIED") {
    return notVerified(
      annotate(
        report.findings === 0
          ? "The interrogation did not verify the change."
          : `${report.findings} finding${report.findings === 1 ? "" : "s"} survived interrogation.`,
      ),
    );
  }
  return report.findings === 0
    ? verified(note)
    : notVerified(
        annotate(
          `${report.findings} finding${report.findings === 1 ? "" : "s"} survived interrogation.`,
        ),
      );
};

/** 判一个门禁；interrogate 优先看评审汇总，没有汇总时才落到人工答案。 */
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
      return judgeInterrogate(gate, checks);
    case "lint":
      return judgeLint(gate, submission);
    case "human":
      return judgeHuman(checks);
  }
};

export const evaluateGates = (
  gates: ReadonlyArray<Gate>,
  submission: PhaseSubmission | undefined,
  checks: GateChecks,
): ReadonlyArray<GateVerdict> => gates.map((gate) => evaluateGate(gate, submission, checks));

/** 需要外部核查的门禁种类；runner 据此决定是否运行验证者代理。 */
export const needsVerification = (gates: ReadonlyArray<Gate>): boolean =>
  gates.some((gate) => gate.kind === "evidence" || gate.kind === "script" || gate.kind === "rerun");
