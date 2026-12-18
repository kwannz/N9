// 职责：验证 Pi context 绑定：前缀冻结、规则懒加载、提醒只交付一次、逐轮缓存记录。
// 边界：假 reader 提供内存文件，真实临时目录只覆盖 .claude/rules 发现；不启动 Pi、不发请求。
// 不变量：未命中路径的规则文件不读取；无用户/工具结果时提醒保留到下一次上下文事件。

// oxlint-disable effecttsgo/node-builtin-import -- 真实临时工作区是规则发现边界的一部分。
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import type { InstructionReader, PathGatedRuleSource } from "@n9tools/harness-core/context";

import { createN9ContextBinding } from "./context.ts";
import {
  discoverClaudeRuleSources,
  isRuleFilePath,
  parseRulePaths,
  stripRuleFrontmatter,
} from "./ruleSources.ts";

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
  createN9ContextBinding({
    workspaceRoot: "/ws",
    entryInstructionPaths: ["/ws/AGENTS.md"],
    ruleSources: [ruleSource],
    reader,
  });

describe("N9 context binding", () => {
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

  it("∀ repeated reads: a matched but unreadable rule source is removed from pendingSources", async () => {
    const cases = fc.sample(
      fc.tuple(
        fc.integer({ min: 1, max: 8 }),
        fc.constantFrom("/ws/src/app.ts", "/ws/src/deep/file.ts", "/ws/src/a.ts"),
      ),
      { numRuns: 250, seed: 0x1f7a_3b9c },
    );
    for (const [reads, path] of cases) {
      const reader = new MapReader();
      const binding = makeBinding(reader);
      for (let index = 0; index < reads; index += 1) {
        await binding.noteRead(path);
      }
      expect(reader.reads).toEqual(["/ws/rules/src.md"]);
      expect(binding.instructionDiagnostics).toHaveLength(1);
    }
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

const makeWorkspace = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-rule-sources-"));
  for (const [relativePath, content] of Object.entries(files)) {
    const file = NodePath.join(root, relativePath);
    await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
    await NodeFSP.writeFile(file, content);
  }
  return root;
};

const nodeReader = (reads: string[]): InstructionReader => ({
  readFile: async (absolutePath) => {
    reads.push(absolutePath);
    const content = await NodeFSP.readFile(absolutePath, "utf8");
    return isRuleFilePath(absolutePath) ? stripRuleFrontmatter(content) : content;
  },
  realPath: (absolutePath) => NodeFSP.realpath(absolutePath),
});

const removeWorkspace = (root: string): Promise<void> =>
  NodeFSP.rm(root, { recursive: true, force: true });

describe("Claude rule source discovery", () => {
  it("activates a discovered rule after a matching read and ignores files without paths", async () => {
    const root = await makeWorkspace({
      ".claude/rules/a.md": '---\npaths:\n  - "src/**"\n---\nUse the src helper.',
      ".claude/rules/b.md": "# Notes\n\nNo frontmatter here.",
      "src/x.ts": "export {};",
      "docs/x.md": "# docs",
    });
    try {
      const reads: string[] = [];
      const discovered = await discoverClaudeRuleSources(root);
      expect(discovered.sources.map((source) => source.id)).toEqual([".claude/rules/a.md"]);
      expect(discovered.sources[0]!.file).toBe(NodePath.join(root, ".claude/rules/a.md"));
      expect(
        discovered.diagnostics.map(({ path, code }) => [NodePath.basename(path), code]),
      ).toEqual([["b.md", "missing-paths"]]);

      const binding = createN9ContextBinding({
        workspaceRoot: root,
        ruleSources: discovered.sources,
        reader: nodeReader(reads),
      });

      await binding.noteRead(NodePath.join(root, "docs/x.md"));
      expect(reads).toEqual([]);
      expect(
        binding.onContext({ messages: [{ role: "user", content: "question" }] }),
      ).toBeUndefined();

      await binding.noteRead(NodePath.join(root, "src/x.ts"));
      expect(reads).toEqual([await NodeFSP.realpath(discovered.sources[0]!.file)]);
      expect(reads.some((path) => path.endsWith("b.md"))).toBe(false);

      const delivered = binding.onContext({
        messages: [{ role: "user", content: "question" }],
      });
      const content = delivered?.messages[0]?.content;
      expect(content).toContain('<rule id=".claude/rules/a.md">');
      expect(content).toContain("Use the src helper.");
      expect(content).not.toContain("paths:");
    } finally {
      await removeWorkspace(root);
    }
  });

  it("discovers nested .claude/rules directories with workspace-relative paths", async () => {
    const root = await makeWorkspace({
      "packages/app/.claude/rules/nested.md": '---\npaths: ["packages/app/**"]\n---\nNested rule.',
      "packages/app/src/main.ts": "export {};",
    });
    try {
      const discovered = await discoverClaudeRuleSources(root);
      expect(discovered.sources.map((source) => source.id)).toEqual([
        "packages/app/.claude/rules/nested.md",
      ]);
      const reads: string[] = [];
      const binding = createN9ContextBinding({
        workspaceRoot: root,
        ruleSources: discovered.sources,
        reader: nodeReader(reads),
      });

      await binding.noteRead(NodePath.join(root, "packages/app/src/main.ts"));
      expect(
        binding.onContext({ messages: [{ role: "user", content: "question" }] })?.messages[0]
          ?.content,
      ).toContain("Nested rule.");
    } finally {
      await removeWorkspace(root);
    }
  });

  it("skips malformed frontmatter without throwing", async () => {
    const root = await makeWorkspace({
      ".claude/rules/broken.md": '---\npaths: ["src/**"\n---\nBody',
      ".claude/rules/unclosed.md": "---\npaths:\n  - src/**\n",
    });
    try {
      const discovered = await discoverClaudeRuleSources(root);
      expect(discovered.sources).toEqual([]);
      expect(discovered.diagnostics.map((diagnostic) => diagnostic.code).sort()).toEqual([
        "invalid-paths",
        "invalid-paths",
      ]);
      const binding = createN9ContextBinding({
        workspaceRoot: root,
        ruleSources: discovered.sources,
        reader: nodeReader([]),
      });
      await expect(binding.noteRead(NodePath.join(root, "src/x.ts"))).resolves.toBeUndefined();
      expect(
        binding.onContext({ messages: [{ role: "user", content: "question" }] }),
      ).toBeUndefined();
    } finally {
      await removeWorkspace(root);
    }
  });

  it("returns no sources when the rules directory is missing", async () => {
    const root = await makeWorkspace({ "src/x.ts": "export {};" });
    try {
      expect(await discoverClaudeRuleSources(root)).toEqual({ sources: [], diagnostics: [] });
    } finally {
      await removeWorkspace(root);
    }
  });

  it("parses YAML lists, inline arrays and strings in paths frontmatter", () => {
    expect(
      parseRulePaths('---\npaths:\n  # comment\n  - "src/**"\n  - docs/**\n---\nbody'),
    ).toEqual({ kind: "paths", paths: ["src/**", "docs/**"] });
    expect(parseRulePaths("---\r\npaths: [\"src/**\", 'docs/**'] # note\r\n---\r\nbody")).toEqual({
      kind: "paths",
      paths: ["src/**", "docs/**"],
    });
    expect(parseRulePaths("---\npaths: src/**\n---\nbody")).toEqual({
      kind: "paths",
      paths: ["src/**"],
    });
    expect(parseRulePaths("no frontmatter")).toEqual({ kind: "absent" });
    expect(parseRulePaths("---\ntitle: notes\n---\nbody")).toEqual({ kind: "absent" });
    expect(parseRulePaths("---\npaths:\n---\nbody")).toEqual({
      kind: "invalid",
      detail: "empty paths list",
    });
    expect(stripRuleFrontmatter('---\npaths: ["src/**"]\n---\nRule body')).toBe("Rule body");
  });
});

describe("rule delivery reset and concurrent noteRead (S3)", () => {
  it("delivers one rule once even when concurrent tool_results match it", async () => {
    const reader = new MapReader();
    reader.files.set("/ws/rules/src.md", "prefer the helper");
    const binding = makeBinding(reader);
    await Promise.all([
      binding.noteRead("/ws/src/a.ts"),
      binding.noteRead("/ws/src/b.ts"),
      binding.noteRead("/ws/src/a.ts"),
    ]);
    const delivered = binding.onContext({
      messages: [{ role: "user", content: "question" }],
    });
    const content = String(delivered?.messages[0]?.content ?? "");
    expect(content.match(/<rule id="src-rule">/gu) ?? []).toHaveLength(1);
    expect(reader.reads).toEqual(["/ws/rules/src.md"]);
  });

  it("holds single delivery under arbitrary concurrent read counts", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 8 }), async (count) => {
        const reader = new MapReader();
        reader.files.set("/ws/rules/src.md", "prefer the helper");
        const binding = makeBinding(reader);
        await Promise.all(
          Array.from({ length: count }, (_, index) => binding.noteRead(`/ws/src/file-${index}.ts`)),
        );
        const delivered = binding.onContext({
          messages: [{ role: "user", content: "question" }],
        });
        expect(
          String(delivered?.messages[0]?.content ?? "").match(/<path_gated_rules>/gu) ?? [],
        ).toHaveLength(1);
      }),
      { numRuns: 30 },
    );
  });

  it("restores deliveredRuleIds and pendingSources after reset", async () => {
    const reader = new MapReader();
    reader.files.set("/ws/rules/src.md", "prefer the helper");
    const binding = makeBinding(reader);
    await binding.noteRead("/ws/src/app.ts");
    expect(
      binding.onContext({ messages: [{ role: "user", content: "first" }] })?.messages[0]?.content,
    ).toContain("<path_gated_rules>");
    await binding.noteRead("/ws/src/app.ts");
    expect(binding.onContext({ messages: [{ role: "user", content: "second" }] })).toBeUndefined();
    binding.reset();
    await binding.noteRead("/ws/src/app.ts");
    expect(
      binding.onContext({ messages: [{ role: "user", content: "third" }] })?.messages[0]?.content,
    ).toContain("<path_gated_rules>");
  });

  it("does not mutate rule state when no message can carry the reminder", async () => {
    const reader = new MapReader();
    reader.files.set("/ws/rules/src.md", "prefer the helper");
    const binding = makeBinding(reader);
    await binding.noteRead("/ws/src/app.ts");
    const assistantOnly = [{ role: "assistant", content: "done" }];
    expect(binding.onContext({ messages: assistantOnly })).toBeUndefined();
    const delivered = binding.onContext({
      messages: [...assistantOnly, { role: "user", content: "continue" }],
    });
    expect(delivered?.messages[1]?.content).toContain("<path_gated_rules>");
  });
});

describe("S3 reset property", () => {
  it("re-delivers the rule exactly once per reset cycle", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (cycles) => {
        const reader = new MapReader();
        reader.files.set("/ws/rules/src.md", "prefer the helper");
        const binding = makeBinding(reader);
        for (let cycle = 0; cycle < cycles; cycle += 1) {
          await binding.noteRead("/ws/src/app.ts");
          const delivered = binding.onContext({
            messages: [{ role: "user", content: `cycle ${cycle}` }],
          });
          const content = String(delivered?.messages[0]?.content ?? "");
          expect(content.match(/<rule id="src-rule">/gu) ?? []).toHaveLength(1);
          expect(
            binding.onContext({ messages: [{ role: "user", content: "same cycle" }] }),
          ).toBeUndefined();
          binding.reset();
        }
      }),
      { numRuns: 16 },
    );
  });
});
