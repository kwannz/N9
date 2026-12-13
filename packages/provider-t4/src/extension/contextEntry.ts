// oxlint-disable effecttsgo/node-builtin-import -- runs inside the Pi process, which has no Effect runtime.
// 职责：T4 Harness 的上下文扩展入口：静态前缀（含房间身份）、分层指令、.claude/rules 规则与 appContext 追加。
// 边界：只在 Pi 进程内运行；文件读取用 Node，工作区根取 Pi 启动目录，appContext 文件由驱动按线程写入。
// 不变量：前缀首回合冻结一次；appContext 每轮全量重发且身份不进历史；单段读取失败不得丢掉其余段。
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { createT4AppContextBinding } from "./appContext.ts";
import { appContextFileName } from "./appContextPath.ts";
import { createT4ContextBinding, type T4ContextBinding } from "./context.ts";
import { discoverClaudeRuleSources, isRuleFilePath, stripRuleFrontmatter } from "./ruleSources.ts";

interface PiMessageLike {
  readonly role: string;
  readonly content?: unknown;
}

interface PiContextEvent {
  readonly messages: ReadonlyArray<PiMessageLike>;
}

interface T4HarnessContextUi {
  readonly ui?:
    | { readonly notify?: (message: string, level?: "info" | "warning" | "error") => void }
    | undefined;
}

interface T4HarnessContextPi {
  on(
    event: "before_agent_start",
    handler: (event: { systemPrompt?: string }, ctx?: T4HarnessContextUi) => unknown,
  ): void;
  on(
    event: "tool_result",
    handler: (event: {
      readonly filePath?: string;
      readonly toolName?: string;
      readonly input?: unknown;
    }) => Promise<void> | void,
  ): void;
  on(event: "context", handler: (event: PiContextEvent) => unknown): void;
  on(event: "session_start", handler: () => void): void;
  on(event: "session_compact", handler: () => void): void;
  on(event: "turn_end", handler: (event: { usage?: never }) => void): void;
}

const APP_CONTEXT_DIR_ENV = "T4_HARNESS_APP_CONTEXT_DIR";
const THREAD_ID_ENV = "T4CODE_THREAD_ID";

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

function readAppContextFile(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** 逐段拼装系统提示：任一段读取抛错都只丢该段，identity 与 appContext 必须继续交付。 */
export function assembleSystemPrompt(parts: {
  readonly systemPrompt?: string | undefined;
  readonly prefix?: (() => string) | undefined;
  readonly instructions?: (() => string) | undefined;
  readonly appContext?: (() => string) | undefined;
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
  append(parts.appContext);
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
  let instructionsLoaded = false;

  // The driver writes the identity slice just before the first prompt, so the prefix is frozen on
  // first use rather than at process start. It stays frozen for the rest of the session.
  const ensureBinding = async (): Promise<T4ContextBinding> => {
    if (binding === undefined) {
      const identity = appContext.identityText;
      // Rules are an enhancement: a broken workspace must never fail the turn.
      const ruleSources = await discoverClaudeRuleSources(process.cwd()).catch(() => ({
        sources: [],
        diagnostics: [],
      }));
      binding = createT4ContextBinding({
        workspaceRoot: process.cwd(),
        ...(identity === null ? {} : { staticPrefix: { identity } }),
        ...(ruleSources.sources.length === 0 ? {} : { ruleSources: ruleSources.sources }),
        reader: {
          readFile: async (absolutePath) => {
            const content = await NodeFSP.readFile(absolutePath, "utf8");
            return isRuleFilePath(absolutePath) ? stripRuleFrontmatter(content) : content;
          },
          realPath: (absolutePath) => NodeFSP.realpath(absolutePath),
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
    // 驱动每轮必写文件；两个环境变量都在却没有文件只能是缺陷，每进程提示一次。
    if (appContextPath !== undefined && !warnedMissingAppContext) {
      warnedMissingAppContext = true;
      if (!NodeFS.existsSync(appContextPath)) {
        ctx?.ui?.notify?.(
          "T4 did not write this thread's appContext file; thread context and room identity are missing.",
          "warning",
        );
      }
    }
    let current: T4ContextBinding | undefined;
    try {
      current = await ensureBinding();
    } catch {
      current = undefined;
    }
    const included = current;
    const systemPrompt = assembleSystemPrompt({
      systemPrompt: event.systemPrompt,
      prefix: included === undefined ? undefined : () => included.prefix.text,
      instructions: included === undefined ? undefined : () => included.systemPromptAppend,
      appContext: () => appContext.takeAppend(),
    });
    return systemPrompt === "" ? undefined : { systemPrompt };
  });
  pi.on("tool_result", async (event) => {
    const filePath = toolResultFilePath(event);
    if (filePath === undefined) return;
    const current = await ensureBinding();
    await current.noteRead(filePath);
  });
  pi.on("context", (event) => binding?.onContext(event as never));
  pi.on("session_start", () => appContext.reset());
  // A compaction may drop the note from the provider's view; resend the full block next turn.
  pi.on("session_compact", () => appContext.reset());
  pi.on("turn_end", (event) => {
    binding?.observeUsage((event.usage ?? {}) as never);
  });
}
