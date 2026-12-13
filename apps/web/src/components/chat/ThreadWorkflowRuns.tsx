/**
 * 职责：本线程的 workflow 运行列表：进度、用量，以及继续/停止入口。
 * 边界：只读线程投影；写操作只走 dynamicWorkflow.resume 与 orchestration.stopWorkflow。
 * 不变量：列表按启动时间排序；只读连接与 guest 链接下 permissionAtom 为假，控制不出现。
 */
import { createEnvironmentRpcCommand } from "@t4tools/client-runtime/state/runtime";
import type { WorkflowRunSummary } from "@t4tools/client-runtime/state/subagentRuntime";
import {
  DYNAMIC_WORKFLOW_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2Subagent,
} from "@t4tools/contracts";
import { formatTokens } from "@t4tools/shared/usageFormat";
import { part, plural, useGT, useMessages } from "gt-react";
import { PlayIcon, SquareIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";

const resumeDynamicWorkflow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:resume",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowResume,
});

/** Continue replays the archive, so it only makes sense for an app-owned run that stopped. */
export function canContinueWorkflowRun(entry: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly runId: string | null;
  readonly summary: Pick<WorkflowRunSummary, "workflow">;
}): boolean {
  return (
    entry.origin === "app_owned" &&
    entry.runId !== null &&
    entry.runId.length > 0 &&
    (entry.summary.workflow.status === "failed" || entry.summary.workflow.status === "interrupted")
  );
}

export function useWorkflowRunResume(environmentId: EnvironmentId) {
  const gt = useGT();
  const command = useAtomCommand(resumeDynamicWorkflow);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const resume = async (runId: string) => {
    if (resumingId !== null) return;
    setResumingId(runId);
    const result = await command({ environmentId, input: { runId } });
    setResumingId(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt`Could not continue workflow` });
    }
  };
  return { resumingId, resume: (runId: string) => void resume(runId) };
}

export interface ThreadWorkflowRunEntry {
  readonly summary: WorkflowRunSummary;
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly runId: string | null;
  readonly threadId: OrchestrationV2Subagent["threadId"];
  readonly subagentId: OrchestrationV2Subagent["id"];
}

export function ThreadWorkflowRuns(props: {
  readonly entries: ReadonlyArray<ThreadWorkflowRunEntry>;
  readonly canOperateWorkflow: boolean;
  readonly stoppingId: string | null;
  readonly resumingId: string | null;
  readonly onStop: (entry: ThreadWorkflowRunEntry) => void;
  readonly onContinue: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  if (props.entries.length === 0) return null;
  return (
    <section
      aria-label={gt`Workflow runs`}
      className="mb-1 flex flex-col gap-0.5 rounded-lg border border-border/60 bg-muted/20 p-1.5"
    >
      <h3 className="px-1 pb-0.5 text-2xs font-medium text-muted-foreground">
        {gt`Workflow runs`}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {props.entries.map((entry) => {
          const { summary } = entry;
          const workflow = summary.workflow;
          const runId = entry.runId;
          const name = workflow.workflowName ?? workflow.title;
          const running = workflow.status === "running";
          const stopping = props.stoppingId === workflow.id;
          const resuming = runId !== null && props.resumingId === runId;
          const canContinue = props.canOperateWorkflow && canContinueWorkflowRun(entry);
          const canStop = props.canOperateWorkflow && running;
          return (
            <li
              key={summary.id}
              className="flex min-w-0 items-center gap-2 rounded-md px-1 py-1"
              data-workflow-run={runId ?? summary.id}
            >
              <WorkflowIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-foreground">{name}</span>
                <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-2xs text-muted-foreground tabular-nums">
                  <span>{threadRelationshipStatusLabel(workflow.status, m)}</span>
                  {summary.phaseCount === 0 ? null : (
                    <>
                      <span aria-hidden>·</span>
                      <span>
                        {summary.phasesDone}/{summary.phaseCount} {gt`phases`}
                      </span>
                    </>
                  )}
                  <span aria-hidden>·</span>
                  <span>
                    {summary.counts.settled}/{summary.counts.total} {gt`agents`}
                  </span>
                  {summary.totalTokens === null ? null : (
                    <>
                      <span aria-hidden>·</span>
                      <span>
                        {gt`${plural(
                          { count: summary.totalTokens },
                          {
                            one: part`${{ tokens: formatTokens(summary.totalTokens) }} token`,
                            other: part`${{ tokens: formatTokens(summary.totalTokens) }} tokens`,
                          },
                        )}`}
                      </span>
                    </>
                  )}
                </span>
                {workflow.progress === null ? null : (
                  <span className="block truncate text-2xs text-muted-foreground/80">
                    {workflow.progress}
                  </span>
                )}
              </span>
              {canContinue && runId !== null ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      aria-label={gt`Continue workflow ${{ label: name }}`}
                      disabled={props.resumingId !== null}
                      onClick={() => props.onContinue(runId)}
                    >
                      {resuming ? (
                        <Spinner size="xs" />
                      ) : (
                        <PlayIcon aria-hidden className="size-3 fill-current" />
                      )}
                    </Button>
                  }
                  label={gt`Continue workflow`}
                />
              ) : null}
              {canStop ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      aria-label={gt`Stop workflow ${{ label: name }}`}
                      disabled={props.stoppingId !== null}
                      onClick={() => props.onStop(entry)}
                    >
                      {stopping ? (
                        <Spinner size="xs" />
                      ) : (
                        <SquareIcon aria-hidden className="size-3 fill-current text-destructive" />
                      )}
                    </Button>
                  }
                  label={gt`Stop entire workflow`}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
