// oxlint-disable effecttsgo/global-timers -- 看门狗需要真实墙钟唤醒宿主等待，本文件刻意不依赖 Effect runtime。
/**
 * 职责：在 QuickJS-WASM 里执行 workflow 脚本，把 agent()/parallel()/workflow() 接到宿主端口并记录重放日志。
 * 边界：只依赖 quickjs-emscripten 与本地模块；不导入 N9 服务端、文件系统、网络或环境变量。
 * 不变量：活跃代理不超并发上限；每个 handle 都 dispose；中断锁存后不再泵微任务；返回值单遍序列化。
 */
import {
  isFail,
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import RELEASE_SYNC from "@jitl/quickjs-singlefile-mjs-release-sync";
import { preflight, type PreflightResult } from "./preflight.ts";
import {
  AgentCallCounter,
  MAX_ITEMS_PER_CALL,
  MAX_JOB_STEPS_PER_BATCH,
  MAX_WORKFLOW_NESTING,
  resolveConcurrency,
  shouldInterruptGuest,
  WorkflowCallCounter,
} from "./limits.ts";
import {
  agentSignature,
  JournalRecorder,
  RunLifecycle,
  workflowSignature,
  type JournalEntry,
  type RunLifecycleState,
} from "./journal.ts";
import { ReplayCursor, isNestedGroupOf, nestedGroupFor } from "./replay.ts";
import { assertAgentSchema, validateJsonSchema } from "./schemaCheck.ts";
import type {
  AgentOptions,
  AgentOutcome,
  AgentPort,
  AgentRequest,
  AgentUsage,
  DynamicWorkflowHooks,
  JsonValue,
  LoadedWorkflow,
  WorkflowLoader,
} from "./hooks.ts";

const SCRIPT_FILENAME = "script.js";
const PRELUDE_FILENAME = "prelude.js";
const DEFAULT_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
/** 访客代码在没有任何宿主回调落地时最多连续执行的时间；超过即判定为失控循环。 */
const DEFAULT_IDLE_EXECUTION_LIMIT_MS = 10_000;
/**
 * QTS_Dump 在宿主 C 栈上递归序列化，嵌套约 4000 层就会抛 RangeError 并让 JS_FreeRuntime 断言；
 * 返回/抛出的值因此改由 prelude 里的单遍迭代序列化处理：读一次属性、同步量深度与环。
 */
const MAX_SERIALIZED_DEPTH = 1000;
const CANCELLATION_GRACE_MS = 50;
// Bound alternate guest-microtask / host-drain finalize loops so self-rearming chains cannot livelock.
const MAX_FINALIZE_QUIESCE_ROUNDS = 4096;
// Clamp wall-clock delays to Node's 32-bit signed setTimeout ceiling and re-arm on wake.
const MAX_TIMEOUT_MS = 2_147_483_647;
const QUIESCENCE_ERROR: DynamicWorkflowError = {
  name: "Error",
  message: "workflow finalize did not quiesce",
};

/** 中断一旦锁存就不再复位：访客用 .catch 接住中断也无法让运行时重新开始泵微任务。 */
const INTERRUPTED_ERROR: DynamicWorkflowError = { name: "InternalError", message: "interrupted" };

// oxlint-disable-next-line effecttsgo/global-date -- 解释器中断钩子需要单调墙钟，这里不在 Effect fiber 内
const monotonicNow = (): number => Date.now();

let quickjsModulePromise: Promise<QuickJSWASMModule> | undefined;

/** 让出一次宏任务：微任务风暴期间宿主仍能处理 IPC/定时器，并给看门狗重新计时的机会。 */
const yieldToEventLoop = (): Promise<void> =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function loadQuickJSModule(): Promise<QuickJSWASMModule> {
  if (quickjsModulePromise === undefined) {
    quickjsModulePromise = newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
  }
  return quickjsModulePromise;
}

export interface DynamicWorkflowRunOptions {
  readonly script: string;
  readonly args?: JsonValue;
  readonly filename?: string;
  readonly agentPort: AgentPort;
  readonly hooks?: DynamicWorkflowHooks;
  readonly maxConcurrency?: number;
  /** null 表示该线程不上报用量，budget.total 为 null。 */
  readonly budgetTotal?: number | null;
  readonly replayJournal?: readonly JournalEntry[];
  readonly loadWorkflow?: WorkflowLoader;
  readonly runId?: string;
  readonly memoryLimitBytes?: number;
  /** Wall-clock budget for guest execution; exceeding it interrupts the interpreter. */
  readonly deadlineMs?: number;
  /** 访客代码在无宿主回调落地时的最长连续执行时间；默认 10 秒，测试可调小。 */
  readonly idleExecutionLimitMs?: number;
  /** Maximum alternate finalize drain rounds before failing with quiescence error (default 4096). */
  readonly finalizeQuiesceLimit?: number;
}

export interface DynamicWorkflowError {
  readonly name: string;
  readonly message: string;
  readonly line?: number;
}

export interface DynamicWorkflowRunResult {
  readonly runId: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly meta: PreflightResult["meta"] | null;
  readonly value?: JsonValue;
  readonly error?: DynamicWorkflowError;
  readonly journal: JournalEntry[];
  readonly agentCalls: number;
  readonly unhandledRejections: readonly string[];
}

export interface DynamicWorkflowRun {
  readonly runId: string;
  readonly meta: PreflightResult["meta"];
  readonly result: Promise<DynamicWorkflowRunResult>;
  readonly state: RunLifecycleState;
  pause(): void;
  resume(): void;
  stop(): void;
  /** 宿主侧在 agent() 之外花掉的 token（例如人触发的单代理重跑）也计入本次运行的预算。 */
  recordUsage(usage: AgentUsage | undefined): void;
}

let nextRunNumber = 1;

function nextRunId(): string {
  const id = `dynamic-workflow-${nextRunNumber}`;
  nextRunNumber += 1;
  return id;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function safeHook(operation: () => void): void {
  try {
    operation();
  } catch {
    // 观察者不得破坏运行。
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object": {
      if (Array.isArray(value)) return value.every(isJsonValue);
      return Object.values(value as Record<string, unknown>).every(isJsonValue);
    }
    default:
      return false;
  }
}

function lineFromStack(stack: string): number | undefined {
  const match = new RegExp(`${SCRIPT_FILENAME}:(\\d+):\\d+`).exec(stack);
  if (match === null) return undefined;
  const line = Number(match[1]);
  return Number.isInteger(line) ? line : undefined;
}

interface DumpResult {
  readonly ok: true;
  readonly value: unknown;
}

interface DumpFailure {
  readonly ok: false;
  readonly reason: "too-deep" | "unserializable" | "interrupted";
}

function parseEnvelope(json: string): DumpResult | DumpFailure {
  let envelope: unknown;
  try {
    envelope = JSON.parse(json);
  } catch {
    return { ok: false, reason: "unserializable" };
  }
  if (typeof envelope !== "object" || envelope === null)
    return { ok: false, reason: "unserializable" };
  const record = envelope as Record<string, unknown>;
  switch (record.kind) {
    case "value":
      return { ok: true, value: record.value };
    case "undefined":
      return { ok: true, value: undefined };
    case "too-deep":
      return { ok: false, reason: "too-deep" };
    case "interrupted":
      return { ok: false, reason: "interrupted" };
    default:
      return { ok: false, reason: "unserializable" };
  }
}

/**
 * 单遍受控序列化：深度、环与属性读取全部在访客侧的同一遍里完成，宿主不再进入 QTS_Dump 的 C 递归。
 * getter/toJSON/Proxy 只能被读一次，因此预检与实际取值之间不存在 TOCTOU 窗口。
 */
function dumpHandle(
  context: QuickJSContext,
  handle: QuickJSHandle,
  serializer: QuickJSHandle | null,
  interrupted: () => boolean,
): DumpResult | DumpFailure {
  if (serializer === null) {
    // 预检阶段还没有序列化器（prelude 自己失败时）：原生 dump 处理的是宿主可控的错误对象。
    try {
      return { ok: true, value: context.dump(handle) };
    } catch {
      return { ok: false, reason: "unserializable" };
    }
  }
  const result = context.callFunction(serializer, context.undefined, handle);
  if (isFail(result)) {
    result.error.dispose();
    return { ok: false, reason: interrupted() ? "interrupted" : "unserializable" };
  }
  let json: string;
  try {
    json = context.getString(result.value);
  } catch {
    result.value.dispose();
    return { ok: false, reason: "unserializable" };
  }
  result.value.dispose();
  if (interrupted()) return { ok: false, reason: "interrupted" };
  return parseEnvelope(json);
}

function describeError(
  context: QuickJSContext,
  handle: QuickJSHandle,
  serializer: QuickJSHandle | null,
  interrupted: () => boolean,
): DynamicWorkflowError {
  const dumped = dumpHandle(context, handle, serializer, interrupted);
  if (!dumped.ok) {
    if (dumped.reason === "interrupted") return INTERRUPTED_ERROR;
    return {
      name: "Error",
      message:
        dumped.reason === "too-deep"
          ? "workflow error value is nested too deeply to inspect"
          : "workflow script failed",
    };
  }
  const value = dumped.value;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "Error";
    const message = typeof record.message === "string" ? record.message : "workflow script failed";
    const line = typeof record.stack === "string" ? lineFromStack(record.stack) : undefined;
    return { name, message, ...(line === undefined ? {} : { line }) };
  }
  return {
    name: "Error",
    message: typeof value === "string" ? value : "workflow script failed",
  };
}

function lineSuffix(line: number): string {
  return line > 0 ? ` (script line ${line})` : "";
}

/** 连续这么多次拿不到用量后，运行时改用「该指令不生效」的结果，不再继续尝试执行上限。 */
const UNREPORTED_BUDGET_CALL_LIMIT = 3;

/**
 * 3.7「预算」一行的旁白：端点不上报用量时 budget.total 为 null，指令不生效。
 * 文案与服务端 `apps/server/src/dynamicWorkflows/budget.ts` 的 `budgetNotAppliedNote` 保持一致。
 */
const budgetNotAppliedMessage = (total: number): string =>
  `The provider did not report token usage, so the +${total} token budget from the prompt does not apply to this run.`;

const nonNegativeFiniteToken = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function usageTokens(usage: AgentUsage | undefined): number {
  if (usage === undefined) return 0;
  const total = nonNegativeFiniteToken(usage.totalTokens);
  if (total !== undefined) return total;
  const input = nonNegativeFiniteToken(usage.inputTokens) ?? 0;
  const output = nonNegativeFiniteToken(usage.outputTokens) ?? 0;
  const summed = input + output;
  return Number.isFinite(summed) ? summed : Number.MAX_SAFE_INTEGER;
}

