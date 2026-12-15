// oxlint-disable effecttsgo/node-builtin-import -- runs inside the Pi process, which has no Effect runtime.
// 职责：N9 Harness 上下文扩展入口：静态前缀（含房间身份）、分层指令、.claude/rules 与动态 appContext。
// 边界：只在 Pi 进程内运行；工作区根统一取事件 ctx.cwd，appContext 文件由驱动按线程写入。
// 不变量：systemPrompt 只含逐字节冻结的前缀与静态指令树；动态 appContext 只经 context 事件交付并按条去重；
// 压缩/新会话重置规则交付与 appContext 已交付记录；非成功读文件工具不激活规则。

import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  globalInstructionFiles,
  type InstructionEntry,
  type PiMessageLike,
  type TurnCacheUsage,
} from "@n9tools/harness-core/context";

import { createT4AppContextBinding } from "./appContext.ts";
import { appContextFileName } from "./appContextPath.ts";
import { createT4ContextBinding, type T4ContextBinding, type T4ContextResult } from "./context.ts";
import { discoverClaudeRuleSources, isRuleFilePath, stripRuleFrontmatter } from "./ruleSources.ts";

interface PiContextEvent {
  readonly messages: ReadonlyArray<PiMessageLike>;
}

interface T4HarnessContextUi {
  readonly ui?:
    | { readonly notify?: (message: string, level?: "info" | "warning" | "error") => void }
    | undefined;
}

interface T4HarnessContextCtx extends T4HarnessContextUi {
  readonly cwd?: string | undefined;
}

interface PiTurnEndUsage {
  readonly cacheRead?: unknown;
  readonly cacheWrite?: unknown;
  readonly cacheReadTokens?: unknown;
  readonly cacheWriteTokens?: unknown;
}

export interface PiTurnEndEvent {
  readonly message?: { readonly usage?: PiTurnEndUsage } | undefined;
  readonly usage?: PiTurnEndUsage | undefined;
}

interface T4HarnessContextPi {
  on(
    event: "before_agent_start",
    handler: (event: { systemPrompt?: string }, ctx?: T4HarnessContextCtx) => unknown,
  ): void;
  on(
    event: "tool_result",
    handler: (
      event: {
        readonly filePath?: string;
        readonly toolName?: string;
        readonly input?: unknown;
        readonly isError?: boolean;
      },
      ctx?: T4HarnessContextCtx,
    ) => Promise<void> | void,
  ): void;
  on(event: "context", handler: (event: PiContextEvent) => T4ContextResult | undefined): void;
  on(event: "session_start", handler: (event?: unknown, ctx?: T4HarnessContextCtx) => void): void;
  on(event: "session_compact", handler: (event?: unknown, ctx?: T4HarnessContextCtx) => void): void;
  on(event: "turn_end", handler: (event: PiTurnEndEvent) => void): void;
}

const APP_CONTEXT_DIR_ENV = "T4_HARNESS_APP_CONTEXT_DIR";
const THREAD_ID_ENV = "T4CODE_THREAD_ID";

/** 工作区根的两组入口指令；每组只取第一个存在的文件，两组都加载。 */
export const ENTRY_INSTRUCTION_GROUPS = [
  ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"],
  ["CLAUDE.md", "CLAUDE.MD"],
] as const;

