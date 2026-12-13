// 职责：内置 bug-fix playbook：复现 → 定位 → 修复 → 对抗 → 报告，5 个阶段各带门禁。
// 边界：只组合 process 契约与 runner；命令由验证者代理重跑，服务端从不直接执行模型提交的命令。
// 不变量：复现必须失败、修复后同一命令必须通过；对抗在 P51 前跳到人工门禁；报告不得引用未内联原则。

import * as Schema from "effect/Schema";

import type { PhaseDefinition } from "../../process/phase.ts";
import {
  BUG_ADVERSARIAL_BRIEF,
  BUG_FIX_BRIEF,
  BUG_LOCATE_BRIEF,
  BUG_REPORT_BRIEF,
  BUG_REPRODUCE_BRIEF,
} from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Reproduce = submission({
  failure: Schema.String,
});

const Locate = submission({
  mechanism: Schema.String,
});

const Fix = submission({
  commit: Schema.String,
});

const Adversarial = submission({
  attempts: Schema.Array(Schema.String),
});

const Report = submission({
  report: Schema.String,
  rootCause: Schema.String,
  fix: Schema.String,
  verification: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "reproduce",
    brief: BUG_REPRODUCE_BRIEF,
    returns: phaseReturns(Reproduce),
    gates: [{ kind: "schema" }, { kind: "rerun", field: "reproduce", expect: "fails" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "locate",
    brief: BUG_LOCATE_BRIEF,
    returns: phaseReturns(Locate),
    gates: [{ kind: "schema" }, { kind: "evidence", requires: ["line"] }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "fix",
    brief: BUG_FIX_BRIEF,
    returns: phaseReturns(Fix),
    gates: [
      { kind: "schema" },
      { kind: "rerun", field: "fix", expect: "passes", sameAs: "reproduce" },
      { kind: "script", scriptId: "test" },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "adversarial",
    brief: BUG_ADVERSARIAL_BRIEF,
    returns: phaseReturns(Adversarial),
    gates: [{ kind: "interrogate", reviewers: 2 }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "report",
    brief: BUG_REPORT_BRIEF,
    returns: phaseReturns(Report),
    gates: [
      { kind: "schema" },
      {
        kind: "lint",
        rules: [
          {
            kind: "requires",
            pattern: "\\broot cause\\b",
            problem: "The report does not state the root cause.",
          },
          {
            kind: "requires",
            pattern: "\\b(?:fix|fixed)\\b",
            problem: "The report does not state the fix.",
          },
          {
            kind: "requires",
            pattern: "\\b(?:verif\\w*|failing|passing)\\b",
            problem: "The report does not say how the fix was verified.",
          },
          {
            kind: "inlined-principles",
            inlined: ["principle-fix-root-causes", "principle-prove-it-works"],
            problem: "The report cites a principle that this phase did not inline.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const bugFix = { name: "process-bug-fix", phases } as const;
