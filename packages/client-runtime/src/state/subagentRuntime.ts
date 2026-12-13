/**
 * 职责：把子代理投影转成三端共用的运行时行，并派生 workflow 阶段、筛选与规模提醒。
 * 边界：纯函数，不含 React 与 RPC；只消费 contracts 的投影类型。
 * 不变量：筛选只裁剪可见成员；汇总与提醒始终按完整成员集计算。
 */
import { groupBy } from "effect/Array";
import * as DateTime from "effect/DateTime";
import type {
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
  OrchestrationV2SubagentWorkflow,
  OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@t4tools/contracts";
import { isOrchestrationV2WorkActive, isProviderNativeSubagentThread } from "@t4tools/contracts";
import { graphemeCutIndex } from "@t4tools/shared/String";
import { formatTokens } from "@t4tools/shared/usageFormat";
import { mFallback, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export type RuntimeSubagentStatus =
  | "pending"
  | "running"
  | "waiting"
  | "idle"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface SubagentUsage {
  readonly totalTokens: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly reasoningOutputTokens?: number;
  readonly toolUses?: number;
  readonly durationMs?: number;
}

export interface SubagentActivityEntry {
  readonly at: string;
  readonly summary: string;
}

export interface SubagentWorkflowPhase {
  readonly index: number;
  readonly title: string;
}

export interface SubagentRunHandles {
  readonly runId?: string | undefined;
  readonly scriptPath?: string | undefined;
  readonly transcriptDir?: string | undefined;
  readonly sessionUrl?: string | undefined;
}

export interface RuntimeSubagent {
  readonly id: string;
  readonly kind: "subagent" | "subagent_batch" | "workflow" | "workflow_agent";
  readonly title: string;
  readonly role: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly speed?: string | undefined;
  readonly status: RuntimeSubagentStatus;
  readonly activationCount: number;
  readonly usage: SubagentUsage | null;
  readonly progress: string | null;
  readonly lastToolName: string | null;
  readonly result: string | null;
  readonly error: string | null;
  readonly outputFile: string | null;
  readonly parentAgentId: string | null;
  readonly agentIndex: number | null;
  readonly phaseIndex: number | null;
  readonly phaseTitle: string | null;
  readonly attempt: number | null;
  readonly workflowName: string | null;
  readonly phases: ReadonlyArray<SubagentWorkflowPhase>;
  readonly runHandles: SubagentRunHandles | null;
  readonly childThreadId: string | null;
  readonly recentActivity: ReadonlyArray<SubagentActivityEntry>;
  /** 原位暂停中的动态 workflow；运行时把排队代理停住，已运行的代理会跑完。 */
  readonly paused?: boolean | undefined;
  readonly firstSeenAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly updatedAt: string;
}

const TERMINAL_STATUSES: ReadonlySet<RuntimeSubagentStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

export function isTerminalSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function isActiveSubagentStatus(status: RuntimeSubagentStatus): boolean {
  return isOrchestrationV2WorkActive(status);
}

export function isLiveSubagentTurnItem(item: OrchestrationV2TurnItem): boolean {
  return item.type === "subagent" && isOrchestrationV2WorkActive(item.status);
}

/** A child can finish after another prompt. Only join a wake to a known launching turn. */
export function createSubagentWakeMatcher() {
  const tasks = new Map<NodeId, RunId>();
  const threads = new Map<ThreadId, RunId>();
  return {
    record(item: OrchestrationV2TurnItem, runId: RunId) {
      if (item.type !== "subagent") return;
      tasks.set(item.subagentId, runId);
      if (item.childThreadId != null) threads.set(item.childThreadId, runId);
    },
    matches(item: OrchestrationV2TurnItem | undefined, runId: RunId) {
      if (
        item?.type !== "notification" ||
        item.outcome === "updated" ||
        item.outcome === "unknown"
      ) {
        return false;
      }
      const { source } = item;
      if (source.kind === "delegated_task") {
        return source.taskIds.length > 0 && source.taskIds.every((id) => tasks.get(id) === runId);
      }
      return (
        source.kind === "subagent" &&
        (item.sourceRunId ?? (source.childThreadId && threads.get(source.childThreadId))) === runId
      );
    },
  };
}

export function waitingOnSubagentsLabel(count: number, resolve: M = mFallback): string {
  return resolve(
    msg`${plural(
      { count },
      {
        "=1": "Waiting on a subagent",
        other: part`Waiting on ${{ count }} subagents`,
      },
    )}`,
  );
}

export interface SubagentWorkflowGroup {
  readonly workflow: RuntimeSubagent;
  readonly phases: ReadonlyArray<{
    readonly index: number;
    readonly title: string;
    readonly members: ReadonlyArray<RuntimeSubagent>;
    readonly state: "pending" | "running" | "done";
    readonly settledCount: number;
  }>;
  readonly unphasedMembers: ReadonlyArray<RuntimeSubagent>;
}

function workflowUsage(source: {
  readonly totalTokens?: number | undefined;
  readonly toolCalls?: number | undefined;
  readonly durationMs?: number | undefined;
}): SubagentUsage | null {
  if (source.totalTokens === undefined) return null;
  return {
    totalTokens: source.totalTokens,
    ...(source.toolCalls === undefined ? {} : { toolUses: source.toolCalls }),
    ...(source.durationMs === undefined ? {} : { durationMs: source.durationMs }),
  };
}

function isoFromEpochMillis(value: number | undefined): string | null {
  return value === undefined ? null : DateTime.formatIso(DateTime.makeUnsafe(value));
}

/** 运行卡片只保留最近几条旁白；完整说明由运行详情 RPC 提供。 */
const WORKFLOW_NARRATION_LINES = 5;

function workflowAgentStatus(
  state: OrchestrationV2SubagentWorkflow["agents"][number]["state"],
): RuntimeSubagentStatus {
  if (state === "queued") return "pending";
  if (state === "stopped") return "cancelled";
  return state;
}

function workflowMembersToRuntime(
  coordinator: RuntimeSubagent,
  workflow: OrchestrationV2SubagentWorkflow,
): ReadonlyArray<RuntimeSubagent> {
  return workflow.agents.map((agent) => {
    const status =
      (agent.state === "queued" || agent.state === "running") &&
      isTerminalSubagentStatus(coordinator.status)
        ? coordinator.status
        : workflowAgentStatus(agent.state);
    const failed = status === "failed";
    const startedAt = isoFromEpochMillis(agent.startedAt);
    const completedAt = isTerminalSubagentStatus(status)
      ? (isoFromEpochMillis(agent.completedAt) ??
        (agent.startedAt !== undefined && agent.durationMs !== undefined
          ? isoFromEpochMillis(agent.startedAt + agent.durationMs)
          : coordinator.completedAt))
      : null;
    return {
      ...coordinator,
      id: `${coordinator.id}:agent:${agent.index}`,
      kind: "workflow_agent" as const,
      title: agent.label,
      model: agent.model ?? null,
      effort: agent.effort ?? null,
      ...(agent.speed === undefined ? {} : { speed: agent.speed }),
      status,
      activationCount: agent.attempt ?? 1,
      usage: workflowUsage(agent),
      progress: agent.prompt ?? null,
      result: failed ? null : (agent.result ?? null),
      error: failed ? (agent.result ?? null) : null,
      parentAgentId: coordinator.id,
      agentIndex: agent.index,
      phaseIndex: agent.phaseIndex ?? null,
      phaseTitle: agent.phaseTitle ?? null,
      attempt: agent.attempt ?? null,
      phases: [],
      childThreadId: agent.childThreadId ?? null,
      recentActivity: [],
      paused: false,
      firstSeenAt: isoFromEpochMillis(agent.queuedAt) ?? startedAt ?? coordinator.firstSeenAt,
      startedAt,
      completedAt,
      updatedAt: completedAt ?? startedAt ?? coordinator.firstSeenAt,
    } satisfies RuntimeSubagent;
  });
}

export function promptTitle(prompt: string): string {
  if (prompt.length <= 80) return prompt;
  // The limit counts UTF-16 units, so find the last code point that fits.
  const characters = Array.from(prompt);
  let end = 0;
  for (let units = 0; units + characters[end]!.length <= 77; end++) {
    units += characters[end]!.length;
  }
  return `${characters.slice(0, graphemeCutIndex(characters, end)).join("")}...`;
}

export function workflowMemberModelSelection(
  member: Pick<RuntimeSubagent, "model" | "effort" | "speed">,
  instanceId: ModelSelection["instanceId"],
): ModelSelection | undefined {
  if (!member.model) return undefined;
  return {
    instanceId,
    model: member.model,
    options: [
      ...(member.effort ? [{ id: "effort", value: member.effort }] : []),
      ...(member.speed ? [{ id: "fastMode", value: member.speed === "fast" }] : []),
    ],
  };
}

export function projectedSubagentsToRuntime(
  subagents: ReadonlyArray<{
    readonly id: string;
    readonly title: string | null;
    readonly prompt: string;
    readonly model: string | null;
    readonly status: OrchestrationV2Subagent["status"];
    readonly progress?: string | undefined;
    readonly childThreadId?: string | null | undefined;
    readonly workflow?: OrchestrationV2SubagentWorkflow | undefined;
    readonly result: string | null;
    readonly startedAt: DateTime.Utc | null;
    readonly completedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  }>,
): ReadonlyArray<RuntimeSubagent> {
  return subagents.flatMap((subagent) => {
    const updatedAt = DateTime.formatIso(subagent.updatedAt);
    const startedAt = subagent.startedAt === null ? null : DateTime.formatIso(subagent.startedAt);
    const firstSeenAt = startedAt ?? updatedAt;
    const { workflow } = subagent;
    const runHandles = workflow?.runHandles ?? null;
    const coordinator = {
      id: subagent.id,
      kind: workflow === undefined ? "subagent" : "workflow",
      title: subagent.title ?? promptTitle(subagent.prompt),
      role: null,
      model: subagent.model,
      effort: null,
      status: subagent.status,
      activationCount: 1,
      usage: workflow === undefined ? null : workflowUsage(workflow),
      progress: subagent.progress ?? null,
      lastToolName: null,
      result: subagent.result,
      error: subagent.status === "failed" ? (subagent.result ?? null) : null,
      outputFile: null,
      parentAgentId: null,
      agentIndex: null,
      phaseIndex: null,
      phaseTitle: null,
      attempt: null,
      workflowName: workflow?.name ?? null,
      phases: workflow?.phases ?? [],
      runHandles,
      childThreadId: subagent.childThreadId ?? null,
      recentActivity: (workflow?.narration ?? [])
        .slice(-WORKFLOW_NARRATION_LINES)
        .map((summary) => ({ at: updatedAt, summary })),
      paused: workflow?.paused === true,
      firstSeenAt,
      startedAt,
      completedAt: subagent.completedAt === null ? null : DateTime.formatIso(subagent.completedAt),
      updatedAt,
    } satisfies RuntimeSubagent;
    return workflow === undefined
      ? [coordinator]
      : [coordinator, ...workflowMembersToRuntime(coordinator, workflow)];
  });
}

/**
 * A phase's settlement: once the run itself is terminal nothing in a phase can start again, so
 * every phase — including one the plan declared but never admitted — is done. While the run is
 * live a phase is pending until a member exists, running while any member is unsettled (a queued
 * or idle member has not finished the phase), and done once every member is terminal.
 */
export function workflowPhaseState(input: {
  readonly members: ReadonlyArray<Pick<RuntimeSubagent, "status">>;
  readonly runSettled: boolean;
}): "pending" | "running" | "done" {
  if (input.runSettled) return "done";
  if (input.members.length === 0) return "pending";
  return input.members.some((member) => !isTerminalSubagentStatus(member.status))
    ? "running"
    : "done";
}

export function deriveWorkflowGroups(
  agents: ReadonlyArray<RuntimeSubagent>,
  resolve: M = mFallback,
): ReadonlyArray<SubagentWorkflowGroup> {
  const workflows = agents
    .filter((agent) => agent.kind === "workflow")
    .sort((a, b) => a.firstSeenAt.localeCompare(b.firstSeenAt) || a.id.localeCompare(b.id));
  const members = groupBy(
    agents.filter((agent) => agent.kind !== "workflow" && agent.parentAgentId !== null),
    (agent) => agent.parentAgentId!,
  );

  return workflows.map((workflow) => {
    const workflowMembers = Object.hasOwn(members, workflow.id) ? members[workflow.id]! : [];
    // Union, not either/or: the declared plan lags the members, because the
    // provider only admits a phase once something in it starts. Members seed
    // the map; the declared titles then overwrite whatever they guessed.
    const phaseTitles = new Map<number, string>();
    for (const member of workflowMembers) {
      if (member.phaseIndex === null) continue;
      phaseTitles.set(
        member.phaseIndex,
        member.phaseTitle ??
          phaseTitles.get(member.phaseIndex) ??
          resolve(msg`Phase ${{ number: member.phaseIndex + 1 }}`),
      );
    }
    for (const phase of workflow.phases) phaseTitles.set(phase.index, phase.title);
    const knownPhases = Array.from(phaseTitles.entries())
      .map(([index, title]) => ({ index, title }))
      .sort((a, b) => a.index - b.index);

    const phases = knownPhases.map((phase) => {
      const phaseMembers = workflowMembers
        .filter((member) => member.phaseIndex === phase.index)
        .sort((a, b) => (a.agentIndex ?? 0) - (b.agentIndex ?? 0));
      const settledCount = phaseMembers.filter((member) =>
        isTerminalSubagentStatus(member.status),
      ).length;
      const state = workflowPhaseState({
        members: phaseMembers,
        runSettled: isTerminalSubagentStatus(workflow.status),
      });
      return {
        index: phase.index,
        title: phase.title,
        members: phaseMembers,
        state,
        settledCount,
      };
    });

    const unphasedMembers = workflowMembers
      .filter((member) => member.phaseIndex === null)
      .sort((a, b) => (a.agentIndex ?? 0) - (b.agentIndex ?? 0));

    return { workflow, phases, unphasedMembers };
  });
}

export type WorkflowAgentStatusFilter =
  | "all"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export const WORKFLOW_LARGE_RUN_AGENT_THRESHOLD = 25;
export const WORKFLOW_LARGE_RUN_TOKEN_THRESHOLD = 1_500_000;
export const WORKFLOW_MEMBER_PAGE_SIZE = 25;

/** The filter a person picks for a runtime status, matching the buckets the UI shows. */
export function workflowAgentFilterGroup(
  status: RuntimeSubagentStatus,
): Exclude<WorkflowAgentStatusFilter, "all"> {
  switch (status) {
    case "pending":
      return "queued";
    case "running":
    case "waiting":
    case "idle":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "interrupted":
      return "stopped";
  }
}

export interface WorkflowAgentCounts {
  readonly total: number;
  readonly queued: number;
  readonly running: number;
  readonly completed: number;
  readonly failed: number;
  readonly stopped: number;
  readonly settled: number;
}

export function countWorkflowAgents(
  agents: ReadonlyArray<Pick<RuntimeSubagent, "status">>,
): WorkflowAgentCounts {
  const counts = {
    total: agents.length,
    queued: 0,
    running: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
    settled: 0,
  };
  for (const agent of agents) {
    counts[workflowAgentFilterGroup(agent.status)] += 1;
    if (isTerminalSubagentStatus(agent.status)) counts.settled += 1;
  }
  return counts;
}

export function workflowGroupMembers(group: SubagentWorkflowGroup): ReadonlyArray<RuntimeSubagent> {
  return [...group.phases.flatMap((phase) => phase.members), ...group.unphasedMembers];
}

/** Members left after a status filter; phases with no match disappear, and counts follow. */
export function filterWorkflowGroup(
  group: SubagentWorkflowGroup,
  filter: WorkflowAgentStatusFilter,
): SubagentWorkflowGroup {
  if (filter === "all") return group;
  const keep = (members: ReadonlyArray<RuntimeSubagent>) =>
    members.filter((member) => workflowAgentFilterGroup(member.status) === filter);
  return {
    workflow: group.workflow,
    phases: group.phases
      .map((phase) => {
        const members = keep(phase.members);
        return {
          ...phase,
          members,
          settledCount: members.filter((member) => isTerminalSubagentStatus(member.status)).length,
        };
      })
      .filter((phase) => phase.members.length > 0),
    unphasedMembers: keep(group.unphasedMembers),
  };
}

export function workflowMemberWindow<Member>(
  members: ReadonlyArray<Member>,
  limit: number = WORKFLOW_MEMBER_PAGE_SIZE,
): { readonly visible: ReadonlyArray<Member>; readonly hiddenCount: number } {
  const visible = members.slice(0, Math.max(0, Math.floor(limit)));
  return { visible, hiddenCount: members.length - visible.length };
}

/** Project the finished run from the settled agents' average, never below what was spent. */
export function estimateWorkflowTokens(input: {
  readonly agents: ReadonlyArray<Pick<RuntimeSubagent, "status" | "usage">>;
  readonly totalTokens?: number | null | undefined;
}): number {
  const total = Math.max(0, input.totalTokens ?? 0);
  const settled = input.agents.filter((agent) => isTerminalSubagentStatus(agent.status));
  const observed = settled.reduce((sum, agent) => sum + (agent.usage?.totalTokens ?? 0), 0);
  if (settled.length === 0 || input.agents.length <= settled.length || observed === 0) {
    return Math.max(total, observed);
  }
  const projected = Math.round((observed / settled.length) * input.agents.length);
  return Math.max(total, observed, projected);
}

/** Advisory only: over 25 agents or an estimate over 1.5M tokens, and never under Ultracode. */
export function workflowLargeRunNotice(input: {
  readonly agentCount: number;
  readonly estimatedTokens?: number | null | undefined;
  readonly ultracodeEnabled: boolean;
}): boolean {
  if (input.ultracodeEnabled) return false;
  return (
    input.agentCount > WORKFLOW_LARGE_RUN_AGENT_THRESHOLD ||
    (input.estimatedTokens ?? 0) > WORKFLOW_LARGE_RUN_TOKEN_THRESHOLD
  );
}

export function isUltracodeEnabled(
  selection: Pick<ModelSelection, "options"> | null | undefined,
): boolean {
  const options = selection?.options;
  const explicit = options?.find((option) => option.id === "ultracode");
  if (explicit !== undefined) return explicit.value === true;
  return options?.some((option) => option.id === "effort" && option.value === "ultracode") ?? false;
}

export interface WorkflowRunSummary {
  readonly id: string;
  readonly group: SubagentWorkflowGroup;
  readonly workflow: RuntimeSubagent;
  readonly counts: WorkflowAgentCounts;
  readonly totalTokens: number | null;
  readonly phasesDone: number;
  readonly phaseCount: number;
}

export function summarizeWorkflowGroup(group: SubagentWorkflowGroup): WorkflowRunSummary {
  return {
    id: group.workflow.id,
    group,
    workflow: group.workflow,
    counts: countWorkflowAgents(workflowGroupMembers(group)),
    totalTokens: group.workflow.usage?.totalTokens ?? null,
    phasesDone: group.phases.filter((phase) => phase.state === "done").length,
    phaseCount: group.phases.length,
  };
}

export interface WorkflowRunControls {
  /** Pause the live run in place; queued agents wait, running ones finish. */
  readonly canPause: boolean;
  /** Resume a run paused in place. */
  readonly canResumePaused: boolean;
  /** Stop the whole run, including a paused or approval-pending one. */
  readonly canStop: boolean;
  /** Replay the archive into a new run after a failure or interruption. */
  readonly canContinue: boolean;
}

/** Which run-level controls apply to a projected run. Permission gating stays with the caller. */
export function workflowRunControls(input: {
  readonly origin: "provider_native" | "app_owned";
  readonly runId: string | null;
  readonly status: RuntimeSubagentStatus;
  readonly paused?: boolean | undefined;
}): WorkflowRunControls {
  const owned = input.origin === "app_owned" && input.runId !== null && input.runId.length > 0;
  const paused = input.paused === true;
  // A paused run projects as "waiting" so that the coordinator stays active; it is still live.
  const running = input.status === "running" || (paused && input.status === "waiting");
  return {
    canPause: owned && running && !paused,
    canResumePaused: owned && running && paused,
    canStop: owned && (running || input.status === "waiting"),
    canContinue: owned && (input.status === "failed" || input.status === "interrupted"),
  };
}

/** A started agent can be stopped; a queued one has no turn to interrupt yet. */
export function canStopWorkflowAgent(status: RuntimeSubagentStatus): boolean {
  return isActiveSubagentStatus(status) && status !== "pending";
}

/**
 * A stopped or failed agent can be re-run from the same prompt, but only while the run still
 * has a live runtime: restarting a terminal run would always fail with not-running.
 */
export function canRestartWorkflowAgent(
  status: RuntimeSubagentStatus,
  runStatus: RuntimeSubagentStatus | undefined,
): boolean {
  const runLive = runStatus !== undefined && !isTerminalSubagentStatus(runStatus);
  return runLive && (status === "failed" || status === "cancelled" || status === "interrupted");
}

/** Every workflow run on a thread, oldest first, for the in-thread run list. */
export function deriveWorkflowRunSummaries(
  agents: ReadonlyArray<RuntimeSubagent>,
  resolve: M = mFallback,
): ReadonlyArray<WorkflowRunSummary> {
  return deriveWorkflowGroups(agents, resolve).map(summarizeWorkflowGroup);
}

// Workflow scripts open with their `meta` export, after any leading comments.
// Each comment has one way to match, so a prompt of `////` divider lines cannot backtrack.
const WORKFLOW_SCRIPT_START =
  /^\s*(?:(?:\/\/[^\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)\s*)*export\s+const\s+meta\b/;

/**
 * Whether a user message is the script a provider-native workflow runs. Servers mark every
 * subagent prompt either way; only threads recorded before the mark fall back to the text.
 */
export function isWorkflowScriptMessage(message: {
  readonly role: string;
  readonly text: string;
  readonly workflowScript?: boolean | undefined;
}): boolean {
  return (
    message.role === "user" && (message.workflowScript ?? WORKFLOW_SCRIPT_START.test(message.text))
  );
}

type ProjectedSubagent = Parameters<typeof projectedSubagentsToRuntime>[0][number] &
  Pick<OrchestrationV2Subagent, "driver" | "providerInstanceId">;

export interface WorkflowOpening {
  readonly messageId: string;
  readonly script: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly driver: OrchestrationV2Subagent["driver"] | null;
  readonly providerInstanceId: OrchestrationV2Subagent["providerInstanceId"] | null;
  /** Null until the parent thread's coordinator row is loaded. */
  readonly group: SubagentWorkflowGroup | null;
}

/**
 * The opening of a workflow coordinator's thread: its first user message is the workflow script,
 * shown as the workflow's plan. The coordinator row lives on the parent thread, so
 * `parentSubagents` is the parent projection's subagents, or null when it is not loaded.
 */
export function resolveWorkflowOpening(
  input: {
    readonly thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "creationSource">;
    readonly messages: ReadonlyArray<{
      readonly id: string;
      readonly role: string;
      readonly text: string;
      readonly workflowScript?: boolean | undefined;
    }>;
    readonly parentSubagents: ReadonlyArray<ProjectedSubagent> | null;
  },
  resolve: M = mFallback,
): WorkflowOpening | null {
  if (!isProviderNativeSubagentThread(input.thread)) return null;
  const first = input.messages.find((message) => message.role === "user");
  if (first === undefined) return null;
  const coordinator = input.parentSubagents?.find(
    (subagent) => subagent.childThreadId === input.thread.id,
  );
  if (first.workflowScript === false) return null;
  if (coordinator?.workflow === undefined && !isWorkflowScriptMessage(first)) return null;
  return {
    messageId: first.id,
    script: first.text,
    name: coordinator?.workflow?.name ?? null,
    description: coordinator?.title ?? null,
    driver: coordinator?.driver ?? null,
    providerInstanceId: coordinator?.providerInstanceId ?? null,
    group:
      coordinator?.workflow === undefined
        ? null
        : (deriveWorkflowGroups(projectedSubagentsToRuntime([coordinator]), resolve)[0] ?? null),
  };
}

/**
 * The parent thread whose subagent rows describe this thread's workflow, or null when the thread
 * does not open with a workflow script. Gates loading the parent so ordinary subagent threads
 * never subscribe to their parent's detail.
 */
export function workflowOpeningParentThreadId(input: {
  readonly thread: Pick<OrchestrationV2AppThread, "lineage" | "creationSource">;
  readonly messages: ReadonlyArray<Parameters<typeof isWorkflowScriptMessage>[0]>;
}): OrchestrationV2AppThread["id"] | null {
  if (!isProviderNativeSubagentThread(input.thread)) return null;
  const first = input.messages.find((message) => message.role === "user");
  return first !== undefined && isWorkflowScriptMessage(first)
    ? input.thread.lineage.parentThreadId
    : null;
}

const WORKFLOW_AGENT_COUNTS = {
  working: ({ count }: { count: number }) => msg`${{ count }} working`,
  done: ({ count }: { count: number }) => msg`${{ count }} done`,
  failed: ({ count }: { count: number }) => msg`${{ count }} failed`,
  stopped: ({ count }: { count: number }) => msg`${{ count }} stopped`,
};

/** The opening block's heading: the workflow, what it does, and how its agents stand. */
export function workflowOpeningHeadline(
  opening: WorkflowOpening,
  resolve: M = mFallback,
): {
  readonly title: string;
  readonly description: string | null;
  readonly agents: string | null;
} {
  const title = opening.name ?? opening.description ?? resolve(msg("Workflow"));
  const members =
    opening.group === null
      ? []
      : [
          ...opening.group.phases.flatMap((phase) => phase.members),
          ...opening.group.unphasedMembers,
        ];
  const counts = new Map<string, number>();
  for (const member of members) {
    const key = isTerminalSubagentStatus(member.status)
      ? member.status === "completed"
        ? "done"
        : member.status === "failed"
          ? "failed"
          : "stopped"
      : "working";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const agents =
    members.length === 0
      ? null
      : [
          resolve(
            msg`${plural(
              { count: members.length },
              {
                one: part`${{ count: members.length }} agent`,
                other: part`${{ count: members.length }} agents`,
              },
            )}`,
          ),
          ...(["working", "done", "failed", "stopped"] as const)
            .filter((key) => counts.has(key))
            .map((key) => resolve(WORKFLOW_AGENT_COUNTS[key]({ count: counts.get(key)! }))),
        ].join(" · ");
  const totalTokens = opening.group?.workflow.usage?.totalTokens;
  const headlineParts = agents === null ? [] : [agents];
  if (totalTokens !== undefined) {
    headlineParts.push(resolve(msg`${{ tokens: formatTokens(totalTokens) }} tokens`));
  }
  return {
    title,
    description:
      opening.description !== null && opening.description !== title ? opening.description : null,
    agents: headlineParts.length === 0 ? null : headlineParts.join(" · "),
  };
}
