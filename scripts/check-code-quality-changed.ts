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
  isJsxValueStartBefore,
  normalizeRepoPath,
  parseNullDelimited,
  trySkipRegexLiteralWithWords,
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
  "else",
  "do",
]);

const CONTROL_HEADER_KEYWORDS = new Set(["if", "while", "for", "with"]);

const EXPRESSION_END_SENTINEL = Symbol("expression-end");

// `!` is handled explicitly in the lexer so unary `!` preserves regex start while
// TS postfix non-null assertions (`expr! / 2`) keep division mode.
const REGEX_PRECEDING_PUNCT_RE = /[=(:,[&|?{};+\-*/%^~<>]/u;

const isIdentStart = (ch: string): boolean => /^[\p{ID_Start}_$]$/u.test(ch);
const isIdentPart = (ch: string): boolean => /^[\p{ID_Continue}$\u200C\u200D]$/u.test(ch);
const isJsxNameStart = (ch: string): boolean => /^[\p{ID_Start}_$]$/u.test(ch);
const isJsxNamePart = (ch: string): boolean => /^[\p{ID_Continue}_$]$/u.test(ch);

const charAtCodePoint = (text: string, index: number): string => {
  const cp = text.codePointAt(index);
  return cp === undefined ? "" : String.fromCodePoint(cp);
};
const charBeforeCodePoint = (text: string, endIndex: number): string => {
  if (endIndex < 0 || endIndex >= text.length) return "";
  const low = text.charCodeAt(endIndex);
  if (low >= 0xdc00 && low <= 0xdfff && endIndex > 0) {
    const high = text.charCodeAt(endIndex - 1);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(endIndex - 1, endIndex + 1);
  }
  return text[endIndex]!;
};
const identifierStartEndingAt = (text: string, endIndex: number): number => {
  let start = endIndex + 1;
  while (start > 0) {
    const ch = charBeforeCodePoint(text, start - 1);
    if (!isIdentPart(ch)) break;
    start -= ch.length;
  }
  return start;
};

interface CommentLineSlice {
  readonly line: number;
  readonly logicalLine: number;
  readonly text: string;
}

interface CommentToken {
  readonly kind: "line" | "block";
  readonly startLine: number;
  readonly endLine: number;
  readonly startLogicalLine: number;
  readonly endLogicalLine: number;
  readonly ownLine: boolean;
  readonly lines: ReadonlyArray<CommentLineSlice>;
}

type CodeTokenKind = "ident" | "number" | "string" | "template" | "regex" | "punct";

interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly value: string;
  readonly line: number;
  readonly logicalLine: number;
  readonly statementStart?: boolean;
  readonly braceKind?: BraceKind;
  readonly raw?: string;
  readonly forOfKeyword?: boolean;
}

interface LexedFile {
  readonly tokens: ReadonlyArray<CodeToken>;
  readonly comments: ReadonlyArray<CommentToken>;
  readonly commentsByLogicalLine: ReadonlyMap<number, ReadonlyArray<CommentToken>>;
  readonly ownLineCommentsByLogicalEndLine: ReadonlyMap<number, CommentToken>;
  readonly regexLiteralSpans: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

interface ParenFrame {
  readonly controlKeyword: string | null;
  readonly isFunctionParams: boolean;
  readonly functionIsExpression: boolean;
  forOfKeywordSeen: boolean;
}

interface TypeAliasState {
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  angleDepth: number;
}

interface VarDeclState {
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  hasBinding: boolean;
  hasType: boolean;
  hasInit: boolean;
  angleDepth: number;
}

interface PendingFunctionBodyState {
  readonly kind: "block" | "functionExpression";
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  inReturnType: boolean;
  angleDepth: number;
}

interface PendingClassContextState {
  readonly kind: "declaration" | "expression";
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
}

interface ImportEqualsState {
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  phase: "header" | "value";
}

type BraceKind = "block" | "expression" | "functionExpression" | "type" | "jsxExpr" | "jsxTagExpr";

interface ClassifiableToken {
  readonly kind: string;
  readonly value: string;
  readonly logicalLine?: number;
  readonly braceKind?: string;
  readonly forOfKeyword?: boolean;
}

const isLineTerminator = (ch: string): boolean =>
  ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";

const isForHeaderFrame = (frame: ParenFrame | undefined): boolean =>
  frame?.controlKeyword === "for" || frame?.controlKeyword === "for-await";

const FOR_OF_NON_BINDING_PRECEDING_WORDS = new Set([
  "const",
  "let",
  "var",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
  "return",
  "throw",
  "case",
  "else",
  "do",
  "extends",
]);

const FOR_HEADER_TYPE_PREFIX_IDENTS = new Set(["keyof", "typeof", "readonly", "unique"]);

const forHeaderTokenCanStartType = (
  token: { readonly kind: string; readonly value: string } | undefined,
): boolean => {
  if (token === undefined) return true;
  if (token.kind === "punct") {
    return [":", "|", "&", "?", "<", ",", "=>", "=", "(", "[", "{"].includes(token.value);
  }
  return token.kind === "ident" ? FOR_HEADER_TYPE_PREFIX_IDENTS.has(token.value) : false;
};

const forOfTypedBindingEndsBeforeOf = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  beforeOfIdx: number,
): boolean => {
  const endpoint = tokens[beforeOfIdx];
  if (endpoint === undefined) return false;
  const angleClose = endpoint.kind === "punct" && endpoint.value === ">";
  const identType = endpoint.kind === "ident";
  const literalType =
    endpoint.kind === "string" || endpoint.kind === "number" || endpoint.kind === "template";
  if (!angleClose && !identType && !literalType) return false;
  let forOpenIdx = -1;
  let parenBalance = 0;
  for (let k = beforeOfIdx; k >= 0; k -= 1) {
    const tok = tokens[k]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === ")") parenBalance += 1;
    else if (tok.value === "(") {
      if (parenBalance === 0) {
        forOpenIdx = k;
        break;
      }
      parenBalance -= 1;
    }
  }
  if (forOpenIdx < 0) return false;
  const first = tokens[forOpenIdx + 1];
  if (!(first?.kind === "ident" && ["const", "let", "var", "using"].includes(first.value))) {
    return false;
  }
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let sawColon = false;
  let conditionalQuestions = 0;
  for (let k = forOpenIdx + 1; k <= beforeOfIdx; k += 1) {
    const tok = tokens[k]!;
    if (
      tok.kind === "ident" &&
      tok.value === "in" &&
      paren === 0 &&
      bracket === 0 &&
      brace === 0 &&
      angle === 0 &&
      sawColon &&
      !forHeaderTokenCanStartType(tokens[k - 1])
    ) {
      return false;
    }
    if (tok.kind !== "punct") continue;
    if (tok.value === "=>") continue;
    if (tok.value === "<") {
      angle += 1;
      continue;
    }
    if (tok.value === ">") {
      if (angle === 0) return false;
      angle -= 1;
      continue;
    }
    if (tok.value === "(") {
      paren += 1;
      continue;
    }
    if (tok.value === ")") {
      if (paren === 0) return false;
      paren -= 1;
      continue;
    }
    if (tok.value === "[") {
      bracket += 1;
      continue;
    }
    if (tok.value === "]") {
      if (bracket === 0) return false;
      bracket -= 1;
      continue;
    }
    if (tok.value === "{" || tok.value === "${") {
      brace += 1;
      continue;
    }
    if (tok.value === "}") {
      if (brace === 0) return false;
      brace -= 1;
      continue;
    }
    if (paren !== 0 || bracket !== 0 || brace !== 0 || angle !== 0) continue;
    if (tok.value === ";") return false;
    if (tok.value === "=" || tok.value === ",") return false;
    if (tok.value === ":") {
      if (!sawColon) {
        sawColon = true;
        continue;
      }
      if (conditionalQuestions > 0) {
        conditionalQuestions -= 1;
        continue;
      }
      return false;
    }
    if (tok.value === "?") {
      if (!sawColon) return false;
      conditionalQuestions += 1;
      continue;
    }
  }
  return (
    sawColon &&
    angle === 0 &&
    paren === 0 &&
    bracket === 0 &&
    brace === 0 &&
    conditionalQuestions === 0
  );
};

const isForOfKeywordToken = (
  word: string,
  topParen: ParenFrame | undefined,
  beforeOf: ClassifiableToken | undefined,
  tokens?: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  beforeOfIdx = -1,
): boolean => {
  if (word !== "of" || !isForHeaderFrame(topParen) || topParen === undefined) return false;
  if (topParen.forOfKeywordSeen) return false;
  if (beforeOf === undefined) return false;
  const bindingEnd =
    (beforeOf.kind === "ident" &&
      (!FOR_OF_NON_BINDING_PRECEDING_WORDS.has(beforeOf.value) ||
        (tokens !== undefined && forOfTypedBindingEndsBeforeOf(tokens, beforeOfIdx)))) ||
    beforeOf.value === "]" ||
    beforeOf.value === "}" ||
    beforeOf.value === ")" ||
    ((beforeOf.value === ">" ||
      (beforeOf.kind === "ident" && beforeOf.value === "void") ||
      beforeOf.kind === "string" ||
      beforeOf.kind === "number" ||
      beforeOf.kind === "template") &&
      tokens !== undefined &&
      forOfTypedBindingEndsBeforeOf(tokens, beforeOfIdx));
  if (!bindingEnd) return false;
  topParen.forOfKeywordSeen = true;
  return true;
};

const NON_CONTINUATION_IDENTS = new Set([
  "typeof",
  "void",
  "delete",
  "new",
  "await",
  "yield",
  "in",
  "instanceof",
  "else",
  "do",
  "case",
  "extends",
]);

const CONTEXTUAL_ASI_IDENTS = new Set(["of", "as", "satisfies"]);

const topBraceKindBeforeTokens = (
  tokens: ReadonlyArray<ClassifiableToken>,
  idx: number,
): string | undefined => {
  let depth = 0;
  for (let k = idx - 1; k >= 0; k -= 1) {
    const tok = tokens[k]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === "}") {
      depth += 1;
    } else if (tok.value === "{") {
      if (depth === 0) return tok.braceKind;
      depth -= 1;
    }
  }
  return undefined;
};

const isDeclarationContextAt = (
  tokens: ReadonlyArray<ClassifiableToken>,
  endIdx: number,
  atLineStart = false,
): boolean => {
  let idx = endIdx;
  let declarationStartLine: number | undefined;
  while (idx >= 0) {
    const tok = tokens[idx]!;
    if (
      tok.kind === "ident" &&
      (tok.value === "async" || tok.value === "declare" || tok.value === "abstract")
    ) {
      const modifierApplies =
        declarationStartLine === undefined
          ? !atLineStart
          : tok.logicalLine === undefined || tok.logicalLine === declarationStartLine;
      if (modifierApplies) {
        if (tok.logicalLine !== undefined) declarationStartLine = tok.logicalLine;
        idx -= 1;
        continue;
      }
    }
    if (declarationStartLine !== undefined && tok.logicalLine !== undefined) {
      atLineStart = tok.logicalLine < declarationStartLine;
    }
    if (tok.kind === "punct") {
      if (tok.value === ":") {
        const topKind = topBraceKindBeforeTokens(tokens, idx);
        if (topKind !== undefined && topKind !== "block" && topKind !== "functionExpression")
          return false;
        return isCaseLabelColon(tokens, idx) || isLabelColonTokens(tokens, idx);
      }
      if (tok.value === ";" || tok.value === "{" || tok.value === "}" || tok.value === ")") {
        return true;
      }
      if (
        tok.value === "]" ||
        tok.value === "!" ||
        tok.value === "++" ||
        tok.value === "--" ||
        tok.value === ">" ||
        tok.value === "regex"
      ) {
        return atLineStart;
      }
      return false;
    }
    if (tok.kind === "ident") {
      if (tok.value === "export" || tok.value === "default") return true;
      if (tok.value === "else" || tok.value === "do") return true;
      if (!atLineStart) return false;
      if (CONTEXTUAL_ASI_IDENTS.has(tok.value)) return tok.forOfKeyword !== true;
      if (NON_CONTINUATION_IDENTS.has(tok.value)) {
        const prev = tokens[idx - 1];
        return prev?.kind === "punct" && (prev.value === "." || prev.value === "?.");
      }
      return true;
    }
    return atLineStart;
  }
  return true;
};

const isExportDefaultContextAt = (
  tokens: ReadonlyArray<ClassifiableToken>,
  endIdx: number,
): boolean => {
  let idx = endIdx;
  while (idx >= 0) {
    const tok = tokens[idx]!;
    if (
      tok.kind === "ident" &&
      (tok.value === "async" || tok.value === "declare" || tok.value === "abstract")
    ) {
      idx -= 1;
      continue;
    }
    return (
      tok.kind === "ident" &&
      tok.value === "default" &&
      tokens[idx - 1]?.kind === "ident" &&
      tokens[idx - 1]?.value === "export"
    );
  }
  return false;
};

const isTypeAliasBodyBraceTokens = (
  tokens: ReadonlyArray<ClassifiableToken>,
  endIdx: number,
): boolean => {
  let idx = endIdx;
  if (tokens[idx]?.kind !== "punct" || tokens[idx]?.value !== "=") return false;
  idx -= 1;
  if (tokens[idx]?.kind === "punct" && tokens[idx]?.value === ">") {
    let depth = 1;
    idx -= 1;
    while (idx >= 0 && depth > 0) {
      const tok = tokens[idx]!;
      if (tok.kind === "punct" && tok.value === ">") depth += 1;
      else if (tok.kind === "punct" && tok.value === "<") depth -= 1;
      idx -= 1;
    }
  }
  if (tokens[idx]?.kind !== "ident") return false;
  idx -= 1;
  return tokens[idx]?.kind === "ident" && tokens[idx]?.value === "type";
};

const nextSignificantCharAt = (source: string, pos: number): string => {
  let j = pos;
  while (j < source.length) {
    const ch = source[j]!;
    if (isLineTerminator(ch) || /\s/u.test(ch)) {
      j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "/") {
      j += 2;
      while (j < source.length && !isLineTerminator(source[j]!)) j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "*") {
      j += 2;
      while (j < source.length && !(source[j] === "*" && source[j + 1] === "/")) j += 1;
      j = Math.min(source.length, j + 2);
      continue;
    }
    break;
  }
  return charAtCodePoint(source, j);
};

const isAnonymousClassAheadInSource = (source: string, pos: number): boolean => {
  let j = pos;
  while (j < source.length) {
    const ch = source[j]!;
    if (isLineTerminator(ch) || /\s/u.test(ch)) {
      j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "/") {
      j += 2;
      while (j < source.length && !isLineTerminator(source[j]!)) j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "*") {
      j += 2;
      while (j < source.length && !(source[j] === "*" && source[j + 1] === "/")) j += 1;
      j = Math.min(source.length, j + 2);
      continue;
    }
    break;
  }
  if (j >= source.length) return false;
  if (!isIdentStart(charAtCodePoint(source, j))) return true;
  let k = j;
  while (k < source.length) {
    const cp = charAtCodePoint(source, k);
    if (!isIdentPart(cp)) break;
    k += cp.length;
  }
  const nextWord = source.slice(j, k);
  return nextWord === "extends" || nextWord === "implements";
};

const isClassKeywordAt = (source: string, pos: number): boolean => {
  const next = nextSignificantCharAt(source, pos);
  return next !== "" && (isIdentStart(next) || next === "{" || next === "<");
};

const isFunctionKeywordAt = (source: string, pos: number): boolean => {
  const next = nextSignificantCharAt(source, pos);
  return next !== "" && (isIdentStart(next) || next === "(" || next === "*" || next === "<");
};

const findDecoratorPrefix = (
  tokens: ReadonlyArray<ClassifiableToken>,
  endIdx: number,
): { readonly beforeIdx: number; readonly firstDecoratorIdx: number } | null => {
  if (endIdx < 0) return null;
  let idx = endIdx;
  let firstDecoratorIdx = -1;
  while (idx >= 0) {
    const tok = tokens[idx]!;
    if (tok.kind === "ident") {
      idx -= 1;
      continue;
    }
    if (tok.kind !== "punct") break;
    if (tok.value === "." || tok.value === "?.") {
      idx -= 1;
      continue;
    }
    if (tok.value === "@") {
      firstDecoratorIdx = idx;
      idx -= 1;
      continue;
    }
    if (tok.value === ")" || tok.value === "]") {
      const closeVal = tok.value;
      const openVal = closeVal === ")" ? "(" : "[";
      let depth = 0;
      let cursor = idx;
      while (cursor >= 0) {
        const t = tokens[cursor]!;
        if (t.kind === "punct") {
          if (t.value === closeVal) depth += 1;
          else if (t.value === openVal) {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        cursor -= 1;
      }
      if (cursor < 0) break;
      idx = cursor - 1;
      continue;
    }
    break;
  }
  if (firstDecoratorIdx < 0) return null;
  return { beforeIdx: firstDecoratorIdx - 1, firstDecoratorIdx };
};

const tryScanRegexLiteral = (source: string, start: number, isTsx = false): number => {
  // Never treat JSX closing tags (`</Tag>`) as regex literals in TSX files.
  if (isTsx && start > 0 && source[start - 1] === "<") return -1;
  let j = start + 1;
  let inCharClass = false;
  let escaped = false;
  while (j < source.length) {
    const ch = source[j]!;
    if (isLineTerminator(ch)) return -1;
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === "[") {
      inCharClass = true;
    } else if (ch === "]") {
      inCharClass = false;
    } else if (ch === "/" && !inCharClass) {
      j += 1;
      while (j < source.length && /[a-z]/iu.test(source[j]!)) j += 1;
      return j;
    }
    j += 1;
  }
  return -1;
};

const REGEX_PRECEDING_WORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "new",
  "in",
  "instanceof",
  "yield",
  "await",
  "else",
  "do",
]);

const trySkipRegexLiteral = (text: string, start: number, isTsx = false): number =>
  trySkipRegexLiteralWithWords(text, start, REGEX_PRECEDING_WORDS, isTsx);

const skipJsTriviaAt = (source: string, start: number): number => {
  let j = start;
  while (j < source.length) {
    const ch = source[j]!;
    if (isLineTerminator(ch) || /\s/u.test(ch)) {
      j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "/") {
      j += 2;
      while (j < source.length && !isLineTerminator(source[j]!)) j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "*") {
      j += 2;
      while (j < source.length && !(source[j] === "*" && source[j + 1] === "/")) j += 1;
      j = Math.min(source.length, j + 2);
      continue;
    }
    break;
  }
  return j;
};

const skipSimpleQuotedAt = (text: string, start: number): number => {
  const quote = text[start]!;
  let k = start + 1;
  while (k < text.length) {
    const ch = text[k]!;
    if (ch === "\\") {
      k += 2;
      continue;
    }
    if (ch === quote) return k + 1;
    k += 1;
  }
  return text.length;
};

const skipBalancedBracesSource = (text: string, openBraceIdx: number, isTsx = false): number => {
  let depth = 1;
  let k = openBraceIdx + 1;
  let lastSignificant: string | symbol = "{";
  while (k < text.length) {
    const ch = text[k]!;
    if (ch === "'" || ch === '"') {
      k = skipSimpleQuotedAt(text, k);
      lastSignificant = EXPRESSION_END_SENTINEL;
      continue;
    }
    if (ch === "`") {
      k = skipTemplateLiteralSource(text, k, isTsx);
      lastSignificant = EXPRESSION_END_SENTINEL;
      continue;
    }
    if (ch === "/" && text[k + 1] === "/") {
      k += 2;
      while (k < text.length && !isLineTerminator(text[k]!)) k += 1;
      continue;
    }
    if (ch === "/" && text[k + 1] === "*") {
      k += 2;
      while (k < text.length && !(text[k] === "*" && text[k + 1] === "/")) k += 1;
      k = Math.min(text.length, k + 2);
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(text, k, isTsx);
      if (regexEnd > 0) {
        k = regexEnd;
        lastSignificant = EXPRESSION_END_SENTINEL;
        continue;
      }
    }
    if (
      isTsx &&
      ch === "<" &&
      text[k + 1] !== "/" &&
      isJsxValueStartBefore(text, k, lastSignificant, true) &&
      !isTsxGenericArrowStart(text, k)
    ) {
      const jsxEnd = skipJsxElementSource(text, k);
      if (jsxEnd > k) {
        k = jsxEnd;
        lastSignificant = EXPRESSION_END_SENTINEL;
        continue;
      }
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
    if (!/\s/u.test(ch)) lastSignificant = ch;
    k += 1;
  }
  if (depth > 0) return text.length;
  return k + 1;
};

const sourceParenGroupFollowedByArrow = (
  source: string,
  openParenIdx: number,
  allowBlockBody = false,
): boolean => {
  if (source[openParenIdx] !== "(") return false;
  let depth = 1;
  let k = openParenIdx + 1;
  let lastSignificant: string | symbol = "(";
  while (k < source.length && depth > 0) {
    const ch = source[k]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      k = skipQuotedAt(source, k, true);
      lastSignificant = EXPRESSION_END_SENTINEL;
      continue;
    }
    if (ch === "/" && source[k + 1] === "/") {
      k += 2;
      while (k < source.length && !isLineTerminator(source[k]!)) k += 1;
      continue;
    }
    if (ch === "/" && source[k + 1] === "*") {
      k += 2;
      while (k < source.length && !(source[k] === "*" && source[k + 1] === "/")) k += 1;
      k = Math.min(source.length, k + 2);
      continue;
    }
    if (ch === "/" && lastSignificant !== EXPRESSION_END_SENTINEL) {
      const regexEnd = trySkipRegexLiteral(source, k, true);
      if (regexEnd > 0) {
        k = regexEnd;
        lastSignificant = EXPRESSION_END_SENTINEL;
        continue;
      }
    }
    if (ch === "<" && source[k + 1] === "/") return false;
    if (
      ch === "<" &&
      isJsxValueStartBefore(source, k, lastSignificant, true) &&
      !isTsxGenericArrowStart(source, k)
    ) {
      const jsxEnd = skipJsxElementSource(source, k);
      if (jsxEnd > k) {
        k = jsxEnd;
        lastSignificant = EXPRESSION_END_SENTINEL;
        continue;
      }
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) break;
    }
    if (!/\s/u.test(ch)) lastSignificant = ch;
    k += 1;
  }
  if (depth > 0) return false;
  const afterParens = skipJsTriviaAt(source, k + 1);
  if (source[afterParens] === "=" && source[afterParens + 1] === ">") return true;
  if (allowBlockBody && source[afterParens] === "{") return true;
  if (source[afterParens] !== ":") return false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let t = afterParens + 1;
  while (t < source.length) {
    const ch = source[t]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      t = skipQuotedAt(source, t, true);
      continue;
    }
    if (ch === "/" && source[t + 1] === "/") {
      t += 2;
      while (t < source.length && !isLineTerminator(source[t]!)) t += 1;
      continue;
    }
    if (ch === "/" && source[t + 1] === "*") {
      t += 2;
      while (t < source.length && !(source[t] === "*" && source[t + 1] === "/")) t += 1;
      t = Math.min(source.length, t + 2);
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(source, t, true);
      if (regexEnd > 0) {
        t = regexEnd;
        continue;
      }
    }
    if (ch === "<" && source[t + 1] === "/") return false;
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === "=" && source[t + 1] === ">") return true;
      if (allowBlockBody && ch === "{") return true;
      if (ch === ";") return false;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    }
    t += 1;
  }
  return false;
};

const skipTemplateLiteralSource = (text: string, start: number, isTsx = false): number => {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && text[i + 1] === "{") {
      i = skipBalancedBracesSource(text, i + 1, isTsx);
      continue;
    }
    i += 1;
  }
  return text.length;
};

const skipJsxQuotedSource = (source: string, start: number): number => {
  const quote = source[start]!;
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === quote) return i + 1;
    i += 1;
  }
  return source.length;
};

const skipJsxElementSource = (source: string, start: number, isTsx = true): number => {
  const skipOpeningAndChildren = (openIdx: number): number => {
    let i = openIdx + 1;
    if (source[i] === ">") return parseChildren(i + 1);
    if (source[i] === undefined || !isJsxNameStart(charAtCodePoint(source, i))) return -1;
    i += charAtCodePoint(source, i).length;
    while (i < source.length) {
      const cp = charAtCodePoint(source, i);
      if (!isJsxNamePart(cp)) break;
      i += cp.length;
    }
    let angleDepth = 1;
    let lastSignificant = "<";
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "'" || ch === '"') {
        i = skipJsxQuotedSource(source, i);
        lastSignificant = ch;
        continue;
      }
      if (ch === "`") {
        i = skipTemplateLiteralSource(source, i, isTsx);
        lastSignificant = "`";
        continue;
      }
      if (ch === "{") {
        const end = skipBalancedBracesSource(source, i, isTsx);
        if (end >= source.length) return -1;
        i = end;
        lastSignificant = "}";
        continue;
      }
      if (ch === "<") {
        angleDepth += 1;
        lastSignificant = "<";
        i += 1;
        continue;
      }
      if (ch === ">") {
        angleDepth -= 1;
        if (angleDepth === 0) {
          const selfClosing = lastSignificant === "/";
          i += 1;
          return selfClosing ? i : parseChildren(i);
        }
        lastSignificant = ">";
        i += 1;
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
        i = Math.min(source.length, i + 2);
        continue;
      }
      if (!/\s/u.test(ch)) lastSignificant = ch;
      i += 1;
    }
    return i;
  };
  const parseChildren = (startIdx: number): number => {
    let i = startIdx;
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "{") {
        const end = skipBalancedBracesSource(source, i, isTsx);
        if (end >= source.length) return -1;
        i = end;
        continue;
      }
      if (ch === "<") {
        if (source[i + 1] === "/") {
          let j = i + 2;
          while (j < source.length && source[j] !== ">") j += 1;
          return j < source.length ? j + 1 : -1;
        }
        if (
          source[i + 1] === ">" ||
          (source[i + 1] !== undefined && isJsxNameStart(charAtCodePoint(source, i + 1)))
        ) {
          const end = skipOpeningAndChildren(i);
          if (end < 0) return -1;
          i = end;
          continue;
        }
      }
      i += 1;
    }
    return -1;
  };
  return skipOpeningAndChildren(start);
};

const isTsxGenericArrowStart = (source: string, start: number): boolean => {
  let depth = 1;
  let braceDepth = 0;
  let j = start + 1;
  while (j < source.length) {
    const ch = source[j]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      j = skipQuotedAt(source, j, true);
      continue;
    }
    if (ch === "/" && source[j + 1] === "/") {
      j += 2;
      while (j < source.length && !isLineTerminator(source[j]!)) j += 1;
      continue;
    }
    if (ch === "/" && source[j + 1] === "*") {
      j += 2;
      while (j < source.length && !(source[j] === "*" && source[j + 1] === "/")) j += 1;
      j = Math.min(source.length, j + 2);
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      j += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) braceDepth -= 1;
      j += 1;
      continue;
    }
    if (ch === "=" && source[j + 1] === ">") {
      j += 2;
      continue;
    }
    if (ch === "<") {
      depth += 1;
    } else if (ch === ">") {
      depth -= 1;
      if (depth === 0) {
        const afterGeneric = skipJsTriviaAt(source, j + 1);
        return (
          source[afterGeneric] === "(" && sourceParenGroupFollowedByArrow(source, afterGeneric)
        );
      }
    }
    j += 1;
  }
  return false;
};

const GENERIC_TYPE_ARGUMENTS_STOP_WORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "export",
  "interface",
  "enum",
  "return",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "catch",
  "throw",
  "do",
  "else",
  "break",
  "continue",
  "debugger",
]);

const GENERIC_TYPE_ARGUMENT_TRAILING_WORDS = new Set([
  "as",
  "satisfies",
  "in",
  "instanceof",
  "extends",
  "is",
  "of",
  "implements",
]);

const GENERIC_TYPE_ARGUMENT_TRAILING_CHARS = new Set([
  "(",
  ".",
  "?",
  "!",
  "[",
  ",",
  ";",
  ")",
  "]",
  "}",
  "{",
  ":",
  "<",
  ">",
  "&",
  "|",
  "+",
  "-",
  "*",
  "/",
  "%",
  "^",
  "~",
  "`",
]);

const isGenericFunctionTypeStartAt = (source: string, anglePos: number): boolean => {
  if (source[anglePos] !== "<") return false;
  let angleDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let k = anglePos + 1;
  while (k < source.length) {
    const ch = source[k]!;
    const next = source[k + 1];
    if (ch === "'" || ch === '"') {
      k = skipSimpleQuotedAt(source, k);
      continue;
    }
    if (ch === "`") {
      k = skipTemplateLiteralSource(source, k, false);
      continue;
    }
    if (ch === "/" && next === "/") {
      k += 2;
      while (k < source.length && !isLineTerminator(source[k]!)) k += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      k += 2;
      while (k < source.length && !(source[k] === "*" && source[k + 1] === "/")) k += 1;
      k = Math.min(source.length, k + 2);
      continue;
    }
    if (ch === "/") return false;
    if (ch === "=" && next === ">") {
      k += 2;
      continue;
    }
    if (ch === "=") {
      k += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      k += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      k += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      k += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === ";") {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return false;
      k += 1;
      continue;
    }
    if (ch === "<") {
      angleDepth += 1;
      k += 1;
      continue;
    }
    if (ch === ">") {
      // In type contexts `>=>` is a generic closer followed by an arrow, not `>=`.
      if (next === "=" && source[k + 2] !== ">") return false;
      angleDepth -= 1;
      if (angleDepth === 0) {
        const after = skipJsTriviaAt(source, k + 1);
        if (source[after] === "{") return true;
        if (source[after] === "(") {
          return sourceParenGroupFollowedByArrow(source, after, true);
        }
        if (isIdentStart(charAtCodePoint(source, after))) {
          let w = after + charAtCodePoint(source, after).length;
          while (w < source.length) {
            const cp = charAtCodePoint(source, w);
            if (!isIdentPart(cp)) break;
            w += cp.length;
          }
          const word = source.slice(after, w);
          if (word === "extends" || word === "implements") return true;
        }
        return false;
      }
      k += 1;
      continue;
    }
    if (isIdentStart(charAtCodePoint(source, k))) {
      k += charAtCodePoint(source, k).length;
      while (k < source.length) {
        const cp = charAtCodePoint(source, k);
        if (!isIdentPart(cp)) break;
        k += cp.length;
      }
      continue;
    }
    k += 1;
  }
  return false;
};

const isGenericTypeArgumentsStartAt = (source: string, anglePos: number): boolean => {
  if (source[anglePos] !== "<") return false;
  if (source[anglePos + 1] === "=") return false;
  if (source[anglePos + 1] === "<" && !isGenericFunctionTypeStartAt(source, anglePos + 1)) {
    return false;
  }
  let angleDepth = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let k = anglePos + 1;
  const angleOpeners: Array<number> = [anglePos];
  let atTypeParamStart = true;
  while (k < source.length) {
    const ch = source[k]!;
    const next = source[k + 1];
    if (ch === "'" || ch === '"') {
      k = skipSimpleQuotedAt(source, k);
      atTypeParamStart = false;
      continue;
    }
    if (ch === "`") {
      k = skipTemplateLiteralSource(source, k, false);
      atTypeParamStart = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      k += 2;
      while (k < source.length && !isLineTerminator(source[k]!)) k += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      k += 2;
      while (k < source.length && !(source[k] === "*" && source[k + 1] === "/")) k += 1;
      k = Math.min(source.length, k + 2);
      continue;
    }
    if (ch === "/") return false;
    if (/\s/u.test(ch)) {
      k += 1;
      continue;
    }
    const atTypeParamStartBefore = atTypeParamStart;
    atTypeParamStart = ch === ",";
    if (ch === "=" && next === ">") {
      k += 2;
      continue;
    }
    if (ch === "=") {
      const opener = angleOpeners[angleOpeners.length - 1];
      if (opener === undefined || !isGenericFunctionTypeStartAt(source, opener)) return false;
      k += 1;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      k += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === "[") {
      bracketDepth += 1;
      k += 1;
      continue;
    }
    if (ch === "]") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      k += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
      k += 1;
      continue;
    }
    if (ch === ";") {
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return false;
      k += 1;
      continue;
    }
    if (ch === "<") {
      if (next === "=") return false;
      if (next === "<" && !isGenericFunctionTypeStartAt(source, k + 1)) return false;
      angleDepth += 1;
      angleOpeners.push(k);
      atTypeParamStart = true;
      k += 1;
      continue;
    }
    if (ch === ">") {
      // In type contexts `>=>` is a generic closer followed by an arrow, not `>=`.
      if (next === "=" && source[k + 2] !== ">") return false;
      angleDepth -= 1;
      if (angleDepth === 0) {
        const after = skipJsTriviaAt(source, k + 1);
        if (after >= source.length) return true;
        const afterChar = source[after]!;
        if (GENERIC_TYPE_ARGUMENT_TRAILING_CHARS.has(afterChar)) return true;
        if (afterChar === "=" && (source[after + 1] === "=" || source[after + 1] === ">")) {
          return true;
        }
        if (isIdentStart(charAtCodePoint(source, after))) {
          let w = after + charAtCodePoint(source, after).length;
          while (w < source.length) {
            const cp = charAtCodePoint(source, w);
            if (!isIdentPart(cp)) break;
            w += cp.length;
          }
          if (GENERIC_TYPE_ARGUMENT_TRAILING_WORDS.has(source.slice(after, w))) return true;
        }
        return false;
      }
      angleOpeners.pop();
      k += 1;
      continue;
    }
    if (isIdentStart(charAtCodePoint(source, k))) {
      const start = k;
      k += charAtCodePoint(source, k).length;
      while (k < source.length) {
        const cp = charAtCodePoint(source, k);
        if (!isIdentPart(cp)) break;
        k += cp.length;
      }
      const word = source.slice(start, k);
      if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        GENERIC_TYPE_ARGUMENTS_STOP_WORDS.has(word) &&
        !(
          word === "const" &&
          atTypeParamStartBefore &&
          isIdentStart(charAtCodePoint(source, skipJsTriviaAt(source, k)))
        )
      ) {
        return false;
      }
      if (atTypeParamStartBefore && (word === "const" || word === "in" || word === "out")) {
        atTypeParamStart = true;
      }
      continue;
    }
    k += 1;
  }
  return false;
};

const isGenericFunctionTypeParamsContinuation = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  source: string,
  parenPos: number,
): boolean => {
  if (source[parenPos] !== "(") return false;
  const lastIdx = tokens.length - 1;
  const last = tokens[lastIdx];
  if (last?.kind !== "punct" || last.value !== ">") return false;
  let angleDepth = 0;
  let openAngle = -1;
  for (let j = lastIdx; j >= 0; j -= 1) {
    const tok = tokens[j]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === ">") angleDepth += 1;
    else if (tok.value === "<") {
      angleDepth -= 1;
      if (angleDepth === 0) {
        openAngle = j;
        break;
      }
    }
  }
  if (openAngle < 0) return false;
  const before = tokens[openAngle - 1];
  const beforeIsTypeParamsStart =
    before === undefined ||
    (before.kind === "punct" &&
      ["=", "|", "&", "?", ":", "=>", ",", "(", "[", "{", "<"].includes(before.value)) ||
    (before.kind === "ident" &&
      [
        "is",
        "extends",
        "new",
        "keyof",
        "typeof",
        "readonly",
        "infer",
        "asserts",
        "abstract",
      ].includes(before.value));
  if (!beforeIsTypeParamsStart) return false;
  return sourceParenGroupFollowedByArrow(source, parenPos);
};
/**
 * Lightweight stateful JS/TS lexer that tracks strings, template literals (preserving `${...}`
 * code expressions), regex literals, postfix `!`, control-flow header parentheses, line comments,
 * and multi-line block comments across lines.
 */
