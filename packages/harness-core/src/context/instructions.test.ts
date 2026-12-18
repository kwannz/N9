// 职责：I6 属性测试与边界用例：@path 出界、软链接、4 跳深度、循环引用、路径门控懒加载。
// 边界：虚拟 FS 覆盖任意布局；真实临时目录只用来证明 Node realpath 对软链接的处置。
// 不变量：任何被读取文件的实际路径都在工作区根或用户指令根内；未命中的规则文件不被读取。

// oxlint-disable effecttsgo/node-builtin-import -- 真实临时目录与软链接是 I6 边界证明的一部分。
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { globalInstructionFiles } from "./globalInstructions.ts";
import {
  type InstructionEntry,
  type InstructionReader,
  type PathGatedRuleSource,
  isAbsolutePath,
  isPathInside,
  loadActivePathRules,
  loadInstructionTree,
  matchesPathPattern,
  normalizePath,
  parseAtPaths,
  renderInstructionSections,
  renderPathRulesReminder,
} from "./instructions.ts";

class VirtualReader implements InstructionReader {
  readonly files = new Map<string, string>();
  readonly links = new Map<string, string>();
  readonly reads: string[] = [];

  async readFile(absolutePath: string): Promise<string> {
    this.reads.push(absolutePath);
    const content = this.files.get(absolutePath);
    if (content === undefined) throw new Error(`missing ${absolutePath}`);
    return content;
  }

  async realPath(absolutePath: string): Promise<string> {
    return this.links.get(absolutePath) ?? absolutePath;
  }
}

const ALLOWED_ROOTS = ["/ws", "/user"] as const;

