/**
 * 职责：按启动顺序（seq）在旧日志的前缀上查找可复用的已完成条目。
 * 边界：只读旧日志；不执行脚本、不记录新日志（新日志由 JournalRecorder 负责）。
 * 不变量：一旦未命中（签名不同、失败或未完成），enabled 永久为 false；
 *          只允许跳过同一分组内已完成的并发调用，绝不越过失败或未完成条目。
 */
import type { JournalEntry, JournalKind } from "./journal.ts";

export type ReplayClaim =
  | { readonly hit: true; readonly entry: JournalEntry }
  | { readonly hit: false };

const MISS: ReplayClaim = { hit: false };

/**
 * 嵌套 workflow 的分组号是负数，并按触发它的日志条目 seq 划分区间：
 * 父脚本与子运行的分组永不重叠，命中父条目时能把整段子日志一并视为已消费。
 */
const NESTED_GROUP_SPAN = 1_000_000;

export function nestedGroupFor(seq: number, index: number): number {
  return -(seq * NESTED_GROUP_SPAN + index + 1);
}

export function isNestedGroupOf(group: number, seq: number): boolean {
  return group < 0 && Math.floor((-group - 1) / NESTED_GROUP_SPAN) === seq;
}

function isMarker(entry: JournalEntry): boolean {
  return entry.kind === "parallel" || entry.kind === "pipeline";
}

export class ReplayCursor {
  private readonly entries: readonly JournalEntry[];
  private readonly consumed = new Set<number>();
  private frontier = 0;
  private enabledCache = true;
  private hitCount = 0;

  constructor(entries: readonly JournalEntry[]) {
    this.entries = [...entries].sort((left, right) => left.seq - right.seq);
  }

  get enabled(): boolean {
    return this.enabledCache;
  }

  get hits(): number {
    return this.hitCount;
  }

  /**
   * 只命中旧日志的前缀：允许跳过同一分组里已完成的并发调用（它们可能以不同到达顺序被认领），
   * 但失败/未完成条目、跨分组跳序或签名不同都会永久关闭缓存。
   */
  claim(kind: JournalKind, signature: string): ReplayClaim {
    if (!this.enabledCache) return MISS;
    this.advanceFrontier();
    for (let index = this.frontier; index < this.entries.length; index += 1) {
      const candidate = this.entries[index];
      if (candidate === undefined || this.consumed.has(candidate.seq)) continue;
      if (candidate.kind !== kind || candidate.signature !== signature) continue;
      if (candidate.status !== "completed" || !this.canSkipTo(index, candidate)) {
        return this.disable();
      }
      this.consumed.add(candidate.seq);
      this.hitCount += 1;
      this.advanceFrontier();
      return { hit: true, entry: candidate };
    }
    return this.disable();
  }

  /** workflow() 命中后嵌套脚本不再执行，旧日志里属于该子运行的分组整体视为已消费。 */
  consumeNested(seq: number): void {
    for (const entry of this.entries) {
      if (entry.seq > seq && !this.consumed.has(entry.seq) && isNestedGroupOf(entry.group, seq)) {
        this.consumed.add(entry.seq);
      }
    }
    this.advanceFrontier();
  }

  private canSkipTo(index: number, candidate: JournalEntry): boolean {
    for (let cursor = this.frontier; cursor < index; cursor += 1) {
      const skipped = this.entries[cursor];
      if (skipped === undefined || this.consumed.has(skipped.seq) || isMarker(skipped)) continue;
      // 只允许跳过与候选同组（同一并发批次）且已完成的条目；任何失败/未完成/跨组条目都会关闭缓存。
      if (skipped.status !== "completed" || skipped.group !== candidate.group) return false;
    }
    return true;
  }

  private advanceFrontier(): void {
    while (this.frontier < this.entries.length) {
      const entry = this.entries[this.frontier];
      if (entry === undefined) break;
      if (this.consumed.has(entry.seq) || isMarker(entry)) {
        this.frontier += 1;
        continue;
      }
      break;
    }
  }

  private disable(): ReplayClaim {
    this.enabledCache = false;
    return MISS;
  }
}