const isFile = (path: string): boolean => {
  try {
    return NodeFS.statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * 入口指令顺序：全局 AGENTS.md、全局 CLAUDE.md、项目 AGENTS 组、项目 CLAUDE 组。
 * 缺失文件跳过；同一真实文件（软链接、大小写不敏感 FS、只含 @AGENTS.md 的 CLAUDE.md）
 * 由 harness-core 指令树按 realPath 去重。
 */
export function discoverEntryInstructionPaths(
  workspaceRoot: string,
  options: {
    readonly env?: Record<string, string | undefined>;
    readonly homeDir?: string;
  } = {},
): readonly InstructionEntry[] {
  const global = globalInstructionFiles(
    options.env ?? process.env,
    options.homeDir ?? NodeOS.homedir(),
  );
  const entries: InstructionEntry[] = [global.agents, global.claude]
    .filter(isFile)
    .map((path) => ({ path, scope: "global" }));
  for (const group of ENTRY_INSTRUCTION_GROUPS) {
    const found = group.map((name) => NodePath.join(workspaceRoot, name)).find(isFile);
    if (found !== undefined) entries.push({ path: found, scope: "project" });
  }
  return entries;
}

/** One file per thread; concurrent threads on one provider instance never share appContext. */
export function appContextFilePath(
  directory: string | undefined,
  threadId: string | undefined,
): string | undefined {
  if (directory === undefined || directory.trim() === "") return undefined;
  if (threadId === undefined || threadId.trim() === "") return undefined;
  // 可逆的 base64url + 摘要后缀：两侧共用同一个函数，避免再出现「写的名字读不到」。
  return NodePath.join(directory, appContextFileName(threadId));
}

/** Pi 的 tool_result 不带 filePath；文件工具把目标放在 input 的 path/file_path/filePath 里。 */
export function toolResultFilePath(event: {
  readonly filePath?: string;
  readonly input?: unknown;
}): string | undefined {
  if (typeof event.filePath === "string" && event.filePath.trim() !== "") return event.filePath;
  if (typeof event.input !== "object" || event.input === null) return undefined;
  const input = event.input as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return undefined;
}

/** 只有成功的读文件工具结果才算模型读过该路径；写入、命令与错误结果都不能激活规则。 */
export function shouldRecordRuleRead(event: {
  readonly toolName?: string;
  readonly isError?: boolean;
}): boolean {
  if (event.isError === true) return false;
  return event.toolName === undefined || event.toolName === "read";
}

function tokenNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Pi turn_end 把 usage 放在 message.usage（cacheRead/cacheWrite）；兼容旧事件顶层的 usage。 */
export function turnCacheUsageFromEvent(event: PiTurnEndEvent): TurnCacheUsage {
  const messageUsage = event.message?.usage;
  const legacyUsage = event.usage;
  const cacheReadTokens =
    tokenNumber(messageUsage?.cacheRead) ??
    tokenNumber(legacyUsage?.cacheRead) ??
    tokenNumber(messageUsage?.cacheReadTokens) ??
    tokenNumber(legacyUsage?.cacheReadTokens);
  const cacheWriteTokens =
    tokenNumber(messageUsage?.cacheWrite) ??
    tokenNumber(legacyUsage?.cacheWrite) ??
    tokenNumber(messageUsage?.cacheWriteTokens) ??
    tokenNumber(legacyUsage?.cacheWriteTokens);
  return {
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
  };
}

function readAppContextFile(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** 逐段拼装系统提示：只放静态前缀与指令树；任何一段读取失败都只丢该段。 */
export function assembleSystemPrompt(parts: {
  readonly systemPrompt?: string | undefined;
  readonly prefix?: (() => string) | undefined;
  readonly instructions?: (() => string) | undefined;
}): string {
  const out: string[] = [];
  const append = (read: (() => string | undefined) | undefined): void => {
    if (read === undefined) return;
    try {
      const value = read();
      if (value !== undefined && value.trim() !== "") out.push(value);
    } catch {
      // 单段失败不能拖垮整轮：Pi 丢掉系统提示会连带丢身份与上下文。
    }
  };
  append(() => parts.systemPrompt);
  append(parts.prefix);
  append(parts.instructions);
  return out.join("\n\n");
}

export default async function t4HarnessContextExtension(pi: T4HarnessContextPi): Promise<void> {
  const appContextPath = appContextFilePath(
    process.env[APP_CONTEXT_DIR_ENV],
    process.env[THREAD_ID_ENV],
  );
  const appContext = createT4AppContextBinding({
    read: () => readAppContextFile(appContextPath),
  });
  let binding: T4ContextBinding | undefined;
  let bindingRoot: string | undefined;
  let instructionsLoaded = false;

  const currentCwd = (ctx?: T4HarnessContextCtx): string => {
    const cwd = ctx?.cwd;
    return typeof cwd === "string" && cwd.trim() !== "" ? NodePath.resolve(cwd) : process.cwd();
  };

  // The driver writes the identity slice just before the first prompt, so the prefix is frozen on
  // first use rather than at process start. It stays frozen for the rest of the session.
  const ensureBinding = async (cwd: string): Promise<T4ContextBinding> => {
    if (binding !== undefined && bindingRoot !== cwd) {
      binding = undefined;
      bindingRoot = undefined;
      instructionsLoaded = false;
    }
    if (binding === undefined) {
      bindingRoot = cwd;
      const identity = appContext.identityText;
      // Rules are an enhancement: a broken workspace must never fail the turn.
      const ruleSources = await discoverClaudeRuleSources(cwd).catch(() => ({
        sources: [],
        diagnostics: [],
      }));
      binding = createT4ContextBinding({
        workspaceRoot: cwd,
        ...(identity === null ? {} : { staticPrefix: { identity } }),
        entryInstructionPaths: discoverEntryInstructionPaths(cwd),
        homeDir: NodeOS.homedir(),
        ...(ruleSources.sources.length === 0 ? {} : { ruleSources: ruleSources.sources }),
        reader: {
          readFile: async (absolutePath) => {
            const content = await NodeFSP.readFile(absolutePath, "utf8");
            return isRuleFilePath(absolutePath) ? stripRuleFrontmatter(content) : content;
          },
          realPath: (absolutePath) => {
            const resolved = NodePath.isAbsolute(absolutePath)
              ? absolutePath
              : NodePath.resolve(cwd, absolutePath);
            return NodeFSP.realpath(resolved);
          },
        },
      });
    }
    if (!instructionsLoaded) {
      // Instructions are an enhancement; a throwing reader must not blank the whole prompt.
      await binding.loadInstructions().catch(() => []);
      instructionsLoaded = true;
    }
    return binding;
  };

  let warnedMissingAppContext = false;
  pi.on("before_agent_start", async (event, ctx) => {
    const cwd = currentCwd(ctx);
    // 驱动每轮必写文件；两个环境变量都在却没有文件只能是缺陷，每进程提示一次。
    if (appContextPath !== undefined && !warnedMissingAppContext) {
      warnedMissingAppContext = true;
      if (!NodeFS.existsSync(appContextPath)) {
        ctx?.ui?.notify?.(
          "N9 did not write this thread's appContext file; thread context and room identity are missing.",
          "warning",
        );
      }
    }
    let current: T4ContextBinding | undefined;
    try {
      current = await ensureBinding(cwd);
    } catch {
      current = undefined;
    }
    const included = current;
    const systemPrompt = assembleSystemPrompt({
      systemPrompt: event.systemPrompt,
      prefix: included === undefined ? undefined : () => included.prefix.text,
      instructions: included === undefined ? undefined : () => included.systemPromptAppend,
    });
    return systemPrompt === "" ? undefined : { systemPrompt };
  });
  pi.on("tool_result", async (event, ctx) => {
    if (!shouldRecordRuleRead(event)) return;
    const filePath = toolResultFilePath(event);
    if (filePath === undefined) return;
    const cwd = currentCwd(ctx);
    const absolutePath = NodePath.isAbsolute(filePath) ? filePath : NodePath.resolve(cwd, filePath);
    try {
      const current = await ensureBinding(cwd);
      await current.noteRead(absolutePath);
    } catch {
      // 规则是增强能力，读取失败不得打断工具结果处理。
    }
  });
  pi.on("context", (event) => {
    if (binding === undefined) return undefined;
    const delta = appContext.pendingReminder();
    return binding.onContext(
      event,
      delta === undefined ? [] : [{ body: delta.body, commit: delta.commit }],
    );
  });
  pi.on("session_start", () => {
    appContext.reset();
    binding?.reset();
  });
  // A compaction may drop the note from the provider's view; the next context event resends it.
  pi.on("session_compact", () => {
    appContext.reset();
    binding?.reset();
  });
  pi.on("turn_end", (event) => {
    binding?.observeUsage(turnCacheUsageFromEvent(event));
  });
}
