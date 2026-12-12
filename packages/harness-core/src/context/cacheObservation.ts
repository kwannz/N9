// 职责：按轮记录缓存读取、缓存写入与静态前缀哈希，并提供前缀是否稳定的判定。
// 边界：纯内存记录，不发请求、不读 provider 私有状态；用量由调用方从回合结果里传入。
// 不变量：轮次从 1 递增；相同前缀在连续轮次里给出相同哈希；不做任何缓存断点改写。

import { fnv1a64, utf8ByteLength, type FrozenStaticPrefix } from "./staticPrefix.ts";

export interface TurnCacheUsage {
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
}

export interface TurnCacheRecord {
  readonly turn: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly prefixHash: string;
  readonly prefixBytes: number;
}

export interface CacheObservationLog {
  readonly records: readonly TurnCacheRecord[];
  record(prefix: FrozenStaticPrefix | string, usage?: TurnCacheUsage): TurnCacheRecord;
  /** 有记录且所有记录的前缀哈希相同；空日志为 false。 */
  readonly prefixStable: boolean;
  readonly totalCacheReadTokens: number;
  readonly totalCacheWriteTokens: number;
}

const nonNegative = (value: number | undefined, name: string): number => {
  if (value === undefined) return 0;
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number, got ${value}.`);
  }
  return value;
};

export function createCacheObservationLog(): CacheObservationLog {
  const records: TurnCacheRecord[] = [];

  const log: CacheObservationLog = {
    get records() {
      return records;
    },
    get prefixStable() {
      const first = records[0];
      return (
        first !== undefined && records.every((record) => record.prefixHash === first.prefixHash)
      );
    },
    get totalCacheReadTokens() {
      return records.reduce((total, record) => total + record.cacheReadTokens, 0);
    },
    get totalCacheWriteTokens() {
      return records.reduce((total, record) => total + record.cacheWriteTokens, 0);
    },
    record(prefix, usage = {}) {
      const prefixHash = typeof prefix === "string" ? fnv1a64(prefix) : prefix.hash;
      const prefixBytes = typeof prefix === "string" ? utf8ByteLength(prefix) : prefix.bytes;
      const record: TurnCacheRecord = {
        turn: records.length + 1,
        cacheReadTokens: nonNegative(usage.cacheReadTokens, "cacheReadTokens"),
        cacheWriteTokens: nonNegative(usage.cacheWriteTokens, "cacheWriteTokens"),
        prefixHash,
        prefixBytes,
      };
      records.push(record);
      return record;
    },
  };
  return log;
}
