// 职责：压缩管线对 Pi 消息形状的结构化访问：令牌估算、结果预算守卫、微压缩与工具配对检查。
// 边界：只读消息对象并返回新对象，不改调用方数据；不依赖 Pi 包类型，绑定层负责传真实消息。
// 不变量：任何折叠或截断都保留 toolCallId，因此 assistant tool_use 与 tool_result 的配对数量不变。

import {
  IMAGE_TOKEN_ESTIMATE,
  MESSAGE_OVERHEAD_TOKENS,
  MESSAGE_STRUCTURAL_TOKENS,
  TOOL_CALL_OVERHEAD_TOKENS,
  TOOL_CALL_STRUCTURAL_TOKENS,
  estimateTokens,
  isRecord,
  safeJson,
  takePrefixByTokenWeight,
  takeSuffixByTokenWeight,
  tokenWeight,
} from "./estimate.ts";

export interface AgentMessageLike {
  readonly role: string;
  readonly content?: unknown;
  readonly toolCallId?: unknown;
  readonly toolName?: unknown;
}

export interface ToolCallRef {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface ToolPairViolations {
  /** assistant 消息里出现、但后面没有对应结果的调用 id。 */
  readonly unansweredCalls: ReadonlyArray<string>;
  /** 没有对应调用的结果 id。 */
  readonly orphanResults: ReadonlyArray<string>;
  /** 在别的调用批次仍打开时到达的结果 id。 */
  readonly outOfOrder: ReadonlyArray<string>;
  readonly total: number;
}

const CONTENT_BLOCK_TYPES = new Set(["text", "image", "toolCall", "thinking"]);

function contentBlocks(message: AgentMessageLike): ReadonlyArray<Record<string, unknown>> {
  const content = message.content;
  if (typeof content === "string") return [];
  if (!Array.isArray(content)) return [];
  return content.filter(isRecord);
}

/** 消息里模型可见的文本；工具结果与用户消息都从这里取。 */
export function messageText(message: AgentMessageLike): string {
  const content = message.content;
  if (typeof content === "string") return content;
  return contentBlocks(message)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/** assistant 消息里的工具调用；其它角色恒为空。 */
export function messageToolCalls(message: AgentMessageLike): ReadonlyArray<ToolCallRef> {
  if (message.role !== "assistant") return [];
  const calls: Array<ToolCallRef> = [];
  for (const block of contentBlocks(message)) {
    if (block.type !== "toolCall") continue;
    if (typeof block.id !== "string" || typeof block.name !== "string") continue;
    calls.push({ id: block.id, name: block.name, arguments: block.arguments });
  }
  return calls;
}

/** tool_result 消息的调用 id；不是工具结果时为 undefined。 */
export function toolResultId(message: AgentMessageLike): string | undefined {
  if (message.role !== "toolResult") return undefined;
  return typeof message.toolCallId === "string" ? message.toolCallId : undefined;
}

export function toolResultName(message: AgentMessageLike): string {
  return typeof message.toolName === "string" && message.toolName.length > 0
    ? message.toolName
    : "tool";
}

export function estimateMessageTokens(message: AgentMessageLike): number {
  const content = message.content;
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  if (typeof content === "string") {
    tokens += estimateTokens(content);
  } else {
    for (const block of contentBlocks(message)) {
      const type = block.type;
      if (type === "text" && typeof block.text === "string") {
        tokens += estimateTokens(block.text);
      } else if (type === "image") {
        tokens += IMAGE_TOKEN_ESTIMATE;
      } else if (type === "toolCall" && typeof block.name === "string") {
        tokens +=
          TOOL_CALL_OVERHEAD_TOKENS +
          estimateTokens(block.name) +
          estimateTokens(safeJson(block.arguments));
      } else if (type === "thinking" && typeof block.thinking === "string") {
        tokens += estimateTokens(block.thinking);
      } else if (!CONTENT_BLOCK_TYPES.has(typeof type === "string" ? type : "")) {
        tokens += estimateTokens(safeJson(block));
      }
    }
  }
  return tokens;
}

export function estimateMessagesTokens(messages: ReadonlyArray<AgentMessageLike>): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/** 一条消息的结构开销下限：消息包装加每个工具调用的骨架。 */
export function estimateMessageStructureTokens(message: AgentMessageLike): number {
  return MESSAGE_STRUCTURAL_TOKENS + TOOL_CALL_STRUCTURAL_TOKENS * messageToolCalls(message).length;
}

export function estimateMessagesStructureTokens(messages: ReadonlyArray<AgentMessageLike>): number {
  let total = 0;
  for (const message of messages) total += estimateMessageStructureTokens(message);
  return total;
}

export interface ResultBudgetOutcome {
  readonly messages: ReadonlyArray<AgentMessageLike>;
  /** 被截断的工具结果数量。 */
  readonly truncated: number;
}

function truncateToolResult(message: AgentMessageLike, budgetTokens: number): AgentMessageLike {
  const text = messageText(message);
  const marker = `\n\n[... ${text.length} chars elided by T4 result budget ...]\n\n`;
  // NaN/Infinity 会污染所有重量比较；有限预算下也把 0..4 token 的边界收敛到保留 marker。
  const finiteBudget = Number.isFinite(budgetTokens) ? budgetTokens : 0;
  const availableWeight = (finiteBudget - MESSAGE_OVERHEAD_TOKENS) * 4;
  const markerWeight = tokenWeight(marker);
  const fallback = "[T4 result budget: content elided]";
  let truncated: string;
  if (!Number.isFinite(availableWeight) || availableWeight <= 0) {
    truncated = fallback;
  } else if (markerWeight >= availableWeight) {
    truncated =
      tokenWeight(fallback) <= availableWeight
        ? fallback
        : takePrefixByTokenWeight(fallback, availableWeight);
  } else {
    const bodyWeight = availableWeight - markerWeight;
    const head = takePrefixByTokenWeight(text, Math.floor(bodyWeight * 0.7));
    const headWeight = tokenWeight(head);
    const tail = takeSuffixByTokenWeight(text, Math.max(0, bodyWeight - headWeight));
    const overlaps =
      head.length + tail.length >= text.length ||
      tokenWeight(head) + tokenWeight(tail) >= tokenWeight(text);
    truncated = overlaps ? head + marker : head + marker + tail;
  }
  // 图片按固定高值计费且无法截断；摘要输入不需要像素，超预算时整体换成文本标记。
  return {
    ...message,
    content: [{ type: "text", text: truncated }],
  };
}

/**
 * 第一阶段：结果预算守卫。逐条截断超过预算的工具结果，保留头尾并写明省略的字符数。
 * 消息数量、顺序与 toolCallId 均不变，所以配对关系不受影响。
 */
export function applyResultBudget(
  messages: ReadonlyArray<AgentMessageLike>,
  budgetTokens: number,
): ResultBudgetOutcome {
  let truncated = 0;
  const next = messages.map((message) => {
    if (toolResultId(message) === undefined) return message;
    if (estimateMessageTokens(message) <= budgetTokens) return message;
    truncated += 1;
    return truncateToolResult(message, budgetTokens);
  });
  return { messages: next, truncated };
}

/** 折叠后仍值得省的地方：小于这个估算的旧结果保持原样，避免标记比内容还长。 */
const MICROCOMPACT_MIN_SAVING_TOKENS = 24;

export interface MicrocompactOutcome {
  readonly messages: ReadonlyArray<AgentMessageLike>;
  /** 被折叠的工具结果数量。 */
  readonly folded: number;
}

/**
 * 第二阶段：微压缩。最近的工具结果按 `keepRecentTokens` 保留原文，
 * 更早且足够大的结果换成一行标记。结果消息与其 toolCallId 保留，配对不变。
 */
export function microcompactMessages(
  messages: ReadonlyArray<AgentMessageLike>,
  keepRecentTokens: number,
): MicrocompactOutcome {
  const resultIndexes: Array<number> = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message !== undefined && toolResultId(message) !== undefined) resultIndexes.push(index);
  }
  const keep = new Set<number>();
  let keptTokens = 0;
  for (const index of resultIndexes) {
    const message = messages[index];
    if (message === undefined) continue;
    keptTokens += estimateMessageTokens(message);
    if (keptTokens <= keepRecentTokens) keep.add(index);
  }
  let folded = 0;
  const next = messages.map((message, index) => {
    if (keep.has(index) || toolResultId(message) === undefined) return message;
    const tokens = estimateMessageTokens(message);
    if (tokens < MICROCOMPACT_MIN_SAVING_TOKENS) return message;
    folded += 1;
    return {
      ...message,
      content: [
        {
          type: "text",
          text: `[T4 microcompaction: folded result of ${toolResultName(message)} (~${tokens} tokens)]`,
        },
      ],
    };
  });
  return { messages: next, folded };
}

