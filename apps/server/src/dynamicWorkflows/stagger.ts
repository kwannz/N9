/**
 * 职责：同前缀代理的错峰启动：让后来的同一前缀代理等前一个写下提示词缓存。
 * 边界：纯调度计算，不睡眠、不接触线程服务；只对声明支持提示词缓存的驱动启用。
 * 不变量：每个代理的等待不超过 5 秒；不同前缀互不影响；同一前缀按到达顺序排队。
 */
const MAX_STAGGER_MS = 5_000;
const STAGGER_STEP_MS = 1_000;
const STAGGER_PREFIX_CHARS = 128;

export const staggerKey = (prompt: string): string => prompt.slice(0, STAGGER_PREFIX_CHARS);

export interface PromptCacheDeclaration {
  readonly supportsPromptCache?: boolean | undefined;
  readonly config?: unknown;
}

/** Reads an explicit `supportsPromptCache` declaration from a provider row or instance config. */
export const readPromptCacheDeclaration = (source: unknown): boolean | undefined => {
  if (typeof source === "boolean") return source;
  if (typeof source !== "object" || source === null) return undefined;
  const record = source as Record<string, unknown>;
  if (typeof record["supportsPromptCache"] === "boolean") return record["supportsPromptCache"];
  const config = record["config"];
  if (typeof config === "object" && config !== null) {
    const value = (config as Record<string, unknown>)["supportsPromptCache"];
    if (typeof value === "boolean") return value;
  }
  return undefined;
};

/** Prompt-cache staggering is opt-in: without a declaration it stays off for every driver. */
export const driverSupportsPromptCache = (declaration: unknown): boolean =>
  readPromptCacheDeclaration(declaration) === true;

/**
 * 每个运行一个实例。schedule() 返回调用方应等待的毫秒数，并推进该前缀的排班：
 * 第 n 个同前缀代理排在 (n-1) 秒后，单个等待不超过 MAX_STAGGER_MS。
 */
export class StaggerGate {
  readonly enabled: boolean;
  readonly stepMs: number;
  readonly maxDelayMs: number;
  private readonly scheduled = new Map<string, number>();

  constructor(options: {
    readonly enabled: boolean;
    readonly stepMs?: number;
    readonly maxDelayMs?: number;
  }) {
    this.enabled = options.enabled;
    this.stepMs = options.stepMs ?? STAGGER_STEP_MS;
    this.maxDelayMs = options.maxDelayMs ?? MAX_STAGGER_MS;
  }

  schedule(prompt: string, nowMs: number): number {
    if (!this.enabled) return 0;
    const key = staggerKey(prompt);
    const stepMs = Math.max(0, this.stepMs);
    const maxDelayMs = Math.max(0, this.maxDelayMs);
    // 清理已经不可能再叠加延迟的旧排班，避免 burst 结束后迟到调用被旧余波拖慢。
    for (const [candidate, scheduledAt] of this.scheduled) {
      if (scheduledAt + stepMs <= nowMs) this.scheduled.delete(candidate);
    }
    const previous = this.scheduled.get(key);
    const proposed = previous === undefined ? nowMs : Math.max(nowMs, previous + stepMs);
    const scheduledAt = Math.min(proposed, nowMs + maxDelayMs);
    this.scheduled.set(key, scheduledAt);
    return Math.min(Math.max(0, scheduledAt - nowMs), maxDelayMs);
  }
}