describe("I6 instruction path containment", () => {
  it("rejects out-of-bounds, symlinked, and missing @path imports", async () => {
    const reader = new VirtualReader();
    reader.files.set(
      "/ws/AGENTS.md",
      ["root", "@../outside/secret.md", "@link-out", "@missing.md", "@dir/inner.md"].join("\n"),
    );
    reader.files.set("/ws/dir/inner.md", "inner");
    reader.files.set("/outside/secret.md", "secret");
    reader.links.set("/ws/link-out", "/outside/secret.md");

    const loaded = await loadInstructionTree(reader, { workspaceRoot: "/ws" }, ["/ws/AGENTS.md"]);

    expect(loaded.sections.map((section) => section.realPath)).toEqual([
      "/ws/AGENTS.md",
      "/ws/dir/inner.md",
    ]);
    expect(loaded.diagnostics.map((diagnostic) => diagnostic.code).sort()).toEqual([
      "missing",
      "outside-root",
      "outside-root",
    ]);
    expect(reader.reads).not.toContain("/outside/secret.md");
    expect(
      reader.reads.every((read) => ALLOWED_ROOTS.some((root) => isPathInside(root, read))),
    ).toBe(true);
  });

  it("loads four hops of @path and stops the fifth", async () => {
    const reader = new VirtualReader();
    reader.files.set("/ws/entry.md", "@hop1.md");
    reader.files.set("/ws/hop1.md", "@hop2.md");
    reader.files.set("/ws/hop2.md", "@hop3.md");
    reader.files.set("/ws/hop3.md", "@hop4.md");
    reader.files.set("/ws/hop4.md", "@hop5.md");
    reader.files.set("/ws/hop5.md", "too far");

    const loaded = await loadInstructionTree(reader, { workspaceRoot: "/ws" }, ["/ws/entry.md"]);

    expect(loaded.sections.map((section) => section.realPath)).toEqual([
      "/ws/entry.md",
      "/ws/hop1.md",
      "/ws/hop2.md",
      "/ws/hop3.md",
      "/ws/hop4.md",
    ]);
    expect(loaded.sections.map((section) => section.depth)).toEqual([0, 1, 2, 3, 4]);
    expect(loaded.diagnostics).toEqual([{ path: "/ws/hop5.md", code: "depth-exceeded" }]);
    expect(reader.reads).not.toContain("/ws/hop5.md");
  });

  it("visits a circular import once and reports the cycle", async () => {
    const reader = new VirtualReader();
    reader.files.set("/ws/a.md", "a @b.md");
    reader.files.set("/ws/b.md", "b @a.md");

    const loaded = await loadInstructionTree(reader, { workspaceRoot: "/ws" }, ["/ws/a.md"]);

    expect(loaded.sections.map((section) => section.realPath)).toEqual(["/ws/a.md", "/ws/b.md"]);
    expect(loaded.diagnostics).toEqual([{ path: "/ws/a.md", code: "cycle", detail: "/ws/a.md" }]);
    expect(reader.reads.filter((read) => read === "/ws/a.md")).toHaveLength(1);
  });

  it("allows absolute imports only inside the workspace or user instruction roots", async () => {
    const reader = new VirtualReader();
    reader.files.set("/ws/AGENTS.md", "@../user/prefs.md @/outside/secret.md");
    reader.files.set("/user/prefs.md", "user prefs");
    reader.files.set("/outside/secret.md", "secret");

    const loaded = await loadInstructionTree(
      reader,
      { workspaceRoot: "/ws", userInstructionRoots: ["/user"] },
      ["/ws/AGENTS.md"],
    );

    expect(loaded.sections.map((section) => section.realPath)).toEqual([
      "/ws/AGENTS.md",
      "/user/prefs.md",
    ]);
    expect(loaded.diagnostics).toEqual([
      { path: "/outside/secret.md", code: "outside-root", detail: "/outside/secret.md" },
    ]);
  });

  it("reads a missing @path only once", async () => {
    const reader = new VirtualReader();
    // 两种写法指向同一个真实路径：去重按真实路径而不是按提及文本。
    reader.files.set("/ws/a.md", "@generated/missing.md @./generated/missing.md");

    const loaded = await loadInstructionTree(reader, { workspaceRoot: "/ws" }, ["/ws/a.md"]);

    expect(loaded.sections.map((section) => section.realPath)).toEqual(["/ws/a.md"]);
    expect(reader.reads).toEqual(["/ws/a.md", "/ws/generated/missing.md"]);
    expect(loaded.diagnostics).toHaveLength(1);
    expect(loaded.diagnostics[0]).toMatchObject({ code: "missing" });
  });

  it("holds I6 for every generated layout", async () => {
    const candidates = [
      "/ws/a.md",
      "/ws/dir/b.md",
      "/ws/deep/nested/c.md",
      "/user/u.md",
      "/outside/secret.md",
      "/ws/link-out",
      "/ws/link-in",
    ] as const;
    const candidateArb = fc.constantFrom(...candidates);

    await fc.assert(
      fc.asyncProperty(
        candidateArb,
        fc.array(
          fc.record({ path: candidateArb, mentions: fc.array(candidateArb, { maxLength: 3 }) }),
          { maxLength: candidates.length },
        ),
        async (entry, layout) => {
          const reader = new VirtualReader();
          reader.links.set("/ws/link-out", "/outside/secret.md");
          reader.links.set("/ws/link-in", "/ws/dir/b.md");
          for (const file of layout) {
            if (file.path === "/ws/link-out" || file.path === "/ws/link-in") continue;
            const mentions = file.mentions.map(
              (target) => `@${target.startsWith("/ws/") ? target.slice(4) : target}`,
            );
            reader.files.set(file.path, [`file ${file.path}`, ...mentions].join("\n"));
          }

          const roots = { workspaceRoot: "/ws", userInstructionRoots: ["/user"] };
          const first = await loadInstructionTree(reader, roots, [entry]);
          const firstReads = [...reader.reads];
          reader.reads.length = 0;
          const second = await loadInstructionTree(reader, roots, [entry]);

          expect(second.sections).toEqual(first.sections);
          expect(second.diagnostics).toEqual(first.diagnostics);
          expect(reader.reads).toEqual(firstReads);
          for (const section of first.sections) {
            expect(ALLOWED_ROOTS.some((root) => isPathInside(root, section.realPath))).toBe(true);
          }
          for (const read of firstReads) {
            expect(ALLOWED_ROOTS.some((root) => isPathInside(root, read))).toBe(true);
          }
          expect(new Set(firstReads).size).toBe(firstReads.length);
        },
      ),
      { numRuns: 64 },
    );
  });
});

