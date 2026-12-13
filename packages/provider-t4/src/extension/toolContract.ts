// 职责：T4 Harness 的工具契约绑定：把 Pi 的 message_end/tool_call/tool_result 接到 harness-core 的纯规则。
// 边界：只处理 Pi 内置文件工具；不重注册内置工具，也不改变 Pi 自己的权限钩子顺序。
// 不变量：写批次在 message_end 后、工具执行前取得；被拒的调用立即释放批次；溢出只落状态目录。

import {
  WriteBatchScheduler,
  type ToolBatchHandle,
} from "../../../harness-core/src/tools/execution.ts";
import { nodeFileIo } from "../../../harness-core/src/tools/fingerprint.ts";
import {
  preflightToolBatch,
  type PlannedToolCall,
  type PreflightDecision,
} from "../../../harness-core/src/tools/preflight.ts";
import { FileWriteGate } from "../../../harness-core/src/tools/readBeforeEdit.ts";
import {
  applyToolResultBudget,
  toolResultBudgetBytes,
} from "../../../harness-core/src/tools/resultBudget.ts";

export interface ToolContractContext {
  readonly cwd?: string;
  readonly model?: { readonly contextWindow?: number };
  readonly sessionManager?: {
    readonly getSessionFile?: () => string | undefined;
    readonly getSessionId?: () => string | undefined;
  };
}

interface ToolCallEventLike {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input?: unknown;
}

interface ToolResultEventLike extends ToolCallEventLike {
  readonly content?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly structuredContent?: unknown;
  readonly details?: unknown;
  readonly isError?: boolean;
}

interface ContentBlockLike {
  readonly type?: unknown;
  readonly text?: unknown;
  readonly [key: string]: unknown;
}

interface MessageEndEventLike {
  readonly message?: {
    readonly role?: string;
    readonly content?: ReadonlyArray<unknown>;
  };
}

interface ToolCallResultLike {
  readonly block?: boolean;
  readonly reason?: string;
}

interface ToolResultResultLike {
  readonly content?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly structuredContent?: unknown;
  readonly details?: unknown;
}

export interface ToolContractExtensionApi {
  on(
    event: "message_end",
    handler: (event: MessageEndEventLike, ctx: ToolContractContext) => Promise<void> | void,
  ): void;
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEventLike,
      ctx: ToolContractContext,
    ) => Promise<ToolCallResultLike | undefined> | ToolCallResultLike | undefined,
  ): void;
  on(
    event: "tool_result",
    handler: (
      event: ToolResultEventLike,
      ctx: ToolContractContext,
    ) => Promise<ToolResultResultLike | undefined> | ToolResultResultLike | undefined,
  ): void;
  on(
    event: "tool_execution_end",
    handler: (event: { readonly toolCallId?: string }, ctx: ToolContractContext) => void,
  ): void;
  on(
    event: "agent_end" | "session_shutdown",
    handler: (event: unknown, ctx: ToolContractContext) => void,
  ): void;
}

interface SessionState {
  batch: ToolBatchHandle | undefined;
  readonly pending: Set<string>;
  readonly decisions: Map<string, PreflightDecision>;
  readonly writePaths: Map<string, string>;
}

const sessions = new Map<string, SessionState>();
const gate = new FileWriteGate(nodeFileIo);
const scheduler = new WriteBatchScheduler();

const sessionKey = (ctx: ToolContractContext): string => {
  const manager = ctx.sessionManager;
  const file = manager?.getSessionFile?.();
  if (file !== undefined && file.length > 0) return file;
  const id = manager?.getSessionId?.();
  if (id !== undefined && id.length > 0) return `id:${id}`;
  return `cwd:${ctx.cwd ?? ""}`;
};

const cwdFor = (ctx: ToolContractContext): string =>
  typeof ctx.cwd === "string" && ctx.cwd.length > 0 ? ctx.cwd : process.cwd();

function stateFor(key: string): SessionState {
  const existing = sessions.get(key);
  if (existing !== undefined) return existing;
  const created: SessionState = {
    batch: undefined,
    pending: new Set(),
    decisions: new Map(),
    writePaths: new Map(),
  };
  sessions.set(key, created);
  return created;
}

function releaseBatch(state: SessionState): void {
  state.batch?.complete();
  state.batch = undefined;
  state.pending.clear();
  state.decisions.clear();
  state.writePaths.clear();
}

function releaseCall(state: SessionState, toolCallId: string): void {
  state.pending.delete(toolCallId);
  state.decisions.delete(toolCallId);
  if (state.pending.size === 0) {
    state.batch?.complete();
    state.batch = undefined;
  }
}

function extractToolCalls(content: ReadonlyArray<unknown>): ReadonlyArray<PlannedToolCall> {
  const calls: Array<PlannedToolCall> = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null) continue;
    const record = part as {
      readonly type?: unknown;
      readonly id?: unknown;
      readonly name?: unknown;
      readonly arguments?: unknown;
    };
    if (
      record.type !== "toolCall" ||
      typeof record.id !== "string" ||
      typeof record.name !== "string"
    ) {
      continue;
    }
    calls.push({ toolCallId: record.id, toolName: record.name, input: record.arguments });
  }
  return calls;
}

const pathFromInput = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null || !("path" in input)) return undefined;
  const path = input.path;
  return typeof path === "string" && path.length > 0 ? path : undefined;
};

function toolResultStateDirectory(): string | undefined {
  const configured = process.env.T4_HARNESS_STATE_DIR?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  return agentDir !== undefined && agentDir.length > 0 ? agentDir : undefined;
}

