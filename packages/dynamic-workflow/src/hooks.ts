/**
 * 职责：定义动态 workflow 运行时与宿主之间的端口契约：代理端口、workflow 加载器与观察钩子。
 * 边界：只含类型与纯函数，不依赖 N9 服务端，也不导入 QuickJS；运行时把它当作注入面。
 * 不变量：跨界数据必须是可 JSON 序列化的值；代理结果只能经由 AgentOutcome 的形状进入运行时。
 */
import type { JournalEntry, RunLifecycleState } from "./journal.ts";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface AgentUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

/**
 * agent(prompt, opts) 的第二个参数。已知字段按 Claude Code 的脚本接口校验，
 * 其余字段原样转发给代理端口，便于后续 provider 自己扩展。
 */
export interface AgentOptions {
  readonly label?: string;
  readonly phase?: string;
  readonly schema?: JsonValue;
  readonly model?: string;
  readonly effort?: string;
  readonly isolation?: "worktree";
  readonly agentType?: string;
  readonly stallMs?: number;
  readonly [key: string]: JsonValue | undefined;
}

export type AgentOutcome =
  | { readonly status: "ok"; readonly value: JsonValue; readonly usage?: AgentUsage }
  | { readonly status: "null"; readonly reason?: string; readonly usage?: AgentUsage }
  | { readonly status: "error"; readonly message: string; readonly usage?: AgentUsage };

export interface AgentRequest {
  readonly prompt: string;
  readonly options: AgentOptions;
  /** 1 起的脚本行号；宿主错误与日志据此补上调用位置。 */
  readonly line: number;
  readonly signal: AbortSignal;
}

export interface AgentPort {
  agent(request: AgentRequest): Promise<AgentOutcome>;
}

export interface LoadedWorkflow {
  readonly script: string;
  readonly filename?: string;
}

export interface WorkflowLoader {
  load(ref: string, signal: AbortSignal): Promise<LoadedWorkflow>;
}

export interface LogEvent {
  readonly message: string;
  readonly line: number;
}

export interface PhaseEvent {
  readonly title: string;
  readonly line: number;
}

export interface AgentStartEvent {
  readonly prompt: string;
  readonly options: AgentOptions;
  readonly line: number;
}

export interface AgentEndEvent extends AgentStartEvent {
  readonly outcome: AgentOutcome;
}

/** 仅用于展示与测试的观察点；任一钩子抛错都不会中断脚本。 */
export interface DynamicWorkflowHooks {
  onLog?(event: LogEvent): void;
  onPhase?(event: PhaseEvent): void;
  onAgentStart?(event: AgentStartEvent): void;
  onAgentEnd?(event: AgentEndEvent): void;
  onJournal?(entry: JournalEntry): void;
  onLifecycle?(state: RunLifecycleState, previous: RunLifecycleState): void;
  onUnhandledRejection?(message: string): void;
}
