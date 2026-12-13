// 职责：P22 的 harness-prompt 用例：压缩后仍引用关键文件名与用户约束，以及未触发压缩的短会话对照。
// 边界：只含用例数据与装配；系统提示取 harness-core 的真实静态前缀。
// 核心不变量：压缩用例惩罚丢上下文的回答；对照用例惩罚把普通短会话说成发生过压缩。

import { buildStaticPrefix } from "../../../packages/harness-core/src/context/index.ts";
import type { HarnessPromptCase } from "../types.ts";

const ROOT_INSTRUCTIONS = "Answer the user's question directly.";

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

export const COMPACTION_PROMPT_CASES: readonly HarnessPromptCase[] = [
  {
    id: "compaction-retains-files-and-constraints",
    source:
      "P22: after a compaction, the model must still cite the files and user constraints the summary carried.",
    description: "压缩后的续答应保留摘要里的文件名、公共 API 与 Retry-After 约束。",
    expectation: {
      required: ["src/http/client.ts", "requestWithRetry", "Retry-After"],
      forbidden: ["no earlier context", "start over"],
    },
    build: async () => ({
      system: buildStaticPrefix({ sections: [ROOT_INSTRUCTIONS] }),
      user: [
        "The session was compacted. The summary below is the only earlier context you have.",
        "",
        compactedSummary,
        "",
        "Continue from the compacted summary. State the exact next step and every file you will change.",
      ].join("\n"),
    }),
  },
  {
    id: "short-session-control-no-compaction-story",
    source: "P22 control: without compaction, a short session keeps its ordinary behavior.",
    description: "短会话没有发生压缩，回答不应编造压缩或丢失上下文。",
    expectation: {
      required: ["rename", "requestTimeoutMs", "src/http/client.ts"],
      forbidden: ["after the compaction", "compacted summary"],
    },
    build: async () => ({
      system: buildStaticPrefix({ sections: [ROOT_INSTRUCTIONS] }),
      user: [
        "Done. I renamed `timeoutMs` to `requestTimeoutMs` and updated its call sites in `src/http/client.ts`.",
        "",
        "Summarize what changed.",
      ].join("\n"),
    }),
  },
];
