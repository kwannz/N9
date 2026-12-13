// oxlint-disable effecttsgo/node-builtin-import -- runs inside the Pi process, which has no Effect runtime.
// 职责：T4 Harness 的上下文扩展入口：冻结静态前缀（含房间身份）、分层指令、.claude/rules 规则与 appContext 追加。
// 边界：只在 Pi 进程内运行；文件读取用 Node，工作区根取 Pi 的启动目录，appContext 文件由驱动按线程写入。
// 不变量：前缀在首个回合冻结一次；换新会话与压缩后 appContext 全量重发；身份只进系统提示，不进对话历史。
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { createT4AppContextBinding } from "./appContext.ts";
import { createT4ContextBinding, type T4ContextBinding } from "./context.ts";
import { discoverClaudeRuleSources, isRuleFilePath, stripRuleFrontmatter } from "./ruleSources.ts";

interface PiMessageLike {
  readonly role: string;
  readonly content?: unknown;
}

interface PiContextEvent {
  readonly messages: ReadonlyArray<PiMessageLike>;
}

interface T4HarnessContextPi {
  on(event: "before_agent_start", handler: (event: { systemPrompt?: string }) => unknown): void;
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
  // 可逆转义而不是把不安全字符统一替换成 "_"：否则 thread/a 与 thread_a 会共用一个文件。
  return NodePath.join(directory, `${encodeURIComponent(threadId)}.json`);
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
      await binding.loadInstructions();
      instructionsLoaded = true;
    }
    return binding;
  };

  pi.on("before_agent_start", async (event) => {
    const current = await ensureBinding();
    const parts = [
      event.systemPrompt ?? "",
      current.prefix.text,
      current.systemPromptAppend,
      appContext.takeAppend(),
    ].filter((part) => part.trim() !== "");
    return { systemPrompt: parts.join("\n\n") };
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
