/**
 * 职责：移动端 workflow 卡片：阶段轨道、审批卡、代理计数/单代理控制与暂停/停止入口。
 * 边界：只读线程投影；停止走 useSubagentStop 与 3.5s 撤回条，审批/暂停走 dynamicWorkflow 命令。
 * 不变量：审批卡只在协调者等许可时订阅详情；一次点击只提交一次；不跑循环动画。
 */
import { useAtomValue } from "@effect/atom-react";
import {
  approvalButtonsFor,
  isAwaitingWorkflowApproval,
  shouldUseWorkflowStopUndo,
  splitApprovalPhases,
} from "@n9tools/client-runtime/dynamic-workflow-card";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@n9tools/client-runtime/state/provider-instance-display";
import {
  canRestartWorkflowAgent,
  canStopWorkflowAgent,
  estimateWorkflowTokens,
  isActiveSubagentStatus,
  isUltracodeEnabled,
  summarizeWorkflowGroup,
  workflowGroupMembers,
  workflowLargeRunNotice,
  workflowMemberWindow,
  WORKFLOW_MEMBER_PAGE_SIZE,
  type RuntimeSubagent,
  type SubagentWorkflowGroup,
} from "@n9tools/client-runtime/state/subagentRuntime";
import type { ThreadSubagentOverviewRow } from "@n9tools/client-runtime/state/thread-subagents";
import {
  ThreadId,
  type DynamicWorkflowRunDetail,
  type EnvironmentId,
  type OrchestrationV2Subagent,
} from "@n9tools/contracts";
import { deriveSubagentElapsedMs } from "@n9tools/shared/orchestrationTiming";
import { formatDuration } from "@n9tools/shared/orchestrationTimingCopy";
import { formatTokens } from "@n9tools/shared/usageFormat";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT, useMessages, select } from "gt-react-native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import { TREE_TEXT_INSET, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import * as Dialog from "../../components/ui/Dialog";
import { dynamicWorkflowEnvironment } from "../../state/dynamicWorkflows";
import { useThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";
import { SubagentProviderSegment, useSubagentProvider, type SubagentProvider } from "./SubagentRow";
import { SUBAGENT_TONE_TEXT_CLASS, SubagentStatusDot } from "./SubagentStatusDot";
import {
  nextWorkflowSelection,
  resolveSubagentRowPresentation,
  workflowMemberDetail,
  workflowMemberMetadata,
  workflowRail,
  type WorkflowRailTone,
} from "./threadAgentsPresentation";
import { useWorkflowStopUndo } from "./useWorkflowStopUndo";
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useSubagentStop } from "./useSubagentStop";
import { useApprovalTapGuard } from "./approvalTapGuard";

const RAIL_ICON = {
  working: "circle.inset.filled",
  completed: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
  stopped: "circle",
  queued: "circle.dashed",
} as const satisfies Record<WorkflowRailTone, AppSymbolName>;

