// 职责：第三阶段窗口裁剪：把保留尾部裁到目标令牌内，并修复被切断的 tool_use/tool_result 配对。
// 边界：只处理 Pi 的 branchEntries 形状；不调用模型，不改写条目内容。
// 不变量（I15）：返回的保留区里，每个 tool_use 与它的 tool_result 要么都在、要么都不在；
// 裁剪只会向前移动切点；配对修复可以向后回退，但绝不把一对拆开。

import {
  type AgentMessageLike,
  estimateMessageStructureTokens,
  estimateMessageTokens,
  messageToolCalls,
  toolResultId,
} from "./messages.ts";

export interface BranchEntryLike {
  readonly id: string;
  readonly type?: string;
  readonly message?: AgentMessageLike;
}

export function entryMessage(entry: BranchEntryLike): AgentMessageLike | undefined {
  return entry.type === "message" ? entry.message : undefined;
}

export function entryTokens(entry: BranchEntryLike): number {
  const message = entryMessage(entry);
  return message === undefined ? 0 : estimateMessageTokens(message);
}

export function estimateEntriesTokens(entries: ReadonlyArray<BranchEntryLike>): number {
  let total = 0;
  for (const entry of entries) total += entryTokens(entry);
  return total;
}

/** 条目区的结构开销下限；与消息估算同口径，供压缩底座兜住相减钳位。 */
export function estimateEntriesStructureTokens(entries: ReadonlyArray<BranchEntryLike>): number {
  let total = 0;
  for (const entry of entries) {
    const message = entryMessage(entry);
    if (message !== undefined) total += estimateMessageStructureTokens(message);
  }
  return total;
}

export function estimateEntriesFrom(
  entries: ReadonlyArray<BranchEntryLike>,
  startIndex: number,
): number {
  let total = 0;
  for (let index = Math.max(0, startIndex); index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry !== undefined) total += entryTokens(entry);
  }
  return total;
}

export interface PrunedCut {
  readonly index: number;
  readonly firstKeptEntryId: string;
  readonly keptTokens: number;
}

export type PrunedCutResult =
  | { readonly ok: true; readonly cut: PrunedCut }
  | { readonly ok: false; readonly reason: "cut-not-found" | "no-entries" };

interface PairLocation {
  readonly callIndex: number;
  readonly resultIndexes: ReadonlyArray<number>;
}

function pairLocations(entries: ReadonlyArray<BranchEntryLike>): ReadonlyMap<string, PairLocation> {
  const calls = new Map<string, number>();
  const results = new Map<string, Array<number>>();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const message = entryMessage(entry);
    if (message === undefined) continue;
    for (const call of messageToolCalls(message)) calls.set(call.id, index);
    const resultId = toolResultId(message);
    if (resultId === undefined) continue;
    const list = results.get(resultId) ?? [];
    list.push(index);
    results.set(resultId, list);
  }
  const locations = new Map<string, PairLocation>();
  for (const [id, callIndex] of calls) {
    locations.set(id, { callIndex, resultIndexes: results.get(id) ?? [] });
  }
  return locations;
}

/**
 * 选择保留切点：先把尾部裁到 `targetTokens` 以内，再向后回退到能包住
 * 所有被切点切开的工具调用对的位置。条目数量有限，循环必终止。
 */
export function selectPrunedCut(input: {
  readonly entries: ReadonlyArray<BranchEntryLike>;
  readonly firstKeptEntryId: string;
  readonly targetTokens: number;
}): PrunedCutResult {
  const { entries } = input;
  if (entries.length === 0) return { ok: false, reason: "no-entries" };
  const original = entries.findIndex((entry) => entry.id === input.firstKeptEntryId);
  if (original === -1) return { ok: false, reason: "cut-not-found" };

  const suffix = new Array<number>(entries.length + 1).fill(0);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    suffix[index] = (suffix[index + 1] ?? 0) + (entry === undefined ? 0 : entryTokens(entry));
  }

  let lastMessageIndex = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entryMessage(entries[index] as BranchEntryLike) !== undefined) {
      lastMessageIndex = index;
      break;
    }
  }

  const target = Math.max(0, Math.floor(input.targetTokens));
  let start = original;
  // 至少保留最后一条消息，避免切出空上下文。
  while (start < lastMessageIndex && (suffix[start] ?? 0) > target) start += 1;

  const pairs = pairLocations(entries);
  const knownCallIds = new Set(pairs.keys());
  for (let pass = 0; pass <= entries.length; pass += 1) {
    let repaired = start;
    // 切点落在调用与结果之间：回退到发起该调用的 assistant 条目，成对带走。
    for (const location of pairs.values()) {
      if (
        location.callIndex < start &&
        location.resultIndexes.some((resultIndex) => resultIndex >= start)
      ) {
        repaired = Math.min(repaired, location.callIndex);
      }
    }
    // 失去调用方的孤儿结果留在保留下半区会再次制造 I15 违规，直接跨过去。
    while (repaired < entries.length) {
      const message = entryMessage(entries[repaired] as BranchEntryLike);
      if (message === undefined) break;
      const resultId = toolResultId(message);
      if (resultId === undefined || knownCallIds.has(resultId)) break;
      repaired += 1;
    }
    if (repaired === start) break;
    start = Math.max(0, repaired);
  }

  const entry = entries[start];
  if (entry === undefined) return { ok: false, reason: "cut-not-found" };
  return {
    ok: true,
    cut: {
      index: start,
      firstKeptEntryId: entry.id,
      keptTokens: suffix[start] ?? 0,
    },
  };
}