const lexJsTsFile = (content: string, isTsx = false): LexedFile => {
  const tokens: Array<CodeToken> = [];
  const comments: Array<CommentToken> = [];
  const commentsByLogicalLine = new Map<number, Array<CommentToken>>();
  const ownLineCommentsByLogicalEndLine = new Map<number, CommentToken>();
  const regexLiteralSpans: Array<{ readonly start: number; readonly end: number }> = [];

  let i = 0;
  let line = 1;
  let logicalLine = 1;
  let mode: "code" | "template" | "jsxText" | "jsxTag" = "code";
  const templateBraceDepths: Array<number> = [];
  const templateReturnModes: Array<"code" | "jsxTag"> = [];
  const templateStartStack: Array<number> = [];
  const parenStack: Array<ParenFrame> = [];
  const braceKindStack: Array<BraceKind> = [];
  const jsxTagStack: Array<{
    angleDepth: number;
    readonly closing: boolean;
    readonly returnMode: "code" | "jsxText";
    lastSignificantChar: string;
  }> = [];
  const jsxElementStack: Array<"code" | "jsxText"> = [];
  let controlHeaderKeyword: string | null = null;
  let afterDot = false;
  let canStartRegex = true;
  let pendingFunctionContext: "declaration" | "expression" | null = null;
  let pendingFunctionAngleDepth = 0;
  let pendingFunctionExportDefault = false;
  const pendingClassContexts: Array<PendingClassContextState> = [];
  let lastClosedParen: ParenFrame | null = null;
  let pendingStatementStart = false;
  let bracketDepth = 0;
  let keywordStmtActive = false;
  let typeAliasState: TypeAliasState | null = null;
  let varDeclState: VarDeclState | null = null;
  const displacedVarDeclStates: Array<{
    readonly state: VarDeclState;
    readonly scopeBrace: number;
    readonly scopeParen: number;
    readonly scopeBracket: number;
  }> = [];
  const restoreDisplacedVarDeclStates = () => {
    while (displacedVarDeclStates.length > 0) {
      const entry = displacedVarDeclStates[displacedVarDeclStates.length - 1]!;
      if (
        braceKindStack.length >= entry.scopeBrace &&
        parenStack.length >= entry.scopeParen &&
        bracketDepth >= entry.scopeBracket
      ) {
        break;
      }
      displacedVarDeclStates.pop();
      varDeclState = entry.state;
    }
    if (
      varDeclState !== null &&
      (varDeclState.baseBrace > braceKindStack.length ||
        varDeclState.baseParen > parenStack.length ||
        varDeclState.baseBracket > bracketDepth)
    ) {
      varDeclState = null;
    }
  };
  let pendingFunctionBody: PendingFunctionBodyState | null = null;
  let importEqualsState: ImportEqualsState | null = null;

  const readWordAt = (pos: number): string => {
    if (!isIdentStart(charAtCodePoint(content, pos))) return "";
    let p = pos + charAtCodePoint(content, pos).length;
    while (p < content.length) {
      const cp = charAtCodePoint(content, p);
      if (!isIdentPart(cp)) break;
      p += cp.length;
    }
    return content.slice(pos, p);
  };

  const isAtBase = (base: {
    readonly baseBrace: number;
    readonly baseParen: number;
    readonly baseBracket: number;
  }): boolean =>
    braceKindStack.length === base.baseBrace &&
    parenStack.length === base.baseParen &&
    bracketDepth === base.baseBracket;

  const isAtTemplateInterpolationTop = (): boolean =>
    templateBraceDepths.length > 0 && templateBraceDepths[templateBraceDepths.length - 1] === 0;

  const maybeApplyAsiBoundary = () => {
    if (tokens.length === 0) return;
    const last = tokens[tokens.length - 1]!;
    if (logicalLine <= last.logicalLine) return;
    if (isAtTemplateInterpolationTop()) return;
    const nextChar = content[i] ?? "";
    const nextWord = isIdentStart(charAtCodePoint(content, i)) ? readWordAt(i) : "";
    const lastCanEndType = typeAliasTokenCanEndAt(tokens, tokens.length - 1, nextWord);
    const continuesTypePredicate =
      nextTokenStartsTypePredicateIs(tokens, nextWord) &&
      typePredicateIsFollowedByTypeInText(content, i + nextWord.length);
    const continuesGenericArrowTypeParams =
      nextChar === "(" && isGenericFunctionTypeParamsContinuation(tokens, content, i);
    const typeAliasLastIdx = tokens.length - 1;
    const typeAliasHeaderAngle =
      nextChar === "<" &&
      tokens[typeAliasLastIdx]?.kind === "ident" &&
      tokens[typeAliasLastIdx - 1]?.kind === "ident" &&
      tokens[typeAliasLastIdx - 1]!.value === "type";
    const typeAliasHeaderName =
      nextWord !== "" &&
      tokens[typeAliasLastIdx]?.kind === "ident" &&
      tokens[typeAliasLastIdx]!.value === "type" &&
      !(
        tokens[typeAliasLastIdx - 1]?.kind === "punct" &&
        [".", "?."].includes(tokens[typeAliasLastIdx - 1]!.value)
      );
    let boundary = false;
    if (
      typeAliasState !== null &&
      isAtBase(typeAliasState) &&
      typeAliasState.angleDepth === 0 &&
      !continuesTypePredicate &&
      !continuesGenericArrowTypeParams &&
      !typeAliasHeaderAngle &&
      !typeAliasHeaderName &&
      lastCanEndType &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":" &&
      !(nextChar === "=" && content[i + 1] !== "=")
    ) {
      typeAliasState = null;
      boundary = true;
    }
    if (
      pendingFunctionBody !== null &&
      isAtBase(pendingFunctionBody) &&
      pendingFunctionBody.angleDepth === 0 &&
      !continuesTypePredicate &&
      !continuesGenericArrowTypeParams &&
      lastCanEndType &&
      nextChar !== "{" &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":" &&
      !(nextChar === "=" && content[i + 1] !== "=")
    ) {
      pendingFunctionBody = null;
      boundary = true;
    }
    if (
      varDeclState !== null &&
      isAtBase(varDeclState) &&
      varDeclState.angleDepth === 0 &&
      !continuesTypePredicate &&
      !continuesGenericArrowTypeParams &&
      (varDeclState.hasType || varDeclState.hasBinding) &&
      !varDeclState.hasInit &&
      lastCanEndType &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":" &&
      nextChar !== "," &&
      !(nextChar === "=" && content[i + 1] !== "=")
    ) {
      varDeclState = null;
      boundary = true;
    }
    if (
      importEqualsState !== null &&
      importEqualsState.phase === "value" &&
      isAtBase(importEqualsState) &&
      lastCanEndType &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":" &&
      nextChar !== "("
    ) {
      importEqualsState = null;
      boundary = true;
    }
    if (keywordStmtActive) {
      keywordStmtActive = false;
      boundary = true;
    }
    if (!boundary && last.kind === "string") {
      const prev = tokens[tokens.length - 2];
      if (prev?.kind === "ident" && (prev.value === "from" || prev.value === "import")) {
        const pos = skipJsTriviaAt(content, i);
        const word = readWordAt(pos);
        if (word !== "with" && word !== "assert") boundary = true;
      } else if (
        prev?.kind === "ident" &&
        prev.value === "module" &&
        tokens[tokens.length - 3]?.kind === "ident" &&
        tokens[tokens.length - 3]?.value === "declare"
      ) {
        boundary = true;
      }
    }
    if (
      !boundary &&
      last.kind === "ident" &&
      tokens.length >= 4 &&
      tokens[tokens.length - 4]?.kind === "ident" &&
      tokens[tokens.length - 4]?.value === "export" &&
      tokens[tokens.length - 3]?.kind === "ident" &&
      tokens[tokens.length - 3]?.value === "as" &&
      tokens[tokens.length - 2]?.kind === "ident" &&
      tokens[tokens.length - 2]?.value === "namespace"
    ) {
      boundary = true;
    }
    if (
      !boundary &&
      last.kind === "punct" &&
      last.value === "}" &&
      last.braceKind === "functionExpression"
    ) {
      boundary = true;
    }
    if (boundary) {
      pendingStatementStart = true;
      canStartRegex = true;
    }
  };

  const isStatementKeywordPosition = (tok: CodeToken): boolean => {
    if (tok.statementStart === true) return true;
    const prev = tokens[tokens.length - 2];
    if (prev === undefined) return true;
    if (prev.kind === "punct") {
      if (prev.value === ";") return true;
      if (prev.value === "{") {
        return prev.braceKind === "block" || prev.braceKind === "functionExpression";
      }
      if (prev.value === "}") {
        if (prev.braceKind === "block" || prev.braceKind === "type") return true;
      } else if (prev.value === ":") {
        const topKind = braceKindStack[braceKindStack.length - 1];
        if (topKind === "expression" || topKind === "type") return false;
        const colonIdx = tokens.length - 2;
        return isCaseLabelColon(tokens, colonIdx) || isLabelColonTokens(tokens, colonIdx);
      } else if (prev.value === ")") {
        if (isControlHeaderCloseParen(tokens, tokens.length - 2)) return true;
      } else if (!["]", "!", "++", "--", ">"].includes(prev.value)) {
        return false;
      }
    }
    if (prev.kind === "ident" && (prev.value === "else" || prev.value === "do")) {
      const topKind = braceKindStack[braceKindStack.length - 1];
      return topKind !== "expression" && topKind !== "type";
    }
    if (tok.logicalLine > prev.logicalLine) {
      const topKind = braceKindStack[braceKindStack.length - 1];
      return (
        topKind !== "expression" && topKind !== "type" && prev.value !== "." && prev.value !== "?."
      );
    }
    return false;
  };

  const isInitializerGenericAngleOpener = (tok: CodeToken): boolean => {
    if (mode !== "code" || tok.kind !== "punct" || tok.value !== "<" || content[i] !== "<") {
      return false;
    }
    const previousToken = tokens[tokens.length - 2];
    if (previousToken?.kind === "ident") {
      if (
        isTsx &&
        [
          "return",
          "throw",
          "await",
          "yield",
          "typeof",
          "void",
          "delete",
          "case",
          "else",
          "do",
          "in",
          "instanceof",
          "default",
          "export",
        ].includes(previousToken.value)
      ) {
        return isTsxGenericArrowStart(content, i);
      }
      return isGenericTypeArgumentsStartAt(content, i);
    }
    if (
      previousToken?.kind === "punct" &&
      [")", "]", ">", "?.", "!", "*"].includes(previousToken.value)
    ) {
      return isGenericTypeArgumentsStartAt(content, i);
    }
    const previousIsPunctExpressionStart =
      previousToken?.kind === "punct" &&
      ["=", "(", "[", ",", "{", "?", ":", ";", "=>"].includes(previousToken.value);
    if (!isTsx) {
      if (previousToken === undefined || previousIsPunctExpressionStart) {
        return isGenericTypeArgumentsStartAt(content, i);
      }
    } else if (previousIsPunctExpressionStart) {
      return isTsxGenericArrowStart(content, i);
    }
    return false;
  };

  const trackCodeToken = (tok: CodeToken) => {
    if (tok.kind === "punct") {
      if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
    restoreDisplacedVarDeclStates();
    if (typeAliasState !== null) {
      if (tok.value === "<") typeAliasState.angleDepth += 1;
      else if ((tok.value === ">" || tok.value === ">=") && typeAliasState.angleDepth > 0) {
        typeAliasState.angleDepth -= 1;
      }
    }
    if (varDeclState !== null && isAtBase(varDeclState)) {
      if (
        tok.value === "<" &&
        (!varDeclState.hasInit ||
          varDeclState.angleDepth > 0 ||
          isInitializerGenericAngleOpener(tok))
      ) {
        varDeclState.angleDepth += 1;
      } else if ((tok.value === ">" || tok.value === ">=") && varDeclState.angleDepth > 0) {
        varDeclState.angleDepth -= 1;
        if (tok.value === ">=" && varDeclState.angleDepth === 0) varDeclState.hasInit = true;
      }
    }
    if (pendingFunctionBody !== null) {
      if (tok.value === "<") pendingFunctionBody.angleDepth += 1;
      else if ((tok.value === ">" || tok.value === ">=") && pendingFunctionBody.angleDepth > 0) {
        pendingFunctionBody.angleDepth -= 1;
      }
    }
    if (varDeclState !== null && isAtBase(varDeclState)) {
      const closesBindingPattern = tok.kind === "punct" && (tok.value === "}" || tok.value === "]");
      if (
        (tok.kind === "ident" || closesBindingPattern) &&
        !varDeclState.hasType &&
        !varDeclState.hasInit
      ) {
        varDeclState.hasBinding = true;
      } else if (
        tok.kind === "punct" &&
        !varDeclState.hasBinding &&
        !varDeclState.hasType &&
        !varDeclState.hasInit &&
        !["[", "{", "]", "}", ";"].includes(tok.value)
      ) {
        varDeclState = null;
      }
    }
    if (
      varDeclState !== null &&
      tok.kind === "punct" &&
      tok.value === "," &&
      isAtBase(varDeclState) &&
      varDeclState.angleDepth === 0 &&
      !isAtTemplateInterpolationTop() &&
      !pendingClassContexts.some((ctx) => isAtBase(ctx))
    ) {
      varDeclState.hasType = false;
      varDeclState.hasInit = false;
      varDeclState.angleDepth = 0;
    }
    const previousToken = tokens[tokens.length - 2];
    if (
      tok.kind === "ident" &&
      tok.value === "import" &&
      (isStatementKeywordPosition(tok) ||
        (previousToken?.kind === "ident" && previousToken.value === "export"))
    ) {
      importEqualsState = {
        baseBrace: braceKindStack.length,
        baseParen: parenStack.length,
        baseBracket: bracketDepth,
        phase: "header",
      };
    }
    if (importEqualsState !== null) {
      if (tok.kind === "punct" && tok.value === ";") {
        importEqualsState = null;
      } else if (importEqualsState.phase === "header") {
        if (tok.kind !== "ident") {
          if (tok.kind === "punct" && tok.value === "=" && isAtBase(importEqualsState)) {
            importEqualsState.phase = "value";
          } else {
            importEqualsState = null;
          }
        }
      }
    }
    if (tok.kind === "punct" && tok.value === ":") {
      if (pendingFunctionBody !== null && !pendingFunctionBody.inReturnType) {
        const prev = tokens[tokens.length - 2];
        if (prev?.kind === "punct" && prev.value === ")") {
          pendingFunctionBody.inReturnType = true;
        } else {
          pendingFunctionBody = null;
        }
      }
      if (varDeclState !== null && isAtBase(varDeclState)) varDeclState.hasType = true;
    }
    if (
      tok.kind === "punct" &&
      tok.value === "=" &&
      varDeclState !== null &&
      isAtBase(varDeclState) &&
      varDeclState.angleDepth === 0
    ) {
      varDeclState.hasInit = true;
    }
    if (tok.kind === "punct" && tok.value === ";") {
      keywordStmtActive = false;
      if (typeAliasState !== null && isAtBase(typeAliasState) && typeAliasState.angleDepth === 0) {
        typeAliasState = null;
      }
      if (varDeclState !== null && isAtBase(varDeclState)) varDeclState = null;
      if (pendingFunctionBody !== null && isAtBase(pendingFunctionBody)) pendingFunctionBody = null;
    }
    if (
      tok.kind === "ident" &&
      (tok.value === "break" || tok.value === "continue" || tok.value === "debugger") &&
      isStatementKeywordPosition(tok)
    ) {
      keywordStmtActive = true;
    }
    if (tok.kind === "punct" && tok.value === "}") {
      if (pendingFunctionBody !== null && braceKindStack.length < pendingFunctionBody.baseBrace) {
        pendingFunctionBody = null;
      }
    }
  };

  const isMethodParamsHeader = (openParenIdx: number): boolean => {
    const nameIdx = methodNameStartBeforeParen(tokens, openParenIdx);
    if (nameIdx < 0) return false;
    const p = skipMemberModifiersBackward(tokens, nameIdx - 1);
    const before = p >= 0 ? tokens[p] : undefined;
    if (!before) return false;
    return (
      before.value === "{" || before.value === "}" || before.value === ";" || before.value === ","
    );
  };

  const isTypeAliasStart = (afterWord: number): boolean => {
    const nameStart = skipJsTriviaAt(content, afterWord);
    if (!isIdentStart(charAtCodePoint(content, nameStart))) return false;
    let p = nameStart + charAtCodePoint(content, nameStart).length;
    while (p < content.length) {
      const cp = charAtCodePoint(content, p);
      if (!isIdentPart(cp)) break;
      p += cp.length;
    }
    p = skipJsTriviaAt(content, p);
    if (content[p] === "<") {
      let depth = 1;
      p += 1;
      while (p < content.length && depth > 0) {
        const c = content[p]!;
        if (c === "'" || c === '"' || c === "`") {
          p = skipQuotedAt(content, p);
          continue;
        }
        if (c === "/" && content[p + 1] === "/") {
          p += 2;
          while (p < content.length && !isLineTerminator(content[p]!)) p += 1;
          continue;
        }
        if (c === "/" && content[p + 1] === "*") {
          p += 2;
          while (p < content.length && !(content[p] === "*" && content[p + 1] === "/")) p += 1;
          p = Math.min(content.length, p + 2);
          continue;
        }
        if (c === "=" && content[p + 1] === ">") {
          p += 2;
          continue;
        }
        if (c === "<") depth += 1;
        else if (c === ">") depth -= 1;
        p += 1;
      }
      if (depth !== 0) return false;
      p = skipJsTriviaAt(content, p);
      return content[p] === "=" && content[p + 1] !== "=" && content[p + 1] !== ">";
    }
    return content[p] === "=" && content[p + 1] !== "=" && content[p + 1] !== ">";
  };

  const isWhitespaceOnlyBefore = (pos: number): boolean => {
    let p = pos - 1;
    while (p >= 0 && !isLineTerminator(content[p]!)) {
      if (!/\s/u.test(content[p]!)) return false;
      p -= 1;
    }
    return true;
  };

  const buildCommentLines = (
    startLine: number,
    startLogicalLine: number,
    rawBody: string,
  ): ReadonlyArray<CommentLineSlice> => {
    const slices: Array<CommentLineSlice> = [];
    let physical = startLine;
    let logical = startLogicalLine;
    let segStart = 0;
    let k = 0;
    while (k < rawBody.length) {
      const ch = rawBody[k]!;
      if (!isLineTerminator(ch)) {
        k += 1;
        continue;
      }
      slices.push({ line: physical, logicalLine: logical, text: rawBody.slice(segStart, k) });
      let next = k + 1;
      if (ch === "\r" && rawBody[next] === "\n") {
        next += 1;
        physical += 1;
        logical += 1;
      } else if (ch === "\n") {
        physical += 1;
        logical += 1;
      } else {
        logical += 1;
      }
      segStart = next;
      k = next;
    }
    slices.push({ line: physical, logicalLine: logical, text: rawBody.slice(segStart) });
    return slices;
  };

  const recordComment = (token: CommentToken) => {
    comments.push(token);
    const seenLogicalLines = new Set<number>();
    for (const slice of token.lines) {
      if (seenLogicalLines.has(slice.logicalLine)) continue;
      seenLogicalLines.add(slice.logicalLine);
      let list = commentsByLogicalLine.get(slice.logicalLine);
      if (!list) {
        list = [];
        commentsByLogicalLine.set(slice.logicalLine, list);
      }
      list.push(token);
    }
    if (token.ownLine) {
      ownLineCommentsByLogicalEndLine.set(token.endLogicalLine, token);
    }
  };

  const pushToken = (
    kind: CodeTokenKind,
    value: string,
    lineNum: number,
    logicalLineNum = logicalLine,
    meta?: {
      readonly braceKind?: BraceKind;
      readonly raw?: string;
      readonly forOfKeyword?: boolean;
    },
  ) => {
    const statementStart = mode === "code" && pendingStatementStart;
    const token: CodeToken = {
      kind,
      value,
      line: lineNum,
      logicalLine: logicalLineNum,
      ...(statementStart ? { statementStart: true } : {}),
      ...(meta?.braceKind !== undefined ? { braceKind: meta.braceKind } : {}),
      ...(meta?.raw !== undefined ? { raw: meta.raw } : {}),
      ...(meta?.forOfKeyword ? { forOfKeyword: true } : {}),
    };
    tokens.push(token);
    if (mode === "code") {
      pendingStatementStart = false;
      trackCodeToken(token);
    }
  };

  const skipContentWhitespace = (start: number): number => {
    let p = start;
    while (p < content.length && (isLineTerminator(content[p]!) || /\s/u.test(content[p]!))) {
      p += 1;
    }
    return p;
  };

  const isCurrentAngleTypeContext = (): boolean =>
    isAngleOpenerInTypeContext(tokens, tokens.length, isTsx);

  const hasOnlyCommentContentUntilLineEnd = (pos: number): boolean => {
    let p = pos;
    while (p < content.length) {
      const ch = content[p]!;
      if (isLineTerminator(ch)) return true;
      if (/\s/u.test(ch)) {
        p += 1;
        continue;
      }
      if (ch === "/" && content[p + 1] === "/") return true;
      if (ch === "/" && content[p + 1] === "*") {
        p += 2;
        while (p < content.length && !(content[p] === "*" && content[p + 1] === "/")) {
          if (isLineTerminator(content[p]!)) return true;
          p += 1;
        }
        if (p >= content.length) return true;
        p += 2;
        continue;
      }
      return false;
    }
    return true;
  };

  const advanceChar = () => {
    const ch = content[i];
    if (ch === "\r") {
      logicalLine += 1;
    } else if (ch === "\n") {
      line += 1;
      if (i === 0 || content[i - 1] !== "\r") logicalLine += 1;
    } else if (ch === "\u2028" || ch === "\u2029") {
      logicalLine += 1;
    }
    i += 1;
  };
  const advanceCodePoint = () => {
    const cp = charAtCodePoint(content, i);
    advanceChar();
    if (cp.length === 2) advanceChar();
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
        const endLine = line;
        const endLogicalLine = logicalLine;
        const rawStart = templateStartStack.pop();
        advanceChar();
        pushToken(
          "template",
          "``",
          endLine,
          endLogicalLine,
          rawStart !== undefined ? { raw: content.slice(rawStart, i) } : undefined,
        );
        mode = templateReturnModes.pop() ?? "code";
        if (mode === "code") {
          canStartRegex = false;
          controlHeaderKeyword = null;
          afterDot = false;
        } else {
          const top = jsxTagStack[jsxTagStack.length - 1];
          if (top) top.lastSignificantChar = "`";
        }
        continue;
      }
      if (ch === "$" && next === "{") {
        const exprLine = line;
        advanceChar();
        advanceChar();
        pushToken("punct", "${", exprLine);
        templateBraceDepths.push(0);
        mode = "code";
        canStartRegex = true;
        controlHeaderKeyword = null;
        afterDot = false;
        continue;
      }
      advanceChar();
      continue;
    }

    if (mode === "jsxText") {
      const ch = content[i]!;
      if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          templateBraceDepths[templateBraceDepths.length - 1] =
            templateBraceDepths[templateBraceDepths.length - 1]! + 1;
        }
        pushToken("punct", "{", line);
        braceKindStack.push("jsxExpr");
        advanceChar();
        mode = "code";
        canStartRegex = true;
        controlHeaderKeyword = null;
        afterDot = false;
        continue;
      }
      if (ch === "<") {
        const lookPos = skipContentWhitespace(i + 1);
        const jsxNext = content[lookPos];
        if (jsxNext === "/") {
          pushToken("punct", "<", line);
          advanceChar();
          jsxTagStack.push({
            angleDepth: 1,
            closing: true,
            returnMode: "jsxText",
            lastSignificantChar: "<",
          });
          mode = "jsxTag";
          continue;
        }
        if (jsxNext === ">" || (jsxNext !== undefined && isJsxNameStart(jsxNext))) {
          pushToken("punct", "<", line);
          advanceChar();
          jsxTagStack.push({
            angleDepth: 1,
            closing: false,
            returnMode: "jsxText",
            lastSignificantChar: "<",
          });
          mode = "jsxTag";
          continue;
        }
      }
      advanceChar();
      continue;
    }

    if (mode === "jsxTag") {
      const ch = content[i]!;
      const jsxNext = content[i + 1];
      const top = jsxTagStack[jsxTagStack.length - 1];
      if (top === undefined) {
        mode = "code";
        advanceChar();
        continue;
      }
      if (isLineTerminator(ch) || /\s/u.test(ch)) {
        advanceChar();
        continue;
      }
      if (ch === "/" && jsxNext === "/") {
        const startLine = line;
        const startLogicalLine = logicalLine;
        const ownLine = isWhitespaceOnlyBefore(i);
        advanceChar();
        advanceChar();
        const bodyStart = i;
        while (i < content.length && !isLineTerminator(content[i]!)) advanceChar();
        const body = content.slice(bodyStart, i);
        recordComment({
          kind: "line",
          startLine,
          endLine: startLine,
          startLogicalLine,
          endLogicalLine: logicalLine,
          ownLine,
          lines: buildCommentLines(startLine, startLogicalLine, body),
        });
        continue;
      }
      if (ch === "/" && jsxNext === "*") {
        const startLine = line;
        const startLogicalLine = logicalLine;
        const prefixWhitespace = isWhitespaceOnlyBefore(i);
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
        const endLogicalLine = logicalLine;
        const ownLine = prefixWhitespace && hasOnlyCommentContentUntilLineEnd(i);
        recordComment({
          kind: "block",
          startLine,
          endLine,
          startLogicalLine,
          endLogicalLine,
          ownLine,
          lines: buildCommentLines(startLine, startLogicalLine, content.slice(bodyStart, bodyEnd)),
        });
        continue;
      }
      if (ch === "`") {
        const templateStart = i;
        advanceChar();
        templateReturnModes.push("jsxTag");
        templateStartStack.push(templateStart);
        mode = "template";
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        const stringLine = line;
        const startLogicalLine = logicalLine;
        const stringStart = i;
        advanceChar();
        while (i < content.length) {
          const cur = content[i]!;
          if (cur === quote) {
            advanceChar();
            break;
          }
          advanceChar();
        }
        pushToken("string", '""', stringLine, startLogicalLine, {
          raw: content.slice(stringStart, i),
        });
        top.lastSignificantChar = quote;
        continue;
      }
      if (ch === ">") {
        const closeLine = line;
        const selfClosing = top.lastSignificantChar === "/";
        top.angleDepth -= 1;
        pushToken("punct", ">", closeLine);
        advanceChar();
        if (top.angleDepth <= 0) {
          jsxTagStack.pop();
          canStartRegex = false;
          controlHeaderKeyword = null;
          afterDot = false;
          if (top.closing) {
            mode = jsxElementStack.pop() ?? "code";
          } else if (selfClosing) {
            mode = top.returnMode;
          } else {
            jsxElementStack.push(top.returnMode);
            mode = "jsxText";
          }
        } else {
          top.lastSignificantChar = ">";
        }
        continue;
      }
      if (ch === "<") {
        top.angleDepth += 1;
        top.lastSignificantChar = "<";
        pushToken("punct", "<", line);
        advanceChar();
        continue;
      }
      if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          templateBraceDepths[templateBraceDepths.length - 1] =
            templateBraceDepths[templateBraceDepths.length - 1]! + 1;
        }
        pushToken("punct", "{", line);
        braceKindStack.push("jsxTagExpr");
        advanceChar();
        mode = "code";
        canStartRegex = true;
        controlHeaderKeyword = null;
        afterDot = false;
        continue;
      }
      if (ch === "=" && jsxNext === ">") {
        pushToken("punct", "=>", line);
        advanceChar();
        advanceChar();
        top.lastSignificantChar = ">";
        continue;
      }
      if (ch === "." && content[i + 1] === "." && content[i + 2] === ".") {
        pushToken("punct", "...", line);
        advanceChar();
        advanceChar();
        advanceChar();
        top.lastSignificantChar = ".";
        continue;
      }
      if (isJsxNameStart(charAtCodePoint(content, i))) {
        const start = i;
        const identLine = line;
        while (i < content.length) {
          const cp = charAtCodePoint(content, i);
          if (!isJsxNamePart(cp)) break;
          advanceCodePoint();
        }
        pushToken("ident", content.slice(start, i), identLine);
        top.lastSignificantChar = content[i - 1] ?? ch;
        continue;
      }
      pushToken("punct", ch, line);
      advanceChar();
      top.lastSignificantChar = ch;
      continue;
    }

    const ch = content[i]!;
    const next = content[i + 1];
    const next2 = content[i + 2];

    if (ch === "\n") {
      advanceChar();
      continue;
    }
    if (isLineTerminator(ch) || /\s/u.test(ch)) {
      advanceChar();
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      const startLine = line;
      const startLogicalLine = logicalLine;
      const ownLine = isWhitespaceOnlyBefore(i);
      advanceChar();
      advanceChar();
      const bodyStart = i;
      while (i < content.length && !isLineTerminator(content[i]!)) {
        advanceChar();
      }
      const body = content.slice(bodyStart, i);
      recordComment({
        kind: "line",
        startLine,
        endLine: startLine,
        startLogicalLine,
        endLogicalLine: logicalLine,
        ownLine,
        lines: buildCommentLines(startLine, startLogicalLine, body),
      });
      continue;
    }

    // Block comment (single-line or multi-line)
    if (ch === "/" && next === "*") {
      const startLine = line;
      const startLogicalLine = logicalLine;
      const prefixWhitespace = isWhitespaceOnlyBefore(i);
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
      const endLogicalLine = logicalLine;
      const ownLine = prefixWhitespace && hasOnlyCommentContentUntilLineEnd(i);
      recordComment({
        kind: "block",
        startLine,
        endLine,
        startLogicalLine,
        endLogicalLine,
        ownLine,
        lines: buildCommentLines(startLine, startLogicalLine, content.slice(bodyStart, bodyEnd)),
      });
      continue;
    }

    maybeApplyAsiBoundary();

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const startLine = line;
      const startLogicalLine = logicalLine;
      const stringStart = i;
      advanceChar();
      while (i < content.length) {
        const cur = content[i]!;
        if (cur === "\\") {
          advanceChar();
          if (i < content.length) {
            const escaped = content[i]!;
            if (escaped === "\r" && content[i + 1] === "\n") advanceChar();
            advanceChar();
          }
          continue;
        }
        if (cur === quote) {
          advanceChar();
          break;
        }
        if (cur === "\n" || cur === "\r") break;
        advanceChar();
      }
      pushToken("string", '""', startLine, startLogicalLine, {
        raw: content.slice(stringStart, i),
      });
      canStartRegex = false;
      controlHeaderKeyword = null;
      afterDot = false;
      continue;
    }

    // Template literal start
    if (ch === "`") {
      templateReturnModes.push("code");
      templateStartStack.push(i);
      advanceChar();
      mode = "template";
      controlHeaderKeyword = null;
      afterDot = false;
      continue;
    }

    // Regex literal
    if (ch === "/" && canStartRegex) {
      const regexEnd = tryScanRegexLiteral(content, i, isTsx);
      if (regexEnd > 0) {
        regexLiteralSpans.push({ start: i, end: regexEnd });
        const startLine = line;
        while (i < regexEnd) advanceChar();
        pushToken("regex", "//", startLine);
        canStartRegex = false;
        controlHeaderKeyword = null;
        afterDot = false;
        continue;
      }
    }

    if (
      isTsx &&
      ch === "<" &&
      (isExpressionStartBefore(tokens, tokens.length) || pendingStatementStart) &&
      (pendingStatementStart || !isCurrentAngleTypeContext())
    ) {
      const lookPos = skipContentWhitespace(i + 1);
      const jsxNext = charAtCodePoint(content, lookPos);
      if (
        (jsxNext === ">" || (jsxNext !== undefined && isJsxNameStart(jsxNext))) &&
        !isTsxGenericArrowStart(content, i)
      ) {
        pushToken("punct", "<", line);
        advanceChar();
        jsxTagStack.push({
          angleDepth: 1,
          closing: false,
          returnMode: "code",
          lastSignificantChar: "<",
        });
        mode = "jsxTag";
        controlHeaderKeyword = null;
        afterDot = false;
        continue;
      }
    }

    // Parentheses: track control-flow headers (`if`/`while`/`for`/`with`) so `)` restores regex start.
    if (ch === "(") {
      const tokLine = line;
      const prev = tokens[tokens.length - 1];
      const prev2 = tokens[tokens.length - 2];
      const consumesPendingFunction =
        pendingFunctionContext !== null && pendingFunctionAngleDepth === 0;
      const anonymousFunction =
        consumesPendingFunction &&
        ((prev?.kind === "ident" && prev.value === "function") ||
          (prev?.value === "*" && prev2?.kind === "ident" && prev2.value === "function"));
      parenStack.push({
        controlKeyword: controlHeaderKeyword,
        isFunctionParams: consumesPendingFunction,
        functionIsExpression:
          consumesPendingFunction &&
          (pendingFunctionContext === "expression" ||
            (anonymousFunction && !pendingFunctionExportDefault)),
        forOfKeywordSeen: false,
      });
      if (consumesPendingFunction) {
        pendingFunctionContext = null;
        pendingFunctionExportDefault = false;
        pendingFunctionAngleDepth = 0;
      }
      controlHeaderKeyword = null;
      afterDot = false;
      pushToken("punct", "(", tokLine);
      advanceChar();
      canStartRegex = true;
      continue;
    }
    if (ch === ")") {
      const tokLine = line;
      const frame = parenStack.pop() ?? {
        controlKeyword: null,
        isFunctionParams: false,
        functionIsExpression: false,
        forOfKeywordSeen: false,
      };
      lastClosedParen = frame;
      controlHeaderKeyword = null;
      afterDot = false;
      pushToken("punct", ")", tokLine);
      advanceChar();
      canStartRegex = frame.controlKeyword !== null;
      if (frame.isFunctionParams) {
        pendingFunctionBody = {
          kind: frame.functionIsExpression ? "functionExpression" : "block",
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          inReturnType: false,
          angleDepth: 0,
        };
      } else if (frame.controlKeyword !== null) {
        pendingFunctionBody = null;
      } else {
        const afterParen = skipJsTriviaAt(content, i);
        const nextCh = content[afterParen] ?? "";
        if (nextCh === ":" || nextCh === "{") {
          const openParenIdx = findMatchingOpenToken(tokens, tokens.length - 1);
          if (openParenIdx >= 0 && isMethodParamsHeader(openParenIdx)) {
            pendingFunctionBody = {
              kind: "block",
              baseBrace: braceKindStack.length,
              baseParen: parenStack.length,
              baseBracket: bracketDepth,
              inReturnType: false,
              angleDepth: 0,
            };
          }
        }
      }
      continue;
    }

    // Track template `${...}` brace nesting
    if (ch === "{") {
      const tokLine = line;
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      let kind: BraceKind = "block";
      let decided = false;
      const prev = tokens[tokens.length - 1];
      if (
        pendingFunctionBody !== null &&
        prev !== undefined &&
        isAtBase(pendingFunctionBody) &&
        (pendingFunctionBody.inReturnType || prev.value === ")")
      ) {
        if (prev.value === ")" || typeAliasTokenCanEndAt(tokens, tokens.length - 1, "")) {
          kind = pendingFunctionBody.kind;
          pendingFunctionBody = null;
        } else {
          kind = "type";
        }
        decided = true;
      }
      if (!decided && typeAliasState !== null && isAtBase(typeAliasState)) {
        kind = "type";
        decided = true;
      }
      if (!decided && pendingClassContexts.length > 0 && prev !== undefined) {
        const ctx = pendingClassContexts[pendingClassContexts.length - 1]!;
        if (
          parenStack.length === ctx.baseParen &&
          braceKindStack.length === ctx.baseBrace &&
          bracketDepth === ctx.baseBracket
        ) {
          const prevCompleteClassHeader =
            prev.kind === "ident"
              ? prev.value === "class" ||
                !["extends", "implements", "new", "typeof", "keyof"].includes(prev.value)
              : prev.kind === "punct" && [">", "]", ")", "}", "!"].includes(prev.value);
          if (prevCompleteClassHeader) {
            kind = ctx.kind === "expression" ? "expression" : "block";
            pendingClassContexts.pop();
            decided = true;
          }
        }
      }
      if (!decided && isInterfaceOrClassBodyBrace(tokens, tokens.length, false)) {
        kind = "block";
        decided = true;
      }
      if (!decided) {
        if (prev === undefined) {
          kind = "block";
        } else if (prev.kind === "ident") {
          kind = [
            "else",
            "do",
            "try",
            "finally",
            "catch",
            "switch",
            "interface",
            "enum",
            "namespace",
            "module",
          ].includes(prev.value)
            ? "block"
            : [
                  "const",
                  "let",
                  "var",
                  "return",
                  "throw",
                  "yield",
                  "await",
                  "typeof",
                  "void",
                  "delete",
                  "new",
                  "in",
                  "instanceof",
                  "case",
                  "of",
                  "default",
                ].includes(prev.value)
              ? "expression"
              : "block";
        } else if (prev.kind === "punct") {
          kind =
            prev.value === "=>"
              ? "block"
              : prev.value === ":" &&
                  (braceKindStack.length === 0 ||
                    braceKindStack[braceKindStack.length - 1] === "block" ||
                    braceKindStack[braceKindStack.length - 1] === "functionExpression") &&
                  (isCaseLabelColon(tokens, tokens.length - 1) ||
                    isLabelColonTokens(tokens, tokens.length - 1))
                ? "block"
                : prev.value === ":" &&
                    findEnclosingTypeAnchor(tokens, tokens.length, isTsx) !== null
                  ? "type"
                  : prev.value === "=" &&
                      (isTypeAliasBodyBraceTokens(tokens, tokens.length - 1) ||
                        findEnclosingTypeAnchor(tokens, tokens.length, isTsx) !== null)
                    ? "type"
                    : prev.value === "<" &&
                        isAngleOpenerInTypeContext(tokens, tokens.length - 1, isTsx)
                      ? "type"
                      : prev.value === ")" && lastClosedParen?.isFunctionParams
                        ? lastClosedParen.functionIsExpression
                          ? "expression"
                          : "block"
                        : prev.value === "=" ||
                            prev.value === "(" ||
                            prev.value === "[" ||
                            prev.value === "," ||
                            prev.value === ":" ||
                            prev.value === "?" ||
                            prev.value === "${" ||
                            prev.value === "&&" ||
                            prev.value === "||" ||
                            prev.value === "??" ||
                            prev.value === "|" ||
                            prev.value === "&" ||
                            prev.value === "^" ||
                            prev.value === "==" ||
                            prev.value === "===" ||
                            prev.value === "!=" ||
                            prev.value === "!==" ||
                            prev.value === "<" ||
                            prev.value === ">" ||
                            prev.value === "<=" ||
                            prev.value === ">=" ||
                            prev.value === "!" ||
                            prev.value === "~" ||
                            prev.value === "+" ||
                            prev.value === "-" ||
                            prev.value === "*" ||
                            prev.value === "/" ||
                            prev.value === "%" ||
                            prev.value === "..." ||
                            prev.value === "." ||
                            prev.value === "?."
                          ? "expression"
                          : "block";
        } else {
          kind = "block";
        }
      }
      braceKindStack.push(kind);
      pushToken("punct", "{", tokLine, logicalLine, { braceKind: kind });
      advanceChar();
      canStartRegex = true;
      controlHeaderKeyword = null;
      afterDot = false;
      continue;
    }
    if (ch === "}") {
      const tokLine = line;
      controlHeaderKeyword = null;
      afterDot = false;
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]!;
        if (top === 0) {
          templateBraceDepths.pop();
          pushToken("punct", "}", tokLine, logicalLine, { braceKind: "expression" });
          advanceChar();
          mode = "template";
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      const kind = braceKindStack.pop() ?? "block";
      pushToken("punct", "}", tokLine, logicalLine, { braceKind: kind });
      advanceChar();
      if (kind === "jsxExpr") {
        mode = "jsxText";
        canStartRegex = false;
      } else if (kind === "jsxTagExpr") {
        mode = "jsxTag";
        canStartRegex = false;
        const top = jsxTagStack[jsxTagStack.length - 1];
        if (top) top.lastSignificantChar = "}";
      } else {
        canStartRegex = kind === "block" || kind === "type";
      }
      continue;
    }

    // Private class fields (`#if`, `#of`, `#default`) must not behave like keywords.
    if (ch === "#" && next !== undefined && isIdentStart(charAtCodePoint(content, i + 1))) {
      const fieldStart = i;
      advanceChar();
      while (i < content.length) {
        const cp = charAtCodePoint(content, i);
        if (!isIdentPart(cp)) break;
        advanceCodePoint();
      }
      const field = content.slice(fieldStart, i);
      pushToken("ident", field, line);
      canStartRegex = false;
      controlHeaderKeyword = null;
      afterDot = false;
      continue;
    }

    // Identifier / keyword
    if (isIdentStart(charAtCodePoint(content, i))) {
      const wordStart = i;
      const wordLine = line;
      const prevToken = tokens[tokens.length - 1];
      while (i < content.length) {
        const cp = charAtCodePoint(content, i);
        if (!isIdentPart(cp)) break;
        advanceCodePoint();
      }
      const word = content.slice(wordStart, i);
      const topParen = parenStack[parenStack.length - 1];
      const isForOfKeyword =
        !afterDot && isForOfKeywordToken(word, topParen, prevToken, tokens, tokens.length - 1);
      pushToken(
        "ident",
        word,
        wordLine,
        logicalLine,
        isForOfKeyword ? { forOfKeyword: true } : undefined,
      );
      if (afterDot) {
        canStartRegex = false;
        controlHeaderKeyword = null;
      } else {
        const prevIsExport = prevToken?.kind === "ident" && prevToken.value === "export";
        canStartRegex =
          REGEX_PRECEDING_KEYWORDS.has(word) ||
          isForOfKeyword ||
          (word === "default" && prevIsExport);
        if (CONTROL_HEADER_KEYWORDS.has(word)) {
          controlHeaderKeyword = word;
        } else if (word === "await" && controlHeaderKeyword === "for") {
          controlHeaderKeyword = "for-await";
        } else {
          controlHeaderKeyword = null;
        }
      }
      if (
        word === "function" &&
        !afterDot &&
        !(pendingFunctionContext !== null && pendingFunctionAngleDepth > 0) &&
        isFunctionKeywordAt(content, i)
      ) {
        const contextEnd = tokens.length - 2;
        const atLineStart = prevToken === undefined || prevToken.logicalLine < logicalLine;
        pendingFunctionContext = isDeclarationContextAt(tokens, contextEnd, atLineStart)
          ? "declaration"
          : "expression";
        pendingFunctionAngleDepth = 0;
        pendingFunctionExportDefault = isExportDefaultContextAt(tokens, contextEnd);
      }
      if (word === "class" && !afterDot && isClassKeywordAt(content, i)) {
        const contextEnd = tokens.length - 2;
        const atLineStart = prevToken === undefined || prevToken.logicalLine < logicalLine;
        const decoratorPrefix = findDecoratorPrefix(tokens, contextEnd);
        const declarationContextIdx = decoratorPrefix?.beforeIdx ?? contextEnd;
        const declarationAtLineStart =
          decoratorPrefix === null
            ? atLineStart
            : decoratorPrefix.beforeIdx < 0 ||
              tokens[decoratorPrefix.beforeIdx]!.logicalLine <
                tokens[decoratorPrefix.firstDecoratorIdx]!.logicalLine;
        const exportDefaultContext =
          isExportDefaultContextAt(tokens, contextEnd) ||
          (decoratorPrefix !== null && isExportDefaultContextAt(tokens, decoratorPrefix.beforeIdx));
        pendingClassContexts.push({
          kind:
            exportDefaultContext ||
            (isDeclarationContextAt(tokens, declarationContextIdx, declarationAtLineStart) &&
              !isAnonymousClassAheadInSource(content, i))
              ? "declaration"
              : "expression",
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
        });
      }
      if (!afterDot && word === "type" && isTypeAliasStart(i)) {
        typeAliasState = {
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          angleDepth: 0,
        };
      }
      const currentToken = tokens[tokens.length - 1];
      if (
        !afterDot &&
        (word === "const" || word === "let" || word === "var") &&
        currentToken !== undefined &&
        (isStatementKeywordPosition(currentToken) ||
          (prevToken?.kind === "ident" && ["export", "declare"].includes(prevToken.value))) &&
        (typeAliasState === null || typeAliasState.angleDepth === 0) &&
        pendingFunctionAngleDepth === 0 &&
        !(varDeclState !== null && varDeclState.angleDepth > 0) &&
        (prevToken === undefined ||
          prevToken.logicalLine < logicalLine ||
          (prevToken.kind === "punct" &&
            [";", "{", "}", "(", ")", ":"].includes(prevToken.value)) ||
          (prevToken.kind === "ident" &&
            ["export", "declare", "else", "do"].includes(prevToken.value)))
      ) {
        if (
          varDeclState !== null &&
          (varDeclState.baseBrace < braceKindStack.length ||
            varDeclState.baseParen < parenStack.length ||
            varDeclState.baseBracket < bracketDepth)
        ) {
          displacedVarDeclStates.push({
            state: varDeclState,
            scopeBrace: braceKindStack.length,
            scopeParen: parenStack.length,
            scopeBracket: bracketDepth,
          });
        }
        varDeclState = {
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          hasBinding: false,
          hasType: false,
          hasInit: false,
          angleDepth: 0,
        };
      }
      afterDot = false;
      continue;
    }

    // Numeric literal
    if (/[0-9]/u.test(ch)) {
      const numStart = i;
      const numLine = line;
      while (i < content.length && /[0-9a-zA-Z_.$]/u.test(content[i]!)) {
        advanceChar();
      }
      pushToken("number", content.slice(numStart, i), numLine);
      canStartRegex = false;
      controlHeaderKeyword = null;
      afterDot = false;
      continue;
    }

    const punctLine = line;
    controlHeaderKeyword = null;

    // Three-character punctuation tokens
    if (
      (ch === "." && next === "." && next2 === ".") ||
      (ch === "=" && next === "=" && next2 === "=") ||
      (ch === "!" && next === "=" && next2 === "=")
    ) {
      const op = ch + next + next2;
      pushToken("punct", op, punctLine);
      advanceChar();
      advanceChar();
      advanceChar();
      canStartRegex = true;
      afterDot = false;
      continue;
    }

    // Two-character punctuation tokens
    if (
      (ch === "=" && next === ">") ||
      (ch === "?" && next === ".") ||
      (ch === "!" && next === "=") ||
      (ch === "=" && next === "=") ||
      (ch === "<" && next === "=") ||
      (ch === ">" && next === "=") ||
      (ch === "&" && next === "&") ||
      (ch === "|" && next === "|") ||
      (ch === "?" && next === "?")
    ) {
      const op = ch + next;
      pushToken("punct", op, punctLine);
      advanceChar();
      advanceChar();
      afterDot = op === "?.";
      canStartRegex = op !== "?.";
      continue;
    }

    // Handle \`++\` / \`--\` so postfix increment before \`/\` is division, not regex.
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      pushToken("punct", ch + next, punctLine);
      advanceChar();
      advanceChar();
      canStartRegex = false;
      afterDot = false;
      continue;
    }

    // Unary \`!\` keeps regex start; TS postfix non-null assertion \`expr!\` keeps division mode.
    if (ch === "!") {
      pushToken("punct", "!", punctLine);
      advanceChar();
      if (tokens.length < 2 || tokens[tokens.length - 2]?.logicalLine !== logicalLine) {
        canStartRegex = true;
      }
      controlHeaderKeyword = null;
      afterDot = false;
      continue;
    }

    if (pendingFunctionContext !== null) {
      if (ch === "<") pendingFunctionAngleDepth += 1;
      else if (ch === ">" && pendingFunctionAngleDepth > 0) pendingFunctionAngleDepth -= 1;
    }
    pushToken("punct", ch, punctLine);
    advanceChar();
    afterDot = ch === ".";
    canStartRegex = REGEX_PRECEDING_PUNCT_RE.test(ch);
  }

  return {
    tokens,
    comments,
    commentsByLogicalLine,
    ownLineCommentsByLogicalEndLine,
    regexLiteralSpans,
  };
};

