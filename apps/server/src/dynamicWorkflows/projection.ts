/**
 * 职责：把动态 workflow 的阶段与代理进度聚合、节流后投影成发起线程上的一条 app_owned 子代理记录。
 * 边界：不直接写事件库；由注入的 transport 落到 EventSink，测试用替身断言写入次数。
 * 不变量：同一段 250ms 内最多一次写入；阶段切换与终态强制冲刷；代理按启动顺序聚合，不逐 token。
 */
import {
  DYNAMIC_WORKFLOW_RESULT_INLINE_BYTES,
  type DynamicWorkflowRunStatus,
  type DynamicWorkflowRunPhase,
  type DynamicWorkflowRunAgent,
  EventId,
  type NodeId,
  type OrchestrationV2Subagent,
  ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
} from "@t4tools/contracts";
import type { AgentOptions, AgentOutcome } from "@t4tools/dynamic-workflow/hooks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- event ids need only be unique in this process
import * as NodeCrypto from "node:crypto";

import * as EventSink from "../orchestration-v2/EventSink.ts";

export const PROJECTION_INTERVAL_MS = 250;

export interface ProjectionRunInfo {
  readonly runId: string;
  readonly subagentId: NodeId;
  readonly parentThreadId: ThreadId;
  readonly name: string;
  readonly scriptPath: string;
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly createdAt: number;
}

export interface ProjectionTransport {
  send(subagent: OrchestrationV2Subagent): void;
}

export interface ProjectionPhase {
  readonly title: string;
  readonly detail?: string;
  readonly model?: string;
}

interface MutablePhase {
  title: string;
  detail?: string;
  model?: string;
  status: DynamicWorkflowRunPhase["status"];
}

interface MutableAgent {
  id: string;
  label?: string;
  phase?: string;
  status: DynamicWorkflowRunAgent["status"];
  prompt?: string;
  result?: string;
  error?: string;
  threadId?: ThreadId;
  turnId?: string;
  tokens?: number;
  startedAt?: number;
  completedAt?: number;
}

export class WorkflowProjector {
  private readonly transport: ProjectionTransport;
  private readonly info: ProjectionRunInfo;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly phases: MutablePhase[];
  private readonly agents: MutableAgent[] = [];
  private status: DynamicWorkflowRunStatus = "awaiting_approval";
  private resultText: string | undefined;
  private error: string | undefined;
  private totalTokens = 0;
  private noteText: string | undefined;
  private lastFlush = -Infinity;
  private startedAt: number | undefined;
  private endedAt: number | undefined;
  private agentCounter = 0;
  private currentPhase: string | undefined;

  constructor(options: {
    readonly transport: ProjectionTransport;
    readonly run: ProjectionRunInfo;
    readonly phases?: ReadonlyArray<ProjectionPhase>;
    readonly now?: () => number;
    readonly intervalMs?: number;
  }) {
    this.transport = options.transport;
    this.info = options.run;
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? PROJECTION_INTERVAL_MS;
    this.phases = (options.phases ?? []).map((phase) => ({
      title: phase.title,
      ...(phase.detail === undefined ? {} : { detail: phase.detail }),
      ...(phase.model === undefined ? {} : { model: phase.model }),
      status: "pending",
    }));
  }

  setStatus(status: DynamicWorkflowRunStatus): void {
    if (this.status === status) return;
    const wasTerminal = this.isTerminal(this.status);
    this.status = status;
    if (status === "running" && this.startedAt === undefined) this.startedAt = this.now();
    if (this.isTerminal(status)) this.endedAt = this.now();
    // A rendered status change is not batching noise: it is what a person is waiting for.
    if (!wasTerminal) this.flush(true);
  }

  setResult(text: string | undefined, error: string | undefined): void {
    this.resultText = text;
    this.error = error;
    this.flush(true);
  }

  phase(title: string): void {
    this.currentPhase = title;
    const phase = this.phases.find((candidate) => candidate.title === title);
    if (phase !== undefined) phase.status = "running";
    // A phase boundary is the aggregation unit P72 promises; write it at once.
    this.flush(true);
  }

  /** 旁白行（log 或模型回退说明）；随下一次节流写入，不单独推送。 */
  note(message: string): void {
    this.noteText = message;
    this.flush(false);
  }

  agentStart(event: {
    readonly prompt: string;
    readonly options: AgentOptions;
    readonly line: number;
  }): void {
    this.agentCounter += 1;
    const phase = event.options.phase ?? this.currentPhase;
    this.agents.push({
      id: `agent-${this.agentCounter}-${event.line}`,
      ...(event.options.label === undefined ? {} : { label: event.options.label }),
      ...(phase === undefined ? {} : { phase }),
      status: "running",
      prompt: event.prompt,
      startedAt: this.now(),
    });
    this.flush(false);
  }

