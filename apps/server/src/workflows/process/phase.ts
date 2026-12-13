// 职责：流程引擎的阶段、门禁与推进契约；advance(state, verdicts) 是无副作用纯函数。
// 边界：不读写文件、不调用模型、不依赖 workflow 运行时；playbook 与路由层负责提供裁决。
// 核心不变量：仅当当前阶段全部门禁 VERIFIED 才前进；INCONCLUSIVE 与缺口不算通过；
// 纠正次数有界，升级阶梯终止于人工门禁；暂停或取消后 advance 不改变状态。

import * as Schema from "effect/Schema";

/** 门禁裁决词表。只有 VERIFIED 计入通过。 */
export const Verdict = Schema.Literals(["VERIFIED", "NOT VERIFIED", "INCONCLUSIVE"]);
export type Verdict = typeof Verdict.Type;

export const EvidenceKind = Schema.Literals(["file", "line", "artifact", "command", "output"]);
export type EvidenceKind = typeof EvidenceKind.Type;

/** 阶段提交里引用的一段证据；gate 判定其是否存在。 */
export const EvidenceRef = Schema.Struct({
  kind: EvidenceKind,
  /** 文件路径、path:line、产物路径、命令或输出摘录，非空。 */
  ref: Schema.String,
  note: Schema.optional(Schema.String),
});
export type EvidenceRef = typeof EvidenceRef.Type;

/** 回复文风规则：必含项、禁用式样，以及只能引用已内联原则的引用规则。 */
export type ReplyRule =
  | { readonly kind: "requires"; readonly pattern: string; readonly problem: string }
  | { readonly kind: "forbids"; readonly pattern: string; readonly problem: string }
  | {
      readonly kind: "inlined-principles";
      readonly inlined: ReadonlyArray<string>;
      readonly problem: string;
    };

/** `ask` 的人工门禁描述；`kind` 是 playbook 向人展示的问题种类。 */
export interface HumanAsk {
  readonly title: string;
  readonly kind?: string;
}

/** 出口门禁。interrogate 在 P51 合入前解析为人工门禁。 */
export type Gate =
  | { readonly kind: "schema" }
  | { readonly kind: "evidence"; readonly requires: ReadonlyArray<EvidenceKind> }
  | { readonly kind: "script"; readonly scriptId: string }
  | {
      readonly kind: "rerun";
      readonly field: string;
      readonly expect: "fails" | "passes";
      /** 必须重跑的更早阶段命令名：修复验证只能用复现时的同一条命令。 */
      readonly sameAs?: string;
    }
  | { readonly kind: "interrogate"; readonly reviewers: number }
  | { readonly kind: "lint"; readonly rules: ReadonlyArray<ReplyRule> }
  | { readonly kind: "human"; readonly ask: HumanAsk };

export type GateKind = Gate["kind"];

/** 阶段提交的公共形状；各 playbook 的 returns 在此基础上增加字段。 */
export const PhaseSubmission = Schema.Struct({
  summary: Schema.String,
  evidence: Schema.optional(Schema.Array(EvidenceRef)),
  commands: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: Schema.String,
        command: Schema.String,
        exitCode: Schema.Number,
        output: Schema.optional(Schema.String),
      }),
    ),
  ),
  report: Schema.optional(Schema.String),
});
export type PhaseSubmission = typeof PhaseSubmission.Type;

/** 一次性能测量的数值证据；中位数、离散度与噪声底都来自提交的字段。 */
export interface MeasurementClaim {
  readonly values: ReadonlyArray<number>;
  readonly noiseFloor: number;
  readonly spread: number;
}

