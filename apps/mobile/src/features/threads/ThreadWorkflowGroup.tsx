/**
 * 职责：移动端 workflow 卡片：阶段轨道、代理计数、用量、旁白、暂停/继续与停止入口。
 * 边界：只读线程投影；停止走 useSubagentStop，暂停/继续走 dynamicWorkflow 命令，只读连接下不渲染。
 * 不变量：每个阶段一次只渲染一页代理；规模提醒在 Ultracode 开启时不出现。
 */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t4tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@t4tools/client-runtime/state/provider-instance-display";
import {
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
} from "@t4tools/client-runtime/state/subagentRuntime";
import type { ThreadSubagentOverviewRow } from "@t4tools/client-runtime/state/thread-subagents";
import { ThreadId, type EnvironmentId, type OrchestrationV2Subagent } from "@t4tools/contracts";
import { deriveSubagentElapsedMs } from "@t4tools/shared/orchestrationTiming";
import { formatDuration } from "@t4tools/shared/orchestrationTimingCopy";
import { formatTokens } from "@t4tools/shared/usageFormat";
import { part, plural, T, useGT, useMessages, select } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import { TREE_TEXT_INSET, TreeRow } from "../../components/ui/TreeRow";
import type { TreeRowProps } from "../../components/ui/TreeRow.types";
import { cn } from "../../lib/cn";
import * as Dialog from "../../components/ui/Dialog";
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
import { useVisibleSecondClock } from "./use-visible-second-clock";
import { useSubagentStop } from "./useSubagentStop";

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
  });
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.pauseWorkflow.permissionAtom(props.environmentId),
  );
  const pauseWorkflow = useAtomCommand(orchestrationEnvironment.pauseWorkflow);
  const resumePausedWorkflow = useAtomCommand(orchestrationEnvironment.resumePausedWorkflow);
  const [pausing, setPausing] = useState(false);
  const paused = group.workflow.paused === true;
  const workflowRunId = group.workflow.runHandles?.runId;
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
              className={cn("shrink-0 font-t4-medium", SUBAGENT_TONE_TEXT_CLASS[tone])}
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
        stop={stop}
      />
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
  readonly stem: TreeRowProps["stem"];
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const { member } = props;
  const gt = useGT();
  const m = useMessages();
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
            className={cn("shrink-0 font-t4-medium", SUBAGENT_TONE_TEXT_CLASS[presentation.tone])}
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
        detail || error ? (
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