  agentEnd(event: {
    readonly prompt: string;
    readonly options: AgentOptions;
    readonly line: number;
    readonly outcome: AgentOutcome;
  }): void {
    // Events carry no id; the oldest matching running row is this call's row.
    const row = this.agents.find(
      (agent) =>
        agent.status === "running" &&
        agent.prompt === event.prompt &&
        agent.label === event.options.label &&
        agent.phase === (event.options.phase ?? this.currentPhase),
    );
    const endedAt = this.now();
    if (row !== undefined) {
      row.status =
        event.outcome.status === "ok"
          ? "completed"
          : event.outcome.status === "null"
            ? "stopped"
            : "failed";
      if (event.outcome.status === "ok") {
        row.result = summarize(event.outcome.value);
      } else if (event.outcome.status === "null") {
        if (event.outcome.reason !== undefined) row.error = event.outcome.reason;
      } else {
        row.error = event.outcome.message;
      }
      const usage = event.outcome.usage;
      const tokens =
        usage === undefined
          ? undefined
          : (usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
      if (tokens !== undefined) {
        row.tokens = tokens;
        this.totalTokens += tokens;
      }
      row.completedAt = endedAt;
      this.markPhaseProgress(row.phase);
    }
    this.flush(false);
  }

  /** 把刚启动的子线程接到最早一条同提示词、同标签、尚未挂线程的代理行上。 */
  attachThread(
    event: { readonly prompt: string; readonly options: AgentOptions },
    threadId: ThreadId,
    turnId: string,
  ): void {
    const row = this.agents.find(
      (agent) =>
        agent.threadId === undefined &&
        agent.prompt === event.prompt &&
        agent.label === event.options.label &&
        agent.phase === (event.options.phase ?? this.currentPhase),
    );
    if (row === undefined) return;
    row.threadId = threadId;
    row.turnId = turnId;
    this.flush(false);
  }

  /** 运行时快照，给 get/list 与没有活跃投影的已结束运行使用。 */
  snapshot(): {
    readonly phases: ReadonlyArray<DynamicWorkflowRunPhase>;
    readonly agents: ReadonlyArray<DynamicWorkflowRunAgent>;
    readonly totalTokens: number;
  } {
    return {
      phases: this.phases.map((phase) => ({ ...phase })),
      agents: this.agents.map((agent) => ({ ...agent })),
      totalTokens: this.totalTokens,
    };
  }

  /** 只有终态或阶段切换才把写入频率抬到一次一事；其余按 interval 合并。 */
  private flush(force: boolean): void {
    const now = this.now();
    if (!force && now - this.lastFlush < this.intervalMs) return;
    this.lastFlush = now;
    this.transport.send(this.build());
  }

  private markPhaseProgress(phaseTitle: string | undefined): void {
    if (phaseTitle === undefined) return;
    const phase = this.phases.find((candidate) => candidate.title === phaseTitle);
    if (phase === undefined) return;
    const rows = this.agents.filter((agent) => agent.phase === phaseTitle);
    if (rows.length > 0 && rows.every((agent) => agent.status === "completed")) {
      phase.status = "completed";
    } else {
      phase.status = "running";
    }
  }

  private isTerminal(status: DynamicWorkflowRunStatus): boolean {
    return (
      status === "completed" || status === "failed" || status === "stopped" || status === "denied"
    );
  }

  private build(): OrchestrationV2Subagent {
    const status = this.status;
    const subagentStatus =
      status === "awaiting_approval"
        ? "waiting"
        : status === "running"
          ? "running"
          : status === "completed"
            ? "completed"
            : status === "failed"
              ? "failed"
              : status === "stopped"
                ? "interrupted"
                : "cancelled";
    return {
      id: this.info.subagentId,
      threadId: this.info.parentThreadId,
      runId: null,
      parentNodeId: this.info.subagentId,
      origin: "app_owned",
      createdBy: "system",
      driver: this.info.driver,
      providerInstanceId: this.info.providerInstanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: `Dynamic workflow ${this.info.name}`,
      title: this.info.name,
      model: null,
      completionWake: "always",
      status: subagentStatus,
      progress:
        status === "awaiting_approval"
          ? "awaiting approval"
          : [this.phasesTally(), this.agentsTally(), this.noteText]
              .filter((part): part is string => part !== undefined)
              .join(" · "),
      workflow: {
        name: this.info.name,
        runHandles: { runId: this.info.runId, scriptPath: this.info.scriptPath },
        phases: this.phases.map((phase, index) => ({ index, title: phase.title })),
        agents: this.agents.map((agent, index) => ({
          index,
          label: agent.label ?? agent.id,
          state:
            agent.status === "queued"
              ? "queued"
              : agent.status === "running"
                ? "running"
                : agent.status === "completed"
                  ? "completed"
                  : "failed",
          ...(agent.phase === undefined ? {} : { phaseTitle: agent.phase }),
          ...(agent.threadId === undefined ? {} : { childThreadId: agent.threadId }),
          ...(agent.tokens === undefined ? {} : { totalTokens: agent.tokens }),
          ...(agent.startedAt === undefined ? {} : { startedAt: agent.startedAt }),
          ...(agent.completedAt === undefined ? {} : { completedAt: agent.completedAt }),
          ...(agent.prompt === undefined ? {} : { prompt: agent.prompt }),
          ...(agent.result === undefined ? {} : { result: agent.result }),
        })),
        ...(this.totalTokens === 0 ? {} : { totalTokens: this.totalTokens }),
        ...(this.startedAt === undefined || this.endedAt === undefined
          ? {}
          : { durationMs: this.endedAt - this.startedAt }),
      },
      result: this.resultText ?? this.error ?? null,
      startedAt: DateTime.makeUnsafe(this.startedAt ?? this.info.createdAt),
      completedAt: this.endedAt === undefined ? null : DateTime.makeUnsafe(this.endedAt),
      updatedAt: DateTime.makeUnsafe(this.now()),
    };
  }

  private phasesTally(): string {
    const done = this.phases.filter((phase) => phase.status === "completed").length;
    return this.phases.length === 0 ? "no phases" : `${done}/${this.phases.length} phases`;
  }

  private agentsTally(): string {
    const done = this.agents.filter(
      (agent) =>
        agent.status === "completed" || agent.status === "failed" || agent.status === "stopped",
    ).length;
    return `${done}/${this.agents.length} agents`;
  }
}

const summarize = (value: unknown): string => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text === undefined ? "" : text.length > 2000 ? `${text.slice(0, 1997)}...` : text;
};