const LEXED_FILE_CACHE_LIMIT = 8;
const lexedFileCacheTs = new Map<string, LexedFile>();
const lexedFileCacheTsx = new Map<string, LexedFile>();
const lexJsTsFileCached = (content: string, isTsx = false): LexedFile => {
  const cache = isTsx ? lexedFileCacheTsx : lexedFileCacheTs;
  const cached = cache.get(content);
  if (cached !== undefined) return cached;
  const lexed = lexJsTsFile(content, isTsx);
  cache.set(content, lexed);
  if (cache.size > LEXED_FILE_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return lexed;
};
const getRegexLiteralSpans = (source: string): LexedFile["regexLiteralSpans"] =>
  lexJsTsFileCached(source, false).regexLiteralSpans;

const stripJsCommentsPreservingStrings = (source: string): string => {
  let out = "";
  let i = 0;
  let mode: "code" | "template" = "code";
  const templateBraceDepths: Array<number> = [];
  const parenStack: Array<ParenFrame> = [];
  const braceKindStack: Array<BraceKind> = [];
  const tokenHistory: Array<{
    readonly kind: "ident" | "punct" | "other";
    readonly value: string;
    readonly braceKind?: string;
    readonly logicalLine?: number;
    readonly forOfKeyword?: boolean;
  }> = [];
  let lineNumber = 1;
  let controlHeaderKeyword: string | null = null;
  let afterDot = false;
  let canStartRegex = true;
  let codeOnLine = false;
  let bracketDepth = 0;
  let lineBreakPending = false;
  let typeAliasState: {
    readonly baseBrace: number;
    readonly baseParen: number;
    readonly baseBracket: number;
    angleDepth: number;
  } | null = null;
  let pendingFunctionContext: "declaration" | "expression" | null = null;
  let pendingFunctionExportDefault = false;
  let pendingClassContext: "declaration" | "expression" | null = null;
  let lastClosedParen: ParenFrame | null = null;
  const regexSpanEnds = new Map<number, number>();
  for (const span of getRegexLiteralSpans(source)) {
    regexSpanEnds.set(span.start, span.end);
  }

  const pushHistory = (
    kind: "ident" | "punct" | "other",
    value: string,
    meta?: { readonly braceKind?: string; readonly forOfKeyword?: boolean },
  ) => {
    if (kind === "punct") {
      if (value === "[") bracketDepth += 1;
      else if (value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      if (typeAliasState !== null) {
        if (value === "<") typeAliasState.angleDepth += 1;
        else if ((value === ">" || value === ">=") && typeAliasState.angleDepth > 0) {
          typeAliasState.angleDepth -= 1;
        }
      }
      if (
        value === ";" &&
        typeAliasState !== null &&
        braceKindStack.length === typeAliasState.baseBrace &&
        parenStack.length === typeAliasState.baseParen &&
        bracketDepth === typeAliasState.baseBracket
      ) {
        typeAliasState = null;
      }
    }
    tokenHistory.push({
      kind,
      value,
      logicalLine: lineNumber,
      ...(meta?.braceKind !== undefined ? { braceKind: meta.braceKind } : {}),
      ...(meta?.forOfKeyword === true ? { forOfKeyword: true } : {}),
    });
    if (tokenHistory.length > 32) tokenHistory.shift();
  };

  const isBlockBraceAfterColon = (): boolean => {
    const topKind = braceKindStack[braceKindStack.length - 1];
    if (topKind !== undefined && topKind !== "block") return false;
    const colonIdx = tokenHistory.length - 1;
    const label = tokenHistory[colonIdx - 1];
    if (label?.kind === "ident" && label.value === "default") return true;
    let scan = colonIdx - 1;
    while (scan >= 0) {
      const tok = tokenHistory[scan]!;
      if (tok.kind === "ident" && tok.value === "case") return true;
      if (
        tok.kind === "punct" &&
        (tok.value === ";" ||
          tok.value === ":" ||
          tok.value === "{" ||
          tok.value === "}" ||
          tok.value === "?")
      ) {
        break;
      }
      scan -= 1;
    }
    if (label?.kind !== "ident") return false;
    if (tokenHistory[colonIdx - 2]?.value === ".") return false;
    const before = tokenHistory[colonIdx - 2];
    if (before === undefined) return true;
    if (before.kind === "punct") {
      return (
        before.value === ";" || before.value === "{" || before.value === "}" || before.value === ")"
      );
    }
    return before.kind === "ident" && before.value === "else";
  };

  const isTypeAliasStartAt = (afterWord: number): boolean => {
    let p = skipJsTriviaAt(source, afterWord);
    if (!isIdentStart(charAtCodePoint(source, p))) return false;
    let q = p + charAtCodePoint(source, p).length;
    while (q < source.length) {
      const cp = charAtCodePoint(source, q);
      if (!isIdentPart(cp)) break;
      q += cp.length;
    }
    q = skipJsTriviaAt(source, q);
    if (source[q] === "<") {
      let depth = 1;
      q += 1;
      while (q < source.length && depth > 0) {
        const c = source[q]!;
        if (c === "'" || c === '"' || c === "`") {
          q = skipQuotedAt(source, q, false);
          continue;
        }
        if (c === "/" && source[q + 1] === "/") {
          q += 2;
          while (q < source.length && !isLineTerminator(source[q]!)) q += 1;
          continue;
        }
        if (c === "/" && source[q + 1] === "*") {
          const close = source.indexOf("*/", q + 2);
          q = close < 0 ? source.length : close + 2;
          continue;
        }
        if (c === "=" && source[q + 1] === ">") {
          q += 2;
          continue;
        }
        if (c === "<") depth += 1;
        else if (c === ">") depth -= 1;
        q += 1;
      }
      return depth === 0;
    }
    return source[q] === "=" && source[q + 1] !== "=" && source[q + 1] !== ">";
  };

  const maybeApplyTypeAliasAsiBoundary = () => {
    if (!lineBreakPending) return;
    lineBreakPending = false;
    if (
      templateBraceDepths.length > 0 &&
      templateBraceDepths[templateBraceDepths.length - 1] === 0
    ) {
      return;
    }
    if (typeAliasState === null || tokenHistory.length === 0) return;
    if (
      braceKindStack.length !== typeAliasState.baseBrace ||
      parenStack.length !== typeAliasState.baseParen ||
      bracketDepth !== typeAliasState.baseBracket ||
      typeAliasState.angleDepth !== 0
    ) {
      return;
    }
    const nextChar = source[i] ?? "";
    let nextWord = "";
    if (isIdentStart(charAtCodePoint(source, i))) {
      let q = i + charAtCodePoint(source, i).length;
      while (q < source.length) {
        const cp = charAtCodePoint(source, q);
        if (!isIdentPart(cp)) break;
        q += cp.length;
      }
      nextWord = source.slice(i, q);
    }
    const last = tokenHistory[tokenHistory.length - 1]!;
    const lastCanEndType =
      last.kind === "other"
        ? ["number", "string", "template"].includes(last.value)
        : typeAliasTokenCanEndAt(tokenHistory, tokenHistory.length - 1, nextWord);
    const continuesTypeAliasHeaderAngleParams =
      nextChar === "<" &&
      tokenHistory[tokenHistory.length - 1]?.kind === "ident" &&
      tokenHistory[tokenHistory.length - 2]?.kind === "ident" &&
      tokenHistory[tokenHistory.length - 2]!.value === "type";
    const continuesTypeAliasHeaderName =
      nextWord !== "" &&
      tokenHistory[tokenHistory.length - 1]?.kind === "ident" &&
      tokenHistory[tokenHistory.length - 1]!.value === "type" &&
      !(
        tokenHistory[tokenHistory.length - 2]?.kind === "punct" &&
        [".", "?."].includes(tokenHistory[tokenHistory.length - 2]!.value)
      );
    const continuesGenericArrowTypeParams =
      nextChar === "(" && isGenericFunctionTypeParamsContinuation(tokenHistory, source, i);
    if (
      !(
        nextTokenStartsTypePredicateIs(tokenHistory, nextWord) &&
        typePredicateIsFollowedByTypeInText(source, i + nextWord.length)
      ) &&
      !continuesGenericArrowTypeParams &&
      !continuesTypeAliasHeaderAngleParams &&
      !continuesTypeAliasHeaderName &&
      lastCanEndType &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":" &&
      !(nextChar === "=" && source[i + 1] !== "=")
    ) {
      typeAliasState = null;
      canStartRegex = true;
    }
  };

  while (i < source.length) {
    if (mode === "template") {
      const ch = source[i]!;
      const next = source[i + 1];
      if (isLineTerminator(ch) && !(ch === "\r" && next === "\n")) lineNumber += 1;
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
        codeOnLine = true;
        pushHistory("other", "template");
        continue;
      }
      if (ch === "$" && next === "{") {
        out += "${";
        i += 2;
        templateBraceDepths.push(0);
        mode = "code";
        canStartRegex = true;
        codeOnLine = true;
        pushHistory("punct", "${");
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }

    const ch = source[i]!;
    const next = source[i + 1];
    const next2 = source[i + 2];

    if (isLineTerminator(ch)) {
      if (!(ch === "\r" && next === "\n")) lineNumber += 1;
      out += ch;
      i += 1;
      codeOnLine = false;
      lineBreakPending = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let hadNewline = false;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (isLineTerminator(source[i]!)) {
          if (source[i] === "\r" && source[i + 1] === "\n") i += 1;
          lineNumber += 1;
          out += "\n";
          hadNewline = true;
        }
        i += 1;
      }
      i = Math.min(source.length, i + 2);
      out += " ";
      if (hadNewline) {
        codeOnLine = false;
        lineBreakPending = true;
      }
      continue;
    }
    maybeApplyTypeAliasAsiBoundary();
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        const cur = source[i]!;
        out += cur;
        i += 1;
        if (cur === "\\" && i < source.length) {
          const escaped = source[i]!;
          if (escaped === "\r" && source[i + 1] === "\n") {
            lineNumber += 1;
            out += escaped;
            i += 1;
          } else if (isLineTerminator(escaped)) {
            lineNumber += 1;
          }
          out += source[i]!;
          i += 1;
          continue;
        }
        if (cur === quote || cur === "\n" || cur === "\r") {
          if (cur === "\n" || cur === "\r") {
            if (!(cur === "\r" && source[i] === "\n")) lineNumber += 1;
          }
          break;
        }
      }
      canStartRegex = false;
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      pushHistory("other", "string");
      continue;
    }
    if (ch === "`") {
      out += ch;
      i += 1;
      mode = "template";
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      pushHistory("other", "template-start");
      continue;
    }
    if (ch === "/") {
      const spanEnd = regexSpanEnds.get(i);
      const regexEnd = spanEnd ?? (canStartRegex ? tryScanRegexLiteral(source, i) : -1);
      if (spanEnd === undefined && regexEnd > 0) {
        throw new Error(
          "check:code-quality:changed: lexer omitted a regex literal span; refusing to fail open.",
        );
      }
      if (regexEnd > 0) {
        out += source.slice(i, regexEnd);
        i = regexEnd;
        canStartRegex = false;
        controlHeaderKeyword = null;
        afterDot = false;
        codeOnLine = true;
        pushHistory("punct", "regex");
        continue;
      }
    }
    if (ch === "(") {
      const prev = tokenHistory[tokenHistory.length - 1];
      const prev2 = tokenHistory[tokenHistory.length - 2];
      const anonymousFunction =
        pendingFunctionContext !== null &&
        ((prev?.kind === "ident" && prev.value === "function") ||
          (prev?.value === "*" && prev2?.kind === "ident" && prev2.value === "function"));
      parenStack.push({
        controlKeyword: controlHeaderKeyword,
        isFunctionParams: pendingFunctionContext !== null,
        functionIsExpression:
          pendingFunctionContext === "expression" ||
          (anonymousFunction && !pendingFunctionExportDefault),
        forOfKeywordSeen: false,
      });
      if (pendingFunctionContext !== null) {
        pendingFunctionContext = null;
        pendingFunctionExportDefault = false;
      }
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      out += ch;
      i += 1;
      pushHistory("punct", "(");
      continue;
    }
    if (ch === ")") {
      const frame = parenStack.pop() ?? {
        controlKeyword: null,
        isFunctionParams: false,
        functionIsExpression: false,
        forOfKeywordSeen: false,
      };
      lastClosedParen = frame;
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      out += ch;
      i += 1;
      canStartRegex = frame.controlKeyword !== null;
      pushHistory("punct", ")");
      continue;
    }
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      const prev = tokenHistory[tokenHistory.length - 1];
      let kind: BraceKind = "block";
      if (pendingClassContext !== null && parenStack.length === 0) {
        kind = pendingClassContext === "expression" ? "expression" : "block";
        pendingClassContext = null;
      } else if (prev === undefined) {
        kind = "block";
      } else if (prev.kind === "ident") {
        kind = [
          "else",
          "do",
          "try",
          "finally",
          "catch",
          "switch",
          "interface",
          "enum",
          "namespace",
          "module",
        ].includes(prev.value)
          ? "block"
          : [
                "return",
                "throw",
                "yield",
                "await",
                "typeof",
                "void",
                "delete",
                "new",
                "in",
                "instanceof",
                "case",
                "of",
                "default",
              ].includes(prev.value)
            ? "expression"
            : "block";
      } else if (prev.kind === "punct") {
        kind =
          prev.value === ")" && lastClosedParen?.isFunctionParams
            ? lastClosedParen.functionIsExpression
              ? "expression"
              : "block"
            : prev.value === "=>"
              ? "block"
              : prev.value === ":" && isBlockBraceAfterColon()
                ? "block"
                : prev.value === "=" &&
                    isTypeAliasBodyBraceTokens(tokenHistory, tokenHistory.length - 1)
                  ? "block"
                  : prev.value === "=" ||
                      prev.value === "(" ||
                      prev.value === "[" ||
                      prev.value === "," ||
                      prev.value === ":" ||
                      prev.value === "?" ||
                      prev.value === "${" ||
                      prev.value === "&&" ||
                      prev.value === "||" ||
                      prev.value === "??" ||
                      prev.value === "!" ||
                      prev.value === "~" ||
                      prev.value === "+" ||
                      prev.value === "-" ||
                      prev.value === "*" ||
                      prev.value === "/" ||
                      prev.value === "%" ||
                      prev.value === "..." ||
                      prev.value === "." ||
                      prev.value === "?."
                    ? "expression"
                    : "block";
      }
      braceKindStack.push(kind);
      out += ch;
      i += 1;
      canStartRegex = true;
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      pushHistory("punct", "{", { braceKind: kind });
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
          codeOnLine = true;
          pushHistory("other", "template");
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      const kind = braceKindStack.pop() ?? "block";
      out += ch;
      i += 1;
      canStartRegex = kind === "block";
      codeOnLine = true;
      pushHistory("punct", "}");
      continue;
    }
    if (ch === "#" && isIdentStart(charAtCodePoint(source, i + 1))) {
      const start = i;
      i += 1;
      while (i < source.length) {
        const cp = charAtCodePoint(source, i);
        if (!isIdentPart(cp)) break;
        i += cp.length;
      }
      const field = source.slice(start, i);
      out += field;
      canStartRegex = false;
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      pushHistory("ident", field);
      continue;
    }
    if (isIdentStart(charAtCodePoint(source, i))) {
      const start = i;
      while (i < source.length) {
        const cp = charAtCodePoint(source, i);
        if (!isIdentPart(cp)) break;
        i += cp.length;
      }
      const word = source.slice(start, i);
      const prev = tokenHistory[tokenHistory.length - 1];
      const wasAfterDot = afterDot;
      let isForOfKeyword = false;
      out += word;
      if (wasAfterDot) {
        canStartRegex = false;
        controlHeaderKeyword = null;
      } else {
        const topParen = parenStack[parenStack.length - 1];
        const prevIsExport = prev?.kind === "ident" && prev.value === "export";
        isForOfKeyword = isForOfKeywordToken(
          word,
          topParen,
          prev,
          tokenHistory,
          tokenHistory.length - 1,
        );
        canStartRegex =
          REGEX_PRECEDING_KEYWORDS.has(word) ||
          isForOfKeyword ||
          (word === "default" && prevIsExport);
        if (CONTROL_HEADER_KEYWORDS.has(word)) {
          controlHeaderKeyword = word;
        } else if (word === "await" && controlHeaderKeyword === "for") {
          controlHeaderKeyword = "for-await";
        } else {
          controlHeaderKeyword = null;
        }
      }
      const atLineStart = !codeOnLine;
      if (word === "function" && !wasAfterDot && isFunctionKeywordAt(source, i)) {
        const contextEnd = tokenHistory.length - 1;
        pendingFunctionContext = isDeclarationContextAt(tokenHistory, contextEnd, atLineStart)
          ? "declaration"
          : "expression";
        pendingFunctionExportDefault = isExportDefaultContextAt(tokenHistory, contextEnd);
      }
      if (word === "class" && !wasAfterDot && isClassKeywordAt(source, i)) {
        const contextEnd = tokenHistory.length - 1;
        const exportDefaultContext = isExportDefaultContextAt(tokenHistory, contextEnd);
        pendingClassContext =
          exportDefaultContext ||
          (isDeclarationContextAt(tokenHistory, contextEnd, atLineStart) &&
            !isAnonymousClassAheadInSource(source, i))
            ? "declaration"
            : "expression";
      }
      pushHistory("ident", word, isForOfKeyword ? { forOfKeyword: true } : undefined);
      if (!wasAfterDot && word === "type" && isTypeAliasStartAt(i)) {
        typeAliasState = {
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          angleDepth: 0,
        };
      }
      afterDot = false;
      codeOnLine = true;
      continue;
    }
    if (/[0-9]/u.test(ch)) {
      const start = i;
      while (i < source.length && /[0-9a-zA-Z_.$]/u.test(source[i]!)) i += 1;
      out += source.slice(start, i);
      canStartRegex = false;
      afterDot = false;
      codeOnLine = true;
      pushHistory("other", "number");
      continue;
    }
    if (
      (ch === "." && next === "." && next2 === ".") ||
      (ch === "=" && next === "=" && next2 === "=") ||
      (ch === "!" && next === "=" && next2 === "=")
    ) {
      const op = ch + next + next2;
      out += op;
      canStartRegex = true;
      afterDot = false;
      codeOnLine = true;
      pushHistory("punct", op);
      i += 3;
      continue;
    }
    if (
      (ch === "=" && next === ">") ||
      (ch === "?" && next === ".") ||
      (ch === "!" && next === "=") ||
      (ch === "=" && next === "=") ||
      (ch === "<" && next === "=") ||
      (ch === ">" && next === "=") ||
      (ch === "&" && next === "&") ||
      (ch === "|" && next === "|") ||
      (ch === "?" && next === "?")
    ) {
      const op = ch + next;
      out += op;
      afterDot = op === "?.";
      canStartRegex = op !== "?.";
      codeOnLine = true;
      pushHistory("punct", op);
      i += 2;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out += ch + next;
      canStartRegex = false;
      afterDot = false;
      codeOnLine = true;
      pushHistory("punct", ch + next);
      i += 2;
      continue;
    }
    if (ch === "!") {
      out += ch;
      if (!codeOnLine) canStartRegex = true;
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      pushHistory("punct", "!");
      i += 1;
      continue;
    }
    out += ch;
    controlHeaderKeyword = null;
    afterDot = ch === ".";
    canStartRegex = REGEX_PRECEDING_PUNCT_RE.test(ch);
    codeOnLine = true;
    pushHistory("punct", ch);
    i += 1;
  }

  return out;
};
const skipQuotedAt = (text: string, start: number, isTsx = false): number => {
  if (text[start] === "`") return skipTemplateLiteralSource(text, start, isTsx);
  return skipSimpleQuotedAt(text, start);
};

const skipWsAndComments = (text: string, start: number): number => {
  let i = start;
  while (i < text.length) {
    const ch = text[i]!;
    if (/\s/u.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && !isLineTerminator(text[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(text.length, i + 2);
      continue;
    }
    break;
  }
  return i;
};

const findMatchingDelimiter = (
  text: string,
  openIdx: number,
  openCh: string,
  closeCh: string,
): number => {
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i);
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && !isLineTerminator(text[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(text.length, i + 2);
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(text, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
};

const findTopLevelValueEnd = (text: string, start: number, closeIdx: number): number => {
  let i = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < closeIdx) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuotedAt(text, i);
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && !isLineTerminator(text[i]!)) i += 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i = Math.min(text.length, i + 2);
      continue;
    }
    if (c === "/") {
      const regexEnd = trySkipRegexLiteral(text, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (c === "/") {
      const regexEnd = trySkipRegexLiteral(text, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (c === "(") parenDepth += 1;
    else if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (c === "[") bracketDepth += 1;
    else if (c === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (c === "{") braceDepth += 1;
    else if (c === "}") braceDepth = Math.max(0, braceDepth - 1);
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && c === ",") {
      return i;
    }
    i += 1;
  }
  return closeIdx;
};

const stripOuterParentheses = (input: string): string => {
  let expr = input.trim();
  while (expr.startsWith("(")) {
    const closeIdx = findMatchingDelimiter(expr, 0, "(", ")");
    if (closeIdx !== expr.length - 1) break;
    expr = expr.slice(1, -1).trim();
  }
  return expr;
};

const stripTrailingTypeAssertion = (input: string): string => {
  let expr = input.trim();
  while (expr.length > 0) {
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let cut = -1;
    let sawExpression = false;
    let previousNonWs = "";
    let i = 0;
    while (i < expr.length) {
      const ch = expr[i]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        previousNonWs = ch;
        sawExpression = true;
        i = skipQuotedAt(expr, i);
        continue;
      }
      if (ch === "/" && expr[i + 1] === "/") {
        i += 2;
        while (i < expr.length && !isLineTerminator(expr[i]!)) i += 1;
        continue;
      }
      if (ch === "/" && expr[i + 1] === "*") {
        i += 2;
        while (i < expr.length && !(expr[i] === "*" && expr[i + 1] === "/")) i += 1;
        i = Math.min(expr.length, i + 2);
        continue;
      }
      if (ch === "/") {
        const regexEnd = trySkipRegexLiteral(expr, i);
        if (regexEnd > 0) {
          previousNonWs = "r";
          sawExpression = true;
          i = regexEnd;
          continue;
        }
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") bracketDepth -= 1;
      else if (ch === "{") braceDepth += 1;
      else if (ch === "}") braceDepth -= 1;
      if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        isIdentStart(charAtCodePoint(expr, i)) &&
        sawExpression &&
        previousNonWs !== "."
      ) {
        const wordStart = i;
        while (i < expr.length) {
          const cp = charAtCodePoint(expr, i);
          if (!isIdentPart(cp)) break;
          i += cp.length;
        }
        const word = expr.slice(wordStart, i);
        if (word === "as" || word === "satisfies") {
          cut = wordStart;
          break;
        }
        previousNonWs = word[word.length - 1] ?? "";
        sawExpression = true;
        continue;
      }
      if (!/\s/u.test(ch)) {
        previousNonWs = ch;
        sawExpression = true;
      }
      i += 1;
    }
    if (cut < 0) return expr;
    expr = expr.slice(0, cut).trim();
  }
  return expr;
};

const parseStaticStringLiteral = (expr: string): string | null => {
  const trimmed = expr.trim();
  if (trimmed.length < 2) return null;
  const quote = trimmed[0];
  if (quote !== "'" && quote !== '"' && quote !== "`") return null;
  let out = "";
  let i = 1;
  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\") {
      if (i + 1 >= trimmed.length) return null;
      const escaped = trimmed[i + 1]!;
      i += 2;
      switch (escaped) {
        case "\n":
          break;
        case "\r":
          if (trimmed[i] === "\n") i += 1;
          break;
        case "n":
          out += "\n";
          break;
        case "r":
          out += "\r";
          break;
        case "t":
          out += "\t";
          break;
        case "b":
          out += "\b";
          break;
        case "f":
          out += "\f";
          break;
        case "v":
          out += "\v";
          break;
        case "0":
          out += "\0";
          break;
        case "x": {
          if (i + 2 > trimmed.length) return null;
          const hex = trimmed.slice(i, i + 2);
          if (!/^[0-9a-fA-F]{2}$/u.test(hex)) return null;
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 2;
          break;
        }
        case "u": {
          if (trimmed[i] === "{") {
            const close = trimmed.indexOf("}", i + 1);
            if (close < 0) return null;
            const hex = trimmed.slice(i + 1, close);
            if (!/^[0-9a-fA-F]{1,6}$/u.test(hex)) return null;
            const codePoint = Number.parseInt(hex, 16);
            if (codePoint > 0x10ffff) return null;
            out += String.fromCodePoint(codePoint);
            i = close + 1;
          } else {
            if (i + 4 > trimmed.length) return null;
            const hex = trimmed.slice(i, i + 4);
            if (!/^[0-9a-fA-F]{4}$/u.test(hex)) return null;
            out += String.fromCharCode(Number.parseInt(hex, 16));
            i += 4;
          }
          break;
        }
        default:
          out += escaped;
          break;
      }
      continue;
    }
    if (quote === "`" && ch === "$" && trimmed[i + 1] === "{") return null;
    if (ch === quote) {
      if (trimmed.slice(i + 1).trim() !== "") return null;
      return out;
    }
    if (quote !== "`" && (ch === "\n" || ch === "\r")) return null;
    out += ch;
    i += 1;
  }
  return null;
};

const stripConfigExpression = (input: string): string => {
  let expr = input.trim();
  while (expr.length > 0) {
    const before = stripTrailingTypeAssertion(stripOuterParentheses(expr)).trim();
    if (before === expr) break;
    expr = before;
  }
  return expr;
};

interface ConfigObjectEntry {
  readonly kind: "property" | "spread" | "computed" | "method" | "invalid";
  readonly key: string | null;
  readonly value: string;
}

interface ObjectLiteralScan {
  readonly closeIdx: number;
  readonly entries: ReadonlyArray<ConfigObjectEntry>;
}

const parseConfigObjectLiteral = (objectText: string): ObjectLiteralScan | null => {
  const openIdx = objectText.indexOf("{");
  if (openIdx < 0) return null;
  const closeIdx = findMatchingDelimiter(objectText, openIdx, "{", "}");
  if (closeIdx < 0) return null;
  const entries: Array<ConfigObjectEntry> = [];
  let i = openIdx + 1;
  while (i < closeIdx) {
    i = skipWsAndComments(objectText, i);
    if (i >= closeIdx) break;
    if (objectText[i] === ",") {
      i += 1;
      continue;
    }
    if (objectText.startsWith("...", i)) {
      const valueStart = skipWsAndComments(objectText, i + 3);
      const valueEnd = findTopLevelValueEnd(objectText, valueStart, closeIdx);
      entries.push({
        kind: "spread",
        key: null,
        value: objectText.slice(valueStart, valueEnd).trim(),
      });
      i = valueEnd;
      continue;
    }
    const start = i;
    let key: string | null = null;
    let keyIsComputed = false;
    while (i < closeIdx && (objectText[i] === "*" || /\s/u.test(objectText[i]!))) {
      i = skipWsAndComments(objectText, i + (objectText[i] === "*" ? 1 : 0));
    }
    while (i < closeIdx) {
      const ch = objectText[i]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        const end = skipQuotedAt(objectText, i);
        key = parseStaticStringLiteral(objectText.slice(i, end));
        i = end;
        break;
      }
      if (ch === "[") {
        const closeBracket = findMatchingDelimiter(objectText, i, "[", "]");
        if (closeBracket < 0) return null;
        key = staticPropertyKeyName(objectText.slice(i + 1, closeBracket));
        keyIsComputed = true;
        i = closeBracket + 1;
        break;
      }
      if (/[0-9]/u.test(ch)) {
        const end = skipTopLevelWord(objectText, i);
        key = objectText.slice(i, end);
        i = end;
        break;
      }
      if (isIdentStart(charAtCodePoint(objectText, i)) || ch === "#") {
        const keyStart = i;
        i += ch === "#" ? 1 : charAtCodePoint(objectText, i).length;
        while (i < closeIdx) {
          const cp = charAtCodePoint(objectText, i);
          if (!isIdentPart(cp)) break;
          i += cp.length;
        }
        key = objectText.slice(keyStart, i);
        break;
      }
      break;
    }
    if (key === null && !keyIsComputed) {
      entries.push({ kind: "invalid", key: null, value: "" });
      i = Math.max(i, start + 1);
      continue;
    }
    const afterKey = skipWsAndComments(objectText, i);
    if (afterKey < closeIdx && objectText[afterKey] === ":") {
      const valueStart = skipWsAndComments(objectText, afterKey + 1);
      const valueEnd = findTopLevelValueEnd(objectText, valueStart, closeIdx);
      if (keyIsComputed) {
        entries.push({
          kind: "computed",
          key,
          value: objectText.slice(valueStart, valueEnd).trim(),
        });
      } else {
        entries.push({
          kind: "property",
          key,
          value: objectText.slice(valueStart, valueEnd).trim(),
        });
      }
      i = valueEnd;
      continue;
    }
    let methodPos = afterKey;
    if (methodPos < closeIdx && objectText[methodPos] === "<") {
      let depth = 0;
      let k = methodPos;
      while (k < closeIdx) {
        const c = objectText[k]!;
        if (c === "'" || c === '"' || c === "`") {
          k = skipQuotedAt(objectText, k);
          continue;
        }
        if (c === "=" && objectText[k + 1] === ">") {
          k += 2;
          continue;
        }
        if (c === "<") depth += 1;
        else if (c === ">") depth -= 1;
        k += 1;
      }
      if (depth === 0) methodPos = skipWsAndComments(objectText, k);
    }
    if (methodPos < closeIdx && objectText[methodPos] === "(") {
      entries.push({ kind: "method", key, value: "" });
      i = findTopLevelValueEnd(objectText, methodPos, closeIdx);
      continue;
    }
    entries.push({ kind: "property", key, value: key ?? "" });
    i = afterKey > i ? afterKey : i + 1;
  }
  return { closeIdx, entries };
};

const skipTopLevelWord = (text: string, start: number): number => {
  let i = start;
  while (i < text.length) {
    const cp = charAtCodePoint(text, i);
    if (!isIdentPart(cp)) break;
    i += cp.length;
  }
  return i;
};

interface SourceIdentifierOccurrence {
  readonly index: number;
  readonly end: number;
  readonly value: string;
}