describe("global instruction scope", () => {
  const roots = { workspaceRoot: "/ws" };

  it("trusts global imports outside the workspace, expands ~/, and labels each section", async () => {
    const reader = new VirtualReader();
    reader.files.set(
      "/home/.claude/CLAUDE.md",
      "global\n@prefs.md @~/notes/style.md @/ws/x.md @/ws/link.md",
    );
    // A repo-controlled symlink: global trust must not follow it out of the workspace.
    reader.links.set("/ws/link.md", "/outside/other.md");
    reader.files.set("/outside/other.md", "other");
    reader.files.set("/home/.claude/prefs.md", "prefs");
    reader.files.set("/home/notes/style.md", "style");
    reader.files.set("/ws/x.md", "x @/outside/secret.md");
    reader.files.set("/outside/secret.md", "secret");

    const loaded = await loadInstructionTree(
      reader,
      roots,
      [{ path: "/home/.claude/CLAUDE.md", scope: "global" }],
      { homeDir: "/home" },
    );

    expect(loaded.sections.map(({ realPath, scope }) => [realPath, scope])).toEqual([
      ["/home/.claude/CLAUDE.md", "global"],
      ["/home/.claude/prefs.md", "global"],
      ["/home/notes/style.md", "global"],
      ["/ws/x.md", "project"],
    ]);
    // 全局链进入工作区后恢复项目规则：仓库文件不能借全局入口读取工作区外文件。
    expect(loaded.diagnostics).toEqual([
      { path: "/outside/secret.md", code: "outside-root", detail: "/outside/secret.md" },
      { path: "/ws/link.md", code: "outside-root", detail: "/outside/other.md" },
    ]);
    const rendered = renderInstructionSections(loaded.sections);
    expect(rendered).toContain('<instructions path="/home/.claude/CLAUDE.md" scope="global">');
    expect(rendered).toContain('<instructions path="/ws/x.md" scope="project">');
  });

  it("∀ mixed global/project layouts: each real file once, project subtrees stay in the root", async () => {
    const files = [
      "/home/.codex/AGENTS.md",
      "/home/.claude/CLAUDE.md",
      "/home/shared.md",
      "/ws/AGENTS.md",
      "/ws/CLAUDE.md",
      "/ws/dir/b.md",
      "/outside/secret.md",
    ] as const;
    const linkable = ["/home/.claude/CLAUDE.md", "/ws/CLAUDE.md"] as const;
    const file = fc.constantFrom(...files);
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ path: file, mentions: fc.array(file, { maxLength: 3 }) }), {
          maxLength: files.length,
        }),
        fc.subarray([...linkable]),
        fc.boolean(),
        fc.subarray<InstructionEntry>([
          { path: "/home/.codex/AGENTS.md", scope: "global" },
          { path: "/home/.claude/CLAUDE.md", scope: "global" },
          { path: "/ws/AGENTS.md", scope: "project" },
          { path: "/ws/CLAUDE.md", scope: "project" },
        ]),
        async (layout, linked, repoLinkEscapes, entries) => {
          const reader = new VirtualReader();
          for (const link of linked) reader.links.set(link, "/ws/AGENTS.md");
          // A repo-controlled symlink pointing outside the workspace.
          if (repoLinkEscapes) reader.links.set("/ws/dir/b.md", "/outside/secret.md");
          for (const { path, mentions } of layout) {
            reader.files.set(path, [`file ${path}`, ...mentions.map((m) => `@${m}`)].join("\n"));
          }
          const loaded = await loadInstructionTree(reader, roots, entries, { homeDir: "/home" });
          const realPaths = loaded.sections.map((section) => section.realPath);
          expect(new Set(realPaths).size).toBe(realPaths.length);
          // 每个存在的入口都出现；未被更早文件引用的入口按入口顺序作为顶层段出现。
          const entryReals = [
            ...new Set(
              entries
                .map((entry) => reader.links.get(entry.path) ?? entry.path)
                .filter((real) => reader.files.has(real)),
            ),
          ];
          expect(entryReals.every((real) => realPaths.includes(real))).toBe(true);
          const topLevel = loaded.sections.filter((s) => s.depth === 0).map((s) => s.realPath);
          expect(topLevel).toEqual(entryReals.filter((real) => topLevel.includes(real)));
          for (const section of loaded.sections) {
            if (section.scope === "project")
              expect(isPathInside("/ws", section.realPath)).toBe(true);
            // Global trust never reaches through a workspace path, symlinked or not.
            if (section.scope === "global") {
              expect(isPathInside("/ws", section.path)).toBe(false);
              expect(isPathInside("/ws", section.realPath)).toBe(false);
            }
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});

describe("globalInstructionFiles", () => {
  it("∀ env: config-dir overrides win when non-blank, else fall back under home", () => {
    const dir = fc.constantFrom("/opt/codex", "/cfg/claude", "C:\\Users\\me\\cfg", "");
    fc.assert(
      fc.property(fc.option(dir), fc.option(dir), (codexHome, claudeDir) => {
        const env = {
          ...(codexHome === null ? {} : { CODEX_HOME: codexHome }),
          ...(claudeDir === null ? {} : { CLAUDE_CONFIG_DIR: claudeDir }),
        };
        const files = globalInstructionFiles(env, "/home/me");
        const codexBase = codexHome === null || codexHome === "" ? "/home/me/.codex" : codexHome;
        const claudeBase = claudeDir === null || claudeDir === "" ? "/home/me/.claude" : claudeDir;
        expect(files.agents).toBe(normalizePath(`${codexBase}/AGENTS.md`));
        expect(files.claude).toBe(normalizePath(`${claudeBase}/CLAUDE.md`));
      }),
    );
  });
});

describe("path-gated rules", () => {
  const source: PathGatedRuleSource = {
    id: "src-rules",
    paths: ["src/**"],
    file: "/ws/rules/src.md",
  };

  it("does not read a rule file before a matching file was read", async () => {
    const reader = new VirtualReader();
    reader.files.set("/ws/rules/src.md", "always use the helper");

    const dormant = await loadActivePathRules(reader, { workspaceRoot: "/ws" }, [source], []);
    expect(dormant.active).toEqual([]);
    expect(reader.reads).toEqual([]);

    const unrelated = await loadActivePathRules(
      reader,
      { workspaceRoot: "/ws" },
      [source],
      ["/ws/docs/readme.md"],
    );
    expect(unrelated.active).toEqual([]);
    expect(reader.reads).toEqual([]);
  });

  it("activates and reads the rule after a matching read", async () => {
    const reader = new VirtualReader();
    reader.files.set("/ws/rules/src.md", "always use the helper");

    const active = await loadActivePathRules(
      reader,
      { workspaceRoot: "/ws" },
      [source],
      ["/ws/src/app.ts"],
    );
    expect(active.active).toEqual([
      {
        id: "src-rules",
        file: "/ws/rules/src.md",
        realFile: "/ws/rules/src.md",
        body: "always use the helper",
      },
    ]);
    expect(reader.reads).toEqual(["/ws/rules/src.md"]);
  });

  it("ignores reads that escape through a symlink", async () => {
    const reader = new VirtualReader();
    reader.links.set("/ws/link-out", "/outside/secret.md");
    reader.files.set("/ws/rules/all.md", "rule");
    const all: PathGatedRuleSource = { id: "all", paths: ["**"], file: "/ws/rules/all.md" };

    const loaded = await loadActivePathRules(
      reader,
      { workspaceRoot: "/ws" },
      [all],
      ["/ws/link-out"],
    );
    expect(loaded.active).toEqual([]);
    expect(reader.reads).toEqual([]);
  });

  it("refuses to read a rule file outside the allowed roots", async () => {
    const reader = new VirtualReader();
    reader.links.set("/ws/rules/link.md", "/outside/secret.md");
    reader.files.set("/outside/secret.md", "secret");
    const linked: PathGatedRuleSource = { id: "linked", paths: ["**"], file: "/ws/rules/link.md" };

    const loaded = await loadActivePathRules(
      reader,
      { workspaceRoot: "/ws" },
      [linked],
      ["/ws/src/app.ts"],
    );
    expect(loaded.active).toEqual([]);
    expect(loaded.diagnostics).toEqual([
      { path: "/ws/rules/link.md", code: "outside-root", detail: "/outside/secret.md" },
    ]);
    expect(reader.reads).toEqual([]);
  });
});

describe("path-gated rules over arbitrary layouts", () => {
  const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,6}$/u);
  const rulePattern = fc.constantFrom("src/**", "docs/*.md", "**/*.ts");
  const sourceArb = fc
    .record({
      id: fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/u),
      paths: fc.array(rulePattern, { minLength: 1, maxLength: 2 }),
    })
    // 同一 id 共用同一规则文件，缓存复用与顺序都按文件走。
    .map((source) => ({ ...source, file: `/ws/rules/${source.id}.md` }));

  /** 由 pattern 反推出一个必然命中的已读路径；匹配语义由 matchesPathPattern 独立验证过。 */
  const matchingPath = (pattern: string, suffix: string): string => {
    if (pattern === "src/**") return `/ws/src/${suffix}`;
    if (pattern === "docs/*.md") return `/ws/docs/${suffix}.md`;
    return `/ws/${suffix}.ts`;
  };

  it("activates exactly the rules whose globs match a read path, and reads only those files", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(sourceArb, { maxLength: 4 }), segment, async (sources, suffix) => {
        const reader = new VirtualReader();
        for (const source of sources) reader.files.set(source.file, `rule for ${source.id}`);
        const readPaths = sources.map((source) => matchingPath(source.paths[0]!, suffix));

        const loaded = await loadActivePathRules(
          reader,
          { workspaceRoot: "/ws" },
          sources,
          readPaths,
        );

        expect(loaded.diagnostics).toEqual([]);
        expect(loaded.active.map((rule) => rule.id)).toEqual(sources.map((source) => source.id));
        for (const [index, rule] of loaded.active.entries()) {
          expect(rule.body).toBe(`rule for ${sources[index]!.id}`);
          expect(rule.realFile).toBe(sources[index]!.file);
        }
        const uniqueFiles = [...new Set(sources.map((source) => source.file))];
        expect(reader.reads).toEqual(uniqueFiles);
      }),
      { numRuns: 40 },
    );
  });

  it("never reads a rule file when no read path matches", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(sourceArb, { maxLength: 4 }), segment, async (sources, suffix) => {
        const reader = new VirtualReader();
        for (const source of sources) reader.files.set(source.file, `rule for ${source.id}`);

        const loaded = await loadActivePathRules(reader, { workspaceRoot: "/ws" }, sources, [
          `/ws/other/${suffix}`,
        ]);

        expect(loaded.active).toEqual([]);
        expect(reader.reads).toEqual([]);
        expect(loaded.diagnostics).toEqual([]);
      }),
      { numRuns: 40 },
    );
  });

  it("gives the same activation for the same layout, whatever the rule order", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(sourceArb, { maxLength: 4 }), segment, async (sources, suffix) => {
        const reader = new VirtualReader();
        for (const source of sources) reader.files.set(source.file, `rule for ${source.id}`);
        const readPaths = sources.map((source) => matchingPath(source.paths[0]!, suffix));

        const first = await loadActivePathRules(
          reader,
          { workspaceRoot: "/ws" },
          sources,
          readPaths,
        );
        const firstReads = [...reader.reads];
        reader.reads.length = 0;
        const second = await loadActivePathRules(
          reader,
          { workspaceRoot: "/ws" },
          sources,
          readPaths,
        );

        expect(second).toEqual(first);
        expect(reader.reads).toEqual(firstReads);
      }),
      { numRuns: 40 },
    );
  });

  it("refuses a rule file that resolves outside the allowed roots", async () => {
    await fc.assert(
      fc.asyncProperty(segment, async (suffix) => {
        const reader = new VirtualReader();
        reader.links.set("/ws/rules/link.md", "/outside/secret.md");
        reader.files.set("/outside/secret.md", "secret");
        const linked: PathGatedRuleSource = {
          id: "linked",
          paths: ["**"],
          file: "/ws/rules/link.md",
        };

        const loaded = await loadActivePathRules(
          reader,
          { workspaceRoot: "/ws" },
          [linked],
          [`/ws/src/${suffix}`],
        );

        expect(loaded.active).toEqual([]);
        expect(loaded.diagnostics).toEqual([
          { path: "/ws/rules/link.md", code: "outside-root", detail: "/outside/secret.md" },
        ]);
        expect(reader.reads).toEqual([]);
      }),
      { numRuns: 20 },
    );
  });
});