/**
 * 完成回投的数据信封。内联不超过 16000 字节；超过时只给取回方式，避免把大结果塞进线程。
 * 与现有委派回投的内联上限一致，但多一层信封让发起线程的模型知道这不是用户消息。
 */
export const resultEnvelope = (input: {
  readonly runId: string;
  readonly name: string;
  readonly status: DynamicWorkflowRunStatus;
  readonly result: unknown;
  readonly error?: string | undefined;
}): { readonly text: string; readonly inline: boolean; readonly bytes: number } => {
  const envelope = {
    type: "dynamic_workflow_result",
    runId: input.runId,
    name: input.name,
    status: input.status,
    ...(input.result === undefined ? {} : { result: input.result }),
    ...(input.error === undefined ? {} : { error: input.error }),
  };
  const text = JSON.stringify(envelope);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= DYNAMIC_WORKFLOW_RESULT_INLINE_BYTES) return { text, inline: true, bytes };
  return {
    text: JSON.stringify({
      type: "dynamic_workflow_result",
      runId: input.runId,
      name: input.name,
      status: input.status,
      resultOmitted: true,
      bytes,
      fetch: { rpc: "dynamicWorkflow.get", runId: input.runId },
      ...(input.error === undefined ? {} : { error: input.error }),
    }),
    inline: false,
    bytes,
  };
};

export const driverOrUnknown = (driver: string | undefined): ProviderDriverKind =>
  ProviderDriverKind.make(driver === undefined || driver.length === 0 ? "unknown" : driver);

/** 生产环境的投影出口：把一条 subagent.updated 事件写进发起线程的事件流。 */
export class DynamicWorkflowProjection extends Context.Service<
  DynamicWorkflowProjection,
  {
    readonly write: (subagent: OrchestrationV2Subagent) => Effect.Effect<void>;
  }
>()("t4/dynamicWorkflows/projection/DynamicWorkflowProjection") {}

export const layer = Layer.effect(
  DynamicWorkflowProjection,
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    return DynamicWorkflowProjection.of({
      write: Effect.fn("DynamicWorkflowProjection.write")(function* (subagent) {
        yield* sink
          .write({
            events: [
              {
                id: EventId.make(NodeCrypto.randomUUID()),
                type: "subagent.updated",
                threadId: subagent.threadId,
                occurredAt: yield* DateTime.now,
                payload: subagent,
              },
            ],
          })
          .pipe(
            Effect.asVoid,
            Effect.catch((cause) =>
              Effect.logWarning("Could not project a dynamic workflow update", {
                runId: subagent.workflow?.runHandles?.runId,
                cause,
              }),
            ),
          );
      }),
    });
  }),
);