function normalizeBudgetTotal(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return nonNegativeFiniteToken(value) ?? 0;
}

function addSpentTokens(current: number, added: number): number {
  const next = current + added;
  return Number.isFinite(next) ? next : Number.MAX_SAFE_INTEGER;
}

/**
 * 预算账本的唯一累加点：脚本内的 agent() 结算与宿主侧 recordUsage（单代理重跑）都走这里，
 * 保证「整次运行的实际花费」只有一个来源。usage 缺失时按未上报计数，0 token 的报告仍算上报。
 */
function addUsage(shared: SharedRun, usage: AgentUsage | undefined): void {
  const budget = shared.budget;
  const tokens = usageTokens(usage);
  budget.spent = addSpentTokens(budget.spent, tokens);
  if (budget.total === null) return;
  // 0 token 的报告仍是「上报过」：只有完全没有 usage 才算端点不支持。
  if (usage !== undefined) {
    budget.everReported = true;
    budget.unreported = 0;
    return;
  }
  budget.unreported += 1;
  if (budget.unreported < UNREPORTED_BUDGET_CALL_LIMIT) return;
  if (!budget.everReported) {
    // 3.7「预算」：端点从未上报用量时 budget.total 为 null，并把指令不生效说明一次。
    // 连续 3 次是 P73 的兜底阈值：先给端点几次机会，确认不上报后才放弃执行上限。
    const total = budget.total;
    budget.total = null;
    if (!budget.notAppliedNotified) {
      budget.notAppliedNotified = true;
      safeHook(() => shared.hooks.onLog?.({ message: budgetNotAppliedMessage(total), line: 0 }));
    }
    return;
  }
  // 端点有时上报、有时不上报时预算仍可能失控；保持 P73 的 fail-closed 兜底，
  // 由下一次 agent() 的入口守卫拒绝，而不是在宿主回调里抛错留下悬空 Promise。
  budget.unenforceable = true;
}

interface AgentPayload {
  readonly prompt: string;
  readonly options: AgentOptions;
  readonly line: number;
}

interface WorkflowPayload {
  readonly ref: string;
  readonly args: JsonValue;
  readonly line: number;
}

function parsePayload(json: string, what: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new TypeError(`${what} payload is not valid JSON`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError(`${what} payload must be an object`);
  }
  return parsed as Record<string, unknown>;
}

function normalizeAgentOptions(raw: unknown): AgentOptions {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("agent() options must be an object");
  }
  const record = raw as Record<string, unknown>;
  for (const key of ["label", "phase", "model", "effort", "agentType"] as const) {
    const value = record[key];
    if (value !== undefined && typeof value !== "string") {
      throw new TypeError(`agent() option ${key} must be a string`);
    }
  }
  if (record.isolation !== undefined && record.isolation !== "worktree") {
    throw new TypeError(`agent() option isolation must be "worktree" when provided`);
  }
  if (
    record.stallMs !== undefined &&
    (typeof record.stallMs !== "number" || !Number.isFinite(record.stallMs))
  ) {
    throw new TypeError("agent() option stallMs must be a finite number");
  }
  const options: AgentOptions = { ...(record as Record<string, JsonValue | undefined>) };
  return options;
}

function parseAgentPayload(json: string): AgentPayload {
  const record = parsePayload(json, "agent()");
  if (typeof record.prompt !== "string") throw new TypeError("agent() prompt must be a string");
  const line =
    typeof record.line === "number" && Number.isInteger(record.line) && record.line >= 0
      ? record.line
      : 0;
  return { prompt: record.prompt, options: normalizeAgentOptions(record.options), line };
}

function parseWorkflowPayload(json: string): WorkflowPayload {
  const record = parsePayload(json, "workflow()");
  if (typeof record.ref !== "string" || record.ref.length === 0) {
    throw new TypeError("workflow() expects the name of a saved workflow");
  }
  const rawArgs: unknown = record.args ?? null;
  const args: JsonValue = isJsonValue(rawArgs) ? rawArgs : null;
  const line =
    typeof record.line === "number" && Number.isInteger(record.line) && record.line >= 0
      ? record.line
      : 0;
  return { ref: record.ref, args, line };
}

class BroadcastNotifier {
  private generationCount = 0;
  private readonly waiters = new Set<{ readonly at: number; readonly resolve: () => void }>();

  get generation(): number {
    return this.generationCount;
  }

  notify(): void {
    this.generationCount += 1;
    for (const waiter of Array.from(this.waiters)) {
      if (waiter.at < this.generationCount) {
        this.waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  async wait(at: number, timeoutMs?: number): Promise<void> {
    if (this.generationCount > at) return;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        at,
        resolve: () => {
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        },
      };
      if (timeoutMs !== undefined) {
        // 这个定时器必须让事件循环保持存活：否则只剩本次运行在等待时，进程会先退出而不是被看门狗中断。
        timer = setTimeout(
          () => {
            this.waiters.delete(waiter);
            resolve();
          },
          Math.max(1, timeoutMs),
        );
      }
      this.waiters.add(waiter);
    });
  }
}

interface ScheduledJob {
  start(): Promise<void>;
  cancel(reason: string): void;
}

class AgentScheduler {
  readonly concurrency: number;
  private readonly isPaused: () => boolean;
  private readonly isStopped: () => boolean;
  private readonly queue: ScheduledJob[] = [];
  private readonly active = new Set<ScheduledJob>();
  private readonly idleWaiters: Array<() => void> = [];
  /** 每个任务属于哪个嵌套会话（null 表示父/顶层脚本），用于嵌套 workflow 收尾时只等自己的代理。 */
  private readonly owners = new Map<ScheduledJob, number>();
  private readonly ownerWaiters: Array<{ readonly owner: number; readonly resolve: () => void }> =
    [];
  private stopped = false;
  private cancelTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(concurrency: number, isPaused: () => boolean, isStopped: () => boolean) {
    this.concurrency = concurrency;
    this.isPaused = isPaused;
    this.isStopped = isStopped;
  }

  get size(): number {
    return this.active.size + this.queue.length;
  }

  submit(job: ScheduledJob, owner: number | null = null): void {
    if (this.stopped) {
      job.cancel("workflow run stopped before the agent started");
      return;
    }
    if (owner !== null) this.owners.set(job, owner);
    this.queue.push(job);
    this.pump();
  }

  /** 某个嵌套会话仍未结算的 agent() 数量（排队中也算）。 */
  ownedCount(owner: number): number {
    let count = 0;
    for (const candidate of this.owners.values()) {
      if (candidate === owner) count += 1;
    }
    return count;
  }

  /** 嵌套 workflow 收尾：只等本会话启动的代理，不替父脚本的其他调用买单。 */
  async drainOwned(owner: number): Promise<void> {
    if (this.ownedCount(owner) === 0) return;
    await new Promise<void>((resolve) => {
      this.ownerWaiters.push({ owner, resolve });
    });
  }

  pump(): void {
    if (this.stopped || this.isPaused()) return;
    while (!this.stopped && !this.isPaused() && this.active.size < this.concurrency) {
      const job = this.queue.shift();
      if (job === undefined) break;
      this.active.add(job);
      void job
        .start()
        .catch(() => {
          // start() 内部已把错误交给代理调用方。
        })
        .finally(() => {
          this.active.delete(job);
          this.owners.delete(job);
          if (this.active.size === 0) this.clearCancelTimer();
          this.checkIdle();
          this.checkOwnedIdle();
          this.pump();
        });
    }
    this.checkIdle();
  }

  private clearCancelTimer(): void {
    if (this.cancelTimer === undefined) return;
    clearTimeout(this.cancelTimer);
    this.cancelTimer = undefined;
  }

  stop(reason = "workflow run stopped"): void {
    if (this.stopped) return;
    this.stopped = true;
    const queued = this.queue.splice(0);
    for (const job of queued) {
      this.owners.delete(job);
      job.cancel(`${reason} before the agent started`);
    }
    this.checkOwnedIdle();
    for (const job of Array.from(this.active)) job.cancel(`${reason} while the agent was running`);
    if (this.active.size > 0 && this.cancelTimer === undefined) {
      this.cancelTimer = setTimeout(() => {
        this.cancelTimer = undefined;
        for (const job of Array.from(this.active)) {
          this.active.delete(job);
          this.owners.delete(job);
        }
        this.checkIdle();
        this.checkOwnedIdle();
      }, CANCELLATION_GRACE_MS);
    }
    this.checkIdle();
  }

  dispose(): void {
    this.clearCancelTimer();
    this.stopped = true;
    this.queue.length = 0;
    this.active.clear();
    this.owners.clear();
    this.checkIdle();
    this.checkOwnedIdle();
  }

  async drain(): Promise<void> {
    if (this.size === 0) return;
    await new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private checkIdle(): void {
    if (this.size !== 0) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private checkOwnedIdle(): void {
    if (this.ownerWaiters.length === 0) return;
    for (let index = this.ownerWaiters.length - 1; index >= 0; index -= 1) {
      const waiter = this.ownerWaiters[index];
      if (waiter === undefined || this.ownedCount(waiter.owner) !== 0) continue;
      this.ownerWaiters.splice(index, 1);
      waiter.resolve();
    }
  }
}

interface CancelableTask {
  cancel(reason: string): void;
}

class HostTaskRegistry {
  private readonly cancelables = new Set<CancelableTask>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly drainWaiters: Array<() => void> = [];
  private graceTimer: ReturnType<typeof setTimeout> | undefined;

  get size(): number {
    return this.inFlight.size;
  }

  add(task: CancelableTask): void {
    this.cancelables.add(task);
  }

  remove(task: CancelableTask): void {
    this.cancelables.delete(task);
  }

  track(promise: Promise<unknown>): void {
    this.inFlight.add(promise);
    void promise.finally(() => {
      this.inFlight.delete(promise);
      if (this.inFlight.size === 0) {
        this.clearGrace();
        this.releaseDrainWaiters();
      }
    });
  }

  cancelAll(reason: string): void {
    for (const task of Array.from(this.cancelables)) task.cancel(reason);
    if (this.inFlight.size === 0 || this.graceTimer !== undefined) return;
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      this.inFlight.clear();
      this.releaseDrainWaiters();
    }, CANCELLATION_GRACE_MS);
  }

  dispose(): void {
    this.clearGrace();
    this.cancelables.clear();
    this.inFlight.clear();
    this.releaseDrainWaiters();
  }

  private clearGrace(): void {
    if (this.graceTimer === undefined) return;
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
  }

  private releaseDrainWaiters(): void {
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }

  async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
      });
    }
  }
}

