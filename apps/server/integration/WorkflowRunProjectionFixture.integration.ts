/**
 * 职责：为 wire 基准提供确定性的「100 个代理的动态 workflow 运行投影」载荷（P74-4）。
 * 边界：只构造 contracts 的 OrchestrationV2Subagent 数据，不启动服务、不绑定端口。
 * 不变量：代理行固定 100 条；阶段、旁白与用量全部由下标确定性派生，同一输入逐字节一致。
 */
import {
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2Subagent,
  type OrchestrationV2WorkflowAgent,
} from "@t4tools/contracts";
import * as DateTime from "effect/DateTime";

export const WORKFLOW_BENCHMARK_THREAD_ID = ThreadId.make("bench-workflow-thread");
export const WORKFLOW_BENCHMARK_SUBAGENT_ID = NodeId.make("bench-workflow-subagent-100");
export const WORKFLOW_BENCHMARK_RUN_ID = "bench-workflow-run-100";
export const WORKFLOW_BENCHMARK_AGENT_COUNT = 100;
const AGENTS_PER_PHASE = 10;

/** 与 P74 运行卡片一致：阶段标题是界面上的分组名，10 个阶段各 10 个代理。 */
export const WORKFLOW_BENCHMARK_PHASES = [
  "Map the wire paths",
  "Audit config sync",
  "Audit thread paging",
  "Audit streaming frames",
  "Audit resume and reconnect",
  "Audit terminal and diff",
  "Audit telemetry",
  "Cross-check payload budgets",
  "Rank regressions",
  "Summarize fixes",
] as const;

const WORKFLOW_DRIVER = ProviderDriverKind.make("claudeAgent");
const WORKFLOW_PROVIDER_INSTANCE_ID = ProviderInstanceId.make("claudeAgent");

function phaseTitleAt(index: number): string {
  return WORKFLOW_BENCHMARK_PHASES[Math.floor(index / AGENTS_PER_PHASE)]!;
}

/**
 * 一个运行中的 100 代理投影：60 条完成、5 条运行、35 条排队。
 * 每条都带提示词；完成的带结果与用量，用来覆盖运行卡片可能发送的最坏载荷。
 */
function makeAgents(startedAtMs: number): ReadonlyArray<OrchestrationV2WorkflowAgent> {
  return Array.from({ length: WORKFLOW_BENCHMARK_AGENT_COUNT }, (_, index) => {
    const phaseIndex = Math.floor(index / AGENTS_PER_PHASE);
    const phaseTitle = phaseTitleAt(index);
    const state: OrchestrationV2WorkflowAgent["state"] =
      index < 60 ? "completed" : index < 65 ? "running" : "queued";
    const started = state !== "queued";
    const startedAt = startedAtMs + index * 1_500;
    const completedAt = state === "completed" ? startedAt + 40_000 : undefined;
    const totalTokens =
      state === "completed"
        ? 12_000 + index * 137
        : state === "running"
          ? 6_000 + (index - 60) * 211
          : undefined;
    return {
      index,
      label: `Agent ${String(index + 1).padStart(3, "0")} · ${phaseTitle}`,
      state,
      phaseIndex,
      phaseTitle,
      ...(totalTokens === undefined ? {} : { totalTokens }),
      ...(started ? { startedAt } : {}),
      ...(completedAt === undefined ? {} : { completedAt }),
      prompt: `Round ${index + 1}: audit ${phaseTitle.toLowerCase()} for repeated serialization, snapshot field duplication, and client opt-in gaps; list the three largest wire regressions with file paths and byte estimates.`,
      ...(state === "completed"
        ? {
            result: `Round ${index + 1}: recorded ${3 + (index % 4)} findings in ${phaseTitle.toLowerCase()}; the largest was ${100 + ((index * 7) % 900)} B per update. Checked snapshots, event envelopes, and client opt-ins against the measured baseline.`,
          }
        : {}),
    };
  });
}

export function makeWorkflowRunProjection(updatedAt: DateTime.Utc): OrchestrationV2Subagent {
  const updatedAtMs = DateTime.toEpochMillis(updatedAt);
  const startedAtMs = updatedAtMs - 7 * 60_000;
  const agents = makeAgents(startedAtMs);
  const totalTokens = agents.reduce((total, agent) => total + (agent.totalTokens ?? 0), 0);
  const narration = Array.from(
    { length: 10 },
    (_, index) =>
      `Phase ${index + 1}/10 ${WORKFLOW_BENCHMARK_PHASES[index]}: ${10 + index} agents reported; ${index * 3} findings queued for the next cross-check.`,
  );

  return {
    id: WORKFLOW_BENCHMARK_SUBAGENT_ID,
    threadId: WORKFLOW_BENCHMARK_THREAD_ID,
    runId: null,
    parentNodeId: WORKFLOW_BENCHMARK_SUBAGENT_ID,
    origin: "app_owned",
    createdBy: "system",
    driver: WORKFLOW_DRIVER,
    providerInstanceId: WORKFLOW_PROVIDER_INSTANCE_ID,
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Dynamic workflow Wire audit: 100 agents",
    title: "Wire audit: 100 agents",
    model: null,
    completionWake: "always",
    status: "running",
    progress: "7/10 phases · 60/100 agents · Phase 8: Cross-check payload budgets",
    workflow: {
      name: "Wire audit: 100 agents",
      runHandles: {
        runId: WORKFLOW_BENCHMARK_RUN_ID,
        scriptPath: "/workspace/t4code-bench/.claude/workflows/wire-audit.js",
      },
      phases: WORKFLOW_BENCHMARK_PHASES.map((title, index) => ({ index, title })),
      agents,
      totalTokens,
      durationMs: updatedAtMs - startedAtMs,
      narration,
    },
    result: null,
    startedAt: DateTime.makeUnsafe(startedAtMs),
    completedAt: null,
    updatedAt,
  };
}
