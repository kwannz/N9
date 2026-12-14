/**
 * 职责：把动态 workflow 的阶段、代理进度、旁白与暂停状态聚合后投影成发起线程上的一条 app_owned 子代理记录。
 * 边界：不直接写事件库；由注入的 transport 落到 EventSink，测试用替身断言写入次数。
 * 不变量：同一段 250ms 内最多一次写入（新建投影器的首次状态写入不跳过）；终态把阶段一次性结算完；
 *           代理按启动顺序聚合、不逐 token；旁白与提示词按字素截断；人触发的重跑行不被运行时结束事件匹配。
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
import { agentSignature } from "@t4tools/dynamic-workflow/journal";
import { graphemeCutIndex } from "@t4tools/shared/String";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- event ids need only be unique in this process
import * as NodeCrypto from "node:crypto";

import * as EventSink from "../orchestration-v2/EventSink.ts";

const PROJECTION_INTERVAL_MS = 250;
/** 旁白行只保留最近几条：运行卡片的用途是说明当前状态，不是日志流。 */
const PROJECTION_NARRATION_LIMIT = 10;
/** 单条旁白与代理提示词的上限：脚本可以写入任意长文本，投影不能跟着涨。 */
const NARRATION_LINE_LIMIT = 500;
const PROMPT_LIMIT = 2000;

/** 按字素截断，超长时补省略号；返回的前缀不会劈开代理项对、emoji 或组合字符。 */
export const cutGraphemes = (text: string, limit: number): string => {
  const characters = [...text];
  if (characters.length <= limit) return text;
  const end = graphemeCutIndex(characters, limit);
  return `${characters.slice(0, end).join("")}…`;
};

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

/** 节流窗口的尾巴：第一次被跳过的写入安排一次补写，burst 结束后仍能看到最终状态。 */
export interface ProjectionTimer {
  schedule(delayMs: number, callback: () => void): () => void;
}

const defaultTimer: ProjectionTimer = {
  schedule: (delayMs, callback) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- The projector is a synchronous aggregator; the trailing write runs outside any Effect fiber.
    const timer = setTimeout(callback, delayMs);
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};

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
  /** 重启用的原始选项；只留在服务端，不上投影。 */
  options?: AgentOptions;
  line: number;
  attempt: number;
  journalSeq?: number;
  /** 由人在运行之外重跑的行；运行时的结束事件不得匹配到它。 */
  external?: boolean;
  result?: string;
  error?: string;
  threadId?: ThreadId;
  turnId?: string;
  tokens?: number;
  startedAt?: number;
  completedAt?: number;
}

/** 单代理控制需要的原始调用信息；id 是投影内的稳定下标。 */
export interface ProjectedAgentControl {
  readonly index: number;
  readonly label: string;
  readonly prompt: string;
  readonly options: AgentOptions;
  readonly line: number;
  readonly status: DynamicWorkflowRunAgent["status"];
  readonly threadId: ThreadId | undefined;
  readonly turnId: string | undefined;
}

const nonNegativeFiniteToken = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

const addFiniteTokens = (current: number, added: number): number => {
  const next = current + added;
  return Number.isFinite(next) ? next : Number.MAX_SAFE_INTEGER;
};

const usageTokens = (usage: AgentOutcome["usage"]): number | undefined => {
  if (usage === undefined) return undefined;
  const total = nonNegativeFiniteToken(usage.totalTokens);
  if (total !== undefined) return total;
  const input = nonNegativeFiniteToken(usage.inputTokens);
  const output = nonNegativeFiniteToken(usage.outputTokens);
  if (input === undefined && output === undefined) return undefined;
  const summed = (input ?? 0) + (output ?? 0);
  return Number.isFinite(summed) ? summed : Number.MAX_SAFE_INTEGER;
};

