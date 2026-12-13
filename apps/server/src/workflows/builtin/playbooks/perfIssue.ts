// 职责：内置 perf-issue playbook：基线 → 修复 → 复测 → 报告，噪声底内判 INCONCLUSIVE。
// 边界：只组合 process 契约与 runner；探针命令由验证者代理重跑，数值由模型提交。
// 不变量：没有基线不修；复测必须重跑同一探针；报告必须带运行次数、离散度与噪声底。

import * as Schema from "effect/Schema";

import type { PhaseDefinition } from "../../process/phase.ts";
import {
  PERF_BASELINE_BRIEF,
  PERF_FIX_BRIEF,
  PERF_REMEASURE_BRIEF,
  PERF_REPORT_BRIEF,
} from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Baseline = submission({
  metric: Schema.String,
  values: Schema.Array(Schema.Number),
  runs: Schema.Number,
  spread: Schema.Number,
  noiseFloor: Schema.Number,
});

const Fix = submission({
  mechanism: Schema.String,
  commit: Schema.String,
});

const Remeasure = submission({
  metric: Schema.String,
  values: Schema.Array(Schema.Number),
  runs: Schema.Number,
  spread: Schema.Number,
  noiseFloor: Schema.Number,
  inconclusive: Schema.Boolean,
});

const Report = submission({
  report: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "baseline",
    brief: PERF_BASELINE_BRIEF,
    returns: phaseReturns(Baseline),
    gates: [{ kind: "schema" }, { kind: "rerun", field: "probe", expect: "passes" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "fix",
    brief: PERF_FIX_BRIEF,
    returns: phaseReturns(Fix),
    gates: [{ kind: "script", scriptId: "test" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "remeasure",
    brief: PERF_REMEASURE_BRIEF,
    returns: phaseReturns(Remeasure),
    // 复测必须重跑基线时通过门禁的同一条探针，不能换一条命令冒充。
    gates: [
      { kind: "schema" },
      { kind: "rerun", field: "probe", expect: "passes", sameAs: "probe" },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
    inconclusiveWhen: (submitted) =>
      (submitted as unknown as { inconclusive?: boolean }).inconclusive === true,
  },
  {
    id: "report",
    brief: PERF_REPORT_BRIEF,
    returns: phaseReturns(Report),
    gates: [
      {
        kind: "lint",
        rules: [
          {
            kind: "requires",
            pattern: "\\b(?:metric|baseline|noise|spread)\\w*\\b",
            problem: "The report does not name the metric, baseline, noise floor, or spread.",
          },
          {
            kind: "inlined-principles",
            inlined: ["principle-explain-the-number"],
            problem: "The report cites a principle that this phase did not inline.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const perfIssue = { name: "process-perf-issue", phases } as const;