interface SharedRun {
  readonly options: DynamicWorkflowRunOptions;
  readonly hooks: DynamicWorkflowHooks;
  readonly lifecycle: RunLifecycle;
  readonly journal: JournalRecorder;
  readonly replay: ReplayCursor;
  readonly counter: AgentCallCounter;
  readonly scheduler: AgentScheduler;
  readonly hostTasks: HostTaskRegistry;
  readonly notifier: BroadcastNotifier;
  readonly abort: AbortController;
  readonly budget: {
    total: number | null;
    spent: number;
    unreported: number;
    unenforceable: boolean;
    /** 端点是否已经上报过任何一次用量（0 token 的报告也算上报）。 */
    everReported: boolean;
    /** 3.7「预算」一行的提示是否已经发过，避免每次 agent() 重复旁白。 */
    notAppliedNotified: boolean;
  };
  readonly groups: { next: number };
  readonly concurrency: number;
  /** 嵌套会话收集到的未 await rejection；顶层 finalize 把它们并入本次运行的上报。 */
  readonly unhandled: string[];
  /** 墙钟截止时刻（绝对时间）；undefined 表示调用方没给 deadlineMs。模块加载后写入。 */
  deadlineAt: number | undefined;
  deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  /** Explicit finalize failure preserved across subsequent progress.interrupted checks. */
  finalizeError: DynamicWorkflowError | undefined;
  activeContexts: number;
  readonly contextWaiters: Array<() => void>;
  /** 最近一次宿主回调真正落地（或宿主让出事件循环）的时刻，供失控循环看门狗使用。 */
  readonly progress: {
    lastHostSettleAt: number;
    /** 看门狗一旦触发就锁存：访客用 .catch 接住中断也不能重新开始微任务泵。 */
    interrupted: boolean;
  };
  readonly workflows: WorkflowCallCounter;
}

interface GuestOutcome {
  readonly value?: JsonValue;
  readonly error?: DynamicWorkflowError;
  readonly unhandled: readonly string[];
}

function isRunStopped(shared: SharedRun): boolean {
  return shared.lifecycle.state === "stopped";
}

function abortRun(shared: SharedRun): void {
  if (!shared.abort.signal.aborted) shared.abort.abort();
}

// Runs inside QuickJS's interrupt hook: latch and abort only, defer host cancellation until yield.
function latchRunInterrupt(shared: SharedRun): void {
  shared.progress.interrupted = true;
  abortRun(shared);
}

function cancelOutstandingWork(shared: SharedRun, reason: string): void {
  shared.scheduler.stop(reason);
  shared.hostTasks.cancelAll(reason);
  shared.notifier.notify();
}

function interruptRun(shared: SharedRun, reason: string): void {
  shared.progress.interrupted = true;
  abortRun(shared);
  cancelOutstandingWork(shared, reason);
}

function clearDeadlineTimer(shared: SharedRun): void {
  if (shared.deadlineTimer === undefined) return;
  clearTimeout(shared.deadlineTimer);
  shared.deadlineTimer = undefined;
}

function armDeadlineTimer(shared: SharedRun): void {
  clearDeadlineTimer(shared);
  if (shared.deadlineAt === undefined || shared.lifecycle.terminal) return;
  const remaining = shared.deadlineAt - monotonicNow();
  if (!Number.isFinite(remaining)) return;
  const delay = Math.max(1, Math.min(remaining, MAX_TIMEOUT_MS));
  shared.deadlineTimer = setTimeout(() => {
    shared.deadlineTimer = undefined;
    if (shared.lifecycle.terminal) return;
    const left = shared.deadlineAt === undefined ? -1 : shared.deadlineAt - monotonicNow();
    if (left > 0) {
      armDeadlineTimer(shared);
      return;
    }
    if (shared.lifecycle.state === "paused") return;
    interruptRun(shared, "workflow run interrupted: deadline exceeded");
  }, delay);
}

function resolveFinalizeQuiesceLimit(value: number | undefined): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : MAX_FINALIZE_QUIESCE_ROUNDS;
}

function interruptedErrorFor(shared: SharedRun): DynamicWorkflowError {
  return shared.finalizeError ?? INTERRUPTED_ERROR;
}

function exceedQuiescence(shared: SharedRun): DynamicWorkflowError {
  shared.finalizeError ??= QUIESCENCE_ERROR;
  interruptRun(shared, "workflow finalize quiescence limit exceeded");
  return shared.finalizeError;
}

async function waitForGuestContexts(shared: SharedRun): Promise<void> {
  while (shared.activeContexts > 0) {
    await new Promise<void>((resolve) => {
      shared.contextWaiters.push(resolve);
    });
  }
}

function replayEnvelope(entry: JournalEntry): string {
  if (entry.outcome === "null") {
    return JSON.stringify({
      kind: "null",
      ...(entry.nullReason === undefined ? {} : { reason: entry.nullReason }),
    });
  }
  return JSON.stringify({
    kind: "value",
    ...(entry.result === undefined ? {} : { value: entry.result }),
  });
}

interface AgentJobState {
  settled: boolean;
  readonly deferred: QuickJSDeferredPromise;
  readonly entry: JournalEntry;
  readonly request: AgentRequest;
}

interface PendingReplay {
  /** 首轮完成序；旧日志没有 doneSeq 时回退到 issue 序。 */
  readonly order: number;
  readonly deferred: QuickJSDeferredPromise;
  /** 本轮运行的分组（用于 wave 记账）。 */
  readonly group: number;
  /** 旧日志里该条目的分组（用于「同组仍在飞」判定）。 */
  readonly journalGroup: number;
  readonly payload: string;
}

class GuestSession {
  private readonly context: QuickJSContext;
  private readonly runtime: QuickJSRuntime;
  private readonly shared: SharedRun;
  private readonly depth: number;
  /** 嵌套会话的日志分组以触发的 workflow 条目 seq 为命名空间；顶层会话为 null。 */
  private readonly nestedSeq: number | null;
  private nestedGroupIndex = 0;
  private collector: QuickJSHandle | null = null;
  private serialize: QuickJSHandle | null = null;
  private unitDepth = 0;
  private unitGroup: number | null = null;
  /** 本轮已开启的旧日志批次组（由 ReplayCursor.openUnit 返回），收尾时关闭。 */
  private unitBatchGroup: number | null = null;
  /** 本会话里仍未结算的调用所在批次：新调用与它们并发，必须落进同一批次。 */
  private readonly wave = new Map<number, number>();
  /** 已命中但按首轮完成序排队待释放的缓存结果。 */
  private readonly pendingReplay: PendingReplay[] = [];

  private constructor(
    context: QuickJSContext,
    runtime: QuickJSRuntime,
    shared: SharedRun,
    depth: number,
    nestedSeq: number | null,
  ) {
    this.context = context;
    this.runtime = runtime;
    this.shared = shared;
    this.depth = depth;
    this.nestedSeq = nestedSeq;
  }

  static create(
    context: QuickJSContext,
    runtime: QuickJSRuntime,
    shared: SharedRun,
    depth: number,
    nestedSeq: number | null,
  ): GuestSession {
    const session = new GuestSession(context, runtime, shared, depth, nestedSeq);
    session.installHostFunctions();
    return session;
  }

  dispose(): void {
    // 未释放的缓存结果直接丢掉：它们没有结果句柄，只占用一个宿主 promise。
    for (const pending of this.pendingReplay) {
      pending.deferred.dispose();
      this.shared.replay.noteReleased(pending.journalGroup);
    }
    this.pendingReplay.length = 0;
    if (this.collector !== null) {
      this.collector.dispose();
      this.collector = null;
    }
    if (this.serialize !== null) {
      this.serialize.dispose();
      this.serialize = null;
    }
    this.context.dispose();
  }

  async run(body: string, args: JsonValue): Promise<GuestOutcome> {
    this.evaluatePrelude(args);
    return this.evaluateScript(body);
  }

  private latchingInterrupt(): boolean {
    const shared = this.shared;
    if (shared.progress.interrupted) return true;
    const tripped = shouldInterruptGuest({
      now: monotonicNow(),
      lastHostSettleAt: shared.progress.lastHostSettleAt,
      idleLimitMs: shared.options.idleExecutionLimitMs ?? DEFAULT_IDLE_EXECUTION_LIMIT_MS,
      deadline: shared.deadlineAt,
    });
    if (tripped) interruptRun(shared, "workflow run interrupted");
    return tripped;
  }

  /**
   * 单批微任务泵：最多推进 MAX_JOB_STEPS_PER_BATCH 步，每步前后都看中断锁存位。
   * 返回 budget 时调用方必须让出宏任务，避免访客用死循环微任务冻结宿主。
   */
  private pumpJobBatch(): "idle" | "budget" | "interrupted" {
    if (this.shared.progress.interrupted || isRunStopped(this.shared)) return "interrupted";
    const jobs = this.runtime.executePendingJobs(MAX_JOB_STEPS_PER_BATCH);
    if (isFail(jobs)) {
      jobs.error.dispose();
      return "interrupted";
    }
    // 中断会让 VM 提前返回不足一批的执行数：锁存位比返回值更可信。
    if (this.shared.progress.interrupted) return "interrupted";
    if (jobs.value === 0) return "idle";
    return jobs.value >= MAX_JOB_STEPS_PER_BATCH ? "budget" : "idle";
  }

  /** 收尾前把已入队的 rejection 传播完；微任务风暴按批让出，并受看门狗约束。 */
  async drainJobs(): Promise<"idle" | "interrupted"> {
    while (true) {
      const outcome = this.pumpJobBatch();
      if (outcome !== "budget") return outcome;
      if (this.latchingInterrupt()) return "interrupted";
      await yieldToEventLoop();
    }
  }

  collectUnhandled(): readonly string[] {
    // 中断锁存后访客函数不能再调：否则会往已中断的 VM 里再执行一段访客代码。
    if (this.collector === null || this.shared.progress.interrupted) return [];
    const result = this.context.callFunction(this.collector, this.context.undefined);
    if (isFail(result)) {
      result.error.dispose();
      return [];
    }
    const json = this.context.getString(result.value);
    result.value.dispose();
    try {
      const parsed: unknown = JSON.parse(json);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : [];
    } catch {
      return [];
    }
  }

  private installHostFunctions(): void {
    const host = this.context.newObject();
    this.defineFunction(host, "agent", (payload) => this.handleAgent(payload));
    this.defineFunction(host, "workflow", (payload) => this.handleWorkflow(payload));
    this.defineFunction(host, "beginUnit", (kind, signature) =>
      this.handleBeginUnit(kind, signature),
    );
    this.defineFunction(host, "endUnit", (entry) => this.handleEndUnit(entry));
    this.defineFunction(host, "log", (message, line) => this.handleLog(message, line));
    this.defineFunction(host, "phase", (title, line) => this.handlePhase(title, line));
    this.defineFunction(host, "budget", () => this.handleBudget());
    const concurrency = this.context.newNumber(this.shared.concurrency);
    this.context.setProp(host, "concurrency", concurrency);
    concurrency.dispose();
    const maxItems = this.context.newNumber(MAX_ITEMS_PER_CALL);
    this.context.setProp(host, "maxItems", maxItems);
    maxItems.dispose();
    this.context.setProp(this.context.global, "__dw", host);
    host.dispose();
  }

