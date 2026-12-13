/**
 * 职责：在 QuickJS-WASM 隔离解释器里执行 workflow 脚本，把 agent()/parallel()/pipeline()/workflow()
 * 接到注入的宿主端口，并按启动顺序写入重放日志。
 * 边界：只依赖 quickjs-emscripten 与本地模块；不导入 T4 服务端、文件系统、网络或环境变量。
 * 不变量：同时活跃的代理不超过并发上限；每个 QuickJS handle 都 dispose；未 await 的 rejection 显式上报。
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
  MAX_WORKFLOW_NESTING,
  resolveConcurrency,
  shouldInterruptGuest,
} from "./limits.ts";
import {
  agentSignature,
  JournalRecorder,
  RunLifecycle,
  workflowSignature,
  type JournalEntry,
  type RunLifecycleState,
} from "./journal.ts";
import { ReplayCursor } from "./replay.ts";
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

// oxlint-disable-next-line effecttsgo/global-date -- 解释器中断钩子需要单调墙钟，这里不在 Effect fiber 内
const monotonicNow = (): number => Date.now();

let quickjsModulePromise: Promise<QuickJSWASMModule> | undefined;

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

function describeError(context: QuickJSContext, handle: QuickJSHandle): DynamicWorkflowError {
  const dumped: unknown = context.dump(handle);
  if (typeof dumped === "object" && dumped !== null && !Array.isArray(dumped)) {
    const record = dumped as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : "Error";
    const message = typeof record.message === "string" ? record.message : "workflow script failed";
    const line = typeof record.stack === "string" ? lineFromStack(record.stack) : undefined;
    return { name, message, ...(line === undefined ? {} : { line }) };
  }
  return {
    name: "Error",
    message: typeof dumped === "string" ? dumped : "workflow script failed",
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

function usageTokens(usage: AgentUsage | undefined): number {
  if (usage === undefined) return 0;
  if (usage.totalTokens !== undefined) return usage.totalTokens;
  return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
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

  async wait(at: number): Promise<void> {
    if (this.generationCount > at) return;
    await new Promise<void>((resolve) => {
      this.waiters.add({ at, resolve });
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
  private stopped = false;

  constructor(concurrency: number, isPaused: () => boolean, isStopped: () => boolean) {
    this.concurrency = concurrency;
    this.isPaused = isPaused;
    this.isStopped = isStopped;
  }

  get size(): number {
    return this.active.size + this.queue.length;
  }

  submit(job: ScheduledJob): void {
    if (this.stopped) {
      job.cancel("workflow run stopped before the agent started");
      return;
    }
    this.queue.push(job);
    this.pump();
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
          this.checkIdle();
          this.pump();
        });
    }
    this.checkIdle();
  }

  stop(): void {
    this.stopped = true;
    const queued = this.queue.splice(0);
    for (const job of queued) job.cancel("workflow run stopped before the agent started");
    for (const job of Array.from(this.active))
      job.cancel("workflow run stopped while the agent was running");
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
}

interface CancelableTask {
  cancel(reason: string): void;
}

class HostTaskRegistry {
  private readonly cancelables = new Set<CancelableTask>();
  private readonly inFlight = new Set<Promise<unknown>>();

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
    });
  }

  cancelAll(reason: string): void {
    for (const task of Array.from(this.cancelables)) task.cancel(reason);
  }

  async drain(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled(this.inFlight);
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
  /** 最近一次宿主回调落地或访客会话开始的时刻，供失控循环看门狗使用。 */
  readonly progress: { lastHostSettleAt: number };
}

interface GuestOutcome {
  readonly value?: JsonValue;
  readonly error?: DynamicWorkflowError;
  readonly unhandled: readonly string[];
}

function isRunStopped(shared: SharedRun): boolean {
  return shared.lifecycle.state === "stopped";
}