async function onMessageEnd(event: MessageEndEventLike, ctx: ToolContractContext): Promise<void> {
  const message = event.message;
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
  const calls = extractToolCalls(message.content);
  if (calls.length === 0) return;

  const key = sessionKey(ctx);
  const state = stateFor(key);
  // Defensive: a turn that ended without tool results must not hold the previous batch.
  releaseBatch(state);
  state.batch = await scheduler.beginBatch(calls.map((call) => call.toolName));
  for (const call of calls) state.pending.add(call.toolCallId);
  const decisions = await preflightToolBatch({
    sessionId: key,
    cwd: cwdFor(ctx),
    calls,
    gate,
  });
  for (const [toolCallId, decision] of decisions) state.decisions.set(toolCallId, decision);
}

async function onToolCall(
  event: ToolCallEventLike,
  ctx: ToolContractContext,
): Promise<ToolCallResultLike | undefined> {
  const key = sessionKey(ctx);
  const state = sessions.get(key);
  const toolCallId = event.toolCallId;
  const decision = toolCallId === undefined ? undefined : state?.decisions.get(toolCallId);
  if (toolCallId !== undefined && decision !== undefined) {
    if (decision.kind === "reject-write") {
      // Pi does not run tool_result for a blocked call, so release the batch slot here.
      releaseCall(state!, toolCallId);
      return { block: true, reason: decision.reason };
    }
    if (decision.kind === "allow-write") {
      state!.writePaths.set(toolCallId, decision.canonicalPath);
    }
    return undefined;
  }

  // Nested calls and missed preflights still get the same read-before-edit check.
  if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
  const path = pathFromInput(event.input);
  if (path === undefined || toolCallId === undefined) return undefined;
  const admission = await gate.admit({
    sessionId: key,
    tool: event.toolName,
    path,
    cwd: cwdFor(ctx),
  });
  if (admission.admission === "reject") return { block: true, reason: admission.reason };
  stateFor(key).writePaths.set(toolCallId, admission.canonicalPath);
  return undefined;
}

async function onToolResult(
  event: ToolResultEventLike,
  ctx: ToolContractContext,
): Promise<ToolResultResultLike | undefined> {
  const key = sessionKey(ctx);
  const state = sessions.get(key);
  const toolCallId = event.toolCallId;
  if (state !== undefined && toolCallId !== undefined) {
    const canonical = state.writePaths.get(toolCallId);
    if (canonical !== undefined) {
      state.writePaths.delete(toolCallId);
      // Re-read after the tool's own write (and any formatter it ran) instead of trusting the input.
      if (event.isError !== true) await gate.commitOwnWrite(key, canonical);
    } else if (event.toolName === "read" && event.isError !== true) {
      const path = pathFromInput(event.input);
      if (path !== undefined) {
        await gate.recordRead({ sessionId: key, path, cwd: cwdFor(ctx) }).catch(() => undefined);
      }
    }
    releaseCall(state, toolCallId);
  }
  return budgetResult(event, ctx);
}

async function budgetResult(
  event: ToolResultEventLike,
  ctx: ToolContractContext,
): Promise<ToolResultResultLike | undefined> {
  if (!Array.isArray(event.content) || event.content.length === 0) return undefined;
  const maxBytes = toolResultBudgetBytes(ctx.model?.contextWindow);
  const stateDir = toolResultStateDirectory();
  let changed = false;
  const content: Array<Readonly<Record<string, unknown>>> = [];
  for (let index = 0; index < event.content.length; index++) {
    const block = event.content[index] as ContentBlockLike;
    if (block.type !== "text" || typeof block.text !== "string") {
      content.push(block);
      continue;
    }
    if (Buffer.byteLength(block.text, "utf8") <= maxBytes) {
      content.push(block);
      continue;
    }
    const output = await applyToolResultBudget({
      text: block.text,
      maxBytes,
      stateDir,
      fileStem: `${event.toolCallId ?? "call"}-${index}`,
    });
    if (!output.truncated) {
      content.push(block);
      continue;
    }
    changed = true;
    content.push({ ...block, text: output.text });
  }
  if (!changed) return undefined;
  return {
    content,
    ...(event.details === undefined ? {} : { details: event.details }),
    ...(event.structuredContent === undefined
      ? {}
      : { structuredContent: event.structuredContent }),
  };
}

function releaseTurn(ctx: ToolContractContext): void {
  const key = sessionKey(ctx);
  const state = sessions.get(key);
  if (state !== undefined) {
    releaseBatch(state);
    sessions.delete(key);
  }
}

function releaseSession(ctx: ToolContractContext): void {
  releaseTurn(ctx);
  // 读改指纹属于整个 Pi 会话：agent_end 只结束一个回合，跨回合编辑仍须认得此前读过的文件。
  gate.forgetSession(sessionKey(ctx));
}

export default async function t4ToolContractExtension(pi: ToolContractExtensionApi): Promise<void> {
  pi.on("message_end", onMessageEnd);
  pi.on("tool_call", onToolCall);
  pi.on("tool_result", onToolResult);
  pi.on("tool_execution_end", (event, ctx) => {
    const key = sessionKey(ctx);
    const state = sessions.get(key);
    if (state === undefined || event.toolCallId === undefined) return;
    releaseCall(state, event.toolCallId);
  });
  pi.on("agent_end", (_event, ctx) => releaseTurn(ctx));
  pi.on("session_shutdown", (_event, ctx) => releaseSession(ctx));
}
