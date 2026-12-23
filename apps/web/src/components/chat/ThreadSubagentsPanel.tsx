/**
 * 职责：右侧子代理面板：本线程的运行列表、workflow 阶段与代理行，以及暂停/继续、停止/重启与续跑入口。
 * 边界：只消费线程投影与 orchestration 命令；服务端仍是运行状态与权限的权威。
 * 不变量：控制只在 permissionAtom 为真时出现；筛选只裁剪可见行，不改变运行本身。
 */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  sideThreadComposer,
  sideThreadKindOf,
  type SideThreadOpenIntent,
} from "@n9tools/client-runtime/side-thread";
import { threadKey } from "@n9tools/client-runtime/state/entities";
import {
  formatSubagentDisplayTitle,
  resolveSubagentMetadata,
  subagentCardDetail,
  subagentDetailPreview,
  summarizeSubagentStatuses,
} from "@n9tools/client-runtime/state/subagent-display";
import {
  canRestartWorkflowAgent,
  canStopWorkflowAgent,
  countWorkflowAgents,
  deriveWorkflowRunSummaries,
  estimateWorkflowTokens,
  filterWorkflowGroup,
  isActiveSubagentStatus,
  isTerminalSubagentStatus,
  isUltracodeEnabled,
  projectedSubagentsToRuntime,
  promptTitle,
  summarizeWorkflowGroup,
  workflowGroupMembers,
  workflowLargeRunNotice,
  workflowMemberModelSelection,
  workflowMemberWindow,
  WORKFLOW_MEMBER_PAGE_SIZE,
  type RuntimeSubagent,
  type WorkflowAgentStatusFilter,
} from "@n9tools/client-runtime/state/subagentRuntime";
import {
  deriveThreadSubagentsOverview,
  type ThreadSubagentOverviewRow,
} from "@n9tools/client-runtime/state/thread-subagents";
import { subagentRequest, threadFamilyRead } from "@n9tools/client-runtime/state/threads";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadId,
} from "@n9tools/contracts";
import { deriveSubagentElapsedMs } from "@n9tools/shared/orchestrationTiming";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  BotIcon,
  ChevronDownIcon,
  GitBranchIcon,
  GitForkIcon,
  PauseIcon,
  PlayIcon,
  RotateCcwIcon,
  SquareIcon,
} from "lucide-react";
import { createContext, Fragment, use, useState, type ReactNode } from "react";

import { formatTokens } from "@n9tools/shared/usageFormat";

import { RelativeTime } from "~/components/RelativeTime";
import { useSideThreadTrigger } from "~/hooks/useSideThreadTrigger";
import { openSideThread } from "~/lib/sideChatPane";
import { cn } from "~/lib/utils";
import { requestWorkspaceFocus } from "~/lib/workspaceFocus";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import {
  readThreadShell,
  useDescendantSubagentShells,
  useHiddenThreadKeys,
  useProjects,
  useQuietThreadProjection,
  useQuietThreadShell,
  useReopenedRemoteTasks,
  useServerConfigs,
} from "~/state/entities";
import { useEnvironment, useEnvironmentProviders } from "~/state/environments";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment, threadFamilies } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ThreadHoverCardPopup } from "../ThreadHoverCard";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { MiddleTruncate } from "../ui/middle-truncate";
import { ScrollArea } from "../ui/scroll-area";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { SubagentTooltipContent } from "./SubagentTooltipContent";
import { phaseElapsed, WorkflowAgentFilterBar } from "./ThreadLineageWorkflowRow";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import {
  ThreadWorkflowRuns,
  useWorkflowRunResume,
  type ThreadWorkflowRunEntry,
} from "./ThreadWorkflowRuns";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";
import {
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
  type PanelSubagentStopTarget,
} from "./threadSubagentsPanel.logic";

const ROW_CLASS =
  "group/subagent-row relative flex w-full items-center gap-2.5 rounded-md py-1.5 pr-1.5 text-left transition-colors hover:bg-accent/60";
const HOVER_HIDE_CLASS =
  "transition-opacity group-hover/subagent-row:opacity-0 group-has-[[data-subagent-action]:focus-visible]/subagent-row:opacity-0 pointer-coarse:opacity-0";
const TRIGGER_CLASS =
  "flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70";

interface PanelCtxValue {
  readonly threadRef: ScopedThreadRef;
  readonly currentThread: Pick<
    OrchestrationV2ThreadShell,
    "projectId" | "worktreePath" | "branch" | "modelSelection"
  > | null;
  readonly currentProject: ReturnType<typeof useProjects>[number] | undefined;
  readonly projects: ReadonlyArray<ReturnType<typeof useProjects>[number]>;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>;
  readonly openSurfaceIds: ReadonlySet<string>;
  readonly workflowMemberDescendants: ReadonlyMap<
    ThreadId,
    ReadonlyArray<ThreadSubagentOverviewRow>
  >;
  readonly stoppingId: string | null;
  readonly canOperate: boolean;
  readonly canOperateWorkflow: boolean;
  readonly openSideThread: (threadId: ThreadId, intent: SideThreadOpenIntent) => void;
  readonly openInMain: (threadId: ThreadId) => void;
  readonly stopTarget: (stopKey: string, target: PanelSubagentStopTarget) => void;
  /** 原位暂停/继续与单代理停止/重启；全部走 dynamicWorkflow 的受权限控制的 RPC。 */
  readonly workflowRunAction: (
    actionKey: string,
    input: {
      readonly runId: string;
      readonly action: "pause" | "resume" | "stopAgent" | "restartAgent";
      readonly agentIndex?: number | undefined;
    },
  ) => void;
}

