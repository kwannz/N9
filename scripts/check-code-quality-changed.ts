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
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  CODE_FILE_PATTERN,
  GIT_SAFE_ARGS,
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

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "of",
  "else",
  "do",
]);

const REGEX_PRECEDING_PUNCT_RE = /[=(:,[!&|?{};+\-*/%^~<>]/u;

const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/u.test(ch);
const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/u.test(ch);

const tryScanRegexLiteral = (source: string, start: number): number => {
  // Never treat JSX closing tags (`</Tag>`) as regex literals.
  if (start > 0 && source[start - 1] === "<") return -1;
  let i = start + 1;
  let inCharClass = false;
  let escaped = false;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === "[") {
      inCharClass = true;
    } else if (ch === "]") {
      inCharClass = false;
    } else if (ch === "/" && !inCharClass) {
      i += 1;
      while (i < source.length && /[a-z]/iu.test(source[i]!)) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
};

interface CommentLineSlice {
  readonly line: number;
  readonly text: string;
}

interface CommentToken {
  readonly kind: "line" | "block";
  readonly startLine: number;
  readonly endLine: number;
  readonly ownLine: boolean;
  readonly lines: ReadonlyArray<CommentLineSlice>;
}

interface LexedFile {
  readonly codeByLine: ReadonlyMap<number, string>;
  readonly comments: ReadonlyArray<CommentToken>;
  readonly commentsByLine: ReadonlyMap<number, ReadonlyArray<CommentToken>>;
  readonly ownLineCommentsByEndLine: ReadonlyMap<number, CommentToken>;
}

/**
 * Lightweight stateful JS/TS lexer that tracks strings, template literals (preserving `${...}`
 * code expressions), regex literals, line comments, and multi-line block comments across lines.
 */
const lexJsTsFile = (content: string): LexedFile => {
  const codeBuffers = new Map<number, string>();
  const comments: Array<CommentToken> = [];
  const commentsByLine = new Map<number, Array<CommentToken>>();
  const ownLineCommentsByEndLine = new Map<number, CommentToken>();
  const rawLines = content.split("\n");

  const appendCode = (lineNum: number, text: string) => {
    codeBuffers.set(lineNum, (codeBuffers.get(lineNum) ?? "") + text);
  };

  const recordComment = (token: CommentToken) => {
    comments.push(token);
    for (let ln = token.startLine; ln <= token.endLine; ln += 1) {
      let list = commentsByLine.get(ln);
      if (!list) {
        list = [];
        commentsByLine.set(ln, list);
      }
      list.push(token);
    }
    if (token.ownLine) {
      ownLineCommentsByEndLine.set(token.endLine, token);
    }
  };

  const buildCommentLines = (
    startLine: number,
    rawBody: string,
  ): ReadonlyArray<CommentLineSlice> => {
    const parts = rawBody.split("\n");
    return parts.map((part, idx) => ({
      line: startLine + idx,
      text: part.endsWith("\r") ? part.slice(0, -1) : part,
    }));
  };

  let i = 0;
  let line = 1;
  let col = 0;
  let mode: "code" | "template" = "code";
  const templateBraceDepths: Array<number> = [];
  let canStartRegex = true;

  const advanceChar = () => {
    if (content[i] === "\n") {
      line += 1;
      col = 0;
    } else {
      col += 1;
    }
    i += 1;
  };

  while (i < content.length) {
    if (mode === "template") {
      const ch = content[i]!;
      const next = content[i + 1];
      if (ch === "\\") {
        advanceChar();
        if (i < content.length) advanceChar();
        continue;
      }
      if (ch === "`") {
        advanceChar();
        appendCode(line, " ");
        mode = "code";
        canStartRegex = false;
        continue;
      }
      if (ch === "$" && next === "{") {
        advanceChar();
        advanceChar();
        appendCode(line, " ");
        templateBraceDepths.push(0);
        mode = "code";
        canStartRegex = true;
        continue;
      }
      advanceChar();
      continue;
    }

    const ch = content[i]!;
    const next = content[i + 1];

    if (ch === "\n") {
      advanceChar();
      continue;
    }
    if (ch === "\r" || ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
      appendCode(line, ch === "\r" ? "" : ch);
      advanceChar();
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      const startLine = line;
      const startCol = col;
      const rawLinePrefix = (rawLines[startLine - 1] ?? "").slice(0, startCol);
      const ownLine = rawLinePrefix.trim() === "";
      advanceChar();
      advanceChar();
      const bodyStart = i;
      while (i < content.length && content[i] !== "\n") {
        advanceChar();
      }
      const body = content.slice(bodyStart, i);
      recordComment({
        kind: "line",
        startLine,
        endLine: startLine,
        ownLine,
        lines: buildCommentLines(startLine, body),
      });
      continue;
    }

    // Block comment (single-line or multi-line)
    if (ch === "/" && next === "*") {
      const startLine = line;
      const startCol = col;
      const rawLinePrefix = (rawLines[startLine - 1] ?? "").slice(0, startCol);
      const ownLine = rawLinePrefix.trim() === "";
      advanceChar();
      advanceChar();
      const bodyStart = i;
      let bodyEnd = content.length;
      while (i < content.length) {
        if (content[i] === "*" && content[i + 1] === "/") {
          bodyEnd = i;
          advanceChar();
          advanceChar();
          break;
        }
        advanceChar();
      }
      const endLine = line;
      recordComment({
        kind: "block",
        startLine,
        endLine,
        ownLine,
        lines: buildCommentLines(startLine, content.slice(bodyStart, bodyEnd)),
      });
      appendCode(endLine, " ");
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      advanceChar();
      while (i < content.length) {
        const cur = content[i]!;
        if (cur === "\\") {
          advanceChar();
          if (i < content.length) advanceChar();
          continue;
        }
        if (cur === quote) {
          advanceChar();
          break;
        }
        if (cur === "\n") break;
        advanceChar();
      }
      appendCode(startLine, " ");
      canStartRegex = false;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      appendCode(line, " ");
      advanceChar();
      mode = "template";
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex) {
      const regexEnd = tryScanRegexLiteral(content, i);
      if (regexEnd > 0) {
        appendCode(line, " ");
        while (i < regexEnd) advanceChar();
        canStartRegex = false;
        continue;
      }
    }

    // Track template `${...}` brace nesting
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      appendCode(line, ch);
      advanceChar();
      canStartRegex = true;
      continue;
    }
    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (top === 0) {
          templateBraceDepths.pop();
          appendCode(line, " ");
          advanceChar();
          mode = "template";
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      appendCode(line, ch);
      advanceChar();
      canStartRegex = true;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(ch)) {
      const wordStart = i;
      while (i < content.length && isIdentPart(content[i]!)) {
        advanceChar();
      }
      const word = content.slice(wordStart, i);
      appendCode(line, word);
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }

    // Numeric literal
    if (/[0-9]/u.test(ch)) {
      const numStart = i;
      while (i < content.length && /[0-9a-zA-Z_.$]/u.test(content[i]!)) {
        advanceChar();
      }
      appendCode(line, content.slice(numStart, i));
      canStartRegex = false;
      continue;
    }

    // Handle `++` / `--` so postfix increment before `/` is division, not regex.
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      appendCode(line, ch + next);
      advanceChar();
      advanceChar();
      canStartRegex = false;
      continue;
    }

    appendCode(line, ch);
    advanceChar();
    canStartRegex = REGEX_PRECEDING_PUNCT_RE.test(ch);
  }

  return {
    codeByLine: codeBuffers,
    comments,
    commentsByLine,
    ownLineCommentsByEndLine,
  };
};

