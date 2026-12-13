/**
 * 职责：动态 workflow 进度界面的纯逻辑契约：状态筛选、计数汇总、规模提醒与分段窗口。
 * 边界：只测 client-runtime 的纯函数，不渲染组件、不发 RPC；界面只消费这里的结论。
 * 不变量：筛选只改变可见行，不改变汇总；规模提醒严格大于 25 个代理或 150 万 token，
 *          且 Ultracode 开启时永不显示。
 */
import { describe, expect, it } from "vite-plus/test";

import {
  WORKFLOW_LARGE_RUN_AGENT_THRESHOLD,
  WORKFLOW_LARGE_RUN_TOKEN_THRESHOLD,
  WORKFLOW_MEMBER_PAGE_SIZE,
  countWorkflowAgents,
  deriveWorkflowRunSummaries,
  estimateWorkflowTokens,
  filterWorkflowGroup,
  isUltracodeEnabled,
  summarizeWorkflowGroup,
  workflowAgentFilterGroup,
  workflowLargeRunNotice,
  workflowMemberWindow,
  type RuntimeSubagent,
  type RuntimeSubagentStatus,
  type SubagentWorkflowGroup,
} from "./subagentRuntime.ts";

const at = "2026-08-01T10:00:00.000Z";

function member(
  id: string,
  status: RuntimeSubagentStatus,
  extra: Partial<RuntimeSubagent> = {},
): RuntimeSubagent {
  return {
    id,
    kind: "workflow_agent",
    title: id,
    role: null,
    model: null,
    effort: null,
    status,
    activationCount: 1,
    usage: null,
    progress: null,
    lastToolName: null,
    result: null,
    error: null,
    outputFile: null,
    parentAgentId: "workflow",
    agentIndex: null,
    phaseIndex: null,
    phaseTitle: null,
    attempt: null,
    workflowName: "probe",
    phases: [],
    runHandles: null,
    childThreadId: null,
    recentActivity: [],
    firstSeenAt: at,
    startedAt: null,
    completedAt: null,
    updatedAt: at,
    ...extra,
  };
}

function workflow(extra: Partial<RuntimeSubagent> = {}): RuntimeSubagent {
  return member("workflow", "running", {
    kind: "workflow",
    title: "probe",
    parentAgentId: null,
    workflowName: "probe",
    firstSeenAt: at,
    ...extra,
  });
}

function groupOf(input: {
  readonly phases: ReadonlyArray<{
    readonly index: number;
    readonly title: string;
    readonly members: ReadonlyArray<RuntimeSubagent>;
    readonly state?: "pending" | "running" | "done";
  }>;
  readonly unphased?: ReadonlyArray<RuntimeSubagent>;
  readonly workflow?: RuntimeSubagent;
}): SubagentWorkflowGroup {
  return {
    workflow: input.workflow ?? workflow(),
    phases: input.phases.map((phase) => ({
      index: phase.index,
      title: phase.title,
      members: phase.members,
      state: phase.state ?? "done",
      settledCount: phase.members.filter((entry) => entry.status === "completed").length,
    })),
    unphasedMembers: input.unphased ?? [],
  };
}

describe("workflowAgentFilterGroup", () => {
  it("buckets every runtime status into the filter a person sees", () => {
    expect(
      (
        [
          "pending",
          "running",
          "waiting",
          "idle",
          "completed",
          "failed",
          "cancelled",
          "interrupted",
        ] as const
      ).map(workflowAgentFilterGroup),
    ).toEqual([
      "queued",
      "running",
      "running",
      "running",
      "completed",
      "failed",
      "stopped",
      "stopped",
    ]);
  });
});

describe("countWorkflowAgents", () => {
  it("sums every bucket across phases and unphased members", () => {
    const counts = countWorkflowAgents([
      member("a", "pending"),
      member("b", "running"),
      member("c", "waiting"),
      member("d", "completed"),
      member("e", "failed"),
      member("f", "cancelled"),
      member("g", "interrupted"),
    ]);
    expect(counts).toEqual({
      total: 7,
      queued: 1,
      running: 2,
      completed: 1,
      failed: 1,
      stopped: 2,
      settled: 4,
    });
  });
});

describe("filterWorkflowGroup", () => {
  const mixed = groupOf({
    phases: [
      {
        index: 0,
        title: "Alpha",
        members: [
          member("a1", "completed", { phaseIndex: 0 }),
          member("a2", "failed", { phaseIndex: 0 }),
          member("a3", "running", { phaseIndex: 0 }),
        ],
      },
      {
        index: 1,
        title: "Beta",
        members: [member("b1", "completed", { phaseIndex: 1 })],
        state: "pending",
      },
    ],
    unphased: [member("u1", "waiting"), member("u2", "cancelled")],
  });

  it("returns the group unchanged for the all filter", () => {
    expect(filterWorkflowGroup(mixed, "all")).toBe(mixed);
  });

  it("keeps only matching members and drops phases left empty", () => {
    const failed = filterWorkflowGroup(mixed, "failed");
    expect(
      failed.phases.map((phase) => [phase.title, phase.members.map((entry) => entry.id)]),
    ).toEqual([["Alpha", ["a2"]]]);
    expect(failed.unphasedMembers).toEqual([]);
    expect(failed.workflow).toBe(mixed.workflow);
    expect(failed.phases[0]?.settledCount).toBe(1);
  });

  it("treats waiting and idle agents as running, and cancelled or interrupted as stopped", () => {
    expect(
      filterWorkflowGroup(mixed, "running").phases[0]?.members.map((entry) => entry.id),
    ).toEqual(["a3"]);
    expect(filterWorkflowGroup(mixed, "running").unphasedMembers.map((entry) => entry.id)).toEqual([
      "u1",
    ]);
    expect(filterWorkflowGroup(mixed, "stopped").unphasedMembers.map((entry) => entry.id)).toEqual([
      "u2",
    ]);
  });
});

