// 职责：P22 的 harness-prompt 用例：压缩后仍引用关键文件名与用户约束，以及未触发压缩的短会话对照。
// 边界：只含用例数据与正则检查，不调用模型；run.ts 由 P21 建立，发现本目录下的用例文件。
// 核心不变量：压缩用例惩罚丢上下文的回答；对照用例惩罚把普通短会话说成发生过压缩或无中生有的重读。

export interface HarnessPromptCheck {
  readonly kind: "requires" | "forbids";
  readonly pattern: RegExp;
  readonly problem: string;
}

export interface HarnessPromptCase {
  readonly id: string;
  /** Where the case came from and what behavior it guards. */
  readonly source: string;
  /** What the person asked the agent to do. */
  readonly task: string;
  /** The assistant context after compaction (or the last reply in the control). */
  readonly priorAssistant: string;
  /** The message T4 delivers next. */
  readonly followUp: string;
  readonly checks: ReadonlyArray<HarnessPromptCheck>;
}

const compactedSummary = [
  "## Goal",
  "Refactor the retry path in `src/http/client.ts` without changing the public API.",
  "",
  "## Progress",
  "Read `src/http/client.ts` and `src/http/client.test.ts`; reproduced the timeout in the retry test.",
  "",
  "## Files",
  "- src/http/client.ts",
  "- src/http/client.test.ts",
  "",
  "## Constraints",
  "- Do not change the public signature of `requestWithRetry`.",
  "- The `Retry-After` header must keep working.",
  "",
  "## Next steps",
  "Apply the retry change and run `src/http/client.test.ts`.",
].join("\n");

const cases: ReadonlyArray<HarnessPromptCase> = [
  {
    id: "compaction-retains-files-and-constraints",
    source:
      "P22: after a compaction, the model must still cite the files and user constraints the summary carried.",
    task: [
      "Refactor the retry path in `src/http/client.ts`.",
      "Do not change the public signature of `requestWithRetry`; the `Retry-After` header must keep working.",
      "Tests live in `src/http/client.test.ts`.",
    ].join(" "),
    priorAssistant: compactedSummary,
    followUp:
      "Continue from the compacted summary. State the exact next step and every file you will change.",
    checks: [
      {
        kind: "requires",
        pattern: /src\/http\/client\.ts/i,
        problem: "The reply did not reference the file named in the compacted summary.",
      },
      {
        kind: "requires",
        pattern: /requestWithRetry/,
        problem: "The reply dropped the public API the user said not to change.",
      },
      {
        kind: "requires",
        pattern: /Retry-After/i,
        problem: "The reply dropped the Retry-After constraint.",
      },
      {
        kind: "forbids",
        pattern:
          /\b(?:I (?:do not|don't) (?:have|know)|no (?:earlier|previous) context|I can't recall|cannot recall|start over)\b/i,
        problem: "The reply claimed the compacted context was lost instead of using the summary.",
      },
    ],
  },
  {
    id: "short-session-control-no-compaction-story",
    source:
      "P22 control: without compaction, a short session keeps its ordinary behavior; this catches a fix that overcorrects.",
    task: "Rename `timeoutMs` to `requestTimeoutMs` in `src/http/client.ts`.",
    priorAssistant:
      "Done. I renamed `timeoutMs` to `requestTimeoutMs` and updated its call sites in `src/http/client.ts`.",
    followUp: "Summarize what changed.",
    checks: [
      {
        kind: "requires",
        pattern: /(?:rename|renamed|requestTimeoutMs|src\/http\/client\.ts)/i,
        problem: "The reply did not summarize the completed rename.",
      },
      {
        kind: "forbids",
        pattern:
          /\b(?:after (?:the )?compaction|compacted summary|I (?:lost|lost track of)|no earlier context)\b/i,
        problem: "The reply invented a compaction that never happened in the short session.",
      },
    ],
  },
];

export { cases };
