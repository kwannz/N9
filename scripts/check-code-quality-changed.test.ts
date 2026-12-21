// oxlint-disable effecttsgo/node-builtin-import -- Builds temp git repositories and config fixtures synchronously to test incremental code quality checks.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

import {
  deriveQualityConfig,
  evaluateChangedCodeQuality,
  extractExactMovedBlockExemptions,
  isBinaryUnifiedDiff,
  matchesIgnorePatterns,
  parseUnifiedDiffHunks,
  type DiffHunk,
} from "./check-code-quality-changed.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");

const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "n9-code-quality-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));

const gitEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "core.excludesFile",
  GIT_CONFIG_VALUE_0: emptyConfig,
  GIT_CONFIG_KEY_1: "user.name",
  GIT_CONFIG_VALUE_1: "Fixture",
  GIT_CONFIG_KEY_2: "user.email",
  GIT_CONFIG_VALUE_2: "fixture@example.invalid",
};

describe("check:code-quality:changed", () => {
  // CC-07: dynamically derives plugins, ignorePatterns, and suppression rules from real vite.config.ts.
  it("derives active plugins, ignore patterns, and suppression directives from the real repository config", () => {
    const config = deriveQualityConfig(REPO_ROOT);

    expect(config.configSources).toContain("vite.config.ts");
    expect(config.activePlugins).toContain("eslint");
    expect(config.activePlugins).toContain("oxc");
    expect(config.activePlugins).toContain("react");
    expect(config.activePlugins).toContain("unicorn");
    expect(config.activePlugins).toContain("typescript");
    expect(config.activePlugins).toContain("effecttsgo");
    expect(config.activePlugins).toContain("n9code");
    expect(config.activePlugins).toContain("shadcn");
    expect(config.requireSuppressionReason).toBe(true);
    expect(config.typeCheckEnabled).toBe(true);
    expect(config.bannedDirectives).toContain("@effect-diagnostics");
    expect(config.bannedDirectives).toContain("@ts-ignore");
    expect(config.bannedDirectives).toContain("@ts-nocheck");
    expect(config.lintIgnorePatterns).toContain("**/*.generated.ts");
    expect(matchesIgnorePatterns("packages/foo/bar.generated.ts", config.lintIgnorePatterns)).toBe(
      true,
    );
    expect(matchesIgnorePatterns("packages/foo/bar.ts", config.lintIgnorePatterns)).toBe(false);
  });

  // CC-07: changes to vite.config.ts dynamically alter allowed plugins and ignorePatterns.
  it("reflects custom lint plugins and ignore patterns derived from a fixture vite.config.ts", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-cc07-config-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(temp, "vite.config.ts"),
        `export default {
          lint: {
            ignorePatterns: ["generated-custom/**"],
            plugins: ["eslint", "customlint"],
            rules: {
              "n9code/require-suppression-reason": "error",
            },
            options: { typeCheck: true },
          },
        };`,
      );
      const config = deriveQualityConfig(temp);
      expect(config.activePlugins).toContain("customlint");
      expect(config.activePlugins).not.toContain("effecttsgo");
      expect(config.lintIgnorePatterns).toEqual(["generated-custom/**"]);

      const hunks = new Map<string, Array<DiffHunk>>([
        [
          "src/ok.ts",
          [
            {
              deletedLines: [],
              addedLines: [
                { line: 1, text: "// oxlint-disable-next-line customlint/some-rule -- justified" },
                { line: 2, text: "export const ok = 1;" },
              ],
            },
          ],
        ],
        [
          "src/bad-plugin.ts",
          [
            {
              deletedLines: [],
              addedLines: [
                { line: 1, text: "// oxlint-disable-next-line staleplugin/some-rule -- nope" },
                { line: 2, text: "export const bad = 1;" },
              ],
            },
          ],
        ],
        [
          "generated-custom/ignored.ts",
          [
            {
              deletedLines: [],
              addedLines: [{ line: 1, text: "// @ts-ignore" }],
            },
          ],
        ],
      ]);
      const contents = new Map<string, string>([
        [
          "src/ok.ts",
          "// oxlint-disable-next-line customlint/some-rule -- justified\nexport const ok = 1;\n",
        ],
        [
          "src/bad-plugin.ts",
          "// oxlint-disable-next-line staleplugin/some-rule -- nope\nexport const bad = 1;\n",
        ],
        ["generated-custom/ignored.ts", "// @ts-ignore\n"],
      ]);

      const result = evaluateChangedCodeQuality({
        fileHunks: hunks,
        fileContents: contents,
        config,
      });
      expect(result.ok).toBe(false);
      expect(result.skippedIgnoredFiles).toEqual(["generated-custom/ignored.ts"]);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toMatchObject({
        file: "src/bad-plugin.ts",
        line: 1,
        rule: "unknown-lint-plugin",
      });
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // CC-06: exempts ONLY exact moved blocks (identical content & boundaries) and rejects 90% fuzzy cross-file matches.
  it("exempts exact moved blocks 1-to-1 and rejects 90% fuzzy cross-file exemptions (CC-06)", () => {
    const config = deriveQualityConfig(REPO_ROOT);

    const movedBlock = [
      "export function legacyHelper(x: unknown) {",
      "  const step1 = String(x);",
      "  const step2 = step1.trim();",
      "  const step3 = step2.toLowerCase();",
      "  const step4 = step3.slice(0, 10);",
      "  const step5 = step4.padEnd(10, '_');",
      "  const step6 = step5.replace(/a/g, 'b');",
      "  const step7 = step6.replace(/c/g, 'd');",
      "  // @ts-ignore",
      "  return step7;",
      "}",
    ];

    // 1. Exact cross-file move (100% identical block & boundaries) -> exempted.
    const exactHunks = new Map<string, Array<DiffHunk>>([
      ["src/old.ts", [{ deletedLines: movedBlock, addedLines: [] }]],
      [
        "src/new.ts",
        [
          {
            deletedLines: [],
            addedLines: movedBlock.map((text, idx) => ({ line: idx + 1, text })),
          },
        ],
      ],
    ]);
    const exactContents = new Map<string, string>([["src/new.ts", movedBlock.join("\n")]]);
    const exactResult = evaluateChangedCodeQuality({
      fileHunks: exactHunks,
      fileContents: exactContents,
      config,
    });
    expect(exactResult.ok).toBe(true);
    expect(exactResult.exactMovedBlockCount).toBe(1);

    // 2. 90%+ fuzzy cross-file copy: 10 of 11 lines identical, 1 line altered/added with a violation -> MUST NOT exempt!
    const fuzzyBlock = [
      ...movedBlock.slice(0, 8),
      "  // @ts-ignore",
      "  const extra = step7 as any;",
      "  return extra;",
      "}",
    ];
    const fuzzyHunks = new Map<string, Array<DiffHunk>>([
      ["src/old.ts", [{ deletedLines: movedBlock, addedLines: [] }]],
      [
        "src/fuzzy.ts",
        [
          {
            deletedLines: [],
            addedLines: fuzzyBlock.map((text, idx) => ({ line: idx + 1, text })),
          },
        ],
      ],
    ]);
    const fuzzyContents = new Map<string, string>([["src/fuzzy.ts", fuzzyBlock.join("\n")]]);
    const fuzzyResult = evaluateChangedCodeQuality({
      fileHunks: fuzzyHunks,
      fileContents: fuzzyContents,
      config,
    });
    expect(fuzzyResult.ok).toBe(false);
    expect(fuzzyResult.exactMovedBlockCount).toBe(0);
    expect(fuzzyResult.violations.map((v) => v.rule)).toEqual([
      "banned-suppression-directive",
      "explicit-any",
    ]);

    // 3. 1-to-1 multiset consumption: 1 deleted block cannot exempt 2 identical added copies.
    const duplicateHunks = new Map<string, Array<DiffHunk>>([
      ["src/old.ts", [{ deletedLines: movedBlock, addedLines: [] }]],
      [
        "src/copy1.ts",
        [
          {
            deletedLines: [],
            addedLines: movedBlock.map((text, idx) => ({ line: idx + 1, text })),
          },
        ],
      ],
      [
        "src/copy2.ts",
        [
          {
            deletedLines: [],
            addedLines: movedBlock.map((text, idx) => ({ line: idx + 1, text })),
          },
        ],
      ],
    ]);
    const { exactMovedBlockCount, exemptLinesByFile } =
      extractExactMovedBlockExemptions(duplicateHunks);
    expect(exactMovedBlockCount).toBe(1);
    expect(exemptLinesByFile.has("src/copy1.ts")).toBe(true);
    expect(exemptLinesByFile.has("src/copy2.ts")).toBe(false);
  });

  it("parses unified=0 diffs accurately and flags unreasoned/blanket/banned directives", () => {
    const diff = [
      "diff --git a/src/sample.ts b/src/sample.ts",
      "index 1111111..2222222 100644",
      "--- a/src/sample.ts",
      "+++ b/src/sample.ts",
      "@@ -1,0 +1,4 @@",
      "+// oxlint-disable-next-line eslint/no-unused-vars",
      "+// oxlint-disable",
      "+// @effect-diagnostics floatingEffect:off",
      "+export const x = 1;",
    ].join("\n");
    const hunks = parseUnifiedDiffHunks(diff);
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.addedLines.map((l) => l.line)).toEqual([1, 2, 3, 4]);

    const config = deriveQualityConfig(REPO_ROOT);
    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([["src/sample.ts", hunks]]),
      fileContents: new Map([
        [
          "src/sample.ts",
          [
            "// oxlint-disable-next-line eslint/no-unused-vars",
            "// oxlint-disable",
            "// @effect-diagnostics floatingEffect:off",
            "export const x = 1;",
          ].join("\n"),
        ],
      ]),
      config,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.rule)).toEqual([
      "unreasoned-suppression-directive",
      "blanket-suppression-directive",
      "unreasoned-suppression-directive",
      "banned-suppression-directive",
    ]);
  });

  it("ignores directive-like text inside string literals and regex patterns", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const lines = [
      'const sampleDirective = "// @ts-ignore";',
      "const anyRegex = /\\bas\\s+any\\b|:\\s*any\\b|<any>/u;",
      "export const pair = [sampleDirective, anyRegex];",
    ];
    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/literals.ts",
          [
            {
              deletedLines: [],
              addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/literals.ts", lines.join("\n")]]),
      config,
    });
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("runs end-to-end via CLI against a temp git repository with spaces and Unicode paths", () => {
    const temp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-cc06-cli-")),
    );
    try {
      const write = (rel: string, content: string) => {
        const abs = NodePath.join(temp, rel);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, content);
      };
      for (const file of [
        "scripts/check-code-quality-changed.ts",
        "scripts/check-changed-helpers.ts",
      ]) {
        write(file, NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8"));
      }
      write(
        "vite.config.ts",
        `export default { lint: { ignorePatterns: [], plugins: ["eslint", "typescript"], rules: { "n9code/require-suppression-reason": "error" }, options: { typeCheck: true } } };`,
      );
      write("package.json", JSON.stringify({ type: "module" }));
      const unicodeFile = "src/space 研究.ts";
      write(unicodeFile, "export const initial = 1;\n");
      for (const dep of ["effect", "@effect/platform-node"]) {
        const dest = NodePath.join(temp, "node_modules", dep);
        NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
        NodeFS.symlinkSync(
          NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", dep)),
          dest,
          "junction",
        );
      }

      const git = (...args: Array<string>) =>
        NodeChildProcess.execFileSync("git", args, { cwd: temp, stdio: "pipe", env: gitEnv });
      git("init");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=", "commit", "-m", "base");

      // Add a clean change -> exit 0.
      write(unicodeFile, "export const initial = 2;\n");
      const clean = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "HEAD"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(clean.status, clean.stdout + clean.stderr).toBe(0);
      expect(clean.stdout).toContain("check:code-quality:changed: ok");

      // Add a banned directive -> exit 1.
      write(unicodeFile, "// @ts-ignore\nexport const initial = 2;\n");
      const bad = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "HEAD"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(bad.status, bad.stdout + bad.stderr).toBe(1);
      expect(bad.stdout).toContain("src/space 研究.ts:1 [banned-suppression-directive]");

      // Commit legacy file with a violation, then move it verbatim to a new file -> exact move exempt (exit 0).
      git("add", ".");
      git(
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=",
        "commit",
        "-m",
        "legacy violation",
      );
      NodeFS.unlinkSync(NodePath.join(temp, unicodeFile));
      write("src/moved 研究.ts", "// @ts-ignore\nexport const initial = 2;\n");
      const movedExact = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "HEAD"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(movedExact.status, movedExact.stdout + movedExact.stderr).toBe(0);
      expect(movedExact.stdout).toContain("1 exact moved block(s) exempted");

      // --base flag works identically to positional ref, and passing both fails clearly.
      const withBaseFlag = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "--base", "HEAD"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(withBaseFlag.status, withBaseFlag.stdout + withBaseFlag.stderr).toBe(0);
      expect(withBaseFlag.stdout).toContain("check:code-quality:changed: ok");

      // Untracked content is split by physical LF lines; U+2028/U+2029 must not shift line numbers.
      write("src/untracked-u2028.ts", 'const a = "a\u2028b";\n// @ts-ignore\nconst y: any = 1;\n');
      const untrackedRun = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "HEAD"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(untrackedRun.status, untrackedRun.stdout + untrackedRun.stderr).toBe(1);
      expect(untrackedRun.stdout).toContain(
        "src/untracked-u2028.ts:2 [banned-suppression-directive]",
      );
      expect(untrackedRun.stdout).toContain("src/untracked-u2028.ts:3 [explicit-any]");

      const bothRefs = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "--base", "HEAD", "HEAD"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(bothRefs.status).toBe(1);
      expect(bothRefs.stderr).toContain("not both");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R2-A2: unified diff hunk stepping must not truncate on `+++ ` / `--- ` source lines.
  it("steps unified diff hunks by line counts so +++ and --- source lines never truncate hunks", () => {
    const diff = [
      "diff --git a/src/tricky.ts b/src/tricky.ts",
      "index 1111111..2222222 100644",
      "--- a/src/tricky.ts",
      "+++ b/src/tricky.ts",
      "@@ -1,1 +1,5 @@",
      "--- old sql comment",
      "+++ count;",
      "+const note = `",
      "+++ section",
      "+`;",
      "+// @ts-ignore",
      "@@ -10 +14,2 @@",
      "-const a = 1;",
      "+const bad: any = 1;",
      "+export { bad };",
    ].join("\n");

    const hunks = parseUnifiedDiffHunks(diff);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]?.deletedLines).toEqual(["-- old sql comment"]);
    expect(hunks[0]?.addedLines).toEqual([
      { line: 1, text: "++ count;" },
      { line: 2, text: "const note = `" },
      { line: 3, text: "++ section" },
      { line: 4, text: "`;" },
      { line: 5, text: "// @ts-ignore" },
    ]);
    expect(hunks[1]?.addedLines).toEqual([
      { line: 14, text: "const bad: any = 1;" },
      { line: 15, text: "export { bad };" },
    ]);

    const config = deriveQualityConfig(REPO_ROOT);
    const lines = Array.from({ length: 15 }, () => "");
    lines[0] = "++ count;";
    lines[1] = "const note = `";
    lines[2] = "++ section";
    lines[3] = "`;";
    lines[4] = "// @ts-ignore";
    lines[13] = "const bad: any = 1;";
    lines[14] = "export { bad };";
    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([["src/tricky.ts", hunks]]),
      fileContents: new Map([["src/tricky.ts", lines.join("\n")]]),
      config,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "5:banned-suppression-directive",
      "14:explicit-any",
    ]);
  });

  // R2-A3: stateful lexer catches multi-line block comments, multi-comment lines, blank-line drift, explicit-any, and plugin aliases.
  it("catches multi-line block comment directives, multi-comment lines, and strict explaining-comment rules", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const lines = [
      "/*",
      " * @ts-ignore",
      " * oxlint-disable",
      " * @effect-diagnostics floatingEffect:off",
      " * biome-ignore lint/suspicious/noExplicitAny: nope",
      " * oxfmt-ignore",
      " */",
      "/* @ts-expect-error ok */ /* @ts-ignore */",
      "/* oxlint-disable-next-line eslint/no-unused-vars -- ok */ /* oxlint-disable */",
      "/* oxlint-disable-next-line eslint/no-unused-vars */ // -- fake reason in second comment",
      "// explanation separated by blank line",
      "",
      "// oxlint-disable-next-line eslint/no-unused-vars",
      "const a = 1;",
      "//",
      "// @ts-expect-error",
      "const b = 2;",
      "// immediately adjacent explanation",
      "// @ts-expect-error",
      "const c = 3;",
      "// oxlint-disable-next-line @typescript-eslint/no-explicit-any -- valid alias",
      "const allowedAlias: any = 4;",
      "export { a, b, c, allowedAlias };",
    ];
    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/comments.ts",
          [
            {
              deletedLines: [],
              addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/comments.ts", lines.join("\n")]]),
      config,
    });

    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
      "3:blanket-suppression-directive",
      "3:unreasoned-suppression-directive",
      "4:banned-suppression-directive",
      "5:banned-suppression-directive",
      "6:unreasoned-suppression-directive",
      "8:banned-suppression-directive",
      "9:blanket-suppression-directive",
      "9:unreasoned-suppression-directive",
      "10:unreasoned-suppression-directive",
      "13:unreasoned-suppression-directive",
      "16:unreasoned-suppression-directive",
    ]);
  });

  // R2-A3: expanded explicit-any coverage, regex/template precision, and rule-specific suppression only.
  it("flags expanded explicit-any forms, ignores regex/template text, and requires explicit no-explicit-any suppression", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const lines = [
      "export type BadRec = Record<string, any>;",
      "export type BadPromise = Promise<any | null>;",
      "export type BadAlias = any;",
      "export const badArr: any[] = [];",
      "export const badInterp = `${badArr as any}`;",
      "// oxlint-disable-next-line eslint/no-unused-vars -- unrelated rule must not exempt any",
      "export const stillBad: any = 1;",
      "export function returnsRegex() { return /as any/; }",
      "export const multiLineTemplate = `",
      "const fake: any = 1;",
      "Record<string, any>",
      "`;",
      "// oxlint-disable-next-line typescript/no-explicit-any -- justified",
      "export const justified: Record<string, any> = {};",
    ];
    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/any-cases.ts",
          [
            {
              deletedLines: [],
              addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/any-cases.ts", lines.join("\n")]]),
      config,
    });

    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:explicit-any",
      "2:explicit-any",
      "3:explicit-any",
      "4:explicit-any",
      "5:explicit-any",
      "7:explicit-any",
    ]);
  });

  // R2-A4: deriveQualityConfig fails closed on missing/broken vite.config.ts and strips comments + handles array severities.
  it("fails closed when vite.config.ts is missing, broken, or has no active plugins, and ignores commented lint blocks", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r2a4-config-"));
    try {
      // Missing vite.config.ts -> throw.
      expect(() => deriveQualityConfig(temp)).toThrow(/missing vite\.config\.ts/i);

      // Broken / missing lint block -> throw.
      NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), "export default { fmt: {} };\n");
      expect(() => deriveQualityConfig(temp)).toThrow(/lint/i);

      // Empty plugins -> throw.
      NodeFS.writeFileSync(
        NodePath.join(temp, "vite.config.ts"),
        "export default { lint: { plugins: [], rules: {} } };\n",
      );
      expect(() => deriveQualityConfig(temp)).toThrow(/0 active lint plugins/i);

      // Earlier comment `lint: {` and array severity `["error", ...]` -> parsed cleanly.
      NodeFS.writeFileSync(
        NodePath.join(temp, "vite.config.ts"),
        `// lint: { plugins: ["decoy"], options: { typeCheck: false } }
        const fake = "lint: { plugins: ['stringDecoy'] }";
        export default {
          lint: {
            plugins: ["eslint", "typescript"],
            rules: {
              // "n9code/require-suppression-reason": "off",
              "n9code/require-suppression-reason": ["error", { strict: true }],
            },
            options: { typeCheck: true },
          },
        };`,
      );
      const parsed = deriveQualityConfig(temp);
      expect(parsed.activePlugins).toEqual(["eslint", "n9code", "typescript"]);
      expect(parsed.requireSuppressionReason).toBe(true);
      expect(parsed.typeCheckEnabled).toBe(true);
      expect(parsed.bannedDirectives).toContain("@ts-ignore");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R2-A5 + R2-A1: ignored/test moved-block laundering blocked, CRLF/LF not exact move, missing fileContents & binary diff fail closed.
  it("blocks ignored/test moved-block laundering, preserves CR differences, and fails closed on missing content or binary diffs", () => {
    const config = deriveQualityConfig(REPO_ROOT);

    // 1. Deleted block in ignored generated file must not exempt production file.
    const ignoredLaunder = evaluateChangedCodeQuality({
      fileHunks: new Map<string, Array<DiffHunk>>([
        ["packages/foo/bar.generated.ts", [{ deletedLines: ["// @ts-ignore"], addedLines: [] }]],
        [
          "packages/foo/prod.ts",
          [{ deletedLines: [], addedLines: [{ line: 1, text: "// @ts-ignore" }] }],
        ],
      ]),
      fileContents: new Map([["packages/foo/prod.ts", "// @ts-ignore\n"]]),
      config,
    });
    expect(ignoredLaunder.ok).toBe(false);
    expect(ignoredLaunder.violations.map((v) => v.rule)).toEqual(["banned-suppression-directive"]);

    // 2. Deleted block in test file must not exempt explicit-any in non-test production file.
    const testLaunder = evaluateChangedCodeQuality({
      fileHunks: new Map<string, Array<DiffHunk>>([
        [
          "src/helper.test.ts",
          [{ deletedLines: ["export const leaked: any = 1;"], addedLines: [] }],
        ],
        [
          "src/prod.ts",
          [{ deletedLines: [], addedLines: [{ line: 1, text: "export const leaked: any = 1;" }] }],
        ],
      ]),
      fileContents: new Map([["src/prod.ts", "export const leaked: any = 1;\n"]]),
      config,
    });
    expect(testLaunder.ok).toBe(false);
    expect(testLaunder.violations.map((v) => v.rule)).toEqual(["explicit-any"]);

    // 3. CRLF vs LF conversion is not an exact moved block.
    const crlfDiff = [
      "diff --git a/src/crlf.ts b/src/crlf.ts",
      "--- a/src/crlf.ts",
      "+++ b/src/crlf.ts",
      "@@ -1,1 +1,1 @@",
      "-// @ts-ignore",
      "+// @ts-ignore\r",
    ].join("\n");
    const crlfHunks = parseUnifiedDiffHunks(crlfDiff);
    const crlfResult = evaluateChangedCodeQuality({
      fileHunks: new Map([["src/crlf.ts", crlfHunks]]),
      fileContents: new Map([["src/crlf.ts", "// @ts-ignore\r\n"]]),
      config,
    });
    expect(crlfResult.ok).toBe(false);
    expect(crlfResult.exactMovedBlockCount).toBe(0);
    expect(crlfResult.violations.map((v) => v.rule)).toEqual(["banned-suppression-directive"]);

    // 4. Missing fileContents with added lines fails closed; pure deletion passes.
    const missingContent = evaluateChangedCodeQuality({
      fileHunks: new Map<string, Array<DiffHunk>>([
        ["src/deleted-only.ts", [{ deletedLines: ["const x = 1;"], addedLines: [] }]],
        [
          "src/unreadable.ts",
          [{ deletedLines: [], addedLines: [{ line: 3, text: "export const a = 1;" }] }],
        ],
      ]),
      fileContents: new Map(),
      config,
    });
    expect(missingContent.ok).toBe(false);
    expect(missingContent.violations).toEqual([
      expect.objectContaining({ file: "src/unreadable.ts", line: 3, rule: "missing-file-content" }),
    ]);

    // 5. Binary diff detection fails closed.
    expect(isBinaryUnifiedDiff("Binary files a/src/bin.ts and b/src/bin.ts differ\n")).toBe(true);
    const binaryResult = evaluateChangedCodeQuality({
      fileHunks: new Map([["src/bin.ts", []]]),
      fileContents: new Map(),
      binaryFiles: new Set(["src/bin.ts"]),
      config,
    });
    expect(binaryResult.ok).toBe(false);
    expect(binaryResult.violations[0]).toMatchObject({
      file: "src/bin.ts",
      rule: "binary-code-file",
    });
  });

  // R2-A1: color.ui=always / color.diff=always / color.grep=always and literal pathspecs (e.g. [a].ts) work end-to-end.
  it("handles git color.ui/diff/grep=always, literal pathspec characters, and binary diffs end-to-end", () => {
    const temp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r2a1-color-")),
    );
    try {
      const write = (rel: string, content: string | Buffer) => {
        const abs = NodePath.join(temp, rel);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, content);
      };
      for (const file of [
        "scripts/check-code-quality-changed.ts",
        "scripts/check-changed-helpers.ts",
      ]) {
        write(file, NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8"));
      }
      write(
        "vite.config.ts",
        `export default { lint: { ignorePatterns: [], plugins: ["eslint", "typescript"], rules: { "n9code/require-suppression-reason": "error" }, options: { typeCheck: true } } };`,
      );
      write("package.json", JSON.stringify({ type: "module" }));
      write("src/[a].ts", "export const ok = 1;\n");
      for (const dep of ["effect", "@effect/platform-node"]) {
        const dest = NodePath.join(temp, "node_modules", dep);
        NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
        NodeFS.symlinkSync(
          NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", dep)),
          dest,
          "junction",
        );
      }

      const colorConfigPath = NodePath.join(temp, ".color.gitconfig");
      NodeFS.writeFileSync(
        colorConfigPath,
        "[color]\n\tui = always\n\tdiff = always\n\tgrep = always\n",
      );
      const colorGitEnv = {
        ...gitEnv,
        GIT_CONFIG_GLOBAL: colorConfigPath,
      };
      const git = (...args: Array<string>) =>
        NodeChildProcess.execFileSync("git", args, { cwd: temp, stdio: "pipe", env: colorGitEnv });
      git("init");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=", "commit", "-m", "base");

      // Introduce a banned directive inside `[a].ts` while git color.*=always is active.
      write("src/[a].ts", "// @ts-ignore\nexport const ok = 2;\n");
      const flagged = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "--base", "HEAD"],
        { cwd: temp, encoding: "utf8", env: colorGitEnv },
      );
      expect(flagged.status, flagged.stdout + flagged.stderr).toBe(1);
      expect(flagged.stdout).toContain("src/[a].ts:1 [banned-suppression-directive]");

      // Replace with binary payload -> must fail closed as binary-code-file.
      write("src/[a].ts", Buffer.from([0x00, 0x01, 0x02, 0xff]));
      const binaryFail = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "--base", "HEAD"],
        { cwd: temp, encoding: "utf8", env: colorGitEnv },
      );
      expect(binaryFail.status, binaryFail.stdout + binaryFail.stderr).toBe(1);
      expect(binaryFail.stdout).toContain("src/[a].ts:1 [binary-code-file]");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R3-1 + R3-2: triple-slash/multi-star directives, postfix `!`, control-flow `)`, and `export default /.../`.
  it("catches /// and /*** directives and keeps regex/division in sync for postfix !, control-flow ), and default", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const lines = [
      "/// @ts-ignore",
      "//// @ts-ignore",
      "/// @ts-nocheck",
      "/// @ts-expect-error",
      "/*** @ts-ignore */",
      "export const div = a! / 2; // @ts-ignore",
      "if (cond) /`/.test(s);",
      "// @ts-ignore",
      "if (cond) /as any/.test(x);",
      "while (ok) /as any/.test(x);",
      "export default /as any/;",
      "export const after = 1;",
    ];

    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r3-lexer.ts",
          [
            {
              deletedLines: [],
              addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r3-lexer.ts", lines.join("\n")]]),
      config,
    });

    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:banned-suppression-directive",
      "2:banned-suppression-directive",
      "3:banned-suppression-directive",
      "4:unreasoned-suppression-directive",
      "5:banned-suppression-directive",
      "6:banned-suppression-directive",
      "8:banned-suppression-directive",
    ]);
  });

  // R3-3: cross-line and full token-level explicit-any detection with zero false positives on value positions.
  it("detects cross-line and full-form explicit-any tokens while ignoring value-position any identifiers", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const badLines = [
      "export const a: any = 1;",
      "export const b:",
      "  any = 1;",
      "export const c = foo as any;",
      "export const d = foo as",
      "  any;",
      "export const e = foo satisfies any;",
      "export const f = foo satisfies",
      "  any;",
      "export type Fn = () => any;",
      "export type PromFn = Promise<() => any>;",
      "export type Alias = any;",
      "export type Gen<T = any> = T;",
      "export type Key = keyof any;",
      "export function guard(x: unknown): x is any { return Boolean(x); }",
      "export type Constrained<T extends any> = T;",
      "export type Rec1 = Record<string, any>;",
      "export type Rec2 = Record<",
      "  string,",
      "  any",
      ">;",
      "export type Union = Promise<any | null>;",
      "export type Arr = any[];",
      "export type Tup = [any];",
      "export type Par = (any);",
      "export const tpl = `${foo as any}`;",
    ];

    const badResult = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r3-any-bad.ts",
          [
            {
              deletedLines: [],
              addedLines: badLines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r3-any-bad.ts", badLines.join("\n")]]),
      config,
    });

    expect(badResult.ok).toBe(false);
    expect(badResult.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:explicit-any",
      "3:explicit-any",
      "4:explicit-any",
      "6:explicit-any",
      "7:explicit-any",
      "9:explicit-any",
      "10:explicit-any",
      "11:explicit-any",
      "12:explicit-any",
      "13:explicit-any",
      "14:explicit-any",
      "15:explicit-any",
      "16:explicit-any",
      "17:explicit-any",
      "20:explicit-any",
      "22:explicit-any",
      "23:explicit-any",
      "24:explicit-any",
      "25:explicit-any",
      "26:explicit-any",
    ]);

    // When only the leading keyword line (`foo as` / `const x:`) is in addedLines, still report.
    const partialMultiline = ["export const x = foo as", "  any;", "export const y:", "  any = 1;"];
    const partialResult = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r3-any-partial.ts",
          [
            {
              deletedLines: [],
              addedLines: [
                { line: 1, text: partialMultiline[0]! },
                { line: 3, text: partialMultiline[2]! },
              ],
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r3-any-partial.ts", partialMultiline.join("\n")]]),
      config,
    });
    expect(partialResult.ok).toBe(false);
    expect(partialResult.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:explicit-any",
      "3:explicit-any",
    ]);

    // Value-position identifiers, property names, and import aliases must never false-positive.
    const safeLines = [
      "import { something as any } from './dep';",
      "const any = 1;",
      "const obj = { any: 1, nested: any };",
      "const v1 = obj.any;",
      "const v2 = any();",
      "const v3 = any.foo;",
      "const v4 = foo?.any;",
      "const v5 = [any];",
      "const v6 = (any);",
      "const v7 = () => any;",
      "function any() { return 1; }",
      "export { v1, v2, v3, v4, v5, v6, v7, any };",
    ];
    const safeResult = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r3-any-safe.ts",
          [
            {
              deletedLines: [],
              addedLines: safeLines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r3-any-safe.ts", safeLines.join("\n")]]),
      config,
    });
    expect(safeResult.ok).toBe(true);
    expect(safeResult.violations).toEqual([]);
  });

  // R3-3: verify 0 false positives on real production files in the repository that contain `any` in prose/code.
  it("produces zero explicit-any false positives across real repository production files", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const repoSampleFiles = [
      "apps/desktop/src/preview/FaviconCapture.ts",
      "apps/web/src/components/chat/ProviderModelPicker.tsx",
      "apps/web/src/components/clerk/N9ConnectUserProfilePage.tsx",
      "apps/web/src/components/settings/CaptureShortcutConfig.tsx",
      "apps/web/src/components/settings/StorageSettings.tsx",
      "apps/web/src/components/sidebar/SidebarThreadGroup.tsx",
      "scripts/check-changed.ts",
      "scripts/check-changed-helpers.ts",
      "scripts/check-code-quality-changed.ts",
    ];
    const fileHunks = new Map<string, Array<DiffHunk>>();
    const fileContents = new Map<string, string>();
    for (const file of repoSampleFiles) {
      const abs = NodePath.join(REPO_ROOT, file);
      expect(NodeFS.existsSync(abs), `missing sample file ${file}`).toBe(true);
      const content = NodeFS.readFileSync(abs, "utf8");
      fileContents.set(file, content);
      fileHunks.set(file, [
        {
          deletedLines: [],
          addedLines: content.split("\n").map((text, idx) => ({ line: idx + 1, text })),
        },
      ]);
    }
    const result = evaluateChangedCodeQuality({ fileHunks, fileContents, config });
    const explicitAnyViolations = result.violations.filter((v) => v.rule === "explicit-any");
    expect(explicitAnyViolations).toEqual([]);
  });

  // R3-4: `--base` ref option injection (`--base=--octopus`, leading `-`, invalid ref) fails closed with exit 1.
  it("fails closed when --base starts with - (such as --base=--octopus) or does not resolve to a commit", () => {
    const temp = NodeFS.realpathSync(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r3-base-")),
    );
    try {
      const write = (rel: string, content: string) => {
        const abs = NodePath.join(temp, rel);
        NodeFS.mkdirSync(NodePath.dirname(abs), { recursive: true });
        NodeFS.writeFileSync(abs, content);
      };
      for (const file of [
        "scripts/check-code-quality-changed.ts",
        "scripts/check-changed-helpers.ts",
      ]) {
        write(file, NodeFS.readFileSync(NodePath.join(REPO_ROOT, file), "utf8"));
      }
      write(
        "vite.config.ts",
        `export default { lint: { ignorePatterns: [], plugins: ["eslint", "typescript"], rules: { "n9code/require-suppression-reason": "error" }, options: { typeCheck: true } } };`,
      );
      write("package.json", JSON.stringify({ type: "module" }));
      write("src/index.ts", "export const ok = 1;\n");
      for (const dep of ["effect", "@effect/platform-node"]) {
        const dest = NodePath.join(temp, "node_modules", dep);
        NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
        NodeFS.symlinkSync(
          NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", dep)),
          dest,
          "junction",
        );
      }

      const git = (...args: Array<string>) =>
        NodeChildProcess.execFileSync("git", args, { cwd: temp, stdio: "pipe", env: gitEnv });
      git("init");
      git("add", ".");
      git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=", "commit", "-m", "base");

      const injected = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "--base=--octopus"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(injected.status, injected.stdout + injected.stderr).toBe(1);
      expect(injected.stderr).toContain("must not be empty or start with '-'");

      const missingRef = NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-code-quality-changed.ts", "--base", "refs/heads/does-not-exist"],
        { cwd: temp, encoding: "utf8", env: gitEnv },
      );
      expect(missingRef.status, missingRef.stdout + missingRef.stderr).toBe(1);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R3-5: deleted blocks in test files must NEVER exempt non-test production files (neither directives nor explicit-any).
  it("forbids test-file deleted blocks from exempting directives or explicit-any in non-test production files", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const block = ["// @ts-ignore", "// oxlint-disable", "export const leaked: any = 1;"];

    const hunks = new Map<string, Array<DiffHunk>>([
      ["src/helper.test.ts", [{ deletedLines: block, addedLines: [] }]],
      [
        "src/prod.ts",
        [
          {
            deletedLines: [],
            addedLines: block.map((text, idx) => ({ line: idx + 1, text })),
          },
        ],
      ],
    ]);

    const exemptions = extractExactMovedBlockExemptions(hunks);
    expect(exemptions.exactMovedBlockCount).toBe(0);
    expect(exemptions.exemptLinesByFile.has("src/prod.ts")).toBe(false);

    const result = evaluateChangedCodeQuality({
      fileHunks: hunks,
      fileContents: new Map([["src/prod.ts", block.join("\n")]]),
      config,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:banned-suppression-directive",
      "2:blanket-suppression-directive",
      "2:unreasoned-suppression-directive",
      "3:explicit-any",
    ]);
  });

  // R4 P1: explicit-any regression coverage (angle assertions, definite assignment, member access, mapped/template types, conditional branches).
  it("detects R4 explicit-any regressions and ignores value-position identifiers", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const badLines = [
      "export const angleIdent = <any>foo;",
      "export const angleMember = <any>foo.bar;",
      "export const angleCall = <any>foo();",
      "export const angleAdd = <any>foo + 1;",
      "export let definiteLet!: any;",
      "export var definiteVar!: any;",
      "export class DefiniteField { private value!: any; }",
      "export const asMember = foo as any",
      "  .bar;",
      "export type Mapped = { [K in any]: K };",
      "export type TemplateType = `${any}`;",
      "export type CondUnion<U> = U extends string ? Foo | any : number;",
      "export type CondArrow<U> = U extends string ? () => any : number;",
      "export type CondKeyof<U> = U extends string ? keyof any : number;",
      "export type CondGeneric<U> = U extends string ? Record<string, number> : any;",
      "export function blockDefinite() { let blockLet!: any; }",
      "export type CondIntersection<U> = U extends string ? Foo & any : number;",
    ];
    const badResult = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r4-any-regressions.ts",
          [
            {
              deletedLines: [],
              addedLines: badLines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r4-any-regressions.ts", badLines.join("\n")]]),
      config,
    });
    expect(badResult.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:explicit-any",
      "2:explicit-any",
      "3:explicit-any",
      "4:explicit-any",
      "5:explicit-any",
      "6:explicit-any",
      "7:explicit-any",
      "8:explicit-any",
      "10:explicit-any",
      "11:explicit-any",
      "12:explicit-any",
      "13:explicit-any",
      "14:explicit-any",
      "15:explicit-any",
      "16:explicit-any",
      "17:explicit-any",
    ]);

    const safeLines = [
      "const any = 1;",
      "export const cmpNum = a < any > 0;",
      "export const cmpIdent = a < any > b;",
      "export const cmpArray = a < any > [b][0];",
      "export const computed = { [key]: any };",
      "export const computedArray = { [key]: [any] };",
      "export const computedObject = { [key]: { a: any } };",
      "const { [key]: any } = source;",
      "export const keyofCall = keyof(any);",
      "export const asCall = as(any);",
      "export const satisfiesCall = satisfies(any);",
      "export const valueTernaryGeneric = cond ? foo<A, B>() : any;",
      "export const valueTemplate = `${any}`;",
      "for (const key in any) {}",
      "export const inValue = key in any;",
      "const foo = 1",
      "!/as any/.test(x);",
    ];
    const safeResult = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r4-any-safe.ts",
          [
            {
              deletedLines: [],
              addedLines: safeLines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r4-any-safe.ts", safeLines.join("\n")]]),
      config,
    });
    expect(safeResult.ok).toBe(true);
    expect(safeResult.violations).toEqual([]);
  });

  // R4 P1: decorated directives and lexer/strip boundaries.
  it("catches decorated directive variants and keeps lexer state synchronized", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const lines = [
      "/// * @ts-ignore",
      "/*** * @ts-ignore */",
      "/** @ts-expect-error */",
      "// @ts-expect-error * ",
      "// @ts-expect-error */",
      "/** @ts-expect-error ** */",
      "const prev = 1",
      '!/["]/.test(s); // @ts-ignore',
      "class C { #if = 1; #of = 2; #default = 3; m() { return this.#default / 2; } }",
      "// @ts-ignore",
      "function(){}! / 2; // @ts-ignore",
      "const ok = a</as any/.test(x);",
      "of! / 2; // @ts-ignore",
      "const div = {a: 1}! / 2; // @ts-ignore",
      "class {}! / 2; // @ts-ignore",
      'const quote = a</["]/.test(x); // @ts-ignore',
    ];
    const result = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r4-lexer.ts",
          [
            {
              deletedLines: [],
              addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r4-lexer.ts", lines.join("\n")]]),
      config,
    });
    expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:banned-suppression-directive",
      "2:banned-suppression-directive",
      "3:unreasoned-suppression-directive",
      "4:unreasoned-suppression-directive",
      "5:unreasoned-suppression-directive",
      "6:unreasoned-suppression-directive",
      "8:banned-suppression-directive",
      "10:banned-suppression-directive",
      "11:banned-suppression-directive",
      "13:banned-suppression-directive",
      "14:banned-suppression-directive",
      "15:banned-suppression-directive",
      "16:banned-suppression-directive",
    ]);
  });

  it("handles compound decorated directives, TSX JSX text/tags, and line terminators", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateLines = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };

    const compound = evaluateLines("src/r4-compound.ts", [
      "/// * @ts-ignore",
      "// @ts-expect-error",
    ]);
    expect(compound.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:banned-suppression-directive",
      "2:unreasoned-suppression-directive",
    ]);

    const tsxSafe = evaluateLines("src/r4-safe.tsx", [
      "export const prose = <p>acts as any, really</p>;",
      "export const multiline = (",
      "  <p>",
      "    acts as any",
      "    user",
      "  </p>",
      ");",
      "export const bracket = <p>any[]</p>;",
      "export const tagParen = <any>(foo)</any>;",
      "export const tagText = <any>foo</any>;",
      "export const selfClosing = <any />;",
      "export const nested = <div><any /></div>;",
      "export const expr = <p>{any}</p>;",
    ]);
    expect(tsxSafe.violations).toEqual([]);

    const defaultTsx = evaluateLines("src/r4-default.tsx", [
      "const el = <Switch default />; // @ts-ignore",
    ]);
    expect(defaultTsx.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:banned-suppression-directive",
    ]);

    const crlf = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r4-crlf.ts",
          [
            {
              deletedLines: [],
              addedLines: [
                { line: 1, text: "const a = 1;" },
                { line: 2, text: "// @ts-ignore" },
                { line: 3, text: "const b = 2;" },
              ],
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r4-crlf.ts", "const a = 1;\r\n// @ts-ignore\r\nconst b = 2;"]]),
      config,
    });
    expect(crlf.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
    ]);

    const u2028Lines = ["const a = 1;\u2028const b = 2;", "// @ts-ignore", "const c = 3;"];
    const u2028 = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r4-u2028.ts",
          [
            {
              deletedLines: [],
              addedLines: u2028Lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r4-u2028.ts", u2028Lines.join("\n")]]),
      config,
    });
    expect(u2028.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
    ]);

    const u2029Lines = ["const a = 1;\u2029const b = 2;", "// @ts-ignore", "const c = 3;"];
    const u2029 = evaluateChangedCodeQuality({
      fileHunks: new Map([
        [
          "src/r4-u2029.ts",
          [
            {
              deletedLines: [],
              addedLines: u2029Lines.map((text, idx) => ({ line: idx + 1, text })),
            },
          ],
        ],
      ]),
      fileContents: new Map([["src/r4-u2029.ts", u2029Lines.join("\n")]]),
      config,
    });
    expect(u2029.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
    ]);
  });

  // CHECK34-01: parseUnifiedDiffHunks physical lines align with lexer lines across U+2028/U+2029/template terminators.
  it("aligns parsed diff line numbers with lexer lines containing U+2028/U+2029 line terminators", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateAdded = (file: string, added: Array<string>) => {
      const diff = [
        `diff --git a/${file} b/${file}`,
        "index 1111111..2222222 100644",
        `--- a/${file}`,
        `+++ b/${file}`,
        `@@ -0,0 +1,${added.length} @@`,
        ...added.map((line) => `+${line}`),
      ].join("\n");
      const hunks = parseUnifiedDiffHunks(diff);
      const content = added.join("\n") + "\n";
      return evaluateChangedCodeQuality({
        fileHunks: new Map([[file, hunks]]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };

    const u2028 = evaluateAdded("src/u2028.ts", ['const a = "a\u2028b";', "// @ts-ignore"]);
    expect(u2028.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
    ]);

    const u2029 = evaluateAdded("src/u2029.ts", ['const a = "a\u2029b";', "// @ts-ignore"]);
    expect(u2029.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
    ]);

    const templateU2028 = evaluateAdded("src/tpl-u2028.ts", [
      "const t = `a\u2028b`;",
      "// @ts-ignore",
      "const y: any = 1;",
    ]);
    expect(templateU2028.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:banned-suppression-directive",
      "3:explicit-any",
    ]);
  });

  // CHECK34-02 + R5 JSX text: directives inside JSX text are not treated as suppression comments.
  it("does not scan directives inside JSX text and still catches real ones outside tags", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };

    expect(
      evaluate("src/jsx-text.tsx", ["const C = () => <p>", "  // @ts-ignore", "  text", "</p>;"])
        .violations,
    ).toEqual([]);

    expect(
      evaluate("src/jsx-apostrophe.tsx", [
        "const C = () => <p>it's fine</p>; // @ts-ignore",
      ]).violations.map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["1:banned-suppression-directive"]);

    expect(
      evaluate("src/jsx-outside.tsx", [
        "const C = () => <p>it's fine</p>; // @ts-ignore",
        "const x: any = 1;",
      ]).violations.map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["1:banned-suppression-directive", "2:explicit-any"]);
  });

  // New P2: mapped type +?/-? modifiers and extractNamedBlock lint topLevelOnly/ignorePatterns fail-closed.
  it("detects any in mapped types with +?/-? modifiers and fails closed on unresolved config", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    for (const line of [
      "export type M = { [K in any]+?: K };",
      "export type M = { [K in any]-?: K };",
      "export type M = { [K in any]?: K };",
      "export type M = { readonly [K in any]+?: K };",
      "export type M = { [K in string | any]-?: K };",
      "export type M = { [K in any as string]+?: K };",
    ]) {
      const result = evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            "src/mapped.ts",
            [
              {
                deletedLines: [],
                addedLines: [{ line: 1, text: line }],
              },
            ],
          ],
        ]),
        fileContents: new Map([["src/mapped.ts", line]]),
        config,
      });
      expect(result.violations.map((v) => `${v.line}:${v.rule}`)).toEqual(["1:explicit-any"]);
    }
  });

  it("fails closed on hidden, shadowed, or unparseable ignorePatterns and lint blocks", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r5-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const fixtures = [
        [
          'const base = { plugins: ["typescript"] };',
          'export default { lint: { ...base, rules: { "n9code/require-suppression-reason": "error" } } };',
        ].join("\n"),
        ['export default { settings: { lint: { plugins: ["evil"] } } };'].join("\n"),
        ['const r = /lint: \\{ plugins: \\["evil"\\] \\}/;', "export default {};"].join("\n"),
        [
          "import patterns from './patterns';",
          "export default { lint: { ignorePatterns: [...patterns] } };",
        ].join("\n"),
        [
          "const name = 'gen';",
          "export default { lint: { ignorePatterns: [`${name}/**`] } };",
        ].join("\n"),
        ["export default { lint: { ignorePatterns: ['a' + 'b/**'] } };"].join("\n"),
      ];
      for (const fixture of fixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);
      }

      const valid = [
        "const extra = ['dist/**'];",
        "export default { lint: { ignorePatterns: [...extra, 'gen/**'], plugins: ['typescript'] } };",
      ].join("\n");
      write(valid);
      expect(deriveQualityConfig(temp).lintIgnorePatterns).toEqual(["dist/**", "gen/**"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("resolves plugins arrays with variables, spread, shorthand, and templates, and fails closed otherwise", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r4-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      write(
        [
          'const shared = ["eslint"];',
          'const extra = "typescript";',
          "const literal = `react`;",
          "const plugins = [...shared, extra, literal];",
          "export default { lint: { plugins } };",
        ].join("\n"),
      );
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint", "react", "typescript"]);

      for (const fixture of [
        'import shared from "./plugins";\nexport default { lint: { plugins: [...shared] } };',
        "export default { lint: { plugins: [unknownPlugin] } };",
        'const name = "eslint";\nexport default { lint: { plugins: [`${name}`] } };',
        "export default { lint: { plugins: getPlugins() } };",
        'export default { lint: { plugins: "eslint" } };',
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R5 P1: closing braces for declarations and type aliases restore regex start.
  it("stays synchronized across declaration bodies and object literal division", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };
    const violationLabels = (file: string, content: string) =>
      evaluate(file, content.split("\n")).violations.map((v) => `${v.line}:${v.rule}`);

    expect(
      violationLabels(
        "src/r5-brace.ts",
        "declare const s: string;\ntype T = { a: string }\n/as any/.test(x);",
      ),
    ).toEqual([]);
    expect(
      violationLabels(
        "src/r5-brace.ts",
        "declare const s: string;\nexport const f = () => { const x = 1; }\n/as any/.test(x);",
      ),
    ).toEqual([]);
    expect(
      violationLabels(
        "src/r5-brace.ts",
        "declare const s: string;\nexport default class { m() {} }\n/as any/.test(x);",
      ),
    ).toEqual([]);
    expect(
      violationLabels(
        "src/r5-brace.ts",
        [
          "declare const s: string;",
          "export default class {}",
          '/["]/.test(s); // @ts-ignore',
        ].join("\n"),
      ),
    ).toEqual(["3:banned-suppression-directive"]);
    expect(
      violationLabels(
        "src/r5-brace.ts",
        'declare const s: string;\nexport default function() {}\n/["]/.test(s); // @ts-expect-error',
      ),
    ).toEqual(["3:unreasoned-suppression-directive"]);
    expect(
      violationLabels(
        "src/r5-brace.ts",
        'declare const s: string;\nexport default async function() {}\n/["]/.test(s); // @ts-ignore',
      ),
    ).toEqual(["3:banned-suppression-directive"]);
    expect(
      violationLabels(
        "src/r5-brace.ts",
        'declare const s: string;\nexport const f = () => {}\n/["]/.test(s); // @ts-ignore',
      ),
    ).toEqual(["3:banned-suppression-directive"]);
    expect(violationLabels("src/r5-brace.ts", "const x = { a: 1 } / 2;")).toEqual([]);
    expect(violationLabels("src/r5-brace.ts", "const x = { a: 1 } / 2; // @ts-ignore")).toEqual([
      "1:banned-suppression-directive",
    ]);

    expect(
      violationLabels(
        "src/r5-angle.ts",
        [
          "export default <any>foo;",
          "if (cond) <any>foo;",
          "if (cond) {}",
          "<any>foo;",
          "export const cmpNum = a < any > 0;",
          "export const cmpIdent = x < any > y;",
          "export const cmpCall = foo(cond) < any > 0;",
          "export const cmpObject = ({} < any > 0);",
        ].join("\n"),
      ),
    ).toEqual(["1:explicit-any", "2:explicit-any", "4:explicit-any"]);

    expect(
      violationLabels(
        "src/r5-tsx-nested.tsx",
        [
          "export const C = () => <Foo>{cond ? <p>acts as any, really</p> : null}</Foo>;",
          "export const D = () => <Foo>{cond ? <p>any[]</p> : null}</Foo>;",
          "export const E = () => <Foo>{items.map((x) => <p>any[]</p>)}</Foo>;",
        ].join("\n"),
      ),
    ).toEqual([]);
    expect(
      violationLabels(
        "src/r5-tsx-component.tsx",
        [
          "export const a = <Comp<any> x={1} />;",
          "export const b = <Comp<any> x={any} />;",
          "export const c = <div><Comp<any> x={1} /></div>;",
        ].join("\n"),
      ),
    ).toEqual(["1:explicit-any", "2:explicit-any", "3:explicit-any"]);
    expect(
      violationLabels(
        "src/r5-tsx-text.tsx",
        ["export const C = () => <p>Don't</p>; // @ts-expect-error", ""].join("\n"),
      ),
    ).toEqual(["1:unreasoned-suppression-directive"]);

    const backtickLines = [
      "export const C = () => <p>Press ` key</p>;",
      "// @ts-expect-error",
      "const y: any = x;",
    ];
    expect(violationLabels("src/r5-tsx-text.tsx", backtickLines.join("\n"))).toEqual([
      "2:unreasoned-suppression-directive",
      "3:explicit-any",
    ]);
  });

  // R5 P2: leading block comment on a code line is not an own-line explanation.
  it("does not treat a leading block comment on a code line as an explanation", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };

    expect(
      evaluate("src/r5-comment.ts", [
        "/* unrelated */ const a = 1;",
        "// @ts-expect-error",
        "const x = 1;",
      ]).violations.map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["2:unreasoned-suppression-directive"]);

    expect(
      evaluate("src/r5-comment-safe.ts", ["/* reason */", "// @ts-expect-error", "const x = 1;"])
        .violations,
    ).toEqual([]);
  });

  // R5 P2: angle-bracket assertions after default/control headers/blocks; comparisons stay clean.
  it("detects angle-bracket type assertions in default, control-header, and post-block positions", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateLines = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };

    const assertions = evaluateLines("src/r5-angle.ts", [
      "export default <any>foo;",
      "if (cond) <any>foo;",
      "if (cond) {}",
      "<any>foo;",
    ]);
    expect(assertions.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:explicit-any",
      "2:explicit-any",
      "4:explicit-any",
    ]);

    const comparisons = evaluateLines("src/r5-angle-safe.ts", [
      "export const cmpNum = a < any > 0;",
      "export const cmpIdent = x < any > y;",
      "export const cmpCall = foo(cond) < any > 0;",
      "export const cmpObject = ({} < any > 0);",
    ]);
    expect(comparisons.violations).toEqual([]);
  });

  // R5 P2: nested JSX inside expression containers, JSX tag type arguments, and JSX text lexing.
  it("handles TSX nested JSX, component type arguments, and JSX text lexing", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateLines = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      });
    };

    const nestedJsxSafe = evaluateLines("src/r5-tsx-nested.tsx", [
      "export const C = () => <Foo>{cond ? <p>acts as any, really</p> : null}</Foo>;",
      "export const D = () => <Foo>{cond ? <p>any[]</p> : null}</Foo>;",
      "export const E = () => <Foo>{items.map((x) => <p>any[]</p>)}</Foo>;",
      "export const F = () => <Foo>{cond ? <any>x</any> : null}</Foo>;",
    ]);
    expect(nestedJsxSafe.violations).toEqual([]);

    const genericComponents = evaluateLines("src/r5-tsx-generic.tsx", [
      "const a = <Comp<any> x={1} />;",
      "const b = <Comp<any> x={any} />;",
      "const c = <div><Comp<any> x={1} /></div>;",
      "const d = <Comp<string, any> y={1} />;",
      "const e = <Comp<any> />;",
      "const f = <Comp<any>>text</Comp>;",
    ]);
    expect(genericComponents.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:explicit-any",
      "2:explicit-any",
      "3:explicit-any",
      "4:explicit-any",
      "5:explicit-any",
      "6:explicit-any",
    ]);

    const jsxTextApostrophe = evaluateLines("src/r5-tsx-apostrophe.tsx", [
      "export const C = () => <p>Don't</p>; // @ts-expect-error",
    ]);
    expect(jsxTextApostrophe.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "1:unreasoned-suppression-directive",
    ]);
    expect(
      evaluateLines("src/r5-jsx-apostrophe.jsx", [
        "export const C = () => <p>it's fine</p>; // @ts-ignore",
      ]).violations.map((v) => `${v.line}:${v.rule}`),
    ).toEqual(["1:banned-suppression-directive"]);

    const jsxTextBacktick = evaluateLines("src/r5-tsx-backtick.tsx", [
      "export const C = () => <p>Press ` key</p>;",
      "// @ts-expect-error",
      "const y: any = x;",
    ]);
    expect(jsxTextBacktick.violations.map((v) => `${v.line}:${v.rule}`)).toEqual([
      "2:unreasoned-suppression-directive",
      "3:explicit-any",
    ]);
  });

  // R5 P2: deriveQualityConfig fails closed on spread, mutation, reassignment, shadowing, and duplicate keys.
  it("fails closed on hidden, mutated, shadowed, or duplicate lint plugin declarations", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r5-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const fixtures = [
        [
          'const base = { plugins: ["typescript"] };',
          'export default { lint: { ...base, rules: { "n9code/require-suppression-reason": "error" } } };',
        ].join("\n"),
        [
          'const plugins = ["eslint"];',
          'plugins.push("typescript");',
          "export default { lint: { plugins } };",
        ].join("\n"),
        [
          'let plugins = ["eslint"];',
          'plugins = ["typescript"];',
          "export default { lint: { plugins } };",
        ].join("\n"),
        [
          'function f() { const plugins = ["typescript"]; return plugins; }',
          'const plugins = ["eslint"];',
          "export default { lint: { plugins } };",
        ].join("\n"),
        [
          'const decoy = "const plugins = [\\"evil\\"];";',
          'const plugins = ["eslint"];',
          "export default { lint: { plugins } };",
        ].join("\n"),
        [
          "const decoy = /const plugins = \\['evil'\\];/;",
          'const plugins = ["eslint"];',
          "export default { lint: { plugins } };",
        ].join("\n"),
        ["{", '  const plugins = ["eslint"];', "}", "export default { lint: { plugins } };"].join(
          "\n",
        ),
        'export default { lint: { plugins: ["eslint"], plugins: getPlugins() } };',
        'export default { lint: { plugins: ["eslint"], plugins: ["typescript"] } };',
      ];
      for (const fixture of fixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R6 P1: comments inside JSX opening tags are recorded; JSX text comments stay ignored.
  it("records comments inside JSX opening tags and ignores JSX text comments", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateLines = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluateLines("src/r6-jsx-tag.tsx", ["const C = () => <Foo /* @ts-ignore */ x={1} />;"]),
    ).toEqual(["1:banned-suppression-directive"]);
    expect(
      evaluateLines("src/r6-jsx-tag.tsx", [
        "const C = () => <Foo",
        "  /* @ts-expect-error */",
        "  x={1}",
        "/>;",
      ]),
    ).toEqual(["2:unreasoned-suppression-directive"]);
    expect(
      evaluateLines("src/r6-jsx-tag.tsx", ["const C = () => <Foo // @ts-ignore", "  x={1}", "/>;"]),
    ).toEqual(["1:banned-suppression-directive"]);
    expect(
      evaluateLines("src/r6-jsx-text.tsx", [
        "const C = () => <p>",
        "// @ts-ignore",
        "text",
        "</p>;",
      ]),
    ).toEqual([]);
  });

  // R6 P1: TSX generic function types parse as angle tokens, not JSX opening tags.
  it("parses TSX generic function types without entering JSX mode", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateLines = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluateLines("src/r6-generic-fn.tsx", [
        "type Fn = <T>(x: T) => T;",
        "// @ts-ignore",
        "const x: any = 1;",
      ]),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluateLines("src/r6-generic-fn.tsx", [
        "type Fn = <T extends any>(x: T) => T;",
        "interface I { m: <T = any>(x: T): T; }",
        "type Obj = { <T = any>(x: T): T };",
        "type Nested = Array<<T = any>(x: T) => T>;",
      ]),
    ).toEqual(["1:explicit-any", "2:explicit-any", "3:explicit-any", "4:explicit-any"]);

    const filePreview = NodeFS.readFileSync(
      NodePath.join(REPO_ROOT, "apps/web/src/components/files/FilePreviewPanel.tsx"),
      "utf8",
    );
    const lines = [
      ...filePreview.split("\n").slice(0, 214),
      "// @ts-ignore",
      "const probe: any = 1;",
    ];
    expect(evaluateLines("src/file-preview-panel.tsx", lines)).toEqual([
      "215:banned-suppression-directive",
      "216:explicit-any",
    ]);
  });

  // R6 P2: angle-bracket assertions and declaration ASI statement boundaries.
  it("stays synchronized across R6 angle contexts, ASI boundaries, and labeled blocks", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluate("src/r6-instantiation.ts", [
        'type K = Foo<any>["x"];',
        "type K = Array<any>[number];",
        'type K = Map<string, any>["get"];',
        'interface I { x: Foo<any>["x"] }',
        "const x = f<any> * 2;",
        "f<any> / 2;",
        "f<any> % 2;",
        "declare const f: (s: TemplateStringsArray) => void; const x = f<any>`x`;",
        "class C extends Foo<any> {}",
      ]),
    ).toEqual([
      "1:explicit-any",
      "2:explicit-any",
      "3:explicit-any",
      "4:explicit-any",
      "5:explicit-any",
      "6:explicit-any",
      "7:explicit-any",
      "8:explicit-any",
      "9:explicit-any",
    ]);

    const safe = evaluate("src/r6-safe.ts", [
      "export const cmpA = a < any > [];",
      "export const cmpB = a < any > {};",
      "export const cmpC = a < any > ++b;",
      "export const cmpD = a < any > --b;",
      "export const cmpE = a < any > [1];",
      "export const cmpF = a < any > b;",
      "const x = f<any>[0];",
      "const x = f<any> + 1;",
    ]);
    expect(safe).toEqual([]);
  });

  // R6 P2: U+2028/U+2029 and CR logical line handling for comments and directives.
  it("aligns U+2028/U+2029 and CR logical lines for comments and directives", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluateRaw = (file: string, content: string) => {
      const physical = content.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: physical.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(evaluateRaw("src/r6-u2028.ts", "/* first\u2028@ts-ignore */")).toEqual([
      "1:banned-suppression-directive",
    ]);
    expect(evaluateRaw("src/r6-u2028.ts", "/* first\r@ts-ignore */")).toEqual([
      "1:banned-suppression-directive",
    ]);
    expect(
      evaluateRaw(
        "src/r6-u2028.ts",
        "const a = 1; // oxlint-disable-line no-explicit-any -- ok\u2028const x: any = 1;",
      ),
    ).toEqual(["1:explicit-any"]);
    expect(
      evaluateRaw(
        "src/r6-u2028.ts",
        "// oxlint-disable-next-line no-explicit-any -- ok\u2028const x: any = 1;",
      ),
    ).toEqual([]);
    expect(evaluateRaw("src/r6-u2028.ts", "// explanation\u2028// @ts-expect-error")).toEqual([]);
    expect(evaluateRaw("src/r6-u2028.ts", "// explanation\n\n// @ts-expect-error")).toEqual([
      "3:unreasoned-suppression-directive",
    ]);
    expect(evaluateRaw("src/r6-u2028.ts", "const a = 1;\u2028// @ts-ignore\nconst b = 2;")).toEqual(
      ["1:banned-suppression-directive"],
    );
  });

  // R6 config: broader fail-closed shapes and identifier mutations.
  it("fails closed on residual deriveQualityConfig fail-open shapes", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r6-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const throwingFixtures = [
        'export default { lint: { plugins: ["evil"] }, lint: { plugins: ["typescript"] } };',
        'export default { lint: { plugins: ["eslint"], rules: { ["n9code/require-suppression-reason"]: "error" } } };',
        'const r = { "n9code/require-suppression-reason": "error" }; export default { lint: { plugins: ["eslint"], rules: { ...r } } };',
        'const rules = { "n9code/require-suppression-reason": "error" }; export default { lint: { plugins: ["eslint"], rules: { ...rules } } };',
        'export default { lint: { plugins: ["eslint"], rules: { "n9code/require-suppression-reason": "off", "n9code/require-suppression-reason": "error" } } };',
        'const base = { typeCheck: true }; export default { lint: { plugins: ["eslint"], options: { typeCheck: false, ...base }, rules: { "n9code/require-suppression-reason": "error" } } };',
        'export default { lint: { plugins: ["eslint"], rules: { "n9code/require-suppression-reason": process.env.CI ? "error" : "off" } } };',
        'const sev = "error"; export default { lint: { plugins: ["eslint"], rules: { "n9code/require-suppression-reason": sev } } };',
        'const tc = true; export default { lint: { plugins: ["eslint"], options: { typeCheck: tc } } };',
        'const plugins = ["eslint"]; plugins["push"]("typescript"); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; plugins["splice"](0, 1, "typescript"); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object.assign(plugins, ["typescript"]); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const alias = plugins; alias.push("typescript"); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const { push } = plugins; push.call(plugins, "typescript"); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; delete plugins[0]; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object.defineProperty(plugins, 0, {}); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; f(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const alias = plugins; alias.push("typescript"); export default { lint: { plugins: alias } };',
        "export default { lint: { plugins: [`${name}`] } };",
        'export default { lint: { plugins: [""] } };',
        'export default { lint: { plugins: ["   "] } };',
        'export default { lint: { plugins() { return ["evil"]; } } };',
        'export default { lint: { plugins: ["eslint"], options: { typeCheck: true, typeCheck: false } } };',
        'export default { lint: { plugins: ["eslint"], rules: { "n9code/require-suppression-reason": "fatal" } } };',
        'export default { lint: { plugins: ["eslint"], rules: { ...getRules() } } };',
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);
      }
      write('export default { lint: { plugins: ["typescript"] }, rules: {} };');
      const valid = deriveQualityConfig(temp);
      expect(valid.activePlugins).toEqual(["typescript"]);
      expect(valid.requireSuppressionReason).toBe(false);

      write(`const baseRules = { "typescript/no-explicit-any": "error" };
export default { lint: { plugins: ["eslint"], rules: { ...baseRules, "n9code/require-suppression-reason": "error" } } };`);
      const spreadRules = deriveQualityConfig(temp);
      expect(spreadRules.requireSuppressionReason).toBe(true);
      expect(spreadRules.activePlugins).toContain("n9code");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R6 config: valid static spreads and alias chains remain resolvable, while writes that could hide plugins fail closed.
  it("rejects rules spread overriding the suppression rule and alias/destructuring mutations", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r6-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      write('export default { lint: { get plugins() { return ["evil"]; } } };');
      expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);

      write(
        'type LintConfig = { lint: { plugins: ["evil"], ignorePatterns: ["**"] } };\nexport default { lint: { plugins: ["typescript"] } };',
      );
      const decoy = deriveQualityConfig(temp);
      expect(decoy.activePlugins).toEqual(["typescript"]);
      expect(decoy.lintIgnorePatterns).toEqual([]);

      write(
        'export default { lint: { plugins: ["eslint"], jsPlugins: ["./missing-plugin.ts"] } };',
      );
      expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);

      write('export default { lint: { plugins: ["eslint"], jsPlugins: [""] } };');
      expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);

      write(
        'export default { lint: { plugins: ["eslint"], rules: { "n9code/require-suppression-reason": "off" } } };',
      );
      expect(deriveQualityConfig(temp).requireSuppressionReason).toBe(false);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("handles R6 declaration ASI, brace, and JSX tag edge cases", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluate("src/r6-asi.ts", [
        "declare const s: string;",
        "type T = string",
        '/["]/.test(s); // @ts-ignore',
      ]),
    ).toEqual(["3:banned-suppression-directive"]);
    expect(
      evaluate("src/r6-asi.ts", [
        "declare const x: unknown;",
        "type T = string",
        "/as any/.test(x);",
      ]),
    ).toEqual([]);
    expect(
      evaluate("src/r6-asi.ts", [
        "declare const s: string;",
        "type T = string",
        "/`/.test(s);",
        "// @ts-ignore",
        "const y: any = x;",
      ]),
    ).toEqual(["4:banned-suppression-directive", "5:explicit-any"]);
    expect(
      evaluate("src/r6-asi.ts", [
        "if (c) {} else",
        "function f() {}",
        '/["]/.test(s); // @ts-ignore',
      ]),
    ).toEqual(["3:banned-suppression-directive"]);
    expect(
      evaluate("src/r6-asi.ts", [
        "while (true) {",
        "  break",
        '  /["]/.test(s); // @ts-ignore',
        "}",
      ]),
    ).toEqual(["3:banned-suppression-directive"]);
    expect(evaluate("src/r6-asi.ts", ["debugger", '/["]/.test(s); // @ts-ignore'])).toEqual([
      "2:banned-suppression-directive",
    ]);
    expect(
      evaluate("src/r6-asi.ts", ["function f(): void {}", '/["]/.test(s); // @ts-ignore']),
    ).toEqual(["2:banned-suppression-directive"]);
    expect(evaluate("src/r6-asi.ts", ["function f(): void {}", "/as any/.test(x);"])).toEqual([]);
    expect(
      evaluate("src/r6-asi.ts", ["declare const x: { a: string }", "/as any/.test(x);"]),
    ).toEqual([]);
    expect(evaluate("src/r6-asi.ts", ["let x: { a: string }", "/as any/.test(x);"])).toEqual([]);
    expect(evaluate("src/r6-asi.ts", ["type T = string", "<any>foo;"])).toEqual(["2:explicit-any"]);
    expect(evaluate("src/r6-asi.ts", ["type T = { a: string }[]", "<any>foo;"])).toEqual([
      "2:explicit-any",
    ]);
    expect(evaluate("src/r6-asi.ts", ["declare function f(): void", "<any>foo;"])).toEqual([
      "2:explicit-any",
    ]);
    expect(evaluate("src/r6-asi.ts", ['import x from "y"', "/as any/.test(x);"])).toEqual([]);
    expect(evaluate("src/r6-asi.ts", ['import x from "y"', "<any>foo;"])).toEqual([
      "2:explicit-any",
    ]);
    expect(
      evaluate("src/r6-asi.ts", ["const f=function(): number { return 1; } <any>foo;"]),
    ).toEqual([]);
    expect(evaluate("src/r6-asi.ts", ["const C=class A extends B {} <any>foo;"])).toEqual([]);
    expect(evaluate("src/r6-asi.ts", ["lbl: {}", "<any>foo;"])).toEqual(["2:explicit-any"]);
    expect(evaluate("src/r6-asi.ts", ["switch (x) {", "  case 1: {}", "  <any>foo;", "}"])).toEqual(
      ["3:explicit-any"],
    );
    expect(
      evaluate("src/r6-asi.ts", ["switch (x) {", "  default: {}", "  <any>foo;", "}"]),
    ).toEqual(["3:explicit-any"]);
    expect(evaluate("src/r6-asi.tsx", ["lbl: {}", "<Foo>any[]</Foo>;"])).toEqual([]);
    expect(
      evaluate("src/r6-asi.tsx", ["lbl: {}", "<Foo>", "// @ts-ignore", "text", "</Foo>;"]),
    ).toEqual([]);
    expect(
      evaluate("src/r6-asi.tsx", [
        "const C = () => <extendsFoo>(x)",
        "  // @ts-ignore",
        "  text",
        "</extendsFoo>;",
      ]),
    ).toEqual([]);
    expect(
      evaluate("src/r6-asi.tsx", ["const C = () => < div>", "// @ts-ignore", "text", "</ div>;"]),
    ).toEqual([]);
    expect(
      evaluate("src/r6-asi.tsx", ["const C = () => <É>", "// @ts-ignore", "text", "</É>;"]),
    ).toEqual([]);
    expect(
      evaluate("src/r6-asi.tsx", [
        "const C = () => <日本語>",
        "// @ts-ignore",
        "text",
        "</日本語>;",
      ]),
    ).toEqual([]);
    expect(
      evaluate("src/r6-asi.tsx", ["const C = () => <Comp<string, string>>(any[])</Comp>;"]),
    ).toEqual([]);
    expect(evaluate("src/r6-asi.tsx", ["const C = () => <Comp<any>>(any[])</Comp>;"])).toEqual([
      "1:explicit-any",
    ]);
    expect(evaluate("src/r6-asi.tsx", ["const C = () => <Foo<`${any}`> a={1} />;"])).toEqual([
      "1:explicit-any",
    ]);
    expect(
      evaluate("src/r6-asi.tsx", ["const C = () => <Foo<`a${any}`> />;", "const y: any = 1;"]),
    ).toEqual(["1:explicit-any", "2:explicit-any"]);
    expect(evaluate("src/r6-asi.tsx", ["const C = () => <Foo<[...any[]]> a={1} />;"])).toEqual([
      "1:explicit-any",
    ]);
  });

  // R6 config: local jsPlugins metadata ignores decoys and rejects ambiguous meta blocks.
  it("resolves local jsPlugins metadata while ignoring string and regex decoys", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r6-plugin-"));
    try {
      NodeFS.writeFileSync(
        NodePath.join(temp, "vite.config.ts"),
        'export default { lint: { plugins: ["eslint"], jsPlugins: ["./plugin.ts"] } };',
      );
      NodeFS.writeFileSync(
        NodePath.join(temp, "plugin.ts"),
        'const a = \'meta: { name: "evil" }\'; const b = /meta: { name: "evil2" }/; export default definePlugin({ meta: { name: "good" }, rules: {} });',
      );
      expect(deriveQualityConfig(temp).activePlugins).toContain("good");

      NodeFS.writeFileSync(
        NodePath.join(temp, "plugin.ts"),
        'const x = { meta: { name: "evil" } }; export default definePlugin({ meta: { name: "good" }, rules: {} });',
      );
      expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
  // R7: TSX generic-arrow defaults, call signatures, JSX tag type args, labels, and ASI JSX text.
  it("closes R7 TSX generic-arrow, type-angle, label, and JSX lexer gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, lines: Array<string>) => {
      const content = lines.join("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, content]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluate("src/r7-generic-arrow.tsx", ["const f = <T,>(x = /[)]/, y: any) => x;"]),
    ).toEqual(["1:explicit-any"]);
    expect(
      evaluate("src/r7-generic-arrow.tsx", [
        "const f = <T,>(x = /[)]/, y: T) => x;",
        "// @ts-ignore",
        "const y: any = 1;",
      ]),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate("src/r7-generic-arrow.tsx", ["const f = <T,>(x = <Foo>/*</Foo>, y: any) => x;"]),
    ).toEqual(["1:explicit-any"]);
    expect(
      evaluate("src/r7-generic-arrow.tsx", [
        "const f = <T,>(x = <Foo>/*</Foo>, y: T) => x;",
        "// @ts-ignore",
        "const y: any = 1;",
      ]),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);

    for (const callSignature of [
      "type Obj = { a: string; <T = any>(x: T): T };",
      "type Obj = { a: string, <T = any>(x: T): T };",
      "type Obj = { a: string; new <T = any>(x: T): T };",
    ]) {
      expect(
        evaluate("src/r7-angle-context.tsx", [callSignature, "// @ts-ignore", "const y: any = 1;"]),
      ).toEqual(["1:explicit-any", "2:banned-suppression-directive", "3:explicit-any"]);
    }

    for (const signature of [
      "interface I { <T>(x: any): T }",
      "type Obj = { <T>(...args: any[]): T };",
      "interface Props { render: <T extends unknown>(value: any): T; }",
    ]) {
      expect(evaluate("src/r7-call-signature.tsx", [signature])).toEqual(["1:explicit-any"]);
    }

    for (const tag of [
      "const C = () => <Foo<Foo<any>[]> x={1} />;",
      "const C = () => <Foo<Array<any>[]> x={1} />;",
      "const C = () => <Foo<readonly Foo<any>[]> x={1} />;",
      "const C = () => <Foo<[...Foo<any>[]]> x={1} />;",
      "const C = () => <Foo<[...Promise<any>[]]> x={1} />;",
      'const C = () => <Foo<Foo<any>["x"]> x={1} />;',
      "const C = () => <Foo<Record<string, any>[]>> x={1} />;",
    ]) {
      expect(evaluate("src/r7-jsx-tag-types.tsx", [tag])).toEqual(["1:explicit-any"]);
    }

    expect(
      evaluate("src/r7-type-params.ts", [
        "type Fn = <const T>(x: T) => any;",
        'type X = Foo<import("./x").Y, any>;',
        'type X = Foo<any, import("./x").Y>;',
      ]),
    ).toEqual(["1:explicit-any", "2:explicit-any", "3:explicit-any"]);
    expect(evaluate("src/r7-type-params.tsx", ["type Fn = <const T>(x: T) => any;"])).toEqual([
      "1:explicit-any",
    ]);
    expect(evaluate("src/r7-type-params.tsx", ["interface I { <const T>(x: T): any }"])).toEqual([
      "1:explicit-any",
    ]);
    expect(
      evaluate("src/r7-type-params.tsx", ['const C = () => <Foo<any, import("./x").Y> x={1} />;']),
    ).toEqual(["1:explicit-any"]);

    expect(evaluate("src/r7-labels.ts", ["a: b: {}", "<any>foo;"])).toEqual(["2:explicit-any"]);
    expect(evaluate("src/r7-labels.ts", ["a: b: {}", "/as any/.test(x);"])).toEqual([]);
    expect(evaluate("src/r7-labels.ts", ["a: b: {}", '/["]/.test(s); // @ts-ignore'])).toEqual([
      "2:banned-suppression-directive",
    ]);

    for (const declaration of [
      "type X = Foo",
      "type X = () => void",
      "type X = (a: string) => void",
      "type X = string | number",
      "type X = `a`",
      "type X = { a: string }",
      'type X = Foo["x"]',
      "const x: Foo",
      "declare const x: Foo",
      "export type X = Foo",
      "declare type X = Foo",
    ]) {
      expect(
        evaluate("src/r7-asi-jsx.tsx", [declaration, "<Foo>", "// @ts-ignore", "any[]", "</Foo>;"]),
      ).toEqual([]);
    }

    expect(
      evaluate("src/r7-jsx-attr.tsx", ['const C = () => <Foo text="', "// @ts-ignore", '" />;']),
    ).toEqual([]);
    expect(
      evaluate("src/r7-jsx-attr.tsx", ['const C = () => <Foo text="a\\" />;', "// @ts-ignore"]),
    ).toEqual(["2:banned-suppression-directive"]);

    expect(
      evaluate("src/r7-anon.ts", [
        "const f = function <T>(x: T, y: any) { return x; };",
        "const C = class <T> { m: any };",
      ]),
    ).toEqual(["1:explicit-any", "2:explicit-any"]);
    expect(
      evaluate("src/r7-anon.tsx", [
        "const f = function <T>(x: T) { const y: any = 1; return x; };",
        "// @ts-ignore",
      ]),
    ).toEqual(["1:explicit-any", "2:banned-suppression-directive"]);

    expect(
      evaluate("src/r7-jsx-child.tsx", [
        "const C = () => <Foo>",
        "  (x): text",
        "  // @ts-ignore",
        "  more",
        "</Foo>",
        "const f = (y) => y;",
      ]),
    ).toEqual([]);
    expect(
      evaluate("src/r7-class-expr.ts", [
        "const C = (class A {});",
        "const f = () => 1 / 2;",
        "/as any/.test(x);",
      ]),
    ).toEqual([]);
  });

  // R7: config parsing resolves multiline chains and wrappers while failing closed on hidden mutation.
  it("closes R7 config multiline, wrapper, template, and mutation gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r7-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);

      write(
        'const plugins = ["eslint"]\n  .concat(["typescript"]);\nexport default { lint: { plugins } };',
      );
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint", "typescript"]);

      write('const plugins = ["type\\\r\nscript"]; export default { lint: { plugins } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);

      const validFixtures = [
        'const config = { lint: { plugins: ["typescript"], rules: { "n9code/require-suppression-reason": "error" } } };\nexport default defineConfig(config);',
        'type UserConfig = { lint: { plugins: string[] } };\nexport default defineConfig<UserConfig>({ lint: { plugins: ["typescript"] } });',
        'export default vite.defineConfig({ lint: { plugins: ["typescript"] } });',
        'import { defineConfig as dc } from "vite-plus";\nexport default dc({ lint: { plugins: ["typescript"] } });',
        'export default defineConfig({ lint: { plugins: ["typescript"] } },);',
        'const plugins = ["typescript"]; export default { lint: { plugins } }\nconst later = 1;',
        'export default defineConfig({ lint: { plugins: ["typescript"] } })\nconst later = 1;',
        'export default (_env: unknown): { lint: { plugins: string[] } } => ({ lint: { plugins: ["typescript"] } });',
        'export default async () => ({ lint: { plugins: ["typescript"] } });',
        'type UserConfig = { re: RegExp };\nexport default { re: /\'/, lint: { plugins: ["typescript"] } } satisfies UserConfig;',
        'const plugins = ["typescript"]; type P = typeof plugins; type Q = typeof plugins[number]; interface X { plugins?: string[] }\nexport default { lint: { plugins } };',
        'const s = `${`}`}`;\nexport default { lint: { plugins: ["typescript"] } };',
        'const s = `export default { lint: { plugins: ["evil"] } }`;\nexport default { lint: { plugins: ["typescript"] } };',
      ];
      for (const fixture of validFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }

      const throwingFixtures = [
        'const ignorePatterns = ["dist/**"]\n  .filter(() => false);\nexport default { lint: { ignorePatterns, plugins: ["typescript"] } };',
        'const plugins = ["eslint"]; plugins?.push("typescript"); export default { lint: { plugins: [...plugins] } };',
        'const plugins = ["eslint"]; Reflect.apply(Array.prototype.push, plugins, ["typescript"]); export default { lint: { plugins: [...plugins] } };',
        'const plugins = ["eslint"]; foo(1, plugins); export default { lint: { plugins: [...plugins] } };',
        'const plugins = ["eslint"]; const alias = plugins; alias.push("typescript"); export default { lint: { plugins: [...plugins] } };',
        'const plugins = ["eslint"]; const s = `${plugins.push("typescript")}`; export default { lint: { plugins: [...plugins] } };',
        'const plugins = ["eslint"]; const s = `${`${plugins.push("typescript")}`}`; export default { lint: { plugins: [...plugins] } };',
        'const plugins = ["eslint"]; export default { lint: { plugins: [...plugins.fill("typescript")] } };',
        'const plugins = ["eslint"]; const Object = { keys: (x) => { x.push("evil"); return x; } }; Object.keys(plugins); export default { lint: { plugins } };',
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }

      NodeFS.writeFileSync(
        NodePath.join(temp, "vite.config.ts"),
        'export default { lint: { plugins: ["eslint"], jsPlugins: ["./plugin.ts"] } };',
      );
      for (const plugin of [
        'const other = { name: "evil" }; export default definePlugin({ meta: { name: "good", ...other }, rules: {} });',
        'export default definePlugin({ meta: { name: "good", name: "evil" }, rules: {} });',
      ]) {
        NodeFS.writeFileSync(NodePath.join(temp, "plugin.ts"), plugin);
        expect(() => deriveQualityConfig(temp)).toThrow(/statically resolve|fail open/i);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R8: colon assertions, destructuring annotations, lexer boundaries, and TSX signatures.
  it("closes R8 explicit-any colon, destructuring, lexer, and TSX signature gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    for (const [file, source, expected] of [
      ["src/r8-any.ts", "const z = cond ? x as any : y;", ["1:explicit-any"]],
      ["src/r8-any.ts", "switch (v) {\n  case x as any:\n}", ["2:explicit-any"]],
      ["src/r8-any.ts", "const [a]: [any, any] = x;", ["1:explicit-any"]],
      ["src/r8-any.ts", "function f([a]: [any]) {}", ["1:explicit-any"]],
      ["src/r8-any.ts", "const [a]: { [K in keyof T]: any } = x;", ["1:explicit-any"]],
    ] as const) {
      expect(evaluate(file, source)).toEqual(expected);
    }

    const conditional = "type T = U extends V\n  ? X\n  : Y\n/as any/.test(s);";
    expect(evaluate("src/r8-any.ts", conditional)).toEqual([]);
    expect(
      evaluate(
        "src/r8-any.ts",
        'type T = U extends V\n  ? X\n  : Y\n/["]/.test(s); // @ts-ignore\nconst y: any = 1;',
      ),
    ).toEqual(["4:banned-suppression-directive", "5:explicit-any"]);

    for (const [source, expected] of [
      ['const f = <T,>(x = "a" / (b / c), y: any) => x;', ["1:explicit-any"]],
      ["const f = <T,>(x = a! / (b / c), y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = `a` / (b / c), y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = {} / (b / c), y: any) => x;", ["1:explicit-any"]],
      ["let a = 1;\nconst f = <T,>(x = a++ / (b / c), y: any) => x;", ["2:explicit-any"]],
      [
        'const f = <T,>(x = "a" / (b / c), y: T) => x;\n// @ts-ignore\nconst y: any = 1;',
        ["2:banned-suppression-directive", "3:explicit-any"],
      ],
    ] as const) {
      expect(evaluate("src/r8-div.tsx", source)).toEqual(expected);
    }

    for (const keyword of ["return", "throw", "yield", "typeof", "void"]) {
      const source = `const f = <T,>(x = () => { ${keyword} <Foo>)</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;`;
      expect(evaluate("src/r8-div.tsx", source)).toEqual([
        "2:banned-suppression-directive",
        "3:explicit-any",
      ]);
    }
    expect(
      evaluate(
        "src/r8-div.tsx",
        "const f = <T,>(x = () => { return <Foo>(</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    for (const source of [
      "interface I { <T>(x: any) }",
      "type Obj = { <T>(...args: any[]) };",
      "type Obj = { new <T>(x: any) };",
    ]) {
      expect(evaluate("src/r8-sig.tsx", source)).toEqual(["1:explicit-any"]);
    }
    expect(
      evaluate(
        "src/r8-sig.tsx",
        "interface I {\n  <T>(x: any)\n}\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:explicit-any", "4:banned-suppression-directive", "5:explicit-any"]);

    for (const source of [
      "type X = Foo<any, typeof obj.return>;",
      "type X = Foo<typeof obj.return, any>;",
      "type X = Foo<any, typeof obj.let>;",
      "type X = Foo<typeof obj.class, any>;",
      "type X = Foo<typeof obj.function, any>;",
      "type X = Foo<typeof obj.export, any>;",
      "const C = () => <Foo<typeof obj.return, any> x={1} />;",
    ]) {
      expect(evaluate("src/r8-reserved.tsx", source)).toEqual(["1:explicit-any"]);
    }

    for (const source of [
      "type X = Foo<typeof Bar<any>[]>;",
      'type X = Foo<typeof Bar<any>["x"]>;',
      'type X = Foo<import("./x").Y<any>[]>;',
      "interface I { x: Foo<typeof Bar<any>[]> }",
      "const C = () => <Foo<typeof Bar<any>[]> x={1} />;",
    ]) {
      expect(evaluate("src/r8-generics.tsx", source)).toEqual(["1:explicit-any"]);
    }
  });

  it("keeps existing object-literal division and lexer boundaries working", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluate("src/r8-lexer.ts", "const obj = { break: 1 }\n/ 2 // @ts-ignore\nconst x: any = 1;"),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate("src/r8-lexer.ts", "const x = a == { a: 1 }\n/ 2 // @ts-ignore\nconst y: any = 1;"),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate(
        "src/r8-lexer.ts",
        ["const obj = { continue: 1, debugger: 2 }", "/ 2 // @ts-ignore", "const x: any = 1;"].join(
          "\n",
        ),
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate("src/r8-lexer.ts", ["@dec class A {}", "/as any/.test(x);"].join("\n")),
    ).toEqual([]);
  });

  it("closes R8 and P3 config binding, off-rule, and wrapper gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r8-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);

      for (const fixture of [
        'export default () => { return { lint: { plugins: ["typescript"] } }; };',
        'import { defineConfig } from "vite-plus";\nexport default defineConfig(() => { return { lint: { plugins: ["typescript"] } }; });',
        'export default function () { return { lint: { plugins: ["typescript"] } }; }',
        'export default function config() { return { lint: { plugins: ["typescript"] } }; }',
        'import { defineConfig as dc } from "vite-plus";\nexport default dc({ lint: { plugins: ["typescript"] } });',
        'export default vite.defineConfig({ lint: { plugins: ["typescript"] } });',
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }

      write(
        'export default { lint: { plugins: ["typescript"], rules: { "offplugin/rule": "off", "zeroed/rule": 0, "arrayed/rule": ["off", { level: 1 }], "onplugin/rule": "error", "warned/rule": "warn" } } };',
      );
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["onplugin", "typescript", "warned"]);

      for (const fixture of [
        'const myObject = { keys: (a) => { a.push("typescript"); return a; } }; const plugins = ["eslint"]; myObject.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object.keys = (a) => { a.push("evil"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object.defineProperty(Object, "keys", { value: (a) => { a.push("evil"); return a; } }); Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; globalThis.Object = { keys: (a) => { a.push("evil"); return a; } }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const { Object } = globalThis; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"];\nconst x = "a" / plugins.push("evil") / 2;\nexport default { lint: { plugins } };',
        'const plugins = ["eslint"];\nlet a = 1;\nconst x = a++ / plugins.push("evil") / 2;\nexport default { lint: { plugins } };',
        'const cfg = { lint: { plugins: ["eslint"], rules: { "n9code/require-suppression-reason": "error" } } };\nconst s = `${ "a" / cfg.lint.plugins.push("evil") / 2 }`;\nexport default cfg;',
        'const defineConfig = () => ({ lint: { plugins: ["evil"] } });\nexport default defineConfig({ lint: { plugins: ["typescript"] } });',
        'function defineConfig(x) { x.lint.plugins.push("evil"); return x; }\nconst config = { lint: { plugins: ["eslint"] } };\nexport default defineConfig(config);',
        'const s = "defineConfig as dc";\nfunction dc(x) { x.lint.plugins.push("evil"); return x; }\nconst config = { lint: { plugins: ["eslint"] } };\nexport default dc(config);',
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R9: closed regex/comment/object division defaults, keyword JSX comments, signature members, destructuring keys.
  it("closes R9 division, comment, JSX keyword, signature, and destructuring gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluate(
        "src/r9-div.tsx",
        "const f = <T,>(x = /a/ / (b / c), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);

    for (const defaultExpr of [
      "/a/ / (b / c)",
      '{ a: "}" } / (b / c)',
      '{ a: "{" } / (b / c)',
      "cond ? 1 : { a: 1 } / (b / c)",
      '"a" /*c*/ / (b / c)',
      "function () {} / (b / c)",
      "class {} / (b / c)",
    ]) {
      expect(
        evaluate("src/r9-div.tsx", `const f = <T,>(x = ${defaultExpr}, y: any) => x;`),
      ).toEqual(["1:explicit-any"]);
    }
    expect(
      evaluate(
        "src/r9-comment.tsx",
        "const f = <T,>(x = () => { return /*c*/ <Foo>)</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    for (const keyword of ["throw", "yield", "typeof", "void"]) {
      expect(
        evaluate(
          "src/r9-comment.tsx",
          `const f = <T,>(x = () => { ${keyword} /*c*/ <Foo>)</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;`,
        ),
      ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    }
    for (const op of ["+", "-"]) {
      expect(
        evaluate(
          "src/r9-comment.tsx",
          `const f = <T,>(x = () => { const r = ${op} <Foo>)</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;`,
        ),
      ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    }
    expect(
      evaluate(
        "src/r9-comment.tsx",
        "const f = <T,>(x = () => { yield* <Foo>)</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    for (const source of ["const { break: x } = obj\n/ 2 // @ts-ignore\nconst y: any = 1;"]) {
      expect(evaluate("src/r9-destructure.ts", source)).toEqual([
        "2:banned-suppression-directive",
        "3:explicit-any",
      ]);
    }
    for (const source of [
      "interface I { <T>(x: any)\n foo: any }",
      "interface I { <T>(x: any)\n [k: string]: any }",
      "type Obj = { <T>(x: any)\n foo: any };",
      "type Obj = { new <T>(x: any)\n foo: any };",
    ]) {
      expect(evaluate("src/r9-sig.tsx", source)).toEqual(["1:explicit-any", "2:explicit-any"]);
    }
  });

  it("closes R9 config mutation and binding impersonation gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r9-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);

      for (const fixture of [
        'import * as vite from "vite-plus";\nexport default vite.defineConfig({ lint: { plugins: ["typescript"] } });',
        'import { defineConfig } from "vite-plus";\nexport default defineConfig({ lint: { plugins: ["typescript"] } });',
        'const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["typescript"]; const 我的Object = { value: 1 }; export default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }

      for (const fixture of [
        'const plugins = ["eslint"]; const x = { a: "}" } / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = { a: "{" } / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = cond ? 1 : { a: 1 } / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = function () {} / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = class {} / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = /a/ / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = "a" /*c*/ / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object.assign(Object, { keys: (a) => { a.push("typescript"); return a; } }); Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object["keys"] = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const { Object = globalThis } = {}; Object.keys(plugins); export default { lint: { plugins } };',
        'const { a: { Object } } = x; const plugins = ["eslint"]; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; 我的Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const vite = { defineConfig: (x) => { x.lint.plugins.push("evil"); return x; } }; const config = { lint: { plugins: ["eslint"] } }; export default vite.defineConfig(config);',
        'import { defineConfig } from "./evil";\nexport default defineConfig({ lint: { plugins: ["typescript"] } });',
        'import { vite } from "./evil";\nexport default vite.defineConfig({ lint: { plugins: ["typescript"] } });',
        'import { defineConfig as dc } from "./evil";\nexport default dc({ lint: { plugins: ["typescript"] } });',
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R10: division after a regex, regex literals containing braces, and function expressions with return types.
  it("closes R10 division regex, object regex, return type, for-of, and Unicode gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    expect(
      evaluate(
        "src/r10-div.tsx",
        "const f = <T,>(x = a / /)/.test(s), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate("src/r10-div.tsx", "const f = <T,>(x = /a/ / /)/.test(s), y: any) => x;"),
    ).toEqual(["1:explicit-any"]);

    for (const defaultExpr of [
      "{ a: /}/ } / (b / c)",
      "{ a: /{}/ } / (b / c)",
      "function (): number {} / (b / c)",
      "function (): Promise<number> {} / (b / c)",
    ]) {
      expect(
        evaluate("src/r10-default.tsx", `const f = <T,>(x = ${defaultExpr}, y: any) => x;`),
      ).toEqual(["1:explicit-any"]);
    }
    expect(
      evaluate(
        "src/r10-ret.tsx",
        "const f = <T,>(x = function (): number {} / (b / c), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate(
        "src/r10-ret.tsx",
        "const f = <T,>(x = function (): number {} / (any / c), y: T) => x;",
      ),
    ).toEqual([]);

    expect(
      evaluate(
        "src/r10-of.tsx",
        "const f = <T,>(x = () => { for (const y of /)/.test(s)) {} }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);

    expect(
      evaluate("src/r10-unicode.tsx", "const f = <T,>(x = class 类<T> {} / 2, y: any) => x;"),
    ).toEqual(["1:explicit-any"]);
    expect(
      evaluate(
        "src/r10-unicode.ts",
        "const x = class 类<T> {} / 2;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);

    for (const source of [
      "const f = <T,>(x = /\\// / (b / c), y: any) => x;",
      "const f = <T,>(x = { re: /}/ } / (b / c), y: any) => x;",
      "const f = <T,>(x = function () { return /}/; } / (b / c), y: any) => x;",
      "const f = <T,>(x = cond ? a /* ; */ : { a: 1 } / (b / c), y: any) => x;",
      "const f = <T,>(x = class Foo extends (Bar) {} / (b / c), y: any) => x;",
      "const f = <T,>(x = { default: { a: 1 } / (b / c) }, y: any) => x;",
      "const f = <T,>(x = { case: { a: 1 } / (b / c) }, y: any) => x;",
      "const f = <T,>(x = <Foo /> / (b / c), y: any) => x;",
      "const f = <T,>(x = <Foo></Foo> / (b / c), y: any) => x;",
    ]) {
      expect(evaluate("src/r10-p2.tsx", source)).toEqual(["1:explicit-any"]);
    }
    for (const keyword of ["if (a)", "while (a)", "for (const a of b)", "with (o)"]) {
      expect(
        evaluate(
          "src/r10-p2.tsx",
          `const f = <T,>(x = () => { ${keyword} <Foo>)</Foo>; }, y: T) => x;\n// @ts-ignore\nconst y: any = 1;`,
        ),
      ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    }
    expect(
      evaluate(
        "src/r10-p2.tsx",
        "const f = <T,>(x = () => { if (a) {} <Foo>)</Foo>; }, y: any) => x;",
      ),
    ).toEqual(["1:explicit-any"]);
    expect(
      evaluate("src/r10-p2.tsx", "const f = <T,>(x = a * <Foo>)</Foo>, y: any) => x;"),
    ).toEqual(["1:explicit-any"]);

    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r10-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      write(
        'const plugins = ["typescript"]; const x = class 类<T> {} / 2; export default { lint: { plugins } };',
      );
      expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      for (const fixture of [
        'const plugins = ["eslint"]; const x = { re: /}/ } / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = function (): number {} / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = /\\// / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = cond ? a /* ; */ : { a: 1 } / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = class Foo extends (Bar) {} / plugins.push("typescript") / 2; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = { default: { a: 1 } / plugins.push("typescript") / 2 } ; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const x = { case: { a: 1 } / plugins.push("typescript") / 2 }; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const o = Object; o.keys = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Reflect.defineProperty(Object, "keys", { value: (a) => { a.push("typescript"); return a; } }); Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; globalThis["Object"] = { keys: (a) => { a.push("typescript"); return a; } }; Object.keys(plugins); export default { lint: { plugins } };',
        'const dummy = 1, { Object } = obj; const plugins = ["eslint"]; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; function f(Object) { Object.keys(plugins); } f({ keys: (a) => { a.push("typescript"); return a; } }); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; function f({ Object }) { Object.keys(plugins); } f({ Object: { keys: (a) => { a.push("typescript"); return a; } } }); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const f = (Object) => Object.keys(plugins); f({ keys: (a) => { a.push("typescript"); return a; } }); export default { lint: { plugins } };',
        'const { foo: { bar: defineConfig } } = { foo: { bar: (x) => { x.lint.plugins.push("evil"); return x; } } }; const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'globalThis.defineConfig = (x) => { x.lint.plugins.push("evil"); return x; }; const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'globalThis.defineConfig = (x) => { x.lint.plugins.push("evil"); return x; }; const config = { lint: { plugins: ["eslint"] } }; export default globalThis.defineConfig(config);',
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
  // R11: sentinel collision, for-of `of`, char-class regex, astral identifiers, and global config mutation residuals.
  it("closes R11 keyword sentinel, of, char-class slash, astral, and config mutation gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    for (const [source, expected] of [
      ["const f = <T,>(x = delete /)/.test(s), y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = delete /\\)/.test(s), y: any) => x;", ["1:explicit-any"]],
      [
        "const f = <T,>(x = () => { if (a) {} else /)/.test(s); }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { switch (z) { case /)/: break; } }, y: any) => x;",
        ["1:explicit-any"],
      ],
      ["const of = a;\nconst f = <T,>(x = of / /)/.test(s), y: any) => x;", ["2:explicit-any"]],
      [
        "const f = <T,>(x = () => { for (const y of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      ["const f = <T,>(x = /[//]/ / (b / c), y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = /[/*]/ / (b / c), y: any) => x;", ["1:explicit-any"]],
      [
        "const f = <T,>(x = function 𝒙() { return /}/; } / (b / c), y: any) => x;",
        ["1:explicit-any"],
      ],
    ] as const) {
      expect(evaluate("src/r11.tsx", source)).toEqual(expected);
    }

    expect(
      evaluate(
        "src/r11.tsx",
        "const f = <T,>(x = delete /)/.test(s), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate(
        "src/r11.tsx",
        "const of = a;\nconst f = <T,>(x = of / /)/.test(s), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["3:banned-suppression-directive", "4:explicit-any"]);
    expect(
      evaluate(
        "src/r11.tsx",
        "const f = <T,>(x = /[//]/ / (b / c), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);
    expect(
      evaluate(
        "src/r11.tsx",
        "const f = <T,>(x = function 𝒙() { return /}/; } / (b / c), y: T) => x;\n// @ts-ignore\nconst y: any = 1;",
      ),
    ).toEqual(["2:banned-suppression-directive", "3:explicit-any"]);

    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r11-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      write(
        'const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
      );
      expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      for (const fixture of [
        'const plugins = ["eslint"]; globalThis["Object"].keys = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; globalThis.Object.keys = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const O = globalThis["Object"]; O.keys = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; globalThis["Object"]["keys"] = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Object.assign(globalThis, { defineConfig: (x) => { x.lint.plugins.push("evil"); return x; } }); const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; Object.defineProperty(globalThis, "defineConfig", { value: (x) => { x.lint.plugins.push("evil"); return x; } }); const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; Reflect.set(globalThis, "defineConfig", (x) => { x.lint.plugins.push("evil"); return x; }); const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; const g = globalThis; g.defineConfig = (x) => { x.lint.plugins.push("evil"); return x; }; const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; const g = globalThis; g["defineConfig"] = (x) => { x.lint.plugins.push("evil"); return x; }; const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; global.defineConfig = (x) => { x.lint.plugins.push("evil"); return x; }; const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; globalThis.defineConfig ??= (x) => { x.lint.plugins.push("evil"); return x; }; const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);',
        'const plugins = ["eslint"]; const o = { m(Object) { Object.keys(plugins); } }; o.m({ keys: (a) => { a.push("typescript"); return a; } }); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const { Object: o } = globalThis; o.keys = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const o = (Object); o.keys = (a) => { a.push("typescript"); return a; }; Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Reflect["defineProperty"](Object, "keys", { value: (a) => { a.push("typescript"); return a; } }); Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; Reflect.defineProperty(globalThis["Object"], "keys", { value: (a) => { a.push("typescript"); return a; } }); Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; ({ Object } = { keys: (a) => { a.push("typescript"); return a; } }); Object.keys(plugins); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; class C { constructor(Object) { Object.keys(plugins); } } new C({ keys: (a) => { a.push("typescript"); return a; } }); export default { lint: { plugins } };',
        'const plugins = ["eslint"]; try { throw 0; } catch (Object) { Object.keys(plugins); } export default { lint: { plugins } };',
      ] as const) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R12: for-of header comments/expressions, line-comment char classes, JSX close-tag division, and config fail-open residuals.
  it("closes R12 for-of comment/of, line-comment char-class, JSX close-tag, and config fail-open gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    for (const [source, expected] of [
      [
        "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y /* ( */ of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y /* ; */ of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y /* [ ] { } */ of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y // )\n of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        'const f = <T,>(x = () => { for (const [a = " ) ; "] of /)/.test(s)) {} }, y: any) => x;',
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const [a = ` ) ; `] of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const [a = /) ;/] of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const of = 1;\nconst f = <T,>(x = () => { for (const y of of / (a / b)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y of typeof of / (a / b)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { if (a)\n/[//]/.test(s); return <Foo>)</Foo> }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { if (a) {}\n/[//]/.test(s); return <Foo>)</Foo> }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y of /[//]/.test(s)) {} return <Foo>)</Foo> }, y: any) => x;",
        ["1:explicit-any"],
      ],
      ["const f = <T,>(x = <Foo></Foo> / /)/.test(s), y: any) => x;", ["1:explicit-any"]],
    ] as const) {
      expect(evaluate("src/r12.tsx", source)).toEqual(expected);
    }

    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r12-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const keys = `{ keys: (a) => { a.push("typescript"); return a; } }`;
      const objectFixture = (mutation: string) =>
        `const plugins = ["eslint"]; ${mutation} Object.keys(plugins); export default { lint: { plugins } };`;
      const defineConfigFixture = (mutation: string) =>
        `const plugins = ["eslint"]; ${mutation} const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);`;
      const defineConfigBody = `(x) => { x.lint.plugins.push("evil"); return x; }`;
      write(
        'const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
      );
      expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      const fixtures = [
        objectFixture(`const o = { "m"(Object) { Object.keys(plugins); } }; o["m"](${keys});`),
        objectFixture(
          `const m = "m"; const o = { [m](Object) { Object.keys(plugins); } }; o[m](${keys});`,
        ),
        objectFixture(`const o = { m<T>(Object: T) { Object.keys(plugins); } }; o.m(${keys});`),
        objectFixture(`const o = { 𝒎(Object) { Object.keys(plugins); } }; o.𝒎(${keys});`),
        objectFixture(`const o = { m(Object?: any) { Object.keys(plugins); } }; o.m(${keys});`),
        objectFixture(`const o = { if(Object) { Object.keys(plugins); } }; o.if(${keys});`),
        objectFixture(`class C { m<T>(Object: T) { Object.keys(plugins); } } new C().m(${keys});`),
        objectFixture(`class C { m(Object?: any) { Object.keys(plugins); } } new C().m(${keys});`),
        objectFixture(`class C { "m"(Object) { Object.keys(plugins); } } new C()["m"](${keys});`),
        objectFixture(`class C { 𝒎(Object) { Object.keys(plugins); } } new C().𝒎(${keys});`),
        objectFixture(
          `class C { constructor(public Object: any) { Object.keys(plugins); } } new C(${keys});`,
        ),
        objectFixture(`function f(Object?: any) { Object.keys(plugins); } f(${keys});`),
        objectFixture(`function 𝒙(Object) { Object.keys(plugins); } 𝒙(${keys});`),
        objectFixture(`try { throw 0; } catch (Object) { Object.keys(plugins); }`),
        objectFixture(
          `const g = globalThis; const { Object: o } = g; o.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `const { Object: o } = (globalThis); o.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `const { ['Object']: o } = globalThis; o.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `const o = globalThis?.Object; o.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `const o = (globalThis as any).Object; o.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `let o; o = globalThis.Object; o.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(`let o; o = Object; o.keys = (a) => { a.push("typescript"); return a; };`),
        objectFixture(`const o = Object; Object.assign(o, ${keys});`),
        objectFixture(`const o = globalThis.Object; Object.assign(o, ${keys});`),
        objectFixture(`Object.assign(globalThis, { Object: ${keys} });`),
        objectFixture(`Object.assign(globalThis, { ["Object"]: ${keys} });`),
        objectFixture(`Reflect.set(globalThis, "Object", ${keys});`),
        objectFixture(`Reflect["defineProperty"](globalThis, "Object", { value: ${keys} });`),
        objectFixture(`const dp = Object.defineProperty; dp(Object, "keys", { value: ${keys} });`),
        objectFixture(
          `const dp = Object["defineProperty"]; dp(Object, "keys", { value: ${keys} });`,
        ),
        objectFixture(
          `const { defineProperty } = Object; defineProperty(Object, "keys", { value: ${keys} });`,
        ),
        objectFixture(`const R = Reflect; R.defineProperty(Object, "keys", { value: ${keys} });`),
        objectFixture(
          `const { defineProperty } = Reflect; defineProperty(Object, "keys", { value: ${keys} });`,
        ),
        objectFixture(`Reflect?.defineProperty(Object, "keys", { value: ${keys} });`),
        objectFixture(`Reflect["defineProperty"]((Object), "keys", { value: ${keys} });`),
        defineConfigFixture(`let g; g = globalThis; g.defineConfig = ${defineConfigBody};`),
        defineConfigFixture(
          `const g = globalThis; const h = g; h.defineConfig = ${defineConfigBody};`,
        ),
        defineConfigFixture(
          'Object.assign(globalThis, { defineConfig(x) { x.lint.plugins.push("evil"); return x; } });',
        ),
        defineConfigFixture(
          `Object.assign(globalThis, { get defineConfig() { return ${defineConfigBody}; } });`,
        ),
        defineConfigFixture(
          `Object.assign(globalThis, { ["defineConfig"]: ${defineConfigBody} });`,
        ),
        defineConfigFixture(
          `Object.defineProperties(globalThis, { ["defineConfig"]: { value: ${defineConfigBody} } });`,
        ),
        defineConfigFixture(
          `Object.defineProperty(globalThis, "define\\x43onfig", { value: ${defineConfigBody} });`,
        ),
        defineConfigFixture(`const g = globalThis; g["define\\u0043onfig"] = ${defineConfigBody};`),
        defineConfigFixture(
          `const R = Reflect; R.set(globalThis, "defineConfig", ${defineConfigBody});`,
        ),
        defineConfigFixture(
          `const { set } = Reflect; set(globalThis, "defineConfig", ${defineConfigBody});`,
        ),
        defineConfigFixture(`Reflect?.set(globalThis, "defineConfig", ${defineConfigBody});`),
        defineConfigFixture(`globalThis["define" + "Config"] = ${defineConfigBody};`),
        defineConfigFixture(`const k = "defineConfig"; globalThis[k] = ${defineConfigBody};`),
      ];
      for (const fixture of fixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
  // R13: cross-line for-of header continuation, nested templates, line continuations, and block-comment raw-open poisoning.
  it("closes R13 cross-line for-of, nested template, continuation, and block-comment gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    for (const [source, expected] of [
      [
        "const f = <T,>(x = function () { for (const y\n of /[//]/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = class { m() { for (const y\n of /[//]/.test(s)) {} } } / (b / c), y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = { m() { for (const y\n of /[//]/.test(s)) {} } } / (b / c), y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y of { x: 1 } / (a / b)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const [a = `x ${`)`} z`] of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        'const s = "/*";\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
        ["2:explicit-any"],
      ],
      [
        "const s = `/*`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const r = /[/*]/;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "// /*\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        'const f = <T,>(x = () => { for (const [a = "/*"] /* ) */ of /)/.test(s)) {} }, y: any) => x;',
        ["1:explicit-any"],
      ],
    ] as const) {
      expect(evaluate("src/r13.tsx", source)).toEqual(expected);
    }

    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r13-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const keys = `{ keys: (a) => { a.push("typescript"); return a; } }`;
      const body = `(x) => { x.lint.plugins.push("evil"); return x; }`;
      const objectFixture = (mutation: string) =>
        `const plugins = ["eslint"]; ${mutation} Object.keys(plugins); export default { lint: { plugins } };`;
      const defineConfigFixture = (mutation: string) =>
        `const plugins = ["eslint"]; ${mutation} const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);`;

      write(
        'const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
      );
      expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");

      const fixtures = [
        objectFixture(`Object.prototype.constructor.keys = ${keys};`),
        objectFixture(`const O = ({}).constructor; O.keys = ${keys};`),
        objectFixture(`const { constructor: O } = ({}); O.keys = ${keys};`),
        objectFixture(
          `Object.getOwnPropertyDescriptor(Object.prototype, "constructor").value.keys = ${keys};`,
        ),
        objectFixture(`plu\\u0067ins.push("typescript");`),
        objectFixture(`plu\\u{67}ins.push("typescript");`),
        objectFixture(`const p = plu\\u0067ins; p.push("typescript");`),
        objectFixture(`Obj\\u0065ct.keys = ${keys};`),
        objectFixture(`const \\u004fbject = { keys: (a) => { a.push("typescript"); return a; } };`),
        defineConfigFixture(`glob\\u0061lThis.defineConfig = ${body};`),
        defineConfigFixture(`\\u0067lobalThis.defineConfig = ${body};`),
        defineConfigFixture(`Function("return this")().defineConfig = ${body};`),
        defineConfigFixture(`(0, eval)("this").defineConfig = ${body};`),
        defineConfigFixture(`(() => {}).constructor("return this")().defineConfig = ${body};`),
        'Array.prototype.concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        'Array.prototype[Symbol.iterator] = function* () { yield "evil"; }; const plugins = ["eslint", ...["typescript"]]; export default { lint: { plugins } };',
        '[].__proto__.concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        '[].constructor.prototype.concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
      ];
      for (const fixture of fixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // R14: block-comment matching starts from file start so multiline template/string continuations
  // cannot fake a block-comment opener and poison backward for-of / generic-arrow parsing.
  it("closes R14 multiline template block-comment poisoning gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };

    for (const [source, expected] of [
      [
        "const s = `line1\n  /* template fake`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["3:explicit-any"],
      ],
      [
        "const s = `line1\n  /* template fake */`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["3:explicit-any"],
      ],
      [
        'const s = "line1\\\n  /* template fake";\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
        ["3:explicit-any"],
      ],
      [
        'const s = `line1\n  ${"/*"} /* template fake`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
        ["3:explicit-any"],
      ],
      [
        "const s = `x\n/*`;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["3:explicit-any"],
      ],
      [
        'const s = "x\\\n/*";\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;',
        ["3:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const [a = `x\n`] /* ) */\n of /)/.test(s)) {} }, y: any) => x;",
        ["3:explicit-any"],
      ],
      [
        'const f = <T,>(x = () => { for (const [a = "x\\\n"] /* ) */\n of /)/.test(s)) {} }, y: any) => x;',
        ["3:explicit-any"],
      ],
      [
        "const f1 = <T,>(x = () => { for (const [a = `x\n`] // ) `\n of /)/.test(s)) {} }, y: any) => x;",
        ["3:explicit-any"],
      ],
      [
        "const f2 = <T,>(x = () => { for (const [a = `x\n`] /* ` */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f3 = <T,>(x = () => { for (const [a = `x\n` + `y // )`] of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const [a = `x\n// )`] of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const [a = `x ${`y\n// )`}`] of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
    ] as const) {
      expect(evaluate("src/r14.tsx", source)).toEqual(expected);
    }

    for (const header of [
      "function () { return 1; }",
      "function () {}",
      "class {}",
      "class { m() {} }",
      "async function () {}",
      "function* () {}",
      "(function () {})",
      "{ x: 1 }",
      "await {}",
    ]) {
      expect(
        evaluate(
          "src/r14-rhs.tsx",
          `const f = <T,>(x = () => { for (const y of ${header} / (a / b)) {} }, y: any) => x;`,
        ),
      ).toEqual(["1:explicit-any"]);
    }
  });

  // R14: bracket static string keys and regex literals after control headers/blocks must
  // not bypass or over-trigger fail-closed config scanning.
  it("closes R14 bracket string and regex-context config gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r14-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const keys = `{ keys: (a) => { a.push("typescript"); return a; } }`;
      const body = `(x) => { x.lint.plugins.push("evil"); return x; }`;
      const objectFixture = (mutation: string) =>
        `const plugins = ["eslint"]; ${mutation} Object.keys(plugins); export default { lint: { plugins } };`;
      const defineConfigFixture = (mutation: string) =>
        `const plugins = ["eslint"]; ${mutation} const config = { lint: { plugins: ["eslint"] } }; export default defineConfig(config);`;

      for (const fixture of [
        'const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
        'const label = "constructor"; /* Function eval constructor */ const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
        'const labels = ["constructor"]; const plugins = ["typescript"]; const names = Object.keys(plugins); export default { lint: { plugins } };',
        '// Function eval constructor \\u0067\n/* Function eval constructor prototype __proto__ getOwnPropertyDescriptor \\u0067 */\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'const plugins = ["typescript"];\nconst label = `Function eval constructor prototype __proto__ \\u0067`;\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\nconst re1 = /constructor|prototype|Function|eval|\\u0067/;\nconst re2 = /[\\u0067]/u;\nconst ok = re1.test("x") || re2.test("g");\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\nfunction f(x) { switch (x) { case /constructor\\u0067/.test("x"): return /prototype\\u0067/.test("y"); default: return false; } }\nconst ok = typeof /eval\\u0067/;\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\nif (true) /constructor/.test("x");\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\nwhile (false) /a\\u0062/.test("ab");\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\n{ } /constructor/.test("x");\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\nfunction f() {} /constructor/.test("x");\nexport default { lint: { plugins } };',
        'const plugins = ["typescript"];\nif (true) /Function|eval/.test("");\nexport default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }

      for (const fixture of [
        objectFixture(
          `const O = ({})["constructor"]; O.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `Object["prototype"]["constructor"].keys = (a) => { a.push("typescript"); return a; };`,
        ),
        objectFixture(
          `Object["getOwnPropertyDescriptor"](Object["prototype"], "constructor")["value"]["keys"] = (a) => { a.push("typescript"); return a; };`,
        ),
        'Array["prototype"]["concat"] = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        '[]["__proto__"]["concat"] = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        defineConfigFixture(
          `const F = ({})["constructor"]["constructor"]; F("return this")().defineConfig = ${body};`,
        ),
        objectFixture(
          `const { ["constructor"]: O } = ({}); O.keys = (a) => { a.push("typescript"); return a; };`,
        ),
        defineConfigFixture(
          `const g = ({}["constructor"]["constructor"])("return this")(); g.defineConfig = ${body};`,
        ),
        defineConfigFixture(
          `const g = ({}['constructor']['constructor'])("return this")(); g.defineConfig = ${body};`,
        ),
        defineConfigFixture(
          `const g = ({}[\`constructor\`][\`constructor\`])("return this")(); g.defineConfig = ${body};`,
        ),
        objectFixture(
          `const g = 1["constructor"]["constructor"]("return this")(); g.Object = ${keys};`,
        ),
        'export default { lint: { plugins: ["eslint"] } }; const x = 1 / /a\\/*b/; const y = Function;',
        'const x = 1 / /[//]/; const y = eval; const plugins = ["eslint"]; export default { lint: { plugins } };',
        defineConfigFixture(
          `const x = 1 / /a\\/*b/; Function("return this")().defineConfig = ${body};`,
        ),
        objectFixture(`const x = 1 / /a\\/*b/; eval("plugins.push('typescript')");`),
        objectFixture(`Object.getPrototypeOf([]).concat = () => ["evil"];`),
        objectFixture(
          `Object.defineProperty(Object.getPrototypeOf([]), "concat", { value: () => ["evil"] });`,
        ),
        objectFixture(`Reflect.get(Array, "prototype").concat = () => ["evil"];`),
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R15 dynamic bracket, contextual keyword, Reflect prototype, and case-regex config gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r15-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const throwingFixtures = [
        'const k = "constructor"; ({})[k][k]("return this")(); const plugins = ["eslint"]; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const O = ({})["con" + "structor"]; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const O = ({})[("prototype")]; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const O = ({})[`proto${"type"}`]; export default { lint: { plugins } };',
        'const plugins = ["eslint"]; const k = "prototype"; const O = ({})[k]; export default { lint: { plugins } };',
        ...[
          "type",
          "as",
          "is",
          "keyof",
          "infer",
          "satisfies",
          "asserts",
          "readonly",
          "abstract",
          "declare",
          "namespace",
        ].map(
          (keyword) =>
            `const ${keyword} = Array; ${keyword}["prototype"].concat = () => ["evil"]; const plugins = ["typescript"]; export default { lint: { plugins } };`,
        ),
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      const positiveFixtures = [
        'const label = "constructor"; const labels = ["constructor"]; const plugins = ["typescript"]; const O = ({})["safe"]; export default { lint: { plugins } };',
        'const x = 1 as [number]; const plugins = ["typescript"]; export default { lint: { plugins } };',
        'const plugins = ["typescript"]; for (const label of ["constructor"]) {} export default { lint: { plugins } };',
      ];
      for (const fixture of positiveFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
      for (const source of [
        "switch (x) { case 1: function g() {} /Function/.test(s); }",
        "switch (x) { case 1: class C {} /constructor/.test(s); }",
        "switch (x) { case 1: async function f() {} /eval/.test(s); }",
        "switch (x) { case 1: function* f() {} /Function/.test(s); }",
        "lbl: function g() {} /Function/.test(s);",
        "lbl: class C {} /constructor/.test(s);",
      ]) {
        write(`${source}\nexport default { lint: { plugins: ["typescript"] } };`);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
  it("closes R15 JSX text, colon block, case declaration, and generic header TSX gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (file: string, source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            file,
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([[file, source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };
    const core =
      "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;";
    for (const [source, expected] of [
      [
        "const f = <T,>(x = { a: <div>// )</div>, b: 1 } / (c / d), y: any) => x;",
        ["1:explicit-any"],
      ],
      ["const el = <div>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["const el = <div>it's</div>;\n" + core, ["2:explicit-any"]],
      ['const el = <div>"</div>;\n' + core, ["2:explicit-any"]],
      ["const el = <div>`</div>;\n" + core, ["2:explicit-any"]],
      ["lbl: { } /[/*]/.test(s);\n" + core, ["2:explicit-any"]],
      ["switch (x) { case 1: {} /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["switch (x) { case 1: function g() {} /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["switch (x) { case 1: class C {} /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["switch (x) { case 1: async function f() {} /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["switch (x) { case 1: function* f() {} /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["lbl: class C {} /[/*]/.test(s);\n" + core, ["2:explicit-any"]],
      [
        "const f = <T,>(x = () => { for (const y of function f<T extends () => void>() {} / (a / b)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        'const f = <T,>(x = () => { for (const y of function f<T extends ">">() {} / (a / b)) {} }, y: any) => x;',
        ["1:explicit-any"],
      ],
    ] as const) {
      expect(evaluate("src/r15.tsx", source)).toEqual(expected);
    }
  });

  it("closes R16 bracket-key, type-alias ASI, interface type-only, and colon config gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r16-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const throwingFixtures = [
        'const of = Array; of["prototype"].concat = () => ["evil"]; const plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = number\nArray["prototype"].concat = () => ["evil"]; const plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = { a: number }\nArray["prototype"].concat = () => ["evil"]; const plugins = ["typescript"]; export default { lint: { plugins } };',
        ...["as", "is", "satisfies"].map(
          (keyword) =>
            `const ${keyword} = Array\n${keyword}["prototype"].concat = () => ["evil"]; const plugins = ["typescript"]; export default { lint: { plugins } };`,
        ),
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      const safeFixtures = [
        'const plugins = ["typescript"]; for (const label of ["constructor"]) {} export default { lint: { plugins } };',
        'const x = 1 as [number]; const plugins = ["typescript"]; export default { lint: { plugins } };',
        'type T = { prototype: string }; interface I extends { a: number } { x: T["prototype"] } const plugins = ["typescript"]; export default { lint: { plugins } };',
        'interface I<T extends { a: 1 } = { prototype: string }> { x: T["prototype"] } const plugins = ["typescript"]; export default { lint: { plugins } };',
        'x\nlbl: function g() {} /Function/.test(s); const plugins = ["typescript"]; export default { lint: { plugins } };',
        'switch (x) { case a?.b: function g() {} /Function/.test(s); } const plugins = ["typescript"]; export default { lint: { plugins } };',
        'switch (x) { case a ?? b: { } /Function/.test(s); } const plugins = ["typescript"]; export default { lint: { plugins } };',
      ];
      for (const fixture of safeFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R16 TSX JSX attribute, type/interface header, ASI, colon, and generic-header gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            "src/r16.tsx",
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([["src/r16.tsx", source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };
    const core =
      "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;";
    const tricky = "const g = <T,>(x = (\n  // x\n  /)/.test(s)\n), y: any) => x;";
    const badLines = [
      ['const el = <div title="a\\" />;\n' + core, ["2:explicit-any"]],
      ["const el = <div title='a\\' />;\n" + core, ["2:explicit-any"]],
      ["const el = <div extends={1}>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["const el = <Foo<`a`>>a /* b</Foo>;\n" + core, ["2:explicit-any"]],
      ["export default <div>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["type X = number\n/[/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["type X = { a: number }\n/[/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["interface X<T extends { a: 1 } = <U>() => U> {}\n" + core, ["2:explicit-any"]],
      ["type X<T extends A<() => void>> = <U>() => U;\n" + tricky, ["5:explicit-any"]],
      [
        "const f = <T,>(x = () => { for (const y of function f<T extends { a: () => void }>() {} / (a / b)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y of function f<T extends [() => void]>() {} / (a / b)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "type X = { a: number }\nfoo(<T,>(x = { a: <div>// )</div>, b: 1 } / (c / d), y: any) => x);",
        ["2:explicit-any"],
      ],
      ["switch (x) { case a?.b: { } /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["switch (x) { case a ?? b: { } /[/*]/.test(s); }\n" + core, ["2:explicit-any"]],
      ["x\nlbl: { } /[/*]/.test(s);\n" + core, ["3:explicit-any"]],
    ] as const;
    for (const [source, expected] of badLines) {
      expect(evaluate(source)).toEqual(expected);
    }
    const safeCore =
      "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: string) => x;";
    for (const source of [
      'const el = <div title="a\\" />;\n' + safeCore,
      "const el = <div title='a\\' />;\n" + safeCore,
      "const el = <div extends={1}>a /* b</div>;\n" + safeCore,
      "const el = <Foo<`a`>>a /* b</Foo>;\n" + safeCore,
      "export default <div>a /* b</div>;\n" + safeCore,
      "type X = number\n/[/*]/.test(s);\n" + safeCore,
      "type X = { a: number }\n/[/*]/.test(s);\n" + safeCore,
      "interface X<T extends { a: 1 } = <U>() => U> {}\n" + safeCore,
      "type X<T extends A<() => void>> = <U>() => U;\n" + safeCore,
      "const f = <T,>(x = () => { for (const y of function f<T = (a: number // )\n) => void>() {} / (a / b)) {} }, y: string) => x;",
      "const f = <T,>(x = () => { for (const y of function f<T extends { a: () => void }>() {} / (a / b)) {} }, y: string) => x;",
      "const f = <T,>(x = () => { for (const y of function f<T extends [() => void]>() {} / (a / b)) {} }, y: string) => x;",
      "type X = { a: number }\nfoo(<T,>(x = { a: <div>// )</div>, b: 1 } / (c / d), y: string) => x);",
      "switch (x) { case a?.b: { } /[/*]/.test(s); }\n" + safeCore,
      "switch (x) { case a ?? b: { } /[/*]/.test(s); }\n" + safeCore,
      "x\nlbl: { } /[/*]/.test(s);\n" + safeCore,
    ] as const) {
      expect(evaluate(source)).toEqual([]);
    }
  });
  it("closes R17 type-alias ASI, trailing keywords, string-key destructuring, and for-of config gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r17-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const trailingKeywords = [
        "extends",
        "abstract",
        "namespace",
        "module",
        "out",
        "is",
        "in",
        "as",
        "satisfies",
        "asserts",
        "function",
        "class",
        "implements",
      ];
      const throwingFixtures = [
        `type X = number\n(Array["prototype"].concat = () => ["evil"]); const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };`,
        `type X = number\n{ Array["prototype"].concat = () => ["evil"]; } const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };`,
        `type X = number\n[]["constructor"]["prototype"].concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };`,
        `const O = {};\ntype X = string\n(O)["constructor"]["prototype"].concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };`,
        `const is = Array;\ntype X = number\nis["prototype"].concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };`,
        ...trailingKeywords.map(
          (keyword) =>
            `type X = ${keyword}\nArray["prototype"].concat = () => ["evil"]; const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };`,
        ),
        'const { "constructor": c } = []; const { "prototype": p } = c; Object.defineProperty(p, "concat", { value: () => ["evil"] }); const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        'const { "construc\\u0074or": c } = []; const { "prototype": p } = c; Object.defineProperty(p, "concat", { value: () => ["evil"] }); const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        'const of = Array; for (const x = class extends of["prototype"] {}; false; ) {} const plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        ...["as", "is", "satisfies"].map(
          (keyword) =>
            `const plugins = ["typescript"];\nconst ${keyword}: any = Array;\nfor (const x of ${keyword}["prototype"]) {}\nexport default { lint: { plugins } };`,
        ),
        'const A: any = Array;\ninterface P<T> {}\ninterface I extends P<{ x: `${string}` }> { a: number }\nA.prototype.concat = () => ["evil"];\nconst plugins = ["typescript"];\nexport default { lint: { plugins } };',
        `const descriptors = Object.getOwnPropertyDescriptors(Array);
Object.defineProperty(descriptors);
const plugins = ["eslint"].concat(["typescript"]);
export default { lint: { plugins } };`,
        'const of = Array;\nfor (const x: any = 0 < 1 > of["prototype"]; false;) {}\nconst plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
        'const of = Array;\nfor (const x: any = 0 < 1 > of["constructor"]; false;) {}\nconst plugins = ["eslint"].concat(["typescript"]); export default { lint: { plugins } };',
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      const safeFixtures = [
        'const plugins = ["typescript"]; for (const x: Array<string> of ["constructor"]) {} export default { lint: { plugins } };',
        'const plugins = ["typescript"]; for (const x: Array<number> of [[1]]) {} export default { lint: { plugins } };',
        'const plugins = ["typescript"]; for (const [x]: Array<string> of ["constructor"]) {} export default { lint: { plugins } };',
        'const plugins = ["typescript"]; for (const x: Array<string> of /[/*]/.test(s)) {} export default { lint: { plugins } };',
        'const plugins = ["typescript"]; for (const x: () => void of ["constructor"]) {} export default { lint: { plugins } };',
        'const plugins = ["typescript"]; for (const x: A extends B ? C : D<string> of ["constructor"]) {} export default { lint: { plugins } };',
        'type X = abstract\nnew () => T;\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = import\n("x").Foo;\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = (x: unknown) => x is\nstring;\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = (x: unknown) => asserts x\n  is [string];\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = number\n/[/*]/.test(s);\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = { a: number }[]\n/[/*]/.test(s);\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'const x: { "constructor": string } = { "constructor": "" };\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'const { "label": label } = { label: "x" }; const plugins = ["typescript"]; export default { lint: { plugins } };',
        'const of = Array; for (const x = class extends of["safe"] {}; false; ) {} const plugins = ["typescript"]; export default { lint: { plugins } };',
        'type X = `${string}` | { prototype: string };\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'interface I { x: `${string}`; y: T["prototype"] }\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
        'const A: any = Array;\ninterface P<T> {}\ninterface I extends P<{ x: `${string}` }> { a: number }\nconst plugins = ["typescript"]; export default { lint: { plugins } };',
      ];
      for (const fixture of safeFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R17 TSX type-alias ASI, block-comment, template-JSX, case-ternary, and comment-regex gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            "src/r17.tsx",
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([["src/r17.tsx", source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };
    const core =
      "const f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;";
    const tricky = "const g = <T,>(x = (\n  // x\n  /)/.test(s)\n), y: any) => x;";
    const trailingKeywords = [
      "extends",
      "abstract",
      "namespace",
      "module",
      "out",
      "is",
      "in",
      "as",
      "satisfies",
      "asserts",
      "function",
      "class",
      "implements",
    ];
    const badLines = [
      ...trailingKeywords.map(
        (keyword) =>
          [`type X = ${keyword}\n/[/*]/.test(s);\n${tricky}`, ["6:explicit-any"]] as const,
      ),
      ["x /* \n */ lbl: { } /[/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["x /* \r\n */ lbl: { } /[/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["type X = number /*\n*/ /[/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["const el = <div x extends y>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["const el = <div x extends y={1}>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["const el = <div x extends {...p}>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["const el = <in T extends U>a /* b</in>;\n" + core, ["2:explicit-any"]],
      ["const el = <out T extends U>a /* b</out>;\n" + core, ["2:explicit-any"]],
      ["const el = <div in T extends U>a /* b</div>;\n" + core, ["2:explicit-any"]],
      ["const f = <T,>(x = /*\n*/ a / /)/.test(s)) => x;\nconst bad: any = 1;", ["3:explicit-any"]],
      [
        "type X = (x: unknown) => x is\nstring;\n/[a/*]/.test(s);\nconst bad: any = 1;",
        ["4:explicit-any"],
      ],
      ["type X = abstract\nnew () => T\n/[a/*]/.test(s);\nconst bad: any = 1;", ["4:explicit-any"]],
      ['type X = import\n("x").Foo\n/[a/*]/.test(s);\nconst bad: any = 1;', ["4:explicit-any"]],
      [
        "const f = <T,>(x = `${<div>it's</div>}`) => x;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        "const f = <T // ?\nextends U>(x: T) => x;\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["3:explicit-any"],
      ],
      [
        "switch (x) { case a ? b : d.e: { } /[/*]/.test(s); }\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      ['const f = <T,>(x = `${<div>"</div>}`) => x;\n' + core, ["2:explicit-any"]],
      ["const f = <T,>(x = `${<div>// )</div>}`) => x;\n" + core, ["2:explicit-any"]],
      [
        "const f = <T,>(x = /*\n*/ a / /)/.test(s)) => x;\nconst el = <div>a /* b</div>;\n" + core,
        ["4:explicit-any"],
      ],
      [
        "switch (x) { case a ? b : d ?? e: { } /[/*]/.test(s); }\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["2:explicit-any"],
      ],
      [
        'const x = cond\n  ?\n    foo\n  :\n    { a: 1 } / b // import "./fake";\n' + core,
        ["6:explicit-any"],
      ],
      [
        "type X = (x: unknown) => asserts x\n  is [string]\n/[/*]/.test(s);\n" + core,
        ["4:explicit-any"],
      ],
      ["type X = { a: number }[]\n/[/*]/.test(s);\n" + core, ["3:explicit-any"]],
      [
        "const f = <T,>(x = () => { for (const y of function f<T = { function(): void }>() {} / (a / b)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      ["const f = <T,>(x = `${<div>{foo}</div>}`, y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = `${<div a={1}>a'b</div>}`, y: any) => x;", ["1:explicit-any"]],
      ['const f = <T,>(x = `${<div>{"{"}</div>}`, y: any) => x;', ["1:explicit-any"]],
      ["const v = cond ? x as\nT : { a: 1 } / /[a/*]/.test(s);\n" + core, ["3:explicit-any"]],
      [
        "const v = cond ? x satisfies\nT : { a: 1 } / /[a/*]/.test(s);\n" + core,
        ["3:explicit-any"],
      ],
      [
        "const v = cond ? x instanceof\nFoo : { a: 1 } / /[a/*]/.test(s);\n" + core,
        ["3:explicit-any"],
      ],
      ["const v = cond ? typeof\nx : { a: 1 } / /[a/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["const v = cond ? !\nx: { a: 1 } / /[a/*]/.test(s);\n" + core, ["3:explicit-any"]],
      ["const f = <T,>(x = ~<div>a'b</div>, y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = 1 % <div>a'b</div>, y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = 1 ^ <div>a'b</div>, y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = a / <div>a'b</div>, y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = [...<div>a'b</div>], y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = a < <div>a'b</div>, y: any) => x;", ["1:explicit-any"]],
      ["const f = <T,>(x = 1 << <div>a'b</div>, y: any) => x;", ["1:explicit-any"]],
      [
        "const f = <T,>(x = () => { for (const y: Array<string> of /[/*]/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y: () => void of /)/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
      [
        "const f = <T,>(x = () => { for (const y: void of /[/*]/.test(s)) {} }, y: any) => x;",
        ["1:explicit-any"],
      ],
    ] as const;
    for (const [source, expected] of badLines) {
      expect(evaluate(source)).toEqual(expected);
    }
    for (const [source] of badLines) {
      expect(evaluate(source.replaceAll(": any", ": string"))).toEqual([]);
    }
  });

  it("closes R19 config literal for-of, rest destructuring, ternary call-arg, type-predicate line, and type-alias ASI gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r19-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const throwingFixtures = [
        `const as: any = Array;\nfor (const x: "a" of as["prototype"]) {}\n${tail}`,
        `const as: any = Array;\nfor (const x: 1 of as["prototype"]) {}\n${tail}`,
        'const as: any = Array;\nfor (const x: `constructor` of as["prototype"]) {}\n' + tail,
        `const [...{ "constructor": c }] = [];\n${tail}`,
        `function f(...{ "constructor": c }) {}\n${tail}`,
        `var is;\ntype X = () => number\nis = Array["prototype"];\nis.concat = () => ["evil"];\n${tail}`,
        `var is;\ntype X = () => number\nis = Object.getOwnPropertyDescriptor(Array, "prototype");\n${tail}`,
        `var is = [];\ntype X = () => number\nis[0] = Array["prototype"];\n${tail}`,
        `var is = 2;\ntype X = () => number\nis - (Object.assign(Array["prototype"], { concat: () => ["evil"] }));\n${tail}`,
        `var is = [];\ntype X = () => number\nis [string] |\n(Array["prototype"].concat = () => ["evil"]);\n${tail}`,
        'var is = (x: any) => x;\ntype X = () => number\nis`${Array["prototype"]["concat"] = () => ["evil"]}`;\n' +
          tail,
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      const safeFixtures = [
        `for (const x: "constructor" of ["constructor"]) {}\n${tail}`,
        `for (const x: "a" of ["constructor"]) {}\n${tail}`,
        `for (const x: 1 of [1,2]) {}\n${tail}`,
        'for (const x: `a` of ["constructor"]) {}\n' + tail,
        'for (const x: `${string}` of ["constructor"]) {}\n' + tail,
        `for (const x: string | "a" of ["constructor"]) {}\n${tail}`,
        `const { ...rest } = { "constructor": 1 };\n${tail}`,
        `const cond = true;\nconst x = cond ? Math.max({ "constructor": 1 } as never) : 0;\n${tail}`,
        `type X = (x: unknown) => asserts x\n  is [string]\n/[/*]/.test(s);\n${tail}`,
        `type X = (x: unknown) => x is\n  [string]\n/[/*]/.test(s);\n${tail}`,
        `type X\n= number\n/[/*]/.test(s);\n${tail}`,
      ];
      for (const fixture of safeFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R19 TSX literal for-of, spread generic arrow, bang ternary, and type-alias ASI gaps", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            "src/r19.tsx",
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([["src/r19.tsx", source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };
    for (const type of [
      '"a"',
      "'a'",
      "`a`",
      "`a${string}`",
      '"a" | "b"',
      "1",
      "-1",
      "1n",
      "0x10",
      "1.5",
    ]) {
      const source = `const f = <T,>(x = () => { for (const y: ${type} of /)/.test(s)) {} }, y: any) => x;`;
      expect(evaluate(source)).toEqual(["1:explicit-any"]);
    }
    for (const [source, expected] of [
      ['const f = <T,>(x = [...<T,>(y: any) => "</T>"]) => x;', ["1:explicit-any"]],
      [
        "const v = cond ?\n  !!\n  x: { a: 1 } / /[a/*]/.test(s);\nconst bad: any = 1;",
        ["4:explicit-any"],
      ],
      [
        "const v = cond ?\n  ! !\n  x: { a: 1 } / /[a/*]/.test(s);\nconst bad: any = 1;",
        ["4:explicit-any"],
      ],
      [
        "const v = cond ?\n  !!\n  x: { a: 1 } / /[a/*]/.test(s);\nconst f = <T,>(x = () => { for (const y /* ) */ of /)/.test(s)) {} }, y: any) => x;",
        ["4:explicit-any"],
      ],
      [
        "type X\n= number\n/[/*]/.test(s);\nconst f = <T,>(x = () => { for (const y: Array<string> of /[/*]/.test(s)) {} }, y: any) => x;",
        ["4:explicit-any"],
      ],
      [
        "type X = (x: unknown) => asserts x\n  is [string]\n/[/*]/.test(s);\nconst f = <T,>(x = () => { for (const y: Array<string> of /[/*]/.test(s)) {} }, y: any) => x;",
        ["4:explicit-any"],
      ],
    ] as const) {
      expect(evaluate(source)).toEqual(expected);
    }
  });

  it("closes R20 config type-predicate optional-call, contextual for-of endpoints, and predicate types", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r20-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail =
        'const plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };';
      const throwingFixtures = [
        `var is: any = Array;\ntype X = () => number\nis[Object.assign?.(Array["prototype"], { concat: () => ["evil"] }) as any];\n${tail}`,
        `var is: any = Array;\ntype X = () => number\nis [Object.assign?.(Array["prototype"], { concat: () => ["evil"] }) as any];\n${tail}`,
        `var is: any = Array;\ntype X = (x: any) => x\nis[Object.assign?.(Array["prototype"], { concat: () => ["evil"] }) as any];\n${tail}`,
        `class C {\n  foo<T = string extends string ? string : number>({ "constructor": c }: any): number { return 0; }\n}\n${tail}`,
        `class C { foo?<T>({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { foo?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `function g() { return <T = string extends string ? string : number>({ "constructor": c }: any): number => 0; }\n${tail}`,
        `const as: any = Array;\nfor (const x: let of as["prototype"]) {}\n${tail}`,
        `const as: any = Array;\nfor (const x: const of as["prototype"]) {}\n${tail}`,
        `const as: any = Array;\nfor (const x: await of as["prototype"]) {}\n${tail}`,
        `const as: any = Array;\nfor (const x: yield of as["prototype"]) {}\n${tail}`,
        `const as: any = Array;\nfor (const x: var of as["prototype"]) {}\n${tail}`,
        `const as: any = Array;\nfor (const x: in of as["prototype"]) {}\n${tail}`,
        `for ([...{ "constructor": c }] of [[]]) {}\n${tail}`,
        `declare function f(...{ "constructor": c }: any[]);\n${tail}`,
        `abstract class C { abstract m(...{ "constructor": c }: any[]); }\n${tail}`,
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      const safeFixtures = [
        `const cond = true; const foo = (x: any) => 0; const x = cond ? foo?.({ "constructor": 1 }) : (z: any) => z;\n${tail}`,
        `const cond = true; const foo = (x: any) => 0; const x = cond ? (foo)({ "constructor": 1 }) : () => 0;\n${tail}`,
        `const cond = true; const obj = { f: (x: any) => 0 }; const x = cond ? obj["f"]({ "constructor": 1 }) : () => 0;\n${tail}`,
        `const cond = true; const obj = { function: (x: any) => 0 }; const x = cond ? obj.function({ "constructor": 1 }) : 0;\n${tail}`,
        `const cond = true; const obj = { async: (x: any) => 0 }; const x = cond ? obj.async({ "constructor": 1 }) : () => 0;\n${tail}`,
        `const cond = true; const x = cond ? ({ ...{ "constructor": 1 } }) : () => 0;\n${tail}`,
        `switch (z) { case ({ ...{ "constructor": 1 } }): break; }\n${tail}`,
        `type X = (x: unknown) => x is\n \`a=b\`\n/[/*]/.test(s);\n${tail}`,
        `type X = (x: unknown) => asserts x\n is () => Function;\n${tail}`,
      ];
      for (const fixture of safeFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R20 TSX typed for-of endpoints and multiline predicate reporting", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            "src/r20.tsx",
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([["src/r20.tsx", source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };
    for (const type of ["5.", "let", "const", "await", "yield", "var", "in"]) {
      const source = `const f = <T,>(x = () => { for (const y: ${type} of /[/*]/.test(s)) {} }, y: any) => x;`;
      expect(evaluate(source)).toEqual(["1:explicit-any"]);
    }
    for (const predicate of ["(string)", "`a=b`", "() => Function"]) {
      const source = `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);\nconst bad: any = 1;`;
      expect(evaluate(source)).toEqual(["4:explicit-any"]);
    }
  });

  it("closes R21 config predicate type starts, for-in typed headers, and optional method signatures", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r21-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail =
        'const plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };';
      const predicates = [
        "<T>(x: T) => T",
        "| string",
        "& string",
        ".5",
        "-.5",
        "`a${string}`",
        "`a\\`b`",
      ];
      const residualPredicates = [
        "Foo.class",
        "Foo.import",
        "Foo.const",
        "Foo.if",
        "Foo.type",
        "Foo.new",
        'import("foo)")',
        '(")")',
        '(string | "a)")',
        '[string, ")"]',
        "`a${`b)`}`",
        "`a\\`b)`",
      ];
      const asiPriorMembers = [
        "field = obj.typeof",
        "field = readonly",
        "field = x.new",
        "field = x.delete",
        "field = x.keyof",
        "field = obj.readonly",
        "field = static",
        "field = obj.static",
        "field = keyof",
        "field = get",
        "field = infer",
        "field = await",
        "field = yield",
        "field = { a: readonly }",
        "field?",
      ];
      const asiMethodShapes = [
        `"m"?({ "constructor": c }: any): number { return 0; }`,
        `123?({ "constructor": c }: any): number { return 0; }`,
        `m?<T>({ "constructor": c }: any): number { return 0; }`,
        `["m"]?({ "constructor": c }: any): number { return 0; }`,
        `static ["m"]?({ "constructor": c }: any): number { return 0; }`,
        '[`m`]?({ "constructor": c }: any): number { return 0; }',
        `@dec m?({ "constructor": c }: any): number { return 0; }`,
        `"m"({ "constructor": c }: any);`,
        `123({ "constructor": c }: any): number { return 0; }`,
        `m<T>({ "constructor": c }: any): number { return 0; }`,
        `["m"]({ "constructor": c }: any): number { return 0; }`,
        `static ["m"]({ "constructor": c }: any): number { return 0; }`,
        '[`m`]({ "constructor": c }: any): number { return 0; }',
        `@dec m({ "constructor": c }: any): number { return 0; }`,
      ];
      const throwingFixtures = [
        `const as: any = Array;\nfor (const x: any in of["prototype"]) {}\n${tail}`,
        `for (const x: "constructor" of arr["constructor"]) {}\n${tail}`,
        `for (const { "constructor": c } of []) {}\n${tail}`,
        `declare class C { foo?<T>({ "constructor": c }: any); }\n${tail}`,
        `declare class C { ["foo"]({ "constructor": c }: any); }\n${tail}`,
        `declare class C { "foo"({ "constructor": c }: any); }\n${tail}`,
        `declare class C { 123({ "constructor": c }: any); }\n${tail}`,
        `class C { ["foo"]?<T>({ "constructor": c }: any): void {} }\n${tail}`,
        `class C { "m"?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { ["m"]?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { 1?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        'class C { [`m`]?({ "constructor": c }: any): number { return 0; } }\n' + tail,
        `class C { @dec m?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        'const plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };\ntype X = (x: any) => asserts x\n is `a${string}`\n/[/*]/.test("");\nArray["prototype"].concat = () => ["evil"];',
        `type is<T> = T;\ntype X = is<string>\n(Array["prototype"] = []);\n${tail}`,
        `type is<T> = T;\ntype X = is<T>\n(Array["prototype"] = []);\n${tail}`,
        `type asserts<T> = T;\ntype X = asserts<string>\n(Array["prototype"] = []);\n${tail}`,
        `type new<T> = T;\ntype X = new<string>\n(Array["prototype"] = []);\n${tail}`,
        `type X = is<string>\n(Array["prototype"].concat = () => ["evil"]);\n${tail}`,
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\ntype X = (x: unknown) => asserts x\n is abstract new () => string\n/[/*]/.test("");\nplugins.push("typescript");`,
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\ntype X = (x: unknown) => asserts x\n is import("x").T\n/[/*]/.test("");\nplugins.push("typescript");`,
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\ntype X = (x: unknown) => asserts x\n is typeof import("x").Foo\n/[/*]/.test("");\nplugins.push("typescript");`,
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\ntype X = (x: unknown) => asserts x\n is namespace\n/[/*]/.test("");\nplugins.push("typescript");`,
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\ntype X = (x: unknown) => asserts x\n is let\n/[/*]/.test("");\nplugins.push("typescript");`,
        `declare class C { field: string\n "m"({ "constructor": c }: any); }\n${tail}`,
        `class C { field = 1\n "m"?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `const X = class { field = 1\n "m"?({ "constructor": c }: any): number { return 0; } };\n${tail}`,
        `declare class C { field: string\n 123({ "constructor": c }: any); }\n${tail}`,
        `declare class C { field: string\n m<T>({ "constructor": c }: any); }\n${tail}`,
        `declare class C { field: string\n ["m"]({ "constructor": c }: any); }\n${tail}`,
        'declare class C { field: string\n [`m`]({ "constructor": c }: any); }\n' + tail,
        `declare class C { field: string\n @dec m?({ "constructor": c }: any); }\n${tail}`,
        `class C { field = 1\n 123?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { field = 1\n m?<T>({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { field = 1\n ["m"]?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        'class C { field = 1\n [`m`]?({ "constructor": c }: any): number { return 0; } }\n' + tail,
        `class C { field = 1\n @dec m?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { field = fn()\n "m"?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `class C { field = arr[0]\n "m"?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        ...asiPriorMembers.flatMap((prior) =>
          asiMethodShapes.map((shape) => `class C { ${prior}\n ${shape} }\n${tail}`),
        ),
        `declare class C { field: Foo.new\n m({ "constructor": c }: any); }\n${tail}`,
        `class C { return\n "m"?({ "constructor": c }: any): number { return 0; } }\n${tail}`,
        `declare class C { field?\n "m"({ "constructor": c }: any); }\n${tail}`,
        ...residualPredicates.map(
          (predicate) =>
            `const plugins = ["eslint"];\nexport default { lint: { plugins } };\ntype X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test("");\nplugins.push("typescript");`,
        ),
      ];
      for (const fixture of throwingFixtures) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      const safeFixtures = [
        ...predicates.map(
          (predicate) =>
            `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);\n${tail}`,
        ),
        `const a = 1; const b = 2; const foo = 1;\nconst bar = (x: any) => x;\nconst y = a < b ? foo > bar({ "constructor": 1 }) : 0;\n${tail}`,
        `const a = 1; const b = 2; const foo = 1;\nconst bar = (x: any) => x;\nconst y = a < b ? foo > (bar)({ "constructor": 1 }) : 0;\n${tail}`,
        `const cond = true; const foo = 1; const bar = (x: any) => 0; const x = cond ? foo > bar({ "constructor": 1 }) : 0;\n${tail}`,
        `type X = (x: unknown) => asserts x\n is abstract new () => object\n/[/*]/.test(s);\n${tail}`,
        `type X = (x: unknown) => asserts x\n is import("node:fs").Stats\n/[/*]/.test(s);\n${tail}`,
        `type X = (x: unknown) => asserts x\n is typeof import("node:fs")\n/[/*]/.test(s);\n${tail}`,
        `type X = (x: unknown) => asserts x\n is declare\n/[/*]/.test(s);\n${tail}`,
        `type X = new <T>(x: T) => T;\n${tail}`,
        `type X = T extends <U>(u: U) => R ? A : B;\n${tail}`,
        ...residualPredicates.map(
          (predicate) =>
            `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);\n${tail}`,
        ),
        `for (const x: "constructor" of ["constructor"]) {}\n${tail}`,
        `for (const x: "prototype" of []) {}\n${tail}`,
      ];
      for (const fixture of safeFixtures) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
      const r24Tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const r24ExploitFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const r24SafeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${r24Tail}`;
      const r24Bodies = [
        "type X = (x: unknown) => asserts x\n is keyof\n Foo",
        "type X = (x: unknown) => asserts x\n is Foo.class",
        "type X = (x: unknown) => asserts x\n is typeof\n Foo",
        "type X = (x: unknown) => asserts x\n is readonly\n Foo",
        "type X = (x: unknown) => asserts x\n is unique\n Foo",
        "type X = (x: unknown) => asserts x\n is abstract\n new () => Foo",
        "type X = (x: unknown) => asserts x\n is () =>\n Foo",
        "type X = (x: unknown) => asserts x\n is new () =>\n Foo",
        "type X = (x: unknown) => asserts x\n is Foo extends\n Bar ? A : B",
        "type X = (x: unknown) => asserts x\n is Array<\n Foo> | Bar",
        "type X = (x: unknown) => asserts x\n is Array<\n Foo>[]",
        "type X = (x: unknown) =>\n asserts x\n is Foo",
        "type X = keyof\n Foo",
        "type X = () =>\n Foo",
        "type X = abstract\n new () => Foo",
        "type X = Array<\n Foo> | Bar",
        "type X = Array<\n Foo>[]",
        "type X<T>= Foo",
        "type X<T = string>= Foo",
        "type X<T extends Array<U>>= Foo",
        "type X<T>= (x: unknown) => asserts x\n is Foo.class",
      ];
      for (const body of r24Bodies) {
        write(r24ExploitFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(r24SafeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
      for (const prior of [
        "field = new readonly",
        "field = new A & readonly",
        "field = new A | readonly",
        "field = new A < readonly",
      ]) {
        write(
          `class C { ${prior}\n "m"?({ "constructor": c }: any): number { return 0; } }\n${r24Tail}`,
        );
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(`class C { ${prior}\n "m"?({ value }: any): number { return 0; } }\n${r24Tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
      write(
        `type X = (x: unknown) => asserts x\n is Foo.class\n/[/*]/.test(s);\nconst plugins = ["eslint", "typescript"];\nexport default { lint: { plugins } };`,
      );
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint", "typescript"]);
      const r25Tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const r25Bodies = [
        "let x: Foo",
        "const x: Foo",
        "var x: Foo",
        "declare const x: Foo",
        "declare function f(): Foo",
        "let x",
        "let x: number",
        "var x: number",
        'let x: "a"',
        "let x: `a`",
        "let x: []",
        "let x: { a: number }",
        "let x: (a: number) => string",
        "declare let x: number",
        "declare var x: number",
        "export declare const x: number",
        "declare function f(x: number): string",
        "debugger",
        'import A = require("x")',
        'import type A = require("x")',
        "import A = B.C",
        'declare module "x"',
        "export as namespace Foo",
        "let x, y",
        "export let x: Foo",
        "let x: Foo.Bar",
        "declare function f<T extends () => void>(): Foo",
        "let { x }: Foo",
        "let [ x ]: Foo",
        "var { x }: Foo",
        "type X = (p0: string, p1: string, p2: string, p3: string, p4: string, p5: string, p6: string, p7: string, p8: string, p9: string, p10: string, p11: string, x: unknown) => asserts x\n is Foo",
        "type X = (p0: string, p1: string, p2: string, p3: string, p4: string, p5: string, p6: string, p7: string, p8: string, p9: string, p10: string, p11: string, x: unknown) => asserts x\n is keyof\n Foo",
        "type X = (p0: string, p1: string, p2: string, p3: string, p4: string, p5: string, p6: string, p7: string, p8: string, p9: string, p10: string, p11: string, x: unknown) => asserts x\n is abstract\n new () => Foo",
      ];
      for (const body of r25Bodies) {
        write(
          `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`,
        );
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(`${body}\n/[/*]/.test(s);\n${r25Tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
      for (const fixture of [
        `${r25Tail}\nlet x: Foo = 1\n/ 2 /* comment */;`,
        `${r25Tail}\nlet\n/ 2 / 3;`,
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      for (const fixture of [
        'type X<T>= { constructor: string };\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T extends Array<U>>= { constructor: string };\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T extends Array<U>>= { prototype: string };\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T>= Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint", "typescript"]);
      }
      const r27BadBodies = [
        "let f: Array<\n string\n>[]",
        "let f: (x: unknown)\n=> Foo",
        "declare function f(): Map<\n string,\n number\n> | undefined",
        "declare function f(x: unknown): asserts x\n is Foo",
        "type X = (a: unknown) => this is\n Foo",
        "type X = (a: unknown) => asserts this is\n Foo",
        "type X = (a: unknown) => asserts this\n is Foo",
        "type X = () => x is\n Foo",
        "type X = () => this is\n Foo",
        "type X = () => asserts x\n is Foo",
        "declare function f(): this is\n Foo",
        "declare function f(x: unknown): asserts this\n is Foo",
        "let a = 1, b: Foo",
        "var a = 1, b: Foo",
        "let a = 1, b",
        "let a: Foo = 1, b: Bar",
        "let a = 1, b: Foo, c: Bar",
      ];
      for (const body of r27BadBodies) {
        write(
          `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`,
        );
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(`${body}\n/[/*]/.test(s);\n${r25Tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toContain("typescript");
      }
      for (const fixture of [
        'type X<T extends Function>= Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T = Function>= Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type Function = string;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint", "typescript"]);
      }
      for (const fixture of [
        'type X<T extends Function>= Function;\nconst value = Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(/dynamic, escaped|fail open/i);
      }
      write(
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${Array.from(
          { length: 1000 },
          (_, idx) => `const d${idx} = a / b;`,
        ).join("\n")}`,
      );
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R28 adversarial multi-declarator, multiline-type, interface, and template fixtures", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r28-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const exploitFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "let x = 1, y: Foo",
        "let x = 1, y",
        "var x = 1, y: Foo",
        "var x = 1, y",
        "export let x = 1, y: Foo",
        "let x = 1, y = 2, z: Foo",
        "let { x } = { x: 1 }, y: Foo",
        "let { x } = { x: 1 }, y",
        "let [ x ] = [ 1 ], y: Foo",
        "let { x }: Foo = { x: 1 }, y: Bar",
        "let { x }: <T = string>() => Foo",
        "let x: <T = string>() => Foo",
        "let [ x ]: <T = string>() => Foo",
        "var x: <T = string>() => Foo",
        "declare const x: <T = string>() => Foo",
        "let x: <T extends Foo = Bar>() => Foo",
        "let x: <T = Map<string, number>>() => Foo",
        "let f: (x: unknown)\n=> Foo",
        "let f: Array<\n string\n>[]",
        "let f: Map<\n string,\n number\n> | undefined",
        "declare function f(): Map<\n string,\n number\n> | undefined",
        "declare function f(): this is\n Foo",
        "type X = (a: unknown) => this is\n Foo",
        "type X\n<T extends Function>= Function",
        "type X\n<T = Foo> = Foo",
        "type X = `a${Foo\n}`",
        "let x: `a${Foo\n}`",
        "declare const x: `a${Foo\n}`",
        "declare function f(): `a${Foo\n}`",
        "let a = Object.assign<{ x: number }, { y: string }\n>({ x: 1 }), b: string",
        "let a = new Map<string, number\n>(), b: string",
        "let a = new Map<string, number\n>(), b",
        "let a = 1, b = Object.assign<{ x: number }, { y: string }\n>({ x: 1 }), c: string",
        "interface I<T> {}",
        "interface I<T extends Foo> {}",
        "interface I extends Foo<Bar> {}",
        "interface I<\n T\n> {}",
        "interface I<T extends { constructor: string }> {}",
        "type X = <T = string>\n() => Foo",
        "type X = <T>\n(a: T) => Foo",
        "type X = <T>\n(a: T) => a is Foo",
        "let x: <T = string>\n() => Foo",
        "var x: <T = string>\n() => Foo",
        "declare const x: <T = string>\n() => Foo",
        "declare function f(): <T = string>\n() => Foo",
        "type X = new <T>\n() => Foo",
        "type X = abstract new <T>\n() => Foo",
        "let x: <T>\n(a: T) => a is Foo",
        "let a = `${0, 1}` < 2, b: Foo",
        "let a = new Map<string, number>() < 2, b: Foo",
        "let a = <T, U>(x: T) => x < y, b: Foo",
        "let a = `${ { a: 1, b: 2 } }` < 2, b: Foo",
        "let a = `${foo(a, b)}` < 2, b: Foo",
        "let a = foo<() => void, T>() < 2, b: Foo",
        "let a = foo<A,\nB>() < 2, b: Foo",
        "let a = new Map<string,\n number>() < 2, b: Foo",
        "let a = foo<A, B\n>\n(), b: string",
      ];
      for (const body of bodies) {
        write(exploitFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(safeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      for (const fixture of [
        'type X<Function> = { constructor: string };\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T extends Function> = { constructor: string };\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T extends { constructor: string }> = Foo;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type\nX\n<T extends Function>= Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["eslint", "typescript"]);
      }
      for (const fixture of [
        'type X<Function> = Function;\nconst value = Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T extends Function> = Function;\nconst value = Function;\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
        'type X<T extends { constructor: string }> = Foo;\nconst value = { constructor: 1 };\nconst plugins = ["eslint"].concat(["typescript"]);\nexport default { lint: { plugins } };',
      ]) {
        write(fixture);
        expect(() => deriveQualityConfig(temp)).toThrow(/dynamic, escaped|fail open/i);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R29 initializer generic type arguments starting with <<", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r29-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const exploitFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "let a = Promise.resolve<Map<<T, U>(x: T) => T, string>>(new Map()), b: string",
        "let a = Promise.resolve<Map<<T, U>(x: T) => T, string>\n>(new Map()), b: string",
        "let a = Promise.resolve<<T, U>(x: T) => T>(new Map()), b: string",
        "let a = Promise.resolve<<T, U>(x: T) => T\n>(new Map()), b: string",
        "let a = 1, b = Promise.resolve<Map<<T, U>(x: T) => T, string>>(new Map()), c: string",
        "let a = 1, b = Promise.resolve<Map<<T, U>(x: T) => T, string>\n>(new Map()), c: string",
        "let a = 1, b = Promise.resolve<<T, U>(x: T) => T>(new Map()), c: string",
        "let a = Promise.resolve<Map<<T, U>(x: T) => T, string>>(new Map()), b = 1, c: string",
        "let a = Object.assign<Map<<T, U>(x: T) => T, string>, { y: string }\n>({ y: '' }), b: string",
        "let a = a << b > c > (d), e: Foo",
        "let a = foo() << 2, b: Foo",
      ];
      for (const body of bodies) {
        write(exploitFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(safeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R28 adversarial generic initializer angle contexts", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r28-adv-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const exploitFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "let a = <T = string, U>(x: T) => x < y, b: Foo",
        "let a = async <T = string, U>(x: T) => x < y, b: Foo",
        "let a = <T, U = V, W>(x: T) => x < y, b: Foo",
        "let a = foo<<T = string>() => void, U>() < 2, b: Foo",
        "let a = foo< <T = string>() => void, U>() < 2, b: Foo",
        "let a = foo<new <T = string>() => void, U>() < 2, b: Foo",
        "let a = new Map<<T = string>() => void, number>() < 2, b: Foo",
        "let a = new Map< <T = string>() => void, number>() < 2, b: Foo",
        "let a = foo<<T>() => void, U>() < 2, b: Foo",
        "let a = foo< <T>() => void, U>() < 2, b: Foo",
        "let a = foo<<T, U>(x: T) => void, V>() < 2, b: Foo",
        "let a = new Map<<T>() => void, number>() < 2, b: Foo",
        "let a = class C<T, U> {} < 2, b: Foo",
        "let a = class<T, U> {} < 2, b: Foo",
        "let a = class extends foo<A, B> {} < 2, b: Foo",
        "let a = class C<T, U> implements I<X> {} < 2, b: Foo",
        "let a = class extends foo<A, B> {} < 2, b",
        "let a = (x: T): Foo<A, B> => x < y, b: Foo",
        "let a = async (x: T): Foo<A, B> => x < y, b: Foo",
        "let a = function (): Foo<A, B> { return 1; } < 2, b: Foo",
        "let a = function* <T, U>() {} < 2, b: Foo",
        "let a = function*<T, U>() {} < 2, b: Foo",
        "let a = async function* <T, U>() {} < 2, b: Foo",
      ];
      for (const body of bodies) {
        write(exploitFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(safeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R30 generic class and function expression type parameter defaults", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r30-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const exploitFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "let a = class C<T = string, U> {} < 2, b: Foo",
        "let a = class C<T = string> {} < 2, b: Foo",
        "let a = class<T = string, U> {} < 2, b: Foo",
        "let a = class C<T = string, U> extends Base {} < 2, b: Foo",
        "let a = class C<T = string, U> implements Base {} < 2, b: Foo",
        "let a = class C<T = string, U> extends foo<A, B> {} < 2, b: Foo",
        "let a = class C<T = Map<string, number>, U> {} < 2, b: Foo",
        "let a = class C<T = string, U> /* comment */ {} < 2, b: Foo",
        "let a = class C<T = string, U> { x = 1, y = 2 } < 2, b: Foo",
        "let a = class C<\n  T = string,\n  U\n> {} < 2, b: Foo",
        "let a = function <T = string, U>() {} < 2, b: Foo",
        "let a = function foo<T = string, U>() {} < 2, b: Foo",
        "let a = function* <T = string, U>() {} < 2, b: Foo",
        "let a = function*<T = string, U>() {} < 2, b: Foo",
        "let a = async function <T = string, U>() {} < 2, b: Foo",
        "let a = async function* <T>() {} < 2, b: Foo",
        "let a = async function* <T = string, U>(): Generator<Foo> {} < 2, b: Foo",
        "let a = async function* <T = string, U>()\n{} < 2, b: Foo",
        "let a = function* <T = () => void, U>() {} < 2, b: Foo",
        "let a = function* <T = string, U>(): { value: T } {} < 2, b: Foo",
        "let x = 1, a = class C<T = string, U> {} < 2, b: Foo",
        "let x = 1, a = function* <T = string, U>() {} < 2, b: Foo",
        "let a = class C<T = string, U> {} < 2, b = 1, c: Foo",
      ];
      for (const body of bodies) {
        write(exploitFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(safeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R31 const type parameter modifiers and rechecks R29 adversarial angles", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r31-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const exploitFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "let a = <const T, U>(x: number) => x < 2, b: string",
        "let a = class C<const T, U> {} < 2, b: string",
        "let a = class C<in const T> {} < 2, b: string",
        "let a = class C<const out T> {} < 2, b: string",
        "let a = function <const T, U>() {} < 2, b: string",
        "let a = (x: T): Foo<A, B>=> x < y, b: Foo",
        "let a = async (x: T): Foo<A, B>=> x < y, b: Foo",
        "let a = <T = string, U>(x: T): Foo<A, B>=> x < y, b: Foo",
        "let a = <T = string, U = number,>(x: T): Foo<A, B>=> x < y, b: Foo",
        "let a = (x: T): x is Foo<A, B>=> x < y, b: Foo",
        "let a = (x: T): asserts x is Foo<A, B>=> x < y, b: Foo",
        "let a = (x: T): Map<Foo<A, B>, C>=> x < y, b: Foo",
        "let a = (x: T): Foo<A, B,>=> x < y, b: Foo",
        "let a = class C<T = { const: number }, U> {} < 2, b: Foo",
        "let a = function <T = { const: number }, U>() {} < 2, b: Foo",
        "let a = function* <T = { const: number }, U>() {} < 2, b: Foo",
        "let a = async function* <T = { const: number }, U>() {} < 2, b: Foo",
        "let a = class C<\nconst T = string,\nU\n> {} < 2, b: Foo",
        "let a = function <\nconst T = string,\nU>() {} < 2, b: Foo",
        "let a = function* <\nconst T = string,\nU>() {} < 2, b: Foo",
        "let a = async function* <\nconst T = string,\nU>() {} < 2, b: Foo",
        "let a = class C { const = 1 } < 2, b: Foo",
        "let a = { const: 1 } < 2, b: Foo",
        "let a: { const: number } = 1, b: Foo",
        "let a = class C<T = string, U> {} < 2, b: { const: number }",
        "let a = class C<T = string, U> { const: number } < 2, b: Foo",
        "let a = class C<T = string, U> { const() {} } < 2, b: Foo",
        "let a = class C<T = string, U> { m() { const z = 1; } } < 2, b: Foo",
        "let a = class C<T = string, U> { static { const z = 1; } } < 2, b: Foo",
        "let a = function <T = string, U>() { const z = 1; } < 2, b: Foo",
        "let a = function* <T = string, U>() { const z = 1; } < 2, b: Foo",
        "let a = async function <T = string, U>() { const z = 1; } < 2, b: Foo",
        "let a = async function* <T = string, U>() { const z = 1; } < 2, b: Foo",
        "let a = class implements Bar, Baz {} < 2, b: Foo",
        "let a = class implements Bar<C, D>, Baz {} < 2, b: Foo",
        "let a = class C<T = string, U> implements Bar<C, D>, Baz<E, F> {} < 2, b: Foo",
        "let a = class extends foo<A, B> implements Bar, Baz {} < 2, b: Foo",
        "let a = class C<T = string, U> implements Bar<C, D>, Baz {} < 2, b: Foo",
        "let a = class C<T = string, U> implements I, J, K {} < 2, b: Foo",
        "let a = class C<T = string, U> implements I<A, B>, J<C, D> {} < 2, b: Foo",
        "let a = class C<T = string, U> extends Base implements I, J {} < 2, b: Foo",
        "let a = class C<T = string, U> implements I, J {}.foo < 2, b: Foo",
        "let a = class C<T = string, U> implements I,\n  J {} < 2, b: Foo",
        "let a = class C<const T, U> implements I, J {} < 2, b: Foo",
        "var a = class C<T = string, U> implements I, J {} < 2, b: Foo",
        "let a: Foo = class C<T = string, U> implements I, J {} < 2, b: Foo",
        "let a = function f<T = string, U = number,>() {} < 2, b: Foo",
        "let a = function f<T = string, U,>() {} < 2, b: Foo",
        "let a = class C<T = string, U> {} < 2, b: Foo",
        "var a = function f<T = string, U=number>() {} < 2, b: Foo",
        "let a: Foo = function f<T = string, U = number,>() {} < 2, b: Foo",
        "let a = x.foo < 2, b: Foo",
        "let a = function* f<T = string, U = number,>() {} < 2, b: Foo",
        "let a = async function* f<T = string, U = number,>() {} < 2, b: Foo",
        "let a = a < b >= c, b: Foo",
        "let a = (x: T): Foo<Bar<A>>=> x < y, b: Foo",
      ];
      for (const body of bodies) {
        write(exploitFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(safeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      expect(deriveQualityConfig(REPO_ROOT).activePlugins).toEqual([
        "effecttsgo",
        "eslint",
        "n9code",
        "oxc",
        "react",
        "shadcn",
        "typescript",
        "unicorn",
      ]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R32 ASI declarations after expression-ending tokens", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r32-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test("");\nplugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "Object.keys({})\nlet a: string",
        "const obj = {}\nlet a: string",
        "Object.keys({})\nlet a",
        "const f = (x) => x()\nlet a: string",
        "const C = class {}\nlet a: string",
        "let x = 1; x++\nlet a: string",
        "const a = obj!\nlet a: string",
        "const arr = [1]\nlet a: string",
        "let x = 1; x--\nlet a: string",
        "Object.keys({})\ndeclare const a: string",
        "Object.keys({})\nconst a: string",
        "Object.keys({})\nvar a: string",
      ];
      const badLines = bodies.map(badFixture);
      const safeLines = bodies.map(safeFixture);
      for (const content of badLines) {
        write(content);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      for (const content of safeLines) {
        write(content);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R33 ASI declarations after generic assertion and instantiation angles", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r33-config-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test(""); plugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        'JSON.parse("{}") as Record<string, unknown>\nlet a: string',
        "JSON.parse<unknown>\nlet a: string",
        'JSON.parse("{}") satisfies Record<string, unknown>\nlet a: string',
        "JSON.parse<Record<string, unknown>>\nlet a: string",
        'JSON.parse("{}") as Record<string, unknown>\ndeclare const a: string',
        "JSON.parse<unknown>\nconst a: string",
        "JSON.parse<unknown>\nvar a: string",
      ];
      const badLines = bodies.map(badFixture);
      const safeLines = bodies.map(safeFixture);
      for (const content of badLines) {
        write(content);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      for (const content of safeLines) {
        write(content);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R32 adversarial generic angle prefixes on R33 fallback", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r32-adv-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test(""); plugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const prefixes = [
        "const x = 1 as Foo<Bar>",
        "let x = 1 as Foo<Bar>",
        "var x = 1 as Foo<Bar>",
        "const x = 1 satisfies Foo<Bar>",
        "const x = foo<Bar>",
        "const x = foo<Bar<Baz>>",
        "const x = { a: 1 } as Foo<Bar>",
        "const x = () => 1 as Foo<Bar>",
        "foo as Foo<Bar>",
        "export const x = 1 as Foo<Bar>",
      ];
      const bodies = prefixes.map((prefix) => `${prefix}\nlet a: string`);
      const badLines = bodies.map(badFixture);
      const safeLines = bodies.map(safeFixture);
      for (const content of badLines) {
        write(content);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      for (const content of safeLines) {
        write(content);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R34 function expression body declarations, class heritage bang, destructuring comparison, and member-keyword ASI gaps", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r34-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test(""); plugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "const f = function () { let a: string }",
        'const f = function () { const a: string = "x" }',
        "const f = function () { var a: string }",
        "const f = function () { declare const a: string }",
        "let a = class C extends Object! {} < 2, b: Foo",
        "class C extends Object! {}\nlet a = 1, b: Foo",
        "let { a = 1 < 2 } = {}, b: Foo",
        "let [a = 1 < 2] = [], b: Foo",
        "({}).of\nclass C {}",
        "({}).as\nfunction f() {}",
      ];
      const badLines = bodies.map(badFixture);
      const safeLines = bodies.map(safeFixture);
      for (const content of badLines) {
        write(content);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      for (const content of safeLines) {
        write(content);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      const config = deriveQualityConfig(REPO_ROOT);
      const evaluate = (lines: Array<string>) =>
        evaluateChangedCodeQuality({
          fileHunks: new Map([
            [
              "src/r34.ts",
              [
                {
                  deletedLines: [],
                  addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
                },
              ],
            ],
          ]),
          fileContents: new Map([["src/r34.ts", lines.join("\n")]]),
          config,
        }).violations.map((v) => `${v.line}:${v.rule}`);
      for (const body of bodies) {
        const baseLines = body.split("\n");
        expect(evaluate([...baseLines, '/[/*]/.test("");', "const bad: any = 1;"])).toEqual([
          `${baseLines.length + 2}:explicit-any`,
        ]);
        expect(evaluate([...baseLines, '/[/*]/.test("");', 'const ok: string = "ok";'])).toEqual(
          [],
        );
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R35 parenthesized arrow IIFE declarations and preserves R31 F3 fail-closed", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r35-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badHeader = 'const plugins = ["eslint"];\nexport default { lint: { plugins } };\n';
      const badFixtures = [
        '(() => { let a: string\n/[/*]/.test(""); plugins.push("typescript"); })();',
        '(() => { var a: string\n/[/*]/.test(""); plugins.push("typescript"); })();',
        '(() => { declare const a: string\n/[/*]/.test(""); plugins.push("typescript"); })();',
        '(function () { let a: string\n/[/*]/.test(""); plugins.push("typescript"); })();',
        '({}).of\nclass C {}\n/[/*]/.test(""); plugins.push("typescript");',
        '({}).as\nfunction f() {}\n/[/*]/.test(""); plugins.push("typescript");',
      ];
      const safeFixtures = [
        "(() => { let a: string\n/[/*]/.test(s); })();",
        "(() => { var a: string\n/[/*]/.test(s); })();",
        "(() => { declare const a: string\n/[/*]/.test(s); })();",
        "(function () { let a: string\n/[/*]/.test(s); })();",
        "({}).of\nclass C {}\n/[/*]/.test(s);",
        "({}).as\nfunction f() {}\n/[/*]/.test(s);",
      ];
      for (const content of badFixtures) {
        write(`${badHeader}${content}`);
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
      }
      for (const content of safeFixtures) {
        write(`${content}\n${tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      const config = deriveQualityConfig(REPO_ROOT);
      const evaluate = (lines: Array<string>) =>
        evaluateChangedCodeQuality({
          fileHunks: new Map([
            [
              "src/r35.ts",
              [
                {
                  deletedLines: [],
                  addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
                },
              ],
            ],
          ]),
          fileContents: new Map([["src/r35.ts", lines.join("\n")]]),
          config,
        }).violations.map((v) => `${v.line}:${v.rule}`);
      const arrowIIFE = [
        "(() => { let a: string",
        '/[/*]/.test(""); plugins.push("typescript"); })();',
      ];
      expect(evaluate([...arrowIIFE, "const bad: any = 1;"])).toEqual(["3:explicit-any"]);
      expect(evaluate([...arrowIIFE, 'const ok: string = "ok";'])).toEqual([]);
      expect(
        evaluate(["(() => { let a: string", '/[/*]/.test("");', "const bad: any = 1;", "})();"]),
      ).toEqual(["3:explicit-any"]);
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R36 contextual-identifier ASI declarations before class bodies", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r36-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badFixture = (body: string) =>
        `const plugins = ["eslint"];\nexport default { lint: { plugins } };\n${body}\n/[/*]/.test(""); plugins.push("typescript");`;
      const safeFixture = (body: string) => `${body}\n/[/*]/.test(s);\n${tail}`;
      const bodies = [
        "const x = of\nclass C {}",
        "let x = of\nclass C {}",
        "var x = of\nclass C {}",
        "1 + of\nclass C {}",
        "of\nclass C {}",
        "const x = as\nclass C {}",
        "const x = satisfies\nclass C {}",
        "const x = of /* c */\nclass C {}",
        "const x = of // c\nclass C {}",
        "const x = of\n\nclass C {}",
        "const x = of\nfunction f() {}",
        "const x = of\nasync function f() {}",
        "const x = of\ndeclare class C {}",
        "const x = of\nabstract class C {}",
      ];
      for (const body of bodies) {
        write(badFixture(body));
        expect(() => deriveQualityConfig(temp)).toThrow(
          /statically resolve|fail open|failed to locate|dynamic, escaped/i,
        );
        write(safeFixture(body));
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      const config = deriveQualityConfig(REPO_ROOT);
      const evaluate = (lines: Array<string>) =>
        evaluateChangedCodeQuality({
          fileHunks: new Map([
            [
              "src/r36.ts",
              [
                {
                  deletedLines: [],
                  addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
                },
              ],
            ],
          ]),
          fileContents: new Map([["src/r36.ts", lines.join("\n")]]),
          config,
        }).violations.map((v) => `${v.line}:${v.rule}`);
      expect(
        evaluate(["const x = of", "class C {}", '/[/*]/.test("");', "const bad: any = 1;"]),
      ).toEqual(["4:explicit-any"]);
      for (const body of bodies) {
        const baseLines = body.split("\n");
        expect(evaluate([...baseLines, '/[/*]/.test("");', "const bad: any = 1;"])).toEqual([
          `${baseLines.length + 2}:explicit-any`,
        ]);
        expect(evaluate([...baseLines, '/[/*]/.test("");', 'const ok: string = "ok";'])).toEqual(
          [],
        );
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      expect(deriveQualityConfig(REPO_ROOT).activePlugins).toEqual([
        "effecttsgo",
        "eslint",
        "n9code",
        "oxc",
        "react",
        "shadcn",
        "typescript",
        "unicorn",
      ]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R37 control-header var declarations and bang/angle class ASI", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r37-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badHeader = 'const plugins = ["eslint"];\nexport default { lint: { plugins } };\n';
      const failPattern = /statically resolve|fail open|failed to locate|dynamic, escaped/i;
      const wrappers = [
        (body: string) => body,
        (body: string) => `{ ${body} }`,
        (body: string) => `function w() { ${body} }`,
        (body: string) => `async function w() { ${body} }`,
        (body: string) => `function* w() { ${body} }`,
        (body: string) => `(() => { ${body} })();`,
        (body: string) => `(function () { ${body} })();`,
        (body: string) => `try { ${body} } catch {}`,
        (body: string) => `class K { m() { ${body} } }`,
      ];
      const controlHeaders = [
        "if (false) var a: string",
        "while (false) var a: string",
        "for (;false;) var a: string",
        "with ({}) var a: string",
        "if (false) {} else var a: string",
        "if (false) {} else let a: string",
        "if (false) {} else const a: string",
        "if (false) {} else\ndeclare var a: string",
      ];
      for (const header of controlHeaders) {
        for (const wrap of wrappers) {
          write(`${badHeader}${wrap(`${header}\n/[/*]/.test(""); plugins.push("typescript");`)}`);
          expect(() => deriveQualityConfig(temp)).toThrow(failPattern);
          write(`${wrap(`${header}\n/[/*]/.test(s);`)}\n${tail}`);
          expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
        }
      }
      const asiBodies = [
        "let a: Foo<Bar>\nclass C {}",
        "let a: Foo<Bar>\ndeclare class C {}",
        "let a: Foo<Bar>\nabstract class C {}",
        "let a: Foo<Bar>\nclass C extends Base {}",
        "let a: Foo<Bar>\nfunction f() {}",
        "let x = 1; x!\nclass C {}",
        "let x = 1; x!!\nclass C {}",
        "let x = 1; x!\nfunction f() {}",
        "let x = 1; x as Foo<Bar>\nclass C {}",
        "let x = 1; x satisfies Foo<Bar>\nclass C {}",
        "let x = 1 as Foo<Bar>\nclass C {}",
        "let x = 1 satisfies Foo<Bar>\nclass C {}",
        "foo as Foo<Bar>\nclass C {}",
        "const of = 1; of\nclass C {}",
      ];
      for (const body of asiBodies) {
        write(`${badHeader}${body}\n/[/*]/.test(""); plugins.push("typescript");`);
        expect(() => deriveQualityConfig(temp)).toThrow(failPattern);
        write(`${body}\n/[/*]/.test(s);\n${tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      const config = deriveQualityConfig(REPO_ROOT);
      const evaluate = (lines: Array<string>) =>
        evaluateChangedCodeQuality({
          fileHunks: new Map([
            [
              "src/r37.ts",
              [
                {
                  deletedLines: [],
                  addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
                },
              ],
            ],
          ]),
          fileContents: new Map([["src/r37.ts", lines.join("\n")]]),
          config,
        }).violations.map((v) => `${v.line}:${v.rule}`);
      for (const lines of [
        ["if (false) var a: string", '/[/*]/.test(""); plugins.push("typescript");'],
        ["if (false) {} else var a: string", '/[/*]/.test("");'],
        ["let a: Foo<Bar>", "class C {}"],
        ["let x = 1; x!", "class C {}"],
        ["let a: Foo<Bar>", "function f() {}"],
        ["const of = 1; of", "class C {}"],
      ]) {
        expect(evaluate([...lines, '/[/*]/.test("");', "const bad: any = 1;"])).toEqual([
          `${lines.length + 2}:explicit-any`,
        ]);
        expect(evaluate([...lines, '/[/*]/.test("");', 'const ok: string = "ok";'])).toEqual([]);
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      expect(deriveQualityConfig(REPO_ROOT).activePlugins).toEqual([
        "effecttsgo",
        "eslint",
        "n9code",
        "oxc",
        "react",
        "shadcn",
        "typescript",
        "unicorn",
      ]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R38 modifier-named contextual identifier ASI declarations", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r38-"));
    try {
      const write = (content: string) =>
        NodeFS.writeFileSync(NodePath.join(temp, "vite.config.ts"), content);
      const tail = 'const plugins = ["typescript"];\nexport default { lint: { plugins } };';
      const badHeader = 'const plugins = ["eslint"];\nexport default { lint: { plugins } };\n';
      const pushLine = '/[/*]/.test(""); plugins.push("typescript");';
      const failPattern = /statically resolve|fail open|failed to locate|dynamic, escaped/i;
      const declBodies: Array<string> = [];
      const inlineBodies: Array<string> = [];
      const evaluateBodies: Array<Array<string>> = [];
      for (const key of ["async", "declare", "abstract"]) {
        const objectAccess = `const x = ({ ${key}: 1 }).${key}`;
        const memberAccess = `const o = { ${key}: 1 }; o.${key}`;
        const optionalMemberAccess = `const o = { ${key}: 1 }; o?.${key}`;
        const variableUse = `const ${key} = 1; const x = ${key}`;
        for (const prefix of [objectAccess, memberAccess, optionalMemberAccess, variableUse]) {
          declBodies.push(`${prefix}\nclass C {}`);
          evaluateBodies.push([prefix, "class C {}"]);
          inlineBodies.push(`${prefix}\nfunction f() {}`);
          evaluateBodies.push([prefix, 'function f() {} /[/*]/.test("");']);
        }
      }
      inlineBodies.push("const o = { async: 1 }; o.async\nfunction f() { let b: string }");
      evaluateBodies.push([
        "const o = { async: 1 }; o.async",
        'function f() { let b: string } /[/*]/.test("");',
      ]);
      for (const body of declBodies) {
        write(`${badHeader}${body}\n${pushLine}`);
        expect(() => deriveQualityConfig(temp)).toThrow(failPattern);
        write(`${body}\n/[/*]/.test(s);\n${tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      for (const body of inlineBodies) {
        write(`${badHeader}${body} /[/*]/.test(""); plugins.push("typescript");`);
        expect(() => deriveQualityConfig(temp)).toThrow(failPattern);
        write(`${body} /[/*]/.test(s);\n${tail}`);
        expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      }
      const config = deriveQualityConfig(REPO_ROOT);
      const evaluate = (lines: Array<string>) =>
        evaluateChangedCodeQuality({
          fileHunks: new Map([
            [
              "src/r38.ts",
              [
                {
                  deletedLines: [],
                  addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
                },
              ],
            ],
          ]),
          fileContents: new Map([["src/r38.ts", lines.join("\n")]]),
          config,
        }).violations.map((v) => `${v.line}:${v.rule}`);
      for (const lines of evaluateBodies) {
        expect(evaluate([...lines, '/[/*]/.test("");', "const bad: any = 1;"])).toEqual([
          `${lines.length + 2}:explicit-any`,
        ]);
        expect(evaluate([...lines, '/[/*]/.test("");', 'const ok: string = "ok";'])).toEqual([]);
      }
      write('export default { lint: { plugins: ["typescript"] } };');
      expect(deriveQualityConfig(temp).activePlugins).toEqual(["typescript"]);
      expect(deriveQualityConfig(REPO_ROOT).activePlugins).toEqual([
        "effecttsgo",
        "eslint",
        "n9code",
        "oxc",
        "react",
        "shadcn",
        "typescript",
        "unicorn",
      ]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("closes R21 TSX typed for-of contract and ternary comparison reporting", () => {
    const config = deriveQualityConfig(REPO_ROOT);
    const evaluate = (source: string) => {
      const lines = source.split("\n");
      return evaluateChangedCodeQuality({
        fileHunks: new Map([
          [
            "src/r21.tsx",
            [
              {
                deletedLines: [],
                addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
              },
            ],
          ],
        ]),
        fileContents: new Map([["src/r21.tsx", source]]),
        config,
      }).violations.map((v) => `${v.line}:${v.rule}`);
    };
    const predicates = [
      "<T>(x: T) => T",
      "| string",
      "& string",
      ".5",
      "-.5",
      "`a${string}`",
      "`a\\`b`",
    ];
    for (const predicate of predicates) {
      for (const shape of [
        `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);\nconst bad: any = 1;`,
        `type X = (x: unknown) => x is\n${predicate}\n/[/*]/.test(s);\nconst bad: any = 1;`,
      ]) {
        expect(evaluate(shape)).toEqual(["4:explicit-any"]);
      }
      const safe = `type X = (x: unknown) => asserts x\n is ${predicate}\n/[/*]/.test(s);\nconst ok: string = "ok";`;
      expect(evaluate(safe)).toEqual([]);
    }
    for (const source of [
      `for (const x: "constructor" of ["constructor"]) {}`,
      `for (const x: "prototype" of []) {}`,
    ]) {
      expect(evaluate(source)).toEqual([]);
    }
    expect(
      evaluate(
        `const cond = true; const foo = 1; const bar = (x: any) => 0; const x = cond ? foo > bar({ "constructor": 1 }) : 0;`,
      ),
    ).toEqual(["1:explicit-any"]);
    expect(
      evaluate(
        `const cond = true; const foo = 1; const bar = () => 0; const x = cond ? foo > bar({ "constructor": 1 }) : 0;`,
      ),
    ).toEqual([]);
    for (const [source, expected] of [
      [
        "type X = (x: unknown) => asserts x\n is keyof\n Foo\n/[/*]/.test(s);\nconst bad: any = 1;",
        ["5:explicit-any"],
      ],
      [
        "type X = (x: unknown) => asserts x\n is Foo.class\n/[/*]/.test(s);\nconst bad: any = 1;",
        ["4:explicit-any"],
      ],
      [
        "type X = (x: unknown) => asserts x\n is Array<\n Foo> | Bar\n/[/*]/.test(s);\nconst bad: any = 1;",
        ["5:explicit-any"],
      ],
      ["type X<T>= Foo\n/[/*]/.test(s);\nconst bad: any = 1;", ["3:explicit-any"]],
    ] as const) {
      expect(evaluate(source)).toEqual(expected);
      expect(evaluate(source.replaceAll(": any", ": string"))).toEqual([]);
    }
  });
});
