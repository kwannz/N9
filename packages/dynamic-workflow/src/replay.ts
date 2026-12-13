/**
 * 职责：在重放运行中按分组查找可复用的已完成条目，并保证缓存只命中前缀。
 * 边界：只读旧日志；不执行脚本、不记录新日志（新日志由 JournalRecorder 负责）。
 * 不变量：一旦某次调用未命中，enabled 永久为 false，之后任何调用都不会再命中缓存。
 */
import type { JournalEntry, JournalKind } from "./journal.ts";

export type ReplayClaim =
  | { readonly hit: true; readonly entry: JournalEntry }
  | { readonly hit: false };

const MISS: ReplayClaim = { hit: false };

export class ReplayCursor {
  private readonly groups = new Map<number, JournalEntry[]>();
  private readonly consumed = new Set<number>();
  private enabledCache = true;
  private hitCount = 0;

  constructor(entries: readonly JournalEntry[]) {
    for (const entry of [...entries].sort((left, right) => left.seq - right.seq)) {
      const list = this.groups.get(entry.group);
      if (list === undefined) this.groups.set(entry.group, [entry]);
      else list.push(entry);
    }
  }

  get enabled(): boolean {
    return this.enabledCache;
  }

  get hits(): number {
    return this.hitCount;
  }

  /**
   * 同一分组内的调用天然并发，因此按签名匹配而不是按到达时序匹配；
   * 分组之间仍遵循启动顺序，任何未命中都会关闭后续所有缓存。
   */
  claim(group: number, kind: JournalKind, signature: string): ReplayClaim {
    if (!this.enabledCache) return MISS;
    const entries = this.groups.get(group);
    if (entries === undefined) {
      this.enabledCache = false;
      return MISS;
    }
    const entry = entries.find(
      (candidate) =>
        !this.consumed.has(candidate.seq) &&
        candidate.kind === kind &&
        candidate.signature === signature,
    );
    if (entry === undefined || entry.status !== "completed") {
      this.enabledCache = false;
      return MISS;
    }
    this.consumed.add(entry.seq);
    this.hitCount += 1;
    return { hit: true, entry };
  }
}