const PanelCtx = createContext<PanelCtxValue | null>(null);

function nonEmptyTitle(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

function formatCompactPreview(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .replace(/^Requested model [^;\n]+;\s*the provider reported running [^.\n]+\.\s*/i, "")
    // Brackets that are no link are matched and kept whole, up to the last `](` that the same
    // whitespace breaks: retrying from each `[` is quadratic.
    .replace(
      /\[([^\]]+)(?:$|\](?:(\([^)\s]*(?:\)|$))|\((?:[^)\s]*\]\()?)?)/g,
      (match, label: string, destination?: string) => (destination === undefined ? match : label),
    )
    .replace(/[*`#]+/g, "")
    .trim();
  return subagentCardDetail(cleaned.length > 0 ? cleaned : raw);
}

function focusOpenedPanelThread(parentRef: ScopedThreadRef, childThreadId: ThreadId) {
  const kind = sideThreadKindOf(
    readThreadShell(scopeThreadRef(parentRef.environmentId, childThreadId))?.source ?? null,
  );
  requestWorkspaceFocus(
    kind !== null && sideThreadComposer(kind) === "composer"
      ? {
          area: "panel",
          selector: `[data-side-chat-pane="${CSS.escape(childThreadId)}"] [data-workspace-area="composer"] [contenteditable="true"]`,
        }
      : { area: "panel" },
  );
}

function RowActionButton(props: {
  readonly label: string;
  readonly tooltip?: ReactNode;
  readonly disabled?: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          data-subagent-action=""
          variant="ghost"
          size="icon-micro"
          aria-label={props.label}
          disabled={props.disabled}
          onClick={(event) => {
            event.stopPropagation();
            props.onClick();
          }}
          className="relative"
        >
          {props.children}
        </Button>
      }
      label={props.tooltip ?? props.label}
    />
  );
}

function SubagentRowTrailing(props: {
  readonly status: ThreadSubagentOverviewRow["status"];
  readonly active: boolean;
  readonly attention?: string | null;
  readonly timing: ReturnType<typeof toSubagentElapsedInput>;
}) {
  const m = useMessages();
  const failed = props.status === "failed";
  const hasElapsed = deriveSubagentElapsedMs(props.timing, 0) !== null;
  const showLabel = props.active || failed || Boolean(props.attention) || !hasElapsed;
  return (
    <span
      className={cn(
        "flex items-center gap-1",
        props.attention || props.active
          ? "text-info"
          : failed
            ? "text-destructive"
            : "text-muted-foreground",
      )}
    >
      {showLabel ? (
        <span className={props.attention ? "font-medium" : undefined}>
          {props.attention ?? threadRelationshipStatusLabel(props.status, m)}
        </span>
      ) : null}
      {hasElapsed ? (
        <>
          {props.active || failed || props.attention ? <span aria-hidden>·</span> : null}
          <span className="text-muted-foreground">
            <AgentElapsed agent={props.timing} compact />
          </span>
        </>
      ) : null}
    </span>
  );
}

function SubagentRowLayout(props: {
  readonly rowId?: string;
  readonly depth: number;
  readonly rail?: boolean;
  readonly avatar: ReactNode;
  readonly title: string;
  readonly titleBadge?: ReactNode;
  readonly trailing?: ReactNode;
  readonly meta?: ReactNode;
  readonly updatedAt?: string | null;
  readonly tooltip?: ReactNode;
  readonly triggerProps?: Record<string, unknown> | null;
  readonly endAccessory?: ReactNode;
  readonly actions?: ReactNode;
}) {
  const clampedDepth = Math.min(props.depth, 3);
  const hasActions = Boolean(props.actions);
  const body = (
    <>
      {props.avatar}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-sm font-medium text-foreground">
            {props.title}
          </span>
          {props.titleBadge}
          {props.trailing ? (
            <span
              className={cn(
                "ml-auto flex shrink-0 items-center gap-1 text-2xs tabular-nums",
                hasActions && HOVER_HIDE_CLASS,
              )}
            >
              {props.trailing}
            </span>
          ) : null}
        </span>
        {props.meta || props.updatedAt ? (
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden text-2xs text-muted-foreground">
            {props.meta}
            {props.updatedAt ? (
              <span
                className={cn(
                  "ml-auto shrink-0 whitespace-nowrap tabular-nums",
                  hasActions && HOVER_HIDE_CLASS,
                )}
              >
                <RelativeTime timestamp={props.updatedAt} />
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </>
  );
  return (
    <div
      data-subagent-panel-row={props.rowId}
      className={ROW_CLASS}
      style={{ paddingLeft: `${0.5 + clampedDepth * 1.25}rem` }}
    >
      {props.rail ? (
        <span aria-hidden className="-ml-2 h-7 w-px shrink-0 bg-border/70" />
      ) : clampedDepth > 0 ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-0 h-1/2 w-2 rounded-bl-sm border-b border-l border-border/70"
          style={{ left: `${1.25 + (clampedDepth - 1) * 1.25}rem` }}
        />
      ) : null}
      {props.tooltip ? (
        <Tooltip>
          <TooltipTrigger
            delay={300}
            render={
              props.triggerProps ? (
                <button type="button" {...props.triggerProps} className={TRIGGER_CLASS} />
              ) : (
                <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left" />
              )
            }
          >
            {body}
          </TooltipTrigger>
          {props.tooltip}
        </Tooltip>
      ) : props.triggerProps ? (
        <button type="button" {...props.triggerProps} className={TRIGGER_CLASS}>
          {body}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">{body}</div>
      )}
      {props.endAccessory}
      {props.actions ? (
        <span
          className={cn(
            "absolute top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-r-md bg-background py-0.5 pr-0.5 pl-4",
            props.endAccessory ? "right-9" : "right-1",
            "[mask-image:linear-gradient(to_right,transparent,black_1rem)]",
            "pointer-events-none opacity-0 group-hover/subagent-row:pointer-events-auto group-hover/subagent-row:opacity-100",
            "has-[[data-subagent-action]:focus-visible]:pointer-events-auto has-[[data-subagent-action]:focus-visible]:opacity-100",
            "pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
          )}
        >
          <span aria-hidden className="absolute inset-0 bg-accent/60" />
          {props.actions}
        </span>
      ) : null}
    </div>
  );
}

function RemoteSubagentRow(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly subagent: OrchestrationV2Subagent & {
    readonly remoteChild: NonNullable<OrchestrationV2Subagent["remoteChild"]>;
  };
}) {
  const ctx = use(PanelCtx)!;
  const gt = useGT();
  const trigger = useSideThreadTrigger();
  const { row, subagent } = props;
  const { remoteChild } = subagent;
  const childRef = scopeThreadRef(remoteChild.environmentId, remoteChild.threadId);
  const childShell = useQuietThreadShell(childRef);
  const connected = useEnvironment(remoteChild.environmentId)?.connection.phase === "connected";
  const titles = useEnvironmentQuery(
    connected && childShell === null
      ? orchestrationEnvironment.threadTitles({
          environmentId: childRef.environmentId,
          input: { threadIds: [childRef.threadId] },
        })
      : null,
  );
  const title = formatSubagentDisplayTitle(
    nonEmptyTitle(childShell?.title) ??
      nonEmptyTitle(titles.data?.[childRef.threadId]) ??
      nonEmptyTitle(subagent.title) ??
      gt`Subagent`,
  );
  const opener = useLinkedThreadOpener(ctx.threadRef, remoteChild, title);
  const provider = ctx.providersByEnvironment
    .get(remoteChild.environmentId)
    ?.find((entry) => entry.instanceId === subagent.providerInstanceId);
  const preview = formatCompactPreview(subagentDetailPreview(subagent));

  return (
    <li className="list-none">
      <SubagentRowLayout
        rowId={row.key}
        depth={row.depth}
        avatar={
          <EnvironmentSubagentAvatar
            environmentId={ctx.threadRef.environmentId}
            providerInstanceId={subagent.providerInstanceId}
            driver={provider?.driver}
            remote={remoteChild}
            status={row.status}
          />
        }
        title={title}
        titleBadge={
          <span className="shrink-0 text-2xs text-muted-foreground">
            <T>
              on <Var>{remoteChild.label}</Var>
            </T>
          </span>
        }
        trailing={
          <SubagentRowTrailing
            status={row.status}
            active={row.active}
            timing={toSubagentElapsedInput(row)}
          />
        }
        meta={
          preview ? (
            <span
              className={cn(
                "min-w-0 flex-1 truncate",
                row.status === "failed" ? "text-destructive/90" : "text-muted-foreground/85",
              )}
            >
              {preview}
            </span>
          ) : null
        }
        updatedAt={!row.active && row.updatedAt ? DateTime.formatIso(row.updatedAt) : null}
        triggerProps={opener ? trigger(opener.open, { panel: opener.mode === "linked" }) : null}
        tooltip={
          <TooltipPopup side="left">
            <span className="block font-medium">{title}</span>
            <span className="block text-muted-foreground">
              {opener?.mode === "linked"
                ? gt`Read the thread on ${{ label: remoteChild.label }}`
                : gt`Open on ${{ label: remoteChild.label }}`}
            </span>
          </TooltipPopup>
        }
      />
    </li>
  );
}

function SubagentRowItem(props: {
  readonly row: ThreadSubagentOverviewRow;
  readonly depthOverride?: number;
}) {
  const ctx = use(PanelCtx)!;
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const { row } = props;
  const { subagent, rawSubagent, childShell, childThreadId, workflowGroup, status, active } = row;
  const depth = props.depthOverride ?? row.depth;
  const [workflowExpanded, setWorkflowExpanded] = useState(
    workflowGroup !== null && row.subtreeActive,
  );
  const [phaseOpen, setPhaseOpen] = useState<ReadonlyMap<number, boolean>>(() => new Map());
  const [agentFilter, setAgentFilter] = useState<WorkflowAgentStatusFilter>("all");
  const [memberPages, setMemberPages] = useState<ReadonlyMap<number, number>>(() => new Map());

  if (subagent?.remoteChild !== undefined) {
    return (
      <RemoteSubagentRow row={row} subagent={{ ...subagent, remoteChild: subagent.remoteChild }} />
    );
  }

  const title = formatSubagentDisplayTitle(
    nonEmptyTitle(workflowGroup?.workflow.workflowName) ??
      nonEmptyTitle(childShell?.title) ??
      nonEmptyTitle(subagent?.title) ??
      (subagent && subagent.prompt.trim().length > 0 ? promptTitle(subagent.prompt) : null) ??
      gt`Subagent`,
  );
  const childSelection =
    subagent?.origin === "app_owned" ? childShell?.modelSelection : subagent?.modelSelection;
  const providerInstanceId =
    childSelection?.instanceId ?? subagent?.providerInstanceId ?? childShell?.providerInstanceId;
  const provider = ctx.providers?.find((entry) => entry.instanceId === providerInstanceId);
  const driver = provider?.driver ?? subagent?.driver;
  const childProject = ctx.projects.find((project) => project.id === childShell?.projectId);
  const metadata = resolveSubagentMetadata(
    {
      model: subagent?.model ?? null,
      modelSelection: childSelection ?? childShell?.modelSelection,
      provider,
      parentThread: ctx.currentThread,
      childThread: childShell,
      parentProject: ctx.currentProject,
      childProject,
    },
    m,
  );
  const modelLabel = metadata.modelSlug !== null ? metadata.modelLabel : null;
  const branchLabel =
    childShell?.branch && childShell.branch !== ctx.currentThread?.branch
      ? childShell.branch
      : null;
  const failed = status === "failed";
  const attentionKind = childShell === null ? null : subagentRequest(childShell);
  const attention =
    attentionKind === "approval"
      ? gt`Needs approval`
      : attentionKind === "user_input"
        ? gt`Needs input`
        : null;
  const preview = formatCompactPreview(
    (subagent ? subagentDetailPreview(subagent) : null) ??
      (childShell?.latestVisibleMessage?.role === "assistant"
        ? childShell.latestVisibleMessage.text
        : null),
  );
  const timing = toSubagentElapsedInput(row);
  const hasElapsed = deriveSubagentElapsedMs(timing, 0) !== null;
  const stopTarget =
    resolvePanelSubagentStopTarget({
      subagent: rawSubagent ?? subagent,
      childThreadId,
      childThread: childShell,
      active,
      canOperate: ctx.canOperate,
      canOperateWorkflow: ctx.canOperateWorkflow,
    }) ??
    (rawSubagent?.origin === "app_owned" &&
    rawSubagent.workflow !== undefined &&
    (status === "running" || rawSubagent.workflow.paused === true) &&
    ctx.canOperateWorkflow
      ? {
          kind: "workflow" as const,
          input: { threadId: rawSubagent.threadId, subagentId: rawSubagent.id },
        }
      : null);
  const stopKey =
    stopTarget?.kind === "workflow"
      ? stopTarget.input.subagentId
      : (childThreadId ?? subagent?.id ?? row.key);
  const workflowMembers = workflowGroup === null ? [] : workflowGroupMembers(workflowGroup);
  const workflowSummary = workflowGroup === null ? null : summarizeWorkflowGroup(workflowGroup);
  const workflowRunId = workflowGroup?.workflow.runHandles?.runId ?? null;
  const appOwnedWorkflow = rawSubagent?.origin === "app_owned";
  const workflowPaused = workflowGroup?.workflow.paused === true;
  const canToggleWorkflowPause =
    ctx.canOperateWorkflow &&
    appOwnedWorkflow &&
    workflowRunId !== null &&
    (workflowGroup?.workflow.status === "running" || workflowPaused);
  const pauseKey = workflowRunId === null ? null : `${workflowRunId}:pause`;
  const workflowCounts = countWorkflowAgents(workflowMembers);
  const filteredWorkflow =
    workflowGroup === null ? null : filterWorkflowGroup(workflowGroup, agentFilter);
  const showLargeRunNotice =
    workflowGroup !== null &&
    workflowLargeRunNotice({
      agentCount: workflowCounts.total,
      estimatedTokens: estimateWorkflowTokens({
        agents: workflowMembers,
        totalTokens: workflowGroup.workflow.usage?.totalTokens,
      }),
      ultracodeEnabled: isUltracodeEnabled(ctx.currentThread?.modelSelection),
    });
  const openTrigger = (id: ThreadId | null) =>
    id !== null ? trigger((intent) => ctx.openSideThread(id, intent)) : null;
  const openDot = (id: ThreadId | null) =>
    id !== null && ctx.openSurfaceIds.has(`thread:${id}`) ? (
      <span className="size-1.5 shrink-0 rounded-full bg-primary/70" />
    ) : null;

  const renderWorkflowMembers = (members: ReadonlyArray<RuntimeSubagent>, windowKey: number) => {
    const limit = memberPages.get(windowKey) ?? WORKFLOW_MEMBER_PAGE_SIZE;
    const { visible, hiddenCount } = workflowMemberWindow(members, limit);
    return (
      <>
        <ul className="m-0 list-none p-0">
          {visible.map((member) => {
            const memberThreadId = member.childThreadId as ThreadId | null;
            const memberFailed = member.status === "failed";
            const memberActive = isActiveSubagentStatus(member.status);
            const memberStopKey = `member:${member.id}`;
            const detail = subagentCardDetail(
              isTerminalSubagentStatus(member.status)
                ? (member.error ?? member.result ?? member.progress)
                : member.progress,
            );
            const descendants =
              memberThreadId !== null
                ? (ctx.workflowMemberDescendants.get(memberThreadId) ?? [])
                : [];
            return (
              <Fragment key={member.id}>
                <li className="list-none">
                  <SubagentRowLayout
                    depth={depth + 1}
                    rail
                    avatar={
                      providerInstanceId ? (
                        <EnvironmentSubagentAvatar
                          environmentId={ctx.threadRef.environmentId}
                          providerInstanceId={providerInstanceId}
                          driver={driver}
                          status={member.status}
                        />
                      ) : null
                    }
                    title={member.title}
                    titleBadge={openDot(memberThreadId)}
                    trailing={
                      <span className={memberFailed ? "text-destructive" : "text-muted-foreground"}>
                        {member.usage?.totalTokens !== undefined ? (
                          <span className="tabular-nums">
                            {formatTokens(member.usage.totalTokens)}
                          </span>
                        ) : null}
                        {member.startedAt ? (
                          <>
                            {member.usage?.totalTokens !== undefined ? (
                              <span aria-hidden>·</span>
                            ) : null}
                            <AgentElapsed agent={member} compact />
                          </>
                        ) : (
                          threadRelationshipStatusLabel(member.status, m)
                        )}
                      </span>
                    }
                    meta={
                      detail ? (
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            memberFailed ? "text-destructive/90" : "text-muted-foreground/85",
                          )}
                        >
                          {detail}
                        </span>
                      ) : null
                    }
                    triggerProps={openTrigger(memberThreadId)}
                    tooltip={
                      providerInstanceId ? (
                        <ThreadHoverCardPopup side="left">
                          <SubagentTooltipContent
                            title={member.title}
                            model={member.model}
                            providerInstanceId={providerInstanceId}
                            origin="provider_native"
                            modelSelection={workflowMemberModelSelection(
                              member,
                              providerInstanceId,
                            )}
                            provider={provider}
                            providers={ctx.providers}
                            driver={driver}
                            elapsed={<AgentElapsed agent={member} />}
                            status={member.status}
                            result={member.result ?? member.error}
                            progress={member.progress}
                          />
                        </ThreadHoverCardPopup>
                      ) : null
                    }
                    actions={
                      <>
                        {ctx.canOperateWorkflow &&
                        appOwnedWorkflow &&
                        workflowRunId !== null &&
                        member.agentIndex !== null &&
                        memberThreadId !== null &&
                        canStopWorkflowAgent(member.status) ? (
                          <RowActionButton
                            label={gt`Stop agent ${{ title: member.title }}`}
                            tooltip={<T>Stop agent</T>}
                            disabled={ctx.stoppingId !== null}
                            onClick={() =>
                              ctx.workflowRunAction(`member-stop:${member.id}`, {
                                runId: workflowRunId,
                                action: "stopAgent",
                                agentIndex: member.agentIndex ?? undefined,
                              })
                            }
                          >
                            {ctx.stoppingId === `member-stop:${member.id}` ? (
                              <Spinner size="xs" />
                            ) : (
                              <SquareIcon
                                aria-hidden
                                className="size-3 fill-current text-destructive"
                              />
                            )}
                          </RowActionButton>
                        ) : ctx.canOperate && memberThreadId !== null && memberActive ? (
                          <RowActionButton
                            label={gt`Stop agent ${{ title: member.title }}`}
                            tooltip={<T>Stop agent</T>}
                            disabled={ctx.stoppingId !== null}
                            onClick={() =>
                              ctx.stopTarget(memberStopKey, {
                                kind: "thread",
                                input: { threadId: memberThreadId },
                              })
                            }
                          >
                            {ctx.stoppingId === memberStopKey ? (
                              <Spinner size="xs" />
                            ) : (
                              <SquareIcon
                                aria-hidden
                                className="size-3 fill-current text-destructive"
                              />
                            )}
                          </RowActionButton>
                        ) : null}
                        {ctx.canOperateWorkflow &&
                        appOwnedWorkflow &&
                        workflowRunId !== null &&
                        member.agentIndex !== null &&
                        canRestartWorkflowAgent(member.status, workflowGroup?.workflow.status) ? (
                          <RowActionButton
                            label={gt`Restart agent ${{ title: member.title }}`}
                            tooltip={<T>Restart agent</T>}
                            disabled={ctx.stoppingId !== null}
                            onClick={() =>
                              ctx.workflowRunAction(`member-restart:${member.id}`, {
                                runId: workflowRunId,
                                action: "restartAgent",
                                agentIndex: member.agentIndex ?? undefined,
                              })
                            }
                          >
                            {ctx.stoppingId === `member-restart:${member.id}` ? (
                              <Spinner size="xs" />
                            ) : (
                              <RotateCcwIcon aria-hidden className="size-3" />
                            )}
                          </RowActionButton>
                        ) : null}
                      </>
                    }
                  />
                </li>
                {descendants.map((descendant) => (
                  <SubagentRowItem
                    key={descendant.key}
                    row={descendant}
                    depthOverride={depth + 1 + descendant.depth}
                  />
                ))}
              </Fragment>
            );
          })}
        </ul>
        {hiddenCount > 0 ? (
          <div className="pl-7">
            <Button
              size="micro"
              variant="ghost-muted"
              onClick={() =>
                setMemberPages((current) =>
                  new Map(current).set(windowKey, limit + WORKFLOW_MEMBER_PAGE_SIZE),
                )
              }
            >
              {gt`${plural(
                { count: hiddenCount },
                {
                  one: part`Show ${{ count: hiddenCount }} more agent`,
                  other: part`Show ${{ count: hiddenCount }} more agents`,
                },
              )}`}
            </Button>
          </div>
        ) : null}
      </>
    );
  };

  const phases = filteredWorkflow?.phases.filter((phase) => phase.members.length > 0) ?? [];

  return (
    <li className="list-none">
      <SubagentRowLayout
        rowId={childThreadId ?? row.key}
        depth={depth}
        avatar={
          providerInstanceId ? (
            <EnvironmentSubagentAvatar
              environmentId={ctx.threadRef.environmentId}
              providerInstanceId={providerInstanceId}
              driver={driver}
              status={status}
            />
          ) : (
            <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-border/70 bg-muted">
              <ThreadRelationshipIcon
                driver={driver}
                provider={provider}
                fallbackIcon={BotIcon}
                status={status}
              />
            </span>
          )
        }
        title={title}
        titleBadge={
          <>
            {openDot(childThreadId)}
            {row.childCount > 0 ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-2xs text-muted-foreground">
                <GitForkIcon aria-hidden className="size-3" />
                <span className="tabular-nums">{row.childCount}</span>
              </span>
            ) : null}
          </>
        }
        trailing={
          <SubagentRowTrailing
            status={status}
            active={active}
            attention={attention}
            timing={timing}
          />
        }
        meta={
          modelLabel || branchLabel || preview || workflowSummary !== null ? (
            <>
              {workflowSummary !== null && workflowSummary.phaseCount > 0 ? (
                <span className="shrink-0 tabular-nums">
                  {workflowSummary.phasesDone}/{workflowSummary.phaseCount} {gt`phases`}
                </span>
              ) : null}
              {workflowSummary !== null ? (
                <span className="shrink-0 tabular-nums">
                  {workflowSummary.counts.settled}/{workflowSummary.counts.total} {gt`agents`}
                </span>
              ) : null}
              {workflowSummary?.totalTokens != null ? (
                <span className="shrink-0 tabular-nums">
                  {gt`${{ tokens: formatTokens(workflowSummary.totalTokens) }} tokens`}
                </span>
              ) : null}
              {modelLabel ? <span className="shrink-0">{modelLabel}</span> : null}
              {branchLabel ? (
                <span className="inline-flex min-w-0 max-w-28 shrink-0 items-center gap-0.5 font-mono">
                  <GitBranchIcon aria-hidden className="size-2.5 shrink-0" />
                  <MiddleTruncate value={branchLabel} showTitle={false} />
                </span>
              ) : null}
              {preview ? (
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate",
                    failed ? "text-destructive/90" : "text-muted-foreground/85",
                  )}
                >
                  {modelLabel || branchLabel ? `· ${preview}` : preview}
                </span>
              ) : null}
            </>
          ) : null
        }
        updatedAt={!active && row.updatedAt ? DateTime.formatIso(row.updatedAt) : null}
        triggerProps={openTrigger(childThreadId)}
        tooltip={
          subagent && providerInstanceId ? (
            <ThreadHoverCardPopup side="left">
              <SubagentTooltipContent
                title={title}
                model={subagent.model ?? null}
                providerInstanceId={providerInstanceId}
                origin={subagent.origin}
                modelSelection={childSelection}
                provider={provider}
                providers={ctx.providers}
                driver={driver}
                elapsed={hasElapsed ? <AgentElapsed agent={timing} /> : null}
                status={status}
                result={subagent.result}
                progress={subagent.progress}
                parentThread={ctx.currentThread ?? undefined}
                childThread={childShell ?? undefined}
                parentProject={ctx.currentProject}
                childProject={childProject}
              />
            </ThreadHoverCardPopup>
          ) : (
            <TooltipPopup side="left">
              <span className="block font-medium">{title}</span>
              <span className="block text-muted-foreground">
                {attention ?? threadRelationshipStatusLabel(status, m)}
              </span>
            </TooltipPopup>
          )
        }
        endAccessory={
          workflowGroup !== null ? (
            <Button
              variant="ghost"
              size="icon-micro"
              aria-expanded={workflowExpanded}
              aria-label={
                workflowExpanded ? gt`Collapse ${{ label: title }}` : gt`Expand ${{ label: title }}`
              }
              onClick={(event) => {
                event.stopPropagation();
                setWorkflowExpanded((value) => !value);
              }}
            >
              <ChevronDownIcon
                aria-hidden
                className={cn("size-3.5 transition-transform", workflowExpanded && "rotate-180")}
              />
            </Button>
          ) : null
        }
        actions={
          stopTarget !== null || childThreadId !== null || canToggleWorkflowPause ? (
            <>
              {canToggleWorkflowPause && workflowRunId !== null && pauseKey !== null ? (
                <RowActionButton
                  label={
                    workflowPaused
                      ? gt`Resume workflow ${{ title }}`
                      : gt`Pause workflow ${{ title }}`
                  }
                  tooltip={workflowPaused ? <T>Resume workflow</T> : <T>Pause workflow</T>}
                  disabled={ctx.stoppingId !== null}
                  onClick={() =>
                    ctx.workflowRunAction(pauseKey, {
                      runId: workflowRunId,
                      action: workflowPaused ? "resume" : "pause",
                    })
                  }
                >
                  {ctx.stoppingId === pauseKey ? (
                    <Spinner size="xs" />
                  ) : workflowPaused ? (
                    <PlayIcon aria-hidden className="size-3 fill-current" />
                  ) : (
                    <PauseIcon aria-hidden className="size-3 fill-current" />
                  )}
                </RowActionButton>
              ) : null}
              {stopTarget !== null ? (
                <RowActionButton
                  label={
                    stopTarget.kind === "workflow"
                      ? gt`Stop entire workflow`
                      : gt`Stop subagent ${{ threadTitle: title }}`
                  }
                  tooltip={
                    stopTarget.kind === "workflow" ? (
                      <T>Stop entire workflow</T>
                    ) : (
                      <T>Stop subagent</T>
                    )
                  }
                  disabled={ctx.stoppingId !== null}
                  onClick={() => ctx.stopTarget(stopKey, stopTarget)}
                >
                  {ctx.stoppingId === stopKey ? (
                    <Spinner size="xs" />
                  ) : (
                    <SquareIcon aria-hidden className="size-3 fill-current text-destructive" />
                  )}
                </RowActionButton>
              ) : null}
              {childThreadId !== null ? (
                <RowActionButton
                  label={gt`Open in main view`}
                  onClick={() => ctx.openInMain(childThreadId)}
                >
                  <ArrowUpRightIcon aria-hidden className="size-3.5" />
                </RowActionButton>
              ) : null}
            </>
          ) : null
        }
      />

      {workflowGroup !== null && workflowExpanded && providerInstanceId ? (
        <div className="flex flex-col">
          {showLargeRunNotice ? (
            <p
              role="note"
              className="mx-1 my-1 rounded-md border border-warning/32 bg-warning-surface px-2 py-1 text-2xs text-warning-foreground"
            >
              <T>
                This workflow is large. Its agents may use a lot of tokens; it keeps running until
                you stop it.
              </T>
            </p>
          ) : null}
          {workflowGroup.workflow.recentActivity.length === 0 ? null : (
            <p className="mx-1 my-1 whitespace-pre-line text-2xs text-muted-foreground/85">
              {workflowGroup.workflow.recentActivity.map((line) => line.summary).join("\n")}
            </p>
          )}
          <WorkflowAgentFilterBar filter={agentFilter} onChange={setAgentFilter} />
          {phases.length === 0 && filteredWorkflow?.unphasedMembers.length === 0 ? (
            <p className="px-2 py-1 text-2xs text-muted-foreground">
              <T>No agents match this filter</T>
            </p>
          ) : null}
          {phases.map((phase) => {
            const isOpen = phaseOpen.get(phase.index) ?? phase.state === "running";
            return (
              <div key={phase.index} className="flex flex-col">
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() =>
                    setPhaseOpen((current) => new Map(current).set(phase.index, !isOpen))
                  }
                  style={{ paddingLeft: `${0.5 + Math.min(depth + 1, 3) * 1.25}rem` }}
                  className="flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md pr-2 text-left text-2xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
                >
                  <span aria-hidden className="-ml-2 h-5 w-px shrink-0 bg-border/70" />
                  <ChevronDownIcon
                    aria-hidden
                    className={cn("size-3 shrink-0 transition-transform", !isOpen && "-rotate-90")}
                  />
                  <span className="min-w-0 flex-1 truncate">{phase.title}</span>
                  <span className="shrink-0 tabular-nums">
                    {phase.settledCount}/{phase.members.length}
                  </span>
                  <span className="shrink-0 tabular-nums empty:hidden">
                    <AgentElapsed agent={phaseElapsed(phase)} compact />
                  </span>
                </button>
                {isOpen ? renderWorkflowMembers(phase.members, phase.index) : null}
              </div>
            );
          })}
          {filteredWorkflow !== null && filteredWorkflow.unphasedMembers.length > 0
            ? renderWorkflowMembers(filteredWorkflow.unphasedMembers, -1)
            : null}
        </div>
      ) : null}
    </li>
  );
}

export function ThreadSubagentsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const configs = useServerConfigs();
  if (configs.get(threadRef.environmentId) === undefined) return null;
  return <EnabledThreadSubagentsPanel threadRef={threadRef} />;
}

function EnabledThreadSubagentsPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId } = threadRef;

  useOpenThreadFamily(threadRef, true);
  const familyReadState = threadFamilyRead(
    useAtomValue(threadFamilies.familyAtom(environmentId, threadId)),
  );
  const projection = useQuietThreadProjection(threadRef)?.projection ?? null;
  const currentShell = useQuietThreadShell(threadRef);
  const descendantShells = useDescendantSubagentShells(threadRef);
  const providersByEnvironment = useEnvironmentProviders();
  const hiddenKeys = useHiddenThreadKeys();
  const allProjects = useProjects();
  const reopenedRemoteTasks = useReopenedRemoteTasks(threadRef);
  const openSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn);
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow);
  const pauseWorkflowCommand = useAtomCommand(orchestrationEnvironment.pauseWorkflow);
  const resumePausedWorkflowCommand = useAtomCommand(orchestrationEnvironment.resumePausedWorkflow);
  const stopWorkflowAgentCommand = useAtomCommand(orchestrationEnvironment.stopWorkflowAgent);
  const restartWorkflowAgentCommand = useAtomCommand(orchestrationEnvironment.restartWorkflowAgent);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(environmentId),
  );
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  const currentThread = projection?.thread ?? currentShell?.source ?? null;
  const overview = deriveThreadSubagentsOverview({
    currentThreadId: threadId,
    projection,
    shells: descendantShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
    isThreadHidden: (targetId) => hiddenKeys.has(threadKey({ environmentId, threadId: targetId })),
    resolve: m,
  });
  const workflowRunEntries: ReadonlyArray<ThreadWorkflowRunEntry> = deriveWorkflowRunSummaries(
    projectedSubagentsToRuntime(projection?.subagents ?? []),
    m,
  ).flatMap((summary) => {
    const raw = projection?.subagents.find((subagent) => subagent.id === summary.id);
    if (raw === undefined) return [];
    return [
      {
        summary,
        origin: raw.origin,
        runId: summary.workflow.runHandles?.runId ?? null,
        threadId: raw.threadId,
        subagentId: raw.id,
      },
    ];
  });
  const { resumingId, resume } = useWorkflowRunResume(environmentId);

  const projects = allProjects.filter((project) => project.environmentId === environmentId);
  const openInMain = (targetThreadId: ThreadId) => {
    if (targetThreadId === threadId) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, targetThreadId)),
    });
  };
  const stopTarget = async (stopKey: string, target: PanelSubagentStopTarget) => {
    if (stoppingId !== null) return;
    setStoppingId(stopKey);
    const result =
      target.kind === "workflow"
        ? await stopWorkflowCommand({ environmentId, input: target.input })
        : await interruptTurn({ environmentId, input: target.input });
    setStoppingId(null);
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title:
          target.kind === "workflow" ? gt`Could not stop workflow` : gt`Could not stop subagent`,
      });
    }
  };
  const workflowRunAction: PanelCtxValue["workflowRunAction"] = (actionKey, input) => {
    if (stoppingId !== null) return;
    const agentIndex = input.agentIndex;
    if (
      (input.action === "stopAgent" || input.action === "restartAgent") &&
      agentIndex === undefined
    ) {
      return;
    }
    setStoppingId(actionKey);
    // No try/finally: React Compiler cannot analyze that control flow, and every branch settles
    // into the same cleanup after its await.
    const run = async () => {
      if (input.action === "pause") {
        const result = await pauseWorkflowCommand({
          environmentId,
          input: { runId: input.runId },
        });
        setStoppingId(null);
        return result;
      }
      if (input.action === "resume") {
        const result = await resumePausedWorkflowCommand({
          environmentId,
          input: { runId: input.runId },
        });
        setStoppingId(null);
        return result;
      }
      if (agentIndex === undefined) {
        setStoppingId(null);
        return undefined;
      }
      const result =
        input.action === "stopAgent"
          ? await stopWorkflowAgentCommand({
              environmentId,
              input: { runId: input.runId, agentIndex },
            })
          : await restartWorkflowAgentCommand({
              environmentId,
              input: { runId: input.runId, agentIndex },
            });
      setStoppingId(null);
      return result;
    };
    void run().then((result) => {
      if (result === undefined || result._tag !== "Failure") return;
      toastManager.add({
        type: "error",
        title:
          input.action === "pause"
            ? gt`Could not pause workflow`
            : input.action === "resume"
              ? gt`Could not resume workflow`
              : input.action === "stopAgent"
                ? gt`Could not stop agent`
                : gt`Could not restart agent`,
      });
    });
  };

  if (overview.rows.length === 0) {
    const loadingEmpty =
      familyReadState === "pending" ||
      (familyReadState !== "failed" &&
        ((currentShell?.runningSubagentCount ?? 0) > 0 ||
          (currentShell?.pendingBackgroundTasks.some((task) => task.kind === "subagent") ??
            false)));
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        {loadingEmpty ? (
          <>
            <Spinner size="sm" />
            <p className="text-xs text-muted-foreground">
              <T>Loading…</T>
            </p>
          </>
        ) : (
          <>
            <BotIcon aria-hidden className="size-6 text-muted-foreground/60" />
            <p className="text-sm font-medium">
              {familyReadState === "failed" ? (
                <T>Could not load subagents</T>
              ) : (
                <T>No subagents yet</T>
              )}
            </p>
            {familyReadState === "failed" ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
              >
                <T>Retry</T>
              </Button>
            ) : null}
          </>
        )}
      </div>
    );
  }

  return (
    <TooltipProvider>
      <PanelCtx
        value={{
          threadRef,
          currentThread,
          currentProject: projects.find((project) => project.id === currentThread?.projectId),
          projects,
          providers: providersByEnvironment.get(environmentId),
          providersByEnvironment,
          openSurfaceIds: new Set(openSurfaces.map((surface) => surface.id)),
          workflowMemberDescendants: overview.workflowMemberDescendants,
          stoppingId,
          canOperate,
          canOperateWorkflow,
          openSideThread: (targetThreadId, intent) => {
            const target = openSideThread({
              threadRef: scopeThreadRef(environmentId, targetThreadId),
              panelRef: threadRef,
              intent,
              navigate: (ref) =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(ref),
                }),
            });
            if (target === "panel") focusOpenedPanelThread(threadRef, targetThreadId);
          },
          openInMain,
          stopTarget: (stopKey, target) => void stopTarget(stopKey, target),
          workflowRunAction,
        }}
      >
        <div data-testid="thread-subagents-panel" className="flex h-full min-h-0 flex-col">
          <ScrollArea scrollFade className="min-h-0 flex-1">
            <div className="flex flex-col p-1.5">
              <ThreadWorkflowRuns
                environmentId={environmentId}
                entries={workflowRunEntries}
                canOperateWorkflow={canOperateWorkflow}
                stoppingId={stoppingId}
                resumingId={resumingId}
                onStop={(entry) =>
                  void stopTarget(entry.subagentId, {
                    kind: "workflow",
                    input: { threadId: entry.threadId, subagentId: entry.subagentId },
                  })
                }
                onContinue={resume}
              />
              <ul aria-label={gt`Subagents`} className="m-0 flex list-none flex-col p-0">
                {overview.rows.map((row) => (
                  <SubagentRowItem key={row.key} row={row} />
                ))}
              </ul>
              {familyReadState === "failed" ? (
                <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 px-2 pt-2 text-xs text-muted-foreground">
                  <span className="min-w-0 truncate">
                    <T>Could not load subagents</T>
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() => threadFamilies.refresh(appAtomRegistry, environmentId, threadId)}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : null}
            </div>
          </ScrollArea>

          <footer className="flex items-center justify-between border-t border-border/60 px-2.5 py-1.5 text-2xs text-muted-foreground">
            <span className="min-w-0 truncate tabular-nums">
              {summarizeSubagentStatuses(overview.statuses, m)}
              {" · "}
              {gt`${plural(
                { count: overview.totalCount },
                {
                  one: part`${{ count: overview.totalCount }} subagent`,
                  other: part`${{ count: overview.totalCount }} subagents`,
                },
              )}`}
            </span>
          </footer>
        </div>
      </PanelCtx>
    </TooltipProvider>
  );
}
