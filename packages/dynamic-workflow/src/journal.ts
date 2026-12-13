/**
 * 职责：记录一次运行按启动顺序发生的宿主调用，并维护运行生命周期状态机。
 * 边界：只存可 JSON 序列化的值；不执行脚本、不接触 QuickJS handle。
 * 不变量：seq 单调递增；停止前未完成的条目保持 started，重放时视为未命中；终态不可再迁移。
 */
import type { AgentOptions, AgentUsage, JsonValue } from "./hooks.ts";

const JOURNAL_KINDS = ["agent", "parallel", "pipeline", "workflow"] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

const JOURNAL_STATUSES = ["started", "completed", "failed"] as const;
export type JournalStatus = (typeof JOURNAL_STATUSES)[number];

export interface JournalEntry {
  readonly seq: number;
  doneSeq?: number;
  readonly group: number;
  readonly kind: JournalKind;
  readonly signature: string;
  status: JournalStatus;
  readonly prompt?: string;
  readonly options?: AgentOptions;
  readonly ref?: string;
  readonly args?: JsonValue;
  outcome?: "ok" | "null";
  nullReason?: string;
  result?: JsonValue;
  error?: string;
  usage?: AgentUsage;
  /** A replay hit re-emits a cached entry; it has no agent row of its own. */
  readonly replayed?: boolean;
}

export interface JournalBeginInput {
  readonly group: number;
  readonly kind: JournalKind;
  readonly signature: string;
  readonly prompt?: string;
  readonly options?: AgentOptions;
  readonly ref?: string;
  readonly args?: JsonValue;
  readonly replayed?: boolean;
}

export interface JournalCompletion {
  readonly outcome: "ok" | "null";
  readonly result?: JsonValue;
  readonly nullReason?: string;
  readonly usage?: AgentUsage;
}

function sumTokens(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left + right;
}

/** 累加两笔用量：失败的尝试已经花掉的 token 不能因为重试或报错而从账上消失。 */
export function mergeUsage(
  current: AgentUsage | undefined,
  next: AgentUsage | undefined,
): AgentUsage | undefined {
  if (current === undefined) return next;
  if (next === undefined) return current;
  const inputTokens = sumTokens(current.inputTokens, next.inputTokens);
  const outputTokens = sumTokens(current.outputTokens, next.outputTokens);
  const totalTokens = sumTokens(current.totalTokens, next.totalTokens);
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
  };
}

function normalizeJson(value: unknown, path: string): JsonValue {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`${path} contains a non-finite number, which is not JSON serializable`);
      }
      return value;
    case "object": {
      if (Array.isArray(value)) {
        return value.map((item, index) => normalizeJson(item, `${path}[${index}]`));
      }
      const record = value as Record<string, unknown>;
      // 普通 `{}` 在 key 为 own "__proto__" 时会走原型 setter，签名会丢掉该键并造成碰撞。
      const normalized: Record<string, JsonValue> = Object.create(null) as Record<
        string,
        JsonValue
      >;
      for (const key of Object.keys(record).sort()) {
        const item = record[key];
        if (item === undefined) continue;
        normalized[key] = normalizeJson(item, `${path}.${key}`);
      }
      return normalized;
    }
    default:
      throw new TypeError(`${path} contains a ${typeof value}, which is not JSON serializable`);
  }
}

// 键顺序不稳定会让同一个选项对象产生不同签名，重放就会在相同调用上错位。
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalizeJson(value, "value"));
}

export function agentSignature(prompt: string, options: AgentOptions): string {
  return canonicalJson({ prompt, options });
}

export function workflowSignature(ref: string, args: JsonValue): string {
  return canonicalJson({ ref, args });
}

export function unitSignature(kind: "parallel" | "pipeline", count: number, stages = 0): string {
  return canonicalJson(kind === "parallel" ? { kind, count } : { kind, count, stages });
}

export class JournalRecorder {
  private readonly recorded: JournalEntry[] = [];
  /** 完成序时钟：与 issue 序（seq）无关，重放靠它决定缓存结果的释放顺序。 */
  private doneCount = 0;

  get entries(): readonly JournalEntry[] {
    return this.recorded;
  }

  snapshot(): JournalEntry[] {
    return structuredClone(this.recorded);
  }

  begin(input: JournalBeginInput): JournalEntry {
    const entry: JournalEntry = {
      seq: this.recorded.length,
      group: input.group,
      kind: input.kind,
      signature: input.signature,
      status: "started",
      ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
      ...(input.options === undefined ? {} : { options: input.options }),
      ...(input.ref === undefined ? {} : { ref: input.ref }),
      ...(input.args === undefined ? {} : { args: input.args }),
      ...(input.replayed === true ? { replayed: true } : {}),
    };
    this.recorded.push(entry);
    return entry;
  }

  complete(entry: JournalEntry, completion: JournalCompletion): void {
    this.markDone(entry);
    entry.status = "completed";
    entry.outcome = completion.outcome;
    if (completion.result !== undefined) entry.result = completion.result;
    if (completion.nullReason !== undefined) entry.nullReason = completion.nullReason;
    const usage = mergeUsage(entry.usage, completion.usage);
    if (usage !== undefined) entry.usage = usage;
  }

  /** 失败的条目也保留已消耗用量：重试与报错不能让预算账少记。 */
  fail(entry: JournalEntry, message: string, usage?: AgentUsage): void {
    this.markDone(entry);
    entry.status = "failed";
    entry.error = message;
    const merged = mergeUsage(entry.usage, usage);
    if (merged !== undefined) entry.usage = merged;
  }

  private markDone(entry: JournalEntry): void {
    if (entry.doneSeq !== undefined) return;
    entry.doneSeq = this.doneCount;
    this.doneCount += 1;
  }
}

const RUN_LIFECYCLE_STATES = ["running", "paused", "stopped", "completed", "failed"] as const;
export type RunLifecycleState = (typeof RUN_LIFECYCLE_STATES)[number];

const ALLOWED_TRANSITIONS: Record<RunLifecycleState, readonly RunLifecycleState[]> = {
  running: ["paused", "stopped", "completed", "failed"],
  paused: ["running", "stopped", "completed", "failed"],
  stopped: [],
  completed: [],
  failed: [],
};

export type LifecycleListener = (state: RunLifecycleState, previous: RunLifecycleState) => void;

export class RunLifecycle {
  private current: RunLifecycleState = "running";
  private readonly listeners: LifecycleListener[] = [];

  get state(): RunLifecycleState {
    return this.current;
  }

  get terminal(): boolean {
    return ALLOWED_TRANSITIONS[this.current].length === 0;
  }

  onTransition(listener: LifecycleListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  pause(): boolean {
    return this.transition("paused");
  }

  resume(): boolean {
    return this.transition("running");
  }

  stop(): boolean {
    return this.transition("stopped");
  }

  complete(): boolean {
    return this.transition("completed");
  }

  fail(): boolean {
    return this.transition("failed");
  }

  private transition(next: RunLifecycleState): boolean {
    const previous = this.current;
    if (!ALLOWED_TRANSITIONS[previous].includes(next)) return false;
    this.current = next;
    for (const listener of this.listeners) {
      try {
        listener(next, previous);
      } catch {
        // 观察者的错误不能破坏状态机。
      }
    }
    return true;
  }
}