const stripJsCommentsPreservingStrings = (source: string): string => {
  let out = "";
  let i = 0;
  let mode: "code" | "template" = "code";
  const templateBraceDepths: Array<number> = [];
  let canStartRegex = true;

  while (i < source.length) {
    if (mode === "template") {
      const ch = source[i]!;
      const next = source[i + 1];
      if (ch === "\\") {
        out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "`") {
        out += ch;
        i += 1;
        mode = "code";
        canStartRegex = false;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += "${";
        i += 2;
        templateBraceDepths.push(0);
        mode = "code";
        canStartRegex = true;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i = Math.min(source.length, i + 2);
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i]!;
        out += cur;
        i += 1;
        if (cur === "\\" && i < source.length) {
          out += source[i]!;
          i += 1;
          continue;
        }
        if (cur === quote || cur === "\n") break;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      mode = "template";
      continue;
    }
    if (ch === "/" && canStartRegex) {
      const regexEnd = tryScanRegexLiteral(source, i);
      if (regexEnd > 0) {
        out += source.slice(i, regexEnd);
        i = regexEnd;
        canStartRegex = false;
        continue;
      }
    }
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      out += ch;
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (top === 0) {
          templateBraceDepths.pop();
          out += ch;
          i += 1;
          mode = "template";
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      out += ch;
      i += 1;
      canStartRegex = true;
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < source.length && isIdentPart(source[i]!)) i += 1;
      const word = source.slice(start, i);
      out += word;
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      continue;
    }
    if (!/\s/u.test(ch)) {
      canStartRegex = REGEX_PRECEDING_PUNCT_RE.test(ch);
    }
    out += ch;
    i += 1;
  }

  return out;
};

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

/**
 * Extracts a property block (`<propertyName>: { ... }` or `[...]`) while skipping comments
 * and string literals so earlier comments or string values can never hijack extraction.
 * When `topLevelOnly` is true, only matches direct properties of the enclosing object literal.
 */
const extractNamedBlock = (
  source: string,
  propertyName: string,
  open: "{" | "[",
  close: "}" | "]",
  options: { readonly topLevelOnly?: boolean } = {},
): string | undefined => {
  const topLevelOnly = options.topLevelOnly ?? false;
  let i = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;

  const skipWhitespaceAndComments = (pos: number): number => {
    let p = pos;
    while (p < source.length) {
      const ch = source[p]!;
      const next = source[p + 1];
      if (/\s/u.test(ch)) {
        p += 1;
        continue;
      }
      if (ch === "/" && next === "/") {
        p += 2;
        while (p < source.length && source[p] !== "\n") p += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        p += 2;
        while (p < source.length && !(source[p] === "*" && source[p + 1] === "/")) p += 1;
        p = Math.min(source.length, p + 2);
        continue;
      }
      break;
    }
    return p;
  };

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const strStart = i + 1;
      i += 1;
      let escaped = false;
      let literal = "";
      while (i < source.length) {
        const cur = source[i]!;
        i += 1;
        if (escaped) {
          literal += cur;
          escaped = false;
        } else if (cur === "\\") {
          escaped = true;
        } else if (cur === quote) {
          break;
        } else {
          literal += cur;
        }
      }
      // Allow quoted property keys such as `"lint": { ... }` at the expected depth.
      if (
        quote !== "`" &&
        literal === propertyName &&
        (!topLevelOnly || (braceDepth === 1 && bracketDepth === 0 && parenDepth === 0))
      ) {
        const afterKey = skipWhitespaceAndComments(i);
        if (source[afterKey] === ":") {
          const openIndex = skipWhitespaceAndComments(afterKey + 1);
          if (source[openIndex] === open) {
            const closeIndex = findMatchingBracket(source, openIndex, open, close);
            if (closeIndex >= 0) return source.slice(openIndex, closeIndex + 1);
            return undefined;
          }
        }
      }
      void strStart;
      continue;
    }

    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      while (i < source.length && isIdentPart(source[i]!)) i += 1;
      const ident = source.slice(start, i);
      if (
        ident === propertyName &&
        (!topLevelOnly || (braceDepth === 1 && bracketDepth === 0 && parenDepth === 0))
      ) {
        const afterKey = skipWhitespaceAndComments(i);
        if (source[afterKey] === ":") {
          const openIndex = skipWhitespaceAndComments(afterKey + 1);
          if (source[openIndex] === open) {
            const closeIndex = findMatchingBracket(source, openIndex, open, close);
            if (closeIndex >= 0) return source.slice(openIndex, closeIndex + 1);
            return undefined;
          }
        }
      }
      continue;
    }

    i += 1;
  }

  return undefined;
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
      const text = stripJsCommentsPreservingStrings(NodeFS.readFileSync(abs, "utf8"));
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
 * Fails closed when vite.config.ts is missing, unreadable, malformed, or yields no active plugins.
 */