export class WorkflowProjector {
  private readonly transport: ProjectionTransport;
  private readonly info: ProjectionRunInfo;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly timer: ProjectionTimer;
  private cancelTrailing: (() => void) | undefined;
  private readonly phases: MutablePhase[];
  private readonly agents: MutableAgent[] = [];
  private status: DynamicWorkflowRunStatus = "awaiting_approval";
  private resultText: string | undefined;
  private error: string | undefined;
  private totalTokens = 0;
  private noteText: string | undefined;
  private readonly narration: string[] = [];
  /** 已记录、尚未对上代理行的调用 seq，按签名分组；同签名的调用可以互换。 */
  private readonly agentSeqs = new Map<string, number[]>();
  private readonly recordedAgentSeqs = new Set<number>();
  private paused = false;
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
    /** 测试注入；缺省用 `setTimeout`（unref 后不会拖住进程退出）。 */
    readonly timer?: ProjectionTimer;
  }) {
    this.transport = options.transport;
    this.info = options.run;
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? PROJECTION_INTERVAL_MS;
    this.timer = options.timer ?? defaultTimer;
    this.phases = (options.phases ?? []).map((phase) => ({
      title: phase.title,
      ...(phase.detail === undefined ? {} : { detail: phase.detail }),
      ...(phase.model === undefined ? {} : { model: phase.model }),
      status: "pending",
    }));
  }

  setStatus(status: DynamicWorkflowRunStatus): void {
    // 终态即锁定：重启后重建的投影器只能把滞后卡片收口到真实终态，任何反向覆盖都必须忽略。
    if (this.isTerminal(this.status)) return;
    // 恢复运行（active.resume()）先发 running 再 setPaused(false)：这里清掉的暂停同样是必须落盘的可见状态，
    // 否则同状态提前返回会让卡片卡死在 Paused。
    const clearedPause = status === "running" && this.paused;
    if (clearedPause) this.paused = false;
    // 初始 status 就是 awaiting_approval：首次同状态调用仍须落一次卡片，否则待审批的运行在发起线程上不可见。
    if (this.status === status && !clearedPause && this.lastFlush !== -Infinity) return;
    this.status = status;
    if (status === "running" && this.startedAt === undefined) this.startedAt = this.now();
    if (this.isTerminal(status)) {
      if (this.endedAt === undefined) this.endedAt = this.now();
      this.paused = false;
      // 终态把阶段一次性结算完：没有阶段会在运行结束后永远停在 running。
      for (const phase of this.phases) {
        const rows = this.agents.filter((agent) => agent.phase === phase.title);
        if (
          status === "completed" ||
          (rows.length > 0 && rows.every((row) => row.status !== "running"))
        ) {
          phase.status = "completed";
        } else {
          phase.status = "pending";
        }
      }
    }
    // A rendered status change is not batching noise: it is what a person is waiting for.
    this.flush(true);
  }

  /** 原位暂停/继续；只改人的可见状态，不动脚本或子线程。 */
  setPaused(paused: boolean): void {
    if (this.status !== "running" || this.paused === paused) return;
    this.paused = paused;
    this.flush(true);
  }

  isPaused(): boolean {
    return this.paused;
  }

  setResult(text: string | undefined, error: string | undefined): void {
    this.resultText = text;
    this.error = error;
    this.flush(true);
  }

  /** 从持久化的终态行与日志重建卡片内容；不主动推送，由随后的 setStatus 一次性收口。 */
  restorePersisted(input: {
    readonly resultText?: string | undefined;
    readonly error?: string | undefined;
    readonly startedAt?: number | undefined;
    readonly endedAt?: number | undefined;
    readonly agents?: ReadonlyArray<DynamicWorkflowRunAgent> | undefined;
    readonly totalTokens?: number | undefined;
  }): void {
    this.resultText = input.resultText;
    this.error = input.error;
    if (input.startedAt !== undefined) this.startedAt = input.startedAt;
    if (input.endedAt !== undefined) this.endedAt = input.endedAt;
    for (const agent of input.agents ?? []) {
      const tokens = nonNegativeFiniteToken(agent.tokens);
      this.agents.push({
        id: agent.id,
        ...(agent.label === undefined ? {} : { label: agent.label }),
        ...(agent.phase === undefined ? {} : { phase: agent.phase }),
        status: agent.status,
        ...(agent.prompt === undefined ? {} : { prompt: agent.prompt }),
        line: this.agents.length + 1,
        attempt: 1,
        ...(agent.result === undefined ? {} : { result: agent.result }),
        ...(agent.error === undefined ? {} : { error: agent.error }),
        ...(agent.threadId === undefined ? {} : { threadId: agent.threadId }),
        ...(agent.turnId === undefined ? {} : { turnId: agent.turnId }),
        ...(tokens === undefined ? {} : { tokens }),
        ...(agent.startedAt === undefined ? {} : { startedAt: agent.startedAt }),
        ...(agent.completedAt === undefined ? {} : { completedAt: agent.completedAt }),
      });
    }
    const explicitTotal = nonNegativeFiniteToken(input.totalTokens);
    if (explicitTotal !== undefined) {
      this.totalTokens = explicitTotal;
    } else {
      this.totalTokens = this.agents.reduce((sum, agent) => {
        const tokens = nonNegativeFiniteToken(agent.tokens);
        return tokens === undefined ? sum : addFiniteTokens(sum, tokens);
      }, 0);
    }
  }

  phase(title: string): void {
    this.currentPhase = title;
    const phase = this.phases.find((candidate) => candidate.title === title);
    if (phase !== undefined) phase.status = "running";
    // Runtime-discovered phases join the projection when they start (append-only).
    else this.phases.push({ title, status: "running" });
    // A phase boundary is the aggregation unit P72 promises; write it at once.
    this.flush(true);
  }

  /** 旁白行（log 或模型回退说明）；随下一次节流写入，不单独推送。 */
  note(message: string): void {
    const line = cutGraphemes(message, NARRATION_LINE_LIMIT);
    this.noteText = line;
    this.narration.push(line);
    if (this.narration.length > PROJECTION_NARRATION_LIMIT) {
      this.narration.splice(0, this.narration.length - PROJECTION_NARRATION_LIMIT);
    }
    this.flush(false);
  }

  /** 运行时的每个日志条目进入投影；同一 seq 的 begin/complete 只记一次。 */
  recordAgentJournal(entry: {
    readonly seq: number;
    readonly kind: string;
    readonly signature: string;
    /** A replay hit re-emits an old call; no agent row will ever start for it. */
    readonly replayed?: boolean;
  }): void {
    if (entry.kind !== "agent" || entry.replayed === true) return;
    if (this.recordedAgentSeqs.has(entry.seq)) return;
    this.recordedAgentSeqs.add(entry.seq);
    const list = this.agentSeqs.get(entry.signature);
    if (list === undefined) this.agentSeqs.set(entry.signature, [entry.seq]);
    else list.push(entry.seq);
  }

  agentStart(event: {
    readonly prompt: string;
    readonly options: AgentOptions;
    readonly line: number;
  }): void {
    this.agentCounter += 1;
    const phase = event.options.phase ?? this.currentPhase;
    const signature = agentSignature(event.prompt, event.options);
    const journalSeq = this.agentSeqs.get(signature)?.shift();
    this.agents.push({
      id: `agent-${this.agentCounter}-${event.line}`,
      ...(event.options.label === undefined ? {} : { label: event.options.label }),
      ...(phase === undefined ? {} : { phase }),
      status: "running",
      prompt: event.prompt,
      options: event.options,
      line: event.line,
      attempt: 1,
      ...(journalSeq === undefined ? {} : { journalSeq }),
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
    // Events carry no id; the oldest matching running row is this call's row. Prefer the row in
    // the event's phase, then fall back to any running row with the same prompt/label: an agent
    // that ends after the script moved to the next phase must still settle its own row and cost.
    // Rows restarted by a person belong to nobody in the runtime, so skip them.
    const matches = (agent: MutableAgent): boolean =>
      agent.status === "running" &&
      agent.external !== true &&
      agent.prompt === event.prompt &&
      agent.label === event.options.label;
    const announcedPhase = event.options.phase ?? this.currentPhase;
    const row =
      (announcedPhase === undefined
        ? undefined
        : this.agents.find((agent) => matches(agent) && agent.phase === announcedPhase)) ??
      this.agents.find(matches);
    if (row !== undefined) this.applyOutcome(row, event.outcome);
    // Batched like any other change: a burst of failures must not write one full card per agent.
    // A failed/stopped row schedules the trailing write, so it is still visible within one
    // interval even when nothing else follows.
    this.flush(false, event.outcome.status !== "ok");
  }

  /** 单代理控制的行快照；未知下标返回 undefined，由调用方失败关闭。 */
  agentControlAt(index: number): ProjectedAgentControl | undefined {
    const row = this.agents[index];
    if (row === undefined || row.prompt === undefined || row.options === undefined)
      return undefined;
    return {
      index,
      label: row.label ?? row.id,
      prompt: row.prompt,
      options: row.options,
      line: row.line,
      status: row.status,
      threadId: row.threadId,
      turnId: row.turnId,
    };
  }

  agentIndexByThreadId(threadId: ThreadId): number | undefined {
    const index = this.agents.findIndex((agent) => agent.threadId === threadId);
    return index < 0 ? undefined : index;
  }

  agentJournalSeqAt(index: number): number | undefined {
    return this.agents[index]?.journalSeq;
  }

  /** 人触发的重跑：立即显示为新的一次尝试；结果由 finishAgentAt 收口。 */
  restartAgentAt(index: number): boolean {
    const row = this.agents[index];
    if (row === undefined) return false;
    row.status = "running";
    row.attempt += 1;
    row.external = true;
    row.startedAt = this.now();
    delete row.result;
    delete row.error;
    delete row.completedAt;
    delete row.threadId;
    delete row.turnId;
    this.flush(true);
    return true;
  }

  finishAgentAt(index: number, outcome: AgentOutcome): void {
    const row = this.agents[index];
    if (row === undefined) return;
    this.applyOutcome(row, outcome);
    this.flush(true);
  }

  attachThreadAt(index: number, threadId: ThreadId, turnId: string): void {
    const row = this.agents[index];
    if (row === undefined) return;
    row.threadId = threadId;
    row.turnId = turnId;
    this.flush(false);
  }

  private applyOutcome(row: MutableAgent, outcome: AgentOutcome): void {
    row.status =
      outcome.status === "ok" ? "completed" : outcome.status === "null" ? "stopped" : "failed";
    if (outcome.status === "ok") {
      row.result = summarize(outcome.value);
      delete row.error;
    } else if (outcome.status === "null") {
      if (outcome.reason !== undefined) row.error = outcome.reason;
    } else {
      row.error = outcome.message;
    }
    const tokens = usageTokens(outcome.usage);
    if (tokens !== undefined) {
      row.tokens = tokens;
      this.totalTokens = addFiniteTokens(this.totalTokens, tokens);
    }
    row.completedAt = this.now();
    this.markPhaseProgress(row.phase);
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
        agent.external !== true &&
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
      agents: this.agents.map((agent): DynamicWorkflowRunAgent => ({
        id: agent.id,
        status: agent.status,
        ...(agent.label === undefined ? {} : { label: agent.label }),
        ...(agent.phase === undefined ? {} : { phase: agent.phase }),
        ...(agent.prompt === undefined ? {} : { prompt: agent.prompt }),
        ...(agent.result === undefined ? {} : { result: agent.result }),
        ...(agent.error === undefined ? {} : { error: agent.error }),
        ...(agent.threadId === undefined ? {} : { threadId: agent.threadId }),
        ...(agent.turnId === undefined ? {} : { turnId: agent.turnId }),
        ...(agent.tokens === undefined ? {} : { tokens: agent.tokens }),
        ...(agent.startedAt === undefined ? {} : { startedAt: agent.startedAt }),
        ...(agent.completedAt === undefined ? {} : { completedAt: agent.completedAt }),
      })),
      totalTokens: this.totalTokens,
    };
  }

  /**
   * 只有终态或阶段切换才把写入频率抬到一次一事；其余按 interval 合并。
   * `trailing` 表示这次变化（失败/停止的代理行）必须在窗口尾补写一次。
   */
  private flush(force: boolean, trailing = false): void {
    const now = this.now();
    if (!force && now - this.lastFlush < this.intervalMs) {
      if (trailing) this.scheduleTrailing(now);
      return;
    }
    this.flushNow(now);
  }

  private flushNow(now: number): void {
    this.cancelTrailing?.();
    this.cancelTrailing = undefined;
    this.lastFlush = now;
    this.transport.send(this.build());
  }

  private scheduleTrailing(now: number): void {
    if (this.cancelTrailing !== undefined) return;
    const delay = Math.max(0, this.intervalMs - (now - this.lastFlush));
    this.cancelTrailing = this.timer.schedule(delay, () => {
      this.cancelTrailing = undefined;
      this.flushNow(this.now());
    });
  }

  private markPhaseProgress(phaseTitle: string | undefined): void {
    if (phaseTitle === undefined) return;
    const phase = this.phases.find((candidate) => candidate.title === phaseTitle);
    if (phase === undefined) return;
    const rows = this.agents.filter((agent) => agent.phase === phaseTitle);
    // 与客户端 P74-1 的口径一致：还有 running 行就是 running，全部结算（含失败/停止）就是 done。
    phase.status = rows.some((agent) => agent.status === "running")
      ? "running"
      : rows.length > 0
        ? "completed"
        : phase.status;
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
          ? this.paused
            ? "waiting"
            : "running"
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
        agents: this.agents.map((agent, index) => {
          // The client groups agents strictly by phaseIndex; phaseTitle alone leaves every
          // declared phase empty and files all agents under "unphased".
          const phaseIndex =
            agent.phase === undefined
              ? undefined
              : this.phases.findIndex((phase) => phase.title === agent.phase);
          return {
            index,
            label: agent.label ?? agent.id,
            state: agent.status,
            ...(agent.attempt > 1 ? { attempt: agent.attempt } : {}),
            ...(agent.phase === undefined ? {} : { phaseTitle: agent.phase }),
            ...(phaseIndex === undefined || phaseIndex < 0 ? {} : { phaseIndex }),
            ...(agent.threadId === undefined ? {} : { childThreadId: agent.threadId }),
            ...(agent.tokens === undefined ? {} : { totalTokens: agent.tokens }),
            ...(agent.startedAt === undefined ? {} : { startedAt: agent.startedAt }),
            ...(agent.completedAt === undefined ? {} : { completedAt: agent.completedAt }),
            ...(agent.prompt === undefined
              ? {}
              : { prompt: cutGraphemes(agent.prompt, PROMPT_LIMIT) }),
            ...(agent.result === undefined ? {} : { result: agent.result }),
          };
        }),
        ...(this.totalTokens === 0 ? {} : { totalTokens: this.totalTokens }),
        ...(this.paused ? { paused: true } : {}),
        ...(this.narration.length === 0 ? {} : { narration: [...this.narration] }),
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
  return text === undefined ? "" : cutGraphemes(text, 1999);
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
      fetch: { tool: "t4_dynamic_workflow", arguments: { getRunId: input.runId } },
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
            // runFork 下缺陷会直接杀掉 fiber：catchCause 把失败与 defect 都落到日志，投影永不反噬运行。
            Effect.catchCause((cause) =>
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
