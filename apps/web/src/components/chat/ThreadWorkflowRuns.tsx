/**
 * 职责：本线程的 workflow 运行列表：进度、用量、审批卡，以及暂停/继续、续跑与带撤回的停止入口。
 * 边界：只读线程投影；写操作只走 dynamicWorkflow 的 approve/deny/pause/resumePaused/resume 与 orchestration.stopWorkflow。
 * 不变量：列表按启动时间排序；只读连接与 guest 链接下 permissionAtom 为假，控制不出现；停止先暂停，3.5s 后或卸载时提交一次。
 */
import { createEnvironmentRpcCommand } from "@n9tools/client-runtime/state/runtime";
import {
  workflowRunControls,
  type WorkflowRunControls,
  type WorkflowRunSummary,
} from "@n9tools/client-runtime/state/subagentRuntime";
import {
  DYNAMIC_WORKFLOW_WS_METHODS,
  DynamicWorkflowRequestError,
  type DynamicWorkflowSavedScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
} from "@n9tools/contracts";
import { formatTokens } from "@n9tools/shared/usageFormat";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { BookmarkPlusIcon, PauseIcon, PlayIcon, SquareIcon, WorkflowIcon } from "lucide-react";
import { useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { CoyoteUndoBanner } from "../CoyoteUndoBanner";
import { saveDynamicWorkflowCommand } from "./dynamicWorkflowCommands";
import { canSaveWorkflowRunAsCommand } from "./dynamicWorkflowUi.logic";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { WorkflowApprovalCard } from "./WorkflowApprovalCard";
import { useWorkflowStopCoyote, WORKFLOW_STOP_GRACE_MS } from "./useWorkflowStopCoyote";

const isDynamicWorkflowRequestError = Schema.is(DynamicWorkflowRequestError);

const resumeDynamicWorkflow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:resume",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowResume,
});

const pauseDynamicWorkflow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:pause",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowPause,
});

const resumePausedDynamicWorkflow = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:dynamic-workflow:resume-paused",
  tag: DYNAMIC_WORKFLOW_WS_METHODS.dynamicWorkflowResumePaused,
});

/** Continue replays the archive, so it only makes sense for an app-owned run that stopped. */
export function canContinueWorkflowRun(entry: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly runId: string | null;
  readonly summary: Pick<WorkflowRunSummary, "workflow">;
}): boolean {
  return workflowRunControls({
    origin: entry.origin,
    runId: entry.runId,
    status: entry.summary.workflow.status,
    paused: entry.summary.workflow.paused,
  }).canContinue;
}

/** In-place pause/resume for the live run; distinct from replayed Continue. */
function useWorkflowRunPauseResume(environmentId: EnvironmentId) {
  const gt = useGT();
  const pauseCommand = useAtomCommand(pauseDynamicWorkflow);
  const resumeCommand = useAtomCommand(resumePausedDynamicWorkflow);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const run = async (runId: string, paused: boolean) => {
    if (pendingId !== null) return;
    setPendingId(runId);
    const result = await (paused
      ? resumeCommand({ environmentId, input: { runId } })
      : pauseCommand({ environmentId, input: { runId } }));
    setPendingId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: paused ? gt`Could not resume workflow` : gt`Could not pause workflow`,
      });
    }
  };
  return {
    pendingId,
    toggle: (runId: string, paused: boolean) => void run(runId, paused),
  };
}

/** Run-level control state for one projected run, ignoring permissions. */
function workflowRunControlsForEntry(entry: ThreadWorkflowRunEntry): WorkflowRunControls {
  return workflowRunControls({
    origin: entry.origin,
    runId: entry.runId,
    status: entry.summary.workflow.status,
    paused: entry.summary.workflow.paused,
  });
}