export function deriveQualityConfig(root: string): DerivedQualityConfig {
  const configSources: Array<string> = [];
  const activePlugins = new Set<string>();
  const lintIgnorePatterns = new Set<string>();
  const bannedDirectives = new Set<string>();
  let requireSuppressionReason = false;
  let typeCheckEnabled = false;

  const viteConfigPath = NodePath.join(root, "vite.config.ts");
  if (!NodeFS.existsSync(viteConfigPath)) {
    throw new Error(
      `check:code-quality:changed: missing vite.config.ts at ${viteConfigPath}; refusing to fail open.`,
    );
  }

  let source: string;
  try {
    source = NodeFS.readFileSync(viteConfigPath, "utf8");
  } catch (error) {
    throw new Error(
      `check:code-quality:changed: unable to read vite.config.ts: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  configSources.push("vite.config.ts");
  const lintBlock = extractNamedBlock(source, "lint", "{", "}");
  if (!lintBlock) {
    throw new Error(
      "check:code-quality:changed: failed to extract `lint: { ... }` block from vite.config.ts; refusing to fail open.",
    );
  }

  const ignoreBlock = extractNamedBlock(lintBlock, "ignorePatterns", "[", "]", {
    topLevelOnly: true,
  });
  if (ignoreBlock) {
    for (const pattern of extractStringLiterals(ignoreBlock)) {
      lintIgnorePatterns.add(pattern);
    }
  }

  const pluginsBlock = extractNamedBlock(lintBlock, "plugins", "[", "]", {
    topLevelOnly: true,
  });
  if (pluginsBlock) {
    for (const plugin of extractStringLiterals(pluginsBlock)) {
      activePlugins.add(plugin);
    }
  }

  const jsPluginsBlock = extractNamedBlock(lintBlock, "jsPlugins", "[", "]", {
    topLevelOnly: true,
  });
  if (jsPluginsBlock) {
    for (const specifier of extractStringLiterals(jsPluginsBlock)) {
      const resolved = resolveJsPluginName(root, specifier);
      if (resolved) activePlugins.add(resolved);
      if (specifier.startsWith(".")) {
        const abs = NodePath.resolve(root, specifier);
        if (NodeFS.existsSync(abs)) {
          configSources.push(normalizeRepoPath(NodePath.relative(root, abs)));
        }
      }
    }
  }

  const lintWithoutComments = stripJsCommentsPreservingStrings(lintBlock);

  // Include any rule namespace explicitly configured in lint.rules / lint.overrides.
  for (const match of lintWithoutComments.matchAll(/["']([a-z][a-z0-9-]*)\/[a-z0-9-]+["']\s*:/gu)) {
    if (match[1]) activePlugins.add(match[1]);
  }

  const rulesBlock = extractNamedBlock(lintBlock, "rules", "{", "}", { topLevelOnly: true });
  const suppressionScanTarget = stripJsCommentsPreservingStrings(rulesBlock ?? lintBlock);
  const suppressionRuleMatch =
    /["']n9code\/require-suppression-reason["']\s*:\s*(?:\[\s*)?(?:["'](error|warn|off)["']|(0|1|2)\b)/u.exec(
      suppressionScanTarget,
    );
  if (suppressionRuleMatch) {
    const severity = suppressionRuleMatch[1] ?? suppressionRuleMatch[2];
    if (severity !== "off" && severity !== "0") {
      requireSuppressionReason = true;
    }
  }

  const optionsBlock = extractNamedBlock(lintBlock, "options", "{", "}", { topLevelOnly: true });
  if (optionsBlock) {
    const optionsWithoutComments = stripJsCommentsPreservingStrings(optionsBlock);
    if (/\btypeCheck\s*:\s*true\b/u.test(optionsWithoutComments)) {
      typeCheckEnabled = true;
    }
  }

  if (activePlugins.size === 0) {
    throw new Error(
      "check:code-quality:changed: derived 0 active lint plugins from vite.config.ts; refusing to fail open.",
    );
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

export const isBinaryUnifiedDiff = (diffText: string): boolean =>
  /^(?:Binary files .+ differ|GIT binary patch)\r?$/mu.test(diffText);

/**
 * Parses `git diff --unified=0` output into exact contiguous deleted and added blocks.
 * Tracks `@@ -oldStart[,oldCount] +newStart[,newCount] @@` line counts so added `++ `
 * or deleted `-- ` lines inside a hunk never prematurely terminate hunk parsing, and
 * preserves trailing `\r` bytes so CRLF/LF rewrites are not treated as exact moves.
 */
export function parseUnifiedDiffHunks(diffText: string): Array<DiffHunk> {
  const hunks: Array<DiffHunk> = [];
  let currentDeleted: Array<string> = [];
  let currentAdded: Array<DiffAddedLine> = [];
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;
  let nextNewLine = 0;

  const flush = () => {
    if (currentDeleted.length > 0 || currentAdded.length > 0) {
      hunks.push({ deletedLines: currentDeleted, addedLines: currentAdded });
      currentDeleted = [];
      currentAdded = [];
    }
  };

  const rawLines = diffText.split("\n");
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  for (const rawLine of rawLines) {
    if (!inHunk || (remainingOld === 0 && remainingNew === 0)) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(rawLine);
      if (header?.[3]) {
        flush();
        remainingOld = header[2] === undefined ? 1 : Number.parseInt(header[2], 10);
        nextNewLine = Number.parseInt(header[3], 10);
        remainingNew = header[4] === undefined ? 1 : Number.parseInt(header[4], 10);
        inHunk = remainingOld > 0 || remainingNew > 0;
        continue;
      }
      if (rawLine.startsWith("\\ No newline at end of file")) {
        continue;
      }
      if (
        rawLine.startsWith("diff --git ") ||
        rawLine.startsWith("--- ") ||
        rawLine.startsWith("+++ ")
      ) {
        flush();
        inHunk = false;
        continue;
      }
      flush();
      inHunk = false;
      continue;
    }

    if (rawLine.startsWith("\\ No newline at end of file")) {
      continue;
    }
    if (rawLine.startsWith("-") && remainingOld > 0) {
      currentDeleted.push(rawLine.slice(1));
      remainingOld -= 1;
    } else if (rawLine.startsWith("+") && remainingNew > 0) {
      currentAdded.push({ line: nextNewLine, text: rawLine.slice(1) });
      nextNewLine += 1;
      remainingNew -= 1;
    } else if (rawLine.startsWith(" ") && remainingOld > 0 && remainingNew > 0) {
      flush();
      nextNewLine += 1;
      remainingOld -= 1;
      remainingNew -= 1;
    }
  }
  flush();
  return hunks;
}

/**
 * Exempts ONLY exact moved blocks (identical line count, identical exact contents including
 * line endings, identical hunk boundaries) consumed 1-to-1 against deleted blocks in
 * deterministic file order. Deletions from test files never exempt `explicit-any` additions
 * in non-test production files (CC-06).
 */
export function extractExactMovedBlockExemptions(
  fileHunks: ReadonlyMap<string, ReadonlyArray<DiffHunk>>,
): {
  readonly exemptLinesByFile: Map<string, Set<number>>;
  readonly exemptExplicitAnyLinesByFile: Map<string, Set<number>>;
  readonly exactMovedBlockCount: number;
} {
  const sortedEntries = [...fileHunks.entries()]
    .map(([file, hunks]) => [normalizeRepoPath(file), hunks] as const)
    .sort(([a], [b]) => a.localeCompare(b));

  const prodDeletedBlockCounts = new Map<string, number>();
  const testDeletedBlockCounts = new Map<string, number>();

  for (const [file, hunks] of sortedEntries) {
    const pool = TEST_FILE_PATTERN.test(file) ? testDeletedBlockCounts : prodDeletedBlockCounts;
    for (const hunk of hunks) {
      if (hunk.deletedLines.length === 0) continue;
      const key = hunk.deletedLines.join("\n");
      pool.set(key, (pool.get(key) ?? 0) + 1);
    }
  }

  const exemptLinesByFile = new Map<string, Set<number>>();
  const exemptExplicitAnyLinesByFile = new Map<string, Set<number>>();
  let exactMovedBlockCount = 0;

  const markExempt = (
    target: Map<string, Set<number>>,
    file: string,
    lines: DiffHunk["addedLines"],
  ) => {
    let set = target.get(file);
    if (!set) {
      set = new Set<number>();
      target.set(file, set);
    }
    for (const entry of lines) set.add(entry.line);
  };

  for (const [file, hunks] of sortedEntries) {
    const isTestFile = TEST_FILE_PATTERN.test(file);
    for (const hunk of hunks) {
      if (hunk.addedLines.length === 0) continue;
      const key = hunk.addedLines.map((entry) => entry.text).join("\n");
      const prodRemaining = prodDeletedBlockCounts.get(key) ?? 0;
      const testRemaining = testDeletedBlockCounts.get(key) ?? 0;

      if (!isTestFile) {
        if (prodRemaining > 0) {
          prodDeletedBlockCounts.set(key, prodRemaining - 1);
          exactMovedBlockCount += 1;
          markExempt(exemptLinesByFile, file, hunk.addedLines);
          markExempt(exemptExplicitAnyLinesByFile, file, hunk.addedLines);
        } else if (testRemaining > 0) {
          // Test deletions can exempt moved directive blocks, but never launder `explicit-any` into production code.
          testDeletedBlockCounts.set(key, testRemaining - 1);
          exactMovedBlockCount += 1;
          markExempt(exemptLinesByFile, file, hunk.addedLines);
        }
      } else if (testRemaining > 0) {
        testDeletedBlockCounts.set(key, testRemaining - 1);
        exactMovedBlockCount += 1;
        markExempt(exemptLinesByFile, file, hunk.addedLines);
        markExempt(exemptExplicitAnyLinesByFile, file, hunk.addedLines);
      } else if (prodRemaining > 0) {
        prodDeletedBlockCounts.set(key, prodRemaining - 1);
        exactMovedBlockCount += 1;
        markExempt(exemptLinesByFile, file, hunk.addedLines);
        markExempt(exemptExplicitAnyLinesByFile, file, hunk.addedLines);
      }
    }
  }

  return { exemptLinesByFile, exemptExplicitAnyLinesByFile, exactMovedBlockCount };
}

const DIRECTIVE_LINE_RE =
  /^(?:(?:oxlint|eslint)-(?:disable(?:-(?:next-line|line))?|enable)|@ts-(?:expect-error|ignore|nocheck)|@effect-diagnostics|biome-ignore|oxfmt-ignore)(?![\w-])/u;
const DISABLE_DIRECTIVE_LINE_RE = /^(oxlint|eslint)-disable(?:-(next-line|line))?(?![\w-])(.*)$/u;
const ENABLE_DIRECTIVE_LINE_RE = /^(oxlint|eslint)-enable(?![\w-])(.*)$/u;
const TS_DIRECTIVE_LINE_RE = /^(@ts-(?:expect-error|ignore|nocheck))(?![\w-])(.*)$/u;
const EFFECT_DIRECTIVE_LINE_RE = /^@effect-diagnostics(?![\w-])/u;
const BIOME_DIRECTIVE_LINE_RE = /^biome-ignore(?![\w-])(.*)$/u;
const OXFMT_DIRECTIVE_LINE_RE = /^oxfmt-ignore(?![\w-])(.*)$/u;

const EXPLICIT_ANY_RE =
  /\b(?:as|satisfies)\s+any\b|:\s*any\b|<\s*any\b|,\s*any\b(?=\s*[>,|&[\]])|\btype\s+[A-Za-z_$][\w$]*(?:\s*<[^=]*>)?\s*=\s*any\b|\bany\s*\[\s*\]|[|&]\s*any\b/u;

const EXPLICIT_ANY_RULE_NAMES = new Set([
  "no-explicit-any",
  "typescript/no-explicit-any",
  "@typescript-eslint/no-explicit-any",
]);

const normalizeCommentLineBody = (raw: string): string => raw.replace(/^\s*\*?\s*/u, "").trim();

const isDirectiveCommentToken = (comment: CommentToken): boolean =>
  comment.lines.some((entry) => DIRECTIVE_LINE_RE.test(normalizeCommentLineBody(entry.text)));

const isEmptyCommentToken = (comment: CommentToken): boolean =>
  comment.lines.every((entry) => /^[\s*]*$/u.test(entry.text));

// Mirrors oxlint-plugin-n9code/rules/require-suppression-reason.ts: requires a non-empty,
// non-directive comment on the immediately preceding line with no blank line gap.
const hasExplainingCommentAbove = (
  ownLineCommentsByEndLine: ReadonlyMap<number, CommentToken>,
  directiveStartLine: number,
): boolean => {
  let above = ownLineCommentsByEndLine.get(directiveStartLine - 1);
  while (above && (isDirectiveCommentToken(above) || isEmptyCommentToken(above))) {
    above = ownLineCommentsByEndLine.get(above.startLine - 1);
  }
  return above !== undefined;
};

const splitRulesAndReason = (
  rest: string,
): { readonly rulesPart: string; readonly reasonPart: string } => {
  const trimmed = rest.trim();
  if (trimmed.startsWith("--")) {
    const afterDashes = trimmed.slice(2);
    if (afterDashes === "" || /^\s/u.test(afterDashes)) {
      return { rulesPart: "", reasonPart: afterDashes.trim() };
    }
  }
  const match = /\s+--(?:\s+(.*)|$)/u.exec(trimmed);
  if (!match) return { rulesPart: trimmed, reasonPart: "" };
  return {
    rulesPart: trimmed.slice(0, match.index).trim(),
    reasonPart: (match[1] ?? "").trim(),
  };
};

const extractDirectiveRuleTokens = (beforeReason: string): Array<string> =>
  beforeReason
    .split(/[,\s]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length > 0 && token !== "*/");

const isKnownLintPlugin = (plugin: string, activePluginSet: ReadonlySet<string>): boolean =>
  activePluginSet.has(plugin) ||
  (plugin === "@typescript-eslint" && activePluginSet.has("typescript"));

const extractExplicitAnyDirectiveInfo = (
  token: CommentToken,
): ReadonlyArray<{
  readonly kind: "disable" | "disable-next-line" | "disable-line" | "enable";
  readonly line: number;
  readonly rules: ReadonlyArray<string>;
}> => {
  const directives: Array<{
    readonly kind: "disable" | "disable-next-line" | "disable-line" | "enable";
    readonly line: number;
    readonly rules: ReadonlyArray<string>;
  }> = [];

  for (const entry of token.lines) {
    const body = normalizeCommentLineBody(entry.text);
    const disableMatch = DISABLE_DIRECTIVE_LINE_RE.exec(body);
    if (disableMatch) {
      const scope = disableMatch[2];
      const { rulesPart } = splitRulesAndReason(disableMatch[3] ?? "");
      directives.push({
        kind:
          scope === "next-line"
            ? "disable-next-line"
            : scope === "line"
              ? "disable-line"
              : "disable",
        line: entry.line,
        rules: extractDirectiveRuleTokens(rulesPart),
      });
      continue;
    }
    const enableMatch = ENABLE_DIRECTIVE_LINE_RE.exec(body);
    if (enableMatch) {
      const { rulesPart } = splitRulesAndReason(enableMatch[2] ?? "");
      directives.push({
        kind: "enable",
        line: entry.line,
        rules: extractDirectiveRuleTokens(rulesPart),
      });
    }
  }
  return directives;
};

const isExplicitAnySuppressedOnLine = (lexed: LexedFile, lineNumber: number): boolean => {
  const hasAnyRule = (rules: ReadonlyArray<string>) =>
    rules.some((rule) => EXPLICIT_ANY_RULE_NAMES.has(rule));

  // Same-line disable-line or inline disable targeting no-explicit-any.
  for (const token of lexed.commentsByLine.get(lineNumber) ?? []) {
    for (const dir of extractExplicitAnyDirectiveInfo(token)) {
      if (
        dir.line === lineNumber &&
        (dir.kind === "disable-line" || dir.kind === "disable") &&
        hasAnyRule(dir.rules)
      ) {
        return true;
      }
    }
  }

  // Immediately preceding line disable-next-line or disable targeting no-explicit-any.
  for (const token of lexed.commentsByLine.get(lineNumber - 1) ?? []) {
    if (token.endLine !== lineNumber - 1) continue;
    for (const dir of extractExplicitAnyDirectiveInfo(token)) {
      if ((dir.kind === "disable-next-line" || dir.kind === "disable") && hasAnyRule(dir.rules)) {
        return true;
      }
    }
  }

  // Active file/block disable before this line explicitly targeting no-explicit-any.
  let active = false;
  for (const token of lexed.comments) {
    if (token.startLine >= lineNumber) break;
    for (const dir of extractExplicitAnyDirectiveInfo(token)) {
      if (dir.line >= lineNumber) break;
      if (dir.kind === "disable" && hasAnyRule(dir.rules)) {
        active = true;
      } else if (dir.kind === "enable" && (dir.rules.length === 0 || hasAnyRule(dir.rules))) {
        active = false;
      }
    }
  }
  return active;
};

const inspectCommentTokenOnAddedLines = (input: {
  readonly file: string;
  readonly token: CommentToken;
  readonly addedTextByLine: ReadonlyMap<number, string>;
  readonly exemptLines: ReadonlySet<number> | undefined;
  readonly ownLineCommentsByEndLine: ReadonlyMap<number, CommentToken>;
  readonly config: DerivedQualityConfig;
  readonly activePluginSet: ReadonlySet<string>;
  readonly bannedSet: ReadonlySet<string>;
}): Array<QualityViolation> => {
  const {
    file,
    token,
    addedTextByLine,
    exemptLines,
    ownLineCommentsByEndLine,
    config,
    activePluginSet,
    bannedSet,
  } = input;
  const violations: Array<QualityViolation> = [];

  for (const entry of token.lines) {
    const addedRaw = addedTextByLine.get(entry.line);
    if (addedRaw === undefined) continue;
    if (exemptLines?.has(entry.line)) continue;

    const lineBody = normalizeCommentLineBody(entry.text);
    if (lineBody.length === 0) continue;
    const snippet = addedRaw.trim();

    if (bannedSet.has("@effect-diagnostics") && EFFECT_DIRECTIVE_LINE_RE.test(lineBody)) {
      violations.push({
        file,
        line: entry.line,
        rule: "banned-suppression-directive",
        message:
          "Use `oxlint-disable[-next-line] effecttsgo/<rule-in-kebab-case> -- reason` instead of `@effect-diagnostics`.",
        snippet,
      });
      continue;
    }

    const tsMatch = TS_DIRECTIVE_LINE_RE.exec(lineBody);
    if (tsMatch?.[1]) {
      const directive = tsMatch[1];
      const trailing = (tsMatch[2] ?? "").replace(/^[\s:-]+/u, "").trim();
      if (bannedSet.has(directive)) {
        violations.push({
          file,
          line: entry.line,
          rule: "banned-suppression-directive",
          message: `Avoid ${directive}; use @ts-expect-error with an explicit reason instead.`,
          snippet,
        });
      } else if (
        config.requireSuppressionReason &&
        trailing.length === 0 &&
        !hasExplainingCommentAbove(ownLineCommentsByEndLine, token.startLine)
      ) {
        violations.push({
          file,
          line: entry.line,
          rule: "unreasoned-suppression-directive",
          message: `Explain why ${directive} is needed inline or in a comment on the line above.`,
          snippet,
        });
      }
      continue;
    }

    const disableMatch = DISABLE_DIRECTIVE_LINE_RE.exec(lineBody);
    if (disableMatch) {
      const { rulesPart, reasonPart } = splitRulesAndReason(disableMatch[3] ?? "");
      const ruleTokens = extractDirectiveRuleTokens(rulesPart);

      if (ruleTokens.length === 0) {
        violations.push({
          file,
          line: entry.line,
          rule: "blanket-suppression-directive",
          message: "Specify the exact lint rule(s) to disable instead of a blanket disable.",
          snippet,
        });
      } else {
        for (const ruleToken of ruleTokens) {
          const slashIdx = ruleToken.indexOf("/");
          if (slashIdx <= 0) continue;
          const plugin = ruleToken.slice(0, slashIdx);
          if (!isKnownLintPlugin(plugin, activePluginSet)) {
            violations.push({
              file,
              line: entry.line,
              rule: "unknown-lint-plugin",
              message: `Unknown lint plugin '${plugin}' in '${ruleToken}'. Configured plugins: ${config.activePlugins.join(", ")}.`,
              snippet,
            });
          }
        }
      }

      if (
        config.requireSuppressionReason &&
        reasonPart.length === 0 &&
        !hasExplainingCommentAbove(ownLineCommentsByEndLine, token.startLine)
      ) {
        violations.push({
          file,
          line: entry.line,
          rule: "unreasoned-suppression-directive",
          message: "End disable directives with `-- <reason>` or explain on the line above.",
          snippet,
        });
      }
      continue;
    }

    const biomeMatch = BIOME_DIRECTIVE_LINE_RE.exec(lineBody);
    if (biomeMatch) {
      if (!activePluginSet.has("biome")) {
        violations.push({
          file,
          line: entry.line,
          rule: "banned-suppression-directive",
          message:
            "Avoid biome-ignore; use `oxlint-disable[-next-line] <plugin>/<rule> -- reason` instead.",
          snippet,
        });
      } else {
        const trailing = (biomeMatch[1] ?? "").replace(/^[\s:-]+/u, "").trim();
        if (
          config.requireSuppressionReason &&
          trailing.length === 0 &&
          !hasExplainingCommentAbove(ownLineCommentsByEndLine, token.startLine)
        ) {
          violations.push({
            file,
            line: entry.line,
            rule: "unreasoned-suppression-directive",
            message: "Explain why biome-ignore is needed inline or in a comment on the line above.",
            snippet,
          });
        }
      }
      continue;
    }

    const oxfmtMatch = OXFMT_DIRECTIVE_LINE_RE.exec(lineBody);
    if (oxfmtMatch) {
      const trailing = (oxfmtMatch[1] ?? "").replace(/^[\s:-]+/u, "").trim();
      if (
        config.requireSuppressionReason &&
        trailing.length === 0 &&
        !hasExplainingCommentAbove(ownLineCommentsByEndLine, token.startLine)
      ) {
        violations.push({
          file,
          line: entry.line,
          rule: "unreasoned-suppression-directive",
          message: "Explain why oxfmt-ignore is needed inline or in a comment on the line above.",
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
  readonly binaryFiles?: ReadonlySet<string>;
}): CodeQualityResult {
  const { fileHunks, fileContents, config } = input;
  const binaryFiles = new Set([...(input.binaryFiles ?? [])].map(normalizeRepoPath));
  const normalizedContents = new Map<string, string>();
  for (const [rawFile, content] of fileContents) {
    normalizedContents.set(normalizeRepoPath(rawFile), content);
  }

  // Filter non-code and lint-ignored files BEFORE computing moved-block pools so ignored
  // generated files can never launder violations into active source files (CC-06).
  const eligibleHunks = new Map<string, ReadonlyArray<DiffHunk>>();
  const skippedIgnoredFiles: Array<string> = [];

  const allFiles = new Set<string>();
  for (const rawFile of fileHunks.keys()) allFiles.add(normalizeRepoPath(rawFile));
  for (const rawFile of binaryFiles) allFiles.add(rawFile);

  const hunksByNormalizedFile = new Map<string, ReadonlyArray<DiffHunk>>();
  for (const [rawFile, hunks] of fileHunks) {
    hunksByNormalizedFile.set(normalizeRepoPath(rawFile), hunks);
  }

  for (const file of [...allFiles].sort((a, b) => a.localeCompare(b))) {
    if (!CODE_FILE_PATTERN.test(file)) continue;
    if (matchesIgnorePatterns(file, config.lintIgnorePatterns)) {
      skippedIgnoredFiles.push(file);
      continue;
    }
    eligibleHunks.set(file, hunksByNormalizedFile.get(file) ?? []);
  }

  const { exemptLinesByFile, exemptExplicitAnyLinesByFile, exactMovedBlockCount } =
    extractExactMovedBlockExemptions(eligibleHunks);

  const activePluginSet = new Set(config.activePlugins);
  const bannedSet = new Set(config.bannedDirectives);
  const checkedFiles: Array<string> = [];
  const violations: Array<QualityViolation> = [];

  for (const [file, hunks] of eligibleHunks) {
    if (binaryFiles.has(file)) {
      checkedFiles.push(file);
      violations.push({
        file,
        line: 1,
        rule: "binary-code-file",
        message: "Binary diff detected for changed code file; refusing to skip quality checks.",
        snippet: "",
      });
      continue;
    }

    const addedTextByLine = new Map<number, string>();
    for (const hunk of hunks) {
      for (const added of hunk.addedLines) {
        addedTextByLine.set(added.line, added.text);
      }
    }

    const content = normalizedContents.get(file);
    if (content === undefined) {
      // Pure deletions have no workspace file content; fail closed if added lines exist.
      if (addedTextByLine.size > 0) {
        const firstAddedLine = Math.min(...addedTextByLine.keys());
        checkedFiles.push(file);
        violations.push({
          file,
          line: firstAddedLine,
          rule: "missing-file-content",
          message: "Missing workspace content for changed code file with added lines.",
          snippet: (addedTextByLine.get(firstAddedLine) ?? "").trim(),
        });
      }
      continue;
    }

    checkedFiles.push(file);
    const lexed = lexJsTsFile(content);
    const exemptLines = exemptLinesByFile.get(file);
    const exemptAnyLines = exemptExplicitAnyLinesByFile.get(file);

    const fileViolations: Array<QualityViolation> = [];
    for (const token of lexed.comments) {
      fileViolations.push(
        ...inspectCommentTokenOnAddedLines({
          file,
          token,
          addedTextByLine,
          exemptLines,
          ownLineCommentsByEndLine: lexed.ownLineCommentsByEndLine,
          config,
          activePluginSet,
          bannedSet,
        }),
      );
    }

    const isTsSource = /\.[cm]?tsx?$/u.test(file) && !TEST_FILE_PATTERN.test(file);
    if (isTsSource) {
      for (const [lineNum, addedRaw] of [...addedTextByLine.entries()].sort(([a], [b]) => a - b)) {
        if (exemptAnyLines?.has(lineNum)) continue;
        const codeOnly = lexed.codeByLine.get(lineNum) ?? "";
        if (EXPLICIT_ANY_RE.test(codeOnly) && !isExplicitAnySuppressedOnLine(lexed, lineNum)) {
          fileViolations.push({
            file,
            line: lineNum,
            rule: "explicit-any",
            message: "Avoid introducing explicit `any`; prefer `unknown` with narrowing.",
            snippet: addedRaw.trim(),
          });
        }
      }
    }

    fileViolations.sort((a, b) => a.line - b.line);
    violations.push(...fileViolations);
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
        ChildProcess.make("git", [...GIT_SAFE_ARGS, ...args], { cwd }),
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

const splitContentPreservingCr = (content: string): Array<string> => {
  const withoutFinalLf = content.endsWith("\n") ? content.slice(0, -1) : content;
  return withoutFinalLf.length === 0 ? [] : withoutFinalLf.split("\n");
};

export const runCodeQualityChangedForBase = Effect.fn(
  "codeQualityChanged.runCodeQualityChangedForBase",
)(function* (input: {
  readonly root: string;
  readonly base: string;
  readonly trackedChangedFiles: ReadonlyArray<string>;
  readonly untrackedFiles: ReadonlyArray<string>;
}) {
  const config = yield* Effect.try({
    try: () => deriveQualityConfig(input.root),
    catch: (error) => (error instanceof Error ? error.message : String(error)),
  });
  const fileHunks = new Map<string, Array<DiffHunk>>();
  const fileContents = new Map<string, string>();
  const binaryFiles = new Set<string>();

  const trackedCode = input.trackedChangedFiles
    .map(normalizeRepoPath)
    .filter((file) => CODE_FILE_PATTERN.test(file));
  for (const file of trackedCode) {
    const diffBytes = yield* runGit(input.root, [
      "--literal-pathspecs",
      "diff",
      "--no-color",
      "--unified=0",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      input.base,
      "--",
      file,
    ]);
    const diffText = diffBytes.toString("utf8");
    const absPath = NodePath.join(input.root, file);
    const existsOnDisk = NodeFS.existsSync(absPath);

    if (isBinaryUnifiedDiff(diffText)) {
      if (existsOnDisk) {
        binaryFiles.add(file);
        fileHunks.set(file, []);
      }
      continue;
    }

    const hunks = parseUnifiedDiffHunks(diffText);
    fileHunks.set(file, hunks);
    if (existsOnDisk) {
      const contentOpt = yield* Effect.try({
        try: () =>
          NodeFS.statSync(absPath).isFile() ? NodeFS.readFileSync(absPath, "utf8") : undefined,
        catch: (error) => (error instanceof Error ? error.message : String(error)),
      }).pipe(Effect.option);
      if (Option.isSome(contentOpt) && contentOpt.value !== undefined) {
        fileContents.set(file, contentOpt.value);
      }
    }
  }

  const untrackedCode = input.untrackedFiles
    .map(normalizeRepoPath)
    .filter((file) => CODE_FILE_PATTERN.test(file));
  for (const file of untrackedCode) {
    const absPath = NodePath.join(input.root, file);
    if (!NodeFS.existsSync(absPath)) continue;
    const rawBytesOpt = yield* Effect.try({
      try: () => (NodeFS.statSync(absPath).isFile() ? NodeFS.readFileSync(absPath) : undefined),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.option);
    if (Option.isNone(rawBytesOpt) || rawBytesOpt.value === undefined) {
      fileHunks.set(file, [{ deletedLines: [], addedLines: [{ line: 1, text: "" }] }]);
      continue;
    }
    const rawBytes = rawBytesOpt.value;
    if (rawBytes.includes(0)) {
      binaryFiles.add(file);
      fileHunks.set(file, []);
      continue;
    }
    const content = rawBytes.toString("utf8");
    fileContents.set(file, content);
    const lines = splitContentPreservingCr(content);
    fileHunks.set(file, [
      {
        deletedLines: [],
        addedLines: lines.map((text, idx) => ({ line: idx + 1, text })),
      },
    ]);
  }

  return evaluateChangedCodeQuality({ fileHunks, fileContents, config, binaryFiles });
});

const resolveCliRef = (
  positionalRef: Option.Option<string>,
  baseFlag: Option.Option<string>,
): Effect.Effect<Option.Option<string>, string> => {
  if (Option.isSome(positionalRef) && Option.isSome(baseFlag)) {
    return Effect.fail(
      "check:code-quality:changed: pass either positional <ref> or --base <ref>, not both.",
    );
  }
  return Effect.succeed(Option.isSome(baseFlag) ? baseFlag : positionalRef);
};

const runCodeQualityCli = Effect.fn("codeQualityChanged.cli")(function* (input: {
  readonly ref: Option.Option<string>;
  readonly base: Option.Option<string>;
}) {
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const explicitRef = yield* resolveCliRef(input.ref, input.base);
  const { ref, base } = yield* resolveBaseRef(root, explicitRef);
  const trackedChangedFiles = parseNullDelimited(
    yield* runGit(root, ["diff", "--no-color", "-z", "--name-only", "--no-renames", base, "--"]),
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
    base: Flag.String("base").pipe(
      Flag.withDescription("Compare against the merge base with this ref (alias for <ref>)."),
      Flag.optional,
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
