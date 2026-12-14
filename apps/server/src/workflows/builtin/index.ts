// 职责：汇总随产品发布的只读 workflow 定义，交给 WorkflowRuntime 注册并展示。
// 边界：只做静态登记；新增内置定义在本文件汇总，运行时不从磁盘读取它们。
// 不变量：导出顺序稳定，同一 name@version 只出现一次，用户文件不能顶替同名同版本。
import type { WorkflowDefinition } from "../workflow.ts";
import { arena } from "./arena.ts";
import { continueThread } from "./continueThread.ts";
import { greenfield } from "./greenfield.ts";
import { interrogate } from "./interrogate.ts";
import { processPlaybookDefinitions } from "./playbooks/index.ts";
import { recursiveDev } from "./recursiveDev.ts";
import { swarm } from "./swarm.ts";

export const builtinDefinitions: ReadonlyArray<WorkflowDefinition> = [
  continueThread,
  interrogate,
  arena,
  swarm,
  recursiveDev,
  greenfield,
  ...processPlaybookDefinitions,
];
