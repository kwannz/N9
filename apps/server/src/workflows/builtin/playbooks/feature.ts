// 职责：内置 feature playbook：设计 → 吞吐检查点 → 实现 → 验证 → 报告。
// 边界：只组合 process 契约与 runner；实现与验证依赖调用方批准的 test 脚本。
// 不变量：吞吐检查点四项必填（可写 n/a：原因）；只有脚本通过且验证证据存在才进入报告。

import * as Schema from "effect/Schema";

import type { PhaseDefinition } from "../../process/phase.ts";
import {
  FEATURE_DESIGN_BRIEF,
  FEATURE_IMPLEMENT_BRIEF,
  FEATURE_REPORT_BRIEF,
  FEATURE_THROUGHPUT_BRIEF,
  FEATURE_VERIFY_BRIEF,
} from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Design = submission({
  dataShape: Schema.String.check(Schema.isMinLength(1)),
  // The brief asks for two candidate shapes; one candidate has nothing to compare trade-offs against.
  candidates: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(2)),
  tradeoffs: Schema.String.check(Schema.isMinLength(1)),
});

const Throughput = submission({
  throughput: Schema.Struct({
    hotPath: Schema.String.check(Schema.isMinLength(1)),
    budget: Schema.String.check(Schema.isMinLength(1)),
    measurement: Schema.String.check(Schema.isMinLength(1)),
    fallback: Schema.String.check(Schema.isMinLength(1)),
  }),
});

const Implement = submission({
  commit: Schema.String.check(Schema.isMinLength(1)),
});

const Verify = submission({
  surfaces: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1)),
  scenarios: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(Schema.isMinLength(1)),
  observations: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
    Schema.isMinLength(1),
  ),
});

const Report = submission({
  report: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "design",
    brief: FEATURE_DESIGN_BRIEF,
    returns: phaseReturns(Design),
    gates: [{ kind: "schema" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "throughput",
    brief: FEATURE_THROUGHPUT_BRIEF,
    returns: phaseReturns(Throughput),
    gates: [{ kind: "schema" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "implement",
    brief: FEATURE_IMPLEMENT_BRIEF,
    returns: phaseReturns(Implement),
    gates: [{ kind: "script", scriptId: "test" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "verify",
    brief: FEATURE_VERIFY_BRIEF,
    returns: phaseReturns(Verify),
    gates: [
      { kind: "evidence", requires: ["line"] },
      { kind: "script", scriptId: "test" },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "report",
    brief: FEATURE_REPORT_BRIEF,
    returns: phaseReturns(Report),
    gates: [
      { kind: "schema" },
      {
        kind: "lint",
        rules: [
          {
            kind: "requires",
            pattern: "\\b(?:design|shipped|verified|surface)\\w*\\b",
            problem: "The report does not say what was designed, shipped, or verified.",
          },
          {
            kind: "inlined-principles",
            inlined: ["principle-prove-it-works", "principle-subtract-before-you-add"],
            problem: "The report cites a principle that this phase did not inline.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const feature = { name: "process-feature", phases } as const;