  private defineFunction(
    target: QuickJSHandle,
    name: string,
    implementation: (...args: QuickJSHandle[]) => QuickJSHandle | void,
  ): void {
    const fn = this.context.newFunction(name, implementation);
    this.context.setProp(target, name, fn);
    fn.dispose();
  }

  private evaluatePrelude(args: JsonValue): void {
    const result = this.context.evalCode(buildPreludeSource(args), PRELUDE_FILENAME, {
      type: "global",
    });
    if (isFail(result)) {
      const error = describeError(this.context, result.error, null, () => false);
      result.error.dispose();
      throw new Error(`${error.name}: ${error.message}`);
    }
    const collector = this.context.getProp(result.value, "0");
    const serialize = this.context.getProp(result.value, "1");
    result.value.dispose();
    this.collector = collector;
    this.serialize = serialize;
  }

  private async evaluateScript(body: string): Promise<GuestOutcome> {
    const source = `(async () => {"use strict";${body}\n})()`;
    const evaluation = this.context.evalCode(source, SCRIPT_FILENAME, { type: "global" });
    if (isFail(evaluation)) {
      const error = describeError(
        this.context,
        evaluation.error,
        this.serialize,
        () => this.shared.progress.interrupted,
      );
      evaluation.error.dispose();
      return { error, unhandled: [] };
    }
    const promiseHandle = evaluation.value;
    try {
      const resultPromise = this.context.resolvePromise(promiseHandle);
      let settled = false;
      /** 置真后结算回调不再把句柄交给任何人，而是就地释放：句柄只能被消费一次。 */
      let consumed = false;
      let resolved: Awaited<ReturnType<QuickJSContext["resolvePromise"]>> | undefined;
      let rejected: unknown;
      void resultPromise.then(
        (result) => {
          settled = true;
          if (consumed) {
            result.dispose();
            return;
          }
          resolved = result;
        },
        (error: unknown) => {
          settled = true;
          if (consumed) return;
          rejected = error;
        },
      );

      let jobError: DynamicWorkflowError | undefined;
      while (!settled) {
        // 每步前先看中断锁存位：访客用 .catch 吞掉中断后重启死循环也停在这里。
        if (this.shared.progress.interrupted) {
          jobError = INTERRUPTED_ERROR;
          break;
        }
        const generation = this.shared.notifier.generation;
        // 每次最多跑一批微任务：否则一次调用就会把整条微任务链跑完，宿主永远插不进去。
        const jobs = this.runtime.executePendingJobs(MAX_JOB_STEPS_PER_BATCH);
        if (isFail(jobs)) {
          jobError = describeError(
            jobs.error.context,
            jobs.error,
            this.serialize,
            () => this.shared.progress.interrupted,
          );
          jobs.error.dispose();
          break;
        }
        if (jobs.value > 0) this.shared.notifier.notify();
        if (jobs.value >= MAX_JOB_STEPS_PER_BATCH) {
          // 满批说明后面还有活：先把宏任务让出去，让看门狗与其他请求都能跑。
          if (this.latchingInterrupt()) {
            jobError = INTERRUPTED_ERROR;
            break;
          }
          await yieldToEventLoop();
          continue;
        }
        if (jobs.value === 0 && !isRunStopped(this.shared) && this.releaseNextReplay()) {
          // 只放行一项就回到泵：它的微任务链会发起下一批调用，按首轮完成序继续排队。
          continue;
        }
        await Promise.resolve();
        if (settled) break;
        if (isRunStopped(this.shared)) {
          // 停止后继续把已入队的 rejection 传播完，避免遗留未处置的 QuickJS handle。
          if (!this.runtime.hasPendingJob()) break;
          continue;
        }
        // 访客改写 Promise 时宿主可能永远等不到 settle；没有待宿主任务就按看门狗中断。
        if (this.shouldInterruptHost()) {
          jobError = INTERRUPTED_ERROR;
          break;
        }
        await this.shared.notifier.wait(generation, this.hostWaitTimeoutMs(monotonicNow()));
      }

      // 循环可能被中断/报错提前打破：先把已入队的结算回调排空，再关掉消费窗口。
      // 晚到的结算句柄若不就地释放，会在 context dispose 之后被写进已无人消费的局部变量，
      // 让 runtime.dispose() 在 JS_FreeRuntime 上断言。
      for (let drain = 0; drain < 2; drain += 1) await Promise.resolve();
      consumed = true;
      if (resolved !== undefined && (jobError !== undefined || this.shared.progress.interrupted)) {
        resolved.dispose();
        resolved = undefined;
        jobError = jobError ?? INTERRUPTED_ERROR;
      }

      let outcome: GuestOutcome;
      if (settled && resolved !== undefined) {
        if (isFail(resolved)) {
          const error = describeError(
            this.context,
            resolved.error,
            this.serialize,
            () => this.shared.progress.interrupted,
          );
          resolved.error.dispose();
          outcome = { error, unhandled: [] };
        } else {
          const dumped = dumpHandle(
            this.context,
            resolved.value,
            this.serialize,
            () => this.shared.progress.interrupted,
          );
          resolved.value.dispose();
          if (!dumped.ok) {
            outcome =
              dumped.reason === "interrupted"
                ? { error: INTERRUPTED_ERROR, unhandled: [] }
                : {
                    error: {
                      name: "Error",
                      message:
                        dumped.reason === "too-deep"
                          ? "workflow return value is nested too deeply to serialize"
                          : "workflow return value is not JSON-serializable",
                    },
                    unhandled: [],
                  };
          } else if (dumped.value === undefined) {
            outcome = { unhandled: [] };
          } else if (isJsonValue(dumped.value)) {
            outcome = { value: dumped.value, unhandled: [] };
          } else {
            outcome = {
              error: { name: "Error", message: "workflow return value is not JSON-serializable" },
              unhandled: [],
            };
          }
        }
      } else if (jobError !== undefined) {
        outcome = { error: jobError, unhandled: [] };
      } else if (rejected !== undefined) {
        outcome = {
          error: { name: "Error", message: errorMessage(rejected) },
          unhandled: [],
        };
      } else {
        outcome = { unhandled: [] };
      }
      return outcome;
    } finally {
      promiseHandle.dispose();
    }
  }

  private hostWorkPending(): boolean {
    return this.shared.scheduler.size > 0 || this.shared.hostTasks.size > 0;
  }

  /** Enforce wall-clock deadlines even while host work is pending; apply idle timeout only when idle. */
  private hostWaitTimeoutMs(now: number): number | undefined {
    if (this.shared.lifecycle.state === "paused") return undefined;
    let wait =
      this.shared.deadlineAt === undefined
        ? Number.POSITIVE_INFINITY
        : this.shared.deadlineAt - now;
    if (!this.hostWorkPending()) {
      const idleLimit = this.shared.options.idleExecutionLimitMs ?? DEFAULT_IDLE_EXECUTION_LIMIT_MS;
      const idleIn = this.shared.progress.lastHostSettleAt + idleLimit - now;
      wait = Math.min(wait, idleIn);
    }
    return Number.isFinite(wait) ? Math.max(1, wait) : undefined;
  }

  private shouldInterruptHost(): boolean {
    const shared = this.shared;
    if (shared.lifecycle.state === "paused") return false;
    const deadlinePassed = shared.deadlineAt !== undefined && monotonicNow() >= shared.deadlineAt;
    if (!deadlinePassed && this.hostWorkPending()) return false;
    return this.latchingInterrupt();
  }

  private nextGroup(): number {
    if (this.unitDepth > 0 && this.unitGroup !== null) return this.unitGroup;
    if (this.nestedSeq !== null) {
      const group = nestedGroupFor(this.nestedSeq, this.nestedGroupIndex);
      this.nestedGroupIndex += 1;
      return group;
    }
    // 仍在飞行的调用意味着这次调用与它们并发：沿用同一批次，重放才能把它们的顺序视为无关。
    for (const [group, pending] of this.wave) {
      if (pending > 0) return group;
    }
    const group = this.shared.groups.next;
    this.shared.groups.next += 1;
    return group;
  }

  private enterWave(group: number): void {
    this.wave.set(group, (this.wave.get(group) ?? 0) + 1);
  }

  private leaveWave(group: number): void {
    const pending = (this.wave.get(group) ?? 0) - 1;
    if (pending > 0) this.wave.set(group, pending);
    else this.wave.delete(group);
  }

  private leaveWaveIfTracked(group: number): void {
    if (this.wave.has(group)) this.leaveWave(group);
  }

  /** 命中的结果不立即结算：排进待释放队列，由主循环按首轮完成序逐个放行。 */
  private enqueueReplay(group: number, inUnit: boolean, cached: JournalEntry): QuickJSHandle {
    const deferred = this.context.newPromise();
    if (!inUnit) this.enterWave(group);
    this.shared.replay.noteInFlight(cached);
    this.pendingReplay.push({
      order: cached.doneSeq ?? cached.seq,
      deferred,
      group,
      journalGroup: cached.group,
      payload: replayEnvelope(cached),
    });
    return deferred.handle;
  }

  /**
   * 按首轮完成序释放一个缓存结果：只释放当前最小 doneSeq 的那一项，
   * 让访客的微任务链按首轮顺序重新发起后续调用，而不是被同步结算的反转打乱。
   */
  private releaseNextReplay(): boolean {
    let bestIndex = -1;
    let bestOrder = Number.POSITIVE_INFINITY;
    for (let index = 0; index < this.pendingReplay.length; index += 1) {
      const item = this.pendingReplay[index];
      if (item !== undefined && item.order < bestOrder) {
        bestIndex = index;
        bestOrder = item.order;
      }
    }
    if (bestIndex < 0) return false;
    const [item] = this.pendingReplay.splice(bestIndex, 1);
    if (item === undefined) return false;
    this.resolveDeferred(item.deferred, item.payload);
    this.shared.replay.noteReleased(item.journalGroup);
    this.leaveWaveIfTracked(item.group);
    return true;
  }

  private takeAgentCall(line: number): void {
    try {
      this.shared.counter.take();
    } catch (error) {
      throw new Error(`${errorMessage(error)}${lineSuffix(line)}`, { cause: error });
    }
  }