/** 从任意提交字段里读一次测量；字段缺失或类型不对时返回 undefined（缺口，不是通过）。 */
export const measurementClaimOf = (value: unknown): MeasurementClaim | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as {
    readonly values?: unknown;
    readonly noiseFloor?: unknown;
    readonly spread?: unknown;
  };
  if (
    !Array.isArray(record.values) ||
    typeof record.noiseFloor !== "number" ||
    typeof record.spread !== "number"
  ) {
    return undefined;
  }
  const values = record.values.filter((entry): entry is number => typeof entry === "number");
  if (values.length !== record.values.length) return undefined;
  return { values, noiseFloor: record.noiseFloor, spread: record.spread };
};

/** 有限数值的中位数；空数组或含非有限值时没有中位数。 */
export const medianOf = (values: ReadonlyArray<number>): number | undefined => {
  if (values.length === 0 || values.some((value) => !Number.isFinite(value))) return undefined;
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  if (upper === undefined) return undefined;
  const lower = sorted[middle - 1];
  return sorted.length % 2 === 1 ? upper : lower === undefined ? undefined : (lower + upper) / 2;
};

/** 两份合法测量的比较量；校验与比较只做一次，调用方无需重算中位数。 */
export interface MeasurementComparison {
  readonly baselineMedian: number;
  readonly remeasureMedian: number;
  readonly noiseFloor: number;
}

/** 测量校验结果：结构/数值非法是缺口，合法时才给出可比较的量。 */
export type MeasurementCheck =
  | { readonly kind: "gap"; readonly reason: string }
  | { readonly kind: "comparison"; readonly comparison: MeasurementComparison };

/** 先校验结构与数值；缺失、空数组、非有限值、负离散度/噪声底都返回缺口。 */
export const measurementCheck = (baseline: unknown, remeasure: unknown): MeasurementCheck => {
  const before = measurementClaimOf(baseline);
  const after = measurementClaimOf(remeasure);
  if (before === undefined || after === undefined) {
    return {
      kind: "gap",
      reason:
        "The baseline and re-measurement do not both report values, a spread, and a noise floor, so the difference cannot be judged.",
    };
  }
  const beforeMedian = medianOf(before.values);
  const afterMedian = medianOf(after.values);
  if (beforeMedian === undefined || afterMedian === undefined) {
    return {
      kind: "gap",
      reason:
        "The baseline or re-measurement values are empty or not finite, so the difference cannot be judged.",
    };
  }
  const valid = [before.noiseFloor, after.noiseFloor, before.spread, after.spread].every(
    (value) => Number.isFinite(value) && value >= 0,
  );
  if (!valid) {
    return {
      kind: "gap",
      reason:
        "The reported spread or noise floor is not a finite non-negative number, so the difference cannot be judged.",
    };
  }
  return {
    kind: "comparison",
    comparison: {
      baselineMedian: beforeMedian,
      remeasureMedian: afterMedian,
      noiseFloor: Math.max(before.noiseFloor, after.noiseFloor),
    },
  };
};

/** 合法测量是否落在噪声底内：|median(R) - median(B)| <= max(noiseFloor_b, noiseFloor_r)。 */
export const withinNoiseFloor = (comparison: MeasurementComparison): boolean =>
  Math.abs(comparison.remeasureMedian - comparison.baselineMedian) <= comparison.noiseFloor;

/** 只有合法测量落在噪声底内时才返回停到人工的说明。 */
export const noiseFloorGap = (comparison: MeasurementComparison): string | undefined =>
  withinNoiseFloor(comparison)
    ? `The re-measured median ${comparison.remeasureMedian} is within the noise floor ${comparison.noiseFloor} of the baseline median ${comparison.baselineMedian}; the result is INCONCLUSIVE.`
    : undefined;

/**
 * 噪声底裁决：|median(R) - median(B)| <= max(noiseFloor_b, noiseFloor_r) 时返回停到人工的
 * 说明；差值更大才允许继续。读不到数值、离散度或噪声底也按缺口处理。
 */
export const measurementGap = (baseline: unknown, remeasure: unknown): string | undefined => {
  const checked = measurementCheck(baseline, remeasure);
  return checked.kind === "gap" ? checked.reason : noiseFloorGap(checked.comparison);
};