const regexLiteralSpanEndAt = (
  spans: ReadonlyArray<{ readonly start: number; readonly end: number }>,
  slashIdx: number,
): number => {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const span = spans[mid]!;
    if (span.start === slashIdx) return span.end;
    if (span.start < slashIdx) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
};

const collectSourceIdentifiersRange = (
  source: string,
  start: number,
  end: number,
  occurrences: Array<SourceIdentifierOccurrence>,
  regexSpans: LexedFile["regexLiteralSpans"],
): void => {
  let i = start;
  while (i < end) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"') {
      const quoteEnd = skipSimpleQuotedAt(source, i);
      i = Math.min(quoteEnd, end);
      continue;
    }
    if (ch === "`") {
      i += 1;
      while (i < end) {
        const c = source[i]!;
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "`") {
          i += 1;
          break;
        }
        if (c === "$" && source[i + 1] === "{") {
          const afterClose = skipBalancedBracesSource(source, i + 1);
          const closeIdx = Math.min(afterClose - 1, end);
          if (closeIdx > i + 1) {
            collectSourceIdentifiersRange(source, i + 2, closeIdx, occurrences, regexSpans);
          }
          i = Math.min(afterClose, end);
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < end && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < end && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(source, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
      const spanEnd = regexLiteralSpanEndAt(regexSpans, i);
      if (spanEnd > i) {
        i = Math.min(spanEnd, end);
        continue;
      }
    }
    if (isIdentStart(charAtCodePoint(source, i))) {
      const identStart = i;
      i += charAtCodePoint(source, i).length;
      while (i < end) {
        const cp = charAtCodePoint(source, i);
        if (!isIdentPart(cp)) break;
        i += cp.length;
      }
      occurrences.push({ index: identStart, end: i, value: source.slice(identStart, i) });
      continue;
    }
    i += 1;
  }
};

const collectSourceIdentifiers = (source: string): Array<SourceIdentifierOccurrence> => {
  const occurrences: Array<SourceIdentifierOccurrence> = [];
  collectSourceIdentifiersRange(
    source,
    0,
    source.length,
    occurrences,
    getRegexLiteralSpans(source),
  );
  return occurrences;
};

const previousSourceWord = (source: string, index: number): string => {
  let p = index - 1;
  while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
  const end = p + 1;
  while (p >= 0) {
    const ch = charBeforeCodePoint(source, p);
    if (!isIdentPart(ch)) break;
    p -= ch.length;
  }
  return source.slice(p + 1, end);
};

const previousSourceChar = (source: string, index: number): string => {
  let p = index - 1;
  while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
  return p >= 0 ? charBeforeCodePoint(source, p) : "";
};

const isTopLevelSourceOffset = (source: string, target: number): boolean => {
  const regexSpans = getRegexLiteralSpans(source);
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < target) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuotedAt(source, i);
      if (end > target) return false;
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < target && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < target && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i = Math.min(source.length, i + 2);
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(source, i);
      if (regexEnd > 0) {
        if (regexEnd > target) return false;
        i = regexEnd;
        continue;
      }
      const spanEnd = regexLiteralSpanEndAt(regexSpans, i);
      if (spanEnd > i) {
        if (spanEnd > target) return false;
        i = spanEnd;
        continue;
      }
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    i += 1;
  }
  return parenDepth === 0 && bracketDepth === 0 && braceDepth === 0;
};

const matchesAssignmentOperator = (source: string, index: number): boolean => {
  if (index >= source.length) return false;
  const rest = source.slice(index);
  if (rest.startsWith("++") || rest.startsWith("--")) return true;
  if (rest.startsWith("=") && !rest.startsWith("==") && !rest.startsWith("=>")) return true;
  return /^(?:\+=|-=|\*=|\/=|%=|\*\*=|\?\?=|\|\|=|&&=|<<=|>>=|>>>=|&=|\|=|\^=)/u.test(rest);
};

const skipSourceWhitespace = (source: string, start: number): number => {
  let i = start;
  while (i < source.length && /\s/u.test(source[i]!)) i += 1;
  return i;
};

const isCallExpressionParen = (source: string, openParenIdx: number): boolean => {
  let q = openParenIdx - 1;
  while (q >= 0 && /\s/u.test(source[q]!)) q -= 1;
  if (q < 0) return false;
  const ch = charBeforeCodePoint(source, q);
  if (ch === ")" || ch === "]" || ch === ">") return true;
  if (!isIdentPart(ch)) return false;
  const start = identifierStartEndingAt(source, q);
  const word = source.slice(start, q + 1);
  if (["if", "while", "for", "with", "switch", "catch", "function"].includes(word)) return false;
  let p = start - 1;
  while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
  if (p >= 0 && source[p] === "*") {
    p -= 1;
    while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
  }
  if (p >= 0 && isIdentPart(charBeforeCodePoint(source, p))) {
    const s = identifierStartEndingAt(source, p);
    const prevWord = source.slice(s, p + 1);
    if (prevWord === "function") return false;
  }
  return true;
};

const isDestructuringDeclarationName = (
  source: string,
  occurrence: SourceIdentifierOccurrence,
): boolean => {
  let braceDepth = 0;
  let bracketDepth = 0;
  for (let p = occurrence.index - 1; p >= 0; p -= 1) {
    const ch = source[p]!;
    if (ch === "}") braceDepth += 1;
    else if (ch === "]") bracketDepth += 1;
    else if (ch === "{") {
      if (braceDepth === 0) {
        const previousWord = previousSourceWord(source, p);
        return previousWord === "const" || previousWord === "let" || previousWord === "var";
      }
      braceDepth -= 1;
    } else if (ch === "[") {
      if (bracketDepth === 0) {
        const previousWord = previousSourceWord(source, p);
        return previousWord === "const" || previousWord === "let" || previousWord === "var";
      }
      bracketDepth -= 1;
    } else if (braceDepth === 0 && bracketDepth === 0 && ch === ";") {
      return false;
    }
  }
  return false;
};

const sourceLocallyDeclaresBinding = (source: string, name: string): boolean => {
  if (sourceDestructuresBinding(source, name)) return true;
  for (const occurrence of collectSourceIdentifiers(source)) {
    if (occurrence.value !== name) continue;
    const previousWord = previousSourceWord(source, occurrence.index);
    if (
      previousWord === "const" ||
      previousWord === "let" ||
      previousWord === "var" ||
      previousWord === "function" ||
      previousWord === "class"
    ) {
      return true;
    }
    let starIdx = occurrence.index - 1;
    while (starIdx >= 0 && /\s/u.test(source[starIdx]!)) starIdx -= 1;
    if (source[starIdx] === "*") {
      let q = starIdx - 1;
      while (q >= 0 && /\s/u.test(source[q]!)) q -= 1;
      const end = q + 1;
      while (q >= 0) {
        const ch = charBeforeCodePoint(source, q);
        if (!isIdentPart(ch)) break;
        q -= ch.length;
      }
      if (source.slice(q + 1, end) === "function") return true;
    }
    if (isDestructuringDeclarationName(source, occurrence)) return true;
  }
  return false;
};

const isAllowedViteConfigModule = (moduleName: string): boolean =>
  /^(?:vite|vite-plus|vitest)(?:\/|$)|^@vitejs\//u.test(moduleName);

const readSourceWordAt = (
  source: string,
  start: number,
): { readonly start: number; readonly end: number; readonly word: string } | null => {
  const first = charAtCodePoint(source, start);
  if (!isIdentStart(first)) return null;
  let q = start + first.length;
  while (q < source.length) {
    const cp = charAtCodePoint(source, q);
    if (!isIdentPart(cp)) break;
    q += cp.length;
  }
  return { start, end: q, word: source.slice(start, q) };
};

const sourceImportBinding = (
  source: string,
  localName: string,
): { readonly module: string; readonly imported: string } | null => {
  for (const occurrence of collectSourceIdentifiers(source)) {
    if (occurrence.value !== "import") continue;
    if (previousSourceChar(source, occurrence.index) === ".") continue;
    let q = skipSourceWhitespace(source, occurrence.end);
    if (source[q] === "(" || source[q] === ".") continue;
    if (source.startsWith("type", q) && !isIdentPart(source[q + 4] ?? "")) continue;
    const bindings: Array<{ readonly imported: string; readonly local: string }> = [];
    if (isIdentStart(charAtCodePoint(source, q))) {
      const defaultBinding = readSourceWordAt(source, q);
      if (defaultBinding === null) continue;
      bindings.push({ imported: "default", local: defaultBinding.word });
      q = skipSourceWhitespace(source, defaultBinding.end);
      if (source[q] === ",") q = skipSourceWhitespace(source, q + 1);
    }
    if (source[q] === "*") {
      q = skipSourceWhitespace(source, q + 1);
      if (source.startsWith("as", q) && !isIdentPart(source[q + 2] ?? "")) {
        q = skipSourceWhitespace(source, q + 2);
        const namespaceBinding = readSourceWordAt(source, q);
        if (namespaceBinding === null) continue;
        bindings.push({ imported: "*", local: namespaceBinding.word });
        q = skipSourceWhitespace(source, namespaceBinding.end);
      }
    } else if (source[q] === "{") {
      const close = findMatchingDelimiter(source, q, "{", "}");
      if (close < 0) continue;
      for (const rawEntry of source.slice(q + 1, close).split(",")) {
        const entry = rawEntry.trim();
        if (entry.length === 0) continue;
        if (/^type\s+/u.test(entry)) continue;
        const match = /^([\s\S]+?)\s+as\s+([\p{ID_Start}_$][\p{ID_Continue}$\u200C\u200D]*)$/u.exec(
          entry,
        );
        const local = match ? match[2]! : entry;
        const imported = match ? match[1]!.trim() : entry;
        bindings.push({ imported, local });
      }
      q = skipSourceWhitespace(source, close + 1);
    }
    if (source.startsWith("from", q) && !isIdentPart(source[q + 4] ?? "")) {
      q = skipSourceWhitespace(source, q + 4);
      if (source[q] !== '"' && source[q] !== "'") continue;
      const quote = source[q]!;
      q += 1;
      const moduleStart = q;
      while (q < source.length && source[q] !== quote && !isLineTerminator(source[q]!)) q += 1;
      if (source[q] !== quote) continue;
      const moduleName = source.slice(moduleStart, q);
      for (const binding of bindings) {
        if (binding.local === localName) return { module: moduleName, imported: binding.imported };
      }
    }
  }
  return null;
};

const sourceImportsDefineConfigAlias = (source: string, localName: string): boolean => {
  const binding = sourceImportBinding(source, localName);
  return (
    binding !== null &&
    binding.imported === "defineConfig" &&
    isAllowedViteConfigModule(binding.module)
  );
};

const escapeRegExpSource = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

const GLOBAL_REFERENCE_ROOTS = ["globalThis", "window", "global"] as const;
const GLOBAL_REFERENCE_PATTERN = "(?:globalThis|window|global)";
const GLOBAL_ASSIGNMENT_PATTERN = "(?:\\|\\|=|&&=|\\?\\?=|=(?!=))";

const quotedPropertyPattern = (propertyName: string): string => {
  const escaped = escapeRegExpSource(propertyName);
  return `(?:"${escaped}"|'${escaped}'|\`${escaped}\`)`;
};

const collectReferenceAliases = (source: string, referencePattern: string): Array<string> => {
  const aliases = new Set<string>();
  for (let pass = 0; pass < 64; pass += 1) {
    const aliasAlternatives = [...aliases].map(escapeRegExpSource);
    const rhsPattern =
      aliasAlternatives.length > 0
        ? `(?:${referencePattern}|${aliasAlternatives.join("|")})`
        : `(?:${referencePattern})`;
    const pattern = new RegExp(
      `(?<![.\\p{ID_Continue}$\\u200C\\u200D])([\\p{ID_Start}_$][\\p{ID_Continue}$\\u200C\\u200D]*)\\s*(?::[^=;\\n]+)?=(?![=>])\\s*\\(?\\s*(?:${rhsPattern})\\s*\\)?(?![\\p{ID_Continue}$\\u200C\\u200D.])`,
      "gu",
    );
    let changed = false;
    for (const match of source.matchAll(pattern)) {
      const alias = match[1];
      if (alias !== undefined && !aliases.has(alias)) {
        aliases.add(alias);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return [...aliases];
};

const collectDestructuredPropertyAliases = (
  source: string,
  propertyName: string,
  referencePatterns: ReadonlyArray<string> = [GLOBAL_REFERENCE_PATTERN],
): Array<string> => {
  const escaped = escapeRegExpSource(propertyName);
  const rhsAlternatives = referencePatterns.map((pattern) => `(?:${pattern})`).join("|");
  const pattern = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])(?:const|let|var)\\s*\\{([^}]*)\\}\\s*=\\s*\\(?\\s*(?:${rhsAlternatives})\\s*\\)?(?![\\p{ID_Continue}$\\u200C\\u200D.])`,
    "gu",
  );
  const aliases: Array<string> = [];
  const shorthand = new RegExp(`^${escaped}(?:\\s*=.*)?$`, "u");
  const renamed = new RegExp(
    `^(?:${escaped}|["']${escaped}["']|\`${escaped}\`|\\[\\s*(?:${escaped}|["']${escaped}["']|\`${escaped}\`)\\s*\\])\\s*:\\s*([\\p{ID_Start}_$][\\p{ID_Continue}$\\u200C\\u200D]*)(?:\\s*=.*)?$`,
    "u",
  );
  for (const match of source.matchAll(pattern)) {
    const body = match[1];
    if (body === undefined) continue;
    const entries = splitTopLevelExpressions(body, 0, body.length) ?? body.split(",");
    for (const rawEntry of entries) {
      const entry = rawEntry.trim();
      if (entry.length === 0) continue;
      if (shorthand.test(entry)) {
        aliases.push(propertyName);
        continue;
      }
      const renamedMatch = renamed.exec(entry);
      if (renamedMatch?.[1] !== undefined) aliases.push(renamedMatch[1]);
    }
  }
  return aliases;
};

const sourceAssignsAliasedProperty = (
  source: string,
  propertyName: string,
  aliases: ReadonlyArray<string>,
): boolean => {
  const escaped = escapeRegExpSource(propertyName);
  const quoted = quotedPropertyPattern(propertyName);
  for (const alias of aliases) {
    const escapedAlias = escapeRegExpSource(alias);
    if (
      new RegExp(
        `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${escapedAlias}\\s*\\.\\s*${escaped}\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
        "u",
      ).test(source) ||
      new RegExp(
        `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${escapedAlias}\\s*\\[\\s*${quoted}\\s*\\]\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
        "u",
      ).test(source)
    ) {
      return true;
    }
  }
  return false;
};

const sourceAssignmentDestructuresBinding = (source: string, name: string): boolean => {
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close < 0 ? source.length : close + 2;
      continue;
    }
    if (ch !== "=") {
      i += 1;
      continue;
    }
    const next = source[i + 1] ?? "";
    if (next === "=" || next === ">") {
      i += 1;
      continue;
    }
    let p = i - 1;
    while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
    const closeCh = source[p];
    if (closeCh !== "}" && closeCh !== "]") {
      i += 1;
      continue;
    }
    const openCh = closeCh === "}" ? "{" : "[";
    let depth = 0;
    let k = p;
    for (; k >= 0; k -= 1) {
      const c = source[k]!;
      if (c === closeCh) depth += 1;
      else if (c === openCh) {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (k >= 0 && destructuringPatternBindsName(source.slice(k, p + 1), name)) return true;
    i += 1;
  }
  return false;
};

const sourceObjectLiteralContainsProperty = (text: string, propertyName: string): boolean => {
  const scan = parseConfigObjectLiteral(text);
  if (scan === null) return true;
  for (const entry of scan.entries) {
    if (entry.kind === "spread" || entry.kind === "invalid") return true;
    if (entry.key === null) return true;
    if (entry.key === propertyName) return true;
  }
  return false;
};

const staticPropertyKeyName = (raw: string): string | null => parseStaticStringLiteral(raw.trim());

const sourceGlobalReferenceTargetNames = (source: string): Set<string> => {
  const aliases = collectReferenceAliases(source, GLOBAL_REFERENCE_PATTERN);
  return new Set<string>([...GLOBAL_REFERENCE_ROOTS, ...aliases]);
};

const sourceMutatesGlobalPropertyViaCall = (
  source: string,
  propertyName: string,
  targetNames: ReadonlySet<string>,
): boolean => {
  const callPattern =
    /(?<![.\p{ID_Continue}$\u200C\u200D])(?:Object|Reflect)\s*(?:\.\s*([A-Za-z_$][A-Za-z0-9_$]*)|\[\s*(?:"([A-Za-z_$][A-Za-z0-9_$]*)"|'([A-Za-z_$][A-Za-z0-9_$]*)'|`([A-Za-z_$][A-Za-z0-9_$]*)`)\s*\])\s*\(/gu;
  for (const match of source.matchAll(callPattern)) {
    const method = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (
      method !== "assign" &&
      method !== "defineProperty" &&
      method !== "defineProperties" &&
      method !== "set"
    ) {
      continue;
    }
    const openParen = match.index + match[0].length - 1;
    const closeParen = findMatchingDelimiter(source, openParen, "(", ")");
    if (closeParen < 0) continue;
    const argsText = source.slice(openParen + 1, closeParen);
    const args = splitTopLevelExpressions(argsText, 0, argsText.length);
    if (args === null || args.length === 0) continue;
    const target = args[0]!.trim();
    if (!targetNames.has(target)) continue;
    if (method === "assign") {
      if (
        args.slice(1).some((arg) => {
          const trimmed = arg.trim();
          return (
            !trimmed.startsWith("{") ||
            trimmed.includes("...") ||
            sourceObjectLiteralContainsProperty(trimmed, propertyName)
          );
        })
      ) {
        return true;
      }
      continue;
    }
    if (method === "defineProperty" || method === "set") {
      if (args.length < 2) continue;
      const key = staticPropertyKeyName(args[1]!);
      if (key === null || key === propertyName) return true;
      continue;
    }
    if (method === "defineProperties") {
      if (args.length < 2) continue;
      const descriptors = args[1]!.trim();
      if (
        !descriptors.startsWith("{") ||
        descriptors.includes("...") ||
        sourceObjectLiteralContainsProperty(descriptors, propertyName)
      ) {
        return true;
      }
    }
  }
  return false;
};

const sourceMentionsGlobalMutationIdentifier = (source: string): boolean => {
  for (const occurrence of collectSourceIdentifiers(source)) {
    if (
      (occurrence.value === "globalThis" ||
        occurrence.value === "window" ||
        occurrence.value === "global" ||
        occurrence.value === "Reflect") &&
      previousSourceChar(source, occurrence.index) !== "."
    ) {
      return true;
    }
  }
  return false;
};

const sourceMutatesDefineConfigGlobal = (source: string): boolean =>
  sourceMentionsGlobalMutationIdentifier(source) ||
  new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])defineConfig\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
    "u",
  ).test(source) ||
  new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])(?:globalThis|window|global)\\s*\\.\\s*defineConfig\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
    "u",
  ).test(source) ||
  new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])(?:globalThis|window|global)\\s*\\[\\s*(?:"defineConfig"|'defineConfig'|\`defineConfig\`)\\s*\\]\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
    "u",
  ).test(source) ||
  sourceAssignsAliasedProperty(
    source,
    "defineConfig",
    collectReferenceAliases(source, GLOBAL_REFERENCE_PATTERN),
  ) ||
  sourceMutatesGlobalPropertyViaCall(
    source,
    "defineConfig",
    sourceGlobalReferenceTargetNames(source),
  );

const isUnboundOrImportedDefineConfig = (source: string, name: string): boolean => {
  const binding = sourceImportBinding(source, name);
  if (binding === null) {
    return (
      !sourceLocallyDeclaresBinding(source, name) &&
      !(name === "defineConfig" && sourceMutatesDefineConfigGlobal(source))
    );
  }
  return binding.imported === "defineConfig" && isAllowedViteConfigModule(binding.module);
};

const sourceAssignsGlobalProperty = (source: string, name: string): boolean => {
  const escaped = escapeRegExpSource(name);
  const quoted = quotedPropertyPattern(name);
  return (
    new RegExp(
      `(?<![.\\p{ID_Continue}$\\u200C\\u200D])(?:globalThis|window)\\s*\\.\\s*${escaped}\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
      "u",
    ).test(source) ||
    new RegExp(
      `(?<![.\\p{ID_Continue}$\\u200C\\u200D])(?:globalThis|window)\\s*\\[\\s*${quoted}\\s*\\]\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
      "u",
    ).test(source)
  );
};

const isSafeDefineConfigReceiver = (source: string, rootName: string): boolean => {
  if (rootName === "globalThis" || rootName === "window" || rootName === "global") return false;
  if (sourceLocallyDeclaresBinding(source, rootName)) return false;
  if (sourceAssignsGlobalProperty(source, rootName)) return false;
  const binding = sourceImportBinding(source, rootName);
  if (binding === null) return true;
  return isAllowedViteConfigModule(binding.module);
};

const extractDefineConfigReceiverRoot = (source: string, dotIdx: number): string | null => {
  let p = dotIdx - 1;
  let root: string | null = null;
  while (p >= 0) {
    while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
    if (p < 0 || !isIdentPart(charBeforeCodePoint(source, p))) return null;
    const start = identifierStartEndingAt(source, p);
    root = source.slice(start, p + 1);
    let before = start - 1;
    while (before >= 0 && /\s/u.test(source[before]!)) before -= 1;
    if (before >= 0 && source[before] === ".") {
      p = before - 1;
      continue;
    }
    break;
  }
  return root;
};

const isDefineConfigCallee = (source: string, openParenIdx: number): boolean => {
  let q = openParenIdx - 1;
  while (q >= 0 && /\s/u.test(source[q]!)) q -= 1;
  if (q < 0) return false;
  if (source[q] === ">") {
    let depth = 0;
    let k = q;
    while (k >= 0) {
      if (source[k] === ">" && source[k - 1] === "=") {
        k -= 2;
        continue;
      }
      if (source[k] === ">") depth += 1;
      else if (source[k] === "<") {
        depth -= 1;
        if (depth === 0) {
          k -= 1;
          break;
        }
      }
      k -= 1;
    }
    if (depth !== 0) return false;
    q = k;
    while (q >= 0 && /\s/u.test(source[q]!)) q -= 1;
  }
  if (q < 0 || !isIdentPart(charBeforeCodePoint(source, q))) return false;
  const startName = identifierStartEndingAt(source, q);
  const word = source.slice(startName, q + 1);
  let beforeWord = startName - 1;
  while (beforeWord >= 0 && /\s/u.test(source[beforeWord]!)) beforeWord -= 1;
  const isMemberCallee = beforeWord >= 0 && source[beforeWord] === ".";
  if (word === "defineConfig") {
    if (isMemberCallee) {
      const rootName = extractDefineConfigReceiverRoot(source, beforeWord);
      return rootName !== null && isSafeDefineConfigReceiver(source, rootName);
    }
    return isUnboundOrImportedDefineConfig(source, word);
  }
  return (
    !isMemberCallee &&
    !sourceLocallyDeclaresBinding(source, word) &&
    sourceImportsDefineConfigAlias(source, word)
  );
};

const isWithinUnsafeCallArguments = (source: string, index: number): boolean => {
  const stack: Array<{ readonly isCall: boolean; readonly safe: boolean }> = [];
  const scanRange = (rangeStart: number, rangeEnd: number): void => {
    let i = rangeStart;
    while (i < rangeEnd) {
      const ch = source[i]!;
      if (ch === "'" || ch === '"') {
        i = Math.min(skipSimpleQuotedAt(source, i), rangeEnd);
        continue;
      }
      if (ch === "`") {
        i += 1;
        while (i < rangeEnd) {
          const c = source[i]!;
          if (c === "\\") {
            i += 2;
            continue;
          }
          if (c === "`") {
            i += 1;
            break;
          }
          if (c === "$" && source[i + 1] === "{") {
            const afterClose = skipBalancedBracesSource(source, i + 1);
            const exprEnd = Math.min(afterClose - 1, rangeEnd);
            scanRange(i + 2, exprEnd);
            i = Math.min(afterClose, rangeEnd);
            continue;
          }
          i += 1;
        }
        continue;
      }
      if (ch === "/" && source[i + 1] === "/") {
        i += 2;
        while (i < rangeEnd && !isLineTerminator(source[i]!)) i += 1;
        continue;
      }
      if (ch === "/" && source[i + 1] === "*") {
        i += 2;
        while (i < rangeEnd && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
        i = Math.min(source.length, i + 2);
        continue;
      }
      if (ch === "/") {
        const regexEnd = trySkipRegexLiteral(source, i);
        if (regexEnd > 0 && regexEnd <= rangeEnd) {
          i = regexEnd;
          continue;
        }
      }
      if (ch === "(") {
        const isCall = isCallExpressionParen(source, i);
        stack.push({ isCall, safe: !isCall || isDefineConfigCallee(source, i) });
        i += 1;
        continue;
      }
      if (ch === ")") {
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === "[" || ch === "{") {
        stack.push({ isCall: false, safe: true });
        i += 1;
        continue;
      }
      if (ch === "]" || ch === "}") {
        stack.pop();
        i += 1;
        continue;
      }
      i += 1;
    }
  };
  scanRange(0, index);
  return stack.some((entry) => entry.isCall && !entry.safe);
};

const isDestructuringValue = (source: string, index: number): boolean => {
  let p = index - 1;
  while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
  if (source[p] !== "=") return false;
  p -= 1;
  while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
  if (source[p] !== "}" && source[p] !== "]") return false;
  const close = p;
  const open = source[p] === "}" ? "{" : "[";
  let depth = 0;
  for (; p >= 0; p -= 1) {
    if (source[p] === source[close]) depth += 1;
    else if (source[p] === open) {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  if (p < 0) return false;
  const keyword = previousSourceWord(source, p);
  return keyword === "const" || keyword === "let" || keyword === "var";
};

const isUnsafeBindingUse = (source: string, occurrence: SourceIdentifierOccurrence): boolean => {
  if (source.slice(Math.max(0, occurrence.index - 2), occurrence.index) === "++") return true;
  if (source.slice(Math.max(0, occurrence.index - 2), occurrence.index) === "--") return true;
  if (previousSourceWord(source, occurrence.index) === "delete") return true;
  let after = skipSourceWhitespace(source, occurrence.end);
  while (source[after] === "!") after = skipSourceWhitespace(source, after + 1);
  const nextChar = source[after] ?? "";
  if (nextChar === "." || nextChar === "[" || nextChar === "(" || nextChar === "`") return true;
  if (nextChar === "?" && (source[after + 1] === "." || source[after + 1] === "[")) return true;
  if (matchesAssignmentOperator(source, after)) return true;
  if (isWithinUnsafeCallArguments(source, occurrence.index)) return true;
  if (isDestructuringValue(source, occurrence.index)) return true;
  return false;
};

const extractBindingInitializer = (
  source: string,
  declaration: SourceIdentifierOccurrence,
  context: string,
): string => {
  let i = declaration.end;
  i = skipSourceWhitespace(source, i);
  if (source[i] === ":") {
    i += 1;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let angleDepth = 0;
    let found = false;
    while (i < source.length) {
      const c = source[i]!;
      if (c === "'" || c === '"' || c === "`") {
        i = skipQuotedAt(source, i);
        continue;
      }
      if (c === "/") {
        const regexEnd = trySkipRegexLiteral(source, i);
        if (regexEnd > 0) {
          i = regexEnd;
          continue;
        }
      }
      if (c === "(") parenDepth += 1;
      else if (c === ")") parenDepth -= 1;
      else if (c === "[") bracketDepth += 1;
      else if (c === "]") bracketDepth -= 1;
      else if (c === "{") braceDepth += 1;
      else if (c === "}") braceDepth -= 1;
      else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        braceDepth === 0 &&
        angleDepth === 0 &&
        c === "=" &&
        source[i - 1] !== "=" &&
        source[i - 1] !== "!" &&
        source[i - 1] !== "<" &&
        source[i - 1] !== ">"
      ) {
        found = true;
        break;
      }
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (c === "<") angleDepth += 1;
        else if (c === ">" && angleDepth > 0) angleDepth -= 1;
      }
      i += 1;
    }
    if (!found) throw failConfig(context);
  }
  if (source[i] !== "=") throw failConfig(context);
  i += 1;
  i = skipSourceWhitespace(source, i);
  const start = i;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuotedAt(source, i);
      continue;
    }
    if (c === "/") {
      const regexEnd = trySkipRegexLiteral(source, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (c === "(") parenDepth += 1;
    else if (c === ")") parenDepth -= 1;
    else if (c === "[") bracketDepth += 1;
    else if (c === "]") bracketDepth -= 1;
    else if (c === "{") braceDepth += 1;
    else if (c === "}") {
      if (braceDepth === 0) break;
      braceDepth -= 1;
    }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (c === ";" || c === ",") break;
      if (isLineTerminator(c)) {
        let p = i - 1;
        while (p >= 0 && (source[p] === " " || source[p] === "\t" || source[p] === "\r")) {
          p -= 1;
        }
        const prev = source[p] ?? "";
        const prevTwo = source.slice(Math.max(0, p - 1), p + 1);
        let nextP = i + 1;
        while (
          nextP < source.length &&
          (source[nextP] === " " ||
            source[nextP] === "\t" ||
            source[nextP] === "\r" ||
            source[nextP] === "\n")
        ) {
          nextP += 1;
        }
        const nextChar = source[nextP] ?? "";
        const nextWord = /^[A-Za-z_$][A-Za-z0-9_$]*/u.exec(source.slice(nextP))?.[0] ?? "";
        const prevContinues = "=+-*/%&|^?:,.(<>".includes(prev) || prevTwo === "=>";
        const nextContinues =
          ".[(`+-*/%&|^?:,=<>".includes(nextChar) || nextWord === "as" || nextWord === "satisfies";
        if (!prevContinues && !nextContinues) break;
      }
    }
    i += 1;
  }
  return source.slice(start, i).trim();
};

const sourceHasDecoyDeclarationInLiteral = (source: string, name: string): boolean => {
  const pattern = new RegExp(
    `\\b(?:const|let|var)\\s+${name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}\\b`,
    "u",
  );
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuotedAt(source, i);
      if (pattern.test(source.slice(i, end))) return true;
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(source, i);
      if (regexEnd > 0) {
        if (pattern.test(source.slice(i, regexEnd))) return true;
        i = regexEnd;
        continue;
      }
    }
    i += 1;
  }
  return false;
};

const findTopLevelPatternChar = (text: string, target: string): number => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i) - 1;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && ch === target) {
      return i;
    }
  }
  return -1;
};

const stripTopLevelDefaultValue = (text: string): string => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(text, i) - 1;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth -= 1;
    else if (ch === "{") braceDepth += 1;
    else if (ch === "}") braceDepth -= 1;
    else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      ch === "=" &&
      text[i + 1] !== "=" &&
      text[i + 1] !== ">"
    ) {
      return text.slice(0, i);
    }
  }
  return text;
};

const destructuringPatternBindsName = (patternText: string, name: string): boolean => {
  const text = patternText.trim();
  if (text.length === 0) return false;
  if (text.startsWith("{")) {
    const close = findMatchingDelimiter(text, 0, "{", "}");
    if (close < 0) return false;
    const entries = splitTopLevelExpressions(text, 1, close);
    if (entries === null) return false;
    for (const rawEntry of entries) {
      let entry = rawEntry.trim();
      if (entry.length === 0) continue;
      if (entry.startsWith("...")) {
        if (destructuringPatternBindsName(entry.slice(3), name)) return true;
        continue;
      }
      const stripped = stripTopLevelDefaultValue(entry).trim();
      if (stripped.startsWith("{") || stripped.startsWith("[")) {
        if (destructuringPatternBindsName(stripped, name)) return true;
        continue;
      }
      const colonIdx = findTopLevelPatternChar(stripped, ":");
      const target = colonIdx >= 0 ? stripped.slice(colonIdx + 1).trim() : stripped;
      if (destructuringPatternBindsName(target, name)) return true;
    }
    return false;
  }
  if (text.startsWith("[")) {
    const close = findMatchingDelimiter(text, 0, "[", "]");
    if (close < 0) return false;
    const entries = splitTopLevelExpressions(text, 1, close);
    if (entries === null) return false;
    for (const rawEntry of entries) {
      let entry = rawEntry.trim();
      if (entry.length === 0) continue;
      if (entry.startsWith("...")) entry = entry.slice(3).trim();
      if (destructuringPatternBindsName(entry, name)) return true;
    }
    return false;
  }
  return text === name;
};

const sourceDestructuresBinding = (source: string, name: string): boolean => {
  for (const occurrence of collectSourceIdentifiers(source)) {
    if (occurrence.value !== "const" && occurrence.value !== "let" && occurrence.value !== "var") {
      continue;
    }
    if (previousSourceChar(source, occurrence.index) === ".") continue;
    let endIdx = occurrence.end;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    while (endIdx < source.length) {
      const c = source[endIdx]!;
      if (c === "'" || c === '"' || c === "`") {
        endIdx = skipQuotedAt(source, endIdx);
        continue;
      }
      if (c === "/" && source[endIdx + 1] === "/") {
        endIdx += 2;
        while (endIdx < source.length && !isLineTerminator(source[endIdx]!)) endIdx += 1;
        continue;
      }
      if (c === "/" && source[endIdx + 1] === "*") {
        const close = source.indexOf("*/", endIdx + 2);
        endIdx = close < 0 ? source.length : close + 2;
        continue;
      }
      if (c === "(") parenDepth += 1;
      else if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (c === "[") bracketDepth += 1;
      else if (c === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      else if (c === "{") braceDepth += 1;
      else if (c === "}") braceDepth = Math.max(0, braceDepth - 1);
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (c === ";") break;
      }
      endIdx += 1;
    }
    const statementText = source.slice(occurrence.end, endIdx);
    const declarators = splitTopLevelExpressions(statementText, 0, statementText.length);
    if (declarators === null) continue;
    for (const rawDeclarator of declarators) {
      const declarator = rawDeclarator.trim();
      const eqIdx = findTopLevelPatternChar(declarator, "=");
      const patternText = (eqIdx >= 0 ? declarator.slice(0, eqIdx) : declarator).trim();
      if (
        (patternText.startsWith("{") || patternText.startsWith("[")) &&
        destructuringPatternBindsName(patternText, name)
      ) {
        return true;
      }
    }
  }
  return false;
};

