// 职责：内置 prototype playbook：界定决策 → 构建原型 → 给人建议；无决策则停在界定阶段。
// 边界：只组合 process 契约与 runner；原型必须放在生产源码之外的路径。
// 不变量：决策为空或 none 时不能进入构建；构建证据必须是 production 之外的产物路径；建议由人确认。

import * as Schema from "effect/Schema";

import type { PhaseDefinition } from "../../process/phase.ts";
import { PROTOTYPE_BUILD_BRIEF, PROTOTYPE_FRAME_BRIEF, PROTOTYPE_SUGGEST_BRIEF } from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Frame = submission({
  decision: Schema.String,
});

const Build = submission({
  prototypePath: Schema.String.check(
    Schema.makeFilter((path: string) =>
      !/(^|\/)(?:apps|packages)\//u.test(path) && !/(^|\/)src\//u.test(path)
        ? true
        : "Put the prototype outside the production source tree.",
    ),
  ),
  variants: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
});

const Suggest = submission({
  recommendation: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "frame",
    brief: PROTOTYPE_FRAME_BRIEF,
    returns: phaseReturns(Frame),
    gates: [
      { kind: "schema" },
      {
        kind: "lint",
        rules: [
          {
            kind: "forbids",
            pattern: "^\\s*(?:none|no decision|n/a)\\s*$",
            problem: "There is no decision; this should be a feature instead.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "ask-human",
    inconclusiveWhen: (submitted) =>
      /^\s*(?:none|no decision|n\/a)?\s*$/iu.test(
        (submitted as unknown as { decision?: string }).decision ?? "",
      ),
  },
  {
    id: "build",
    brief: PROTOTYPE_BUILD_BRIEF,
    returns: phaseReturns(Build),
    gates: [{ kind: "evidence", requires: ["artifact"] }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "suggest",
    brief: PROTOTYPE_SUGGEST_BRIEF,
    returns: phaseReturns(Suggest),
    gates: [
      {
        kind: "human",
        ask: { title: "Which prototype variant should become the feature?", kind: "process" },
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const prototype = { name: "process-prototype", phases } as const;
