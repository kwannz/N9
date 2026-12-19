// oxlint-disable effecttsgo/node-builtin-import -- Reads vite.config.ts and oxlint plugin metadata synchronously to derive lint config.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { Argument, Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  CODE_FILE_PATTERN,
  TEST_FILE_PATTERN,
  normalizeRepoPath,
  parseNullDelimited,
} from "./check-changed-helpers.ts";

export interface DerivedQualityConfig {
  readonly activePlugins: ReadonlyArray<string>;
  readonly lintIgnorePatterns: ReadonlyArray<string>;
  readonly requireSuppressionReason: boolean;
  readonly typeCheckEnabled: boolean;
  readonly bannedDirectives: ReadonlyArray<string>;
  readonly configSources: ReadonlyArray<string>;
}

export interface DiffAddedLine {
  readonly line: number;
  readonly text: string;
}

export interface DiffHunk {
  readonly deletedLines: ReadonlyArray<string>;
  readonly addedLines: ReadonlyArray<DiffAddedLine>;
}

export interface QualityViolation {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
  readonly message: string;
  readonly snippet: string;
}

export interface CodeQualityResult {
  readonly ok: boolean;
  readonly checkedFiles: ReadonlyArray<string>;
  readonly skippedIgnoredFiles: ReadonlyArray<string>;
  readonly exactMovedBlockCount: number;
  readonly violations: ReadonlyArray<QualityViolation>;
  readonly config: DerivedQualityConfig;
}

