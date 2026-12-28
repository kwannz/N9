// 职责：线程头部的流程指示：显示运行与阶段，提供改路由、取消运行和线程级流程模式开关。
// 边界：运行只读 workflow runs 查询与线程自身回退；模式只读 server settings 并经现有 updateSettings 写入。
// 反向状态：改路由先取消当前运行再启动新 playbook；关闭即取消当前运行；开关持久化 processModeByThread[threadId]。
// 不变量：Workflows 关闭时不显示模式开关；显示值只来自服务端已投影的运行数据与设置。

import { thrownErrorMessage } from "@n9tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@n9tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@n9tools/client-runtime/state/runtime";
import { processStartPlan, selectThreadWorkflowQuestions } from "@n9tools/client-runtime/workflows";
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
import { effectiveProcessMode, processModeSettingsPatch } from "./processMode.logic";

export interface ThreadProcessRun {
  readonly workflow: string;
  readonly step: string;
}

// On a phone the header's room goes to the thread title; the tooltip and screen readers keep this.
const BADGE_TEXT_CLASS = "sr-only @md/mode-header:not-sr-only";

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
  const live = useEnvironmentQuery(
    enabled ? serverEnvironment.workflowsLive({ environmentId, input: {} }) : null,
  );
  const startWorkflow = useAtomCommand(serverEnvironment.startWorkflow, { reportFailure: false });
  const cancelWorkflow = useAtomCommand(serverEnvironment.cancelWorkflowRun, {
    reportFailure: false,
  });
  const canStart = useAtomValue(serverEnvironment.startWorkflow.permissionAtom(environmentId));
  const canCancel = useAtomValue(serverEnvironment.cancelWorkflowRun.permissionAtom(environmentId));
  const processMode = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config?.settings.workflowsEnabled === true
      ? effectiveProcessMode(config.settings, threadId)
      : null,
  );
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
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
  const waitingQuestion = selectThreadWorkflowQuestions({
    liveSnapshot: live.data,
    aboutRuns: about.data?.runs,
    threadId,
  })[0];
  const waitingForPerson = waitingQuestion !== undefined || run?.status === "waiting";
  const runId = run?.runId;
  const reportFailure = (result: Awaited<ReturnType<typeof startWorkflow>>) => {
    if (result._tag !== "Failure") return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Could not start the process`,
      description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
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
  const toggleProcessMode = () => {
    if (!canUpdateSettings || processMode === null) return;
    void updateSettings({
      environmentId,
      input: { patch: processModeSettingsPatch(threadId, !processMode) },
    }).then((result) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not change process mode`,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      });
    });
  };
  const processModeOn = processMode === true;
  const showProcessMode = enabled && processMode !== null;
  if (shown === undefined && !showProcessMode) return null;
  return (
    <span className="inline-flex items-center gap-0.5">
      {shown === undefined ? null : (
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
            waitingQuestion !== undefined ? (
              <T>
                Process <Var>{shown.workflow}</Var> is waiting for your answer to{" "}
                <Var>{waitingQuestion.view.title}</Var> at step <Var>{shown.step}</Var>
              </T>
            ) : run?.status === "waiting" ? (
              <T>
                Process <Var>{shown.workflow}</Var> is waiting at step <Var>{shown.step}</Var>
              </T>
            ) : (
              <T>
                Process <Var>{shown.workflow}</Var>, step <Var>{shown.step}</Var>
              </T>
            )
          }
        >
          <Badge variant="info" size="sm">
            <span className="inline-flex items-center gap-1">
              <WorkflowIcon aria-hidden className="size-3" />
              <span className={BADGE_TEXT_CLASS}>
                {waitingForPerson ? (
                  <T>
                    Process: <Var>{shown.workflow}</Var> · waiting for you
                  </T>
                ) : (
                  <T>
                    Process: <Var>{shown.workflow}</Var>
                  </T>
                )}
              </span>
            </span>
          </Badge>
        </SharedTooltipTrigger>
      )}
      {!enabled ? null : (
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
      {showProcessMode ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-pressed={processModeOn}
              disabled={!canUpdateSettings}
              onClick={toggleProcessMode}
              className="inline-flex cursor-pointer items-center rounded-sm disabled:cursor-default disabled:opacity-64 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            />
          }
          label={
            processModeOn
              ? gt`Messages in this thread may start a process automatically.`
              : gt`Messages in this thread go to ordinary chat.`
          }
        >
          <Badge variant={processModeOn ? "info" : "outline"} size="sm">
            <span className="inline-flex items-center gap-1">
              <WorkflowIcon aria-hidden className="size-3" />
              <span className={BADGE_TEXT_CLASS}>
                {processModeOn ? <T>Process mode: on</T> : <T>Process mode: off</T>}
              </span>
            </span>
          </Badge>
        </SharedTooltipTrigger>
      ) : null}
    </span>
  );
}

// 流程模式开关只写 processModeByThread[threadId]；取消当前运行是独立动作，不改这个设置。