  private budgetError(): string | undefined {
    const budget = this.shared.budget;
    if (budget.total !== null && budget.unenforceable) {
      return `workflow budget cannot be enforced: the provider reported no token usage for ${UNREPORTED_BUDGET_CALL_LIMIT} agent calls; remove the +${budget.total} instruction or use a provider that reports usage`;
    }
    if (budget.total !== null && budget.spent >= budget.total) {
      return `workflow budget exhausted: spent ${budget.spent} of ${budget.total} tokens`;
    }
    return undefined;
  }

  private handleAgent(payloadHandle: QuickJSHandle): QuickJSHandle {
    const payload = parseAgentPayload(this.context.getString(payloadHandle));
    if (payload.options.schema !== undefined) {
      try {
        assertAgentSchema(payload.options.schema);
      } catch (error) {
        throw new Error(`${errorMessage(error)}${lineSuffix(payload.line)}`, { cause: error });
      }
    }
    const group = this.nextGroup();
    const inUnit = this.unitDepth > 0;
    const signature = agentSignature(payload.prompt, payload.options);
    // 先认领缓存再查预算：命中的是旧运行已经花过的调用，预算守卫不能把它二次拒绝。
    const claim = this.shared.replay.claim("agent", signature);

    if (claim.hit) {
      this.takeAgentCall(payload.line);
      const cached = claim.entry;
      const entry = this.shared.journal.begin({
        group,
        kind: "agent",
        signature,
        prompt: payload.prompt,
        options: payload.options,
        replayed: true,
      });
      this.emitJournal(entry);
      this.shared.journal.complete(entry, {
        outcome: cached.outcome ?? "ok",
        ...(cached.result === undefined ? {} : { result: cached.result }),
        ...(cached.nullReason === undefined ? {} : { nullReason: cached.nullReason }),
        ...(cached.usage === undefined ? {} : { usage: cached.usage }),
      });
      // A resumed run keeps spending the tokens its replayed calls already spent (I36).
      this.addUsage(cached.usage);
      this.emitJournal(entry);
      return this.enqueueReplay(group, inUnit, cached);
    }

    // 被预算拒绝的调用不占用 1000 次调用配额，保持与脚本 prelude 守卫时代一致的计数语义。
    const budgetError = this.budgetError();
    if (budgetError !== undefined) throw new Error(`${budgetError}${lineSuffix(payload.line)}`);
    this.takeAgentCall(payload.line);

    const entry = this.shared.journal.begin({
      group,
      kind: "agent",
      signature,
      prompt: payload.prompt,
      options: payload.options,
    });
    this.emitJournal(entry);
    const deferred = this.context.newPromise();
    const job: AgentJobState = {
      settled: false,
      deferred,
      entry,
      request: {
        prompt: payload.prompt,
        options: payload.options,
        line: payload.line,
        signal: this.shared.abort.signal,
      },
    };
    if (!inUnit) this.enterWave(group);
    this.shared.scheduler.submit(
      {
        start: () => this.runAgent(job),
        cancel: (reason) => this.cancelAgent(job, reason),
      },
      this.nestedSeq,
    );
    return deferred.handle;
  }

  private async runAgent(job: AgentJobState): Promise<void> {
    if (job.settled) return;
    // 排队期间其他代理可能已耗尽预算；真正派出前再查一次，避免排队调用越过上限。
    const budgetError = this.budgetError();
    if (budgetError !== undefined) {
      this.settleAgent(job, { status: "error", message: budgetError });
      return;
    }
    safeHook(() =>
      this.shared.hooks.onAgentStart?.({
        prompt: job.request.prompt,
        options: job.request.options,
        line: job.request.line,
      }),
    );
    let outcome: AgentOutcome;
    try {
      outcome = await this.shared.options.agentPort.agent(job.request);
    } catch (error) {
      outcome = { status: "error", message: `agent port failed: ${errorMessage(error)}` };
    }
    if (job.settled) return;
    this.settleAgent(job, outcome);
  }

  private settleAgent(job: AgentJobState, outcome: AgentOutcome): void {
    job.settled = true;
    const suffix = lineSuffix(job.request.line);
    if (outcome.status === "ok") {
      let value = outcome.value;
      if (job.request.options.schema !== undefined) {
        let validation: ReturnType<typeof validateJsonSchema>;
        try {
          validation = validateJsonSchema(job.request.options.schema, value);
        } catch (error) {
          validation = {
            valid: false,
            reason: `schema validation threw: ${errorMessage(error)}`,
          };
        }
        if (!validation.valid) {
          const message = `agent output failed schema validation: ${validation.reason ?? "unknown reason"}${suffix}`;
          // 失败的调用已经花掉用量：日志和预算都要留住，不能因为报错而归零。
          this.shared.journal.fail(job.entry, message, outcome.usage);
          this.addUsage(outcome.usage);
          this.emitJournal(job.entry);
          this.rejectDeferred(job.deferred, message);
          this.finishAgent(job, outcome);
          return;
        }
      }
      let payload: string;
      try {
        payload = JSON.stringify({ kind: "value", value });
      } catch (error) {
        const message = `agent output is not JSON-serializable: ${errorMessage(error)}${suffix}`;
        this.shared.journal.fail(job.entry, message, outcome.usage);
        this.addUsage(outcome.usage);
        this.emitJournal(job.entry);
        this.rejectDeferred(job.deferred, message);
        this.finishAgent(job, outcome);
        return;
      }
      this.shared.journal.complete(job.entry, {
        outcome: "ok",
        result: value,
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
      });
      this.addUsage(outcome.usage);
      this.emitJournal(job.entry);
      this.resolveDeferred(job.deferred, payload);
      this.finishAgent(job, outcome);
      return;
    }
    if (outcome.status === "null") {
      this.shared.journal.complete(job.entry, {
        outcome: "null",
        ...(outcome.reason === undefined ? {} : { nullReason: outcome.reason }),
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
      });
      this.addUsage(outcome.usage);
      this.emitJournal(job.entry);
      this.resolveDeferred(job.deferred, JSON.stringify({ kind: "null" }));
      this.finishAgent(job, outcome);
      return;
    }
    const message = `${outcome.message}${suffix}`;
    this.shared.journal.fail(job.entry, message, outcome.usage);
    this.addUsage(outcome.usage);
    this.emitJournal(job.entry);
    this.rejectDeferred(job.deferred, message);
    this.finishAgent(job, outcome);
  }

  private finishAgent(job: AgentJobState, outcome: AgentOutcome): void {
    this.leaveWaveIfTracked(job.entry.group);
    safeHook(() =>
      this.shared.hooks.onAgentEnd?.({
        prompt: job.request.prompt,
        options: job.request.options,
        line: job.request.line,
        outcome,
      }),
    );
    this.shared.notifier.notify();
  }

  private cancelAgent(job: AgentJobState, reason: string): void {
    if (job.settled) return;
    job.settled = true;
    this.rejectDeferred(job.deferred, reason);
    this.shared.notifier.notify();
  }

  private resolveDeferred(deferred: QuickJSDeferredPromise, payload: string): void {
    if (!deferred.alive) return;
    this.shared.progress.lastHostSettleAt = monotonicNow();
    const value = this.context.newString(payload);
    deferred.resolve(value);
    value.dispose();
    deferred.dispose();
  }

  private rejectDeferred(deferred: QuickJSDeferredPromise, message: string): void {
    if (!deferred.alive) return;
    this.shared.progress.lastHostSettleAt = monotonicNow();
    const error = this.context.newError(new Error(message));
    deferred.reject(error);
    error.dispose();
    deferred.dispose();
  }

  private handleWorkflow(payloadHandle: QuickJSHandle): QuickJSHandle {
    const payload = parseWorkflowPayload(this.context.getString(payloadHandle));
    if (this.depth >= MAX_WORKFLOW_NESTING) {
      throw new Error(
        `nested workflow depth limit exceeded: at most ${MAX_WORKFLOW_NESTING} level of workflow() nesting is allowed${lineSuffix(payload.line)}`,
      );
    }
    const loader = this.shared.options.loadWorkflow;
    if (loader === undefined) {
      throw new Error(`workflow() requires a loadWorkflow loader${lineSuffix(payload.line)}`);
    }
    // 嵌套会话也会发起 workflow()：计数必须共享本次运行，否则深度 1 的限制可被并行分支绕过。
    try {
      this.shared.workflows.take();
    } catch (error) {
      throw new Error(`${errorMessage(error)}${lineSuffix(payload.line)}`, { cause: error });
    }

    const group = this.nextGroup();
    const inUnit = this.unitDepth > 0;
    const signature = workflowSignature(payload.ref, payload.args);
    const claim = this.shared.replay.claim("workflow", signature);
    const entry = this.shared.journal.begin({
      group,
      kind: "workflow",
      signature,
      ref: payload.ref,
      args: payload.args,
      ...(claim.hit ? { replayed: true } : {}),
    });
    this.emitJournal(entry);

    if (claim.hit) {
      const cached = claim.entry;
      // 嵌套脚本不会重跑：旧日志里属于这次子运行的条目整体消费掉，父脚本后续调用才不会错位。
      const nested = this.shared.replay.consumeNested(cached.seq);
      this.shared.journal.complete(entry, {
        outcome: "ok",
        ...(cached.result === undefined ? {} : { result: cached.result }),
        ...(cached.usage === undefined ? {} : { usage: cached.usage }),
      });
      // 逐条回放子代理的上报语义：0 个代理的纯计算子运行不能被当成一次「未上报用量」。
      const nestedAgents = nested.filter((candidate) => candidate.kind === "agent");
      if (nestedAgents.length > 0) {
        for (const nestedAgent of nestedAgents) this.addUsage(nestedAgent.usage);
      } else if (cached.usage !== undefined) {
        this.addUsage(cached.usage);
      }
      this.emitJournal(entry);
      return this.enqueueReplay(group, inUnit, cached);
    }

    const deferred = this.context.newPromise();
    let settled = false;
    const task: CancelableTask = {
      cancel: (reason: string) => {
        if (settled) return;
        settled = true;
        this.rejectDeferred(deferred, reason);
      },
    };
    this.shared.hostTasks.add(task);
    if (!inUnit) this.enterWave(group);
    const promise = this.executeNestedWorkflow(
      entry,
      deferred,
      payload,
      loader,
      () => settled,
    ).finally(() => {
      this.shared.hostTasks.remove(task);
      this.shared.notifier.notify();
    });
    this.shared.hostTasks.track(promise);
    return deferred.handle;
  }