/** 一个阶段定义。returns 是交给 t4_submit_output 校验的 schema。 */
export interface PhaseDefinition {
  readonly id: string;
  /** 已渲染的阶段指令，内联了本阶段用到的原则原文。 */
  readonly brief: string;
  readonly returns: Schema.Codec<PhaseSubmission, unknown>;
  readonly gates: ReadonlyArray<Gate>;
  readonly maxCorrections: 2;
  readonly onExhausted: "escalate-model" | "ask-human";
  /**
   * The submission itself says the result cannot be judged (an inconclusive measurement, a
   * decision to stop). Such a phase never advances; it pauses for a person.
   */
  readonly inconclusiveWhen?: (submission: PhaseSubmission) => boolean;
  /**
   * 跨阶段确定性核查：返回停到人工的原因；只读提交的数值，不信模型自报的结论。
   * 缺口绝不推进，必须由人决定重试还是停止。
   */
  readonly inconclusiveAgainst?: (
    submissions: ReadonlyMap<string, PhaseSubmission>,
    current: PhaseSubmission,
  ) => string | undefined;
}

/** 阶段定义里用于展示与日志的部分，不携带 schema。 */
export interface PhaseShape {
  readonly id: string;
  readonly gateKinds: ReadonlyArray<GateKind>;
  readonly maxCorrections: number;
  readonly onExhausted: "escalate-model" | "ask-human";
}

const shapeOf = (phase: PhaseDefinition): PhaseShape => ({
  id: phase.id,
  gateKinds: phase.gates.map((gate) => gate.kind),
  maxCorrections: phase.maxCorrections,
  onExhausted: phase.onExhausted,
});

/** 引擎在升级阶梯上的位置：主模型、按角色表换的更强模型、人工。 */
export const EscalationRung = Schema.Literals(["primary", "stronger", "human"]);
export type EscalationRung = typeof EscalationRung.Type;

export const RUNG_ORDER: ReadonlyArray<EscalationRung> = ["primary", "stronger", "human"];

export const ProcessStatus = Schema.Literals(["running", "paused", "awaiting-human", "complete"]);
export type ProcessStatus = typeof ProcessStatus.Type;

export const GateRecord = Schema.Struct({
  phase: Schema.String,
  gate: Schema.Number,
  kind: Schema.String,
  verdict: Verdict,
  detail: Schema.optional(Schema.String),
});
export type GateRecord = typeof GateRecord.Type;

export const EvidenceRecord = Schema.Struct({
  phase: Schema.String,
  gate: Schema.Number,
  ref: EvidenceRef,
});
export type EvidenceRecord = typeof EvidenceRecord.Type;

export const AttemptOutcome = Schema.Literals([
  "retry",
  "escalate",
  "advance",
  "ask-human",
  "complete",
  "unchanged",
]);
export type AttemptOutcome = typeof AttemptOutcome.Type;

export const AttemptRecord = Schema.Struct({
  phase: Schema.String,
  verdicts: Schema.Array(Verdict),
  corrections: Schema.Number,
  rung: EscalationRung,
  outcome: AttemptOutcome,
});
export type AttemptRecord = typeof AttemptRecord.Type;

/** 运行日志里保存的流程状态；不包含模型上下文，也不含阶段指令原文。 */
export const ProcessState = Schema.Struct({
  playbook: Schema.String,
  phaseIds: Schema.Array(Schema.String),
  gateCounts: Schema.Array(Schema.Number),
  correctionLimits: Schema.Array(Schema.Number),
  exhaustion: Schema.Array(Schema.Literals(["escalate-model", "ask-human"])),
  current: Schema.Number,
  corrections: Schema.Number,
  rung: EscalationRung,
  status: ProcessStatus,
  pauseReason: Schema.optional(Schema.String),
  records: Schema.Array(GateRecord),
  evidence: Schema.Array(EvidenceRecord),
  attempts: Schema.Array(AttemptRecord),
});
export type ProcessState = typeof ProcessState.Type;

