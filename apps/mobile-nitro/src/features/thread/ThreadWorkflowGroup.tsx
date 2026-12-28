/**
 * 职责：Nitro 端 workflow 卡片：阶段轨道、审批卡、代理计数/单代理控制与暂停/停止入口。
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
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import { resolveProviderInstanceDisplayName } from "@n9tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/shell";
import {
  canRestartWorkflowAgent,
  canStopWorkflowAgent,
  estimateWorkflowTokens,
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
import { formatTokens } from "@n9tools/shared/usageFormat";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { dynamicWorkflowEnvironment } from "../../state/dynamicWorkflows.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { TREE_TEXT_INSET, TreeCard, TreeRow, type TreeRowProps } from "../../ui/TreeRow.tsx";
import { showAlert } from "../../ui/uikit.ts";
import {
  MetaElapsed,
  MetaSeparator,
  MetaText,
  SubagentProviderSegment,
  SubagentStatusDot,
  toneColor,
  useSubagentProvider,
  type SubagentProvider,
} from "./SubagentMeta.tsx";
import {
  nextWorkflowSelection,
  resolveSubagentRowPresentation,
  workflowMemberDetail,
  workflowMemberMetadata,
  workflowRail,
  type WorkflowRailTone,
} from "./threadAgentsPresentation.ts";
import { useSubagentStop } from "./useSubagentStop.ts";
import { useWorkflowStopUndo } from "./useWorkflowStopUndo.ts";
import { useApprovalTapGuard } from "./approvalTapGuard.ts";

const NO_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null);

const RAIL_ICON: Record<WorkflowRailTone, string> = {
  working: "circle.inset.filled",
  completed: "checkmark.circle.fill",
  failed: "xmark.circle.fill",
  stopped: "circle",
  queued: "circle.dashed",
};

/** apps/mobile's ThreadWorkflowGroup: collapsible workflow card with horizontal phase rail and member rows. */
export function ThreadWorkflowGroup(props: {
  readonly environmentId: EnvironmentId;
  readonly subagent: OrchestrationV2Subagent;
  readonly group: SubagentWorkflowGroup;
  readonly onOpen: (threadId: ThreadId, title: string) => void;
  readonly memberDescendants?: ReadonlyMap<ThreadId, ReadonlyArray<ThreadSubagentOverviewRow>>;
  /** Renders a member's descendants, flattened parent-first, under the member's row. */
  readonly renderDescendants?: (rows: ReadonlyArray<ThreadSubagentOverviewRow>) => ReactNode;
}) {
  const { group } = props;
  const theme = useTheme();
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
  const threadShell = useAtomValue(
    environmentThreadShells.threadShellAtom(
      scopeThreadRef(props.environmentId, props.subagent.threadId),
    ),
  );
  const summary = summarizeWorkflowGroup(group);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.pauseWorkflow.permissionAtom(props.environmentId),
  );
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
  const shownStatusLabel = paused ? m(msg("Paused")) : statusLabel;
  const togglePause = async () => {
    if (pausing || workflowRunId === undefined) return;
    setPausing(true);
    const result = await (
      paused
        ? runAtomCommand(appAtomRegistry, orchestrationEnvironment.resumePausedWorkflow, {
            environmentId: props.environmentId,
            input: { runId: workflowRunId },
          })
        : runAtomCommand(appAtomRegistry, orchestrationEnvironment.pauseWorkflow, {
            environmentId: props.environmentId,
            input: { runId: workflowRunId },
          })
    ).finally(() => setPausing(false));
    if (result._tag === "Failure") {
      void showAlert(
        m(paused ? msg("Could not resume workflow") : msg("Could not pause workflow")),
        "",
      );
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
    <TreeCard>
      <TreeRow
        level={0}
        leading={<Icon name="point.3.connected.trianglepath.dotted" size={16} color={theme.icon} />}
        title={label}
        meta={
          <>
            <MetaText medium color={toneColor(theme, tone)}>
              {shownStatusLabel}
            </MetaText>
            <MetaElapsed timing={group.workflow} />
            {summary.phaseCount === 0 ? null : (
              <>
                <MetaSeparator />
                <MetaText color={theme.muted}>
                  {m(msg`${{ phases: `${summary.phasesDone}/${summary.phaseCount}` }} phases`)}
                </MetaText>
              </>
            )}
            <MetaSeparator />
            <MetaText color={theme.muted}>
              {m(msg`${{ agents: `${summary.counts.settled}/${summary.counts.total}` }} agents`)}
            </MetaText>
            {summary.totalTokens === null ? null : (
              <>
                <MetaSeparator />
                <MetaText color={theme.muted}>
                  {m(msg`${{ tokens: formatTokens(summary.totalTokens) }} tokens`)}
                </MetaText>
              </>
            )}
          </>
        }
        onPress={
          rail.length === 0 ? undefined : () => setSelected(nextWorkflowSelection(rail, selected))
        }
        disclosure={open ? "chevron.up" : "chevron.down"}
        stop={stopControl}
      />

      {awaitsApproval && workflowRunId !== undefined ? (
        <WorkflowApprovalCard environmentId={props.environmentId} runId={workflowRunId} />
      ) : null}
      {stopUndo.pending ? (
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingLeft: TREE_TEXT_INSET,
            paddingRight: 16,
            paddingBottom: 6,
          }}
        >
          <Text fontSize={12} color={theme.muted} iosRenderer="label" layout={{ flex: 1 }}>
            {m(msg("Paused. It stops in 3.5s unless you undo."))}
          </Text>
          <Pressable onPress={stopUndo.undo} layout={{ paddingTop: 4, paddingBottom: 4 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.primaryText} iosRenderer="label">
              {m(msg("Undo"))}
            </Text>
          </Pressable>
          <Pressable onPress={stopUndo.stopNow} layout={{ paddingTop: 4, paddingBottom: 4 }}>
            <Text fontSize={12} fontWeight="medium" color={theme.danger} iosRenderer="label">
              {m(msg("Stop now"))}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {group.workflow.progress === null ? null : (
        <Text
          fontSize={13}
          color={theme.muted}
          numberOfLines={2}
          iosRenderer="label"
          layout={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 6 }}
        >
          {group.workflow.progress}
        </Text>
      )}
      {canPause || canResumePaused ? (
        <Pressable
          onPress={() => void togglePause()}
          layout={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 6 }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.muted} iosRenderer="label">
            {m(
              pausing
                ? msg("Updating workflow…")
                : paused
                  ? msg("Resume workflow")
                  : msg("Pause workflow"),
            )}
          </Text>
        </Pressable>
      ) : null}
      {group.workflow.recentActivity.length === 0 ? null : (
        <Text
          fontSize={12}
          color={theme.muted}
          numberOfLines={2}
          iosRenderer="label"
          layout={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 4 }}
        >
          {group.workflow.recentActivity
            .slice(-2)
            .map((line) => line.summary)
            .join("\n")}
        </Text>
      )}
      {showLargeRunNotice ? (
        <Text
          fontSize={13}
          color={theme.warning}
          layout={{ paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 6 }}
        >
          {m(
            msg(
              "This workflow is large. Its agents may use a lot of tokens; it keeps running until it is stopped.",
            ),
          )}
        </Text>
      ) : null}

      {rail.length > 0 ? (
        <ScrollView layout={{ flex: undefined, flexDirection: "row", height: 42 }}>
          <ScrollViewContent
            layout={{
              flexDirection: "row",
              gap: 8,
              paddingLeft: TREE_TEXT_INSET,
              paddingRight: 16,
              paddingBottom: 12,
            }}
          >
            {rail.map((item) => {
              const count =
                item.tone === "working" || item.tone === "failed"
                  ? `${item.completedCount}/${item.members.length}`
                  : null;
              const isSelected = item.key === selected;
              return (
                <Pressable
                  key={item.key}
                  onPress={() => setSelected(nextWorkflowSelection(rail, selected, item.key))}
                  layout={{
                    height: 30,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingLeft: 10,
                    paddingRight: 10,
                    borderWidth: 1,
                  }}
                  style={{
                    background: isSelected ? theme.primary : theme.subtle,
                    borderColor: isSelected ? theme.primary : theme.subtle,
                    cornerRadius: 15,
                  }}
                >
                  <Icon
                    name={RAIL_ICON[item.tone]}
                    size={12}
                    color={isSelected ? theme.primaryForeground : theme.iconMuted}
                  />
                  <Text
                    fontSize={12}
                    fontWeight="medium"
                    color={isSelected ? theme.primaryForeground : theme.muted}
                    numberOfLines={1}
                    iosRenderer="label"
                  >
                    {count ? `${count} ${item.title}` : item.title}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollViewContent>
        </ScrollView>
      ) : null}

      {open === undefined ? null : open.members.length === 0 ? (
        <View>
          <View layout={{ height: 1 }} style={{ background: theme.separator }} />
          <Text
            fontSize={14}
            color={theme.muted}
            layout={{
              paddingLeft: TREE_TEXT_INSET,
              paddingRight: 16,
              paddingTop: 12,
              paddingBottom: 12,
            }}
          >
            {m(msg("No agents yet"))}
          </Text>
        </View>
      ) : (
        <>
          {memberWindow.visible.map((member) => {
            const memberThreadId =
              member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
            const descendants =
              memberThreadId === null ? undefined : props.memberDescendants?.get(memberThreadId);
            const hasDescendants = descendants !== undefined && descendants.length > 0;
            return (
              <View key={member.id}>
                <View layout={{ height: 1 }} style={{ background: theme.separator }} />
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
            <Pressable
              onPress={() => setMemberLimit((limit) => limit + WORKFLOW_MEMBER_PAGE_SIZE)}
              layout={{
                paddingLeft: TREE_TEXT_INSET,
                paddingRight: 16,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            >
              <Text fontSize={13} color={theme.muted} iosRenderer="label">
                {m(
                  msg`${plural(
                    { count: memberWindow.hiddenCount },
                    {
                      one: part`Show ${{ count: memberWindow.hiddenCount }} more agent`,
                      other: part`Show ${{ count: memberWindow.hiddenCount }} more agents`,
                    },
                  )}`,
                )}
              </Text>
            </Pressable>
          ) : null}
        </>
      )}
    </TreeCard>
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
  readonly onOpen: (threadId: ThreadId, title: string) => void;
}) {
  const { member } = props;
  const theme = useTheme();
  const m = useMessages();
  const canStopAgent = useAtomValue(
    orchestrationEnvironment.stopWorkflowAgent.permissionAtom(props.environmentId),
  );
  const canRestartAgent = useAtomValue(
    orchestrationEnvironment.restartWorkflowAgent.permissionAtom(props.environmentId),
  );
  const [agentAction, setAgentAction] = useState<"stop" | "restart" | null>(null);
  const agentActionTaken = useRef(false);
  const threadId = member.childThreadId === null ? null : ThreadId.make(member.childThreadId);
  const shell = useAtomValue(
    threadId === null
      ? NO_THREAD_SHELL_ATOM
      : environmentThreadShells.threadShellAtom(scopeThreadRef(props.environmentId, threadId)),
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
    const result = await runAtomCommand(
      appAtomRegistry,
      kind === "stop"
        ? orchestrationEnvironment.stopWorkflowAgent
        : orchestrationEnvironment.restartWorkflowAgent,
      { environmentId: props.environmentId, input: { runId: props.runId, agentIndex } },
    );
    agentActionTaken.current = false;
    setAgentAction(null);
    if (result._tag === "Failure") {
      void showAlert(
        kind === "stop" ? m(msg("Could not stop agent")) : m(msg("Could not restart agent")),
        "",
      );
    }
  };
  return (
    <TreeRow
      level={0}
      stem={props.stem}
      leading={<SubagentStatusDot tone={presentation.tone} />}
      title={presentation.title}
      meta={
        <>
          <MetaText medium color={toneColor(theme, presentation.tone)}>
            {presentation.statusLabel}
          </MetaText>
          <MetaElapsed timing={member} />
          {member.usage?.totalTokens === undefined ? null : (
            <>
              <MetaSeparator />
              <MetaText color={theme.muted}>{formatTokens(member.usage.totalTokens)}</MetaText>
            </>
          )}
          {providerName !== null || labels.length > 0 ? (
            <>
              <MetaSeparator />
              <SubagentProviderSegment provider={props.provider} labels={labels} />
            </>
          ) : null}
          {metadata.speed === null ? null : (
            <>
              <MetaSeparator />
              <MetaText color={metadata.fast ? theme.warning : theme.muted}>
                {metadata.speed}
              </MetaText>
            </>
          )}
        </>
      }
      footer={
        detail || error || showStop || showRestart ? (
          <View layout={{ gap: 4 }}>
            {detail ? (
              <Text fontSize={13} color={theme.muted} numberOfLines={1} iosRenderer="label">
                {detail}
              </Text>
            ) : null}
            {error ? (
              <Text fontSize={13} color={theme.closed} numberOfLines={1} iosRenderer="label">
                {error}
              </Text>
            ) : null}
            {showStop || showRestart ? (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 16, paddingTop: 2 }}>
                {showStop ? (
                  <Pressable
                    onPress={() => void actOnAgent("stop")}
                    layout={{ paddingTop: 4, paddingBottom: 4 }}
                  >
                    <Text
                      fontSize={12}
                      fontWeight="medium"
                      color={agentAction === null ? theme.danger : theme.muted}
                      iosRenderer="label"
                    >
                      {agentAction === "stop" ? m(msg("Stopping…")) : m(msg("Stop agent"))}
                    </Text>
                  </Pressable>
                ) : null}
                {showRestart ? (
                  <Pressable
                    onPress={() => void actOnAgent("restart")}
                    layout={{ paddingTop: 4, paddingBottom: 4 }}
                  >
                    <Text
                      fontSize={12}
                      fontWeight="medium"
                      color={agentAction === null ? theme.primaryText : theme.muted}
                      iosRenderer="label"
                    >
                      {agentAction === "restart" ? m(msg("Restarting…")) : m(msg("Restart agent"))}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null
      }
      onPress={
        threadId !== null && shell !== null
          ? () => props.onOpen(threadId, presentation.title)
          : undefined
      }
    />
  );
}

/** 落锤手感：先定住 50ms（hitstop），随后瞬时落到决定后的样子；nitro-ui 没有过渡动画 API。 */
const APPROVAL_HITSTOP_MS = 50;
const APPROVAL_DIMMED_OPACITY = 0.45;

/**
 * P75-a06 审批卡：协调者在等许可时才挂载，于是详情只在这里订阅；没有等待就不发请求。
 */
function WorkflowApprovalCard(props: {
  readonly environmentId: EnvironmentId;
  readonly runId: string;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<"once" | "always" | "deny" | null>(null);
  const [settled, setSettled] = useState(false);
  const deciding = useRef(false);
  const answer = useApprovalTapGuard();
  const hitstop = useRef<ReturnType<typeof setTimeout> | null>(null);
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
  // 定住期间就被卸载（别处批准/停止）：撤掉这一击，不再发请求。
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
      setSettled(true);
      void runAtomCommand(
        appAtomRegistry,
        kind === "deny" ? dynamicWorkflowEnvironment.deny : dynamicWorkflowEnvironment.approve,
        kind === "deny"
          ? { environmentId: props.environmentId, input: { runId: props.runId } }
          : {
              environmentId: props.environmentId,
              input: { runId: props.runId, remember: kind === "always" },
            },
      ).then((result) => {
        deciding.current = false;
        setBusy(null);
        if (result._tag === "Success") return;
        setSettled(false);
        void showAlert(
          kind === "deny"
            ? m(msg("Could not deny the workflow"))
            : m(msg("Could not approve the workflow")),
          "",
        );
      });
    }, APPROVAL_HITSTOP_MS);
  };
  return (
    <View
      layout={{ gap: 8, paddingLeft: TREE_TEXT_INSET, paddingRight: 16, paddingBottom: 12 }}
      style={{ opacity: settled ? APPROVAL_DIMMED_OPACITY : 1 }}
    >
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      <Text fontSize={12} fontWeight="medium" color={theme.warningForeground} iosRenderer="label">
        {m(msg({ context: "workflow run status: it waits on a person" })`Needs you`)}
      </Text>
      <Text fontSize={15} fontWeight="medium" color={theme.foreground} iosRenderer="label">
        {approval.name}
      </Text>
      <Text fontSize={13} color={theme.secondary} numberOfLines={3} iosRenderer="label">
        {approval.description}
      </Text>
      {approval.sourcePath === undefined ? null : (
        <Text fontSize={12} color={theme.muted} numberOfLines={2} iosRenderer="label">
          {approval.sourcePath}
        </Text>
      )}
      {phases.visible.length === 0 ? null : (
        <View layout={{ gap: 2 }}>
          {phases.visible.map((phase) => (
            <Text
              key={`${phase.title}:${phase.detail ?? ""}:${phase.model ?? ""}`}
              fontSize={13}
              color={theme.secondary}
              numberOfLines={2}
              iosRenderer="label"
            >
              {phase.detail === undefined ? phase.title : `${phase.title}: ${phase.detail}`}
            </Text>
          ))}
        </View>
      )}
      {phases.hiddenCount > 0 || expanded ? (
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ paddingTop: 2, paddingBottom: 2 }}
        >
          <Text fontSize={12} fontWeight="medium" color={theme.primaryText} iosRenderer="label">
            {expanded
              ? m(msg("Show fewer phases"))
              : m(
                  msg`${plural(
                    { count: phases.hiddenCount },
                    {
                      one: part`Show ${{ count: phases.hiddenCount }} more phase`,
                      other: part`Show ${{ count: phases.hiddenCount }} more phases`,
                    },
                  )}`,
                )}
          </Text>
        </Pressable>
      ) : null}
      {approval.largeRun === true ? (
        <Text fontSize={13} color={theme.warning} numberOfLines={3} iosRenderer="label">
          {m(msg("This workflow is large. It may use a lot of tokens once approved."))}
        </Text>
      ) : null}
      <View
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 8,
          paddingTop: 4,
        }}
      >
        <Button
          compact
          tone="primary"
          label={m(msg({ context: "workflow approval, allow this run only" })`Once`)}
          disabled={!buttons.canOnce || busy !== null}
          onPress={() => answer(() => decide("once"))}
        />
        {buttons.showAlways ? (
          <Button
            compact
            label={m(msg({ context: "workflow approval, allow every matching run" })`Always`)}
            disabled={!buttons.canAlways || busy !== null}
            onPress={() => answer(() => decide("always"))}
          />
        ) : null}
        <Button
          compact
          tone="text"
          label={m(msg({ context: "verb, refuse a workflow run" })`Deny`)}
          disabled={!buttons.canDeny || busy !== null}
          onPress={() => answer(() => decide("deny"))}
        />
      </View>
    </View>
  );
}