/**
 * I15 的结构化检查：每个已提交的 tool_use 恰有一个紧随其后的 tool_result，
 * 且没有脱离调用的结果。真实 Pi 会话应当零违规；压缩后的保留下半区同样如此。
 */
export function toolPairViolations(messages: ReadonlyArray<AgentMessageLike>): ToolPairViolations {
  const unanswered = new Set<string>();
  const orphans = new Set<string>();
  const outOfOrder = new Set<string>();
  let open = new Set<string>();

  for (const message of messages) {
    if (message.role === "assistant") {
      if (open.size > 0) for (const id of open) unanswered.add(id);
      open = new Set(messageToolCalls(message).map((call) => call.id));
      continue;
    }
    const resultId = toolResultId(message);
    if (resultId !== undefined) {
      if (open.has(resultId)) {
        open.delete(resultId);
      } else {
        orphans.add(resultId);
        if (open.size > 0) outOfOrder.add(resultId);
      }
      continue;
    }
    if (open.size > 0) {
      for (const id of open) unanswered.add(id);
      open = new Set();
    }
  }
  for (const id of open) unanswered.add(id);

  return {
    unansweredCalls: [...unanswered],
    orphanResults: [...orphans],
    outOfOrder: [...outOfOrder],
    total: unanswered.size + orphans.size + outOfOrder.size,
  };
}

/** 提取工具调用参数里的文件路径，供摘要审计比对。 */
export function toolCallPath(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  for (const key of ["path", "filePath", "file_path", "target"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}