describe("path helpers", () => {
  it("matches globs segment by segment", () => {
    expect(matchesPathPattern("src/**", "src/app.ts")).toBe(true);
    expect(matchesPathPattern("src/**", "src/deep/app.ts")).toBe(true);
    expect(matchesPathPattern("src/*.ts", "src/deep/app.ts")).toBe(false);
    expect(matchesPathPattern("**/*.md", "docs/a/b.md")).toBe(true);
    expect(matchesPathPattern("**/*.md", "README.md")).toBe(true);
    expect(matchesPathPattern("src/?.ts", "src/a.ts")).toBe(true);
    expect(matchesPathPattern("src/?.ts", "src/ab.ts")).toBe(false);
    expect(matchesPathPattern("src/**", "src-other/app.ts")).toBe(false);
  });

  it("parses @path mentions without emails or URLs", () => {
    expect(parseAtPaths("Read @docs/a.md and @docs/a.md, then @/abs/b.md")).toEqual([
      "docs/a.md",
      "/abs/b.md",
    ]);
    expect(parseAtPaths("mail me at dev@example.com and see https://example.com")).toEqual([]);
  });
});

describe("real filesystem symlink policy", () => {
  let base: string;
  let reader: InstructionReader;
  const reads: string[] = [];

  beforeAll(async () => {
    base = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-context-i6-"));
    await NodeFSP.mkdir(NodePath.join(base, "ws", "rules"), { recursive: true });
    await NodeFSP.mkdir(NodePath.join(base, "outside"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(base, "ws", "AGENTS.md"), "root\n@rules/linked.md\n");
    await NodeFSP.writeFile(NodePath.join(base, "outside", "secret.md"), "secret");
    await NodeFSP.symlink(
      NodePath.join(base, "outside", "secret.md"),
      NodePath.join(base, "ws", "rules", "linked.md"),
    );
    reader = {
      readFile: async (absolutePath) => {
        reads.push(absolutePath);
        return NodeFSP.readFile(absolutePath, "utf8");
      },
      realPath: async (absolutePath) => NodeFSP.realpath(absolutePath),
    };
  });

  afterAll(async () => {
    await NodeFSP.rm(base, { recursive: true, force: true });
  });

  it("resolves the symlink and refuses the outside target", async () => {
    const loaded = await loadInstructionTree(reader, { workspaceRoot: NodePath.join(base, "ws") }, [
      NodePath.join(base, "ws", "AGENTS.md"),
    ]);
    expect(loaded.sections.map((section) => section.content)).toEqual(["root\n@rules/linked.md\n"]);
    expect(loaded.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["outside-root"]);
    expect(reads.some((read) => read.endsWith("secret.md"))).toBe(false);
  });
});

describe("Windows path compatibility", () => {
  it("keeps UNC roots, drive anchors and case-insensitive containment", () => {
    expect(normalizePath("\\\\server\\share\\dir\\file.md")).toBe("//server/share/dir/file.md");
    expect(isPathInside("\\\\Server\\Share", "//server/share/src/a.ts")).toBe(true);
    expect(isPathInside("//server/share", "//server/share2/a.ts")).toBe(false);
    expect(isPathInside("C:\\Repo", "c:\\repo\\src\\app.ts")).toBe(true);
    expect(isPathInside("C:\\Repo", "C:\\Repo-other\\app.ts")).toBe(false);
    expect(isAbsolutePath("C:/repo/a.ts")).toBe(true);
    expect(isAbsolutePath("C:foo")).toBe(false);
    expect(isAbsolutePath("C:")).toBe(false);
  });

  it("matches globs case-insensitively and activates Windows rules with backslash reads", async () => {
    expect(matchesPathPattern("SRC/**", "src/app.ts")).toBe(true);
    const reader = new VirtualReader();
    reader.files.set("C:/WS/.claude/rules/src.md", "use helper");
    const loaded = await loadActivePathRules(
      reader,
      { workspaceRoot: "C:\\WS" },
      [{ id: "src", paths: ["SRC/**"], file: "C:\\WS\\.claude\\rules\\src.md" }],
      ["c:\\ws\\SRC\\app.ts"],
    );
    expect(loaded.active.map((rule) => rule.id)).toEqual(["src"]);
    expect(loaded.diagnostics).toEqual([]);
  });

  it("holds containment invariants over generated drive/UNC/POSIX roots", () => {
    const segment = fc.stringMatching(/^[A-Za-z0-9_-]{1,8}$/u);
    const rootArb = fc.oneof(
      {
        weight: 4,
        arbitrary: fc
          .tuple(fc.constantFrom("C:", "c:", "D:"), segment, segment)
          .map(([drive, a, b]) => `${drive}\\${a}\\${b}`),
      },
      { weight: 3, arbitrary: fc.tuple(segment, segment).map(([a, b]) => `\\\\${a}\\${b}`) },
      { weight: 3, arbitrary: fc.tuple(segment, segment).map(([a, b]) => `/${a}/${b}`) },
    );
    fc.assert(
      fc.property(
        rootArb,
        segment,
        fc.oneof(fc.constant(true), fc.constant(false)),
        (root, leaf, upper) => {
          const normalized = normalizePath(root);
          const windowsStyle = /^(?:[A-Za-z]:\/|\/\/)/u.test(normalized);
          const child = `${normalized}/${upper ? leaf.toUpperCase() : leaf.toLowerCase()}`;
          expect(isPathInside(root, root)).toBe(true);
          expect(isPathInside(root, child)).toBe(true);
          expect(isPathInside(root, `${normalized}-other/${leaf}`)).toBe(false);
          if (windowsStyle) {
            expect(isPathInside(root.toLowerCase(), child.toUpperCase())).toBe(true);
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});

describe("closing tag neutralization", () => {
  it("escapes case and whitespace variants of closing tags in instructions and rules", () => {
    const instruction = renderInstructionSections([
      {
        path: "AGENTS.md",
        realPath: "/ws/AGENTS.md",
        content: "prefix </Instructions> middle </instructions > suffix </INSTRUCTIONS\n>",
        depth: 0,
      },
    ]);
    expect(instruction.match(/<\/\s*instructions\s*>/giu)).toHaveLength(1);
    expect(instruction).toContain("&lt;/Instructions&gt;");
    expect(instruction).toContain("&lt;/instructions &gt;");
    expect(instruction).toContain("&lt;/INSTRUCTIONS\n&gt;");

    const rules = renderPathRulesReminder([
      {
        id: "rule-1",
        file: "/ws/rules/r.md",
        realFile: "/ws/rules/r.md",
        body: "keep </Rule> and </path_gated_rules\t> inert",
      },
    ]);
    expect(rules.match(/<\/\s*rule\s*>/giu)).toHaveLength(1);
    expect(rules.match(/<\/\s*path_gated_rules\s*>/giu)).toHaveLength(1);
    expect(rules).toContain("&lt;/Rule&gt;");
    expect(rules).toContain("&lt;/path_gated_rules\t&gt;");
  });

  it("∀ case and whitespace closing variants: body text cannot close the wrapper tag", () => {
    const spaces = fc.array(fc.constantFrom(" ", "\t", "\n"), { maxLength: 4 });
    const variant = fc
      .tuple(fc.boolean(), spaces, spaces, fc.constantFrom("rule", "path_gated_rules"))
      .map(([upper, before, after, tag]) => {
        const spelled = upper ? tag.toUpperCase() : tag;
        return { tag, closing: `</${before.join("")}${spelled}${after.join("")}>` };
      });
    const variants = fc.sample(variant, { numRuns: 250, seed: 0x2cf4_7b91 });
    for (const { closing } of variants) {
      const rules = renderPathRulesReminder([
        {
          id: "rule",
          file: "/ws/rules/r.md",
          realFile: "/ws/rules/r.md",
          body: `before ${closing} after`,
        },
      ]);
      const ruleBody = rules.split('<rule id="rule">\n')[1]?.split("\n</rule>")[0] ?? "";
      expect(ruleBody).not.toContain(closing);
      expect(rules.match(/<\/\s*rule\s*>/giu)).toHaveLength(1);
      expect(rules.match(/<\/\s*path_gated_rules\s*>/giu)).toHaveLength(1);
      const instruction = renderInstructionSections([
        {
          path: "AGENTS.md",
          realPath: "/ws/AGENTS.md",
          content: `before ${closing} after`,
          depth: 0,
        },
      ]);
      expect(instruction.match(/<\/\s*instructions\s*>/giu)).toHaveLength(1);
    }
    const instructionVariants = fc.sample(
      fc.tuple(fc.boolean(), spaces, spaces).map(([upper, before, after]) => {
        const spelled = upper ? "INSTRUCTIONS" : "InStRuCtIoNs";
        return `</${before.join("")}${spelled}${after.join("")}>`;
      }),
      { numRuns: 250, seed: 0x65ad_1c32 },
    );
    for (const closing of instructionVariants) {
      const instruction = renderInstructionSections([
        {
          path: "AGENTS.md",
          realPath: "/ws/AGENTS.md",
          content: `before ${closing} after`,
          depth: 0,
        },
      ]);
      const body =
        instruction.split('<instructions path="AGENTS.md">\n')[1]?.split("\n</instructions>")[0] ??
        "";
      expect(body).not.toContain(closing);
      expect(instruction.match(/<\/\s*instructions\s*>/giu)).toHaveLength(1);
    }
  });
});
