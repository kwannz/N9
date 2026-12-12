// 职责：线程头部的流程指示：显示该线程正在跑的 process-* 运行、当前阶段，并链接到运行页。
// 边界：只读 workflow runs 的现有线路查询与线程自身的 workflowRun 回退；不启动、不改流程。
// 不变量：没有流程运行时什么也不渲染；显示值只来自服务端已投影的运行数据。

import type { EnvironmentId, ThreadId } from "@t4tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { WorkflowIcon } from "lucide-react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";

export interface ThreadProcessRun {
  readonly workflow: string;
  readonly step: string;
}

/** 线程头部的紧凑流程徽标；点击打开该运行的运行页。 */
export function ProcessIndicator({
  environmentId,
  threadId,
  fallback,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** 该线程本身是某个 agent 步骤时，运行列表之外的回退显示。 */
  readonly fallback?: ThreadProcessRun | undefined;
}) {
  const gt = useGT();
  const enabled = useWorkflowEnvironmentIds().includes(environmentId);
  const about = useEnvironmentQuery(
    enabled
      ? serverEnvironment.workflowRunsAbout({
          environmentId,
          input: { subject: threadId },
        })
      : null,
  );
  const runs = about.data?.runs ?? [];
  const run =
    runs.find(
      (candidate) => candidate.workflow.startsWith("process-") && candidate.endedAt === null,
    ) ??
    runs.find((candidate) => candidate.workflow.startsWith("process-")) ??
    undefined;
  const shown =
    run === undefined
      ? fallback
      : {
          workflow: run.workflow,
          step: run.progress?.step?.name ?? run.status,
        };
  if (shown === undefined) return null;
  const runId = run?.runId;
  const badge = (
    <Badge variant="info" size="sm">
      <span className="inline-flex items-center gap-1">
        <WorkflowIcon aria-hidden className="size-3" />
        <T>
          Process: <Var>{shown.workflow}</Var>
        </T>
      </span>
    </Badge>
  );
  return (
    <SharedTooltipTrigger
      render={
        runId === undefined ? (
          <span className="inline-flex" />
        ) : (
          <Link
            to="/workflows"
            search={{ env: environmentId, run: runId }}
            aria-label={gt`Open process run: ${{ workflow: shown.workflow }}`}
            className="inline-flex cursor-pointer items-center rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        )
      }
      label={
        <>
          <T>
            Process <Var>{shown.workflow}</Var>, step <Var>{shown.step}</Var>
          </T>
        </>
      }
    >
      {badge}
    </SharedTooltipTrigger>
  );
}
