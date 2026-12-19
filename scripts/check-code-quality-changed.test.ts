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
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
});
