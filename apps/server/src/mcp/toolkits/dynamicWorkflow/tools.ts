// 职责：声明模型侧唯一的动态 workflow 工具 n9_dynamic_workflow（发起运行，并按需返回作者指南）。
// 边界：只在开启 Labs 且准入通过的线程里可见（Claude 线程也算，D14 覆写）；脚本生命周期由服务负责。
// 不变量：同一工具既取指南又发起运行；guide 调用不产生运行，发起与续跑都必须带线程身份。

import {
  DYNAMIC_WORKFLOW_SCRIPT_MAX_CHARS,
  DynamicWorkflowApproval,
  DynamicWorkflowRunStatus,
  OrchestratorMcpFailure,
  ThreadId,
  TrimmedNonEmptyString,
} from "@n9tools/contracts";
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

const DynamicWorkflowTool = Tool.make("n9_dynamic_workflow", {
  description:
    "Run a JavaScript workflow that fans work out to subagents in the background. Call `guide: true` first for the authoring guide (returned here, not listed). Start with `script`, `scriptPath` (absolute .js), `name` (saved command in project .claude/workflows or personal workflows), or `resumeFromRunId`; `scriptPath` wins over `script`/`name`. Put `/name` arguments in `args`; `thread` defaults here. Returns runId and scriptPath; the result returns when the run finishes. Use `getRunId` to read a run's full result.",
  parameters: Schema.Struct({
    guide: Schema.optional(
      Schema.Boolean.annotate({
        description: "Return the authoring guide instead of starting a run.",
      }),
    ),
    getRunId: Schema.optional(
      Schema.String.annotate({
        description: "Read this run's full result instead of starting a run.",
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
    result: Schema.optional(Schema.Json),
    error: Schema.optional(Schema.String),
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
