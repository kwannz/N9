/**
 * 职责：Nitro 端 workflow 卡片：阶段轨道、代理计数、用量、旁白、暂停/继续与停止入口。
 * 边界：只读线程投影；停止走 useSubagentStop，暂停/继续走 dynamicWorkflow 命令，只读连接下不渲染。
 * 不变量：每个阶段一次只渲染一页代理；规模提醒在 Ultracode 开启时不出现。
 */
import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t4tools/client-runtime/environment";
import { runAtomCommand } from "@t4tools/client-runtime/state/runtime";
import { resolveProviderInstanceDisplayName } from "@t4tools/client-runtime/state/provider-instance-display";
import type { EnvironmentThreadShell } from "@t4tools/client-runtime/state/shell";
import {
  estimateWorkflowTokens,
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
import { formatTokens } from "@t4tools/shared/usageFormat";
import { Atom } from "effect/reactivity";
import { msg, part, plural } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells } from "../../state/threads.ts";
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
        stop={stop}
      />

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
  readonly stem: TreeRowProps["stem"];
  readonly onOpen: (threadId: ThreadId, title: string) => void;
}) {
  const { member } = props;
  const theme = useTheme();
  const m = useMessages();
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
        detail || error ? (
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