  private async executeNestedWorkflow(
    entry: JournalEntry,
    deferred: QuickJSDeferredPromise,
    payload: WorkflowPayload,
    loader: WorkflowLoader,
    isSettled: () => boolean,
  ): Promise<void> {
    try {
      const loaded: LoadedWorkflow = await loader.load(payload.ref, this.shared.abort.signal);
      if (isSettled() || isRunStopped(this.shared)) return;
      const prepared = preflight(loaded.script, {
        filename: loaded.filename ?? `workflow-${payload.ref}.js`,
        nestingDepth: this.depth + 1,
      });
      const outcome = await executeGuestScript(
        this.shared,
        this.runtime,
        prepared.body,
        payload.args,
        this.depth + 1,
        false,
        entry.seq,
      );
      if (isSettled() || isRunStopped(this.shared)) return;
      if (outcome.error !== undefined) {
        const message = `${outcome.error.message}${lineSuffix(payload.line)}`;
        this.shared.journal.fail(entry, message, this.nestedUsage(entry.seq));
        this.emitJournal(entry);
        this.rejectDeferred(deferred, message);
        return;
      }
      // 嵌套运行里未 await 的 rejection 已记入 shared.unhandled，由顶层 finalize 统一上报；
      // workflow() 本身仍正常返回子运行的值。
      // workflow 条目带上整棵子运行的用量，续跑命中时由 addUsage 补记，预算才不会漏账。
      const usage = this.nestedUsage(entry.seq);
      this.shared.journal.complete(entry, {
        outcome: "ok",
        ...(outcome.value === undefined ? {} : { result: outcome.value }),
        ...(usage === undefined ? {} : { usage }),
      });
      this.emitJournal(entry);
      this.resolveDeferred(
        deferred,
        JSON.stringify(
          outcome.value === undefined ? { kind: "value" } : { kind: "value", value: outcome.value },
        ),
      );
    } catch (error) {
      if (isSettled() || isRunStopped(this.shared)) return;
      const message = `${errorMessage(error)}${lineSuffix(payload.line)}`;
      this.shared.journal.fail(entry, message, this.nestedUsage(entry.seq));
      this.emitJournal(entry);
      this.rejectDeferred(deferred, message);
    } finally {
      this.leaveWaveIfTracked(entry.group);
    }
  }

  private nestedUsage(seq: number): AgentUsage | undefined {
    let total = 0;
    let reported = false;
    for (const nested of this.shared.journal.entries) {
      if (!isNestedGroupOf(nested.group, seq) || nested.usage === undefined) continue;
      reported = true;
      total = addSpentTokens(total, usageTokens(nested.usage));
    }
    return reported ? { totalTokens: total } : undefined;
  }

  private handleBeginUnit(
    kindHandle: QuickJSHandle,
    signatureHandle: QuickJSHandle,
  ): QuickJSHandle {
    const kindText = this.context.getString(kindHandle);
    if (kindText !== "parallel" && kindText !== "pipeline") {
      throw new TypeError(`unknown workflow unit kind ${JSON.stringify(kindText)}`);
    }
    const signature = this.context.getString(signatureHandle);
    const group = this.nextGroup();
    const marker = this.shared.journal.begin({
      group,
      kind: kindText,
      signature,
    });
    this.emitJournal(marker);
    if (this.unitDepth === 0) {
      this.unitGroup = group;
      // 重放时把旧日志里同签名批次记为「进行中」：该批成员的完成顺序在两轮之间不可比。
      this.unitBatchGroup = this.shared.replay.openUnit(kindText, signature);
    }
    this.unitDepth += 1;
    return this.context.newNumber(marker.seq);
  }

  private handleEndUnit(entryHandle: QuickJSHandle): void {
    const seq = this.context.getNumber(entryHandle);
    const entry = this.shared.journal.entries[seq];
    if (entry !== undefined && entry.status === "started") {
      this.shared.journal.complete(entry, { outcome: "ok" });
      this.emitJournal(entry);
    }
    this.unitDepth = Math.max(0, this.unitDepth - 1);
    if (this.unitDepth === 0) {
      this.unitGroup = null;
      this.shared.replay.closeUnit(this.unitBatchGroup);
      this.unitBatchGroup = null;
    }
  }

  private handleLog(messageHandle: QuickJSHandle, lineHandle: QuickJSHandle): void {
    safeHook(() =>
      this.shared.hooks.onLog?.({
        message: this.context.getString(messageHandle),
        line: this.context.getNumber(lineHandle),
      }),
    );
  }

  private handlePhase(titleHandle: QuickJSHandle, lineHandle: QuickJSHandle): void {
    safeHook(() =>
      this.shared.hooks.onPhase?.({
        title: this.context.getString(titleHandle),
        line: this.context.getNumber(lineHandle),
      }),
    );
  }

  private handleBudget(): QuickJSHandle {
    const budget = this.shared.budget;
    const remaining = budget.total === null ? null : Math.max(0, budget.total - budget.spent);
    return this.context.newString(
      JSON.stringify({ total: budget.total, spent: budget.spent, remaining }),
    );
  }

  private addUsage(usage: AgentUsage | undefined): void {
    addUsage(this.shared, usage);
  }

  private emitJournal(entry: JournalEntry): void {
    safeHook(() => this.shared.hooks.onJournal?.(entry));
  }
}