function allocateGroup(shared: SharedRun, unitDepth: number, unitGroup: number | null): number {
  if (unitDepth > 0 && unitGroup !== null) return unitGroup;
  const group = shared.groups.next;
  shared.groups.next += 1;
  return group;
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

class GuestSession {
  private readonly context: QuickJSContext;
  private readonly runtime: QuickJSRuntime;
  private readonly shared: SharedRun;
  private readonly depth: number;
  private collector: QuickJSHandle | null = null;
  private unitDepth = 0;
  private unitGroup: number | null = null;

  private constructor(
    context: QuickJSContext,
    runtime: QuickJSRuntime,
    shared: SharedRun,
    depth: number,
  ) {
    this.context = context;
    this.runtime = runtime;
    this.shared = shared;
    this.depth = depth;
  }

  static create(
    context: QuickJSContext,
    runtime: QuickJSRuntime,
    shared: SharedRun,
    depth: number,
  ): GuestSession {
    const session = new GuestSession(context, runtime, shared, depth);
    session.installHostFunctions();
    return session;
  }

  dispose(): void {
    if (this.collector !== null) {
      this.collector.dispose();
      this.collector = null;
    }
    this.context.dispose();
  }

  async run(body: string, args: JsonValue): Promise<GuestOutcome> {
    this.evaluatePrelude(args);
    return this.evaluateScript(body);
  }

  /** 在脚本顶层 settle 之后，把宿主 promise 的 rejection 传播到沙箱内的追踪器。 */
  pumpJobs(): void {
    while (true) {
      const jobs = this.runtime.executePendingJobs();
      if (isFail(jobs)) {
        jobs.error.dispose();
        return;
      }
      if (jobs.value === 0) return;
    }
  }

  collectUnhandled(): readonly string[] {
    if (this.collector === null) return [];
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
      const error = describeError(this.context, result.error);
      result.error.dispose();
      throw new Error(`${error.name}: ${error.message}`);
    }
    this.collector = result.value;
  }

  private async evaluateScript(body: string): Promise<GuestOutcome> {
    const source = `(async () => {"use strict";${body}\n})()`;
    const evaluation = this.context.evalCode(source, SCRIPT_FILENAME, { type: "global" });
    if (isFail(evaluation)) {
      const error = describeError(this.context, evaluation.error);
      evaluation.error.dispose();
      return { error, unhandled: [] };
    }
    const promiseHandle = evaluation.value;
    const resultPromise = this.context.resolvePromise(promiseHandle);
    let settled = false;
    let resolved: Awaited<ReturnType<QuickJSContext["resolvePromise"]>> | undefined;
    let rejected: unknown;
    void resultPromise.then(
      (result) => {
        settled = true;
        resolved = result;
      },
      (error: unknown) => {
        settled = true;
        rejected = error;
      },
    );

    let jobError: DynamicWorkflowError | undefined;
    while (!settled) {
      const generation = this.shared.notifier.generation;
      const jobs = this.runtime.executePendingJobs();
      if (isFail(jobs)) {
        jobError = describeError(jobs.error.context, jobs.error);
        jobs.error.dispose();
        break;
      }
      if (jobs.value > 0) this.shared.notifier.notify();
      await Promise.resolve();
      if (settled) break;
      if (isRunStopped(this.shared)) {
        // 停止后继续把已入队的 rejection 传播完，避免遗留未处置的 QuickJS handle。
        if (!this.runtime.hasPendingJob()) break;
        continue;
      }
      await this.shared.notifier.wait(generation);
    }

    let outcome: GuestOutcome;
    if (settled && resolved !== undefined) {
      if (isFail(resolved)) {
        const error = describeError(this.context, resolved.error);
        resolved.error.dispose();
        outcome = { error, unhandled: [] };
      } else {
        const dumped: unknown = this.context.dump(resolved.value);
        resolved.value.dispose();
        if (dumped === undefined) {
          outcome = { unhandled: [] };
        } else if (isJsonValue(dumped)) {
          outcome = { value: dumped, unhandled: [] };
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
    promiseHandle.dispose();
    return outcome;
  }

  private nextGroup(): number {
    return allocateGroup(this.shared, this.unitDepth, this.unitGroup);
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
    try {
      this.shared.counter.take();
    } catch (error) {
      throw new Error(`${errorMessage(error)}${lineSuffix(payload.line)}`, { cause: error });
    }
    const budget = this.shared.budget;
    if (budget.total !== null && budget.unenforceable) {
      throw new Error(
        `workflow budget cannot be enforced: the provider reported no token usage for ${UNREPORTED_BUDGET_CALL_LIMIT} agent calls; remove the +${budget.total} instruction or use a provider that reports usage${lineSuffix(payload.line)}`,
      );
    }
    if (budget.total !== null && budget.spent >= budget.total) {
      throw new Error(
        `workflow budget exhausted: spent ${budget.spent} of ${budget.total} tokens${lineSuffix(payload.line)}`,
      );
    }

    const group = this.nextGroup();
    const signature = agentSignature(payload.prompt, payload.options);
    const claim = this.shared.replay.claim(group, "agent", signature);
    const entry = this.shared.journal.begin({
      group,
      kind: "agent",
      signature,
      prompt: payload.prompt,
      options: payload.options,
      ...(claim.hit ? { replayed: true } : {}),
    });
    this.emitJournal(entry);
    const deferred = this.context.newPromise();

    if (claim.hit) {
      const cached = claim.entry;
      this.shared.journal.complete(entry, {
        outcome: cached.outcome ?? "ok",
        ...(cached.result === undefined ? {} : { result: cached.result }),
        ...(cached.nullReason === undefined ? {} : { nullReason: cached.nullReason }),
        ...(cached.usage === undefined ? {} : { usage: cached.usage }),
      });
      // A resumed run keeps spending the tokens its replayed calls already spent (I36).
      this.addUsage(cached.usage);
      this.emitJournal(entry);
      const value = this.context.newString(replayEnvelope(cached));
      deferred.resolve(value);
      value.dispose();
      return deferred.handle;
    }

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
    this.shared.scheduler.submit({
      start: () => this.runAgent(job),
      cancel: (reason) => this.cancelAgent(job, reason),
    });
    return deferred.handle;
  }

  private async runAgent(job: AgentJobState): Promise<void> {
    if (job.settled) return;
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
        const validation = validateJsonSchema(job.request.options.schema, value);
        if (!validation.valid) {
          const message = `agent output failed schema validation: ${validation.reason ?? "unknown reason"}${suffix}`;
          this.shared.journal.fail(job.entry, message);
          this.emitJournal(job.entry);
          this.rejectDeferred(job.deferred, message);
          this.finishAgent(job, outcome);
          return;
        }
      }
      this.shared.journal.complete(job.entry, {
        outcome: "ok",
        result: value,
        ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
      });
      this.addUsage(outcome.usage);
      this.emitJournal(job.entry);
      this.resolveDeferred(job.deferred, JSON.stringify({ kind: "value", value }));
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
    this.shared.journal.fail(job.entry, message);
    this.addUsage(outcome.usage);
    this.emitJournal(job.entry);
    this.rejectDeferred(job.deferred, message);
    this.finishAgent(job, outcome);
  }

  private finishAgent(job: AgentJobState, outcome: AgentOutcome): void {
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

    const group = this.nextGroup();
    const signature = workflowSignature(payload.ref, payload.args);
    const claim = this.shared.replay.claim(group, "workflow", signature);
    const entry = this.shared.journal.begin({
      group,
      kind: "workflow",
      signature,
      ref: payload.ref,
      args: payload.args,
      ...(claim.hit ? { replayed: true } : {}),
    });
    this.emitJournal(entry);
    const deferred = this.context.newPromise();

    if (claim.hit) {
      const cached = claim.entry;
      this.shared.journal.complete(entry, {
        outcome: "ok",
        ...(cached.result === undefined ? {} : { result: cached.result }),
      });
      this.emitJournal(entry);
      const value = this.context.newString(replayEnvelope(cached));
      deferred.resolve(value);
      value.dispose();
      return deferred.handle;
    }

    let settled = false;
    const task: CancelableTask = {
      cancel: (reason: string) => {
        if (settled) return;
        settled = true;
        this.rejectDeferred(deferred, reason);
      },
    };
    this.shared.hostTasks.add(task);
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
      );
      if (isSettled() || isRunStopped(this.shared)) return;
      if (outcome.error !== undefined) {
        const message = `${outcome.error.message}${lineSuffix(payload.line)}`;
        this.shared.journal.fail(entry, message);
        this.emitJournal(entry);
        this.rejectDeferred(deferred, message);
        return;
      }
      this.shared.journal.complete(entry, {
        outcome: "ok",
        ...(outcome.value === undefined ? {} : { result: outcome.value }),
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
      this.shared.journal.fail(entry, message);
      this.emitJournal(entry);
      this.rejectDeferred(deferred, message);
    }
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
    if (this.unitDepth === 0) this.unitGroup = group;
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
    if (this.unitDepth === 0) this.unitGroup = null;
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
    const budget = this.shared.budget;
    const tokens = usageTokens(usage);
    budget.spent += tokens;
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
        safeHook(() =>
          this.shared.hooks.onLog?.({ message: budgetNotAppliedMessage(total), line: 0 }),
        );
      }
      return;
    }
    // 端点有时上报、有时不上报时预算仍可能失控；保持 P73 的 fail-closed 兜底，
    // 由下一次 agent() 的入口守卫拒绝，而不是在宿主回调里抛错留下悬空 Promise。
    budget.unenforceable = true;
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
  function budgetGuard() {
    var budget = currentBudget();
    if (budget.total !== null && budget.spent >= budget.total) {
      throw new Error("workflow budget exhausted: spent " + budget.spent + " of " + budget.total + " tokens");
    }
  }
  globalThis.agent = function agent(prompt, options) {
    budgetGuard();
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
    if (thunks.length > maxItems) {
      throw new Error("parallel() received " + thunks.length + " items; the limit is " + maxItems + " items per call");
    }
    var unit = host.beginUnit("parallel", JSON.stringify({ count: thunks.length }));
    var results = new Array(thunks.length);
    var work = runPool(thunks.length, async function (index) {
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
    if (items.length > maxItems) {
      throw new Error("pipeline() received " + items.length + " items; the limit is " + maxItems + " items per call");
    }
    var unit = host.beginUnit("pipeline", JSON.stringify({ count: items.length, stages: stages.length }));
    var results = new Array(items.length);
    var work = runPool(items.length, async function (index) {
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
  return collectUnhandled;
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
): Promise<GuestOutcome> {
  // 每个访客会话（含嵌套 workflow）都重新获得完整的同步执行预算。
  shared.progress.lastHostSettleAt = monotonicNow();
  const context = runtime.newContext();
  let session: GuestSession | undefined;
  try {
    session = GuestSession.create(context, runtime, shared, depth);
    let outcome = await session.run(body, args);
    if (finalize) {
      // A pause landing here must not strand launched work: wait for a resume or stop instead of
      // completing with pending host tasks, which would make the run terminal but undrainable.
      while (!shared.lifecycle.terminal) {
        if (shared.hostTasks.size === 0 && shared.scheduler.size === 0) break;
        if (shared.lifecycle.state === "paused") {
          await waitForLifecycleChange(shared.lifecycle);
          continue;
        }
        await shared.hostTasks.drain();
        await shared.scheduler.drain();
      }
      session.pumpJobs();
      outcome = { ...outcome, unhandled: session.collectUnhandled() };
    }
    return outcome;
  } catch (error) {
    return { error: { name: "Error", message: errorMessage(error) }, unhandled: [] };
  } finally {
    if (session === undefined) context.dispose();
    else session.dispose();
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
    // A runaway guest loop never yields, so only the VM's own interrupt hook can stop it.
    // 即使调用方没给墙钟截止时间，也要用“无宿主回调落地”的看门狗兜底：脚本纯同步死循环
    // 会在 10 秒内被中断，而不是冻结整个服务进程；等待 agent 的时间不计入这个窗口。
    const deadline =
      shared.options.deadlineMs === undefined
        ? undefined
        : monotonicNow() + shared.options.deadlineMs;
    const idleLimit = shared.options.idleExecutionLimitMs ?? DEFAULT_IDLE_EXECUTION_LIMIT_MS;
    runtime.setInterruptHandler(() =>
      shouldInterruptGuest({
        now: monotonicNow(),
        lastHostSettleAt: shared.progress.lastHostSettleAt,
        idleLimitMs: idleLimit,
        deadline,
      }),
    );
    const outcome = await executeGuestScript(
      shared,
      runtime,
      prepared.body,
      shared.options.args ?? null,
      0,
      true,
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
    return buildResult(runId, prepared.meta, shared, "failed", {
      error: { name: "Error", message: errorMessage(error) },
    });
  } finally {
    if (runtime !== undefined) {
      await shared.hostTasks.drain();
      runtime.dispose();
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
    scheduler,
    hostTasks: new HostTaskRegistry(),
    notifier: new BroadcastNotifier(),
    abort: new AbortController(),
    budget: {
      total: options.budgetTotal ?? null,
      spent: 0,
      unreported: 0,
      unenforceable: false,
      everReported: false,
      notAppliedNotified: false,
    },
    groups: { next: 0 },
    concurrency,
    progress: { lastHostSettleAt: monotonicNow() },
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
      if (shared.lifecycle.pause()) shared.scheduler.pump();
    },
    resume() {
      if (shared.lifecycle.resume()) shared.scheduler.pump();
    },
    stop() {
      if (!shared.lifecycle.stop()) return;
      shared.abort.abort();
      shared.scheduler.stop();
      shared.hostTasks.cancelAll("workflow run stopped");
      shared.notifier.notify();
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
