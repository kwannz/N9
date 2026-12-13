/**
 * 职责：动态 workflow 进度界面的纯逻辑契约：状态筛选、计数汇总、规模提醒与分段窗口。
 * 边界：只测 client-runtime 的纯函数，不渲染组件、不发 RPC；界面只消费这里的结论。
 * 不变量：筛选只改变可见行，不改变汇总；规模提醒严格大于 25 个代理或 150 万 token，
 *          且 Ultracode 开启时永不显示。
 */
import * as DateTime from "effect/DateTime";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  WORKFLOW_LARGE_RUN_AGENT_THRESHOLD,
  WORKFLOW_LARGE_RUN_TOKEN_THRESHOLD,
  WORKFLOW_MEMBER_PAGE_SIZE,
  canRestartWorkflowAgent,
  deriveWorkflowGroups,
  canStopWorkflowAgent,
  countWorkflowAgents,
  deriveWorkflowRunSummaries,
  estimateWorkflowTokens,
  filterWorkflowGroup,
  isTerminalSubagentStatus,
  isUltracodeEnabled,
  projectedSubagentsToRuntime,
  summarizeWorkflowGroup,
  workflowAgentFilterGroup,
  workflowLargeRunNotice,
  workflowMemberWindow,
  workflowPhaseState,
  workflowRunControls,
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

  // P74-L02：升级前的 Claude 线程只有 effort 档位，不得丢掉已选的 Ultracode。
  it("accepts the legacy effort level, but an explicit toggle wins", () => {
    expect(isUltracodeEnabled({ options: [{ id: "effort", value: "ultracode" }] })).toBe(true);
    expect(isUltracodeEnabled({ options: [{ id: "effort", value: "xhigh" }] })).toBe(false);
    expect(
      isUltracodeEnabled({
        options: [
          { id: "effort", value: "ultracode" },
          { id: "ultracode", value: false },
        ],
      }),
    ).toBe(false);
    expect(
      isUltracodeEnabled({
        options: [
          { id: "effort", value: "high" },
          { id: "ultracode", value: true },
        ],
      }),
    ).toBe(true);
    expect(isUltracodeEnabled({ options: [{ id: "ultracode", value: "true" }] })).toBe(false);
  });

  it("enables exactly when the toggle is true or only the legacy effort level is selected", () => {
    const option = fc.oneof(
      fc.record({
        id: fc.constant("ultracode"),
        value: fc.oneof(fc.boolean(), fc.constant("true")),
      }),
      fc.record({
        id: fc.constant("effort"),
        value: fc.constantFrom("low", "medium", "high", "xhigh", "ultracode", "true"),
      }),
      fc.record({
        id: fc.constantFrom("fastMode", "speed", "model"),
        value: fc.oneof(fc.boolean(), fc.constant("ultracode")),
      }),
    );
    fc.assert(
      fc.property(fc.array(option, { maxLength: 8 }), (options) => {
        const explicit = options.find((value) => value.id === "ultracode");
        const legacyEffort =
          options.some((value) => value.id === "effort" && value.value === "ultracode") &&
          explicit === undefined;
        expect(isUltracodeEnabled({ options })).toBe(
          explicit === undefined ? legacyEffort : explicit.value === true,
        );
      }),
      { numRuns: 200 },
    );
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

describe("workflowRunControls", () => {
  it("offers pause, resume, stop and continue exactly when each applies", () => {
    const base = { origin: "app_owned" as const, runId: "run-1" };
    expect(workflowRunControls({ ...base, status: "running" })).toEqual({
      canPause: true,
      canResumePaused: false,
      canStop: true,
      canContinue: false,
    });
    // A paused run projects as waiting; it is still live and resumable.
    expect(workflowRunControls({ ...base, status: "waiting", paused: true })).toEqual({
      canPause: false,
      canResumePaused: true,
      canStop: true,
      canContinue: false,
    });
    // Approval-pending runs are stoppable but not pausable.
    expect(workflowRunControls({ ...base, status: "waiting" })).toEqual({
      canPause: false,
      canResumePaused: false,
      canStop: true,
      canContinue: false,
    });
    expect(workflowRunControls({ ...base, status: "interrupted" })).toEqual({
      canPause: false,
      canResumePaused: false,
      canStop: false,
      canContinue: true,
    });
    expect(workflowRunControls({ ...base, runId: null, status: "running" }).canStop).toBe(false);
    expect(
      workflowRunControls({ origin: "provider_native", runId: "run-1", status: "running" })
        .canPause,
    ).toBe(false);
  });

  it("never offers controls for a run without its app-owned handle", () => {
    expect(
      workflowRunControls({
        origin: "app_owned",
        runId: "",
        status: "waiting",
        paused: true,
      }),
    ).toEqual({
      canPause: false,
      canResumePaused: false,
      canStop: false,
      canContinue: false,
    });
  });
});

describe("per-agent control states", () => {
  it("stops started agents but not queued ones, and restarts only settled failures", () => {
    expect(canStopWorkflowAgent("running")).toBe(true);
    expect(canStopWorkflowAgent("waiting")).toBe(true);
    expect(canStopWorkflowAgent("pending")).toBe(false);
    expect(canStopWorkflowAgent("completed")).toBe(false);

    expect(canRestartWorkflowAgent("failed", "running")).toBe(true);
    expect(canRestartWorkflowAgent("cancelled", "running")).toBe(true);
    expect(canRestartWorkflowAgent("interrupted", "waiting")).toBe(true);
    expect(canRestartWorkflowAgent("failed", "completed")).toBe(false);
    expect(canRestartWorkflowAgent("failed", "failed")).toBe(false);
    expect(canRestartWorkflowAgent("failed", undefined)).toBe(false);
    expect(canRestartWorkflowAgent("completed", "running")).toBe(false);
    expect(canRestartWorkflowAgent("running", "running")).toBe(false);
  });
});

describe("dynamic workflow projection", () => {
  const at = DateTime.makeUnsafe("2026-08-01T10:00:00.000Z");
  const [coordinator, stopped, running] = projectedSubagentsToRuntime([
    {
      id: "wf",
      title: "probe",
      prompt: "run the probe",
      model: null,
      status: "running",
      result: null,
      startedAt: at,
      completedAt: null,
      updatedAt: at,
      workflow: {
        phases: [{ index: 0, title: "Find" }],
        agents: [
          { index: 0, label: "one", state: "stopped" },
          { index: 1, label: "two", state: "running", phaseIndex: 0 },
        ],
        paused: true,
        narration: ["phase Find", "waiting for a quota reset"],
      },
    },
  ]);

  it("maps a user-stopped agent to the stopped bucket instead of failed", () => {
    expect(stopped?.status).toBe("cancelled");
    expect(running?.status).toBe("running");
  });

  it("carries the paused flag and narration onto the coordinator only", () => {
    expect(coordinator?.paused).toBe(true);
    expect(coordinator?.recentActivity.map((line) => line.summary)).toEqual([
      "phase Find",
      "waiting for a quota reset",
    ]);
    expect(stopped?.paused).toBe(false);
    expect(running?.paused).toBe(false);
  });
});

describe("workflow phase settlement", () => {
  const status = fc.constantFrom<RuntimeSubagentStatus>(
    "pending",
    "running",
    "waiting",
    "idle",
    "completed",
    "failed",
    "cancelled",
    "interrupted",
  );
  const memberStatuses = fc.array(status, { maxLength: 6 });

  it("∀ phase: a settled run settles every phase, so nothing reads as still pending", () => {
    fc.assert(
      fc.property(memberStatuses, (statuses) => {
        expect(
          workflowPhaseState({
            members: statuses.map((entry) => ({ status: entry })),
            runSettled: true,
          }),
        ).toBe("done");
      }),
      { numRuns: 200 },
    );
  });

  it("∀ phase: state is done exactly when the run is settled or every member is", () => {
    fc.assert(
      fc.property(memberStatuses, fc.boolean(), (statuses, runSettled) => {
        const members = statuses.map((entry) => ({ status: entry }));
        const state = workflowPhaseState({ members, runSettled });
        const allSettled = statuses.every((entry) => isTerminalSubagentStatus(entry));
        expect(state === "done").toBe(runSettled || (statuses.length > 0 && allSettled));
        if (statuses.length === 0 && !runSettled) expect(state).toBe("pending");
      }),
      { numRuns: 200 },
    );
  });

  it("∀ phase: settling a member never walks the phase backwards", () => {
    const rank = { pending: 0, running: 1, done: 2 } as const;
    fc.assert(
      fc.property(memberStatuses, fc.nat({ max: 5 }), (statuses, rawIndex) => {
        if (statuses.length === 0) return;
        const index = rawIndex % statuses.length;
        const before = statuses.map((entry) => ({ status: entry }));
        const after = statuses.map((entry, position) =>
          position === index ? { status: "cancelled" as const } : { status: entry },
        );
        const previous = rank[workflowPhaseState({ members: before, runSettled: false })];
        const next =
          rank[
            workflowPhaseState({
              members: after,
              runSettled: before.every((entry) => isTerminalSubagentStatus(entry.status)),
            })
          ];
        expect(next).toBeGreaterThanOrEqual(previous);
      }),
      { numRuns: 200 },
    );
  });

  it("settles a declared phase the plan never admitted once the run ends", () => {
    const group = (coordinatorStatus: RuntimeSubagentStatus) =>
      deriveWorkflowGroups([
        workflow({ status: coordinatorStatus, phases: [{ index: 1, title: "Alpha" }] }),
      ])[0]!;
    expect(group("running").phases.map((phase) => phase.state)).toEqual(["pending"]);
    expect(group("completed").phases.map((phase) => phase.state)).toEqual(["done"]);
    expect(group("cancelled").phases.map((phase) => phase.state)).toEqual(["done"]);
    expect(summarizeWorkflowGroup(group("failed"))).toMatchObject({
      phasesDone: 1,
      phaseCount: 1,
    });
  });

  it("counts done phases against the declared plan for every run summary", () => {
    fc.assert(
      fc.property(fc.array(status, { minLength: 1, maxLength: 4 }), (statuses) => {
        const summary = summarizeWorkflowGroup(
          groupOf({
            phases: statuses.map((state, index) => ({
              index,
              title: `Phase ${index}`,
              members: [member(`agent-${index}`, state, { phaseIndex: index })],
              state: workflowPhaseState({ members: [{ status: state }], runSettled: false }),
            })),
          }),
        );
        expect(summary.phasesDone).toBeLessThanOrEqual(summary.phaseCount);
        expect(summary.phasesDone).toBe(
          statuses.filter((state) => isTerminalSubagentStatus(state)).length,
        );
      }),
      { numRuns: 100 },
    );
  });
});
