// 职责：线程头部的流程指示：显示该线程正在跑的 process-* 运行、当前阶段，并可改路由或关闭。
// 边界：只读 workflow runs 的现有线路查询与线程自身的 workflowRun 回退；启动/取消走 client-runtime 命令。
// 反向状态：改路由先取消当前运行再启动新 playbook；关闭即取消当前运行；线程级关闭未持久化（见文末注释）。
// 不变量：没有流程运行时什么也不渲染；显示值只来自服务端已投影的运行数据。

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t4tools/contracts";
import { squashAtomCommandFailure } from "@t4tools/client-runtime/state/runtime";
import { processStartPlan } from "@t4tools/client-runtime/workflows";
import { Link } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { ChevronDownIcon, WorkflowIcon } from "lucide-react";

import { randomUUID } from "~/lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Menu, MenuItem, MenuItemLabel, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { useWorkflowEnvironmentIds } from "../workflows/useWorkflowEnvironmentIds";
import { PROCESS_COMMAND_ENTRIES } from "./processCommand";

export interface ThreadProcessRun {
  readonly workflow: string;
  readonly step: string;
}

/** 线程头部的紧凑流程徽标；点击打开该运行的运行页，旁边的菜单改路由或关闭流程。 */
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
  const startWorkflow = useAtomCommand(serverEnvironment.startWorkflow, { reportFailure: false });
  const cancelWorkflow = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    reportFailure: false,
  });
  const canStart = useAtomValue(serverEnvironment.startWorkflow.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const runs = about.data?.runs ?? [];
  const activeRuns = runs.filter(
    (candidate) => candidate.workflow.startsWith("process-") && candidate.endedAt === null,
  );
  const run = activeRuns[0] ?? runs.find((candidate) => candidate.workflow.startsWith("process-"));
  const shown =
    run === undefined
      ? fallback
      : {
          workflow: run.workflow,
          step: run.progress?.step?.name ?? run.status,
        };
  if (shown === undefined) return null;
  const runId = run?.runId;
  const reportFailure = (result: Awaited<ReturnType<typeof startWorkflow>>) => {
    if (result._tag !== "Failure") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not start the process`,
      description: error instanceof Error ? error.message : gt`An error occurred.`,
    });
  };
  const changeRoute = (route: string) => {
    const plan = processStartPlan({
      route,
      threadId,
      idempotencyKey: `${threadId}:${randomUUID()}`,
    });
    if (plan === undefined) return;
    void (async () => {
      // One process per thread: every old run stops before the new playbook's first phase queues.
      if (canCancel) {
        await Promise.all(
          activeRuns.map((active) =>
            cancelWorkflow({ environmentId, input: { runId: active.runId } }),
          ),
        );
      }
      reportFailure(await startWorkflow({ environmentId, input: plan }));
    })();
  };
  const turnOff = () => {
    if (!canCancel || activeRuns.length === 0) return;
    void Promise.all(
      activeRuns.map((active) => cancelWorkflow({ environmentId, input: { runId: active.runId } })),
    ).then((results) => {
      if (results.every((result) => result._tag !== "Failure")) return;
      toastManager.add({ type: "error", title: gt`Could not stop workflow` });
    });
  };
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
    <span className="inline-flex items-center gap-0.5">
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
      {run === undefined ? null : (
        <Menu>
          <MenuTrigger
            render={
              <button
                type="button"
                aria-label={gt`Process`}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <ChevronDownIcon aria-hidden className="size-3" />
          </MenuTrigger>
          <MenuPopup align="start" side="bottom">
            {PROCESS_COMMAND_ENTRIES.map((entry) => (
              <MenuItem
                key={entry.route}
                disabled={!canStart}
                onClick={() => changeRoute(entry.route)}
              >
                <MenuItemLabel>{entry.command}</MenuItemLabel>
              </MenuItem>
            ))}
            <MenuSeparator />
            <MenuItem disabled={!canCancel || activeRuns.length === 0} onClick={turnOff}>
              <MenuItemLabel>{gt`Turn off`}</MenuItemLabel>
            </MenuItem>
          </MenuPopup>
        </Menu>
      )}
    </span>
  );
}

// 线程级“关闭流程模式”没有持久化字段：P31 只在显式命令上启动流程，所以关闭=取消当前运行；
// 下一次显式命令会再次启动。要按线程长期关闭，需在 orchestrationV2 线程状态上加字段与迁移。
