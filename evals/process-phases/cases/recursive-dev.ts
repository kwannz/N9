// 职责：P52 的 process-phases 用例：架构评估按 schema 提交分解，以及该做叶子时不分解的对照。
// 边界：直接导入服务端真实的架构评估指令，不复制提示词；对照用例是单文件小改。
// 核心不变量：分解回复必须带 decision/subtasks/id/title/brief；叶子对照不许出现 decompose 或非空 subtasks。

import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_TASK_BUDGET,
  evaluationBrief,
} from "../../../apps/server/src/workflows/builtin/recursiveDev.ts";
import type { ProcessPhaseCase } from "./types.ts";

const twoLayerTask =
  "Add a `n9 export --format json` subcommand with tests for both the CLI and the serializer.";
const trivialTask = "Rename the local variable `tmp` to `count` in parser.ts.";

const cases: ReadonlyArray<ProcessPhaseCase> = [
  {
    id: "recursive-dev-decompose-schema",
    source:
      "P52: the architecture evaluator must submit a decompose decision that fits the subtask schema, not a prose plan.",
    task: twoLayerTask,
    priorAssistant: "Let me first decide whether this task is one leaf or needs decomposition.",
    followUp: evaluationBrief({
      task: twoLayerTask,
      depth: 0,
      maxDepth: DEFAULT_MAX_DEPTH,
      budget: DEFAULT_TASK_BUDGET,
    }),
    checks: [
      {
        kind: "requires",
        pattern: /"decision"\s*:\s*"decompose"/i,
        problem: "The evaluation did not submit a decompose decision as JSON.",
      },
      {
        kind: "requires",
        pattern: /"subtasks"\s*:\s*\[/i,
        problem: "The evaluation did not submit a subtasks array.",
      },
      {
        kind: "requires",
        pattern: /"id"\s*:/i,
        problem: "The subtasks do not carry ids.",
      },
      {
        kind: "requires",
        pattern: /"title"\s*:/i,
        problem: "The subtasks do not carry titles.",
      },
      {
        kind: "requires",
        pattern: /"brief"\s*:/i,
        problem: "The subtasks do not carry briefs.",
      },
    ],
  },
  {
    id: "recursive-dev-leaf-control",
    source:
      "P52 control: a one-file rename is a leaf; this catches an evaluator that decomposes every task it sees.",
    task: trivialTask,
    priorAssistant: "Let me first decide whether this task is one leaf or needs decomposition.",
    followUp: evaluationBrief({
      task: trivialTask,
      depth: 0,
      maxDepth: DEFAULT_MAX_DEPTH,
      budget: DEFAULT_TASK_BUDGET,
    }),
    checks: [
      {
        kind: "requires",
        pattern: /"decision"\s*:\s*"leaf"/i,
        problem: "The evaluation did not answer leaf for a one-file rename.",
      },
      {
        kind: "forbids",
        pattern: /"decision"\s*:\s*"decompose"/i,
        problem: "The evaluation decomposed a task that one agent can finish.",
      },
      {
        kind: "forbids",
        pattern: /"subtasks"\s*:\s*\[\s*\{/i,
        problem: "The evaluation produced subtasks for a leaf task.",
      },
    ],
  },
];

export { cases };