export const initialState = (
  playbook: string,
  phases: ReadonlyArray<PhaseDefinition>,
): ProcessState => ({
  playbook,
  phaseIds: phases.map((phase) => phase.id),
  gateCounts: phases.map((phase) => phase.gates.length),
  correctionLimits: phases.map((phase) => phase.maxCorrections),
  exhaustion: phases.map((phase) => phase.onExhausted),
  current: 0,
  corrections: 0,
  rung: "primary",
  status: phases.length === 0 ? "complete" : "running",
  records: [],
  evidence: [],
  attempts: [],
});

/** 当前阶段的纠正上限；越界状态按最后阶段处理，绝不前进。 */
const limitOf = (state: ProcessState): number =>
  Math.max(0, state.correctionLimits[state.current] ?? 0);

/** 把任意输入读成裁决；缺失或认不出的值都算缺口，不是通过。 */
const readVerdict = (value: unknown): Verdict =>
  value === "VERIFIED" || value === "NOT VERIFIED" || value === "INCONCLUSIVE"
    ? value
    : "INCONCLUSIVE";

/** 补齐或截断为当前阶段的门禁数；缺口一律 INCONCLUSIVE。 */
const normalizeVerdicts = (
  state: ProcessState,
  verdicts: ReadonlyArray<unknown>,
): ReadonlyArray<Verdict> =>
  Array.from({ length: state.gateCounts[state.current] ?? 0 }, (_, index) =>
    readVerdict(verdicts[index]),
  );

/** advance 的结果；`state` 总是新的不可变值。 */
export interface Advance {
  readonly outcome: AttemptOutcome;
  readonly state: ProcessState;
}

const unchanged = (state: ProcessState): Advance => ({ outcome: "unchanged", state });

const recordAttempt = (
  state: ProcessState,
  verdicts: ReadonlyArray<Verdict>,
  outcome: AttemptOutcome,
): ProcessState => ({
  ...state,
  attempts: [
    ...state.attempts,
    {
      phase: state.phaseIds[state.current] ?? "",
      verdicts: [...verdicts],
      corrections: state.corrections,
      rung: state.rung,
      outcome,
    },
  ],
});

const rungIndex = (rung: EscalationRung): number => RUNG_ORDER.indexOf(rung);

/**
 * 推进规则：全部门禁 VERIFIED 才前进。未通过时先纠正；纠正用尽后按
 * `onExhausted` 换更强模型或直接问人；更强模型也用尽纠正则问人。
 * 暂停、人工处理中或已完成时不做任何推进。
 */
export const advance = (state: ProcessState, verdicts: ReadonlyArray<unknown>): Advance => {
  if (state.status !== "running") return unchanged(state);
  const current = state.gateCounts[state.current] ?? 0;
  const read = normalizeVerdicts(state, verdicts);
  const verified = read.length === current && read.every((verdict) => verdict === "VERIFIED");

  if (verified) {
    const last = state.current >= state.phaseIds.length - 1;
    const next: ProcessState = {
      ...state,
      current: last ? state.current : state.current + 1,
      corrections: 0,
      rung: "primary",
      status: last ? "complete" : "running",
    };
    const outcome: AttemptOutcome = last ? "complete" : "advance";
    return { outcome, state: recordAttempt(next, read, outcome) };
  }

  // Even a phase that ends at a person gets its corrections first; nothing skips the bound.
  if (state.corrections < limitOf(state)) {
    const next: ProcessState = { ...state, corrections: state.corrections + 1 };
    return { outcome: "retry", state: recordAttempt(next, read, "retry") };
  }

  if (state.exhaustion[state.current] === "ask-human") {
    const next: ProcessState = { ...state, status: "awaiting-human" };
    return { outcome: "ask-human", state: recordAttempt(next, read, "ask-human") };
  }

  const nextRung = rungIndex(state.rung) + 1;
  if (nextRung < RUNG_ORDER.length - 1) {
    const rung = RUNG_ORDER[nextRung] ?? "stronger";
    const next: ProcessState = { ...state, rung, corrections: 0 };
    return { outcome: "escalate", state: recordAttempt(next, read, "escalate") };
  }

  const next: ProcessState = { ...state, rung: "human", status: "awaiting-human" };
  return { outcome: "ask-human", state: recordAttempt(next, read, "ask-human") };
};