describe("workflowLargeRunNotice", () => {
  it("warns strictly above 25 agents or 1.5M tokens", () => {
    expect(WORKFLOW_LARGE_RUN_AGENT_THRESHOLD).toBe(25);
    expect(WORKFLOW_LARGE_RUN_TOKEN_THRESHOLD).toBe(1_500_000);
    expect(
      workflowLargeRunNotice({
        agentCount: 25,
        estimatedTokens: 1_500_000,
        ultracodeEnabled: false,
      }),
    ).toBe(false);
    expect(
      workflowLargeRunNotice({ agentCount: 26, estimatedTokens: 0, ultracodeEnabled: false }),
    ).toBe(true);
    expect(
      workflowLargeRunNotice({
        agentCount: 1,
        estimatedTokens: 1_500_001,
        ultracodeEnabled: false,
      }),
    ).toBe(true);
  });

  it("stays quiet while Ultracode is on", () => {
    expect(
      workflowLargeRunNotice({
        agentCount: 400,
        estimatedTokens: 9_000_000,
        ultracodeEnabled: true,
      }),
    ).toBe(false);
  });
});

describe("estimateWorkflowTokens", () => {
  it("projects the average settled agent across the agents started so far", () => {
    expect(
      estimateWorkflowTokens({
        agents: [
          member("a", "completed", { usage: { totalTokens: 100_000 } }),
          member("b", "completed", { usage: { totalTokens: 200_000 } }),
          member("c", "running"),
          member("d", "pending"),
        ],
        totalTokens: 300_000,
      }),
    ).toBe(600_000);
  });

  it("never reports less than what the run already spent", () => {
    expect(
      estimateWorkflowTokens({
        agents: [member("a", "completed", { usage: { totalTokens: 10 } })],
        totalTokens: 50_000,
      }),
    ).toBe(50_000);
    expect(estimateWorkflowTokens({ agents: [], totalTokens: 12_345 })).toBe(12_345);
  });
});

describe("isUltracodeEnabled", () => {
  it("reads the boolean ultracode model option", () => {
    expect(isUltracodeEnabled({ options: [{ id: "ultracode", value: true }] })).toBe(true);
    expect(isUltracodeEnabled({ options: [{ id: "ultracode", value: false }] })).toBe(false);
    expect(isUltracodeEnabled({ options: [{ id: "fastMode", value: true }] })).toBe(false);
    expect(isUltracodeEnabled(null)).toBe(false);
  });
});

describe("workflowMemberWindow", () => {
  it("renders one page at a time so a hundred agents do not land in one commit", () => {
    expect(WORKFLOW_MEMBER_PAGE_SIZE).toBe(25);
    const agents = Array.from({ length: 100 }, (_, index) => member(`agent-${index}`, "completed"));
    const window = workflowMemberWindow(agents);
    expect(window.visible).toHaveLength(25);
    expect(window.hiddenCount).toBe(75);
    expect(window.visible[0]?.id).toBe("agent-0");
    expect(workflowMemberWindow(agents, 0)).toEqual({ visible: [], hiddenCount: 100 });
  });
});

describe("summarizeWorkflowGroup", () => {
  it("reports phase and agent counts plus the run's token usage", () => {
    const summary = summarizeWorkflowGroup(
      groupOf({
        workflow: workflow({ usage: { totalTokens: 71_141 } }),
        phases: [
          {
            index: 0,
            title: "Alpha",
            members: [member("a1", "completed"), member("a2", "completed")],
            state: "done",
          },
          {
            index: 1,
            title: "Beta",
            members: [member("b1", "running")],
            state: "running",
          },
        ],
        unphased: [member("u1", "failed")],
      }),
    );
    expect(summary).toMatchObject({
      counts: { total: 4, completed: 2, running: 1, failed: 1, settled: 3 },
      totalTokens: 71_141,
      phasesDone: 1,
      phaseCount: 2,
    });
  });
});

describe("deriveWorkflowRunSummaries", () => {
  it("lists each workflow run on the thread oldest first", () => {
    const older = workflow({
      id: "wf-older",
      firstSeenAt: "2026-08-01T10:00:00.000Z",
      workflowName: "older",
      phases: [],
      usage: { totalTokens: 10 },
    });
    const newer = workflow({
      id: "wf-newer",
      firstSeenAt: "2026-08-01T11:00:00.000Z",
      workflowName: "newer",
      phases: [{ index: 0, title: "Alpha" }],
      usage: { totalTokens: 20 },
    });
    const summaries = deriveWorkflowRunSummaries([
      older,
      member("old-member", "completed", { parentAgentId: "wf-older" }),
      newer,
      member("new-member", "running", { parentAgentId: "wf-newer", phaseIndex: 0 }),
    ]);
    expect(summaries.map((summary) => [summary.workflow.id, summary.phaseCount])).toEqual([
      ["wf-older", 0],
      ["wf-newer", 1],
    ]);
    expect(summaries[1]?.counts.total).toBe(1);
  });
});