const sourceMutatesGlobalObjectAlias = (source: string): boolean => {
  const objectTarget = `(?:Object|${GLOBAL_REFERENCE_PATTERN}\\s*(?:\\.\\s*Object|\\[\\s*${quotedPropertyPattern("Object")}\\s*\\]))`;
  const globalAliases = collectReferenceAliases(source, GLOBAL_REFERENCE_PATTERN);
  const objectAliases = collectReferenceAliases(source, objectTarget);
  const aliasPatterns = [
    GLOBAL_REFERENCE_PATTERN,
    objectTarget,
    ...globalAliases.map(escapeRegExpSource),
    ...objectAliases.map(escapeRegExpSource),
  ];
  const aliases = new Set<string>([
    ...objectAliases,
    ...collectDestructuredPropertyAliases(source, "Object", aliasPatterns),
  ]);
  for (const alias of aliases) {
    if (alias === "Object") continue;
    const escaped = escapeRegExpSource(alias);
    const assignment = new RegExp(
      `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${escaped}\\s*(?:\\.\\s*[\\p{ID_Start}_$][\\p{ID_Continue}$\\u200C\\u200D]*|\\[[^\\]\\n]+\\])\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
      "u",
    );
    const mutatingCall = new RegExp(
      `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${escaped}\\s*(?:\\.\\s*(?:assign|definePropert(?:y|ies)|setPrototypeOf)\\s*\\(|\\[[^\\]\\n]+\\]\\s*\\()`,
      "u",
    );
    const reflectCall = new RegExp(
      `(?<![.\\p{ID_Continue}$\\u200C\\u200D])Reflect\\s*(?:\\.\\s*(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)|\\[\\s*(?:"(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)"|'(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)'|\`(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)\`)\\s*\\])\\s*\\(\\s*${escaped}(?![\\p{ID_Continue}$\\u200C\\u200D.])`,
      "u",
    );
    if (assignment.test(source) || reflectCall.test(source) || mutatingCall.test(source)) {
      return true;
    }
  }
  return false;
};

const sourceParameterListBindsName = (paramsText: string, name: string): boolean => {
  const params = splitTopLevelExpressions(paramsText, 0, paramsText.length);
  if (params === null) return false;
  for (const rawParam of params) {
    let param = rawParam.trim();
    if (param.length === 0) continue;
    for (;;) {
      const modifier = /^(?:public|private|protected|readonly|override|accessor)\s+/u.exec(param);
      if (modifier === null) break;
      param = param.slice(modifier[0].length).trim();
    }
    if (param.startsWith("...")) param = param.slice(3).trim();
    if (param.startsWith("{") || param.startsWith("[")) {
      if (destructuringPatternBindsName(param, name)) return true;
      continue;
    }
    const colonIdx = findTopLevelPatternChar(param, ":");
    const head = colonIdx >= 0 ? param.slice(0, colonIdx).trim() : param;
    const eqIdx = findTopLevelPatternChar(head, "=");
    let parsed = (eqIdx >= 0 ? head.slice(0, eqIdx) : head).trim();
    if (parsed.endsWith("?")) parsed = parsed.slice(0, -1).trim();
    if (parsed === name) return true;
  }
  return false;
};

const sourceFunctionParametersBindName = (source: string, name: string): boolean => {
  for (const occurrence of collectSourceIdentifiers(source)) {
    if (occurrence.value !== "function") continue;
    if (previousSourceChar(source, occurrence.index) === ".") continue;
    let q = skipSourceWhitespace(source, occurrence.end);
    if (source[q] === "*") q = skipSourceWhitespace(source, q + 1);
    if (isIdentStart(charAtCodePoint(source, q))) {
      q += charAtCodePoint(source, q).length;
      while (q < source.length) {
        const cp = charAtCodePoint(source, q);
        if (!isIdentPart(cp)) break;
        q += cp.length;
      }
    }
    q = skipSourceWhitespace(source, q);
    if (source[q] === "<") {
      let depth = 0;
      while (q < source.length) {
        const c = source[q]!;
        if (c === "=" && source[q + 1] === ">") {
          q += 2;
          continue;
        }
        if (c === "<") depth += 1;
        else if (c === ">") {
          depth -= 1;
          if (depth === 0) {
            q += 1;
            break;
          }
        }
        q += 1;
      }
    }
    if (source[q] !== "(") continue;
    const close = findMatchingDelimiter(source, q, "(", ")");
    if (close < 0) continue;
    if (sourceParameterListBindsName(source.slice(q + 1, close), name)) return true;
  }

  let i = 0;
  while (i < source.length - 1) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const closeComment = source.indexOf("*/", i + 2);
      i = closeComment < 0 ? source.length : closeComment + 2;
      continue;
    }
    if (ch === "=" && source[i + 1] === ">") {
      let prev = i - 1;
      while (prev >= 0 && /\s/u.test(source[prev]!)) prev -= 1;
      if (prev >= 0 && source[prev] === ")") {
        let depth = 0;
        let open = -1;
        for (let k = prev; k >= 0; k -= 1) {
          if (source[k] === ")") depth += 1;
          else if (source[k] === "(") {
            depth -= 1;
            if (depth === 0) {
              open = k;
              break;
            }
          }
        }
        if (open >= 0 && sourceParameterListBindsName(source.slice(open + 1, prev), name)) {
          return true;
        }
      } else if (prev >= 0 && isIdentPart(charBeforeCodePoint(source, prev))) {
        const s = identifierStartEndingAt(source, prev);
        if (source.slice(s, prev + 1) === name) return true;
      }
      i += 2;
      continue;
    }
    i += 1;
  }
  return false;
};

const sourceMethodOrCatchParametersBindName = (source: string, name: string): boolean => {
  const excludedWords = new Set(["if", "while", "for", "with", "switch", "catch", "function"]);
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      i = close < 0 ? source.length : close + 2;
      continue;
    }
    if (ch === "(") {
      const close = findMatchingDelimiter(source, i, "(", ")");
      if (close < 0) {
        i += 1;
        continue;
      }
      let p = i - 1;
      while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
      let word = "";
      let isMethodSyntax = false;
      if (p >= 0 && source[p] === "]") {
        isMethodSyntax = true;
      } else if (p >= 0 && (source[p] === '"' || source[p] === "'" || source[p] === "`")) {
        isMethodSyntax = true;
      } else {
        if (p >= 0 && source[p] === ">") {
          let depth = 0;
          let k = p;
          while (k >= 0) {
            if (source[k] === ">" && source[k - 1] !== "=") depth += 1;
            else if (source[k] === "<") {
              depth -= 1;
              if (depth === 0) {
                k -= 1;
                break;
              }
            }
            k -= 1;
          }
          if (depth === 0) {
            p = k;
            while (p >= 0 && /\s/u.test(source[p]!)) p -= 1;
          }
        }
        if (p >= 0 && isIdentPart(charBeforeCodePoint(source, p))) {
          const w = identifierStartEndingAt(source, p);
          word = source.slice(w, p + 1);
        }
      }
      if (word === "catch") {
        if (sourceParameterListBindsName(source.slice(i + 1, close), name)) return true;
        i += 1;
        continue;
      }
      if (isMethodSyntax || (word.length > 0 && !excludedWords.has(word))) {
        const after = skipJsTriviaAt(source, close + 1);
        let isMethod = source[after] === "{";
        if (!isMethod && source[after] === ":") {
          const rest = source.slice(after + 1);
          const stop = rest.search(/[;=]/u);
          const brace = rest.indexOf("{");
          if (brace >= 0 && (stop < 0 || brace < stop)) isMethod = true;
        }
        if (isMethod && sourceParameterListBindsName(source.slice(i + 1, close), name)) {
          return true;
        }
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return false;
};

const sourceMutatesGlobalObjectReference = (source: string): boolean => {
  const globalObject = `${GLOBAL_REFERENCE_PATTERN}\\s*(?:\\.\\s*Object|\\[\\s*${quotedPropertyPattern("Object")}\\s*\\])`;
  const objectTarget = `(?:Object|${globalObject}|${GLOBAL_REFERENCE_PATTERN})`;
  const bareGlobalAssignment = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${GLOBAL_REFERENCE_PATTERN}\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
    "u",
  );
  const assignment = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${globalObject}\\s*(?:\\.\\s*[\\p{ID_Start}_$][\\p{ID_Continue}$\\u200C\\u200D]*|\\[[^\\]\\n]+\\])\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
    "u",
  );
  const directAssignment = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${globalObject}\\s*${GLOBAL_ASSIGNMENT_PATTERN}`,
    "u",
  );
  const mutatingCall = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])${globalObject}\\s*(?:\\.\\s*(?:assign|definePropert(?:y|ies)|setPrototypeOf)\\s*\\(|\\[\\s*(?:"[^"]*"|'[^']*'|\\u0060[^\\u0060]*\\u0060|[^\\]\\n]+)\\s*\\]\\s*\\()`,
    "u",
  );
  const objectAssignTarget = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])Object\\s*(?:\\.\\s*assign|\\[\\s*(?:"assign"|'assign'|\\u0060assign\\u0060)\\s*\\])\\s*\\(\\s*${objectTarget}(?![\\p{ID_Continue}$\\u200C\\u200D.])`,
    "u",
  );
  const reflectTarget = new RegExp(
    `(?<![.\\p{ID_Continue}$\\u200C\\u200D])Reflect\\s*(?:\\.\\s*(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)|\\[\\s*(?:"(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)"|'(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)'|\\u0060(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)\\u0060)\\s*\\])\\s*\\(\\s*${objectTarget}(?![\\p{ID_Continue}$\\u200C\\u200D.])`,
    "u",
  );
  return (
    bareGlobalAssignment.test(source) ||
    assignment.test(source) ||
    directAssignment.test(source) ||
    mutatingCall.test(source) ||
    objectAssignTarget.test(source) ||
    reflectTarget.test(source)
  );
};

const sourceHasUnsafeGlobalReference = (source: string): boolean => {
  for (const occurrence of collectSourceIdentifiers(source)) {
    if (
      previousSourceChar(source, occurrence.index) !== "." &&
      (occurrence.value === "globalThis" ||
        occurrence.value === "window" ||
        occurrence.value === "global" ||
        occurrence.value === "Reflect")
    ) {
      return true;
    }
    if (occurrence.value !== "Object") continue;
    if (previousSourceChar(source, occurrence.index) === ".") continue;
    const nextIdx = skipSourceWhitespace(source, occurrence.end);
    const nextChar = source[nextIdx] ?? "";
    if (nextChar === ".") {
      const member = readSourceWordAt(source, skipSourceWhitespace(source, nextIdx + 1));
      if (
        member === null ||
        ["assign", "defineProperty", "defineProperties", "setPrototypeOf"].includes(member.word)
      ) {
        return true;
      }
      continue;
    }
    if (nextChar === "[") {
      const close = findMatchingDelimiter(source, nextIdx, "[", "]");
      if (close < 0) return true;
      const key = staticPropertyKeyName(source.slice(nextIdx + 1, close));
      if (
        key === null ||
        ["assign", "defineProperty", "defineProperties", "setPrototypeOf"].includes(key)
      ) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
};

const sourceShadowsGlobalObject = (source: string): boolean =>
  sourceHasUnsafeGlobalReference(source) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])import(?![.\p{ID_Continue}$\u200C\u200D])[^;\n]*?(?<![.\p{ID_Continue}$\u200C\u200D])Object(?![.\p{ID_Continue}$\u200C\u200D])/u.test(
    source,
  ) ||
  sourceDestructuresBinding(source, "Object") ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Object\s*\.\s*(?:keys|values|entries|assign|definePropert(?:y|ies)|setPrototypeOf)\s*(?:\|\|=|&&=|\?\?=|=(?!=))/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])(?:globalThis|window|global)\s*\.\s*Object\s*=(?!=)/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])(?:globalThis|window|global)\s*\[\s*(?:"Object"|'Object'|`Object`)\s*\]\s*=(?!=)/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Object\s*=(?!=)/u.test(source) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Object\s*\[\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\]\n]+)\s*\]\s*(?:\|\|=|&&=|\?\?=|=(?!=))/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Object\s*\.\s*assign\s*\(\s*(?:globalThis\s*\.\s*)?Object(?![\p{ID_Continue}$\u200C\u200D.])/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Object\s*\.\s*(?:definePropert(?:y|ies)|setPrototypeOf)\s*\(/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Object\s*\[\s*(?:"(?:keys|values|entries|assign|definePropert(?:y|ies)|setPrototypeOf)"|'(?:keys|values|entries|assign|definePropert(?:y|ies)|setPrototypeOf)'|`(?:keys|values|entries|assign|definePropert(?:y|ies)|setPrototypeOf)`)\s*\]\s*\(/u.test(
    source,
  ) ||
  /(?<![.\p{ID_Continue}$\u200C\u200D])Reflect\s*\.\s*(?:set|definePropert(?:y|ies)|deleteProperty|setPrototypeOf)\s*\(\s*(?:globalThis\s*\.\s*)?Object(?![\p{ID_Continue}$\u200C\u200D.])/u.test(
    source,
  ) ||
  sourceAssignmentDestructuresBinding(source, "Object") ||
  sourceMutatesGlobalObjectAlias(source) ||
  sourceMutatesGlobalObjectReference(source) ||
  sourceMethodOrCatchParametersBindName(source, "Object") ||
  sourceFunctionParametersBindName(source, "Object");

const isSafeObjectInspectCall = (
  source: string,
  occurrence: SourceIdentifierOccurrence,
): boolean => {
  if (sourceShadowsGlobalObject(source)) return false;
  const before = source.slice(0, occurrence.index);
  const after = source.slice(occurrence.end, occurrence.end + 8);
  return (
    /(?<![.\p{ID_Continue}$\u200C\u200D])Object\.(?:keys|values|entries)\(\s*$/u.test(before) &&
    /^\s*\)/u.test(after)
  );
};
const resolveBindingInitializer = (source: string, name: string, context: string): string => {
  if (sourceHasDecoyDeclarationInLiteral(source, name)) throw failConfig(context);
  const occurrences = collectSourceIdentifiers(source);
  const declarations: Array<{
    readonly occurrence: SourceIdentifierOccurrence;
    readonly keyword: string;
  }> = [];
  let useCount = 0;
  for (const occurrence of occurrences) {
    if (occurrence.value !== name) continue;
    const previousChar = previousSourceChar(source, occurrence.index);
    let beforeIdx = occurrence.index - 1;
    while (beforeIdx >= 0 && /\s/u.test(source[beforeIdx]!)) beforeIdx -= 1;
    const isSpread = beforeIdx >= 2 && source.slice(beforeIdx - 2, beforeIdx + 1) === "...";
    if (previousChar === "." && !isSpread) continue;
    const previousWord = previousSourceWord(source, occurrence.index);
    if (previousWord === "const" || previousWord === "let" || previousWord === "var") {
      declarations.push({ occurrence, keyword: previousWord });
      continue;
    }
    const nextIdx = skipSourceWhitespace(source, occurrence.end);
    const nextAfterOptional =
      source[nextIdx] === "?" ? skipSourceWhitespace(source, nextIdx + 1) : nextIdx;
    if (
      source[nextAfterOptional] === ":" &&
      (previousChar === "{" ||
        previousChar === "," ||
        previousChar === ";" ||
        ["readonly", "public", "private", "protected", "static", "override", "accessor"].includes(
          previousWord,
        ))
    ) {
      continue;
    }
    if (previousWord === "typeof" || previousWord === "keyof") {
      const afterChar = source[nextIdx] ?? "";
      let isReadOnlyTypeQuery = false;
      if (afterChar === "[") {
        const closeBracket = findMatchingDelimiter(source, nextIdx, "[", "]");
        if (closeBracket > 0) {
          const afterBracket = skipSourceWhitespace(source, closeBracket + 1);
          const afterBracketChar = source[afterBracket] ?? "";
          if (
            ![".", "[", "(", "`"].includes(afterBracketChar) &&
            !matchesAssignmentOperator(source, afterBracket)
          ) {
            isReadOnlyTypeQuery = true;
          }
        }
      } else if (
        ![".", "[", "(", "`"].includes(afterChar) &&
        !matchesAssignmentOperator(source, nextIdx)
      ) {
        isReadOnlyTypeQuery = true;
      }
      if (isReadOnlyTypeQuery) continue;
    }
    if (isSafeObjectInspectCall(source, occurrence)) continue;
    useCount += 1;
    if (useCount > 1 || isUnsafeBindingUse(source, occurrence)) {
      throw failConfig(context);
    }
  }
  if (declarations.length !== 1) throw failConfig(context);
  const declaration = declarations[0]!;
  if (declaration.keyword !== "const") throw failConfig(context);
  if (!isTopLevelSourceOffset(source, declaration.occurrence.index)) throw failConfig(context);
  return extractBindingInitializer(source, declaration.occurrence, context);
};

function failConfig(context: string): never {
  throw new Error(
    `check:code-quality:changed: unable to statically resolve ${context} from vite.config.ts; refusing to fail open.`,
  );
}

const splitConfigArrayItems = (expr: string, closeIdx: number): Array<string> | null => {
  const items: Array<string> = [];
  let start = 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = 1; i < closeIdx; i += 1) {
    const c = expr[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuotedAt(expr, i) - 1;
      continue;
    }
    if (c === "/" && expr[i + 1] === "/") {
      i += 1;
      while (i + 1 < expr.length && !isLineTerminator(expr[i + 1]!)) i += 1;
      continue;
    }
    if (c === "/" && expr[i + 1] === "*") {
      i += 1;
      while (i + 1 < expr.length && !(expr[i + 1] === "*" && expr[i + 2] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (c === "/") {
      const regexEnd = trySkipRegexLiteral(expr, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (c === "(") parenDepth += 1;
    else if (c === ")") parenDepth -= 1;
    else if (c === "[") bracketDepth += 1;
    else if (c === "]") bracketDepth -= 1;
    else if (c === "{") braceDepth += 1;
    else if (c === "}") braceDepth -= 1;
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && c === ",") {
      items.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = expr.slice(start, closeIdx).trim();
  if (tail.length > 0) items.push(tail);
  if (items.some((item) => item.length === 0)) return null;
  return items;
};

const resolveStaticString = (
  raw: string,
  source: string,
  context: string,
  seen: Set<string>,
): string | null => {
  let expr = stripConfigExpression(raw);
  if (expr.length === 0) return null;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(expr)) {
    if (seen.has(expr)) return null;
    const init = resolveBindingInitializer(source, expr, context);
    const nextSeen = new Set(seen);
    nextSeen.add(expr);
    return resolveStaticString(init, source, context, nextSeen);
  }
  return parseStaticStringLiteral(expr);
};

const splitTopLevelExpressions = (
  text: string,
  start: number,
  endIdx: number,
): Array<string> | null => {
  const items: Array<string> = [];
  let itemStart = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let i = start; i < endIdx; i += 1) {
    const c = text[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuotedAt(text, i) - 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      i += 1;
      while (i + 1 < endIdx && !isLineTerminator(text[i + 1]!)) i += 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 1;
      while (i + 1 < endIdx && !(text[i + 1] === "*" && text[i + 2] === "/")) i += 1;
      i += 1;
      continue;
    }
    if (c === "/") {
      const regexEnd = trySkipRegexLiteral(text, i);
      if (regexEnd > 0 && regexEnd <= endIdx) {
        i = regexEnd - 1;
        continue;
      }
    }
    if (c === "(") parenDepth += 1;
    else if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (c === "[") bracketDepth += 1;
    else if (c === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (c === "{") braceDepth += 1;
    else if (c === "}") braceDepth = Math.max(0, braceDepth - 1);
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && c === ",") {
      items.push(text.slice(itemStart, i).trim());
      itemStart = i + 1;
    }
  }
  const tail = text.slice(itemStart, endIdx).trim();
  if (tail.length > 0) items.push(tail);
  if (items.some((item) => item.length === 0)) return null;
  return items;
};

const resolveStaticStringArray = (
  raw: string,
  source: string,
  context: string,
  seen: Set<string>,
): Array<string> | null => {
  const expr = stripConfigExpression(raw);
  if (expr.length === 0) return null;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(expr)) {
    if (seen.has(expr)) return null;
    const init = resolveBindingInitializer(source, expr, context);
    const nextSeen = new Set(seen);
    nextSeen.add(expr);
    return resolveStaticStringArray(init, source, context, nextSeen);
  }
  if (!expr.startsWith("[")) return null;
  const baseClose = findMatchingDelimiter(expr, 0, "[", "]");
  if (baseClose < 0) return null;
  const items = splitConfigArrayItems(expr, baseClose);
  if (items === null) return null;
  const out: Array<string> = [];
  for (const item of items) {
    if (item.startsWith("...")) {
      const spread = resolveStaticStringArray(item.slice(3).trim(), source, context, seen);
      if (spread === null) return null;
      out.push(...spread);
    } else {
      const value = resolveStaticString(item, source, context, seen);
      if (value === null) return null;
      out.push(value);
    }
  }
  let suffix = expr.slice(baseClose + 1).trim();
  while (suffix.length > 0) {
    const match = /^\.concat\s*\(/u.exec(suffix);
    if (!match) return null;
    const openParen = suffix.indexOf("(");
    const closeParen = findMatchingDelimiter(suffix, openParen, "(", ")");
    if (closeParen < 0) return null;
    const args = splitTopLevelExpressions(suffix, openParen + 1, closeParen);
    if (args === null) return null;
    for (const arg of args) {
      const argExpr = stripConfigExpression(arg);
      if (argExpr.length === 0 || argExpr.startsWith("...")) return null;
      const argArray = resolveStaticStringArray(argExpr, source, context, seen);
      if (argArray !== null) {
        out.push(...argArray);
        continue;
      }
      const argString = resolveStaticString(argExpr, source, context, seen);
      if (argString === null) return null;
      out.push(argString);
    }
    suffix = suffix.slice(closeParen + 1).trim();
  }
  return out;
};
const extractJsPluginMetaName = (sourceText: string): string | null => {
  const names = new Set<string>();
  let i = 0;
  while (i < sourceText.length) {
    const ch = sourceText[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(sourceText, i);
      continue;
    }
    if (ch === "/" && sourceText[i + 1] === "/") {
      i += 2;
      while (i < sourceText.length && !isLineTerminator(sourceText[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && sourceText[i + 1] === "*") {
      i += 2;
      while (i < sourceText.length && !(sourceText[i] === "*" && sourceText[i + 1] === "/")) {
        i += 1;
      }
      i = Math.min(sourceText.length, i + 2);
      continue;
    }
    if (ch === "/") {
      const regexEnd = trySkipRegexLiteral(sourceText, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (isIdentStart(charAtCodePoint(sourceText, i))) {
      const start = i;
      i += charAtCodePoint(sourceText, i).length;
      while (i < sourceText.length) {
        const cp = charAtCodePoint(sourceText, i);
        if (!isIdentPart(cp)) break;
        i += cp.length;
      }
      const word = sourceText.slice(start, i);
      if (word === "meta") {
        let p = skipWsAndComments(sourceText, i);
        if (sourceText[p] === ":") {
          p = skipWsAndComments(sourceText, p + 1);
          if (sourceText[p] === "{") {
            const close = findMatchingDelimiter(sourceText, p, "{", "}");
            if (close >= 0) {
              const scan = parseConfigObjectLiteral(sourceText.slice(p, close + 1));
              if (scan === null) return null;
              const seenKeys = new Set<string>();
              let nameValue: string | null = null;
              for (const entry of scan.entries) {
                if (entry.kind !== "property" || entry.key === null) return null;
                if (seenKeys.has(entry.key)) return null;
                seenKeys.add(entry.key);
                if (entry.key === "name") {
                  const parsed = parseStaticStringLiteral(entry.value);
                  if (parsed === null || parsed.length === 0) return null;
                  nameValue = parsed;
                }
              }
              if (nameValue === null) return null;
              names.add(nameValue);
              i = close + 1;
              continue;
            }
          }
        }
      }
      continue;
    }
    i += 1;
  }
  if (names.size !== 1) return null;
  return [...names][0] ?? null;
};

const resolveJsPluginName = (root: string, specifier: string): string | null => {
  if (specifier.length === 0) return null;
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    const abs = NodePath.resolve(root, specifier);
    if (!NodeFS.existsSync(abs)) return null;
    try {
      const text = stripJsCommentsPreservingStrings(NodeFS.readFileSync(abs, "utf8"));
      return extractJsPluginMetaName(text);
    } catch {
      return null;
    }
  }
  if (specifier.startsWith("@")) {
    const scoped = /^@([^/]+)\//u.exec(specifier);
    return scoped?.[1] ?? null;
  }
  const stripped = specifier.replace(/^eslint-plugin-/u, "").replace(/^oxlint-plugin-/u, "");
  return stripped.length > 0 ? stripped : null;
};

const extractExportDefaultExpression = (cleaned: string): string => {
  const identifiers = collectSourceIdentifiers(cleaned).filter(
    (occurrence) =>
      occurrence.value === "export" && isTopLevelSourceOffset(cleaned, occurrence.index),
  );
  const matches: Array<number> = [];
  for (const occurrence of identifiers) {
    const after = skipWsAndComments(cleaned, occurrence.end);
    if (!cleaned.startsWith("default", after)) continue;
    const afterDefault = after + 7;
    if (afterDefault < cleaned.length && isIdentPart(charAtCodePoint(cleaned, afterDefault))) {
      continue;
    }
    matches.push(afterDefault);
  }
  if (matches.length === 0) {
    throw new Error(
      "check:code-quality:changed: failed to locate `export default` config in vite.config.ts; refusing to fail open.",
    );
  }
  if (matches.length > 1) {
    throw new Error(
      "check:code-quality:changed: multiple `export default` config declarations in vite.config.ts; refusing to fail open.",
    );
  }
  const start = skipWsAndComments(cleaned, matches[0]!);
  let i = start;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < cleaned.length) {
    const c = cleaned[i]!;
    if (c === "'" || c === '"' || c === "`") {
      i = skipQuotedAt(cleaned, i);
      continue;
    }
    if (c === "/" && cleaned[i + 1] === "/") {
      i += 2;
      while (i < cleaned.length && !isLineTerminator(cleaned[i]!)) i += 1;
      continue;
    }
    if (c === "/" && cleaned[i + 1] === "*") {
      i += 2;
      while (i < cleaned.length && !(cleaned[i] === "*" && cleaned[i + 1] === "/")) i += 1;
      i = Math.min(cleaned.length, i + 2);
      continue;
    }
    if (c === "/") {
      const regexEnd = trySkipRegexLiteral(cleaned, i);
      if (regexEnd > 0) {
        i = regexEnd;
        continue;
      }
    }
    if (c === "(") parenDepth += 1;
    else if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (c === "[") bracketDepth += 1;
    else if (c === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (c === "{") braceDepth += 1;
    else if (c === "}") braceDepth = Math.max(0, braceDepth - 1);
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (c === ";") break;
      if (isLineTerminator(c)) {
        const nextIdx = skipWsAndComments(cleaned, i + 1);
        if (nextIdx >= cleaned.length) break;
        const nextChar = cleaned[nextIdx]!;
        const nextWord = /^[A-Za-z_$][A-Za-z0-9_$]*/u.exec(cleaned.slice(nextIdx))?.[0] ?? "";
        const continues =
          ".[(`+-*/%&|^?:,=<>".includes(nextChar) ||
          nextWord === "as" ||
          nextWord === "satisfies" ||
          nextWord === "in" ||
          nextWord === "instanceof";
        if (!continues) break;
      }
    }
    i += 1;
  }
  return cleaned.slice(start, i).trim();
};

const parseDefineConfigCall = (expr: string, source: string): { readonly inner: string } | null => {
  let q = 0;
  while (q < expr.length && /\s/u.test(expr[q]!)) q += 1;
  let firstWord = "";
  let lastWord = "";
  let parsedCallee = false;
  let memberCallee = false;
  while (q < expr.length && isIdentStart(charAtCodePoint(expr, q))) {
    const wordStart = q;
    q += charAtCodePoint(expr, q).length;
    while (q < expr.length) {
      const cp = charAtCodePoint(expr, q);
      if (!isIdentPart(cp)) break;
      q += cp.length;
    }
    const word = expr.slice(wordStart, q);
    if (!parsedCallee) firstWord = word;
    lastWord = word;
    parsedCallee = true;
    let after = q;
    while (after < expr.length && /\s/u.test(expr[after]!)) after += 1;
    if (expr[after] === ".") {
      memberCallee = true;
      q = after + 1;
      while (q < expr.length && /\s/u.test(expr[q]!)) q += 1;
      continue;
    }
    break;
  }
  if (!parsedCallee) return null;
  const isKnownCallee =
    (lastWord === "defineConfig" &&
      (memberCallee
        ? isSafeDefineConfigReceiver(source, firstWord)
        : isUnboundOrImportedDefineConfig(source, lastWord))) ||
    (!memberCallee &&
      lastWord !== "defineConfig" &&
      !sourceLocallyDeclaresBinding(source, lastWord) &&
      sourceImportsDefineConfigAlias(source, lastWord));
  if (!isKnownCallee) return null;
  let after = q;
  while (after < expr.length && /\s/u.test(expr[after]!)) after += 1;
  if (expr[after] === "<") {
    let depth = 0;
    let k = after;
    while (k < expr.length) {
      const ch = expr[k]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        k = skipQuotedAt(expr, k);
        continue;
      }
      if (ch === "=" && expr[k + 1] === ">") {
        k += 2;
        continue;
      }
      if (ch === "<") depth += 1;
      else if (ch === ">") {
        depth -= 1;
        if (depth === 0) {
          k += 1;
          break;
        }
      }
      k += 1;
    }
    if (depth !== 0) return null;
    after = k;
  }
  while (after < expr.length && /\s/u.test(expr[after]!)) after += 1;
  if (expr[after] !== "(") return null;
  const closeIdx = findMatchingDelimiter(expr, after, "(", ")");
  if (closeIdx < 0 || expr.slice(closeIdx + 1).trim() !== "") return null;
  const inner = expr.slice(after + 1, closeIdx).trim();
  if (inner.length === 0) return null;
  const args = splitTopLevelExpressions(inner, 0, inner.length);
  if (args === null || args.length !== 1) return null;
  return { inner: args[0]! };
};

const extractConfigBlockReturn = (blockText: string): string | null => {
  const trimmed = blockText.trim();
  if (!trimmed.startsWith("{")) return null;
  const closeIdx = findMatchingDelimiter(trimmed, 0, "{", "}");
  if (closeIdx < 0 || closeIdx !== trimmed.length - 1) return null;
  const inner = trimmed.slice(1, closeIdx);
  let i = 0;
  const skipTrivia = () => {
    while (i < inner.length) {
      const ch = inner[i]!;
      if (/\s/u.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "/" && inner[i + 1] === "/") {
        i += 2;
        while (i < inner.length && !isLineTerminator(inner[i]!)) i += 1;
        continue;
      }
      if (ch === "/" && inner[i + 1] === "*") {
        i += 2;
        while (i < inner.length && !(inner[i] === "*" && inner[i + 1] === "/")) i += 1;
        i = Math.min(inner.length, i + 2);
        continue;
      }
      break;
    }
  };
  skipTrivia();
  while (inner[i] === ";") {
    i += 1;
    skipTrivia();
  }
  if (!inner.startsWith("return", i)) return null;
  const afterReturn = i + 6;
  if (afterReturn < inner.length && isIdentPart(charAtCodePoint(inner, afterReturn))) return null;
  i = afterReturn;
  skipTrivia();
  if (i >= inner.length) return null;
  const exprStart = i;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < inner.length) {
    const ch = inner[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuotedAt(inner, i);
      continue;
    }
    if (ch === "/" && inner[i + 1] === "/") {
      i += 2;
      while (i < inner.length && !isLineTerminator(inner[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && inner[i + 1] === "*") {
      i += 2;
      while (i < inner.length && !(inner[i] === "*" && inner[i + 1] === "/")) i += 1;
      i = Math.min(inner.length, i + 2);
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")") {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
    } else if (ch === "[") bracketDepth += 1;
    else if (ch === "]") {
      if (bracketDepth === 0) return null;
      bracketDepth -= 1;
    } else if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      if (braceDepth === 0) return null;
      braceDepth -= 1;
    }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && ch === ";") break;
    i += 1;
  }
  if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) return null;
  const expr = inner.slice(exprStart, i).trim();
  if (expr.length === 0) return null;
  if (inner[i] === ";") i += 1;
  skipTrivia();
  while (inner[i] === ";") {
    i += 1;
    skipTrivia();
  }
  if (i !== inner.length) return null;
  return expr;
};

const parseConfigWrapperBody = (raw: string): string | null => {
  const body = raw.trim();
  if (body.startsWith("{")) return extractConfigBlockReturn(body);
  return body.length > 0 ? body : null;
};

const parseFunctionConfigWrapper = (expr: string): string | null => {
  let q = 0;
  const skipWs = () => {
    while (q < expr.length && /\s/u.test(expr[q]!)) q += 1;
  };
  skipWs();
  if (expr.startsWith("async", q) && !isIdentPart(charAtCodePoint(expr, q + 5))) {
    q += 5;
    skipWs();
  }
  if (!expr.startsWith("function", q) || isIdentPart(charAtCodePoint(expr, q + 8))) return null;
  q += 8;
  q = skipWsAndComments(expr, q);
  if (expr[q] === "*") return null;
  if (isIdentStart(charAtCodePoint(expr, q))) {
    q += charAtCodePoint(expr, q).length;
    while (q < expr.length) {
      const cp = charAtCodePoint(expr, q);
      if (!isIdentPart(cp)) break;
      q += cp.length;
    }
    q = skipWsAndComments(expr, q);
  }
  if (expr[q] !== "(") return null;
  const closeParen = findMatchingDelimiter(expr, q, "(", ")");
  if (closeParen < 0) return null;
  q = skipWsAndComments(expr, closeParen + 1);
  if (expr[q] === ":") return null;
  if (expr[q] !== "{") return null;
  const closeBody = findMatchingDelimiter(expr, q, "{", "}");
  if (closeBody < 0 || expr.slice(closeBody + 1).trim() !== "") return null;
  return extractConfigBlockReturn(expr.slice(q, closeBody + 1));
};

const parseArrowConfigWrapper = (expr: string): string | null => {
  let q = 0;
  const skipWs = () => {
    while (q < expr.length && /\s/u.test(expr[q]!)) q += 1;
  };
  skipWs();
  if (expr.startsWith("async", q) && !isIdentPart(charAtCodePoint(expr, q + 5))) {
    q += 5;
    skipWs();
  }
  if (expr[q] === "(") {
    const closeIdx = findMatchingDelimiter(expr, q, "(", ")");
    if (closeIdx < 0) return null;
    q = closeIdx + 1;
  } else if (isIdentStart(charAtCodePoint(expr, q))) {
    q += charAtCodePoint(expr, q).length;
    while (q < expr.length) {
      const cp = charAtCodePoint(expr, q);
      if (!isIdentPart(cp)) break;
      q += cp.length;
    }
  } else {
    return null;
  }
  q = skipWsAndComments(expr, q);
  if (expr[q] === ":") {
    q += 1;
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let angleDepth = 0;
    let foundArrow = -1;
    while (q < expr.length) {
      const ch = expr[q]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        q = skipQuotedAt(expr, q);
        continue;
      }
      if (ch === "/" && expr[q + 1] === "/") {
        q += 2;
        while (q < expr.length && !isLineTerminator(expr[q]!)) q += 1;
        continue;
      }
      if (ch === "/" && expr[q + 1] === "*") {
        q += 2;
        while (q < expr.length && !(expr[q] === "*" && expr[q + 1] === "/")) q += 1;
        q = Math.min(expr.length, q + 2);
        continue;
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        if (parenDepth === 0) return null;
        parenDepth -= 1;
      } else if (ch === "[") bracketDepth += 1;
      else if (ch === "]") {
        if (bracketDepth === 0) return null;
        bracketDepth -= 1;
      } else if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        if (braceDepth === 0) return null;
        braceDepth -= 1;
      }
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (ch === "=" && expr[q + 1] === ">") {
          if (angleDepth === 0) {
            foundArrow = q;
            break;
          }
          q += 2;
          continue;
        }
        if (ch === ";") return null;
        if (ch === "<") angleDepth += 1;
        else if (ch === ">" && angleDepth > 0) angleDepth -= 1;
      }
      q += 1;
    }
    if (foundArrow < 0) return null;
    return parseConfigWrapperBody(expr.slice(foundArrow + 2));
  }
  if (expr[q] === "=" && expr[q + 1] === ">") return parseConfigWrapperBody(expr.slice(q + 2));
  return null;
};

const unwrapConfigWrapper = (expr: string, source = ""): string | null => {
  const defineConfigInner = parseDefineConfigCall(expr, source);
  if (defineConfigInner !== null) return defineConfigInner.inner;
  return parseArrowConfigWrapper(expr) ?? parseFunctionConfigWrapper(expr);
};
const resolveObjectExpression = (
  raw: string,
  source: string,
  context: string,
  seen: Set<string>,
  depth = 0,
): string => {
  if (depth > 16) failConfig(context);
  const expr = stripConfigExpression(raw);
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(expr)) {
    if (seen.has(expr)) failConfig(context);
    const init = resolveBindingInitializer(source, expr, context);
    const nextSeen = new Set(seen);
    nextSeen.add(expr);
    return resolveObjectExpression(init, source, context, nextSeen, depth + 1);
  }
  if (!expr.startsWith("{")) failConfig(context);
  const closeIdx = findMatchingDelimiter(expr, 0, "{", "}");
  if (closeIdx < 0 || closeIdx !== expr.length - 1) failConfig(context);
  return expr;
};

const parsePlainConfigObject = (objectText: string): Map<string, string> | null => {
  const scan = parseConfigObjectLiteral(objectText);
  if (scan === null || scan.closeIdx !== objectText.length - 1) return null;
  const props = new Map<string, string>();
  for (const entry of scan.entries) {
    if (entry.kind !== "property" || entry.key === null) return null;
    if (props.has(entry.key)) return null;
    props.set(entry.key, entry.value);
  }
  return props;
};

const collectRulesEntries = (
  raw: string,
  source: string,
  seen: Set<string>,
  out: Map<string, string>,
  context: string,
  depth = 0,
  fromSpread = false,
): void => {
  if (depth > 16) failConfig(context);
  const expr = stripConfigExpression(raw);
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(expr)) {
    if (seen.has(expr)) failConfig(context);
    const init = resolveBindingInitializer(source, expr, context);
    const nextSeen = new Set(seen);
    nextSeen.add(expr);
    collectRulesEntries(init, source, nextSeen, out, context, depth + 1, fromSpread);
    return;
  }
  if (!expr.startsWith("{")) failConfig(context);
  const scan = parseConfigObjectLiteral(expr);
  if (scan === null || scan.closeIdx !== expr.length - 1) failConfig(context);
  for (const entry of scan.entries) {
    if (entry.kind === "spread") {
      collectRulesEntries(entry.value, source, seen, out, context, depth + 1, true);
      continue;
    }
    if (entry.kind !== "property" || entry.key === null) failConfig(context);
    if (fromSpread && entry.key === "n9code/require-suppression-reason") {
      failConfig(`${context} spread`);
    }
    if (out.has(entry.key)) failConfig(`${context}.${entry.key} duplicate`);
    out.set(entry.key, entry.value);
  }
};

const parseSuppressionSeverity = (raw: string, context: string): boolean => {
  let expr = stripConfigExpression(raw);
  if (expr.startsWith("[")) {
    const closeIdx = findMatchingDelimiter(expr, 0, "[", "]");
    if (closeIdx < 0 || expr.slice(closeIdx + 1).trim() !== "") failConfig(context);
    const items = splitConfigArrayItems(expr, closeIdx);
    const first = items?.[0];
    if (first === undefined) failConfig(context);
    expr = stripConfigExpression(first);
  }
  if (/^(?:0|1|2)$/u.test(expr)) return expr !== "0";
  const severity = parseStaticStringLiteral(expr);
  if (severity === "off") return false;
  if (severity === "error" || severity === "warn") return true;
  return failConfig(context);
};

const parseStaticBoolean = (raw: string): boolean | null => {
  const expr = stripConfigExpression(raw);
  if (expr === "true") return true;
  if (expr === "false") return false;
  return null;
};

const isRuleSeverityOff = (raw: string): boolean => {
  let expr = stripConfigExpression(raw);
  if (expr.startsWith("[")) {
    const closeIdx = findMatchingDelimiter(expr, 0, "[", "]");
    if (closeIdx < 0) return false;
    const items = splitConfigArrayItems(expr, closeIdx);
    const first = items?.[0];
    if (first === undefined) return false;
    expr = stripConfigExpression(first);
  }
  return expr === "0" || parseStaticStringLiteral(expr) === "off";
};
const resolveConfigObjectExpression = (
  raw: string,
  source: string,
  seen: Set<string>,
  depth = 0,
): string => {
  if (depth > 16) failConfig("export default config");
  const expr = stripConfigExpression(raw);
  const wrapped = unwrapConfigWrapper(expr, source);
  if (wrapped !== null && wrapped !== expr) {
    return resolveConfigObjectExpression(wrapped, source, seen, depth + 1);
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(expr)) {
    if (seen.has(expr)) failConfig("export default config");
    const init = resolveBindingInitializer(source, expr, "export default config");
    const nextSeen = new Set(seen);
    nextSeen.add(expr);
    return resolveConfigObjectExpression(init, source, nextSeen, depth + 1);
  }
  if (!expr.startsWith("{")) failConfig("export default config");
  const closeIdx = findMatchingDelimiter(expr, 0, "{", "}");
  if (closeIdx < 0 || closeIdx !== expr.length - 1) failConfig("export default config");
  return expr;
};