/** 把一次运行的脚本保存为项目级或个人级命令；成功后递增命令列表版本。 */
function useWorkflowRunSave(environmentId: EnvironmentId) {
  const gt = useGT();
  const command = useAtomCommand(saveDynamicWorkflowCommand);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const save = async (runId: string, scope: DynamicWorkflowSavedScope) => {
    const key = `${runId}:${scope}`;
    if (savingKey !== null) return;
    setSavingKey(key);
    const result = await command({ environmentId, input: { runId, scope } });
    setSavingKey(null);
    if (result._tag === "Failure") {
      const failure = Cause.squash(result.cause);
      toastManager.add({
        type: "error",
        title: gt`Could not save workflow command`,
        description: isDynamicWorkflowRequestError(failure)
          ? (failure.detail ?? failure.reason)
          : String(failure),
      });
      return;
    }
    toastManager.add({
      type: "success",
      title:
        scope === "project"
          ? gt`Saved /${{ name: result.value.name }} to this project`
          : gt`Saved /${{ name: result.value.name }} to your commands`,
    });
  };
  return {
    savingKey,
    save: (runId: string, scope: DynamicWorkflowSavedScope) => void save(runId, scope),
  };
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
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<ThreadWorkflowRunEntry>;
  readonly canOperateWorkflow: boolean;
  readonly stoppingId: string | null;
  readonly resumingId: string | null;
  readonly onStop: (entry: ThreadWorkflowRunEntry) => void;
  readonly onContinue: (runId: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { savingKey, save } = useWorkflowRunSave(props.environmentId);
  const { pendingId, toggle } = useWorkflowRunPauseResume(props.environmentId);
  const pauseForStop = useAtomCommand(pauseDynamicWorkflow, { reportFailure: false });
  const resumeForStop = useAtomCommand(resumePausedDynamicWorkflow, { reportFailure: false });
  const nameOfRun = (runId: string): string => {
    const entry = props.entries.find((candidate) => candidate.runId === runId);
    if (entry === undefined) return runId;
    return entry.summary.workflow.workflowName ?? entry.summary.workflow.title;
  };
  const stopCoyote = useWorkflowStopCoyote({
    pause: async (runId) => {
      const result = await pauseForStop({
        environmentId: props.environmentId,
        input: { runId },
      });
      if (result._tag !== "Failure") return true;
      toastManager.add({ type: "error", title: gt`Could not pause workflow` });
      // A refused pause never landed, so the grace period rolls back instead of stopping later.
      return false;
    },
    resumePaused: (runId) => {
      void resumeForStop({ environmentId: props.environmentId, input: { runId } }).then(
        (result) => {
          if (result._tag === "Failure") {
            toastManager.add({ type: "error", title: gt`Could not resume workflow` });
          }
        },
      );
    },
    stop: (runId) => {
      const entry = props.entries.find((candidate) => candidate.runId === runId);
      if (entry !== undefined) props.onStop(entry);
    },
  });
  if (props.entries.length === 0) return null;
  const requestStop = (entry: ThreadWorkflowRunEntry) => {
    // Only a running dynamic run pauses first; the 3.5s grace lets Undo resume it with no side
    // effect. An approval-pending or already paused run has nothing to pause, so it stops now.
    const running =
      entry.summary.workflow.status === "running" && entry.summary.workflow.paused !== true;
    if (entry.origin === "app_owned" && entry.runId !== null && running) {
      stopCoyote.start(entry.runId);
      return;
    }
    props.onStop(entry);
  };
  return (
    <section
      aria-label={gt`Workflow runs`}
      className="mb-1 flex flex-col gap-0.5 rounded-lg border border-border/60 bg-muted/20 p-1.5"
    >
      <h3 className="px-1 pb-0.5 text-2xs font-medium text-muted-foreground">
        {gt`Workflow runs`}
      </h3>
      {props.entries.map((entry) =>
        entry.origin === "app_owned" &&
        entry.runId !== null &&
        entry.summary.workflow.status === "waiting" &&
        entry.summary.workflow.paused !== true ? (
          <WorkflowApprovalCard
            key={`approval:${entry.runId}`}
            environmentId={props.environmentId}
            runId={entry.runId}
            canOperateWorkflow={props.canOperateWorkflow}
          />
        ) : null,
      )}
      {stopCoyote.armedRunId === null ? null : (
        <CoyoteUndoBanner graceMs={WORKFLOW_STOP_GRACE_MS} onUndo={stopCoyote.undo}>
          {m(msg`Stopping ${{ name: nameOfRun(stopCoyote.armedRunId) }}. Undo keeps it running.`)}
        </CoyoteUndoBanner>
      )}
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {props.entries.map((entry) => {
          const { summary } = entry;
          const workflow = summary.workflow;
          const runId = entry.runId;
          const name = workflow.workflowName ?? workflow.title;
          const controls = workflowRunControlsForEntry(entry);
          const stopping = props.stoppingId === workflow.id;
          const resuming = runId !== null && props.resumingId === runId;
          const paused = workflow.paused === true;
          const toggling = runId !== null && pendingId === runId;
          const canContinue = props.canOperateWorkflow && controls.canContinue;
          const canStop = props.canOperateWorkflow && controls.canStop;
          const canPause = props.canOperateWorkflow && controls.canPause && runId !== null;
          const canResumePaused =
            props.canOperateWorkflow && controls.canResumePaused && runId !== null;
          const canSave =
            props.canOperateWorkflow &&
            canSaveWorkflowRunAsCommand({
              origin: entry.origin,
              runId,
              workflowName: workflow.workflowName ?? workflow.title,
            });
          const saving = runId !== null && savingKey?.startsWith(`${runId}:`) === true;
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
                  <span>
                    {paused ? <T>Paused</T> : threadRelationshipStatusLabel(workflow.status, m)}
                  </span>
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
              {runId !== null && (canPause || canResumePaused) ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      aria-label={
                        paused
                          ? gt`Resume workflow ${{ label: name }}`
                          : gt`Pause workflow ${{ label: name }}`
                      }
                      disabled={pendingId !== null || stopCoyote.armedRunId !== null}
                      onClick={() => toggle(runId, paused)}
                    >
                      {toggling ? (
                        <Spinner size="xs" />
                      ) : paused ? (
                        <PlayIcon aria-hidden className="size-3 fill-current" />
                      ) : (
                        <PauseIcon aria-hidden className="size-3 fill-current" />
                      )}
                    </Button>
                  }
                  label={paused ? <T>Resume workflow</T> : <T>Pause workflow</T>}
                />
              ) : null}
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
              {canSave && runId !== null ? (
                <Menu>
                  <MenuTrigger
                    render={
                      <Button
                        size="icon-micro"
                        variant="ghost"
                        aria-label={gt`Save workflow as command`}
                        disabled={savingKey !== null}
                      >
                        {saving ? (
                          <Spinner size="xs" />
                        ) : (
                          <BookmarkPlusIcon aria-hidden className="size-3" />
                        )}
                      </Button>
                    }
                  />
                  <MenuPopup side="bottom" align="end">
                    <MenuItem onClick={() => save(runId, "project")}>
                      {gt`Save to this project`}
                    </MenuItem>
                    <MenuItem onClick={() => save(runId, "personal")}>
                      {gt`Save to my commands`}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              ) : null}
              {canStop ? (
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost"
                      aria-label={gt`Stop workflow ${{ label: name }}`}
                      disabled={props.stoppingId !== null || stopCoyote.armedRunId !== null}
                      onClick={() => requestStop(entry)}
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