function buildPreludeSource(args: JsonValue): string {
  const argsLiteral = JSON.stringify(JSON.stringify(args));
  return `
(function () {
  "use strict";
  var host = globalThis.__dw;
  delete globalThis.__dw;
  var SCRIPT_NAME = "script.js";
  function lineOf() {
    var stack = new Error().stack || "";
    var match = new RegExp(SCRIPT_NAME + ":(\\\\d+):\\\\d+").exec(stack);
    return match === null ? 0 : Number(match[1]);
  }
  globalThis.args = JSON.parse(${argsLiteral});
  function currentBudget() { return JSON.parse(host.budget()); }
  // total 是 getter：端点此后被确认不上报用量时，运行时会把它改成 null（3.7「预算」）。
  globalThis.budget = Object.freeze({
    get total() { return currentBudget().total; },
    spent: function () { return currentBudget().spent; },
    remaining: function () { return currentBudget().remaining; }
  });
  var tracked = [];
  function track(promise) {
    var record = { observed: false, settled: false, rejected: false, error: null };
    tracked.push(record);
    promise.then(
      function () { record.settled = true; },
      function (error) { record.settled = true; record.rejected = true; record.error = error; }
    );
    var wrapper = {
      then: function (onFulfilled, onRejected) {
        record.observed = true;
        return promise.then(onFulfilled, onRejected);
      },
      catch: function (onRejected) {
        record.observed = true;
        return promise.then(undefined, onRejected);
      }
    };
    if (typeof promise.finally === "function") {
      wrapper.finally = function (onFinally) {
        record.observed = true;
        return promise.finally(onFinally);
      };
    }
    return wrapper;
  }
  function collectUnhandled() {
    var out = [];
    for (var i = 0; i < tracked.length; i += 1) {
      var record = tracked[i];
      if (!record.observed && record.rejected) {
        out.push(String(record.error && record.error.message ? record.error.message : record.error));
      }
    }
    return JSON.stringify(out);
  }
  globalThis.agent = function agent(prompt, options) {
    var payload = JSON.stringify({
      prompt: String(prompt),
      options: options === undefined ? {} : options,
      line: lineOf()
    });
    return track(host.agent(payload).then(function (json) {
      var envelope = JSON.parse(json);
      return envelope.kind === "null" ? null : envelope.value;
    }));
  };
  globalThis.workflow = function workflow(nameOrRef, workflowArgs) {
    if (typeof nameOrRef !== "string" || nameOrRef.length === 0) {
      throw new TypeError("workflow() expects the name of a saved workflow");
    }
    var payload = JSON.stringify({
      ref: nameOrRef,
      args: workflowArgs === undefined ? null : workflowArgs,
      line: lineOf()
    });
    return track(host.workflow(payload).then(function (json) {
      var envelope = JSON.parse(json);
      return envelope.kind === "null" ? null : envelope.value;
    }));
  };
  var concurrency = host.concurrency;
  var maxItems = host.maxItems;
  function runPool(count, worker) {
    if (count === 0) return Promise.resolve();
    var workers = [];
    var next = 0;
    var width = Math.min(concurrency, count);
    function spawn() {
      return (async function () {
        while (true) {
          var index = next;
          next += 1;
          if (index >= count) return;
          await worker(index);
        }
      })();
    }
    for (var i = 0; i < width; i += 1) workers.push(spawn());
    return Promise.all(workers);
  }
  globalThis.parallel = function parallel(thunks) {
    if (!Array.isArray(thunks)) throw new TypeError("parallel() expects an array of thunks");
    // Proxy 的 length 可以每次读取都不同：只读一次并固定下来，否则上限检查形同虚设。
    var count = thunks.length;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      throw new TypeError("parallel() length must be a non-negative integer");
    }
    if (count > maxItems) {
      throw new Error("parallel() received " + count + " items; the limit is " + maxItems + " items per call");
    }
    var unit = host.beginUnit("parallel", JSON.stringify({ count: count }));
    var results = new Array(count);
    var work = runPool(count, async function (index) {
      try {
        var thunk = thunks[index];
        if (typeof thunk !== "function") throw new TypeError("parallel() item " + index + " is not a function");
        results[index] = await thunk();
      } catch (error) {
        results[index] = null;
      }
    });
    return work.then(function () {
      host.endUnit(unit);
      return results;
    });
  };
  globalThis.pipeline = function pipeline(items) {
    if (!Array.isArray(items)) throw new TypeError("pipeline() expects an array of items");
    var stages = Array.prototype.slice.call(arguments, 1);
    for (var s = 0; s < stages.length; s += 1) {
      if (typeof stages[s] !== "function") throw new TypeError("pipeline() stage " + s + " is not a function");
    }
    var count = items.length;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
      throw new TypeError("pipeline() length must be a non-negative integer");
    }
    if (count > maxItems) {
      throw new Error("pipeline() received " + count + " items; the limit is " + maxItems + " items per call");
    }
    var unit = host.beginUnit("pipeline", JSON.stringify({ count: count, stages: stages.length }));
    var results = new Array(count);
    var work = runPool(count, async function (index) {
      try {
        var previous = items[index];
        for (var s = 0; s < stages.length; s += 1) {
          previous = await stages[s](previous, items[index], index);
        }
        results[index] = previous;
      } catch (error) {
        results[index] = null;
      }
    });
    return work.then(function () {
      host.endUnit(unit);
      return results;
    });
  };
  globalThis.log = function log(message) { host.log(String(message), lineOf()); };
  globalThis.phase = function phase(title) { host.phase(String(title), lineOf()); };
  var RealDate = Date;
  function WorkflowDate() {
    var dateArgs = Array.prototype.slice.call(arguments);
    if (!new.target) {
      throw new TypeError("Date() is not available in workflows; pass a timestamp through args");
    }
    if (dateArgs.length === 0) {
      throw new TypeError("new Date() with no arguments is not available in workflows; pass a timestamp through args");
    }
    if (dateArgs.length === 1 && typeof dateArgs[0] === "string") {
      throw new TypeError("new Date(string) is not available in workflows; parse it with Date.UTC in the host and pass a timestamp through args");
    }
    if (dateArgs.length === 1) return new RealDate(dateArgs[0]);
    return new RealDate(RealDate.UTC.apply(RealDate, dateArgs));
  }
  WorkflowDate.parse = function () {
    throw new TypeError("Date.parse() is not available in workflows; pass a timestamp through args");
  };
  WorkflowDate.UTC = RealDate.UTC;
  WorkflowDate.now = function () {
    throw new TypeError("Date.now() is not available in workflows; pass a timestamp through args");
  };
  Object.defineProperty(WorkflowDate, "now", { value: WorkflowDate.now, writable: false, configurable: false });
  WorkflowDate.prototype = RealDate.prototype;
  var dateProto = RealDate.prototype;
  Object.defineProperty(dateProto, "constructor", { value: WorkflowDate, writable: true, configurable: true });
  dateProto.getTimezoneOffset = function () { return 0; };
  var utcGetters = [
    ["getFullYear", "getUTCFullYear"], ["getMonth", "getUTCMonth"], ["getDate", "getUTCDate"],
    ["getDay", "getUTCDay"], ["getHours", "getUTCHours"], ["getMinutes", "getUTCMinutes"],
    ["getSeconds", "getUTCSeconds"], ["getMilliseconds", "getUTCMilliseconds"]
  ];
  utcGetters.forEach(function (pair) {
    Object.defineProperty(dateProto, pair[0], {
      value: function () { return RealDate.prototype[pair[1]].call(this); },
      writable: true,
      configurable: true
    });
  });
  var utcSetters = [
    ["setFullYear", "setUTCFullYear"], ["setMonth", "setUTCMonth"], ["setDate", "setUTCDate"],
    ["setHours", "setUTCHours"], ["setMinutes", "setUTCMinutes"], ["setSeconds", "setUTCSeconds"],
    ["setMilliseconds", "setUTCMilliseconds"]
  ];
  utcSetters.forEach(function (pair) {
    Object.defineProperty(dateProto, pair[0], {
      value: function () { return RealDate.prototype[pair[1]].apply(this, arguments); },
      writable: true,
      configurable: true
    });
  });
  dateProto.toString = function () { return RealDate.prototype.toISOString.call(this); };
  dateProto.toDateString = function () { return RealDate.prototype.toISOString.call(this).slice(0, 10); };
  dateProto.toTimeString = function () { return RealDate.prototype.toISOString.call(this).slice(11); };
  dateProto.toLocaleString = function () { return RealDate.prototype.toISOString.call(this); };
  dateProto.toLocaleDateString = function () { return RealDate.prototype.toISOString.call(this).slice(0, 10); };
  dateProto.toLocaleTimeString = function () { return RealDate.prototype.toISOString.call(this).slice(11); };
  Object.defineProperty(globalThis, "Date", { value: WorkflowDate, writable: false, configurable: false });
  Object.defineProperty(Math, "random", {
    value: function () {
      throw new TypeError("Math.random() is not available in workflows; pass a value through args");
    },
    writable: false,
    configurable: false
  });
  // 单遍受控序列化：属性只读一次，深度与环在同一次遍历里判定，宿主不再进入 QTS_Dump 的 C 递归。
  // 闭包在脚本运行前捕获内建函数，脚本改写 Set/Object.keys/Array.isArray 也绕不过这里的检查。
  var SerializeSet = Set;
  var SerializeKeys = Object.keys;
  var SerializeIsArray = Array.isArray;
  var SerializeStringify = JSON.stringify;
  var SerializeIsFinite = Number.isFinite;
  var SerializeString = String;
  var SerializeErrorProto = Error.prototype;
  var SerializeDateProto = RealDate.prototype;
  var SerializeToISOString = RealDate.prototype.toISOString;
  var SERIALIZE_MAX_DEPTH = ${MAX_SERIALIZED_DEPTH};
  function errorFields(value) {
    try {
      if (!SerializeErrorProto.isPrototypeOf(value)) return null;
    } catch (error) {
      return null;
    }
    var name = "Error";
    var message = "workflow script failed";
    var stack = null;
    try { if (typeof value.name === "string") name = value.name; } catch (error) {}
    try { if (typeof value.message === "string") message = value.message; } catch (error) {}
    try { if (typeof value.stack === "string") stack = value.stack; } catch (error) {}
    return "{" + SerializeStringify("name") + ":" + SerializeStringify(name) +
      "," + SerializeStringify("message") + ":" + SerializeStringify(message) +
      (stack === null ? "" : "," + SerializeStringify("stack") + ":" + SerializeStringify(stack)) +
      "}";
  }
  function serializeValue(root) {
    var chunks = [];
    var active = new SerializeSet();
    var stack = [[0, root, 1]];
    while (stack.length > 0) {
      var item = stack.pop();
      if (item[0] === 1) { chunks.push(item[1]); continue; }
      if (item[0] === 2) { active.delete(item[1]); chunks.push(item[2]); continue; }
      var value = item[1];
      var depth = item[2];
      if (value === null) { chunks.push("null"); continue; }
      var type = typeof value;
      if (type === "string") { chunks.push(SerializeStringify(value)); continue; }
      if (type === "number") {
        chunks.push(SerializeIsFinite(value) ? SerializeString(value) : "null");
        continue;
      }
      if (type === "boolean") { chunks.push(value ? "true" : "false"); continue; }
      if (type === "undefined") { chunks.push("null"); continue; }
      if (type !== "object") return null;
      if (depth > SERIALIZE_MAX_DEPTH) return "too-deep";
      if (active.has(value)) return "cyclic";
      active.add(value);
      var iso = null;
      try {
        if (SerializeDateProto.isPrototypeOf(value)) {
          iso = SerializeStringify(SerializeToISOString.call(value));
        }
      } catch (error) {
        return "unserializable";
      }
      if (iso !== null) { active.delete(value); chunks.push(iso); continue; }
      var fields = errorFields(value);
      if (fields !== null) { active.delete(value); chunks.push(fields); continue; }
      if (SerializeIsArray(value)) {
        var length = value.length;
        chunks.push("[");
        stack.push([2, value, "]"]);
        for (var index = length - 1; index >= 0; index -= 1) {
          stack.push([0, value[index], depth + 1]);
          if (index > 0) stack.push([1, ","]);
        }
        continue;
      }
      var keys = SerializeKeys(value);
      var pairs = [];
      for (var keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
        var key = keys[keyIndex];
        var child = value[key];
        if (child === undefined) continue;
        pairs.push(key, child);
      }
      chunks.push("{");
      stack.push([2, value, "}"]);
      for (var pairIndex = pairs.length / 2 - 1; pairIndex >= 0; pairIndex -= 1) {
        stack.push([0, pairs[pairIndex * 2 + 1], depth + 1]);
        stack.push([1, (pairIndex > 0 ? "," : "") + SerializeStringify(pairs[pairIndex * 2]) + ":"]);
      }
    }
    return chunks.join("");
  }
  function serialize(root) {
    if (root === undefined) return '{"kind":"undefined"}';
    var body;
    try {
      body = serializeValue(root);
    } catch (error) {
      return '{"kind":"unserializable"}';
    }
    if (body === "too-deep") return '{"kind":"too-deep"}';
    if (body === "cyclic") return '{"kind":"cyclic"}';
    if (body === null) return '{"kind":"unserializable"}';
    return '{"kind":"value","value":' + body + '}';
  }
  return [collectUnhandled, serialize];
})()
`;
}

/**
 * Resolves on the next lifecycle transition. Finalize uses it to stop draining while paused:
 * a resume wakes it to drain again, and a stop wakes it so the run can settle as stopped.
 */
function waitForLifecycleChange(lifecycle: RunLifecycle): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = lifecycle.onTransition(() => {
      unsubscribe();
      resolve();
    });
    if (lifecycle.state !== "paused") {
      unsubscribe();
      resolve();
    }
  });
}