export function ThreadWorkflowGroup(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly group: SubagentWorkflowGroup;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly memberDescendants?: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>;
  /** Renders a member's descendants, flattened parent-first, under the member's row. */
  readonly renderDescendants?: (rows: ReadonlyArray<ThreadSubagentOverviewRow>) => ReactNode;
}) {
  const { group } = props;
  const gt = useGT();
  const m = useMessages();
  // Members run on the workflow's provider instance.
  const provider = useSubagentProvider(props.environmentId, props.subagent);
  const [selected, setSelected] = useState<string | null>(null);
  const [memberLimit, setMemberLimit] = useState(WORKFLOW_MEMBER_PAGE_SIZE);
  const rail = workflowRail(group, m);
  const open = rail.find((item) => item.key === selected);
  const memberWindow =
    open === undefined
      ? { visible: [], hiddenCount: 0 }
      : workflowMemberWindow(open.members, memberLimit);
  const label = group.workflow.workflowName ?? group.workflow.title;
  const { statusLabel, tone } = resolveSubagentRowPresentation(props.subagent, false, m);
  const threadShell = useThreadShell(scopeThreadRef(props.environmentId, props.subagent.threadId));
  const summary = summarizeWorkflowGroup(group);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.pauseWorkflow.permissionAtom(props.environmentId),
  );
  const pauseWorkflow = useAtomCommand(orchestrationEnvironment.pauseWorkflow);
  const resumePausedWorkflow = useAtomCommand(orchestrationEnvironment.resumePausedWorkflow);
  const [pausing, setPausing] = useState(false);
  const paused = group.workflow.paused === true;
  const workflowRunId = group.workflow.runHandles?.runId;
  const stopUndo = useWorkflowStopUndo({
    environmentId: props.environmentId,
    threadId: props.subagent.threadId,
    subagentId: props.subagent.id,
    runId: props.subagent.origin === "app_owned" ? (workflowRunId ?? null) : null,
  });
  const stopTarget =
    props.subagent.origin === "app_owned" &&
    (group.workflow.status === "running" || group.workflow.paused === true)
      ? {
          kind: "workflow" as const,
          input: { threadId: props.subagent.threadId, subagentId: props.subagent.id },
        }
      : undefined;
  const stop = useSubagentStop({
    environmentId: props.environmentId,
    subagent: props.subagent,
    stopTarget,
    onWorkflowStop: shouldUseWorkflowStopUndo({
      origin: props.subagent.origin,
      runId: workflowRunId,
      status: group.workflow.status,
      paused,
    })
      ? stopUndo.request
      : undefined,
  });
  // 撤回条开着时不再挂新的暂停：这一行的 Stop 先禁用，真停交给条上的 Stop now。
  const stopControl = stop === null || !stopUndo.pending ? stop : { ...stop, disabled: true };
  const awaitsApproval = isAwaitingWorkflowApproval(props.subagent, group);
  const canPause =
    canOperateWorkflow &&
    props.subagent.origin === "app_owned" &&
    workflowRunId !== undefined &&
    paused === false &&
    group.workflow.status === "running";
  const canResumePaused = canOperateWorkflow && workflowRunId !== undefined && paused;
  const shownStatusLabel = paused ? gt`Paused` : statusLabel;
  const togglePause = async () => {
    if (pausing || workflowRunId === undefined) return;
    setPausing(true);
    const result = await (
      paused
        ? resumePausedWorkflow({
            environmentId: props.environmentId,
            input: { runId: workflowRunId },
          })
        : pauseWorkflow({
            environmentId: props.environmentId,
            input: { runId: workflowRunId },
          })
    ).finally(() => setPausing(false));
    if (result._tag === "Failure") {
      Dialog.alert(paused ? gt`Could not resume workflow` : gt`Could not pause workflow`);
    }
  };
  const showLargeRunNotice = workflowLargeRunNotice({
    agentCount: summary.counts.total,
    estimatedTokens: estimateWorkflowTokens({
      agents: workflowGroupMembers(group),
      totalTokens: group.workflow.usage?.totalTokens,
    }),
    ultracodeEnabled: isUltracodeEnabled(threadShell?.modelSelection),
  });

  return (
    <ListSection>
      <TreeRow
        level={0}
        leading={
          <SymbolView
            name="point.3.connected.trianglepath.dotted"
            size={16}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        }
        title={label}
        meta={
          <>
            <Text
              textRole="label"
              className={cn("shrink-0 font-n9-medium", SUBAGENT_TONE_TEXT_CLASS[tone])}
            >
              {shownStatusLabel}
            </Text>
            <WorkflowElapsed timing={group.workflow} />
            {summary.phaseCount === 0 ? null : (
              <>
                <MetaSeparator />
                <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
                  {gt`${{ phases: `${summary.phasesDone}/${summary.phaseCount}` }} phases`}
                </Text>
              </>
            )}
            <MetaSeparator />
            <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
              {gt`${{ agents: `${summary.counts.settled}/${summary.counts.total}` }} agents`}
            </Text>
            {summary.totalTokens === null ? null : (
              <>
                <MetaSeparator />
                <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
                  {gt`${{ tokens: formatTokens(summary.totalTokens) }} tokens`}
                </Text>
              </>
            )}
          </>
        }
        onPress={
          rail.length === 0 ? undefined : () => setSelected(nextWorkflowSelection(rail, selected))
        }
        disclosure={open ? "chevron.up" : "chevron.down"}
        accessibilityRole="button"
        accessibilityLabel={gt`${{ label }} workflow, ${{ status: shownStatusLabel }}`}
        accessibilityHint={open ? gt`Collapses the workflow` : gt`Opens the current phase`}
        accessibilityState={{ expanded: open !== undefined }}
        stop={stopControl}
      />
      {awaitsApproval && workflowRunId !== undefined ? (
        <WorkflowApprovalCard environmentId={props.environmentId} runId={workflowRunId} />
      ) : null}
      {stopUndo.pending ? (
        <View
          className="flex-row items-center gap-3 pb-1.5"
          style={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16 }}
        >
          <Text textRole="label" className="min-w-0 flex-1 text-foreground-muted">
            {gt`Paused. It stops in 3.5s unless you undo.`}
          </Text>
          <Text
            textRole="label"
            accessibilityRole="button"
            accessibilityLabel={gt`Undo the stop`}
            onPress={stopUndo.undo}
            className="font-n9-medium text-primary-text"
          >
            {gt`Undo`}
          </Text>
          <Text
            textRole="label"
            accessibilityRole="button"
            accessibilityLabel={gt`Stop the workflow now`}
            onPress={stopUndo.stopNow}
            className="font-n9-medium text-danger-foreground"
          >
            {gt`Stop now`}
          </Text>
        </View>
      ) : null}
      {group.workflow.progress === null ? null : (
        <Text
          textRole="footnote"
          numberOfLines={2}
          className="text-foreground-muted"
          style={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 6 }}
        >
          {group.workflow.progress}
        </Text>
      )}
      {canPause || canResumePaused ? (
        <Text
          textRole="label"
          accessibilityRole="button"
          accessibilityState={{ disabled: pausing }}
          onPress={() => void togglePause()}
          className="text-foreground-muted"
          style={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 6 }}
        >
          {pausing ? gt`Updating workflow…` : paused ? gt`Resume workflow` : gt`Pause workflow`}
        </Text>
      ) : null}
      {group.workflow.recentActivity.length === 0 ? null : (
        <Text
          textRole="footnote"
          numberOfLines={2}
          className="text-foreground-muted"
          style={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 4 }}
        >
          {group.workflow.recentActivity
            .slice(-2)
            .map((line) => line.summary)
            .join("\n")}
        </Text>
      )}
      {showLargeRunNotice ? (
        <Text
          textRole="footnote"
          className="text-adaptive-amber-700-300"
          style={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 6 }}
        >
          <T>
            This workflow is large. Its agents may use a lot of tokens; it keeps running until it is
            stopped.
          </T>
        </Text>
      ) : null}
      {rail.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          className="-mt-1.5"
          contentContainerClassName="gap-2 pr-4 pb-3"
          contentContainerStyle={{ paddingLeft: TREE_TEXT_INSET }}
        >
          {rail.map((item) => {
            const count =
              item.tone === "working" || item.tone === "failed"
                ? `${item.completedCount}/${item.members.length}`
                : null;
            return (
              <Chip
                key={item.key}
                icon={RAIL_ICON[item.tone]}
                label={count ? `${count} ${item.title}` : item.title}
                selected={item.key === selected}
                accessibilityLabel={
                  count
                    ? gt`${{ title: item.title }} phase, ${select(
                        { tone: item.tone },
                        {
                          working: "working",
                          completed: "completed",
                          failed: "failed",
                          stopped: "stopped",
                          other: "queued",
                        },
                      )}, ${{ count }} completed`
                    : gt`${{ title: item.title }} phase, ${select(
                        { tone: item.tone },
                        {
                          working: "working",
                          completed: "completed",
                          failed: "failed",
                          stopped: "stopped",
                          other: "queued",
                        },
                      )}`
                }
                onPress={() => setSelected(nextWorkflowSelection(rail, selected, item.key))}
              />
            );
          })}
        </ScrollView>
      ) : null}
      {open === undefined ? null : open.members.length === 0 ? (
        <Text
          textRole="footnote"
          className="border-border py-3 pr-4 text-foreground-muted"
          style={{ borderTopWidth: StyleSheet.hairlineWidth, paddingLeft: TREE_TEXT_INSET }}
        >
          <T>No agents yet</T>
        </Text>
      ) : (
        <>
          {memberWindow.visible.map((member) => {
            const memberThreadId =
              member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
            const descendants =
              memberThreadId === null ? undefined : props.memberDescendants?.get(memberThreadId);
            const hasDescendants = descendants !== undefined && descendants.length > 0;
            return (
              <View
                key={member.id}
                className="border-border"
                style={{ borderTopWidth: StyleSheet.hairlineWidth }}
              >
                <WorkflowMemberRow
                  environmentId={props.environmentId}
                  member={member}
                  provider={provider}
                  runId={props.subagent.origin === "app_owned" ? (workflowRunId ?? null) : null}
                  runStatus={group.workflow.status}
                  stem={
                    hasDescendants
                      ? { active: descendants.some((descendant) => descendant.subtreeActive) }
                      : null
                  }
                  onOpen={props.onOpen}
                />
                {hasDescendants ? props.renderDescendants?.(descendants) : null}
              </View>
            );
          })}
          {memberWindow.hiddenCount > 0 ? (
            <Text
              textRole="label"
              accessibilityRole="button"
              onPress={() => setMemberLimit((limit) => limit + WORKFLOW_MEMBER_PAGE_SIZE)}
              className="border-border py-3 pr-4 text-foreground-muted"
              style={{ borderTopWidth: StyleSheet.hairlineWidth, paddingLeft: TREE_TEXT_INSET }}
            >
              {gt`${plural(
                { count: memberWindow.hiddenCount },
                {
                  one: part`Show ${{ count: memberWindow.hiddenCount }} more agent`,
                  other: part`Show ${{ count: memberWindow.hiddenCount }} more agents`,
                },
              )}`}
            </Text>
          ) : null}
        </>
      )}
    </ListSection>
  );
}

