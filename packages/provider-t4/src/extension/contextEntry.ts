// oxlint-disable effecttsgo/node-builtin-import -- runs inside the Pi process, which has no Effect runtime.
// 职责：T4 Harness 的上下文扩展入口，把 harness-core 的冻结前缀、分层指令与路径门控规则接到 Pi 事件。
// 边界：只在 Pi 进程内运行；文件读取用 Node，工作区根取 Pi 的启动目录。
// 不变量：前缀只冻结一次；未命中路径门控规则时不读取规则正文；提醒只追加到最新消息。
import * as NodeFSP from "node:fs/promises";

import { createT4ContextBinding } from "./context.ts";

interface PiMessageLike {
  readonly role: string;
  readonly content?: unknown;
}

interface PiContextEvent {
  readonly messages: ReadonlyArray<PiMessageLike>;
}

interface T4HarnessContextPi {
  on(event: "before_agent_start", handler: (event: { systemPrompt?: string }) => unknown): void;
  on(event: "tool_result", handler: (event: { filePath?: string }) => Promise<void> | void): void;
  on(event: "context", handler: (event: PiContextEvent) => unknown): void;
  on(event: "turn_end", handler: (event: { usage?: never }) => void): void;
}

export default async function t4HarnessContextExtension(pi: T4HarnessContextPi): Promise<void> {
  const binding = createT4ContextBinding({
    workspaceRoot: process.cwd(),
    reader: {
      readFile: (absolutePath) => NodeFSP.readFile(absolutePath, "utf8"),
      realPath: (absolutePath) => NodeFSP.realpath(absolutePath),
    },
  });
  await binding.loadInstructions();
  pi.on("before_agent_start", (event) => {
    const append = binding.systemPromptAppend;
    return append.length === 0
      ? undefined
      : { systemPrompt: `${event.systemPrompt ?? ""}\n\n${append}` };
  });
  pi.on("tool_result", async (event) => {
    if (typeof event.filePath === "string") await binding.noteRead(event.filePath);
  });
  pi.on("context", (event) => binding.onContext(event as never));
  pi.on("turn_end", (event) => {
    binding.observeUsage((event.usage ?? {}) as never);
  });
}
