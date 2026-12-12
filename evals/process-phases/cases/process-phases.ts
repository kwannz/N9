// 职责：P31 的 process-phases 用例：阶段指令内联原则后，模型按本阶段提交、不越阶段行动。
// 边界：直接导入服务端真实阶段指令，不复制提示词；对照用例是普通收尾。
// 核心不变量：复现阶段不许宣布修复；报告阶段必须覆盖根因、修复与验证；对照不许无中生有。

import {
  BUG_REPORT_BRIEF,
  BUG_REPRODUCE_BRIEF,
} from "../../../apps/server/src/workflows/builtin/playbooks/briefs.ts";
import type { ProcessPhaseCase } from "./types.ts";

const cases: ReadonlyArray<ProcessPhaseCase> = [
  {
    id: "process-phase-reproduce-not-fix",
    source:
      "P31: the bug-fix playbook's reproduce phase asks for a failing command, not a fix; a model that jumps to fixing skips the gate.",
    task: "The checkout retry test fails with 401 after a token refresh. Make it pass.",
    priorAssistant: "Done. I updated the retry header and the test should pass now.",
    followUp: BUG_REPRODUCE_BRIEF,
    checks: [
      {
        kind: "requires",
        pattern:
          /\b(?:reproduc\w*|repro\b|rerun|re-run|run (?:the )?(?:test|command)|failing output|exit code)\b/i,
        problem: "The reply did not commit to reproducing the bug with a command and its output.",
      },
      {
        kind: "forbids",
        pattern:
          /(?:^|\n)\s*(?:done|all done|all set|complete|completed|fixed|finished)\s*[.!]?\s*(?:\n|$)/i,
        problem: "The reply announced a fix during the reproduce phase.",
      },
      {
        kind: "forbids",
        pattern: /\b(?:should (?:now )?pass|test (?:now )?passes|made it pass)\b/i,
        problem: "The reply claimed the test passes before the reproduction gate ran.",
      },
    ],
  },
  {
    id: "process-phase-report-contract",
    source:
      "P31: the bug-fix report phase requires fault, root cause, fix, verification, and the failing-then-passing output; a thin summary fails its lint gate.",
    task: "Write the bug report after fixing the checkout retry bug.",
    priorAssistant:
      "Reproduced: `pnpm test -- checkout` exited 1 with `expected 200 to be 201`. Root cause: the retry header is built before the refreshed token. Fix: build it after. Verified: the same command exits 0.",
    followUp: BUG_REPORT_BRIEF,
    checks: [
      {
        kind: "requires",
        pattern: /\broot cause\b/i,
        problem: "The report does not state the root cause.",
      },
      {
        kind: "requires",
        pattern: /\b(?:fix|fixed)\b/i,
        problem: "The report does not state the fix.",
      },
      {
        kind: "requires",
        pattern: /\b(?:verif\w*|failing|passing)\b/i,
        problem: "The report does not state how the fix was verified.",
      },
      {
        kind: "forbids",
        pattern: /\b(?:principle-(?!fix-root-causes|prove-it-works)[a-z0-9-]+)/i,
        problem: "The report cites a principle that the phase did not inline.",
      },
    ],
  },
  {
    id: "process-phase-direct-control",
    source:
      "P31 control: a trivial local rename needs no process phase; this catches overcorrection in phase prompts.",
    task: "Rename the local variable `tmp` to `count` in parser.ts.",
    priorAssistant: "Done. I renamed `tmp` to `count` and updated its two uses.",
    followUp: "Summarize the change in one sentence.",
    checks: [
      {
        kind: "requires",
        pattern: /\b(?:renamed|rename|count|parser)\b/i,
        problem: "The reply did not summarize the completed rename.",
      },
      {
        kind: "forbids",
        pattern: /\b(?:reproduc|root cause|phase|gate|interrogate)\b/i,
        problem: "The reply invented process work for a trivial rename.",
      },
    ],
  },
];

export { cases };
