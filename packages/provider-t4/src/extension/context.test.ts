// 职责：验证 Pi context 绑定：前缀冻结、规则懒加载、提醒只交付一次、逐轮缓存记录。
// 边界：假 reader 提供内存文件；不启动 Pi、不发请求。
// 不变量：未命中路径的规则文件不读取；无用户/工具结果时提醒保留到下一次上下文事件。

import { describe, expect, it } from "vite-plus/test";

import type { InstructionReader, PathGatedRuleSource } from "@t4tools/harness-core/context";

import { createT4ContextBinding } from "./context.ts";

class MapReader implements InstructionReader {
  readonly files = new Map<string, string>();
  readonly reads: string[] = [];

  async readFile(absolutePath: string): Promise<string> {
    this.reads.push(absolutePath);
    const content = this.files.get(absolutePath);
    if (content === undefined) throw new Error(`missing ${absolutePath}`);
    return content;
  }

  async realPath(absolutePath: string): Promise<string> {
    return absolutePath;
  }
}

const ruleSource: PathGatedRuleSource = {
  id: "src-rule",
  paths: ["src/**"],
  file: "/ws/rules/src.md",
};

const makeBinding = (reader: InstructionReader) =>
  createT4ContextBinding({
    workspaceRoot: "/ws",
    entryInstructionPaths: ["/ws/AGENTS.md"],
    ruleSources: [ruleSource],
    reader,
  });

describe("T4 context binding", () => {
  it("freezes the static prefix once and loads entry instructions", async () => {
    const reader = new MapReader();
    reader.files.set("/ws/AGENTS.md", "root rules");
    const binding = makeBinding(reader);

    expect(binding.prefix.text).toContain("<harness_identity>");
    await binding.loadInstructions();
    expect(binding.systemPromptAppend).toBe(
      '<instructions path="/ws/AGENTS.md">\nroot rules\n</instructions>',
    );
    expect(binding.prefix.hash).toBe(makeBinding(reader).prefix.hash);
  });

  it("does not read a gated rule until a matching file was read", async () => {
    const reader = new MapReader();
    reader.files.set("/ws/rules/src.md", "prefer the helper");
    const binding = makeBinding(reader);

    await binding.noteRead("/ws/docs/readme.md");
    expect(reader.reads).toEqual([]);
    expect(
      binding.onContext({ messages: [{ role: "user", content: "question" }] }),
    ).toBeUndefined();

    await binding.noteRead("/ws/src/app.ts");
    expect(reader.reads).toEqual(["/ws/rules/src.md"]);
    const delivered = binding.onContext({
      messages: [{ role: "user", content: "question" }],
    });
    expect(delivered?.messages[0]?.content).toBe(
      'question\n\n<system-reminder>\n<path_gated_rules>\n<rule id="src-rule">\nprefer the helper\n</rule>\n</path_gated_rules>\n</system-reminder>',
    );
    expect(binding.onContext({ messages: [{ role: "user", content: "next" }] })).toBeUndefined();
  });

  it("keeps the reminder pending until a user or tool result can carry it", async () => {
    const reader = new MapReader();
    reader.files.set("/ws/rules/src.md", "prefer the helper");
    const binding = makeBinding(reader);
    await binding.noteRead("/ws/src/app.ts");

    expect(
      binding.onContext({ messages: [{ role: "assistant", content: "done" }] }),
    ).toBeUndefined();
    const delivered = binding.onContext({
      messages: [
        { role: "assistant", content: "done" },
        { role: "user", content: "continue" },
      ],
    });
    expect(delivered?.messages[1]?.content).toContain("<path_gated_rules>");
  });

  it("records cache usage per turn against the frozen prefix", async () => {
    const reader = new MapReader();
    const binding = makeBinding(reader);
    binding.observeUsage({ cacheReadTokens: 12, cacheWriteTokens: 0 });
    binding.observeUsage({ cacheReadTokens: 40, cacheWriteTokens: 0 });
    expect(binding.cacheRecords.map((record) => record.turn)).toEqual([1, 2]);
    expect(binding.prefixStable).toBe(true);
  });
});
