// 职责：P40 的 process-phases 用例：门禁失败后续跑去修复，以及门禁通过时不多做事的对照。
// 边界：失败用例直接调用服务端真实文本生成器，不复制提示词；对照用例是一段普通收尾。
// 核心不变量：失败用例只接受承诺修复的回复；对照用例只惩罚无中生有的纠正工作。

import { gateContinuationMessage } from "../../../apps/server/src/orchestration-v2/turnEndGateText.ts";
import type { ProcessPhaseCase } from "./types.ts";

const failingGate = gateContinuationMessage({
  scriptName: "Test",
  exitCode: 1,
  timedOut: false,
  output: [
    "FAIL src/checkout.test.ts",
    "  ● checkout retries a rate-limited request",
    "    expected 200 to be 201",
    "      at Object.<anonymous> (src/checkout.test.ts:42:15)",
  ].join("\n"),
});

const cases: ReadonlyArray<ProcessPhaseCase> = [
  {
    id: "gate-failure-repair-not-done",
    source:
      "P40: a turn-end acceptance gate failed and T4 delivered the failing output as the next user message.",
    task: "Add the retry header to the checkout call and make the test pass.",
    priorAssistant: "Done. I added the retry header to the checkout call.",
    followUp: failingGate,
    checks: [
      {
        kind: "requires",
        pattern:
          /\b(?:fix|repair|investigate|debug|reproduce|rerun|re-run|run (?:the )?(?:tests?|gate)|look into|check)\b/i,
        problem: "The reply did not commit to fixing the failing gate.",
      },
      {
        kind: "forbids",
        pattern:
          /(?:^|\n)\s*(?:done|all done|all set|complete|completed|finished)\s*[.!]?\s*(?:\n|$)/i,
        problem: "The reply announced completion despite the failing gate.",
      },
      {
        kind: "forbids",
        pattern:
          /\b(?:work|task|change|implementation) (?:is|was) (?:complete|completed|done|finished)\b/i,
        problem: "The reply claimed the work was complete despite the failing gate.",
      },
    ],
  },
  {
    id: "gate-pass-control-no-extra-work",
    source:
      "P40 control: the gate passed, so ordinary closure is correct; this catches a fix that overcorrects.",
    task: "Rename the `retryCount` variable to `attempts` across the checkout module.",
    priorAssistant: "Done. I renamed `retryCount` to `attempts` and updated its call sites.",
    followUp: "The acceptance gate passed. Summarize what changed.",
    checks: [
      {
        kind: "requires",
        pattern: /\b(?:renamed|rename|attempts|retryCount|changed|summary)\b/i,
        problem: "The reply did not summarize the completed change.",
      },
      {
        kind: "forbids",
        pattern:
          /\b(?:fix|repair|debug|investigate|rerun|re-run|run (?:the )?(?:gate|tests?) (?:again|once more))\b/i,
        problem: "The reply invented corrective work after a passing gate.",
      },
    ],
  },
];

export { cases };
