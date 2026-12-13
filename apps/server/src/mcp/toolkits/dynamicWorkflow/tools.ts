// 职责：声明模型侧唯一的动态 workflow 工具 t4_dynamic_workflow（发起运行，并按需返回作者指南）。
// 边界：只在开启 Labs、准入通过的非 Claude 线程里可见；脚本生命周期由 DynamicWorkflowService 负责。
// 不变量：同一工具既取指南又发起运行；guide 调用不产生运行，发起与续跑都必须带线程身份。

import {
  DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS,
  DynamicWorkflowApproval,
  DynamicWorkflowRunStatus,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t4tools/contracts";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as DynamicWorkflowService from "../../../dynamicWorkflows/DynamicWorkflowService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/**
 * 可见性只读请求 fiber 上的调用范围：范围里的 dynamicWorkflows 已由 /mcp 按
 * Labs、驱动类型与 C11 结论算好。发现与调用都走这一条判断。
 */
export const dynamicWorkflowToolVisible = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return (
    scope !== undefined &&
    scope.thread !== undefined &&
    scope.thread.subagent !== true &&
    scope.dynamicWorkflows === true
  );
};

const DynamicWorkflowTool = Tool.make("t4_dynamic_workflow", {
  description:
    "Run a JavaScript orchestration script that fans work out to subagents in the background. Call with `guide: true` first to get the authoring guide; the guide is returned by this same tool and is not part of the standing tool list. Start with `script` (inline JS), `scriptPath` (an absolute .js file), `name` (a saved command such as `triage-issues`, looked up in the project's .claude/workflows and then the user's personal workflows), or `resumeFromRunId`; `scriptPath` wins over `script` and `name`. When the user writes `/name ...`, call this tool with that `name` and put what follows into structured `args`. `args` reaches the script unchanged; `thread` defaults to this thread. Returns the run id and the saved script path immediately; the result returns to this thread when the run finishes.",
  parameters: Schema.Struct({
    guide: Schema.optional(
      Schema.Boolean.annotate({
        description: "Return the authoring guide instead of starting a run.",
      }),
    ),
    script: Schema.optional(
      Schema.String.check(Schema.isMaxLength(DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS)),
    ),
    scriptPath: Schema.optional(
      Schema.String.annotate({ description: "Absolute path to a .js workflow file." }),
    ),
    name: Schema.optional(TrimmedNonEmptyString),
    args: Schema.optional(Schema.Json),
    thread: Schema.optional(ThreadId),
    resumeFromRunId: Schema.optional(
      Schema.String.annotate({
        description:
          "Resume this run; changed `script` or `scriptPath` replays from the first change.",
      }),
    ),
  }),
  success: Schema.Struct({
    guide: Schema.optional(Schema.String),
    runId: Schema.optional(Schema.String),
    scriptPath: Schema.optional(Schema.String),
    status: Schema.optional(DynamicWorkflowRunStatus),
    approval: Schema.optional(DynamicWorkflowApproval),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    DynamicWorkflowService.DynamicWorkflowService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Run a dynamic workflow")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, dynamicWorkflowToolVisible);

export const DynamicWorkflowToolkit = Toolkit.make(DynamicWorkflowTool);
