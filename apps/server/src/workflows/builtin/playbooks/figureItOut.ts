// 职责：内置 figure-it-out playbook：框定 → 设计阶段 → 循环单元 → 交回，两个框定门禁由人确认。
// 边界：只组合 process 契约与 runner；循环单元重跑同一度量命令，引擎比较前后数值。
// 不变量：完成谓词与阶段列表未经人确认不得开工；噪声底内的差值不得判为保留。

import * as Schema from "effect/Schema";

import { measurementCheck, noiseFloorGap, type PhaseDefinition } from "../../process/phase.ts";
import {
  FIGURE_DESIGN_BRIEF,
  FIGURE_FRAME_BRIEF,
  FIGURE_HANDOFF_BRIEF,
  FIGURE_LOOP_BRIEF,
} from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Frame = submission({
  completion: Schema.String,
  scope: Schema.String,
  strictness: Schema.String,
});

const Design = submission({
  phases: Schema.Array(Schema.String),
});

const Measurement = Schema.Struct({
  values: Schema.Array(Schema.Number),
  runs: Schema.Number,
  spread: Schema.Number,
  noiseFloor: Schema.Number,
});

const Loop = submission({
  hypothesis: Schema.String,
  baseline: Measurement,
  remeasure: Measurement,
  decision: Schema.Literals(["keep", "revert", "inconclusive"]),
});

const Handoff = submission({
  report: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "frame",
    brief: FIGURE_FRAME_BRIEF,
    returns: phaseReturns(Frame),
    gates: [
      {
        kind: "human",
        ask: {
          title: "Is this completion predicate falsifiable and worth pursuing?",
          kind: "process",
        },
      },
    ],
    maxCorrections: 2,
    onExhausted: "ask-human",
  },
  {
    id: "design-phases",
    brief: FIGURE_DESIGN_BRIEF,
    returns: phaseReturns(Design),
    gates: [
      {
        kind: "human",
        ask: { title: "Does this phase list prove the work in checkable units?", kind: "process" },
      },
    ],
    maxCorrections: 2,
    onExhausted: "ask-human",
  },
  {
    id: "loop",
    brief: FIGURE_LOOP_BRIEF,
    returns: phaseReturns(Loop),
    gates: [{ kind: "schema" }, { kind: "rerun", field: "measure", expect: "passes" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
    inconclusiveWhen: (submitted) =>
      (submitted as unknown as { decision?: string }).decision === "inconclusive",
    // 非法测量对任何 decision 都是缺口；合法测量下只有 keep 不能越过噪声底，
    // revert 是对“改善不可分辨”的诚实结论，必须放行。
    inconclusiveAgainst: (_submissions, current) => {
      const claim = current as unknown as {
        readonly baseline?: unknown;
        readonly remeasure?: unknown;
        readonly decision?: unknown;
      };
      const checked = measurementCheck(claim.baseline, claim.remeasure);
      if (checked.kind === "gap") return checked.reason;
      return claim.decision === "keep" ? noiseFloorGap(checked.comparison) : undefined;
    },
  },
  {
    id: "handoff",
    brief: FIGURE_HANDOFF_BRIEF,
    returns: phaseReturns(Handoff),
    gates: [
      { kind: "schema" },
      {
        kind: "lint",
        rules: [
          {
            kind: "requires",
            pattern: "\\b(?:learned|kept|reverted|next)\\b",
            problem: "The handoff does not say what was learned, kept, reverted, or next.",
          },
          {
            kind: "inlined-principles",
            inlined: ["principle-outcome-oriented-execution", "principle-explain-the-number"],
            problem: "The report cites a principle that this phase did not inline.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const figureItOut = { name: "process-figure-it-out", phases } as const;
