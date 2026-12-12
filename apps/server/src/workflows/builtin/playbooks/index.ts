// 职责：汇总 7 个内置流程 playbook，并把 spec 变成随产品发布的只读 workflow 定义。
// 边界：只做静态登记；定义顺序稳定，name@version 唯一，用户文件不能顶替。
// 不变量：首批恰好 7 个 playbook；新增或改名必须同步 process-routing 评测与运行页。

import type { WorkflowDefinition } from "../../workflow.ts";
import { bugFix } from "./bugFix.ts";
import { feature } from "./feature.ts";
import { figureItOut } from "./figureItOut.ts";
import { investigation } from "./investigation.ts";
import { perfIssue } from "./perfIssue.ts";
import { prototype } from "./prototype.ts";
import { refactoring } from "./refactoring.ts";
import { type ProcessPlaybookSpec, defineProcessPlaybook } from "./runner.ts";

/** 首批 7 个 playbook；与 plan 3.2 的表格一一对应。 */
export const PROCESS_PLAYBOOKS: ReadonlyArray<ProcessPlaybookSpec> = [
  investigation,
  bugFix,
  feature,
  refactoring,
  perfIssue,
  prototype,
  figureItOut,
];

export const processPlaybookDefinitions: ReadonlyArray<WorkflowDefinition> =
  PROCESS_PLAYBOOKS.map(defineProcessPlaybook);