const FORBIDDEN_CONFIG_IDENTIFIERS = new Set([
  "Function",
  "Reflect",
  "eval",
  "constructor",
  "__proto__",
  "prototype",
  "getOwnPropertyDescriptor",
  "getOwnPropertyDescriptors",
  "getOwnPropertyNames",
  "getOwnPropertySymbols",
  "getPrototypeOf",
  "setPrototypeOf",
]);

const NON_MEMBER_ACCESS_KEYWORDS = new Set([
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "let",
  "new",
  "return",
  "switch",
  "throw",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const TYPE_OPERATOR_KEYWORDS = new Set(["as", "is", "satisfies"]);

const nearestEnclosingOpenerIsBrace = (
  tokens: ReadonlyArray<CodeToken>,
  fromIdx: number,
): boolean => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  for (let k = fromIdx; k >= 0; k -= 1) {
    const tok = tokens[k]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === ")") parenDepth += 1;
    else if (tok.value === "(") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (tok.value === "]") bracketDepth += 1;
    else if (tok.value === "[") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (tok.value === "}") braceDepth += 1;
    else if (tok.value === "{") {
      if (braceDepth === 0) return true;
      braceDepth -= 1;
    } else if (tok.value === "${") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    }
  }
  return false;
};

const isBracketKeyContext = (tokens: ReadonlyArray<CodeToken>, bracketIdx: number): boolean => {
  const before = tokens[bracketIdx - 1];
  if (before === undefined) return false;
  if (
    before.kind === "number" ||
    before.kind === "string" ||
    before.kind === "template" ||
    before.kind === "regex"
  ) {
    return true;
  }
  if (before.kind === "ident") {
    const beforePrev = tokens[bracketIdx - 2];
    const propertyAccess =
      beforePrev?.kind === "punct" && (beforePrev.value === "." || beforePrev.value === "?.");
    if (propertyAccess) return true;
    if (before.value === "of" && before.forOfKeyword === true) return false;
    if (
      TYPE_OPERATOR_KEYWORDS.has(before.value) &&
      beforePrev !== undefined &&
      before.logicalLine === beforePrev.logicalLine &&
      (beforePrev.kind === "number" ||
        beforePrev.kind === "string" ||
        beforePrev.kind === "template" ||
        beforePrev.kind === "regex" ||
        (beforePrev.kind === "punct" &&
          [")", "]", "}", "!", "++", "--"].includes(beforePrev.value)) ||
        (beforePrev.kind === "ident" &&
          !NON_MEMBER_ACCESS_KEYWORDS.has(beforePrev.value) &&
          beforePrev.forOfKeyword !== true))
    ) {
      return false;
    }
    if (NON_MEMBER_ACCESS_KEYWORDS.has(before.value)) return false;
    return true;
  }
  if (before.kind === "punct" && [")", "]", "}", "!", "++", "--", "?."].includes(before.value)) {
    return true;
  }
  if (before.kind === "punct" && (before.value === "{" || before.value === ",")) {
    return nearestEnclosingOpenerIsBrace(tokens, bracketIdx - 1);
  }
  return false;
};

const findMatchingBracketTokenIndex = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
): number => {
  let depth = 0;
  for (let k = openIdx; k < tokens.length; k += 1) {
    const token = tokens[k]!;
    if (token.kind !== "punct") continue;
    if (token.value === "[") depth += 1;
    else if (token.value === "]") {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
};

type TypeAliasTokenLike = { readonly kind: string; readonly value: string };

const TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS = new Set([
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "unique",
  "new",
  "import",
]);

const typeAliasTokenEndsTypeBase = (token: TypeAliasTokenLike | undefined): boolean => {
  if (token === undefined) return false;
  if (token.kind === "ident") return !TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS.has(token.value);
  return (
    token.kind === "number" ||
    token.kind === "string" ||
    token.kind === "template" ||
    (token.kind === "punct" && [")", "]", "}", ">"].includes(token.value))
  );
};

const findMatchingOpenParenIndex = (
  tokens: ReadonlyArray<TypeAliasTokenLike>,
  closeIdx: number,
): number => {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === ")") depth += 1;
    else if (tok.value === "(") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
};

const isTypePredicateSubjectTokenAt = (
  tokens: ReadonlyArray<TypeAliasTokenLike>,
  subjectIdx: number,
): boolean => {
  const subject = tokens[subjectIdx];
  if (subject?.kind !== "ident") return false;
  let k = subjectIdx - 1;
  if (tokens[k]?.kind === "ident" && tokens[k]!.value === "asserts") k -= 1;
  const before = tokens[k];
  if (before === undefined) return false;
  if (before.kind === "punct" && before.value === "=>") {
    const paramEnd = tokens[k - 1];
    if (paramEnd?.kind === "punct" && paramEnd.value === ")") {
      return findMatchingOpenParenIndex(tokens, k - 1) >= 0;
    }
    return paramEnd?.kind === "ident";
  }
  if (before.kind === "punct" && before.value === ":") {
    const beforeColon = tokens[k - 1];
    if (beforeColon?.kind !== "punct" || beforeColon.value !== ")") return false;
    return findMatchingOpenParenIndex(tokens, k - 1) >= 0;
  }
  return false;
};

const isTypePredicateIsTokenAt = (
  tokens: ReadonlyArray<TypeAliasTokenLike>,
  idx: number,
): boolean => isTypePredicateSubjectTokenAt(tokens, idx - 1);

const nextTokenStartsTypePredicateIs = (
  tokens: ReadonlyArray<TypeAliasTokenLike>,
  nextWord: string,
  lastIdx = tokens.length - 1,
): boolean => {
  if (nextWord !== "is") return false;
  const subject = tokens[lastIdx];
  if (subject?.kind !== "ident") return false;
  const asserts = tokens[lastIdx - 1];
  if (!(asserts?.kind === "ident" && asserts.value === "asserts")) return false;
  return isTypePredicateSubjectTokenAt(tokens, lastIdx);
};

const isTypePredicateAssertsTokenAt = (
  tokens: ReadonlyArray<TypeAliasTokenLike>,
  idx: number,
): boolean => {
  const prev = tokens[idx - 1];
  if (prev === undefined) return false;
  if (prev.kind === "punct" && prev.value === "=>") return true;
  if (prev.kind === "punct" && prev.value === ":") {
    const beforeColon = tokens[idx - 2];
    return (
      beforeColon?.kind === "punct" && (beforeColon.value === ")" || beforeColon.value === ">")
    );
  }
  return false;
};

const typeAliasTokenCanEndAt = (
  tokens: ReadonlyArray<TypeAliasTokenLike>,
  idx: number,
  nextWord: string,
): boolean => {
  const token = tokens[idx];
  if (token === undefined) return false;
  if (token.kind === "ident") {
    const prev = tokens[idx - 1];
    if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) return true;
    if (TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS.has(token.value)) return false;
    if (token.value === "abstract") return nextWord !== "new";
    if (token.value === "extends") return !typeAliasTokenEndsTypeBase(tokens[idx - 1]);
    if (token.value === "asserts") return !isTypePredicateAssertsTokenAt(tokens, idx);
    if (token.value === "is") return !isTypePredicateIsTokenAt(tokens, idx);
    return true;
  }
  return (
    token.kind === "number" ||
    token.kind === "string" ||
    token.kind === "template" ||
    (token.kind === "punct" && [")", "]", "}", ">"].includes(token.value))
  );
};

const isTypeAliasSameLineContinuation = (token: TypeAliasTokenLike): boolean => {
  if (token.kind === "punct") {
    return ["|", "&", "?", ":", ".", "=>", "<", "["].includes(token.value);
  }
  return token.kind === "ident" && ["extends", "is", "in"].includes(token.value);
};

const isTypePredicateTypeStartToken = (token: TypeAliasTokenLike | undefined): boolean => {
  if (token === undefined) return false;
  if (
    token.kind === "ident" ||
    token.kind === "number" ||
    token.kind === "string" ||
    token.kind === "template"
  ) {
    return true;
  }
  return (
    token.kind === "punct" && ["[", "{", "-", "(", "<", "|", "&", ".", "${"].includes(token.value)
  );
};

const typePredicateIsFollowedByTypeInText = (source: string, afterIsIdx: number): boolean => {
  const nextIdx = skipJsTriviaAt(source, afterIsIdx);
  if (nextIdx >= source.length) return false;
  const ch = charAtCodePoint(source, nextIdx);
  if (ch === "(") return true;
  if (ch === "-") {
    const afterMinus = skipJsTriviaAt(source, nextIdx + 1);
    if (afterMinus >= source.length) return false;
    if (/[0-9]/u.test(source[afterMinus]!)) return true;
    return source[afterMinus] === "." && /[0-9]/u.test(source[afterMinus + 1] ?? "");
  }
  if (ch === "'" || ch === '"') return true;
  if (ch === "`") {
    const end = skipQuotedAt(source, nextIdx, true);
    return end > nextIdx + 1 && source[end - 1] === "`";
  }
  if (ch === "[" || ch === "{") return nextIdx > afterIsIdx;
  if (ch === "<" || ch === "|" || ch === "&" || ch === ".") return true;
  return isIdentStart(ch) || /[0-9]/u.test(ch);
};

const TYPE_PREDICATE_PREFIX_IDENTS = new Set([
  "keyof",
  "typeof",
  "infer",
  "readonly",
  "unique",
  "extends",
  "is",
  "asserts",
  "in",
  "as",
  "satisfies",
]);

const isTypePredicateParenTypeStart = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
): boolean => {
  const closeIdx = findMatchingCloseToken(tokens, openIdx);
  if (closeIdx < 0) return false;
  if (closeIdx === openIdx + 1) {
    const after = tokens[closeIdx + 1];
    return after?.kind === "punct" && after.value === "=>";
  }
  let depth = 0;
  let hasTopLevelComma = false;
  const segments: Array<{ readonly start: number; readonly end: number }> = [];
  let segmentStart = openIdx + 1;
  for (let i = openIdx + 1; i < closeIdx; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "punct") continue;
    const v = tok.value;
    if (v === "(" || v === "[" || v === "{" || v === "${" || v === "<") depth += 1;
    else if (v === ")" || v === "]" || v === "}" || v === ">") {
      if (depth > 0) depth -= 1;
    } else if (depth === 0 && v === ",") {
      hasTopLevelComma = true;
      segments.push({ start: segmentStart, end: i });
      segmentStart = i + 1;
    }
  }
  if (!hasTopLevelComma) return true;
  const after = tokens[closeIdx + 1];
  if (after?.kind !== "punct" || after.value !== "=>") return false;
  segments.push({ start: segmentStart, end: closeIdx });
  for (const segment of segments) {
    if (segment.start >= segment.end) return false;
    const first = tokens[segment.start]!;
    if (
      first.kind === "punct" &&
      (first.value === "{" || first.value === "[" || first.value === "...")
    ) {
      continue;
    }
    if (first.kind !== "ident") return false;
    const next = tokens[segment.start + 1];
    if (segment.start + 1 < segment.end) {
      if (!(
        next?.kind === "punct" &&
        (next.value === ":" || next.value === "?" || next.value === "=")
      )) {
        return false;
      }
    }
  }
  return true;
};

const isPlausibleTypePredicateContinuationTokens = (
  tokens: ReadonlyArray<CodeToken>,
  isIdx: number,
): boolean => {
  const subjectIdx = isIdx - 1;
  const subject = tokens[subjectIdx];
  if (subject?.kind !== "ident") return false;
  if (!isTypePredicateSubjectTokenAt(tokens, subjectIdx)) return false;
  if (tokens[isIdx]!.logicalLine > subject.logicalLine) {
    const asserts = tokens[subjectIdx - 1];
    if (!(asserts?.kind === "ident" && asserts.value === "asserts")) return false;
  }
  const first = tokens[isIdx + 1];
  if (first === undefined || !isTypePredicateTypeStartToken(first)) return false;
  if (first.kind === "punct" && first.value === "-") {
    const afterMinus = tokens[isIdx + 2];
    const negativeNumber =
      afterMinus?.kind === "number" ||
      (afterMinus?.kind === "punct" &&
        afterMinus.value === "." &&
        tokens[isIdx + 3]?.kind === "number");
    if (!negativeNumber) return false;
  }
  if (first.kind === "punct" && first.value === ".") {
    if (tokens[isIdx + 2]?.kind !== "number") return false;
  }
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  const angleGenericParamsStack: Array<boolean> = [];
  let genericParamsJustClosed = false;
  const templateBraceDepths: Array<number> = [];
  let justClosedTemplateInterpolation = false;
  for (let k = isIdx + 1; k < tokens.length; k += 1) {
    const tok = tokens[k]!;
    const prev = tokens[k - 1]!;
    const templateContinuation =
      justClosedTemplateInterpolation &&
      (tok.kind === "template" || (tok.kind === "punct" && tok.value === "${"));
    justClosedTemplateInterpolation = false;
    const inheritedGenericParams = genericParamsJustClosed;
    genericParamsJustClosed = false;
    if (k > isIdx + 1 && tok.logicalLine > prev.logicalLine && !templateContinuation) {
      const prevCanEnd = typeAliasTokenCanEndAt(
        tokens,
        k - 1,
        tok.kind === "ident" ? tok.value : "",
      );
      const continues =
        !prevCanEnd ||
        isTypeAliasLineContinuation(tok) ||
        nextTokenStartsTypePredicateIs(tokens, tok.kind === "ident" ? tok.value : "", k - 1);
      if (!continues) break;
    }
    if (tok.kind === "punct") {
      const v = tok.value;
      if (v === "?.") return false;
      if (v === "(") {
        if (k === isIdx + 1) {
          if (!isTypePredicateParenTypeStart(tokens, k)) return false;
          paren += 1;
          continue;
        }
        if (
          !(inheritedGenericParams && prev.kind === "punct" && prev.value === ">") &&
          ((prev.kind === "ident" &&
            !["import", "new", "typeof", "keyof", "infer", "asserts"].includes(prev.value)) ||
            (prev.kind === "punct" && ["]", ")", "}", ">"].includes(prev.value)))
        ) {
          return false;
        }
        paren += 1;
        continue;
      }
      if (v === ")") {
        if (paren === 0) return false;
        paren -= 1;
        continue;
      }
      if (v === "[") {
        bracket += 1;
        continue;
      }
      if (v === "]") {
        if (bracket === 0) return false;
        bracket -= 1;
        continue;
      }
      if (v === "${") {
        templateBraceDepths.push(brace);
        brace += 1;
        continue;
      }
      if (v === "{") {
        brace += 1;
        continue;
      }
      if (v === "}") {
        if (brace === 0) return false;
        brace -= 1;
        if (
          templateBraceDepths.length > 0 &&
          templateBraceDepths[templateBraceDepths.length - 1] === brace
        ) {
          templateBraceDepths.pop();
          justClosedTemplateInterpolation = true;
        }
        continue;
      }
      if (v === "<") {
        const eligibleGenericParams =
          k === isIdx + 1 || (prev.kind === "ident" && prev.value === "new");
        angleGenericParamsStack.push(eligibleGenericParams);
        angle += 1;
        continue;
      }
      if (v === ">" && angle > 0) {
        const eligibleGenericParams = angleGenericParamsStack.pop() ?? false;
        angle -= 1;
        if (angle === 0 && eligibleGenericParams) genericParamsJustClosed = true;
        continue;
      }
      if (v === "=>") continue;
      if (v === ";") break;
      if (
        v === "=" ||
        v === "==" ||
        v === "===" ||
        v === "!=" ||
        v === "!==" ||
        v === "+=" ||
        v === "-=" ||
        v === "*=" ||
        v === "/=" ||
        v === "%=" ||
        v === "++" ||
        v === "--" ||
        v === "%" ||
        v === "*" ||
        v === "/" ||
        v === "^" ||
        v === "~" ||
        v === "!" ||
        v === "+"
      ) {
        return false;
      }
    } else if (tok.kind === "regex") {
      return false;
    } else if (tok.kind === "template") {
      if (!templateContinuation && k > isIdx + 1) {
        const allowed =
          (prev.kind === "ident" && TYPE_PREDICATE_PREFIX_IDENTS.has(prev.value)) ||
          (prev.kind === "punct" && ![")", "]", "}", ">"].includes(prev.value));
        if (!allowed) return false;
      }
    } else if (
      tok.kind === "ident" &&
      ["delete", "await", "yield", "return", "throw", "function", "class"].includes(tok.value)
    ) {
      const next = tokens[k + 1];
      if (!next || !["?", ":", "(", "["].includes(next.value)) return false;
    }
  }
  return true;
};

const isTypeAliasLineContinuation = (token: TypeAliasTokenLike): boolean =>
  token.kind === "punct" && ["|", "&", "?", ":", ".", "=>", "="].includes(token.value);

const findMatchingBraceTokenIndex = (tokens: ReadonlyArray<CodeToken>, openIdx: number): number => {
  let depth = 0;
  for (let k = openIdx; k < tokens.length; k += 1) {
    const token = tokens[k]!;
    if (token.kind !== "punct") continue;
    if (token.value === "{" || token.value === "${") depth += 1;
    else if (token.value === "}") {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
};

const findInterfaceBodyBraceTokenIndex = (
  tokens: ReadonlyArray<CodeToken>,
  interfaceIdx: number,
): number => {
  let p = interfaceIdx + 1;
  if (tokens[p]?.kind !== "ident") return -1;
  p += 1;
  if (tokens[p]?.kind === "punct" && tokens[p]!.value === "<") {
    let angleDepth = 1;
    p += 1;
    while (p < tokens.length && angleDepth > 0) {
      const token = tokens[p]!;
      if (token.kind === "punct") {
        if (token.value === "<") angleDepth += 1;
        else if (token.value === ">") angleDepth -= 1;
      }
      p += 1;
    }
    if (angleDepth !== 0) return -1;
  }
  if (tokens[p]?.kind === "ident" && tokens[p]!.value === "extends") {
    p += 1;
    let expectType = true;
    let angleDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (p < tokens.length) {
      const token = tokens[p]!;
      if (token.kind === "punct") {
        if (token.value === "<") {
          angleDepth += 1;
        } else if (token.value === ">" && angleDepth > 0) {
          angleDepth -= 1;
        } else if (token.value === "(") {
          if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectType = false;
          parenDepth += 1;
        } else if (token.value === ")" && parenDepth > 0) {
          parenDepth -= 1;
        } else if (token.value === "[") {
          if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectType = false;
          bracketDepth += 1;
        } else if (token.value === "]" && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
          if (token.value === "{") {
            if (!expectType) return p;
            const close = findMatchingBraceTokenIndex(tokens, p);
            if (close < 0) return -1;
            p = close;
            expectType = false;
          } else if (token.value === "," || token.value === "&" || token.value === "|") {
            expectType = true;
          } else if (token.value === "=>") {
            expectType = false;
          }
        }
      } else if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        expectType = false;
      }
      p += 1;
    }
    return -1;
  }
  return tokens[p]?.kind === "punct" && tokens[p]!.value === "{" ? p : -1;
};

const isMemberAccessDot = (token: CodeToken | undefined): boolean =>
  token?.kind === "punct" && (token.value === "." || token.value === "?.");

const isFunctionParamsHeaderBeforeParen = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
): boolean => {
  let p = openIdx - 1;
  if (p < 0) return false;
  if (tokens[p]?.value === ">") {
    let angleDepth = 1;
    p -= 1;
    while (p >= 0 && angleDepth > 0) {
      if (tokens[p]?.value === ">") angleDepth += 1;
      else if (tokens[p]?.value === "<") angleDepth -= 1;
      p -= 1;
    }
    if (angleDepth !== 0) return false;
  }
  const nameTok = tokens[p];
  if (nameTok?.kind === "ident" && nameTok.value === "function") {
    return !isMemberAccessDot(tokens[p - 1]);
  }
  if (nameTok?.kind === "ident") p -= 1;
  if (tokens[p]?.value === "*") p -= 1;
  return tokens[p]?.kind === "ident" && tokens[p]!.value === "function";
};

const isCallLikeParenBefore = (tokens: ReadonlyArray<CodeToken>, openIdx: number): boolean => {
  if (openIdx <= 0) return false;
  const before = tokens[openIdx - 1];
  if (before === undefined) return false;
  if (before.kind === "ident") {
    const prev = tokens[openIdx - 2];
    if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) return true;
    if (before.value === "function" || before.value === "async") return false;
    if (NON_MEMBER_ACCESS_KEYWORDS.has(before.value)) return false;
    if (prev?.kind === "ident" && prev.value === "function") return false;
    if (
      prev?.kind === "punct" &&
      prev.value === "*" &&
      tokens[openIdx - 3]?.kind === "ident" &&
      tokens[openIdx - 3]!.value === "function"
    ) {
      return false;
    }
    return true;
  }
  if (before.kind === "punct" && before.value === ">") {
    let p = openIdx - 2;
    let angleDepth = 1;
    while (p >= 0 && angleDepth > 0) {
      if (tokens[p]?.value === ">") angleDepth += 1;
      else if (tokens[p]?.value === "<") angleDepth -= 1;
      p -= 1;
    }
    if (angleDepth !== 0) return false;
    const beforeAngle = tokens[p];
    if (beforeAngle?.kind === "ident") {
      if (isMemberAccessDot(tokens[p - 1])) return true;
      if (
        [
          "function",
          "async",
          "return",
          "await",
          "yield",
          "throw",
          "void",
          "typeof",
          "delete",
        ].includes(beforeAngle.value)
      ) {
        return false;
      }
      if (tokens[p - 1]?.kind === "ident" && tokens[p - 1]!.value === "function") return false;
      return true;
    }
    if (
      beforeAngle?.kind === "punct" &&
      (beforeAngle.value === "." || beforeAngle.value === "?.")
    ) {
      return true;
    }
    return false;
  }
  if (before.kind === "punct" && [")", "]", "?.", "!"].includes(before.value)) return true;
  return false;
};

const colonStartsArrowReturnType = (
  tokens: ReadonlyArray<CodeToken>,
  colonIdx: number,
): boolean => {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let sawTypeToken = false;
  for (let i = colonIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "(") {
        paren += 1;
        sawTypeToken = true;
        continue;
      }
      if (tok.value === ")") {
        if (paren === 0) return false;
        paren -= 1;
        continue;
      }
      if (tok.value === "[") {
        bracket += 1;
        sawTypeToken = true;
        continue;
      }
      if (tok.value === "]") {
        if (bracket === 0) return false;
        bracket -= 1;
        continue;
      }
      if (tok.value === "{" || tok.value === "${") {
        brace += 1;
        sawTypeToken = true;
        continue;
      }
      if (tok.value === "}") {
        if (brace === 0) return false;
        brace -= 1;
        continue;
      }
      if (paren !== 0 || bracket !== 0 || brace !== 0) continue;
      if (tok.value === "<") {
        angle += 1;
        sawTypeToken = true;
        continue;
      }
      if (tok.value === ">" && angle > 0) {
        angle -= 1;
        continue;
      }
      if (angle !== 0) continue;
      if (tok.value === "=>") {
        if (!sawTypeToken) return false;
        if (tokens[i - 1]?.kind === "punct" && tokens[i - 1]!.value === ")") {
          sawTypeToken = false;
          continue;
        }
        return true;
      }
      if (tok.value === ";" || tok.value === "," || tok.value === "=") {
        return false;
      }
    } else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      sawTypeToken = true;
    }
  }
  return false;
};

const MEMBER_DECLARATION_PREFIX_KEYWORDS = new Set([
  "public",
  "private",
  "protected",
  "static",
  "readonly",
  "override",
  "abstract",
  "async",
  "get",
  "set",
  "accessor",
  "declare",
]);

const isMemberPropertyNameToken = (
  token: { readonly kind: string; readonly value: string } | undefined,
): boolean =>
  token !== undefined &&
  (token.kind === "ident" ||
    token.kind === "string" ||
    token.kind === "number" ||
    token.kind === "template");

const memberPropertyNameStartIndex = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  nameIdx: number,
): number => {
  const token = tokens[nameIdx];
  if (token === undefined) return -1;
  if (isMemberPropertyNameToken(token)) return nameIdx;
  if (token.kind === "punct" && token.value === "]") {
    const open = findMatchingOpenToken(tokens, nameIdx);
    return open >= 0 && tokens[open]?.kind === "punct" && tokens[open]!.value === "[" ? open : -1;
  }
  return -1;
};

const skipDecoratorBackward = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  endIdx: number,
): number => {
  let p = endIdx;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  while (p >= 0) {
    const tok = tokens[p]!;
    if (tok.kind === "punct") {
      if (tok.value === ")") paren += 1;
      else if (tok.value === "(") {
        if (paren === 0) return -1;
        paren -= 1;
      } else if (tok.value === "]") bracket += 1;
      else if (tok.value === "[") {
        if (bracket === 0) return -1;
        bracket -= 1;
      } else if (tok.value === "}") brace += 1;
      else if (tok.value === "{") {
        if (brace === 0) return -1;
        brace -= 1;
      } else if (paren === 0 && bracket === 0 && brace === 0) {
        if (tok.value === ">") {
          angle += 1;
        } else if (tok.value === "<") {
          if (angle === 0) return -1;
          angle -= 1;
        } else if (angle === 0) {
          if (tok.value === "@") return p;
          if (tok.value !== "." && tok.value !== "?.") return -1;
        }
      }
    }
    p -= 1;
  }
  return -1;
};

const MEMBER_MODIFIER_BOUNDARY_PUNCT = new Set(["{", ";", "}", ","]);

const isMemberModifierContext = (
  tokens: ReadonlyArray<ClassifiableToken>,
  modifierIdx: number,
): boolean => {
  const prevIdx = modifierIdx - 1;
  if (prevIdx < 0) return true;
  const prev = tokens[prevIdx]!;
  if (prev.kind === "punct" && MEMBER_MODIFIER_BOUNDARY_PUNCT.has(prev.value)) return true;
  if (
    prev.kind === "ident" &&
    MEMBER_DECLARATION_PREFIX_KEYWORDS.has(prev.value) &&
    prev.logicalLine === tokens[modifierIdx]?.logicalLine
  ) {
    return isMemberModifierContext(tokens, prevIdx);
  }
  return isMemberDeclarationBoundaryBefore(tokens, prevIdx, modifierIdx);
};

const skipMemberModifiersBackward = (
  tokens: ReadonlyArray<ClassifiableToken>,
  p: number,
): number => {
  let cursor = p;
  while (cursor >= 0) {
    const t = tokens[cursor]!;
    if (
      t.kind === "ident" &&
      MEMBER_DECLARATION_PREFIX_KEYWORDS.has(t.value) &&
      isMemberModifierContext(tokens, cursor)
    ) {
      cursor -= 1;
      continue;
    }
    if (t.kind === "punct" && t.value === "*") {
      cursor -= 1;
      continue;
    }
    const decoratorAt = skipDecoratorBackward(tokens, cursor);
    if (decoratorAt >= 0) {
      cursor = decoratorAt - 1;
      continue;
    }
    break;
  }
  return cursor;
};

const methodNameStartBeforeParen = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  openIdx: number,
): number => {
  let nameIdx = openIdx - 1;
  for (;;) {
    const tok = nameIdx >= 0 ? tokens[nameIdx] : undefined;
    if (tok?.kind === "punct" && tok.value === "?") {
      nameIdx -= 1;
      continue;
    }
    if (tok?.kind === "punct" && tok.value === ">") {
      let angleDepth = 1;
      nameIdx -= 1;
      while (nameIdx >= 0 && angleDepth > 0) {
        if (tokens[nameIdx]?.value === ">") angleDepth += 1;
        else if (tokens[nameIdx]?.value === "<") angleDepth -= 1;
        nameIdx -= 1;
      }
      if (angleDepth !== 0) return -1;
      continue;
    }
    break;
  }
  return memberPropertyNameStartIndex(tokens, nameIdx);
};

const MEMBER_PREVIOUS_LINE_CONTINUATION_KEYWORDS = new Set([
  "extends",
  "keyof",
  "typeof",
  "readonly",
  "infer",
  "new",
  "in",
  "instanceof",
  "return",
  "throw",
  "delete",
  "await",
  "yield",
]);

const MEMBER_CONTEXTUAL_IDENTIFIER_KEYWORDS = new Set([
  "keyof",
  "readonly",
  "infer",
  "await",
  "yield",
]);

const isMemberDeclarationBoundaryBefore = (
  tokens: ReadonlyArray<ClassifiableToken>,
  boundaryIdx: number,
  nameStartIdx: number,
): boolean => {
  const before = boundaryIdx >= 0 ? tokens[boundaryIdx] : undefined;
  if (before === undefined) return false;
  if (before.kind === "punct" && MEMBER_MODIFIER_BOUNDARY_PUNCT.has(before.value)) return true;
  const nameTok = tokens[nameStartIdx];
  if (
    before.logicalLine === undefined ||
    nameTok?.logicalLine === undefined ||
    before.logicalLine >= nameTok.logicalLine
  ) {
    return false;
  }
  if (before.kind === "punct") {
    return [")", "]", ">", "++", "--", "!", "?"].includes(before.value);
  }
  if (before.kind === "ident") return isMemberIdentifierEndingToken(tokens, boundaryIdx);
  return (
    before.kind === "number" ||
    before.kind === "string" ||
    before.kind === "template" ||
    before.kind === "regex"
  );
};

const isMemberNamePositionAt = (tokens: ReadonlyArray<ClassifiableToken>, idx: number): boolean => {
  const prevIdx = idx - 1;
  if (prevIdx < 0) return true;
  const prev = tokens[prevIdx]!;
  if (prev.kind === "punct" && MEMBER_MODIFIER_BOUNDARY_PUNCT.has(prev.value)) return true;
  if (prev.kind === "punct" && prev.value === "@") return true;
  const tok = tokens[idx];
  if (
    prev.logicalLine !== undefined &&
    tok?.logicalLine !== undefined &&
    prev.logicalLine < tok.logicalLine
  ) {
    return isMemberDeclarationBoundaryBefore(tokens, prevIdx, idx);
  }
  if (prev.kind === "ident" && MEMBER_DECLARATION_PREFIX_KEYWORDS.has(prev.value)) {
    return isMemberModifierContext(tokens, prevIdx);
  }
  return skipDecoratorBackward(tokens, prevIdx) >= 0;
};

const isMemberIdentifierEndingToken = (
  tokens: ReadonlyArray<ClassifiableToken>,
  idx: number,
): boolean => {
  const token = tokens[idx];
  if (token?.kind !== "ident") return false;
  if (!MEMBER_PREVIOUS_LINE_CONTINUATION_KEYWORDS.has(token.value)) return true;
  const prev = tokens[idx - 1];
  if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) return true;
  if (isMemberNamePositionAt(tokens, idx)) return true;
  if (!MEMBER_CONTEXTUAL_IDENTIFIER_KEYWORDS.has(token.value)) return false;
  if (token.value === "await" || token.value === "yield") return true;
  return !isMemberTokenInTypeContext(tokens, idx);
};

const isMemberColonInTypeContext = (
  tokens: ReadonlyArray<ClassifiableToken>,
  colonIdx: number,
  depth = 0,
): boolean => {
  if (depth > 16) return false;
  const ternaryQ = findTernaryQuestionForColon(tokens, colonIdx);
  if (ternaryQ >= 0) return hasExtendsBeforeQuestionMark(tokens, ternaryQ);
  if (isCaseLabelColon(tokens, colonIdx) || isLabelColonTokens(tokens, colonIdx)) return false;
  const enclosing = findEnclosingGroupOpen(tokens, colonIdx);
  if (enclosing < 0) return false;
  const openTok = tokens[enclosing];
  if (openTok?.kind !== "punct") return false;
  if (openTok.value === "{") {
    if (openTok.braceKind === "expression") return false;
    if (openTok.braceKind === "functionExpression") return true;
    if (openTok.braceKind === "type") return true;
    if (isInterfaceOrClassBodyBrace(tokens, enclosing)) return true;
    if (openTok.braceKind === "block") return true;
    const beforeBrace = tokens[enclosing - 1];
    if (beforeBrace?.kind === "punct" && beforeBrace.value === ":") {
      return isMemberColonInTypeContext(tokens, enclosing - 1, depth + 1);
    }
    return false;
  }
  return openTok.value === "(" || openTok.value === "[";
};

const isMemberArrowReturnTypeContext = (
  tokens: ReadonlyArray<ClassifiableToken>,
  arrowIdx: number,
  depth = 0,
): boolean => {
  if (depth > 16) return false;
  const closeParenIdx = arrowIdx - 1;
  if (tokens[closeParenIdx]?.kind !== "punct" || tokens[closeParenIdx]!.value !== ")") {
    return false;
  }
  const openParen = findMatchingOpenToken(tokens, closeParenIdx);
  if (openParen < 0) return false;
  let start = openParen;
  if (start > 0 && tokens[start - 1]?.kind === "punct" && tokens[start - 1]!.value === ">") {
    const openAngle = findMatchingOpenToken(tokens, start - 1);
    if (openAngle >= 0) start = openAngle;
  }
  if (start > 0 && tokens[start - 1]?.kind === "ident" && tokens[start - 1]!.value === "new") {
    start -= 1;
    if (
      start > 0 &&
      tokens[start - 1]?.kind === "ident" &&
      tokens[start - 1]!.value === "abstract"
    ) {
      start -= 1;
    }
  }
  return isMemberTokenInTypeContext(tokens, start, depth + 1);
};

const isMemberTokenInTypeContext = (
  tokens: ReadonlyArray<ClassifiableToken>,
  idx: number,
  depth = 0,
): boolean => {
  if (depth > 16 || idx <= 0) return false;
  const prev = tokens[idx - 1]!;
  if (prev.kind === "punct") {
    if (prev.value === ":") return isMemberColonInTypeContext(tokens, idx - 1, depth + 1);
    if (prev.value === "=>") return isMemberArrowReturnTypeContext(tokens, idx - 1, depth + 1);
    if (prev.value === "?") return hasExtendsBeforeQuestionMark(tokens, idx - 1);
    if (prev.value === "|" || prev.value === "&" || prev.value === "," || prev.value === "<") {
      const atomStart = stepBackOverTypeAtom(tokens, idx - 2);
      return (
        atomStart >= 0 &&
        atomStart < idx - 1 &&
        isMemberTokenInTypeContext(tokens, atomStart, depth + 1)
      );
    }
    return false;
  }
  if (prev.kind === "ident") {
    return [
      "extends",
      "is",
      "as",
      "satisfies",
      "keyof",
      "readonly",
      "infer",
      "abstract",
      "asserts",
    ].includes(prev.value);
  }
  return false;
};

const isMethodDeclarationParamsHeader = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
): boolean => {
  const nameStart = methodNameStartBeforeParen(tokens, openIdx);
  if (nameStart < 0) return false;
  const p = skipMemberModifiersBackward(tokens, nameStart - 1);
  if (!isMemberDeclarationBoundaryBefore(tokens, p, nameStart)) return false;
  const enclosing = findEnclosingGroupOpen(tokens, openIdx);
  if (enclosing < 0) return false;
  const enclosingTok = tokens[enclosing];
  if (enclosingTok?.kind !== "punct" || enclosingTok.value !== "{") return false;
  return isInterfaceOrClassBodyBrace(tokens, enclosing);
};

const isParameterListParenToken = (tokens: ReadonlyArray<CodeToken>, openIdx: number): boolean => {
  const before = tokens[openIdx - 1];
  if (before?.kind === "ident" && ["if", "while", "for", "with", "switch"].includes(before.value)) {
    return false;
  }
  const closeIdx = findMatchingCloseToken(tokens, openIdx);
  if (closeIdx < 0) return false;
  const after = tokens[closeIdx + 1];
  if (after?.kind !== "punct") return false;
  if (after.value === ";") {
    return (
      isFunctionParamsHeaderBeforeParen(tokens, openIdx) ||
      isMethodDeclarationParamsHeader(tokens, openIdx)
    );
  }
  if (!["=>", "{", ":"].includes(after.value)) return false;
  if (after.value !== ":") return true;
  const colonIdx = closeIdx + 1;
  if (isCaseLabelColon(tokens, colonIdx) || isLabelColonTokens(tokens, colonIdx)) return false;
  if (findTernaryQuestionForColon(tokens, colonIdx) < 0) return true;
  if (isFunctionParamsHeaderBeforeParen(tokens, openIdx)) return true;
  if (isCallLikeParenBefore(tokens, openIdx)) return false;
  return colonStartsArrowReturnType(tokens, colonIdx);
};

const isForOfBindingPatternOpenToken = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
): boolean => {
  const enclosing = findEnclosingGroupOpen(tokens, openIdx);
  if (enclosing < 0 || tokens[enclosing]?.value !== "(") return false;
  const beforeParen = tokens[enclosing - 1];
  if (beforeParen?.kind === "ident" && beforeParen.value === "for") return true;
  return (
    beforeParen?.kind === "ident" &&
    beforeParen.value === "await" &&
    tokens[enclosing - 2]?.kind === "ident" &&
    tokens[enclosing - 2]!.value === "for"
  );
};

const isDestructuringPatternOpenToken = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
  depth = 0,
): boolean => {
  if (depth > 16) return true;
  const openTok = tokens[openIdx];
  if (openTok?.kind !== "punct" || (openTok.value !== "{" && openTok.value !== "[")) return false;
  const prev = tokens[openIdx - 1];
  if (prev?.kind === "ident" && ["const", "let", "var", "using"].includes(prev.value)) return true;
  if (prev?.kind === "punct" && prev.value === ":") {
    const enclosing = findEnclosingGroupOpen(tokens, openIdx);
    if (enclosing < 0) return false;
    const enclosingTok = tokens[enclosing];
    if (
      enclosingTok?.kind !== "punct" ||
      (enclosingTok.value !== "{" && enclosingTok.value !== "[")
    ) {
      return false;
    }
    return isDestructuringPatternOpenToken(tokens, enclosing, depth + 1);
  }
  const closeIdx = findMatchingCloseToken(tokens, openIdx);
  const after = closeIdx >= 0 ? tokens[closeIdx + 1] : undefined;
  if (
    after?.kind === "ident" &&
    after.value === "of" &&
    isForOfBindingPatternOpenToken(tokens, openIdx)
  ) {
    return true;
  }
  if (after?.kind === "punct" && after.value === "=") return true;
  if (
    prev?.kind === "punct" &&
    (prev.value === "(" || prev.value === "," || prev.value === "...")
  ) {
    const enclosing = findEnclosingGroupOpen(tokens, openIdx);
    if (enclosing >= 0 && tokens[enclosing]?.value === "(") {
      return isParameterListParenToken(tokens, enclosing);
    }
    if (enclosing >= 0 && (tokens[enclosing]?.value === "{" || tokens[enclosing]?.value === "[")) {
      return isDestructuringPatternOpenToken(tokens, enclosing, depth + 1);
    }
    return false;
  }
  if (prev?.kind === "punct" && (prev.value === "[" || prev.value === "{")) {
    return isDestructuringPatternOpenToken(tokens, openIdx - 1, depth + 1);
  }
  return false;
};

