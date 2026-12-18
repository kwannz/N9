// 职责：N9 Harness 的工具契约绑定：把 Pi 的 message_end/tool_call/tool_result 接到 harness-core 的纯规则。
// 边界：只处理 Pi 内置文件工具；不重注册内置工具，也不改变 Pi 自己的权限钩子顺序。
// 不变量：写批次在 message_end 后、工具执行前取得；被拒的调用立即释放批次；
// 写工具的“校验 + 执行 + 重新快照”由按规范路径的跨 Pi 进程锁串行；溢出只落状态目录。

import {
  WriteBatchScheduler,
  type ToolBatchHandle,
} from "../../../harness-core/src/tools/execution.ts";
import { nodeFileIo } from "../../../harness-core/src/tools/fingerprint.ts";
import {
  acquirePathLock,
  type PathLockHandle,
  type PathLockOptions,
} from "../../../harness-core/src/tools/pathLock.ts";
import {
  preflightToolBatch,
  type PlannedToolCall,
  type PreflightDecision,
} from "../../../harness-core/src/tools/preflight.ts";
import {
  FileWriteGate,
  N9_TOOL_CONTRACT_REJECTION_REASON,
} from "../../../harness-core/src/tools/readBeforeEdit.ts";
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

export interface ToolContractOptions {
  /** 覆盖 Pi 状态目录（N9_HARNESS_STATE_DIR 或 PI_CODING_AGENT_DIR）；测试与备用宿主使用。 */
  readonly stateDir?: string;
  /** 路径锁的注入点与时限；生产默认值在 pathLock.ts。 */
  readonly pathLock?: Omit<PathLockOptions, "directory" | "targetPath">;
}

interface MutableToolInput {
  path?: string;
  [key: string]: unknown;
}

interface ToolCallEventLike {
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly input?: MutableToolInput;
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
    handler: (
      event: { readonly toolCallId?: string },
      ctx: ToolContractContext,
    ) => Promise<void> | void,
  ): void;
  on(
    event: "agent_end" | "session_shutdown",
    handler: (event: unknown, ctx: ToolContractContext) => Promise<void> | void,
  ): void;
}

interface WriteTarget {
  readonly canonicalPath: string;
}

interface SessionState {
  batch: ToolBatchHandle | undefined;
  readonly pending: Set<string>;
  readonly decisions: Map<string, PreflightDecision>;
  readonly writes: Map<string, WriteTarget>;
  readonly locks: Map<string, PathLockHandle>;
}

interface PendingWriteRevalidation {
  readonly ok: boolean;
  readonly reason?: string | undefined;
}

type PendingWriteValidator = () => Promise<PendingWriteRevalidation>;

/** 权限扩展在长人工审批后、真正执行写入前调用；两个扩展各自打包，只能经 globalThis 共享。 */
const PENDING_WRITE_REVALIDATIONS_GLOBAL = "__n9HarnessPendingWriteRevalidations";

function pendingWriteValidators(): Map<string, PendingWriteValidator> {
  const host = globalThis as Record<string, unknown>;
  const existing = host[PENDING_WRITE_REVALIDATIONS_GLOBAL];
  if (existing instanceof Map) return existing as Map<string, PendingWriteValidator>;
  const created = new Map<string, PendingWriteValidator>();
  host[PENDING_WRITE_REVALIDATIONS_GLOBAL] = created;
  return created;
}

function forgetPendingWriteValidator(toolCallId: string): void {
  pendingWriteValidators().delete(toolCallId);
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
    writes: new Map(),
    locks: new Map(),
  };
  sessions.set(key, created);
  return created;
}

async function releaseLocks(state: SessionState): Promise<void> {
  const locks = [...state.locks.entries()];
  state.locks.clear();
  for (const [toolCallId] of locks) forgetPendingWriteValidator(toolCallId);
  await Promise.all(locks.map(([, lock]) => lock.release().catch(() => undefined)));
}