const findMatchingBracket = (
  text: string,
  openIndex: number,
  open: string,
  close: string,
): number => {
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 1;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 1;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const extractNamedBlock = (
  source: string,
  propertyName: string,
  open: "{" | "[",
  close: "}" | "]",
): string | undefined => {
  const pattern = new RegExp(`\\b${propertyName}\\s*:\\s*\\${open}`, "u");
  const match = pattern.exec(source);
  if (!match) return undefined;
  const openIndex = match.index + match[0].length - 1;
  const closeIndex = findMatchingBracket(source, openIndex, open, close);
  if (closeIndex < 0) return undefined;
  return source.slice(openIndex, closeIndex + 1);
};

const extractStringLiterals = (arrayLiteral: string): Array<string> => {
  const values: Array<string> = [];
  let i = 0;
  while (i < arrayLiteral.length) {
    const ch = arrayLiteral[i]!;
    const next = arrayLiteral[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < arrayLiteral.length && arrayLiteral[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < arrayLiteral.length && !(arrayLiteral[i] === "*" && arrayLiteral[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let literal = "";
      let escaped = false;
      while (i < arrayLiteral.length) {
        const cur = arrayLiteral[i]!;
        if (escaped) {
          literal += cur;
          escaped = false;
        } else if (cur === "\\") {
          escaped = true;
        } else if (cur === quote) {
          i += 1;
          break;
        } else {
          literal += cur;
        }
        i += 1;
      }
      values.push(literal);
      continue;
    }
    i += 1;
  }
  return values;
};

const resolveJsPluginName = (root: string, specifier: string): string | undefined => {
  if (specifier.startsWith(".")) {
    const abs = NodePath.resolve(root, specifier);
    if (NodeFS.existsSync(abs)) {
      const text = NodeFS.readFileSync(abs, "utf8");
      const metaMatch = /\bmeta\s*:\s*\{[\s\S]*?\bname\s*:\s*["']([^"']+)["']/u.exec(text);
      if (metaMatch?.[1]) return metaMatch[1];
    }
  }
  const scoped = /^@([^/]+)\//.exec(specifier);
  if (scoped?.[1]) return scoped[1];
  return specifier.replace(/^eslint-plugin-/, "").replace(/^oxlint-plugin-/, "") || undefined;
};

/**
 * Dynamically derives active lint plugins, ignore patterns, suppression rules, and banned
 * directives from the repository's real vite.config.ts and oxlint plugin sources (CC-07).
 */
export function deriveQualityConfig(root: string): DerivedQualityConfig {
  const configSources: Array<string> = [];
  const activePlugins = new Set<string>();
  const lintIgnorePatterns = new Set<string>();
  const bannedDirectives = new Set<string>();
  let requireSuppressionReason = false;
  let typeCheckEnabled = false;

  const viteConfigPath = NodePath.join(root, "vite.config.ts");
  if (NodeFS.existsSync(viteConfigPath)) {
    configSources.push("vite.config.ts");
    const source = NodeFS.readFileSync(viteConfigPath, "utf8");
    const lintBlock = extractNamedBlock(source, "lint", "{", "}");
    if (lintBlock) {
      const ignoreBlock = extractNamedBlock(lintBlock, "ignorePatterns", "[", "]");
      if (ignoreBlock) {
        for (const pattern of extractStringLiterals(ignoreBlock)) {
          lintIgnorePatterns.add(pattern);
        }
      }

      const pluginsBlock = extractNamedBlock(lintBlock, "plugins", "[", "]");
      if (pluginsBlock) {
        for (const plugin of extractStringLiterals(pluginsBlock)) {
          activePlugins.add(plugin);
        }
      }

      const jsPluginsBlock = extractNamedBlock(lintBlock, "jsPlugins", "[", "]");
      if (jsPluginsBlock) {
        for (const specifier of extractStringLiterals(jsPluginsBlock)) {
          const resolved = resolveJsPluginName(root, specifier);
          if (resolved) activePlugins.add(resolved);
          if (specifier.startsWith(".")) {
            const rel = normalizeRepoPath(
              NodePath.relative(root, NodePath.resolve(root, specifier)),
            );
            if (NodeFS.existsSync(NodePath.resolve(root, specifier))) {
              configSources.push(rel);
            }
          }
        }
      }

      // Include any rule namespace explicitly configured in lint.rules / lint.overrides.
      for (const match of lintBlock.matchAll(/["']([a-z][a-z0-9-]*)\/[a-z0-9-]+["']\s*:/gu)) {
        if (match[1]) activePlugins.add(match[1]);
      }

      const suppressionRuleMatch =
        /["']n9code\/require-suppression-reason["']\s*:\s*["'](error|warn|off)["']/u.exec(
          lintBlock,
        );
      if (suppressionRuleMatch && suppressionRuleMatch[1] !== "off") {
        requireSuppressionReason = true;
      }

      const optionsBlock = extractNamedBlock(lintBlock, "options", "{", "}");
      if (optionsBlock && /\btypeCheck\s*:\s*true\b/u.test(optionsBlock)) {
        typeCheckEnabled = true;
      }
    }
  }

  const suppressionRulePath = NodePath.join(
    root,
    "oxlint-plugin-n9code/rules/require-suppression-reason.ts",
  );
  if (NodeFS.existsSync(suppressionRulePath)) {
    configSources.push("oxlint-plugin-n9code/rules/require-suppression-reason.ts");
    const ruleSource = NodeFS.readFileSync(suppressionRulePath, "utf8");
    if (ruleSource.includes("@effect-diagnostics")) {
      bannedDirectives.add("@effect-diagnostics");
    }
  }
  if (activePlugins.has("effecttsgo")) {
    bannedDirectives.add("@effect-diagnostics");
  }
  if (typeCheckEnabled || activePlugins.has("typescript")) {
    bannedDirectives.add("@ts-ignore");
    bannedDirectives.add("@ts-nocheck");
  }

  return {
    activePlugins: [...activePlugins].sort(),
    lintIgnorePatterns: [...lintIgnorePatterns].sort(),
    requireSuppressionReason,
    typeCheckEnabled,
    bannedDirectives: [...bannedDirectives].sort(),
    configSources: [...new Set(configSources)].sort(),
  };
}

const ignoreGlobToRegExp = (pattern: string): RegExp => {
  const norm = normalizeRepoPath(pattern).replace(/^\.\//, "");
  let regex = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        regex += "(?:.*/)?";
        i += 2;
      } else {
        regex += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      regex += "[^/]*";
    } else if (ch === "?") {
      regex += "[^/]";
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regex += "(?:/.*)?$";
  return new RegExp(regex);
};

export const matchesIgnorePatterns = (
  file: string,
  ignorePatterns: ReadonlyArray<string>,
): boolean => {
  const norm = normalizeRepoPath(file);
  return ignorePatterns.some((pattern) => {
    const trimmed = normalizeRepoPath(pattern).replace(/\/+$/, "");
    if (!trimmed) return false;
    if (!trimmed.includes("*") && !trimmed.includes("?") && !trimmed.includes("/")) {
      return norm === trimmed || norm.startsWith(`${trimmed}/`) || norm.includes(`/${trimmed}/`);
    }
    return ignoreGlobToRegExp(trimmed).test(norm);
  });
};

/**
 * Parses `git diff --unified=0` output into exact contiguous deleted and added blocks.
 */
export function parseUnifiedDiffHunks(diffText: string): Array<DiffHunk> {
  const hunks: Array<DiffHunk> = [];
  let currentDeleted: Array<string> = [];
  let currentAdded: Array<DiffAddedLine> = [];
  let inHunk = false;
  let nextNewLine = 0;

  const flush = () => {
    if (currentDeleted.length > 0 || currentAdded.length > 0) {
      hunks.push({ deletedLines: currentDeleted, addedLines: currentAdded });
      currentDeleted = [];
      currentAdded = [];
    }
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(rawLine);
    if (header?.[1]) {
      flush();
      inHunk = true;
      nextNewLine = Number.parseInt(header[1], 10);
      continue;
    }
    if (!inHunk) continue;
    if (
      rawLine.startsWith("diff --git ") ||
      rawLine.startsWith("--- ") ||
      rawLine.startsWith("+++ ")
    ) {
      flush();
      inHunk = false;
      continue;
    }
    if (rawLine.startsWith("\\ No newline at end of file")) continue;
    if (rawLine.startsWith("-")) {
      currentDeleted.push(rawLine.slice(1));
    } else if (rawLine.startsWith("+")) {
      currentAdded.push({ line: nextNewLine, text: rawLine.slice(1) });
      nextNewLine += 1;
    } else if (rawLine.startsWith(" ")) {
      flush();
      nextNewLine += 1;
    }
  }
  flush();
  return hunks;
}

/**
 * Exempts ONLY exact moved blocks (identical line count, identical exact contents, identical
 * hunk boundaries) consumed 1-to-1 against deleted blocks. Rejects fuzzy 90% subsequence or
 * partial cross-file matching (CC-06).
 */
export function extractExactMovedBlockExemptions(
  fileHunks: ReadonlyMap<string, ReadonlyArray<DiffHunk>>,
): { readonly exemptLinesByFile: Map<string, Set<number>>; readonly exactMovedBlockCount: number } {
  const deletedBlockCounts = new Map<string, number>();
  for (const hunks of fileHunks.values()) {
    for (const hunk of hunks) {
      if (hunk.deletedLines.length === 0) continue;
      const key = hunk.deletedLines.join("\n");
      deletedBlockCounts.set(key, (deletedBlockCounts.get(key) ?? 0) + 1);
    }
  }

  const exemptLinesByFile = new Map<string, Set<number>>();
  let exactMovedBlockCount = 0;

  for (const [file, hunks] of fileHunks) {
    for (const hunk of hunks) {
      if (hunk.addedLines.length === 0) continue;
      const key = hunk.addedLines.map((entry) => entry.text).join("\n");
      const remaining = deletedBlockCounts.get(key) ?? 0;
      if (remaining > 0) {
        deletedBlockCounts.set(key, remaining - 1);
        exactMovedBlockCount += 1;
        let exempt = exemptLinesByFile.get(file);
        if (!exempt) {
          exempt = new Set<number>();
          exemptLinesByFile.set(file, exempt);
        }
        for (const entry of hunk.addedLines) exempt.add(entry.line);
      }
    }
  }

  return { exemptLinesByFile, exactMovedBlockCount };
}

const DIRECTIVE_COMMENT_RE =
  /^\s*(?:\/\/|\/\*+|\*)\s*(?:(?:oxlint|eslint)-(?:disable|enable)|@ts-(?:expect-error|ignore|nocheck)|@effect-diagnostics)/u;
const OWN_LINE_COMMENT_RE = /^\s*(?:\/\/|\/\*|\*)/u;
const DISABLE_DIRECTIVE_RE =
  /(?:\/\/|\/\*)\s*(oxlint|eslint)-disable(?:-(?:next-line|line))?(?![\w-])(.*)$/u;
const TS_DIRECTIVE_RE = /(?:\/\/|\/\*)\s*(@ts-(?:expect-error|ignore|nocheck))(?![\w-])(.*)$/u;
const EFFECT_DIRECTIVE_RE = /(?:\/\/|\/\*)\s*(@effect-diagnostics)(?![\w-])/u;

const hasExplainingCommentAbove = (
  fileLines: ReadonlyArray<string>,
  lineNumber: number,
): boolean => {
  let idx = lineNumber - 2;
  while (idx >= 0) {
    const raw = fileLines[idx] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "/*" || trimmed === "*/" || trimmed === "*") {
      idx -= 1;
      continue;
    }
    if (DIRECTIVE_COMMENT_RE.test(raw)) {
      idx -= 1;
      continue;
    }
    return OWN_LINE_COMMENT_RE.test(raw);
  }
  return false;
};

const REGEX_PREV_CHAR_RE = /[=(:,[!&|?{};+\-*/%^~<>]/u;

const extractCodeAndComment = (
  line: string,
): { readonly code: string; readonly comment: string | undefined } => {
  let code = "";
  const comments: Array<string> = [];
  let i = 0;
  let quote: "'" | '"' | "`" | null = null;
  let escaped = false;
  let lastNonSpace = "";

  while (i < line.length) {
    const ch = line[i]!;
    const next = line[i + 1];
    if (quote !== null) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      comments.push(line.slice(i));
      break;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < line.length && !(line[i] === "*" && line[i + 1] === "/")) i += 1;
      i = Math.min(line.length, i + 2);
      comments.push(line.slice(start, i));
      code += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      code += " ";
      lastNonSpace = ch;
      i += 1;
      continue;
    }
    // Skip regex literals such as `/\bas\s+any\b/` so regex patterns never look like code tokens.
    if (ch === "/" && (lastNonSpace === "" || REGEX_PREV_CHAR_RE.test(lastNonSpace))) {
      i += 1;
      let inCharClass = false;
      let regexEscaped = false;
      while (i < line.length) {
        const cur = line[i]!;
        if (regexEscaped) {
          regexEscaped = false;
        } else if (cur === "\\") {
          regexEscaped = true;
        } else if (cur === "[") {
          inCharClass = true;
        } else if (cur === "]") {
          inCharClass = false;
        } else if (cur === "/" && !inCharClass) {
          i += 1;
          while (i < line.length && /[a-z]/iu.test(line[i]!)) i += 1;
          break;
        }
        i += 1;
      }
      code += " ";
      lastNonSpace = "/";
      continue;
    }
    code += ch;
    if (!/\s/u.test(ch)) lastNonSpace = ch;
    i += 1;
  }

  return {
    code,
    comment: comments.length > 0 ? comments.join(" ") : undefined,
  };
};

const stripTrailingBlockClose = (text: string): string => text.replace(/\*\/\s*$/u, "").trim();

const extractDirectiveRuleTokens = (beforeReason: string): Array<string> =>
  beforeReason
    .split(/[,\s]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && token !== "*/");

const inspectAddedLine = (input: {
  readonly file: string;
  readonly line: number;
  readonly text: string;
  readonly fileLines: ReadonlyArray<string>;
  readonly config: DerivedQualityConfig;
}): Array<QualityViolation> => {
  const { file, line, text, fileLines, config } = input;
  const violations: Array<QualityViolation> = [];
  const activePluginSet = new Set(config.activePlugins);
  const bannedSet = new Set(config.bannedDirectives);
  const snippet = text.trim();

  // Extract real comments and non-string/non-regex code so directive text in literals is ignored.
  const { code: codeOnly, comment: commentText } = extractCodeAndComment(text);

  if (commentText !== undefined) {
    if (bannedSet.has("@effect-diagnostics") && EFFECT_DIRECTIVE_RE.test(commentText)) {
      violations.push({
        file,
        line,
        rule: "banned-suppression-directive",
        message:
          "Use `oxlint-disable[-next-line] effecttsgo/<rule-in-kebab-case> -- reason` instead of `@effect-diagnostics`.",
        snippet,
      });
    }

    const tsMatch = TS_DIRECTIVE_RE.exec(commentText);
    if (tsMatch?.[1]) {
      const directive = tsMatch[1];
      const trailing = stripTrailingBlockClose(tsMatch[2] ?? "")
        .replace(/^[\s:-]+/u, "")
        .trim();
      if (bannedSet.has(directive)) {
        violations.push({
          file,
          line,
          rule: "banned-suppression-directive",
          message: `Avoid ${directive}; use @ts-expect-error with an explicit reason instead.`,
          snippet,
        });
      } else if (
        config.requireSuppressionReason &&
        trailing.length === 0 &&
        !hasExplainingCommentAbove(fileLines, line)
      ) {
        violations.push({
          file,
          line,
          rule: "unreasoned-suppression-directive",
          message: `Explain why ${directive} is needed inline or in a comment on the line above.`,
          snippet,
        });
      }
    }

    const disableMatch = DISABLE_DIRECTIVE_RE.exec(commentText);
    if (disableMatch) {
      const rest = stripTrailingBlockClose(disableMatch[2] ?? "");
      const reasonSplit = rest.split(/\s+--\s+/u);
      const rulesPart = (reasonSplit[0] ?? "").trim();
      const reasonPart = reasonSplit.slice(1).join(" -- ").trim();
      const ruleTokens = extractDirectiveRuleTokens(rulesPart);

      if (ruleTokens.length === 0) {
        violations.push({
          file,
          line,
          rule: "blanket-suppression-directive",
          message: "Specify the exact lint rule(s) to disable instead of a blanket disable.",
          snippet,
        });
      } else if (activePluginSet.size > 0) {
        for (const token of ruleTokens) {
          const slashIdx = token.indexOf("/");
          if (slashIdx <= 0) continue;
          const plugin = token.slice(0, slashIdx);
          if (!activePluginSet.has(plugin)) {
            violations.push({
              file,
              line,
              rule: "unknown-lint-plugin",
              message: `Unknown lint plugin '${plugin}' in '${token}'. Configured plugins: ${config.activePlugins.join(", ")}.`,
              snippet,
            });
          }
        }
      }

      if (
        config.requireSuppressionReason &&
        reasonPart.length === 0 &&
        !hasExplainingCommentAbove(fileLines, line)
      ) {
        violations.push({
          file,
          line,
          rule: "unreasoned-suppression-directive",
          message: "End disable directives with `-- <reason>` or explain on the line above.",
          snippet,
        });
      }
    }
  }

  // Flag newly introduced explicit `any` type assertions/annotations in non-test TS files.
  const isTsSource = /\.[cm]?tsx?$/u.test(file) && !TEST_FILE_PATTERN.test(file);
  if (isTsSource) {
    const hasExplicitAny = /\bas\s+any\b|:\s*any\b|<any>/u.test(codeOnly);
    if (hasExplicitAny) {
      const justifiedOnLine = commentText !== undefined && DISABLE_DIRECTIVE_RE.test(commentText);
      const prevLine = fileLines[line - 2] ?? "";
      const prevComment = extractCodeAndComment(prevLine).comment;
      const justifiedAbove = prevComment !== undefined && DISABLE_DIRECTIVE_RE.test(prevComment);
      if (!justifiedOnLine && !justifiedAbove) {
        violations.push({
          file,
          line,
          rule: "explicit-any",
          message: "Avoid introducing explicit `any`; prefer `unknown` with narrowing.",
          snippet,
        });
      }
    }
  }

  return violations;
};

export function evaluateChangedCodeQuality(input: {
  readonly fileHunks: ReadonlyMap<string, ReadonlyArray<DiffHunk>>;
  readonly fileContents: ReadonlyMap<string, string>;
  readonly config: DerivedQualityConfig;
}): CodeQualityResult {
  const { fileHunks, fileContents, config } = input;
  const { exemptLinesByFile, exactMovedBlockCount } = extractExactMovedBlockExemptions(fileHunks);
  const checkedFiles: Array<string> = [];
  const skippedIgnoredFiles: Array<string> = [];
  const violations: Array<QualityViolation> = [];

  for (const [rawFile, hunks] of fileHunks) {
    const file = normalizeRepoPath(rawFile);
    if (!CODE_FILE_PATTERN.test(file)) continue;
    if (matchesIgnorePatterns(file, config.lintIgnorePatterns)) {
      skippedIgnoredFiles.push(file);
      continue;
    }
    const content = fileContents.get(file);
    if (content === undefined) continue;
    checkedFiles.push(file);

    const fileLines = content.split(/\r?\n/);
    const exemptLines = exemptLinesByFile.get(file);
    for (const hunk of hunks) {
      for (const added of hunk.addedLines) {
        if (exemptLines?.has(added.line)) continue;
        violations.push(
          ...inspectAddedLine({
            file,
            line: added.line,
            text: added.text,
            fileLines,
            config,
          }),
        );
      }
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: checkedFiles.sort(),
    skippedIgnoredFiles: skippedIgnoredFiles.sort(),
    exactMovedBlockCount,
    violations,
    config,
  };
}

export function formatCodeQualityReport(result: CodeQualityResult): string {
  if (result.ok) {
    return (
      `check:code-quality:changed: ok (${result.checkedFiles.length} code files checked, ` +
      `${result.exactMovedBlockCount} exact moved block(s) exempted, ` +
      `${result.config.activePlugins.length} derived lint plugins)`
    );
  }
  const lines = [
    `check:code-quality:changed: found ${result.violations.length} violation(s) across ${result.checkedFiles.length} file(s):`,
  ];
  for (const violation of result.violations) {
    lines.push(`  ${violation.file}:${violation.line} [${violation.rule}] ${violation.message}`);
  }
  return lines.join("\n");
}

const collectBytes = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runCollect(stream).pipe(Effect.map((chunks) => Buffer.concat(chunks)));

const runGit = Effect.fn("codeQualityChanged.runGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", ["-c", "core.quotePath=false", ...args], { cwd }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectBytes(handle.stdout), collectBytes(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* Effect.fail(
          `check:code-quality:changed: git ${args.join(" ")} exited with ${exitCode}: ${stderr.toString().trim()}`,
        );
      }
      return stdout;
    }),
  );
});

const resolveBaseRef = Effect.fn("codeQualityChanged.resolveBaseRef")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  const candidates = Option.isSome(explicitRef)
    ? [{ ref: explicitRef.value, rev: explicitRef.value }]
    : (yield* runGit(root, ["remote"]))
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((name) => ({ ref: `${name}/main`, rev: `refs/remotes/${name}/main` }));
  let closest: { readonly ref: string; readonly base: string; readonly ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const base = yield* runGit(root, ["merge-base", "HEAD", rev]).pipe(
      Effect.map((stdout) => stdout.toString("utf8").trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base) continue;
    const ahead = Number(
      (yield* runGit(root, ["rev-list", "--count", `${base}..HEAD`])).toString("utf8"),
    );
    if (!closest || ahead < closest.ahead) closest = { ref, base, ahead };
  }
  if (!closest) {
    const tried = candidates.map(({ ref }) => ref).join(", ") || "a remote main";
    return yield* Effect.fail(
      `check:code-quality:changed: no merge base with ${tried}. Run git fetch or pass a ref.`,
    );
  }
  return closest;
});

export const runCodeQualityChangedForBase = Effect.fn(
  "codeQualityChanged.runCodeQualityChangedForBase",
)(function* (input: {
  readonly root: string;
  readonly base: string;
  readonly trackedChangedFiles: ReadonlyArray<string>;
  readonly untrackedFiles: ReadonlyArray<string>;
}) {
  const config = deriveQualityConfig(input.root);
  const fileHunks = new Map<string, Array<DiffHunk>>();
  const fileContents = new Map<string, string>();

  const trackedCode = input.trackedChangedFiles
    .map(normalizeRepoPath)
    .filter((file) => CODE_FILE_PATTERN.test(file));
  for (const file of trackedCode) {
    const diffBytes = yield* runGit(input.root, [
      "diff",
      "--unified=0",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      input.base,
      "--",
      file,
    ]);
    const hunks = parseUnifiedDiffHunks(diffBytes.toString("utf8"));
    fileHunks.set(file, hunks);
    const absPath = NodePath.join(input.root, file);
    if (NodeFS.existsSync(absPath) && NodeFS.statSync(absPath).isFile()) {
      fileContents.set(file, NodeFS.readFileSync(absPath, "utf8"));
    }
  }

  const untrackedCode = input.untrackedFiles
    .map(normalizeRepoPath)
    .filter((file) => CODE_FILE_PATTERN.test(file));
  for (const file of untrackedCode) {
    const absPath = NodePath.join(input.root, file);
    if (!NodeFS.existsSync(absPath) || !NodeFS.statSync(absPath).isFile()) continue;
    const content = NodeFS.readFileSync(absPath, "utf8");
    fileContents.set(file, content);
    // Match git diff's line splitting: a trailing newline terminates the last line rather than creating an empty extra line.
    const trimmedTrailingNewline = content.endsWith("\r\n")
      ? content.slice(0, -2)
      : content.endsWith("\n")
        ? content.slice(0, -1)
        : content;
    const lines = trimmedTrailingNewline.length === 0 ? [] : trimmedTrailingNewline.split(/\r?\n/);
    fileHunks.set(file, [
      {
        deletedLines: [],
        addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
      },
    ]);
  }

  return evaluateChangedCodeQuality({ fileHunks, fileContents, config });
});

const runCodeQualityCli = Effect.fn("codeQualityChanged.cli")(function* (input: {
  readonly ref: Option.Option<string>;
}) {
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const { ref, base } = yield* resolveBaseRef(root, input.ref);
  const trackedChangedFiles = parseNullDelimited(
    yield* runGit(root, ["diff", "-z", "--name-only", "--no-renames", base, "--"]),
  );
  const untrackedFiles = parseNullDelimited(
    yield* runGit(root, ["ls-files", "-z", "--others", "--exclude-standard"]),
  );

  const result = yield* runCodeQualityChangedForBase({
    root,
    base,
    trackedChangedFiles,
    untrackedFiles,
  });
  yield* Console.log(
    `check:code-quality:changed: base ${base.slice(0, 12)} (${ref})\n${formatCodeQualityReport(result)}`,
  );
  return result.ok;
});

export const checkCodeQualityChangedCommand = Command.make(
  "check-code-quality-changed",
  {
    ref: Argument.String("ref").pipe(
      Argument.withDescription("Compare against the merge base with this ref."),
      Argument.optional,
    ),
  },
  (input) =>
    runCodeQualityCli(input).pipe(
      Effect.catch((message) => Console.error(message).pipe(Effect.as(false))),
      Effect.flatMap((ok) =>
        Effect.sync(() => {
          if (!ok) process.exitCode = 1;
        }),
      ),
    ),
).pipe(
  Command.withDescription(
    "Check newly added code lines for lint/type suppression regressions with exact moved-block exemption.",
  ),
);

if (import.meta.main) {
  Command.run(checkCodeQualityChangedCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