const isGenericTypeParamsParenToken = (
  tokens: ReadonlyArray<CodeToken>,
  openParenIdx: number,
): boolean => {
  if (tokens[openParenIdx]?.value !== "(") return false;
  if (tokens[openParenIdx - 1]?.value !== ">") return false;
  const openAngle = findMatchingOpenToken(tokens, openParenIdx - 1);
  if (openAngle < 0) return false;
  const closeParen = findMatchingCloseToken(tokens, openParenIdx);
  if (closeParen < 0) return false;
  const afterParen = tokens[closeParen + 1];
  if (afterParen?.kind !== "punct" || afterParen.value !== "=>") return false;
  const before = tokens[openAngle - 1];
  if (before === undefined) return false;
  if (before.kind === "punct") {
    return ["=", "|", "&", "?", ":", "=>", ",", "("].includes(before.value);
  }
  if (before.kind !== "ident") return false;
  if (before.value === "is") return isTypePredicateIsTokenAt(tokens, openAngle - 1);
  if (before.value === "extends") return typeAliasTokenCanEndAt(tokens, openAngle - 2, "extends");
  return before.value === "new";
};

const collectTypeOnlyTokenIndices = (tokens: ReadonlyArray<CodeToken>): Set<number> => {
  const indices = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== "ident" || (token.value !== "type" && token.value !== "interface")) continue;
    const prev = tokens[i - 1];
    if (prev?.kind === "punct" && (prev.value === "." || prev.value === "?.")) continue;
    if (token.value === "type") {
      let p = i + 1;
      if (tokens[p]?.kind !== "ident") continue;
      p += 1;
      let closedWithEquals = false;
      if (tokens[p]?.kind === "punct" && tokens[p]!.value === "<") {
        let angleDepth = 1;
        p += 1;
        while (p < tokens.length && angleDepth > 0) {
          const cur = tokens[p]!;
          if (cur.kind === "punct" && cur.value === "<") angleDepth += 1;
          else if (cur.kind === "punct" && cur.value === ">") angleDepth -= 1;
          else if (cur.kind === "punct" && cur.value === ">=") {
            angleDepth -= 1;
            if (angleDepth === 0) closedWithEquals = true;
          }
          p += 1;
        }
      }
      if (!closedWithEquals && !(tokens[p]?.kind === "punct" && tokens[p]!.value === "=")) {
        continue;
      }
      const bodyStart = closedWithEquals ? p : p + 1;
      for (let q = i; q < bodyStart; q += 1) indices.add(q);
      let braceDepth = 0;
      let parenDepth = 0;
      let bracketDepth = 0;
      let angleDepth = 0;
      const templateBraceDepths: Array<number> = [];
      let justClosedTemplateInterpolation = false;
      for (let q = bodyStart; q < tokens.length; q += 1) {
        const cur = tokens[q]!;
        const before = tokens[q - 1]!;
        const templateContinuation =
          justClosedTemplateInterpolation &&
          (cur.kind === "template" || (cur.kind === "punct" && cur.value === "${"));
        justClosedTemplateInterpolation = false;
        const atTopLevel =
          braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && angleDepth === 0;
        if (atTopLevel && !templateContinuation) {
          if (cur.kind === "punct" && cur.value === ";") {
            indices.add(q);
            break;
          }
          if (
            cur.kind === "ident" &&
            before.logicalLine < cur.logicalLine &&
            [
              "export",
              "import",
              "const",
              "let",
              "var",
              "function",
              "class",
              "type",
              "interface",
              "enum",
              "declare",
              "abstract",
            ].includes(cur.value)
          ) {
            break;
          }
          if (typeAliasTokenCanEndAt(tokens, q - 1, cur.kind === "ident" ? cur.value : "")) {
            const lineBreak = before.logicalLine < cur.logicalLine;
            const continuation =
              (lineBreak
                ? isTypeAliasLineContinuation(cur) ||
                  (cur.kind === "ident" &&
                    cur.value === "is" &&
                    isPlausibleTypePredicateContinuationTokens(tokens, q))
                : cur.kind === "ident" && cur.value === "is"
                  ? isPlausibleTypePredicateContinuationTokens(tokens, q)
                  : isTypeAliasSameLineContinuation(cur)) ||
              (cur.kind === "punct" &&
                cur.value === "(" &&
                isGenericTypeParamsParenToken(tokens, q));
            if (
              !continuation &&
              !(cur.kind === "punct" && [")", "]", "}", ">"].includes(cur.value))
            ) {
              break;
            }
          }
        }
        if (cur.kind === "punct") {
          if (cur.value === "${") {
            templateBraceDepths.push(braceDepth);
            braceDepth += 1;
          } else if (cur.value === "{") braceDepth += 1;
          else if (cur.value === "}") {
            if (braceDepth === 0) break;
            braceDepth -= 1;
            if (
              templateBraceDepths.length > 0 &&
              templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
            ) {
              templateBraceDepths.pop();
              justClosedTemplateInterpolation = true;
            }
          } else if (cur.value === "(") parenDepth += 1;
          else if (cur.value === ")") {
            if (parenDepth === 0) break;
            parenDepth -= 1;
          } else if (cur.value === "[") bracketDepth += 1;
          else if (cur.value === "]") {
            if (bracketDepth === 0) break;
            bracketDepth -= 1;
          } else if (cur.value === "<") angleDepth += 1;
          else if ((cur.value === ">" || cur.value === ">=") && angleDepth > 0) angleDepth -= 1;
        }
        indices.add(q);
      }
      continue;
    }
    const p = findInterfaceBodyBraceTokenIndex(tokens, i);
    if (p < 0) continue;
    let braceDepth = 0;
    for (let q = i; q < tokens.length; q += 1) {
      indices.add(q);
      const cur = tokens[q]!;
      if (cur.kind !== "punct") continue;
      if (cur.value === "{" || cur.value === "${") braceDepth += 1;
      else if (cur.value === "}") {
        braceDepth -= 1;
        if (braceDepth === 0 && q >= p) break;
      }
    }
  }
  return indices;
};

const sourceHasForbiddenConfigSyntax = (source: string): boolean => {
  const { tokens } = lexJsTsFileCached(source, false);
  const typeOnlyIndices = collectTypeOnlyTokenIndices(tokens);
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const token = tokens[idx]!;
    if (token.kind === "punct" && token.value === "\\") return true;
    if (
      token.kind === "ident" &&
      !typeOnlyIndices.has(idx) &&
      FORBIDDEN_CONFIG_IDENTIFIERS.has(token.value)
    ) {
      return true;
    }
    if (
      (token.kind === "string" || token.kind === "template") &&
      !typeOnlyIndices.has(idx) &&
      tokens[idx + 1]?.kind === "punct" &&
      tokens[idx + 1]!.value === ":" &&
      tokens[idx - 1]?.kind === "punct" &&
      (tokens[idx - 1]!.value === "{" || tokens[idx - 1]!.value === ",")
    ) {
      const enclosingBraceIdx = findEnclosingGroupOpen(tokens, idx);
      if (
        enclosingBraceIdx >= 0 &&
        tokens[enclosingBraceIdx]?.kind === "punct" &&
        tokens[enclosingBraceIdx]!.value === "{" &&
        isDestructuringPatternOpenToken(tokens, enclosingBraceIdx)
      ) {
        const key = parseStaticStringLiteral(token.raw ?? "");
        if (key === null || FORBIDDEN_CONFIG_IDENTIFIERS.has(key)) return true;
      }
    }
    if (token.kind !== "punct" || token.value !== "[") continue;
    if (!isBracketKeyContext(tokens, idx)) continue;
    if (typeOnlyIndices.has(idx)) continue;
    const closeIdx = findMatchingBracketTokenIndex(tokens, idx);
    if (closeIdx < 0) return true;
    if (closeIdx === idx + 1) continue;
    const singleKeyToken = closeIdx === idx + 2 ? tokens[idx + 1]! : undefined;
    const key =
      singleKeyToken !== undefined &&
      (singleKeyToken.kind === "string" || singleKeyToken.kind === "template")
        ? parseStaticStringLiteral(singleKeyToken.raw ?? "")
        : null;
    if (key !== null) {
      if (FORBIDDEN_CONFIG_IDENTIFIERS.has(key)) return true;
      continue;
    }
    return true;
  }
  return false;
};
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

  if (sourceHasForbiddenConfigSyntax(source)) {
    throw new Error(
      "check:code-quality:changed: vite.config.ts contains dynamic, escaped, or builtin-prototype code constructs; refusing to fail open.",
    );
  }
  configSources.push("vite.config.ts");
  const cleaned = stripJsCommentsPreservingStrings(source);
  const exportExpr = extractExportDefaultExpression(cleaned);
  const configObjectText = resolveConfigObjectExpression(exportExpr, cleaned, new Set());
  const configProps = parsePlainConfigObject(configObjectText);
  if (configProps === null) failConfig("export default config");

  const lintExpression = configProps.get("lint");
  if (lintExpression === undefined) {
    throw new Error(
      "check:code-quality:changed: failed to extract `lint: { ... }` block from vite.config.ts; refusing to fail open.",
    );
  }
  const lintObjectText = resolveObjectExpression(lintExpression, cleaned, "lint", new Set());
  const lintProps = parsePlainConfigObject(lintObjectText);
  if (lintProps === null) failConfig("lint");

  const ignoreExpression = lintProps.get("ignorePatterns");
  if (ignoreExpression !== undefined) {
    const resolved = resolveStaticStringArray(
      ignoreExpression,
      cleaned,
      "lint.ignorePatterns",
      new Set(),
    );
    if (resolved === null) failConfig("lint.ignorePatterns");
    for (const pattern of resolved) lintIgnorePatterns.add(pattern);
  }

  const pluginsExpression = lintProps.get("plugins");
  if (pluginsExpression !== undefined) {
    const resolved = resolveStaticStringArray(
      pluginsExpression,
      cleaned,
      "lint.plugins",
      new Set(),
    );
    if (resolved === null) failConfig("lint.plugins");
    for (const plugin of resolved) {
      if (plugin.trim().length === 0) failConfig("lint.plugins");
      activePlugins.add(plugin);
    }
  }

  const jsPluginsExpression = lintProps.get("jsPlugins");
  if (jsPluginsExpression !== undefined) {
    const resolved = resolveStaticStringArray(
      jsPluginsExpression,
      cleaned,
      "lint.jsPlugins",
      new Set(),
    );
    if (resolved === null) failConfig("lint.jsPlugins");
    for (const specifier of resolved) {
      if (specifier.trim().length === 0) failConfig("lint.jsPlugins");
      const resolvedPlugin = resolveJsPluginName(root, specifier);
      if (resolvedPlugin === null) failConfig(`lint.jsPlugins entry '${specifier}'`);
      if (resolvedPlugin) activePlugins.add(resolvedPlugin);
      if (specifier.startsWith(".")) {
        const abs = NodePath.resolve(root, specifier);
        if (NodeFS.existsSync(abs)) {
          configSources.push(normalizeRepoPath(NodePath.relative(root, abs)));
        }
      }
    }
  }

  const rulesExpression = lintProps.get("rules");
  if (rulesExpression !== undefined) {
    const ruleEntries = new Map<string, string>();
    collectRulesEntries(rulesExpression, cleaned, new Set(), ruleEntries, "lint.rules");
    for (const [ruleKey, ruleValue] of ruleEntries) {
      const match = /^([a-z][a-z0-9-]*)\/[a-z0-9-]+$/u.exec(ruleKey);
      if (match?.[1] && !isRuleSeverityOff(ruleValue)) activePlugins.add(match[1]);
      if (ruleKey === "n9code/require-suppression-reason") {
        requireSuppressionReason = parseSuppressionSeverity(
          ruleValue,
          "lint.rules.n9code/require-suppression-reason",
        );
      }
    }
  }

  const optionsExpression = lintProps.get("options");
  if (optionsExpression !== undefined) {
    const optionsText = resolveObjectExpression(
      optionsExpression,
      cleaned,
      "lint.options",
      new Set(),
    );
    const optionsProps = parsePlainConfigObject(optionsText);
    if (optionsProps === null) failConfig("lint.options");
    const typeCheckExpression = optionsProps.get("typeCheck");
    if (typeCheckExpression !== undefined) {
      const parsed = parseStaticBoolean(typeCheckExpression);
      if (parsed === null) failConfig("lint.options.typeCheck");
      if (parsed) typeCheckEnabled = true;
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
 * deterministic file order. Deletions from test files never exempt additions (neither directives
 * nor `explicit-any`) in non-test production files (CC-06).
 */
export function extractExactMovedBlockExemptions(
  fileHunks: ReadonlyMap<string, ReadonlyArray<DiffHunk>>,
): {
  readonly exemptLinesByFile: Map<string, Set<number>>;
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
        }
      } else if (testRemaining > 0) {
        testDeletedBlockCounts.set(key, testRemaining - 1);
        exactMovedBlockCount += 1;
        markExempt(exemptLinesByFile, file, hunk.addedLines);
      } else if (prodRemaining > 0) {
        prodDeletedBlockCounts.set(key, prodRemaining - 1);
        exactMovedBlockCount += 1;
        markExempt(exemptLinesByFile, file, hunk.addedLines);
      }
    }
  }

  return { exemptLinesByFile, exactMovedBlockCount };
}

const DIRECTIVE_LINE_RE =
  /^(?:(?:oxlint|eslint)-(?:disable(?:-(?:next-line|line))?|enable)|@ts-(?:expect-error|ignore|nocheck)|@effect-diagnostics|biome-ignore|oxfmt-ignore)(?![\w-])/u;
const DISABLE_DIRECTIVE_LINE_RE = /^(oxlint|eslint)-disable(?:-(next-line|line))?(?![\w-])(.*)$/u;
const ENABLE_DIRECTIVE_LINE_RE = /^(oxlint|eslint)-enable(?![\w-])(.*)$/u;
const TS_DIRECTIVE_LINE_RE = /^(@ts-(?:expect-error|ignore|nocheck))(?![\w-])(.*)$/u;
const EFFECT_DIRECTIVE_LINE_RE = /^@effect-diagnostics(?![\w-])/u;
const BIOME_DIRECTIVE_LINE_RE = /^biome-ignore(?![\w-])(.*)$/u;
const OXFMT_DIRECTIVE_LINE_RE = /^oxfmt-ignore(?![\w-])(.*)$/u;

const EXPLICIT_ANY_RULE_NAMES = new Set([
  "no-explicit-any",
  "typescript/no-explicit-any",
  "@typescript-eslint/no-explicit-any",
]);

const NON_TYPE_PRECEDING_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "function",
  "class",
  "enum",
  "namespace",
  "module",
  "interface",
  "type",
  "catch",
  "import",
  "export",
  "get",
  "set",
  "case",
  "throw",
  "delete",
  "void",
  "typeof",
  "new",
  "yield",
  "await",
  "return",
  "instanceof",
  "of",
  "if",
  "while",
  "for",
  "with",
  "else",
  "do",
]);

const DECLARATION_OR_MODIFIER_KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "readonly",
  "public",
  "private",
  "protected",
  "static",
  "override",
  "declare",
  "abstract",
  "accessor",
]);

const ALLOWED_AFTER_TYPE_SAME_LINE_IDENTS = new Set([
  "as",
  "satisfies",
  "in",
  "instanceof",
  "extends",
  "implements",
]);

const ANGLE_ABORT_PUNCT = new Set([";", "&&", "||", "??", "==", "===", "!=", "!==", "<=", ">="]);

const isAnglePropertyNameToken = (tokens: ReadonlyArray<ClassifiableToken>, idx: number): boolean =>
  tokens[idx - 1]?.value === "." || tokens[idx - 1]?.value === "?.";

const ANGLE_ABORT_KEYWORDS = new Set([
  "return",
  "let",
  "var",
  "if",
  "while",
  "for",
  "switch",
  "throw",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "class",
  "function",
  "export",
]);

const EXPRESSION_PREFIX_TOKENS = new Set([
  "=",
  "(",
  "[",
  ",",
  "?",
  ":",
  ";",
  "{",
  "&&",
  "||",
  "??",
  "=>",
  "return",
  "throw",
  "yield",
  "await",
  "${",
  "!",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "^",
  "&",
  "|",
  "==",
  "===",
  "!=",
  "!==",
  "<=",
  ">=",
  "of",
  "else",
  "do",
  "case",
  "typeof",
  "void",
  "delete",
  "new",
  "in",
  "instanceof",
  "default",
  ")",
  "}",
  "...",
  ">",
  "<",
]);

const isExpressionEndingToken = (tok: CodeToken): boolean =>
  (tok.kind === "ident" && !NON_TYPE_PRECEDING_KEYWORDS.has(tok.value)) ||
  tok.kind === "number" ||
  tok.kind === "string" ||
  tok.kind === "template" ||
  tok.kind === "regex" ||
  (tok.kind === "punct" &&
    (tok.value === ")" ||
      tok.value === "]" ||
      tok.value === "}" ||
      tok.value === "!" ||
      tok.value === "++" ||
      tok.value === "--"));

const isPostfixBang = (tokens: ReadonlyArray<CodeToken>, bangIdx: number): boolean => {
  const before = tokens[bangIdx - 1];
  return (
    before !== undefined &&
    before.logicalLine === tokens[bangIdx]!.logicalLine &&
    isExpressionEndingToken(before)
  );
};

const isExpressionStartBefore = (tokens: ReadonlyArray<CodeToken>, openIdx: number): boolean => {
  if (tokens[openIdx]?.statementStart === true) return true;
  const before = tokens[openIdx - 1];
  if (before === undefined) return true;
  if (!EXPRESSION_PREFIX_TOKENS.has(before.value)) return false;
  if (
    before.kind === "ident" &&
    (tokens[openIdx - 2]?.value === "." || tokens[openIdx - 2]?.value === "?.")
  ) {
    return false;
  }
  if (before.value === "!") return !isPostfixBang(tokens, openIdx - 1);
  if (before.value === "default") {
    return tokens[openIdx - 2]?.kind === "ident" && tokens[openIdx - 2]?.value === "export";
  }
  if (before.value === ")") return isControlHeaderCloseParen(tokens, openIdx - 1);
  if (before.value === "}") return isStatementEndingCloseBrace(tokens, openIdx - 1);
  return true;
};

interface ExplicitAnyMatch {
  readonly anyLine: number;
  readonly anchorLine: number;
  readonly anyLogicalLine: number;
  readonly anchorLogicalLine: number;
}

const findMatchingOpenToken = (
  tokens: ReadonlyArray<ClassifiableToken>,
  closeIdx: number,
): number => {
  const closeVal = tokens[closeIdx]?.value;
  if (closeVal !== ")" && closeVal !== "]" && closeVal !== "}" && closeVal !== ">") return -1;
  const openVal = closeVal === ")" ? "(" : closeVal === "]" ? "[" : closeVal === "}" ? "{" : "<";
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = closeVal === ">" ? 1 : 0;

  if (closeVal === ")") parenDepth = 1;
  else if (closeVal === "]") bracketDepth = 1;
  else if (closeVal === "}") braceDepth = 1;

  for (let i = closeIdx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === ")") parenDepth += 1;
      else if (tok.value === "(") {
        parenDepth -= 1;
        if (openVal === "(" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return i;
        if (parenDepth < 0) return -1;
      } else if (tok.value === "]") bracketDepth += 1;
      else if (tok.value === "[") {
        bracketDepth -= 1;
        if (openVal === "[" && bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) return i;
        if (bracketDepth < 0) return -1;
      } else if (tok.value === "}") braceDepth += 1;
      else if (tok.value === "{" || tok.value === "${") {
        braceDepth -= 1;
        if (openVal === "{" && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return i;
        if (braceDepth < 0) return -1;
      } else if (openVal === "<" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (tok.value === ">") angleDepth += 1;
        else if (tok.value === "<") {
          angleDepth -= 1;
          if (angleDepth === 0) return i;
        } else if (ANGLE_ABORT_PUNCT.has(tok.value)) {
          return -1;
        }
      }
    } else if (
      openVal === "<" &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.kind === "ident" &&
      ANGLE_ABORT_KEYWORDS.has(tok.value) &&
      !isAnglePropertyNameToken(tokens, i)
    ) {
      return -1;
    }
  }
  return -1;
};

const isControlHeaderCloseParen = (tokens: ReadonlyArray<CodeToken>, closeIdx: number): boolean => {
  const openIdx = findMatchingOpenToken(tokens, closeIdx);
  if (openIdx < 0) return false;
  const callee = tokens[openIdx - 1];
  if (callee?.kind === "ident") {
    return (
      callee.value === "if" ||
      callee.value === "while" ||
      callee.value === "for" ||
      callee.value === "with" ||
      (callee.value === "await" && tokens[openIdx - 2]?.value === "for")
    );
  }
  return false;
};

const isFunctionExpressionBodyBrace = (
  tokens: ReadonlyArray<CodeToken>,
  braceOpenIdx: number,
): boolean => {
  const closeParenIdx = braceOpenIdx - 1;
  if (tokens[closeParenIdx]?.value !== ")") return false;
  const openParenIdx = findMatchingOpenToken(tokens, closeParenIdx);
  if (openParenIdx < 0) return false;
  let fnIdx = openParenIdx - 1;
  if (tokens[fnIdx]?.kind === "ident" && tokens[fnIdx]?.value !== "function") fnIdx -= 1;
  if (tokens[fnIdx]?.value === "*") fnIdx -= 1;
  if (tokens[fnIdx]?.kind !== "ident" || tokens[fnIdx]?.value !== "function") return false;
  const previous = tokens[fnIdx - 1];
  const atLineStart = previous === undefined || previous.logicalLine < tokens[fnIdx]!.logicalLine;
  return !isDeclarationContextAt(tokens, fnIdx - 1, atLineStart);
};

const isStatementEndingCloseBrace = (
  tokens: ReadonlyArray<CodeToken>,
  closeIdx: number,
): boolean => {
  const closeTok = tokens[closeIdx];
  if (closeTok?.braceKind !== undefined) {
    return closeTok.braceKind === "block" || closeTok.braceKind === "type";
  }
  const openIdx = findMatchingOpenToken(tokens, closeIdx);
  if (openIdx < 0) return true;
  const beforeOpen = tokens[openIdx - 1];
  if (beforeOpen === undefined) return true;
  if (beforeOpen.kind === "punct") {
    if (beforeOpen.value === "=>") return true;
    if (beforeOpen.value === ")") return !isFunctionExpressionBodyBrace(tokens, openIdx);
    if (beforeOpen.value === "=" && isTypeAliasBodyBraceTokens(tokens, openIdx - 1)) return true;
    if (
      [
        "=",
        "(",
        "[",
        ",",
        ":",
        "?",
        "&&",
        "||",
        "??",
        "+",
        "-",
        "*",
        "/",
        "%",
        "!",
        "~",
        "...",
        ".",
        "?.",
      ].includes(beforeOpen.value)
    ) {
      return false;
    }
    return true;
  }
  if (beforeOpen.kind === "ident") {
    if (
      [
        "return",
        "throw",
        "yield",
        "await",
        "typeof",
        "void",
        "delete",
        "new",
        "in",
        "instanceof",
        "case",
        "of",
        "default",
      ].includes(beforeOpen.value)
    ) {
      return false;
    }
    if (beforeOpen.value === "class") {
      const previous = tokens[openIdx - 2];
      const atLineStart = previous === undefined || previous.logicalLine < beforeOpen.logicalLine;
      return isDeclarationContextAt(tokens, openIdx - 2, atLineStart);
    }
    if (tokens[openIdx - 2]?.value === "class") {
      const previous = tokens[openIdx - 3];
      const atLineStart =
        previous === undefined || previous.logicalLine < tokens[openIdx - 2]!.logicalLine;
      return isDeclarationContextAt(tokens, openIdx - 3, atLineStart);
    }
    return true;
  }
  return true;
};

const findMatchingCloseToken = (tokens: ReadonlyArray<CodeToken>, openIdx: number): number => {
  const openVal = tokens[openIdx]?.value;
  if (openVal !== "(" && openVal !== "[" && openVal !== "{" && openVal !== "<") return -1;
  let parenDepth = openVal === "(" ? 1 : 0;
  let bracketDepth = openVal === "[" ? 1 : 0;
  let braceDepth = openVal === "{" ? 1 : 0;
  let angleDepth = openVal === "<" ? 1 : 0;

  for (let i = openIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") {
        parenDepth -= 1;
        if (openVal === "(" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) return i;
        if (parenDepth < 0) return -1;
      } else if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") {
        bracketDepth -= 1;
        if (openVal === "[" && bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) return i;
        if (bracketDepth < 0) return -1;
      } else if (tok.value === "{" || tok.value === "${") braceDepth += 1;
      else if (tok.value === "}") {
        braceDepth -= 1;
        if (openVal === "{" && braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) return i;
        if (braceDepth < 0) return -1;
      } else if (openVal === "<" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (tok.value === "<") angleDepth += 1;
        else if (tok.value === ">") {
          angleDepth -= 1;
          if (angleDepth === 0) return i;
        } else if (ANGLE_ABORT_PUNCT.has(tok.value)) {
          return -1;
        }
      }
    } else if (
      openVal === "<" &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.kind === "ident" &&
      ANGLE_ABORT_KEYWORDS.has(tok.value) &&
      !isAnglePropertyNameToken(tokens, i)
    ) {
      return -1;
    }
  }
  return -1;
};

const findEnclosingGroupOpen = (tokens: ReadonlyArray<ClassifiableToken>, idx: number): number => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = idx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === ")") parenDepth += 1;
    else if (tok.value === "(") {
      if (parenDepth === 0) return i;
      parenDepth -= 1;
    } else if (tok.value === "]") bracketDepth += 1;
    else if (tok.value === "[") {
      if (bracketDepth === 0) return i;
      bracketDepth -= 1;
    } else if (tok.value === "}") braceDepth += 1;
    else if (tok.value === "{" || tok.value === "${") {
      if (braceDepth === 0) return i;
      braceDepth -= 1;
    }
  }
  return -1;
};

const findEnclosingAngleOpen = (
  tokens: ReadonlyArray<CodeToken>,
  idx: number,
  isTsx: boolean,
  jsxTagTypeArgAngles?: ReadonlySet<number>,
): number => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;

  for (let i = idx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === ")") parenDepth += 1;
      else if (tok.value === "(") {
        if (parenDepth === 0) return -1;
        parenDepth -= 1;
      } else if (tok.value === "]") bracketDepth += 1;
      else if (tok.value === "[") {
        if (bracketDepth === 0) return -1;
        bracketDepth -= 1;
      } else if (tok.value === "}") braceDepth += 1;
      else if (tok.value === "{" || tok.value === "${") {
        if (braceDepth === 0) return -1;
        braceDepth -= 1;
      } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (tok.value === ">") {
          angleDepth += 1;
        } else if (tok.value === "<") {
          if (angleDepth > 0) {
            angleDepth -= 1;
            continue;
          }
          const closeIdx = findMatchingCloseToken(tokens, i);
          if (closeIdx <= idx) return -1;
          if (isTsx && jsxTagTypeArgAngles?.has(i)) return i;
          const afterClose = tokens[closeIdx + 1];
          const closeTok = tokens[closeIdx]!;
          const beforeOpen = tokens[i - 1];
          const isAssertionContext = !isTsx && isExpressionStartBefore(tokens, i);
          const isGenericArrowAngle =
            isTsx &&
            isExpressionStartBefore(tokens, i) &&
            afterClose?.value === "(" &&
            tokens
              .slice(i + 1, closeIdx)
              .some(
                (candidate) =>
                  candidate.value === "," ||
                  candidate.value === "=" ||
                  (candidate.kind === "ident" && candidate.value === "extends"),
              );
          const isTypeReferenceContext = isAngleOpenerInTypeContext(
            tokens,
            i,
            isTsx,
            0,
            jsxTagTypeArgAngles,
          );
          if (
            isTsx &&
            isExpressionStartBefore(tokens, i) &&
            !isGenericArrowAngle &&
            !isTypeReferenceContext
          ) {
            return -1;
          }
          const afterCloseIsOperand =
            afterClose !== undefined &&
            afterClose.logicalLine === closeTok.logicalLine &&
            !(
              afterClose.kind === "ident" &&
              ALLOWED_AFTER_TYPE_SAME_LINE_IDENTS.has(afterClose.value)
            ) &&
            (afterClose.kind === "ident" ||
              afterClose.kind === "number" ||
              afterClose.kind === "string" ||
              ((afterClose.value === "[" || afterClose.value === "{") && !isTypeReferenceContext) ||
              afterClose.value === "++" ||
              afterClose.value === "--" ||
              afterClose.value === "+" ||
              afterClose.value === "-" ||
              afterClose.value === "~" ||
              afterClose.value === "!");
          if (afterCloseIsOperand && !isAssertionContext) return -1;
          if (isAssertionContext && i === idx - 1) return i;
          if (beforeOpen?.kind === "ident" || afterClose?.value === "(") {
            return i;
          }
          if (
            !isTsx &&
            i === idx - 1 &&
            closeIdx === idx + 1 &&
            isExpressionStartBefore(tokens, i)
          ) {
            return i;
          }
          return -1;
        } else if (ANGLE_ABORT_PUNCT.has(tok.value)) {
          return -1;
        }
      }
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.kind === "ident" &&
      ANGLE_ABORT_KEYWORDS.has(tok.value) &&
      !isAnglePropertyNameToken(tokens, i)
    ) {
      return -1;
    }
  }
  return -1;
};

const hasExtendsBeforeQuestionMark = (
  tokens: ReadonlyArray<ClassifiableToken>,
  qIdx: number,
): boolean => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;

  for (let i = qIdx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === ")") parenDepth += 1;
      else if (tok.value === "(") {
        if (parenDepth === 0) return false;
        parenDepth -= 1;
      } else if (tok.value === "]") bracketDepth += 1;
      else if (tok.value === "[") {
        if (bracketDepth === 0) return false;
        bracketDepth -= 1;
      } else if (tok.value === "}") braceDepth += 1;
      else if (tok.value === "{" || tok.value === "${") {
        if (braceDepth === 0) return false;
        braceDepth -= 1;
      } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        if (tok.value === ">") angleDepth += 1;
        else if (tok.value === "<") {
          if (angleDepth === 0) return false;
          angleDepth -= 1;
        } else if (
          angleDepth === 0 &&
          (tok.value === ";" || tok.value === "=" || tok.value === "," || tok.value === ":")
        ) {
          return false;
        }
      }
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      angleDepth === 0 &&
      tok.kind === "ident" &&
      tok.value === "extends" &&
      tokens[i - 1]?.value !== "." &&
      tokens[i - 1]?.value !== "?." &&
      tokens[i - 1]?.value !== "class" &&
      !(
        tokens[i - 1]?.kind === "ident" &&
        tokens[i - 2]?.kind === "ident" &&
        tokens[i - 2]?.value === "class"
      )
    ) {
      return true;
    }
  }
  return false;
};

const isOptionalMemberQuestionMark = (
  tokens: ReadonlyArray<ClassifiableToken>,
  qIdx: number,
): boolean => {
  const q = tokens[qIdx];
  if (q?.kind !== "punct" || q.value !== "?") return false;
  const next = tokens[qIdx + 1];
  const isOptionalCallOrGeneric =
    next?.kind === "punct" && (next.value === "<" || next.value === "(");
  const isOptionalPropertyMarker =
    next === undefined ||
    (q.logicalLine !== undefined &&
      next.logicalLine !== undefined &&
      next.logicalLine > q.logicalLine) ||
    (next.kind === "punct" && [":", ";", "=", ",", "}"].includes(next.value));
  if (!isOptionalCallOrGeneric && !isOptionalPropertyMarker) return false;
  const nameStart = memberPropertyNameStartIndex(tokens, qIdx - 1);
  if (nameStart < 0) return false;
  const p = skipMemberModifiersBackward(tokens, nameStart - 1);
  if (!isMemberDeclarationBoundaryBefore(tokens, p, nameStart)) return false;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let enclosing = -1;
  for (let i = qIdx - 1; i >= 0; i -= 1) {
    const t = tokens[i]!;
    if (t.kind !== "punct") continue;
    if (t.value === ")") parenDepth += 1;
    else if (t.value === "(") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (t.value === "]") bracketDepth += 1;
    else if (t.value === "[") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (t.value === "}") braceDepth += 1;
    else if (t.value === "{" || t.value === "${") {
      if (braceDepth === 0) {
        enclosing = i;
        break;
      }
      braceDepth -= 1;
    }
  }
  if (enclosing < 0) return false;
  const enclosingTok = tokens[enclosing];
  if (enclosingTok?.kind !== "punct" || enclosingTok.value !== "{") return false;
  return enclosingTok.braceKind === "type" || isInterfaceOrClassBodyBrace(tokens, enclosing);
};

const angleSpanHasUnmatchedTernaryQuestion = (
  tokens: ReadonlyArray<ClassifiableToken>,
  openAngleIdx: number,
  closeAngleIdx: number,
): boolean => {
  let questionDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let angleDepth = 0;
  for (let i = openAngleIdx + 1; i < closeAngleIdx; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "punct") continue;
    const v = tok.value;
    if (v === "(") parenDepth += 1;
    else if (v === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (v === "[") bracketDepth += 1;
    else if (v === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    else if (v === "{" || v === "${") braceDepth += 1;
    else if (v === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (v === "<") angleDepth += 1;
    else if (v === ">" && angleDepth > 0) angleDepth -= 1;
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) {
      if (v === "?") questionDepth += 1;
      else if (v === ":" && questionDepth > 0) questionDepth -= 1;
    }
  }
  return questionDepth > 0;
};

const findTernaryQuestionForColon = (
  tokens: ReadonlyArray<ClassifiableToken>,
  colonIdx: number,
): number => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let nestedColons = 0;

  for (let i = colonIdx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "punct") continue;
    if (tok.value === ")") parenDepth += 1;
    else if (tok.value === "(") {
      if (parenDepth === 0) return -1;
      parenDepth -= 1;
    } else if (tok.value === "]") bracketDepth += 1;
    else if (tok.value === "[") {
      if (bracketDepth === 0) return -1;
      bracketDepth -= 1;
    } else if (tok.value === "}") braceDepth += 1;
    else if (tok.value === "{" || tok.value === "${") {
      if (braceDepth === 0) return -1;
      braceDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (tok.value === ">") {
        const openAngle = findMatchingOpenToken(tokens, i);
        if (openAngle >= 0 && !angleSpanHasUnmatchedTernaryQuestion(tokens, openAngle, i)) {
          i = openAngle;
          continue;
        }
      } else if (tok.value === "<") {
        continue;
      } else if (tok.value === ":") {
        nestedColons += 1;
      } else if (tok.value === "?") {
        if (i === colonIdx - 1) continue;
        if (tokens[i + 1]?.value === ":") continue;
        if (isOptionalMemberQuestionMark(tokens, i)) continue;
        if (nestedColons > 0) {
          nestedColons -= 1;
        } else {
          return i;
        }
      } else if (tok.value === ";" || tok.value === "," || tok.value === "=") {
        return -1;
      }
    }
  }
  return -1;
};
const isCaseLabelColon = (tokens: ReadonlyArray<ClassifiableToken>, colonIdx: number): boolean => {
  if (tokens[colonIdx - 1]?.value === "default") return true;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = colonIdx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === ")") parenDepth += 1;
      else if (tok.value === "(") {
        if (parenDepth === 0) return false;
        parenDepth -= 1;
      } else if (tok.value === "]") bracketDepth += 1;
      else if (tok.value === "[") {
        if (bracketDepth === 0) return false;
        bracketDepth -= 1;
      } else if (tok.value === "}") braceDepth += 1;
      else if (tok.value === "{" || tok.value === "${") {
        if (braceDepth === 0) return false;
        braceDepth -= 1;
      } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && tok.value === ":") {
        if (findTernaryQuestionForColon(tokens, i) >= 0) continue;
        return false;
      } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && tok.value === ";") {
        return false;
      }
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      tok.kind === "ident" &&
      tok.value === "case"
    ) {
      return true;
    }
  }
  return false;
};

const isLabelColonTokens = (
  tokens: ReadonlyArray<ClassifiableToken>,
  colonIdx: number,
): boolean => {
  const label = tokens[colonIdx - 1];
  if (label?.kind !== "ident") return false;
  if (tokens[colonIdx - 2]?.value === "." || tokens[colonIdx - 2]?.value === "?.") return false;
  if (findTernaryQuestionForColon(tokens, colonIdx) >= 0) return false;
  const before = tokens[colonIdx - 2];
  if (before === undefined) return true;
  if (before.kind === "punct") {
    return (
      before.value === ";" ||
      before.value === "{" ||
      before.value === "}" ||
      before.value === ")" ||
      before.value === ":"
    );
  }
  if (before.kind === "ident" && before.value === "else") return true;
  return (
    before.logicalLine !== undefined &&
    label.logicalLine !== undefined &&
    before.logicalLine < label.logicalLine
  );
};