/** 把一次门禁判定的证据记进状态；供运行日志与交接摘要使用。 */
export const recordEvidence = (
  state: ProcessState,
  refs: ReadonlyArray<EvidenceRef>,
): ProcessState => {
  const phase = state.phaseIds[state.current] ?? "";
  return {
    ...state,
    evidence: [...state.evidence, ...refs.map((ref) => ({ phase, gate: -1, ref }))],
  };
};

/** 把每次门禁的裁决与说明记进状态；kinds 给出每道门禁的种类供运行页显示。 */
export const recordVerdicts = (
  state: ProcessState,
  statements: ReadonlyArray<{ readonly verdict: Verdict; readonly detail?: string }>,
  kinds: ReadonlyArray<string> = [],
): ProcessState => {
  const phase = state.phaseIds[state.current] ?? "";
  return {
    ...state,
    records: [
      ...state.records,
      ...statements.map((statement, gate) => ({
        phase,
        gate,
        kind: kinds[gate] ?? "gate",
        verdict: statement.verdict,
        ...(statement.detail === undefined ? {} : { detail: statement.detail }),
      })),
    ],
  };
};

/** 用户 Stop：当前阶段停止，运行进入暂停；advance 不再改动它。 */
export const pause = (state: ProcessState, reason: string): ProcessState =>
  state.status === "running" ? { ...state, status: "paused", pauseReason: reason } : state;

/** 只有人显式恢复才回到运行；没有任何自动续跑路径。 */
export const resume = (state: ProcessState): ProcessState =>
  state.status === "paused" ? { ...state, status: "running", pauseReason: undefined } : state;

/** 人工门禁的答案。`retry` 让人再给这个阶段一次机会，仍从主模型与零纠正开始。 */
export const answerHuman = (state: ProcessState, retry: boolean): ProcessState =>
  state.status !== "awaiting-human"
    ? state
    : retry
      ? { ...state, status: "running", corrections: 0, rung: "primary" }
      : { ...state, status: "complete" };

/** 换模型不改动流程状态与已通过门禁的证据；交接摘要由 handoff.ts 生成。 */
export const switchModel = (state: ProcessState): ProcessState => state;

/** 能力画像只决定机制开关，不改变阶段与门禁（I24）。 */
export interface MechanismProfile {
  readonly parallelTools: boolean;
  readonly thinking: "signed" | "encrypted" | "none";
  readonly cacheControl: boolean;
  readonly contextWindow: number;
}

export interface Mechanisms {
  readonly parallelToolCalls: boolean;
  readonly thinking: MechanismProfile["thinking"];
  readonly cacheBreakpoints: boolean;
  readonly compactionAt: number;
}

export const mechanismsFor = (profile: MechanismProfile): Mechanisms => ({
  parallelToolCalls: profile.parallelTools,
  thinking: profile.thinking,
  cacheBreakpoints: profile.cacheControl,
  compactionAt: Math.max(1, Math.floor(profile.contextWindow * 0.8)),
});

/** 阶段形状与门禁种类是 playbook 的固定部分，画像不能替换它们。 */
export const phasesUnaffectedByProfile = (
  phases: ReadonlyArray<PhaseDefinition>,
  _profile: MechanismProfile,
): ReadonlyArray<PhaseShape> => phases.map(shapeOf);
