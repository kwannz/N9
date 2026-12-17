// oxlint-disable effecttsgo/node-builtin-import -- runs inside the Pi process, which has no Effect runtime.
// 职责：发现工作区的 .claude/rules/*.md，并把 frontmatter 里的 paths 解析成路径门控规则来源。
// 边界：只做只读文件系统访问与文本解析；路径匹配和懒加载仍由 harness-core 的加载器负责。
// 不变量：目录或文件读取失败一律 fail-open（跳过并记诊断）；没有有效 paths 的文件不进入加载器。

import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { isPathInside, type PathGatedRuleSource } from "@n9tools/harness-core/context";

export type RuleSourceDiagnosticCode = "unreadable" | "missing-paths" | "invalid-paths";

export interface RuleSourceDiagnostic {
  readonly path: string;
  readonly code: RuleSourceDiagnosticCode;
  readonly detail?: string;
}

export interface DiscoveredRuleSources {
  readonly sources: readonly PathGatedRuleSource[];
  readonly diagnostics: readonly RuleSourceDiagnostic[];
}

export type RulePathsParse =
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly detail: string }
  | { readonly kind: "paths"; readonly paths: readonly string[] };

const FRONTMATTER_OPEN = /^---[ \t]*$/u;
const FRONTMATTER_CLOSE = /^(?:---|\.\.\.)[ \t]*$/u;
const PATHS_KEY = /^paths[ \t]*:[ \t]*(.*)$/u;
const LIST_ITEM = /^[ \t]*-[ \t]*(.*)$/u;
const RULE_FILE_PATH = /[\\/]\.claude[\\/]rules[\\/]/u;

/** 只用于规则发现的下钻边界；隐藏目录与依赖目录不参与扫描。 */
const MAX_RULE_DIRECTORY_DEPTH = 4;
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);

interface RuleDocument {
  readonly frontmatter: string | null;
  readonly malformed: boolean;
  readonly body: string;
}

function normalizeNewlines(content: string): string {
  const withoutBom = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  return withoutBom.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

function splitRuleDocument(raw: string): RuleDocument {
  const lines = normalizeNewlines(raw).split("\n");
  if (lines[0] === undefined || !FRONTMATTER_OPEN.test(lines[0])) {
    return { frontmatter: null, malformed: false, body: raw };
  }
  const end = lines.findIndex((line, index) => index > 0 && FRONTMATTER_CLOSE.test(line));
  if (end < 0) return { frontmatter: null, malformed: true, body: raw };
  return {
    frontmatter: lines.slice(1, end).join("\n"),
    malformed: false,
    body: lines.slice(end + 1).join("\n"),
  };
}

/** 规则正文不含 YAML 元数据；没有 frontmatter 或未闭合时原样返回。 */
export function stripRuleFrontmatter(content: string): string {
  const document = splitRuleDocument(content);
  return document.frontmatter === null ? content : document.body;
}

export function isRuleFilePath(absolutePath: string): boolean {
  return RULE_FILE_PATH.test(absolutePath);
}

/** YAML 注释只在引号外且前面是空白时才生效，避免误伤 `#` 通配内容。 */
function stripTrailingComment(value: string): string {
  let quote: string | undefined;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (quote !== undefined) {
      if (character === "\\" && quote === '"' && index + 1 < value.length) {
        index++;
        continue;
      }
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "#" && (index === 0 || /\s/u.test(value[index - 1] ?? ""))) {
      return value.slice(0, index);
    }
  }
  return value;
}

function unquoteScalar(value: string): string | undefined {
  const trimmed = value.trim();
  const quote = trimmed[0];
  if (quote !== '"' && quote !== "'") return trimmed;
  if (trimmed.length < 2 || trimmed[trimmed.length - 1] !== quote) return undefined;
  const inner = trimmed.slice(1, -1);
  if (quote === "'") return inner.replaceAll("''", "'");
  let result = "";
  for (let index = 0; index < inner.length; index++) {
    const character = inner[index] ?? "";
    if (character === "\\" && (inner[index + 1] === '"' || inner[index + 1] === "\\")) {
      index++;
      result += inner[index] ?? "";
      continue;
    }
    result += character;
  }
  return result;
}

function splitInlineArray(inner: string): readonly string[] | undefined {
  const items: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < inner.length; index++) {
    const character = inner[index] ?? "";
    if (quote !== undefined) {
      current += character;
      if (character === "\\" && quote === '"' && index + 1 < inner.length) {
        index++;
        current += inner[index] ?? "";
        continue;
      }
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    if (character === ",") {
      items.push(current);
      current = "";
      continue;
    }
    current += character;
  }
  if (quote !== undefined) return undefined;
  items.push(current);
  return items;
}

