/**
 * 职责：集中定义脚本运行的上限与有界工作队列，保证并发、调用数、批量规模与微任务批量都不越界。
 * 边界：纯宿主侧工具，不导入 QuickJS；沙箱内的并行池只是这里的并发上限的一个消费者。
 * 不变量：活跃任务数永远不超过 concurrency；超限调用在启动前显式报错；每批微任务步数有界。
 */
import * as NodeOS from "node:os";

export const MAX_ITEMS_PER_CALL = 4096;
export const MAX_AGENT_CALLS_PER_RUN = 1000;
export const MAX_WORKFLOW_CALLS_PER_RUN = 64;
export const MAX_WORKFLOW_NESTING = 1;
export const MAX_CONCURRENCY = 256;

/** 一批最多推进的访客微任务步数；满了就让出宏任务，微任务风暴无法独占事件循环。 */
export const MAX_JOB_STEPS_PER_BATCH = 512;

/** 解释器看门狗：显式墙钟到期，或访客连续执行超过 idle 预算（期间没有宿主回调落地）。 */
export const shouldInterruptGuest = (input: {
  readonly now: number;
  readonly lastHostSettleAt: number;
  readonly idleLimitMs: number;
  readonly deadline: number | undefined;
}): boolean =>
  (input.deadline !== undefined && input.now >= input.deadline) ||
  input.now - input.lastHostSettleAt > input.idleLimitMs;

export type LimitErrorCode = "items" | "agent-calls" | "workflow-calls" | "concurrency" | "nesting";

// oxlint-disable-next-line effecttsgo/extends-native-error -- 本包不进入 Effect 失败通道，错误由 runtime 显式转换。
export class LimitError extends Error {
  readonly code: LimitErrorCode;

  constructor(code: LimitErrorCode, message: string) {
    super(message);
    this.name = "LimitError";
    this.code = code;
  }
}

/** 默认 min(16, CPU 数 - 2)，不低于 2：只有 1 时 parallel() 变串行，停掉的代理也等不到空位重跑。 */
export function computeDefaultConcurrency(): number {
  return Math.max(2, Math.min(16, NodeOS.availableParallelism() - 2));
}

export function resolveConcurrency(requested?: number): number {
  if (requested === undefined) return computeDefaultConcurrency();
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_CONCURRENCY) {
    throw new LimitError(
      "concurrency",
      `maxConcurrency must be an integer from 1 to ${MAX_CONCURRENCY}; received ${String(requested)}`,
    );
  }
  return requested;
}

export function assertBatchSize(kind: "parallel" | "pipeline", count: number): void {
  if (!Number.isInteger(count) || count < 0) {
    throw new LimitError("items", `${kind}() item count must be a non-negative integer`);
  }
  if (count > MAX_ITEMS_PER_CALL) {
    throw new LimitError(
      "items",
      `${kind}() received ${count} items; the limit is ${MAX_ITEMS_PER_CALL} items per call`,
    );
  }
}

export function assertWorkflowDepth(depth: number): void {
  if (depth > MAX_WORKFLOW_NESTING) {
    throw new LimitError(
      "nesting",
      `nested workflow depth limit exceeded: at most ${MAX_WORKFLOW_NESTING} level of workflow() nesting is allowed`,
    );
  }
}

/** 运行级调用计数：超额调用不占用配额，报错信息固定带上「第几次」。 */
class CallCounter {
  readonly code: LimitErrorCode;
  readonly name: string;
  readonly limit: number;
  private used = 0;

  constructor(code: LimitErrorCode, name: string, limit: number) {
    this.code = code;
    this.name = name;
    this.limit = limit;
  }

  get count(): number {
    return this.used;
  }

  take(): number {
    this.used += 1;
    if (this.used > this.limit) {
      this.used = this.limit;
      throw new LimitError(
        this.code,
        `${this.name}() call limit exceeded: a run may call ${this.name}() at most ${this.limit} times (this would be call #${this.limit + 1})`,
      );
    }
    return this.used;
  }
}

export class AgentCallCounter extends CallCounter {
  constructor(limit: number = MAX_AGENT_CALLS_PER_RUN) {
    super("agent-calls", "agent", limit);
  }
}

export class WorkflowCallCounter extends CallCounter {
  constructor(limit: number = MAX_WORKFLOW_CALLS_PER_RUN) {
    super("workflow-calls", "workflow", limit);
  }
}

interface Waiter {
  readonly start: () => void;
}

/**
 * 有界工作队列：等待中的任务只占一个入队记录，不预先创建 promise 链。
 * 这是 P70 结论要求的形式；沙箱里的 parallel/pipeline 池与此处共同约束并发。
 */
export class BoundedQueue {
  readonly concurrency: number;
  private activeCount = 0;
  private readonly waiting: Waiter[] = [];

  constructor(concurrency: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new LimitError(
        "concurrency",
        `queue concurrency must be a positive integer; received ${concurrency}`,
      );
    }
    this.concurrency = concurrency;
  }

  get active(): number {
    return this.activeCount;
  }

  get pending(): number {
    return this.waiting.length;
  }

  get size(): number {
    return this.activeCount + this.waiting.length;
  }

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.activeCount += 1;
        Promise.resolve()
          .then(task)
          .then(
            (value) => {
              this.activeCount -= 1;
              this.pump();
              resolve(value);
            },
            (error: unknown) => {
              this.activeCount -= 1;
              this.pump();
              reject(error);
            },
          );
      };
      if (this.activeCount < this.concurrency) start();
      else this.waiting.push({ start });
    });
  }

  private pump(): void {
    while (this.activeCount < this.concurrency) {
      const next = this.waiting.shift();
      if (next === undefined) return;
      next.start();
    }
  }
}
