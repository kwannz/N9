// 职责：内置 refactoring playbook：钉住行为 → 目标形态 → 迁移 → 价值确认 → 报告。
// 边界：只组合 process 契约与 runner；迁移中的 pin 命令由验证者代理重跑。
// 不变量：pin 先通过再迁移；迁移后 pin 仍通过；读者负担变化必须由人确认。

import * as Schema from "effect/Schema";

import type { PhaseDefinition } from "../../process/phase.ts";
import {
  REFACTOR_MIGRATE_BRIEF,
  REFACTOR_PIN_BRIEF,
  REFACTOR_REPORT_BRIEF,
  REFACTOR_TARGET_BRIEF,
  REFACTOR_VALUE_BRIEF,
} from "./briefs.ts";
import { phaseReturns, submission } from "./runner.ts";

const Pin = submission({});

const Target = submission({
  targetShape: Schema.String,
});

const Migrate = submission({
  commit: Schema.String,
});

const Value = submission({
  readerLoad: Schema.String,
});

const Report = submission({
  report: Schema.String,
});

const phases: ReadonlyArray<PhaseDefinition> = [
  {
    id: "pin",
    brief: REFACTOR_PIN_BRIEF,
    returns: phaseReturns(Pin),
    gates: [{ kind: "schema" }, { kind: "rerun", field: "pin", expect: "passes" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "target",
    brief: REFACTOR_TARGET_BRIEF,
    returns: phaseReturns(Target),
    gates: [{ kind: "schema" }],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "migrate",
    brief: REFACTOR_MIGRATE_BRIEF,
    returns: phaseReturns(Migrate),
    gates: [
      // 迁移后必须重跑 pin 阶段通过门禁的同一条钉住命令。
      { kind: "rerun", field: "pin", expect: "passes", sameAs: "pin" },
      { kind: "script", scriptId: "test" },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "value",
    brief: REFACTOR_VALUE_BRIEF,
    returns: phaseReturns(Value),
    gates: [
      {
        kind: "human",
        ask: { title: "Does this refactor reduce reader load enough to keep?", kind: "process" },
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
  {
    id: "report",
    brief: REFACTOR_REPORT_BRIEF,
    returns: phaseReturns(Report),
    gates: [
      {
        kind: "lint",
        rules: [
          {
            kind: "requires",
            pattern: "\\b(?:pin|behavior|migration|reader)\\w*\\b",
            problem: "The report does not cover the pin, migration, or reader-load change.",
          },
          {
            kind: "inlined-principles",
            inlined: ["principle-minimize-reader-load", "principle-subtract-before-you-add"],
            problem: "The report cites a principle that this phase did not inline.",
          },
        ],
      },
    ],
    maxCorrections: 2,
    onExhausted: "escalate-model",
  },
];

export const refactoring = { name: "process-refactoring", phases } as const;
