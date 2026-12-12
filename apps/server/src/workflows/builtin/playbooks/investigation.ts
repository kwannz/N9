// 职责：内置 investigation playbook：调查 → 报告；调查须带引用，报告走文风 lint。
// 边界：只组合 process 契约与 runner；不执行命令、不读文件。
// 不变量：调查阶段没有 file/line 引用就不通过；报告不得引用未内联的原则。

import * as Schema from "effect/Schema";

import type { PhaseDefinition } from "../../process/phase.ts";
import { INVESTIGATE_BRIEF, INVESTIGATION_REPORT_BRIEF } from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Investigate = submission({
  conclusion: Schema.String,
  ruledOut: Schema.Array(Schema.String),
});

const Report = submission({
  report: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "investigate",
    brief: INVESTIGATE_BRIEF,
    returns: phaseReturns(Investigate),
    gates: [{ kind: "schema" }, { kind: "evidence", requires: ["line"] }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "report",
    brief: INVESTIGATION_REPORT_BRIEF,
    returns: phaseReturns(Report),
    gates: [
      {
        kind: "lint",
        rules: [
          {
            kind: "requires",
            pattern: "\\b(?:finding|evidence|recommend)\\w*\\b",
            problem: "The report does not state a finding, its evidence, or a recommendation.",
          },
          {
            kind: "inlined-principles",
            inlined: ["principle-attack-the-premise", "principle-fix-root-causes"],
            problem: "The report cites a principle that this phase did not inline.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const investigation = { name: "process-investigation", phases } as const;