const isImportOrExportClauseBrace = (
  tokens: ReadonlyArray<CodeToken>,
  braceIdx: number,
): boolean => {
  const prev = tokens[braceIdx - 1];
  if (!prev) return false;
  if (prev.kind === "ident" && (prev.value === "import" || prev.value === "export")) return true;
  if (
    prev.kind === "ident" &&
    prev.value === "type" &&
    tokens[braceIdx - 2]?.kind === "ident" &&
    (tokens[braceIdx - 2]?.value === "import" || tokens[braceIdx - 2]?.value === "export")
  ) {
    return true;
  }
  // Handles `import DefaultExport, { foo as any } from "..."`
  if (prev.value === ",") {
    let i = braceIdx - 2;
    while (
      i >= 0 &&
      tokens[i]?.value !== ";" &&
      tokens[i]?.value !== "{" &&
      tokens[i]?.value !== "}"
    ) {
      if (tokens[i]?.kind === "ident" && tokens[i]?.value === "import") return true;
      i -= 1;
    }
  }
  return false;
};

const isInterfaceOrClassBodyBrace = (
  tokens: ReadonlyArray<ClassifiableToken>,
  braceIdx: number,
  allowClass = true,
): boolean => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;

  for (let i = braceIdx - 1; i >= 0; i -= 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct") {
      if (tok.value === ")") parenDepth += 1;
      else if (tok.value === "(") {
        if (parenDepth === 0) return false;
        parenDepth -= 1;
      } else if (tok.value === "]") bracketDepth += 1;
      else if (tok.value === "[") {
        if (bracketDepth === 0) return false;
        bracketDepth -= 1;
      } else if (tok.value === ">") angleDepth += 1;
      else if (tok.value === "<") {
        if (angleDepth === 0) return false;
        angleDepth -= 1;
      } else if (
        parenDepth === 0 &&
        bracketDepth === 0 &&
        angleDepth === 0 &&
        (tok.value === ";" ||
          tok.value === "{" ||
          tok.value === "}" ||
          tok.value === "=" ||
          tok.value === "=>" ||
          tok.value === ":")
      ) {
        return false;
      }
    } else if (parenDepth === 0 && bracketDepth === 0 && angleDepth === 0 && tok.kind === "ident") {
      if (tok.value === "interface") return true;
      if (allowClass && tok.value === "class") return true;
      if (
        tok.value === "function" ||
        tok.value === "if" ||
        tok.value === "for" ||
        tok.value === "while"
      ) {
        return false;
      }
    }
  }
  return false;
};

const stepBackOverTypeAtom = (tokens: ReadonlyArray<ClassifiableToken>, endIdx: number): number => {
  let idx = endIdx;
  while (idx >= 0) {
    const tok = tokens[idx]!;
    if (tok.value === "]" && tokens[idx - 1]?.value === "[") {
      idx -= 2;
      continue;
    }
    if (tok.value === ")" || tok.value === "]" || tok.value === "}" || tok.value === ">") {
      const openIdx = findMatchingOpenToken(tokens, idx);
      if (openIdx < 0) return -1;
      idx = openIdx - 1;
      // Handle generic application (`Record<string, string>`), indexed access (`T[K]`), or function type.
      if (tok.value === ">" && idx >= 0 && tokens[idx]?.kind === "ident") {
        continue;
      }
      if (
        tok.value === "]" &&
        idx >= 0 &&
        (tokens[idx]?.kind === "ident" || tokens[idx]?.value === ")")
      ) {
        continue;
      }
      return openIdx;
    }
    if (
      tok.kind === "ident" ||
      tok.kind === "string" ||
      tok.kind === "number" ||
      tok.kind === "template"
    ) {
      while (idx >= 2 && tokens[idx - 1]?.value === "." && tokens[idx - 2]?.kind === "ident") {
        idx -= 2;
      }
      if (
        idx >= 1 &&
        tokens[idx - 1]?.kind === "ident" &&
        (tokens[idx - 1]?.value === "typeof" ||
          tokens[idx - 1]?.value === "keyof" ||
          tokens[idx - 1]?.value === "readonly" ||
          tokens[idx - 1]?.value === "infer" ||
          tokens[idx - 1]?.value === "unique")
      ) {
        idx -= 1;
      }
      return idx;
    }
    return -1;
  }
  return -1;
};

const findEnclosingTypeAnchor = (
  tokens: ReadonlyArray<CodeToken>,
  pos: number,
  isTsx: boolean,
  depth = 0,
  jsxTagTypeArgAngles?: ReadonlySet<number>,
): number | null => {
  if (depth > 24 || pos <= 0) return null;
  const prev = tokens[pos - 1]!;

  if (prev.kind === "ident") {
    if (tokens[pos - 2]?.value === "." || tokens[pos - 2]?.value === "?.") return null;
    if (prev.value === "as") {
      if (tokens[pos - 2]?.value === "*") return null;
      const group = findEnclosingGroupOpen(tokens, pos - 1);
      if (
        group >= 0 &&
        tokens[group]?.value === "{" &&
        isImportOrExportClauseBrace(tokens, group)
      ) {
        return null;
      }
      return pos - 1;
    }
    if (prev.value === "satisfies" || prev.value === "keyof") {
      return pos - 1;
    }
    if (prev.value === "readonly") {
      return findEnclosingTypeAnchor(tokens, pos - 1, isTsx, depth + 1, jsxTagTypeArgAngles);
    }
    if (prev.value === "is") {
      const subject = tokens[pos - 2];
      if (subject?.kind !== "ident") return null;
      const beforeSubject = tokens[pos - 3];
      if (beforeSubject?.value === ":" || beforeSubject?.value === "=>") return pos - 1;
      if (
        beforeSubject?.kind === "ident" &&
        beforeSubject.value === "asserts" &&
        (tokens[pos - 4]?.value === ":" || tokens[pos - 4]?.value === "=>")
      ) {
        return pos - 1;
      }
      return null;
    }
    if (prev.value === "extends") {
      if (tokens[pos - 3]?.value === "class" || tokens[pos - 2]?.value === "class") return null;
      const subject = tokens[pos - 2];
      if (
        subject === undefined ||
        (subject.kind !== "ident" &&
          subject.value !== ">" &&
          subject.value !== "]" &&
          subject.value !== ")" &&
          subject.value !== "}")
      ) {
        return null;
      }
      return pos - 1;
    }
    if (prev.value === "in") {
      const subject = tokens[pos - 2];
      const openBracketIdx = pos - 3;
      if (subject?.kind === "ident" && tokens[openBracketIdx]?.value === "[") {
        const beforeBracket = tokens[openBracketIdx - 1];
        const bracketStartsMember =
          beforeBracket === undefined ||
          beforeBracket.value === "{" ||
          beforeBracket.value === ";" ||
          beforeBracket.value === "," ||
          beforeBracket.value === "+" ||
          beforeBracket.value === "-" ||
          (beforeBracket.kind === "ident" && beforeBracket.value === "readonly");
        if (!bracketStartsMember) return null;
        const closeBracketIdx = findMatchingCloseToken(tokens, openBracketIdx);
        let afterIdx = closeBracketIdx >= 0 ? closeBracketIdx + 1 : -1;
        while (afterIdx >= 0 && afterIdx < tokens.length) {
          const modifier = tokens[afterIdx];
          if (
            modifier?.value === "+" ||
            modifier?.value === "-" ||
            modifier?.value === "?" ||
            (modifier?.kind === "ident" && modifier.value === "readonly")
          ) {
            afterIdx += 1;
            continue;
          }
          break;
        }
        const afterBracket = afterIdx >= 0 ? tokens[afterIdx] : undefined;
        if (afterBracket?.value === ":") {
          const enclosing = findEnclosingGroupOpen(tokens, openBracketIdx);
          if (enclosing >= 0 && tokens[enclosing]?.value === "{") {
            if (
              isInterfaceOrClassBodyBrace(tokens, enclosing) ||
              findEnclosingTypeAnchor(tokens, enclosing, isTsx, depth + 1, jsxTagTypeArgAngles) !==
                null
            ) {
              return openBracketIdx;
            }
          }
        }
      }
      return null;
    }
    return null;
  }

  if (prev.kind !== "punct") return null;

  if (prev.value === ":") {
    const colonIdx = pos - 1;
    const ternaryQ = findTernaryQuestionForColon(tokens, colonIdx);
    if (ternaryQ >= 0) {
      return hasExtendsBeforeQuestionMark(tokens, ternaryQ) ? colonIdx : null;
    }
    if (isCaseLabelColon(tokens, colonIdx)) return null;

    let lhsIdx = tokens[colonIdx - 1]?.value === "?" ? colonIdx - 2 : colonIdx - 1;
    if (tokens[lhsIdx]?.value === "!") lhsIdx -= 1;
    const lhs = tokens[lhsIdx];
    if (!lhs) return null;
    if (lhs.value === ")" || lhs.value === "}") {
      return colonIdx;
    }
    if (lhs.value === "]") {
      const openBracketIdx = findMatchingOpenToken(tokens, lhsIdx);
      if (openBracketIdx >= 0) {
        const enclosing = findEnclosingGroupOpen(tokens, openBracketIdx);
        if (enclosing >= 0 && tokens[enclosing]?.value === "{") {
          if (
            isInterfaceOrClassBodyBrace(tokens, enclosing) ||
            findEnclosingTypeAnchor(tokens, enclosing, isTsx, depth + 1, jsxTagTypeArgAngles) !==
              null
          ) {
            return openBracketIdx;
          }
        }
        const beforeOpenBracket = tokens[openBracketIdx - 1];
        const isBindingPatternAnnotation =
          (beforeOpenBracket?.kind === "ident" &&
            DECLARATION_OR_MODIFIER_KEYWORDS.has(beforeOpenBracket.value)) ||
          beforeOpenBracket?.value === "..." ||
          (enclosing >= 0 && tokens[enclosing]?.value === "(");
        if (isBindingPatternAnnotation) return colonIdx;
      }
      return null;
    }
    const beforeLhs = tokens[lhsIdx - 1];
    if (beforeLhs?.kind === "ident" && DECLARATION_OR_MODIFIER_KEYWORDS.has(beforeLhs.value)) {
      return colonIdx;
    }
    if (beforeLhs?.value === "...") return colonIdx;

    const enclosing = findEnclosingGroupOpen(tokens, lhsIdx);
    if (enclosing < 0) return null;
    const enclosingVal = tokens[enclosing]?.value;
    if (enclosingVal === "(") return colonIdx;
    if (enclosingVal === "[") {
      return findEnclosingTypeAnchor(tokens, enclosing, isTsx, depth + 1, jsxTagTypeArgAngles) !==
        null
        ? colonIdx
        : null;
    }
    if (enclosingVal === "{") {
      if (isInterfaceOrClassBodyBrace(tokens, enclosing)) return colonIdx;
      return findEnclosingTypeAnchor(tokens, enclosing, isTsx, depth + 1, jsxTagTypeArgAngles) !==
        null
        ? colonIdx
        : null;
    }
    return null;
  }

  if (prev.value === "=") {
    const eqIdx = pos - 1;
    let cursor = eqIdx - 1;
    if (cursor >= 0 && tokens[cursor]?.value === ">") {
      const openAngle = findMatchingOpenToken(tokens, cursor);
      if (openAngle >= 0) cursor = openAngle - 1;
    }
    if (cursor >= 1 && tokens[cursor]?.kind === "ident" && tokens[cursor - 1]?.value === "type") {
      return eqIdx;
    }
    if (findEnclosingAngleOpen(tokens, eqIdx, isTsx, jsxTagTypeArgAngles) >= 0) {
      return eqIdx;
    }
    return null;
  }

  if (prev.value === "=>") {
    const arrowIdx = pos - 1;
    if (tokens[arrowIdx - 1]?.value !== ")") return null;
    const openParen = findMatchingOpenToken(tokens, arrowIdx - 1);
    if (openParen < 0) return null;
    let start = openParen;
    if (start > 0 && tokens[start - 1]?.value === ">") {
      const openAngle = findMatchingOpenToken(tokens, start - 1);
      if (openAngle >= 0) start = openAngle;
    }
    if (start > 0 && tokens[start - 1]?.value === "new") start -= 1;
    if (start > 0 && tokens[start - 1]?.value === "abstract") start -= 1;
    return findEnclosingTypeAnchor(tokens, start, isTsx, depth + 1, jsxTagTypeArgAngles) !== null
      ? arrowIdx
      : null;
  }

  if (prev.value === "|" || prev.value === "&") {
    const opIdx = pos - 1;
    if (findEnclosingTypeAnchor(tokens, opIdx, isTsx, depth + 1, jsxTagTypeArgAngles) !== null) {
      return opIdx;
    }
    const atomStart = stepBackOverTypeAtom(tokens, opIdx - 1);
    if (
      atomStart >= 0 &&
      findEnclosingTypeAnchor(tokens, atomStart, isTsx, depth + 1, jsxTagTypeArgAngles) !== null
    ) {
      return opIdx;
    }
    return null;
  }

  if (prev.value === "<") {
    return findEnclosingAngleOpen(tokens, pos, isTsx, jsxTagTypeArgAngles) === pos - 1
      ? pos - 1
      : null;
  }

  if (prev.value === "${") {
    let cursor = pos - 1;
    while (cursor >= 1 && tokens[cursor - 1]?.value === "}") {
      const open = findMatchingOpenToken(tokens, cursor - 1);
      if (open < 0 || tokens[open]?.value !== "${") break;
      cursor = open;
    }
    return findEnclosingTypeAnchor(tokens, cursor, isTsx, depth + 1, jsxTagTypeArgAngles);
  }

  if (prev.value === ",") {
    const angleOpen = findEnclosingAngleOpen(tokens, pos, isTsx, jsxTagTypeArgAngles);
    const groupOpen = findEnclosingGroupOpen(tokens, pos);
    if (angleOpen > groupOpen) {
      return pos - 1;
    }
    if (groupOpen >= 0 && tokens[groupOpen]?.value === "[") {
      return findEnclosingTypeAnchor(tokens, groupOpen, isTsx, depth + 1, jsxTagTypeArgAngles) !==
        null
        ? groupOpen
        : null;
    }
    return null;
  }

  if (prev.value === "(") {
    const openIdx = pos - 1;
    const callee = tokens[openIdx - 1];
    if (callee?.kind === "ident" && callee.value === "keyof") {
      if (
        findEnclosingTypeAnchor(tokens, openIdx - 1, isTsx, depth + 1, jsxTagTypeArgAngles) === null
      )
        return null;
    } else if (
      callee?.kind === "ident" &&
      (callee.value === "as" || callee.value === "satisfies")
    ) {
      const beforeCallee = tokens[openIdx - 2];
      if (beforeCallee === undefined || !isExpressionEndingToken(beforeCallee)) return null;
    }
    const closeIdx = findMatchingCloseToken(tokens, openIdx);
    const isParenthesizedReturnType =
      tokens[openIdx - 1]?.value === ":" && tokens[openIdx - 2]?.value === ")";
    if (closeIdx >= 0 && tokens[closeIdx + 1]?.value === "=>" && !isParenthesizedReturnType) {
      return null;
    }
    if (
      closeIdx >= 0 &&
      tokens[closeIdx + 1]?.value === "[" &&
      tokens[closeIdx + 2]?.value === "]"
    ) {
      return openIdx;
    }
    const outer = findEnclosingTypeAnchor(tokens, openIdx, isTsx, depth + 1, jsxTagTypeArgAngles);
    return outer !== null ? outer : null;
  }

  if (prev.value === "[") {
    const openIdx = pos - 1;
    const outer = findEnclosingTypeAnchor(tokens, openIdx, isTsx, depth + 1, jsxTagTypeArgAngles);
    if (outer !== null) return outer;
    const atomStart = stepBackOverTypeAtom(tokens, openIdx - 1);
    if (
      atomStart >= 0 &&
      findEnclosingTypeAnchor(tokens, atomStart, isTsx, depth + 1, jsxTagTypeArgAngles) !== null
    ) {
      return openIdx;
    }
    return null;
  }

  if (prev.value === "...") {
    return findEnclosingTypeAnchor(tokens, pos - 1, isTsx, depth + 1, jsxTagTypeArgAngles);
  }

  if (prev.value === "?") {
    return hasExtendsBeforeQuestionMark(tokens, pos - 1) ? pos - 1 : null;
  }

  return null;
};

const isTypeBodyBraceAt = (
  tokens: ReadonlyArray<CodeToken>,
  braceIdx: number,
  isTsx: boolean,
  depth: number,
  jsxTagTypeArgAngles?: ReadonlySet<number>,
): boolean => {
  if (tokens[braceIdx]?.value !== "{") return false;
  if (isInterfaceOrClassBodyBrace(tokens, braceIdx)) return true;
  if (
    braceIdx > 0 &&
    tokens[braceIdx - 1]?.kind === "punct" &&
    tokens[braceIdx - 1]?.value === "=" &&
    isTypeAliasBodyBraceTokens(tokens, braceIdx - 1)
  ) {
    return true;
  }
  return findEnclosingTypeAnchor(tokens, braceIdx, isTsx, depth + 1, jsxTagTypeArgAngles) !== null;
};

const isImportQualifiedGenericHeadBefore = (
  tokens: ReadonlyArray<ClassifiableToken>,
  openIdx: number,
): boolean => {
  let idx = openIdx - 1;
  while (idx >= 0) {
    if (tokens[idx]?.kind !== "ident" || tokens[idx]?.value === "import") return false;
    if (tokens[idx - 1]?.value !== ".") return false;
    const prev = tokens[idx - 2];
    if (prev?.kind === "ident") {
      idx -= 2;
      continue;
    }
    if (prev?.value === ")") {
      const openParen = findMatchingOpenToken(tokens, idx - 2);
      if (
        openParen >= 1 &&
        tokens[openParen - 1]?.kind === "ident" &&
        tokens[openParen - 1]?.value === "import"
      ) {
        return true;
      }
    }
    return false;
  }
  return false;
};

const isAngleOpenerInTypeContext = (
  tokens: ReadonlyArray<CodeToken>,
  openIdx: number,
  isTsx: boolean,
  depth = 0,
  jsxTagTypeArgAngles?: ReadonlySet<number>,
): boolean => {
  if (depth > 16 || openIdx <= 0) return false;
  const prev = tokens[openIdx - 1];
  if (prev === undefined) return false;
  if (prev.value === "{") {
    return isTypeBodyBraceAt(tokens, openIdx - 1, isTsx, depth + 1, jsxTagTypeArgAngles);
  }
  if (prev.value === "<") {
    return isAngleOpenerInTypeContext(tokens, openIdx - 1, isTsx, depth + 1, jsxTagTypeArgAngles);
  }
  if (prev.kind === "ident") {
    if (isImportQualifiedGenericHeadBefore(tokens, openIdx)) return true;
    if (prev.value === "new") {
      const braceIdx = findEnclosingGroupOpen(tokens, openIdx);
      if (
        braceIdx >= 0 &&
        isTypeBodyBraceAt(tokens, braceIdx, isTsx, depth + 1, jsxTagTypeArgAngles)
      ) {
        return true;
      }
    }
    let headIdx = openIdx - 1;
    while (
      headIdx >= 2 &&
      tokens[headIdx - 1]!.value === "." &&
      tokens[headIdx - 2]!.kind === "ident"
    ) {
      headIdx -= 2;
    }
    const beforeHead = tokens[headIdx - 1];
    if (
      beforeHead?.kind === "ident" &&
      (beforeHead.value === "extends" ||
        beforeHead.value === "implements" ||
        beforeHead.value === "typeof")
    ) {
      return true;
    }
    let p = headIdx - 1;
    while (
      p >= 0 &&
      tokens[p]!.kind === "ident" &&
      ["abstract", "declare", "default", "export", "async", "const", "let", "var"].includes(
        tokens[p]!.value,
      )
    ) {
      p -= 1;
    }
    if (
      p >= 0 &&
      tokens[p]!.kind === "ident" &&
      ["class", "interface", "type", "function", "enum", "namespace"].includes(tokens[p]!.value)
    ) {
      return true;
    }
    return findEnclosingTypeAnchor(tokens, headIdx, isTsx, depth + 1, jsxTagTypeArgAngles) !== null;
  }
  if (prev.value === ">" || prev.value === "]" || prev.value === ")") {
    return (
      findEnclosingTypeAnchor(tokens, openIdx - 1, isTsx, depth + 1, jsxTagTypeArgAngles) !== null
    );
  }
  if (prev.value === ";" || prev.value === ",") {
    const braceIdx = findEnclosingGroupOpen(tokens, openIdx);
    if (
      braceIdx >= 0 &&
      isTypeBodyBraceAt(tokens, braceIdx, isTsx, depth + 1, jsxTagTypeArgAngles)
    ) {
      return true;
    }
    return findEnclosingTypeAnchor(tokens, openIdx, isTsx, depth + 1, jsxTagTypeArgAngles) !== null;
  }
  return findEnclosingTypeAnchor(tokens, openIdx, isTsx, depth + 1, jsxTagTypeArgAngles) !== null;
};

const computeTsxJsxIgnoredTokenIndices = (
  tokens: ReadonlyArray<CodeToken>,
  jsxTagTypeArgAngles?: Set<number>,
): ReadonlySet<number> => {
  const ignored = new Set<number>();
  const tagTypeArgAngles = jsxTagTypeArgAngles ?? new Set<number>();

  const scanOpeningTag = (
    openIdx: number,
    processNestedExpressions = false,
  ): { endIdx: number; selfClosing: boolean; typeArgOpens: Array<number> } | null => {
    let angleDepth = 1;
    let braceDepth = 0;
    const typeArgOpens: Array<number> = [];
    const first = tokens[openIdx + 1];
    if (first?.kind === "ident") {
      let k = openIdx + 2;
      while (
        (tokens[k]?.value === "." || tokens[k]?.value === ":" || tokens[k]?.value === "-") &&
        tokens[k + 1]?.kind === "ident"
      ) {
        k += 2;
      }
      if (tokens[k]?.value === "<") typeArgOpens.push(k);
    }
    for (let j = openIdx + 1; j < tokens.length; j += 1) {
      const tok = tokens[j]!;
      if (tok.value === "{") {
        if (processNestedExpressions && braceDepth === 0) {
          j = scanJsxExpression(j) - 1;
          continue;
        }
        braceDepth += 1;
        continue;
      }
      if (tok.value === "${") {
        braceDepth += 1;
        continue;
      }
      if (tok.value === "}" && braceDepth > 0) {
        braceDepth -= 1;
        continue;
      }
      if (braceDepth > 0) continue;
      if (tok.value === "<") {
        angleDepth += 1;
        continue;
      }
      if (tok.value === ">") {
        angleDepth -= 1;
        if (angleDepth === 0) {
          return { endIdx: j, selfClosing: tokens[j - 1]?.value === "/", typeArgOpens };
        }
      }
    }
    return null;
  };

  const looksLikeGenericArrow = (endIdx: number): boolean => {
    const openParenIdx = endIdx + 1;
    if (tokens[openParenIdx]?.value !== "(") return false;
    const closeParenIdx = findMatchingCloseToken(tokens, openParenIdx);
    if (closeParenIdx < 0) return false;
    let k = closeParenIdx + 1;
    if (tokens[k]?.value === "=>") return true;
    const afterSignature = tokens[k];
    if (afterSignature === undefined) return true;
    if (afterSignature.value !== ":") {
      if ([";", ",", "}", "]", ")"].includes(afterSignature.value)) return true;
      if (
        afterSignature.kind === "ident" ||
        ["string", "number", "template"].includes(afterSignature.kind)
      ) {
        return true;
      }
      return ["[", "(", "<", "?", "!", "*"].includes(afterSignature.value);
    }
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let angleDepth = 0;
    for (k += 1; k < tokens.length; k += 1) {
      const tok = tokens[k]!;
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") {
        if (parenDepth === 0) return true;
        parenDepth -= 1;
      } else if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") {
        if (bracketDepth === 0) return true;
        bracketDepth -= 1;
      } else if (tok.value === "{" || tok.value === "${") braceDepth += 1;
      else if (tok.value === "}") {
        if (braceDepth === 0) return true;
        braceDepth -= 1;
      } else if (tok.value === "<") angleDepth += 1;
      else if (tok.value === ">" && angleDepth > 0) angleDepth -= 1;
      if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && angleDepth === 0) {
        if (tok.value === "=>") return true;
        if (tok.value === ";") return true;
      }
    }
    return true;
  };

  const isJsxOpeningAt = (idx: number): boolean => {
    if (tokens[idx]?.value !== "<") return false;
    if (!isExpressionStartBefore(tokens, idx)) return false;
    const nextTok = tokens[idx + 1];
    if (nextTok?.kind === "ident") {
      const scan = scanOpeningTag(idx);
      return scan !== null && !looksLikeGenericArrow(scan.endIdx);
    }
    return nextTok?.value === ">";
  };

  function scanJsxElement(openIdx: number): number {
    const scan = scanOpeningTag(openIdx, true);
    if (scan === null) return openIdx + 1;
    if (tokens[openIdx + 1]?.kind === "ident") ignored.add(openIdx + 1);
    for (const angleIdx of scan.typeArgOpens) tagTypeArgAngles.add(angleIdx);
    if (scan.selfClosing) return scan.endIdx + 1;
    let k = scan.endIdx + 1;
    while (k < tokens.length) {
      const tok = tokens[k]!;
      if (tok.value === "<" && tokens[k + 1]?.value === "/") {
        let endIdx = k;
        while (endIdx < tokens.length) {
          ignored.add(endIdx);
          if (tokens[endIdx]!.value === ">") break;
          endIdx += 1;
        }
        return endIdx + 1;
      }
      if (tok.value === "<") {
        const nextTok = tokens[k + 1];
        if (nextTok?.kind === "ident" || nextTok?.value === ">") {
          k = scanJsxElement(k);
          continue;
        }
      }
      if (tok.value === "{") {
        k = scanJsxExpression(k);
        continue;
      }
      ignored.add(k);
      k += 1;
    }
    return k;
  }

  function scanJsxExpression(openBraceIdx: number): number {
    let k = openBraceIdx + 1;
    let braceDepth = 1;
    while (k < tokens.length && braceDepth > 0) {
      const tok = tokens[k]!;
      if (tok.value === "{" || tok.value === "${") {
        braceDepth += 1;
        k += 1;
        continue;
      }
      if (tok.value === "}") {
        braceDepth -= 1;
        k += 1;
        continue;
      }
      if (tok.value === "<" && isJsxOpeningAt(k)) {
        k = scanJsxElement(k);
        continue;
      }
      k += 1;
    }
    return k;
  }

  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok.value === "<" && isJsxOpeningAt(i)) {
      i = scanJsxElement(i);
      continue;
    }
    i += 1;
  }

  return ignored;
};

/**
 * Identifies explicit TypeScript `any` type occurrences across lines from the lexed code token
 * stream, excluding strings, template literal text, regex literals, comments, value-position
 * identifiers, and property accesses/keys.
 */
const findExplicitAnyTokens = (
  tokens: ReadonlyArray<CodeToken>,
  isTsx: boolean,
): Array<ExplicitAnyMatch> => {
  const matches: Array<ExplicitAnyMatch> = [];
  const jsxTagTypeArgAngles = new Set<number>();
  const ignoredIndices = isTsx
    ? computeTsxJsxIgnoredTokenIndices(tokens, jsxTagTypeArgAngles)
    : undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (ignoredIndices?.has(i)) continue;
    if (tok.kind !== "ident" || tok.value !== "any") continue;

    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // Disqualify member accesses (`obj.any`, `foo?.any`) and value declarations/usages.
    if (prev?.value === "." || prev?.value === "?.") continue;
    if (prev?.kind === "ident" && NON_TYPE_PRECEDING_KEYWORDS.has(prev.value)) continue;
    if (next?.value === "(") continue;
    // Disqualify `{ any: 1 }`, `(any: T)`, `[any: T]`, `case any:` (conditional `? any : B` keeps `prev === "?"`).
    if (next?.value === ":") {
      const ternaryQ = findTernaryQuestionForColon(tokens, i + 1);
      const isTypeConditionalBranchEnd =
        ternaryQ >= 0 && hasExtendsBeforeQuestionMark(tokens, ternaryQ);
      const isTypeAssertionBeforeColon =
        prev?.kind === "ident" && (prev.value === "as" || prev.value === "satisfies");
      if (prev?.value !== "?" && !isTypeConditionalBranchEnd && !isTypeAssertionBeforeColon) {
        continue;
      }
    }
    // Disqualify JSX prose such as `<p>acts as any user</p>` or `<p>foo as any</p>`.
    if (next?.value === "<" && tokens[i + 2]?.value === "/") continue;
    if (
      next?.kind === "ident" &&
      next.logicalLine === tok.logicalLine &&
      !ALLOWED_AFTER_TYPE_SAME_LINE_IDENTS.has(next.value)
    ) {
      continue;
    }

    // `any[]` is unambiguously a TS array type (empty `[]` after an identifier is invalid JS).
    if (next?.value === "[" && tokens[i + 2]?.value === "]") {
      const anchorIdx = findEnclosingTypeAnchor(tokens, i, isTsx, 0, jsxTagTypeArgAngles);
      matches.push({
        anyLine: tok.line,
        anchorLine: anchorIdx !== null ? tokens[anchorIdx]!.line : tok.line,
        anyLogicalLine: tok.logicalLine,
        anchorLogicalLine: anchorIdx !== null ? tokens[anchorIdx]!.logicalLine : tok.logicalLine,
      });
      continue;
    }

    const anchorIdx = findEnclosingTypeAnchor(tokens, i, isTsx, 0, jsxTagTypeArgAngles);
    if (anchorIdx !== null) {
      matches.push({
        anyLine: tok.line,
        anchorLine: tokens[anchorIdx]!.line,
        anyLogicalLine: tok.logicalLine,
        anchorLogicalLine: tokens[anchorIdx]!.logicalLine,
      });
    }
  }

  return matches;
};
const normalizeCommentLineBody = (raw: string): string =>
  raw
    .replace(/^[\s/*]+/u, "")
    .replace(/[\s/*]+$/u, "")
    .trim();

const isDirectiveCommentToken = (comment: CommentToken): boolean =>
  comment.lines.some((entry) => DIRECTIVE_LINE_RE.test(normalizeCommentLineBody(entry.text)));

const isEmptyCommentToken = (comment: CommentToken): boolean =>
  comment.lines.every((entry) => normalizeCommentLineBody(entry.text).length === 0);

// Mirrors oxlint-plugin-n9code/rules/require-suppression-reason.ts: requires a non-empty,
// non-directive comment on the immediately preceding line with no blank line gap.
const hasExplainingCommentAbove = (
  ownLineCommentsByLogicalEndLine: ReadonlyMap<number, CommentToken>,
  directiveStartLogicalLine: number,
): boolean => {
  let above = ownLineCommentsByLogicalEndLine.get(directiveStartLogicalLine - 1);
  while (above && (isDirectiveCommentToken(above) || isEmptyCommentToken(above))) {
    above = ownLineCommentsByLogicalEndLine.get(above.startLogicalLine - 1);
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
  readonly logicalLine: number;
  readonly rules: ReadonlyArray<string>;
}> => {
  const directives: Array<{
    readonly kind: "disable" | "disable-next-line" | "disable-line" | "enable";
    readonly logicalLine: number;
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
        logicalLine: entry.logicalLine,
        rules: extractDirectiveRuleTokens(rulesPart),
      });
      continue;
    }
    const enableMatch = ENABLE_DIRECTIVE_LINE_RE.exec(body);
    if (enableMatch) {
      const { rulesPart } = splitRulesAndReason(enableMatch[2] ?? "");
      directives.push({
        kind: "enable",
        logicalLine: entry.logicalLine,
        rules: extractDirectiveRuleTokens(rulesPart),
      });
    }
  }
  return directives;
};

const isExplicitAnySuppressedOnLine = (lexed: LexedFile, logicalLineNumber: number): boolean => {
  const hasAnyRule = (rules: ReadonlyArray<string>) =>
    rules.some((rule) => EXPLICIT_ANY_RULE_NAMES.has(rule));

  // Same-line disable-line or inline disable targeting no-explicit-any.
  for (const token of lexed.commentsByLogicalLine.get(logicalLineNumber) ?? []) {
    for (const dir of extractExplicitAnyDirectiveInfo(token)) {
      if (
        dir.logicalLine === logicalLineNumber &&
        (dir.kind === "disable-line" || dir.kind === "disable") &&
        hasAnyRule(dir.rules)
      ) {
        return true;
      }
    }
  }

  // Immediately preceding line disable-next-line or disable targeting no-explicit-any.
  for (const token of lexed.commentsByLogicalLine.get(logicalLineNumber - 1) ?? []) {
    if (token.endLogicalLine !== logicalLineNumber - 1) continue;
    for (const dir of extractExplicitAnyDirectiveInfo(token)) {
      if (
        dir.logicalLine === logicalLineNumber - 1 &&
        (dir.kind === "disable-next-line" || dir.kind === "disable") &&
        hasAnyRule(dir.rules)
      ) {
        return true;
      }
    }
  }

  // Active file/block disable before this line explicitly targeting no-explicit-any.
  let active = false;
  for (const token of lexed.comments) {
    if (token.startLogicalLine >= logicalLineNumber) break;
    for (const dir of extractExplicitAnyDirectiveInfo(token)) {
      if (dir.logicalLine >= logicalLineNumber) break;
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
  readonly ownLineCommentsByLogicalEndLine: ReadonlyMap<number, CommentToken>;
  readonly config: DerivedQualityConfig;
  readonly activePluginSet: ReadonlySet<string>;
  readonly bannedSet: ReadonlySet<string>;
}): Array<QualityViolation> => {
  const {
    file,
    token,
    addedTextByLine,
    exemptLines,
    ownLineCommentsByLogicalEndLine,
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
        !hasExplainingCommentAbove(ownLineCommentsByLogicalEndLine, token.startLogicalLine)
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
        !hasExplainingCommentAbove(ownLineCommentsByLogicalEndLine, token.startLogicalLine)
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
          !hasExplainingCommentAbove(ownLineCommentsByLogicalEndLine, token.startLogicalLine)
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
        !hasExplainingCommentAbove(ownLineCommentsByLogicalEndLine, token.startLogicalLine)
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

  const { exemptLinesByFile, exactMovedBlockCount } =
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
    const isTsx = /\.(?:tsx|jsx)$/iu.test(file);
    const lexed = lexJsTsFile(content, isTsx);
    const exemptLines = exemptLinesByFile.get(file);

    const fileViolations: Array<QualityViolation> = [];
    for (const token of lexed.comments) {
      fileViolations.push(
        ...inspectCommentTokenOnAddedLines({
          file,
          token,
          addedTextByLine,
          exemptLines,
          ownLineCommentsByLogicalEndLine: lexed.ownLineCommentsByLogicalEndLine,
          config,
          activePluginSet,
          bannedSet,
        }),
      );
    }

    const isTsSource = /\.(?:[cm]?tsx?|jsx)$/u.test(file) && !TEST_FILE_PATTERN.test(file);
    if (isTsSource) {
      const reportedAnyLines = new Set<number>();
      for (const match of findExplicitAnyTokens(lexed.tokens, isTsx)) {
        const anyAdded = addedTextByLine.has(match.anyLine);
        const anchorAdded = addedTextByLine.has(match.anchorLine);
        if (!anyAdded && !anchorAdded) continue;

        const reportLine =
          anyAdded && !exemptLines?.has(match.anyLine)
            ? match.anyLine
            : anchorAdded && !exemptLines?.has(match.anchorLine)
              ? match.anchorLine
              : undefined;
        if (reportLine === undefined) continue;
        if (reportedAnyLines.has(reportLine)) continue;

        if (
          isExplicitAnySuppressedOnLine(lexed, match.anyLogicalLine) ||
          isExplicitAnySuppressedOnLine(lexed, match.anchorLogicalLine)
        ) {
          continue;
        }

        reportedAnyLines.add(reportLine);
        fileViolations.push({
          file,
          line: reportLine,
          rule: "explicit-any",
          message: "Avoid introducing explicit `any`; prefer `unknown` with narrowing.",
          snippet: (addedTextByLine.get(reportLine) ?? "").trim(),
        });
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

const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/iu;

const resolveCommitSha = Effect.fn("codeQualityChanged.resolveCommitSha")(function* (
  root: string,
  rev: string,
) {
  const trimmed = rev.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-")) {
    return yield* Effect.fail(
      `check:code-quality:changed: invalid base ref '${rev}': ref must not be empty or start with '-'.`,
    );
  }
  const sha = (yield* runGit(root, [
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${trimmed}^{commit}`,
  ]))
    .toString("utf8")
    .trim();
  if (!COMMIT_SHA_RE.test(sha)) {
    return yield* Effect.fail(
      `check:code-quality:changed: failed to resolve '${rev}' to a commit SHA.`,
    );
  }
  return sha;
});

const resolveBaseRef = Effect.fn("codeQualityChanged.resolveBaseRef")(function* (
  root: string,
  explicitRef: Option.Option<string>,
) {
  if (Option.isSome(explicitRef)) {
    const ref = explicitRef.value;
    const resolvedCommit = yield* resolveCommitSha(root, ref);
    const base = (yield* runGit(root, ["merge-base", "HEAD", resolvedCommit]))
      .toString("utf8")
      .trim();
    if (!COMMIT_SHA_RE.test(base)) {
      return yield* Effect.fail(
        `check:code-quality:changed: no merge base with ${ref}. Run git fetch or pass a ref.`,
      );
    }
    const ahead = Number(
      (yield* runGit(root, ["rev-list", "--count", `${base}..HEAD`])).toString("utf8"),
    );
    return { ref, base, ahead };
  }

  const candidates = (yield* runGit(root, ["remote"]))
    .toString("utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((name) => ({ ref: `${name}/main`, rev: `refs/remotes/${name}/main` }));
  let closest: { readonly ref: string; readonly base: string; readonly ahead: number } | undefined;
  for (const { ref, rev } of candidates) {
    const resolvedCommit = yield* resolveCommitSha(root, rev).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (!resolvedCommit) continue;
    const base = yield* runGit(root, ["merge-base", "HEAD", resolvedCommit]).pipe(
      Effect.map((stdout) => stdout.toString("utf8").trim()),
      Effect.orElseSucceed(() => undefined),
    );
    if (!base || !COMMIT_SHA_RE.test(base)) continue;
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
