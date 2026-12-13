/**
 * 职责：按「并发批次 + 确定性签名」在旧日志前缀上匹配可复用的已完成条目。
 * 边界：只读旧日志；不执行脚本、不记录新日志（新日志由 JournalRecorder 负责）。
 * 不变量：一旦未命中（签名不同、失败或未完成）enabled 永久为 false；同批次内的完成顺序
 *          与两次运行不可比，跨批次必须按日志顺序认领，绝不越过失败或未完成条目。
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
  /** 本轮已开启、尚未结束的并发批次（marker 的组号）；它们的成员顺序无所谓。 */
  private readonly openBatches = new Set<number>();
  /** 已认领但缓存结果尚未释放的条目分组：该组还有调用在飞，组内顺序仍不可比。 */
  private readonly inFlightGroups = new Map<number, number>();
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
   * 开启一个并发批次：按 kind + 签名匹配旧日志里对应的 marker，把它的组记为「本轮进行中」。
   * 批次的成员只能在批次内部乱序，跨批次仍然要按日志顺序认领。
   */
  openUnit(kind: "parallel" | "pipeline", signature: string): number | null {
    if (!this.enabledCache) return null;
    this.advanceFrontier();
    for (let index = this.frontier; index < this.entries.length; index += 1) {
      const candidate = this.entries[index];
      if (candidate === undefined || this.consumed.has(candidate.seq)) continue;
      if (!isMarker(candidate) || candidate.kind !== kind || candidate.signature !== signature) {
        return null;
      }
      this.consumed.add(candidate.seq);
      this.openBatches.add(candidate.group);
      this.advanceFrontier();
      return candidate.group;
    }
    return null;
  }

  closeUnit(group: number | null): void {
    if (group !== null) this.openBatches.delete(group);
  }

  /** 命中条目进入待释放队列：直到它的结果被放行前，同组调用都算并发。 */
  noteInFlight(entry: JournalEntry): void {
    this.inFlightGroups.set(entry.group, (this.inFlightGroups.get(entry.group) ?? 0) + 1);
  }

  noteReleased(group: number): void {
    const count = (this.inFlightGroups.get(group) ?? 0) - 1;
    if (count > 0) this.inFlightGroups.set(group, count);
    else this.inFlightGroups.delete(group);
  }

  /** 被判为「顺序不可比」的批次：本轮开着、或组里还有在飞的调用。 */
  private isBatchBusy(group: number): boolean {
    return this.openBatches.has(group) || (this.inFlightGroups.get(group) ?? 0) > 0;
  }

  /**
   * 只命中旧日志的前缀：允许跳过同一并发批次里已完成的调用（它们可能以不同到达顺序被认领），
   * 但失败/未完成条目、跨批次跳序或签名不同都会永久关闭缓存。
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

  /** workflow() 命中后嵌套脚本不再执行；返回被整段消费的子条目，供调用方逐条回放用量。 */
  consumeNested(seq: number): readonly JournalEntry[] {
    const consumedEntries: JournalEntry[] = [];
    for (const entry of this.entries) {
      if (entry.seq > seq && !this.consumed.has(entry.seq) && isNestedGroupOf(entry.group, seq)) {
        this.consumed.add(entry.seq);
        consumedEntries.push(entry);
      }
    }
    this.advanceFrontier();
    return consumedEntries;
  }

  private canSkipTo(index: number, candidate: JournalEntry): boolean {
    for (let cursor = this.frontier; cursor < index; cursor += 1) {
      const skipped = this.entries[cursor];
      if (skipped === undefined || this.consumed.has(skipped.seq) || isMarker(skipped)) continue;
      // 同一批次的完成顺序在两次运行之间不可比；本轮仍在进行/仍有在飞成员的批次同理。
      if (skipped.status !== "completed") return false;
      if (skipped.group !== candidate.group && !this.isBatchBusy(skipped.group)) return false;
    }
    return true;
  }

  private advanceFrontier(): void {
    // marker 不在这里跳过：批次开启时需要凭它认出旧日志里的同组批次（见 openUnit）。
    while (this.frontier < this.entries.length) {
      const entry = this.entries[this.frontier];
      if (entry === undefined || !this.consumed.has(entry.seq)) break;
      this.frontier += 1;
    }
  }

  private disable(): ReplayClaim {
    this.enabledCache = false;
    return MISS;
  }
}
