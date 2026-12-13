/**
 * 职责：同前缀代理的错峰启动：让后来的同一前缀代理等前一个写下提示词缓存。
 * 边界：纯调度计算，不睡眠、不接触线程服务；只对声明支持提示词缓存的驱动启用。
 * 不变量：每个代理的等待不超过 5 秒；不同前缀互不影响；同一前缀按到达顺序排队。
 */
export const MAX_STAGGER_MS = 5_000;
export const STAGGER_STEP_MS = 1_000;
export const STAGGER_PREFIX_CHARS = 128;

export const staggerKey = (prompt: string): string => prompt.slice(0, STAGGER_PREFIX_CHARS);

/** 3.7 对齐表：错峰只对声明支持缓存的端点生效；目前已声明的是 Claude 驱动。 */
export const driverSupportsPromptCache = (driver: string): boolean =>
  driver === "claudeAgent" || driver === "claude";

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
    const previous = this.scheduled.get(key);
    const scheduledAt = previous === undefined ? nowMs : Math.max(nowMs, previous + this.stepMs);
    this.scheduled.set(key, scheduledAt);
    return Math.min(Math.max(0, scheduledAt - nowMs), this.maxDelayMs);
  }
}
