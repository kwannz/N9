/**
 * 职责：声明在已链接机器上运行命令的 MCP 工具。
 * 边界：只有结构与文案；转发由 `McpToolAccess` 完成，执行在 `LinkedCommands`。
 * 不变量：`environmentId` 必须是 `OrchestratorMcpEnvironmentTarget`，否则调用不会被转发。
 */
import {
  clampedPositiveInt,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as LinkedCommands from "../../../terminal/LinkedCommands.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { MAX_WAIT_TIMEOUT_MS } from "../../threadAccess.ts";

const TerminalRunTool = Tool.make("n9_terminal_run", {
  description:
    "Run one shell command on a linked machine and return its output. Your own shell runs on this machine, not there. Needs full access in this thread and on the link. No input, no state between calls; everything it started ends with it. Longer or multi-step work there: `delegate_task`.",
  parameters: Schema.Struct({
    environmentId: OrchestratorMcpEnvironmentTarget,
    command: TrimmedNonEmptyString.check(Schema.isMaxLength(32_000)),
    cwd: Schema.optional(TrimmedNonEmptyString).annotate({
      description: "Folder on that machine. Default: its home folder.",
    }),
    timeoutMs: Schema.optional(clampedPositiveInt(MAX_WAIT_TIMEOUT_MS)).annotate({
      description: "Default 30000, max 45000.",
    }),
  }),
  success: Schema.Struct({
    /** Null when it timed out. */
    exitCode: Schema.NullOr(Schema.Number),
    stdout: Schema.String,
    stderr: Schema.String,
    /** Only the end of a stream was kept. */
    truncated: Schema.Boolean,
    timedOut: Schema.Boolean,
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    LinkedCommands.LinkedCommands,
  ],
})
  .annotate(Tool.Title, "Run a command on a linked machine")
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedMachineOnly);

export const TerminalToolkit = Toolkit.make(TerminalRunTool);