function WorkflowMemberRow(props: {
  readonly environmentId: EnvironmentId;
  readonly member: RuntimeSubagent;
  readonly provider: SubagentProvider;
  /** 这一个代理所属的运行；没有它就没有单代理控制。 */
  readonly runId: string | null;
  readonly runStatus: RuntimeSubagent["status"];
  readonly stem: TreeRowProps["stem"];
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { member } = props;
  const gt = useGT();
  const m = useMessages();
  const canStopAgent = useAtomValue(
    orchestrationEnvironment.stopWorkflowAgent.permissionAtom(props.environmentId),
  );
  const canRestartAgent = useAtomValue(
    orchestrationEnvironment.restartWorkflowAgent.permissionAtom(props.environmentId),
  );
  const stopAgent = useAtomCommand(orchestrationEnvironment.stopWorkflowAgent);
  const restartAgent = useAtomCommand(orchestrationEnvironment.restartWorkflowAgent);
  const [agentAction, setAgentAction] = useState<"stop" | "restart" | null>(null);
  const agentActionTaken = useRef(false);
  const threadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  const shell = useThreadShell(
    threadId === null ? null : scopeThreadRef(props.environmentId, threadId),
  );
  const presentation = resolveSubagentRowPresentation(
    {
      title: member.title,
      prompt: "",
      status: member.status,
      result: null,
      childThreadId: threadId,
    },
    false,
    m,
  );
  const { detail, error } = workflowMemberDetail(member);
  const metadata = workflowMemberMetadata(member, props.provider.provider, m);
  const labels = [metadata.model, metadata.effort].filter((value) => value !== null);
  const providerName = props.provider.provider
    ? resolveProviderInstanceDisplayName(props.provider.provider)
    : null;
  const agentIndex = member.agentIndex;
  const showStop =
    props.runId !== null &&
    canStopAgent &&
    agentIndex !== null &&
    canStopWorkflowAgent(member.status);
  const showRestart =
    props.runId !== null &&
    canRestartAgent &&
    agentIndex !== null &&
    canRestartWorkflowAgent(member.status, props.runStatus);
  const actOnAgent = async (kind: "stop" | "restart") => {
    if (agentActionTaken.current || props.runId === null || agentIndex === null) return;
    agentActionTaken.current = true;
    setAgentAction(kind);
    const result = await (kind === "stop" ? stopAgent : restartAgent)({
      environmentId: props.environmentId,
      input: { runId: props.runId, agentIndex },
    });
    agentActionTaken.current = false;
    setAgentAction(null);
    if (result._tag === "Failure") {
      Dialog.alert(kind === "stop" ? gt`Could not stop agent` : gt`Could not restart agent`);
    }
  };
  return (
    <TreeRow
      level={0}
      stem={props.stem}
      leading={<SubagentStatusDot tone={presentation.tone} placement="sheet" halo />}
      title={presentation.title}
      meta={
        <>
          <Text
            textRole="label"
            className={cn("shrink-0 font-n9-medium", SUBAGENT_TONE_TEXT_CLASS[presentation.tone])}
          >
            {presentation.statusLabel}
          </Text>
          <WorkflowElapsed timing={member} />
          {member.usage?.totalTokens === undefined ? null : (
            <>
              <MetaSeparator />
              <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
                {formatTokens(member.usage.totalTokens)}
              </Text>
            </>
          )}
          {providerName !== null || labels.length > 0 ? (
            <>
              <MetaSeparator />
              <SubagentProviderSegment provider={props.provider} labels={labels} />
            </>
          ) : null}
          {metadata.speed === null ? null : <MetaSeparator />}
          {metadata.fast ? (
            <View className="shrink-0 flex-row items-center gap-0.5">
              <SymbolView
                name={{ ios: "bolt.fill", android: "bolt" }}
                size={11}
                tintColorClassName="accent-adaptive-amber-700-300"
              />
              <Text textRole="label" className="text-adaptive-amber-700-300">
                {metadata.speed}
              </Text>
            </View>
          ) : metadata.speed !== null ? (
            <Text textRole="label" className="shrink-0 text-foreground-muted">
              {metadata.speed}
            </Text>
          ) : null}
        </>
      }
      footer={
        detail || error || showStop || showRestart ? (
          <View className="gap-1">
            {detail ? (
              <Text textRole="label" numberOfLines={1} className="text-foreground-muted">
                {detail}
              </Text>
            ) : null}
            {error ? (
              <Text textRole="label" numberOfLines={1} className={SUBAGENT_TONE_TEXT_CLASS.failed}>
                {error}
              </Text>
            ) : null}
            {showStop || showRestart ? (
              <View className="flex-row items-center gap-4 pt-0.5">
                {showStop ? (
                  <Text
                    textRole="label"
                    accessibilityRole="button"
                    accessibilityState={{ disabled: agentAction !== null }}
                    accessibilityLabel={gt`Stop agent ${{ title: presentation.title }}`}
                    onPress={() => void actOnAgent("stop")}
                    className={cn(
                      "font-n9-medium",
                      agentAction === null ? "text-danger-foreground" : "text-foreground-muted",
                    )}
                  >
                    {agentAction === "stop" ? gt`Stopping…` : gt`Stop agent`}
                  </Text>
                ) : null}
                {showRestart ? (
                  <Text
                    textRole="label"
                    accessibilityRole="button"
                    accessibilityState={{ disabled: agentAction !== null }}
                    accessibilityLabel={gt`Restart agent ${{ title: presentation.title }}`}
                    onPress={() => void actOnAgent("restart")}
                    className={cn(
                      "font-n9-medium",
                      agentAction === null ? "text-primary-text" : "text-foreground-muted",
                    )}
                  >
                    {agentAction === "restart" ? gt`Restarting…` : gt`Restart agent`}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null
      }
      onPress={threadId !== null && shell !== null ? () => props.onOpen(threadId) : undefined}
      accessibilityLabel={[
        presentation.title,
        presentation.statusLabel,
        ...(providerName === null ? [] : [providerName]),
        ...labels,
        ...(metadata.speed === null ? [] : [metadata.speed]),
        ...(error === null ? [] : [error]),
      ].join(", ")}
      accessibilityHint={
        shell !== null ? gt`Opens this agent's thread` : gt`Its thread is not available yet`
      }
    />
  );
}

export function MetaSeparator() {
  return (
    <Text
      accessibilityElementsHidden
      importantForAccessibility="no"
      textRole="label"
      className="shrink-0 text-foreground-muted"
    >
      ·
    </Text>
  );
}

function WorkflowElapsed(props: { readonly timing: ElapsedTiming }) {
  const elapsed = useElapsedLabel(props.timing);
  return elapsed === null ? null : (
    <>
      <MetaSeparator />
      <Text textRole="label" className="shrink-0 tabular-nums text-foreground-muted">
        {elapsed}
      </Text>
    </>
  );
}

type ElapsedTiming = Parameters<typeof deriveSubagentElapsedMs>[0];

function useElapsedLabel(timing: ElapsedTiming): string | null {
  const nowMs = useVisibleSecondClock(isActiveSubagentStatus(timing.status));
  const messages = useMessages();
  const elapsedMs = deriveSubagentElapsedMs(timing, nowMs);
  return elapsedMs === null || elapsedMs === 0 ? null : formatDuration(elapsedMs, messages);
}

/** 落锤手感：先定住 50ms（hitstop），再用一次 160ms 过渡把这一击交代清楚。 */
const APPROVAL_HITSTOP_MS = 50;
const APPROVAL_TRANSITION_MS = 160;
const APPROVAL_DIMMED_OPACITY = 0.45;
const APPROVAL_DIMMED_SCALE = 0.03;

/**
 * P75-a06 审批卡：协调者在等许可时才挂载，于是详情只在这里订阅；没有等待就不发请求。
 */
function WorkflowApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<"once" | "always" | "deny" | null>(null);
  const deciding = useRef(false);
  const answer = useApprovalTapGuard();
  const hitstop = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reducedMotion = useReducedMotion();
  const settled = useSharedValue(0);
  const detail = useAtomValue(
    dynamicWorkflowEnvironment.get({
      environmentId: props.environmentId,
      input: { runId: props.runId },
    }),
  );
  const canApprove = useAtomValue(
    dynamicWorkflowEnvironment.approve.permissionAtom(props.environmentId),
  );
  const canDeny = useAtomValue(dynamicWorkflowEnvironment.deny.permissionAtom(props.environmentId));
  const approve = useAtomCommand(dynamicWorkflowEnvironment.approve);
  const deny = useAtomCommand(dynamicWorkflowEnvironment.deny);
  const decidedStyle = useAnimatedStyle(() => ({
    opacity: 1 - APPROVAL_DIMMED_OPACITY * settled.value,
    transform: [{ scale: 1 - APPROVAL_DIMMED_SCALE * settled.value }],
  }));

  // 定住期间就被卸载（别处批准/停止）：撤掉这一击，不再发请求。
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- 50ms 的 hitstop 计时器是外部资源，随组件卸载一同清掉
  useEffect(
    () => () => {
      if (hitstop.current === null) return;
      clearTimeout(hitstop.current);
      hitstop.current = null;
    },
    [],
  );

  const runDetail: DynamicWorkflowRunDetail | null = AsyncResult.getOrElse(detail, () => null);
  const approval =
    runDetail !== null && runDetail.run.status === "awaiting_approval"
      ? runDetail.run.approval
      : undefined;
  if (approval === undefined) return null;
  const buttons = approvalButtonsFor(approval, { approve: canApprove, deny: canDeny });
  const phases = splitApprovalPhases(approval.phases, expanded);
  const decide = (kind: "once" | "always" | "deny") => {
    if (deciding.current) return;
    deciding.current = true;
    setBusy(kind);
    hitstop.current = setTimeout(() => {
      hitstop.current = null;
      settled.set(
        reducedMotion
          ? 1
          : withTiming(1, {
              duration: APPROVAL_TRANSITION_MS,
              easing: Easing.out(Easing.quad),
            }),
      );
      const call =
        kind === "deny"
          ? deny({ environmentId: props.environmentId, input: { runId: props.runId } })
          : approve({
              environmentId: props.environmentId,
              input: { runId: props.runId, remember: kind === "always" },
            });
      void call.then((result) => {
        deciding.current = false;
        setBusy(null);
        if (result._tag === "Success") return;
        settled.set(
          reducedMotion
            ? 0
            : withTiming(0, {
                duration: APPROVAL_TRANSITION_MS,
                easing: Easing.out(Easing.quad),
              }),
        );
        Dialog.alert(
          kind === "deny" ? gt`Could not deny the workflow` : gt`Could not approve the workflow`,
        );
      });
    }, APPROVAL_HITSTOP_MS);
  };
  return (
    <Animated.View style={decidedStyle}>
      <View
        className="gap-2 border-border pb-3"
        style={{
          paddingLeft: TREE_TEXT_INSET,
          paddingRight: 16,
          borderTopWidth: StyleSheet.hairlineWidth,
        }}
      >
        <Text textRole="label" className="pt-2 font-n9-medium text-warning-foreground">
          {gt({ context: "workflow run status: it waits on a person" })`Needs you`}
        </Text>
        <Text textRole="body" className="font-n9-medium text-foreground">
          {approval.name}
        </Text>
        <Text textRole="footnote" className="text-foreground-secondary">
          {approval.description}
        </Text>
        {approval.sourcePath === undefined ? null : (
          <Text
            selectable
            textRole="footnote"
            numberOfLines={2}
            className="font-mono text-foreground-muted"
          >
            {approval.sourcePath}
          </Text>
        )}
        {phases.visible.length === 0 ? null : (
          <View className="gap-0.5">
            {phases.visible.map((phase) => (
              <Text
                key={`${phase.title}:${phase.detail ?? ""}:${phase.model ?? ""}`}
                textRole="footnote"
                numberOfLines={2}
                className="text-foreground-secondary"
              >
                {phase.detail === undefined ? phase.title : `${phase.title}: ${phase.detail}`}
              </Text>
            ))}
          </View>
        )}
        {phases.hiddenCount > 0 || expanded ? (
          <Text
            textRole="label"
            accessibilityRole="button"
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
            className="font-n9-medium text-primary-text"
          >
            {expanded
              ? gt`Show fewer phases`
              : gt`${plural(
                  { count: phases.hiddenCount },
                  {
                    one: part`Show ${{ count: phases.hiddenCount }} more phase`,
                    other: part`Show ${{ count: phases.hiddenCount }} more phases`,
                  },
                )}`}
          </Text>
        ) : null}
        {approval.largeRun === true ? (
          <Text textRole="footnote" className="text-adaptive-amber-700-300">
            <T>This workflow is large. It may use a lot of tokens once approved.</T>
          </Text>
        ) : null}
        <View className="flex-row flex-wrap items-center gap-2 pt-1">
          <Button
            size="compact"
            tone="primary"
            label={gt({ context: "workflow approval, allow this run only" })`Once`}
            disabled={!buttons.canOnce || busy !== null}
            loading={busy === "once"}
            onPress={() => answer(() => decide("once"))}
          />
          {buttons.showAlways ? (
            <Button
              size="compact"
              label={gt({ context: "workflow approval, allow every matching run" })`Always`}
              disabled={!buttons.canAlways || busy !== null}
              loading={busy === "always"}
              onPress={() => answer(() => decide("always"))}
            />
          ) : null}
          <Button
            size="compact"
            tone="text"
            label={gt({ context: "verb, refuse a workflow run" })`Deny`}
            disabled={!buttons.canDeny || busy !== null}
            loading={busy === "deny"}
            onPress={() => answer(() => decide("deny"))}
          />
        </View>
      </View>
    </Animated.View>
  );
}