async function executeGuestScript(
  shared: SharedRun,
  runtime: QuickJSRuntime,
  body: string,
  args: JsonValue,
  depth: number,
  finalize: boolean,
  nestedSeq: number | null,
): Promise<GuestOutcome> {
  // 会话开始不再重置看门狗：嵌套 workflow() 从微任务里同步启动时，主线程仍被同一波持续占用。
  const context = runtime.newContext();
  shared.activeContexts += 1;
  let session: GuestSession | undefined;
  try {
    session = GuestSession.create(context, runtime, shared, depth, nestedSeq);
    const quiesceLimit = resolveFinalizeQuiesceLimit(shared.options.finalizeQuiesceLimit);
    let outcome = await session.run(body, args);
    if (shared.progress.interrupted) {
      cancelOutstandingWork(
        shared,
        isRunStopped(shared) ? "workflow run stopped" : "workflow run interrupted",
      );
    }
    if (!finalize && nestedSeq !== null) {
      // Alternate guest microtask pumping and owned-agent drains until both sides quiesce,
      // so agents started inside .then() continuations are waited for too.
      let rounds = 0;
      while (!shared.lifecycle.terminal) {
        if (shared.progress.interrupted) {
          if (!isRunStopped(shared)) cancelOutstandingWork(shared, "workflow run interrupted");
          outcome = { error: interruptedErrorFor(shared), unhandled: [] };
          break;
        }
        if (shared.lifecycle.state === "paused" && shared.scheduler.ownedCount(nestedSeq) > 0) {
          await waitForLifecycleChange(shared.lifecycle);
          continue;
        }
        const drained = await session.drainJobs();
        if (drained === "interrupted") {
          if (!isRunStopped(shared)) cancelOutstandingWork(shared, "workflow run interrupted");
          outcome = { error: interruptedErrorFor(shared), unhandled: [] };
          break;
        }
        if (shared.lifecycle.terminal) break;
        if (shared.scheduler.ownedCount(nestedSeq) === 0) break;
        if (shared.lifecycle.state === "paused") {
          await waitForLifecycleChange(shared.lifecycle);
          continue;
        }
        rounds += 1;
        if (rounds > quiesceLimit) {
          outcome = { error: exceedQuiescence(shared), unhandled: [] };
          break;
        }
        await shared.scheduler.drainOwned(nestedSeq);
      }
      if (shared.progress.interrupted && !isRunStopped(shared)) {
        outcome = { error: interruptedErrorFor(shared), unhandled: [] };
      }
      const unhandled = session.collectUnhandled();
      if (unhandled.length > 0) {
        // 会话即将 dispose：把嵌套的未处理 rejection 交给运行级收集器，由顶层 finalize
        // 与顶层脚本自己的未 await rejection 一起显式上报。
        shared.unhandled.push(...unhandled);
        outcome = { ...outcome, unhandled: [] };
      } else {
        outcome = { ...outcome, unhandled };
      }
    }
    if (finalize) {
      // Alternate guest microtask pumping and host drains until both sides quiesce, so
      // .then(() => agent("B")) continuations launched during finalize are not stranded.
      let rounds = 0;
      while (!shared.lifecycle.terminal) {
        if (shared.progress.interrupted) {
          if (!isRunStopped(shared)) cancelOutstandingWork(shared, "workflow run interrupted");
          outcome = { error: interruptedErrorFor(shared), unhandled: [] };
          break;
        }
        // A pause landing here must not strand launched work: wait for a resume or stop instead of
        // completing with pending host tasks, which would make the run terminal but undrainable.
        if (
          shared.lifecycle.state === "paused" &&
          (shared.hostTasks.size > 0 || shared.scheduler.size > 0)
        ) {
          await waitForLifecycleChange(shared.lifecycle);
          continue;
        }
        const drained = await session.drainJobs();
        if (drained === "interrupted") {
          if (!isRunStopped(shared)) cancelOutstandingWork(shared, "workflow run interrupted");
          outcome = { error: interruptedErrorFor(shared), unhandled: [] };
          break;
        }
        if (shared.lifecycle.terminal) break;
        if (shared.hostTasks.size === 0 && shared.scheduler.size === 0) break;
        if (shared.lifecycle.state === "paused") {
          await waitForLifecycleChange(shared.lifecycle);
          continue;
        }
        rounds += 1;
        if (rounds > quiesceLimit) {
          outcome = { error: exceedQuiescence(shared), unhandled: [] };
          break;
        }
        await shared.hostTasks.drain();
        await shared.scheduler.drain();
      }
      if (shared.progress.interrupted && !isRunStopped(shared)) {
        outcome = { error: interruptedErrorFor(shared), unhandled: [] };
      }
      outcome = {
        ...outcome,
        unhandled: [...session.collectUnhandled(), ...shared.unhandled],
      };
    }
    return outcome;
  } catch (error) {
    return { error: { name: "Error", message: errorMessage(error) }, unhandled: [] };
  } finally {
    try {
      if (session === undefined) context.dispose();
      else session.dispose();
    } finally {
      shared.activeContexts -= 1;
      if (shared.activeContexts === 0) {
        for (const resolve of shared.contextWaiters.splice(0)) resolve();
      }
    }
  }
}

function buildResult(
  runId: string,
  meta: PreflightResult["meta"] | null,
  shared: SharedRun | undefined,
  status: DynamicWorkflowRunResult["status"],
  extras: {
    readonly value?: JsonValue;
    readonly error?: DynamicWorkflowError;
    readonly unhandledRejections?: readonly string[];
  },
): DynamicWorkflowRunResult {
  return {
    runId,
    status,
    meta,
    ...(extras.value === undefined ? {} : { value: extras.value }),
    ...(extras.error === undefined ? {} : { error: extras.error }),
    journal: shared?.journal.snapshot() ?? [],
    agentCalls: shared?.counter.count ?? 0,
    unhandledRejections: extras.unhandledRejections ?? [],
  };
}

async function executeRun(
  shared: SharedRun,
  prepared: PreflightResult,
  runId: string,
): Promise<DynamicWorkflowRunResult> {
  const lifecycle = shared.lifecycle;
  let runtime: QuickJSRuntime | undefined;
  try {
    const module = await loadQuickJSModule();
    if (isRunStopped(shared)) {
      return buildResult(runId, prepared.meta, shared, "stopped", {});
    }
    runtime = module.newRuntime();
    runtime.setMemoryLimit(shared.options.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES);
    // 截止时间从解释器就绪开始算，WASM 模块首次加载不计入调用方的 deadlineMs。
    const deadlineAt =
      shared.options.deadlineMs === undefined || !Number.isFinite(shared.options.deadlineMs)
        ? undefined
        : monotonicNow() + shared.options.deadlineMs;
    shared.deadlineAt =
      deadlineAt !== undefined && Number.isFinite(deadlineAt) ? deadlineAt : undefined;
    // 模块加载属于宿主时间，不计入访客的连续占用：这里才是本轮唯一的看门狗起点。
    shared.progress.lastHostSettleAt = monotonicNow();
    // A runaway guest loop never yields, so only the VM's own interrupt hook can stop it.
    // 即使调用方没给墙钟截止时间，也要用“无宿主回调落地”的看门狗兜底：脚本纯同步死循环
    // 会在 10 秒内被中断，而不是冻结整个服务进程；等待 agent 的时间不计入这个窗口。
    const idleLimit = shared.options.idleExecutionLimitMs ?? DEFAULT_IDLE_EXECUTION_LIMIT_MS;
    runtime.setInterruptHandler(() => {
      // 中断一旦触发就锁存：访客用 .catch 接住后重启的死循环不会被重新放行。
      if (shared.progress.interrupted) return true;
      const tripped = shouldInterruptGuest({
        now: monotonicNow(),
        lastHostSettleAt: shared.progress.lastHostSettleAt,
        idleLimitMs: idleLimit,
        deadline: shared.deadlineAt,
      });
      if (tripped) latchRunInterrupt(shared);
      return tripped;
    });
    if (shared.deadlineAt !== undefined) armDeadlineTimer(shared);
    const outcome = await executeGuestScript(
      shared,
      runtime,
      prepared.body,
      shared.options.args ?? null,
      0,
      true,
      null,
    );
    const stopped = isRunStopped(shared);
    if (stopped) {
      return buildResult(runId, prepared.meta, shared, "stopped", {});
    }
    if (outcome.error !== undefined) {
      lifecycle.fail();
      return buildResult(runId, prepared.meta, shared, "failed", {
        error: outcome.error,
        unhandledRejections: outcome.unhandled,
      });
    }
    if (outcome.unhandled.length > 0) {
      lifecycle.fail();
      return buildResult(runId, prepared.meta, shared, "failed", {
        error: {
          name: "UnhandledRejection",
          message: `unhandled rejection: ${outcome.unhandled.join("; ")}`,
        },
        unhandledRejections: outcome.unhandled,
      });
    }
    lifecycle.complete();
    return buildResult(
      runId,
      prepared.meta,
      shared,
      "completed",
      outcome.value === undefined ? {} : { value: outcome.value },
    );
  } catch (error) {
    lifecycle.fail();
    abortRun(shared);
    cancelOutstandingWork(shared, "workflow run failed");
    return buildResult(runId, prepared.meta, shared, "failed", {
      error: { name: "Error", message: errorMessage(error) },
    });
  } finally {
    clearDeadlineTimer(shared);
    if (runtime !== undefined) {
      await shared.hostTasks.drain();
      await waitForGuestContexts(shared);
      shared.scheduler.dispose();
      shared.hostTasks.dispose();
      try {
        runtime.dispose();
      } catch {
        // 释放失败说明 WASM 堆已不可信：丢掉模块单例，下一轮重新加载而不是继续复用。
        quickjsModulePromise = undefined;
      }
    }
  }
}

function createSharedRun(options: DynamicWorkflowRunOptions, concurrency: number): SharedRun {
  const lifecycle = new RunLifecycle();
  const hooks = options.hooks ?? {};
  if (hooks.onLifecycle !== undefined) {
    lifecycle.onTransition((state, previous) =>
      safeHook(() => hooks.onLifecycle?.(state, previous)),
    );
  }
  const scheduler = new AgentScheduler(
    concurrency,
    () => lifecycle.state === "paused",
    () => lifecycle.state === "stopped",
  );
  return {
    options,
    hooks,
    lifecycle,
    journal: new JournalRecorder(),
    replay: new ReplayCursor(options.replayJournal ?? []),
    counter: new AgentCallCounter(),
    workflows: new WorkflowCallCounter(),
    scheduler,
    hostTasks: new HostTaskRegistry(),
    notifier: new BroadcastNotifier(),
    abort: new AbortController(),
    budget: {
      total: normalizeBudgetTotal(options.budgetTotal),
      spent: 0,
      unreported: 0,
      unenforceable: false,
      everReported: false,
      notAppliedNotified: false,
    },
    groups: { next: 0 },
    concurrency,
    unhandled: [],
    deadlineAt: undefined,
    deadlineTimer: undefined,
    finalizeError: undefined,
    activeContexts: 0,
    contextWaiters: [],
    progress: { lastHostSettleAt: monotonicNow(), interrupted: false },
  };
}

export function startWorkflow(options: DynamicWorkflowRunOptions): DynamicWorkflowRun {
  const prepared = preflight(options.script, { filename: options.filename ?? SCRIPT_FILENAME });
  const concurrency = resolveConcurrency(options.maxConcurrency);
  const shared = createSharedRun(options, concurrency);
  const runId = options.runId ?? nextRunId();
  const result = executeRun(shared, prepared, runId);
  return {
    runId,
    meta: prepared.meta,
    result,
    get state() {
      return shared.lifecycle.state;
    },
    pause() {
      if (!shared.lifecycle.pause()) return;
      shared.scheduler.pump();
      shared.notifier.notify();
    },
    resume() {
      if (!shared.lifecycle.resume()) return;
      if (shared.deadlineAt !== undefined) {
        if (monotonicNow() >= shared.deadlineAt) {
          clearDeadlineTimer(shared);
          interruptRun(shared, "workflow run interrupted: deadline exceeded");
        } else {
          armDeadlineTimer(shared);
        }
      }
      // Do not count paused time against the guest idle watchdog window.
      shared.progress.lastHostSettleAt = monotonicNow();
      shared.scheduler.pump();
      shared.notifier.notify();
    },
    stop() {
      if (!shared.lifecycle.stop()) return;
      shared.progress.interrupted = true;
      abortRun(shared);
      shared.scheduler.stop("workflow run stopped");
      shared.hostTasks.cancelAll("workflow run stopped");
      shared.notifier.notify();
    },
    recordUsage(usage: AgentUsage | undefined) {
      addUsage(shared, usage);
    },
  };
}

export async function runWorkflow(
  options: DynamicWorkflowRunOptions,
): Promise<DynamicWorkflowRunResult> {
  try {
    return await startWorkflow(options).result;
  } catch (error) {
    return {
      runId: options.runId ?? nextRunId(),
      status: "failed",
      meta: null,
      error: { name: "Error", message: errorMessage(error) },
      journal: [],
      agentCalls: 0,
      unhandledRejections: [],
    };
  }
}