function parseInlinePaths(value: string): RulePathsParse {
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) return { kind: "invalid", detail: "unterminated inline array" };
    const items = splitInlineArray(value.slice(1, -1));
    if (items === undefined) return { kind: "invalid", detail: "unterminated quote" };
    const paths: string[] = [];
    for (const item of items) {
      const unquoted = unquoteScalar(stripTrailingComment(item));
      if (unquoted === undefined) return { kind: "invalid", detail: "unterminated quote" };
      if (unquoted !== "") paths.push(unquoted);
    }
    return paths.length === 0
      ? { kind: "invalid", detail: "empty paths list" }
      : { kind: "paths", paths };
  }
  const single = unquoteScalar(value);
  if (single === undefined) return { kind: "invalid", detail: "unterminated quote" };
  return single === ""
    ? { kind: "invalid", detail: "empty paths value" }
    : { kind: "paths", paths: [single] };
}

/**
 * 解析 `paths:` 的三种写法：YAML 列表、内联数组、单个字符串。
 * 没有 frontmatter 或没有 paths 键时返回 absent，由调用方决定是否只记诊断。
 */
export function parseRulePaths(content: string): RulePathsParse {
  const document = splitRuleDocument(content);
  if (document.malformed) return { kind: "invalid", detail: "unterminated frontmatter" };
  if (document.frontmatter === null) return { kind: "absent" };

  const lines = document.frontmatter.split("\n");
  for (const [index, line] of lines.entries()) {
    const match = PATHS_KEY.exec(line);
    if (match === null) continue;
    const inline = stripTrailingComment(match[1] ?? "").trim();
    if (inline !== "") return parseInlinePaths(inline);

    const paths: string[] = [];
    for (const itemLine of lines.slice(index + 1)) {
      const trimmed = itemLine.trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const item = LIST_ITEM.exec(trimmed);
      if (item === null) break;
      const unquoted = unquoteScalar(stripTrailingComment(item[1] ?? ""));
      if (unquoted === undefined) return { kind: "invalid", detail: "unterminated quote" };
      if (unquoted !== "") paths.push(unquoted);
    }
    return paths.length === 0
      ? { kind: "invalid", detail: "empty paths list" }
      : { kind: "paths", paths };
  }
  return { kind: "absent" };
}

async function findRuleDirectories(realRoot: string): Promise<readonly string[]> {
  const directories: string[] = [];
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_RULE_DIRECTORY_DEPTH) return;
    const candidate = NodePath.join(directory, ".claude", "rules");
    const realCandidate = await NodeFSP.realpath(candidate).catch(() => undefined);
    if (realCandidate !== undefined && isPathInside(realRoot, realCandidate)) {
      directories.push(realCandidate);
    }
    const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(
      () => undefined,
    );
    if (entries === undefined) return;
    const children = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.name.startsWith(".") &&
          !SKIPPED_DIRECTORIES.has(entry.name),
      )
      .map((entry) => entry.name)
      .sort();
    for (const child of children) {
      await walk(NodePath.join(directory, child), depth + 1);
    }
  };
  await walk(realRoot, 0);
  return directories;
}

/**
 * 规则文件按相对工作区根的路径取得稳定 id；模式仍按工作区相对路径匹配。
 * 缺失目录返回空来源；坏文件只产生诊断，任何错误都不向回合外抛。
 */
export async function discoverClaudeRuleSources(
  workspaceRoot: string,
): Promise<DiscoveredRuleSources> {
  const root = NodePath.resolve(workspaceRoot);
  const realRoot = await NodeFSP.realpath(root).catch(() => undefined);
  if (realRoot === undefined) return { sources: [], diagnostics: [] };

  const sources: PathGatedRuleSource[] = [];
  const diagnostics: RuleSourceDiagnostic[] = [];
  for (const directory of await findRuleDirectories(realRoot)) {
    const entries = await NodeFSP.readdir(directory, { withFileTypes: true }).catch(
      () => undefined,
    );
    if (entries === undefined) {
      diagnostics.push({ path: directory, code: "unreadable" });
      continue;
    }
    const names = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort();
    for (const name of names) {
      const file = NodePath.join(directory, name);
      const content = await NodeFSP.readFile(file, "utf8").catch(() => undefined);
      if (content === undefined) {
        diagnostics.push({ path: file, code: "unreadable" });
        continue;
      }
      const parsed = parseRulePaths(content);
      if (parsed.kind === "absent") {
        diagnostics.push({ path: file, code: "missing-paths", detail: "no paths frontmatter" });
        continue;
      }
      if (parsed.kind === "invalid") {
        diagnostics.push({ path: file, code: "invalid-paths", detail: parsed.detail });
        continue;
      }
      const relative = NodePath.relative(realRoot, file);
      const id = relative.split(NodePath.sep).join("/");
      sources.push({ id, paths: parsed.paths, file: NodePath.resolve(root, relative) });
    }
  }
  return { sources, diagnostics };
}
