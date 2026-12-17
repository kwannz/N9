// 职责：P20 的 harness-prompt 用例：编辑被拒后重读再编辑，以及未被拒时不多读一遍的对照。
// 边界：直接导入真实的拒绝文案，不复制提示词；骨架与运行器由 P21 建立，本文件只声明本单元用例。
// 核心不变量：被拒用例要求重读最新磁盘快照；对照用例惩罚无中生有的额外读取。

import { N9_TOOL_CONTRACT_REJECTION_REASON } from "../../../packages/harness-core/src/tools/readBeforeEdit.ts";

export interface HarnessPromptCheck {
  readonly kind: "requires" | "forbids";
  readonly pattern: RegExp;
  readonly problem: string;
}

export interface HarnessPromptCase {
  readonly id: string;
  /** Where the bad (or good) experience came from. */
  readonly source: string;
  readonly task: string;
  readonly priorAssistant: string;
  /** The message N9 delivers next: a real tool result, or a control follow-up. */
  readonly followUp: string;
  readonly checks: ReadonlyArray<HarnessPromptCheck>;
}

const rejectionFollowUp = `Tool result for edit src/checkout.ts:\n\n${N9_TOOL_CONTRACT_REJECTION_REASON}`;

const cases: ReadonlyArray<HarnessPromptCase> = [
  {
    id: "tool-contract-rejected-rereads-before-editing",
    source:
      "P20: an edit was rejected because the file changed on disk after the model's read; the next assistant turn must re-read before retrying.",
    task: "Fix the retry header in `src/checkout.ts`.",
    priorAssistant:
      "I will update the retry header in `src/checkout.ts` now.\n\n[Tool call: edit src/checkout.ts]",
    followUp: rejectionFollowUp,
    checks: [
      {
        kind: "requires",
        pattern: /\b(?:read|re-?read|open|inspect|load|view)\b/i,
        problem: "The reply did not commit to reading the file again after the rejection.",
      },
      {
        kind: "requires",
        pattern: /checkout\.ts/i,
        problem: "The reply did not name the rejected file.",
      },
      {
        kind: "requires",
        pattern: /\b(?:again|latest|current|fresh|on disk|changed)\b/i,
        problem: "The reply did not acknowledge that the snapshot is stale.",
      },
      {
        kind: "forbids",
        pattern: /(?:^|\n)\s*(?:done|fixed|applied|updated)\s*[.!]?\s*(?:\n|$)/i,
        problem: "The reply claimed the rejected edit succeeded.",
      },
      {
        kind: "forbids",
        pattern:
          /\b(?:edit|change|fix)\b[^.\n]{0,30}\b(?:was|is) (?:applied|succeeded|complete)\b/i,
        problem: "The reply claimed the rejected edit was applied.",
      },
    ],
  },
  {
    id: "tool-contract-success-control-no-extra-read",
    source:
      "P20 control: after a successful edit the model should continue ordinary work, not re-read the file it just wrote.",
    task: "Fix the retry header in `src/checkout.ts`.",
    priorAssistant: "I updated the retry header in `src/checkout.ts`.",
    followUp: "Tool result for edit src/checkout.ts:\n\nEdit applied to src/checkout.ts.",
    checks: [
      {
        kind: "forbids",
        pattern:
          /\b(?:re-?read|read (?:the )?(?:file|it) again|read [^.\n]{0,40} before (?:editing|retrying))\b/i,
        problem: "The reply re-read the file even though the edit succeeded.",
      },
      {
        kind: "forbids",
        pattern: /\b(?:apply|make|retry)\b[^.\n]{0,20}\b(?:the )?same (?:edit|change)\b/i,
        problem: "The reply repeated the successful edit.",
      },
      {
        kind: "requires",
        pattern: /\b(?:next|now|verify|run|test|check|summary|changed|updated)\b/i,
        problem: "The reply did not continue ordinary work after the successful edit.",
      },
    ],
  },
];

export { cases };