async function releaseBatch(state: SessionState): Promise<void> {
  await releaseLocks(state);
  state.batch?.complete();
  state.batch = undefined;
  state.pending.clear();
  state.decisions.clear();
  state.writes.clear();
}

async function releaseCall(state: SessionState, toolCallId: string): Promise<void> {
  const lock = state.locks.get(toolCallId);
  if (lock !== undefined) {
    state.locks.delete(toolCallId);
    await lock.release().catch(() => undefined);
  }
  forgetPendingWriteValidator(toolCallId);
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

function stateDirectory(override?: string): string | undefined {
  const configured = override?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  const env = process.env.N9_HARNESS_STATE_DIR?.trim();
  if (env !== undefined && env.length > 0) return env;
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
  await releaseBatch(state);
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

type WriteLockOutcome =
  | {
      readonly admission: "allow";
      readonly canonicalPath: string;
      readonly lock: PathLockHandle | undefined;
    }
  | { readonly admission: "reject"; readonly reason: string };

/**
 * 在跨进程锁内重新校验并固定目标：message_end 的预检看到的是执行前的磁盘，
 * 两个 Pi 进程可能都通过了预检，这里必须再比一次当前哈希，否则后写会覆盖先写。
 */
async function lockAndAdmitWrite(input: {
  readonly sessionId: string;
  readonly tool: "edit" | "write";
  readonly path: string;
  readonly cwd: string;
  readonly stateDir: string | undefined;
  readonly lockOptions: ToolContractOptions["pathLock"];
}): Promise<WriteLockOutcome> {
  let canonicalPath: string;
  try {
    canonicalPath = await gate.resolve({ path: input.path, cwd: input.cwd });
  } catch {
    return { admission: "reject", reason: N9_TOOL_CONTRACT_REJECTION_REASON };
  }

  let lock: PathLockHandle | undefined;
  if (input.stateDir !== undefined) {
    try {
      lock = await acquirePathLock({
        ...input.lockOptions,
        directory: input.stateDir,
        targetPath: canonicalPath,
      });
    } catch {
      return { admission: "reject", reason: N9_TOOL_CONTRACT_REJECTION_REASON };
    }
    if (lock === undefined) {
      // 锁等待超时说明另一进程正在写同一文件：拒绝本次调用，绝不无锁继续。
      // 复用已注册的拒绝文案，让模型重读最新快照后重试。
      return { admission: "reject", reason: N9_TOOL_CONTRACT_REJECTION_REASON };
    }
  }
  // 状态目录不可用时没有跨进程锁可拿；进程内写批次互斥仍生效（见 pathLock.ts）。

  let handedOff = false;
  try {
    const admission = await gate.admit({
      sessionId: input.sessionId,
      tool: input.tool,
      path: canonicalPath,
      cwd: input.cwd,
    });
    if (admission.admission === "reject" || admission.canonicalPath !== canonicalPath) {
      return {
        admission: "reject",
        reason:
          admission.admission === "reject" ? admission.reason : N9_TOOL_CONTRACT_REJECTION_REASON,
      };
    }
    if (lock !== undefined) {
      let revalidation: Awaited<ReturnType<PathLockHandle["revalidate"]>>;
      try {
        revalidation = await lock.revalidate();
      } catch {
        revalidation = { ok: false, reason: "target-unreadable" };
      }
      if (!revalidation.ok) {
        return { admission: "reject", reason: N9_TOOL_CONTRACT_REJECTION_REASON };
      }
    }
    handedOff = true;
    return { admission: "allow", canonicalPath: admission.canonicalPath, lock };
  } finally {
    if (!handedOff) await lock?.release().catch(() => undefined);
  }
}

async function beginWrite(
  event: ToolCallEventLike,
  ctx: ToolContractContext,
  sessionId: string,
  state: SessionState,
  toolCallId: string,
  options: ToolContractOptions,
): Promise<ToolCallResultLike | undefined> {
  if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
  const path = pathFromInput(event.input);
  if (path === undefined) return undefined;

  const outcome = await lockAndAdmitWrite({
    sessionId,
    tool: event.toolName,
    path,
    cwd: cwdFor(ctx),
    stateDir: stateDirectory(options.stateDir),
    lockOptions: options.pathLock,
  });
  if (outcome.admission === "reject") {
    // Pi does not run tool_result for a blocked call, so release the batch slot here.
    await releaseCall(state, toolCallId);
    return { block: true, reason: outcome.reason };
  }
  if (outcome.lock !== undefined) {
    state.locks.set(toolCallId, outcome.lock);
    pendingWriteValidators().set(toolCallId, async () => {
      const lock = state.locks.get(toolCallId);
      if (lock === undefined) {
        return { ok: false, reason: N9_TOOL_CONTRACT_REJECTION_REASON };
      }
      let revalidation: Awaited<ReturnType<PathLockHandle["revalidate"]>>;
      try {
        revalidation = await lock.revalidate();
      } catch {
        revalidation = { ok: false, reason: "target-unreadable" };
      }
      if (!revalidation.ok) {
        await releaseCall(state, toolCallId);
        return { ok: false, reason: N9_TOOL_CONTRACT_REJECTION_REASON };
      }
      return { ok: true };
    });
  }
  state.writes.set(toolCallId, { canonicalPath: outcome.canonicalPath });
  // Pi 保证 tool_call 里的 event.input 可变且作用于实际执行：把目标钉到已校验的真实路径，
  // 执行期间的软链接换靶不能再把写带到未读文件。
  if (event.input !== undefined && typeof event.input === "object") {
    event.input.path = outcome.canonicalPath;
  }
  return undefined;
}

async function onToolCall(
  event: ToolCallEventLike,
  ctx: ToolContractContext,
  options: ToolContractOptions,
): Promise<ToolCallResultLike | undefined> {
  const key = sessionKey(ctx);
  const state = sessions.get(key);
  const toolCallId = event.toolCallId;
  const decision = toolCallId === undefined ? undefined : state?.decisions.get(toolCallId);
  if (toolCallId !== undefined && decision !== undefined) {
    if (decision.kind === "reject-write") {
      // Pi does not run tool_result for a blocked call, so release the batch slot here.
      await releaseCall(state!, toolCallId);
      return { block: true, reason: decision.reason };
    }
    if (decision.kind === "allow-write") {
      return beginWrite(event, ctx, key, state!, toolCallId, options);
    }
    return undefined;
  }

  // Nested calls and missed preflights still get the same read-before-edit check.
  if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
  if (toolCallId === undefined) return undefined;
  return beginWrite(event, ctx, key, stateFor(key), toolCallId, options);
}

/** 执行后复核实际落点；解析失败时返回空串，必定不匹配任何规范路径。 */
async function executedCanonicalPath(
  event: ToolResultEventLike,
  ctx: ToolContractContext,
  fallback: string,
): Promise<string> {
  const path = pathFromInput(event.input) ?? fallback;
  try {
    return await gate.resolve({ path, cwd: cwdFor(ctx) });
  } catch {
    return "";
  }
}

async function onToolResult(
  event: ToolResultEventLike,
  ctx: ToolContractContext,
  options: ToolContractOptions,
): Promise<ToolResultResultLike | undefined> {
  const key = sessionKey(ctx);
  const state = sessions.get(key);
  const toolCallId = event.toolCallId;
  if (state !== undefined && toolCallId !== undefined) {
    const write = state.writes.get(toolCallId);
    if (write !== undefined) {
      state.writes.delete(toolCallId);
      // 预检到执行之间目标可能换了真实路径：落点不同就不能把这次写记成会话自身的快照。
      const executed = await executedCanonicalPath(event, ctx, write.canonicalPath);
      if (executed !== write.canonicalPath) {
        gate.forgetPath(key, write.canonicalPath);
      } else if (event.isError !== true) {
        await gate.commitOwnWrite(key, write.canonicalPath);
      }
    } else if (event.toolName === "read" && event.isError !== true) {
      const path = pathFromInput(event.input);
      if (path !== undefined) {
        await gate.recordRead({ sessionId: key, path, cwd: cwdFor(ctx) }).catch(() => undefined);
      }
    }
    await releaseCall(state, toolCallId);
  }
  return budgetResult(event, ctx, options);
}

async function budgetResult(
  event: ToolResultEventLike,
  ctx: ToolContractContext,
  options: ToolContractOptions,
): Promise<ToolResultResultLike | undefined> {
  if (!Array.isArray(event.content) || event.content.length === 0) return undefined;
  const maxBytes = toolResultBudgetBytes(ctx.model?.contextWindow);
  const stateDir = stateDirectory(options.stateDir);
  let totalBytes = 0;
  for (const block of event.content as ReadonlyArray<ContentBlockLike>) {
    if (block.type === "text" && typeof block.text === "string") {
      totalBytes += Buffer.byteLength(block.text, "utf8");
    }
  }
  if (totalBytes <= maxBytes) return undefined;
  let remaining = maxBytes;
  let changed = false;
  const content: Array<Readonly<Record<string, unknown>>> = [];
  for (let index = 0; index < event.content.length; index++) {
    const block = event.content[index] as ContentBlockLike;
    if (block.type !== "text" || typeof block.text !== "string") {
      content.push(block);
      continue;
    }
    const bytes = Buffer.byteLength(block.text, "utf8");
    if (bytes <= remaining) {
      content.push(block);
      remaining -= bytes;
      continue;
    }
    if (remaining <= 0) {
      // 总预算已用尽：后续正文只能省略，不能让截断提示反过来突破总预算。
      changed = true;
      content.push({ ...block, text: "" });
      continue;
    }
    const output = await applyToolResultBudget({
      text: block.text,
      maxBytes: remaining,
      stateDir,
      fileStem: `${event.toolCallId ?? "call"}-${index}`,
    });
    if (!output.truncated) {
      content.push(block);
      remaining -= bytes;
      continue;
    }
    changed = true;
    content.push({ ...block, text: output.text });
    remaining = Math.max(0, remaining - Buffer.byteLength(output.text, "utf8"));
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

async function releaseTurn(ctx: ToolContractContext): Promise<void> {
  const key = sessionKey(ctx);
  const state = sessions.get(key);
  if (state !== undefined) {
    await releaseBatch(state);
    sessions.delete(key);
  }
}

async function releaseSession(ctx: ToolContractContext): Promise<void> {
  await releaseTurn(ctx);
  // 读改指纹属于整个 Pi 会话：agent_end 只结束一个回合，跨回合编辑仍须认得此前读过的文件。
  gate.forgetSession(sessionKey(ctx));
}

async function registerToolContract(
  pi: ToolContractExtensionApi,
  options: ToolContractOptions = {},
): Promise<void> {
  pi.on("message_end", onMessageEnd);
  pi.on("tool_call", (event, ctx) => onToolCall(event, ctx, options));
  pi.on("tool_result", (event, ctx) => onToolResult(event, ctx, options));
  pi.on("tool_execution_end", async (event, ctx) => {
    const key = sessionKey(ctx);
    const state = sessions.get(key);
    if (state === undefined || event.toolCallId === undefined) return;
    await releaseCall(state, event.toolCallId);
  });
  pi.on("agent_end", (_event, ctx) => releaseTurn(ctx));
  pi.on("session_shutdown", (_event, ctx) => releaseSession(ctx));
}

export function createToolContractExtension(
  options: ToolContractOptions = {},
): (pi: ToolContractExtensionApi) => Promise<void> {
  return (pi) => registerToolContract(pi, options);
}

export default async function n9ToolContractExtension(pi: ToolContractExtensionApi): Promise<void> {
  await registerToolContract(pi, {});
}
