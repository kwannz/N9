// oxlint-disable t4code/no-global-process-runtime -- pure path helpers run in Node/Pi and fold Windows/macOS paths.
// 职责：加载分层指令与路径门控规则，递归展开 @path，并守住 I6 的真实路径边界。
// 边界：文件读写通过 InstructionReader 注入；本模块只做路径、包含关系与确定性排序。
// 不变量：项目入口及其引用只读取 realPath 落在工作区根或用户指令根内的文件；全局入口（用户自写）
// 及其工作区外的引用不受根约束；同一真实路径只渲染一次，深度上限 4 跳；
// Windows/macOS 路径保留 UNC/盘符语义且比较大小写不敏感。

export interface InstructionReader {
  /** 读取 UTF-8 文本。实现方必须把路径当作已解析的真实路径。 */
  readFile(absolutePath: string): Promise<string>;
  /** 解析软链接后的真实路径；路径不存在时拒绝。 */
  realPath(absolutePath: string): Promise<string>;
}

export interface InstructionRoots {
  readonly workspaceRoot: string;
  readonly userInstructionRoots?: readonly string[];
}

export type InstructionDiagnosticCode = "outside-root" | "missing" | "cycle" | "depth-exceeded";

export interface InstructionDiagnostic {
  readonly path: string;
  readonly code: InstructionDiagnosticCode;
  readonly detail?: string;
}

/** global = 用户级（~/.codex、~/.claude）指令；project = 工作区指令。 */
export type InstructionScope = "global" | "project";

export interface InstructionEntry {
  readonly path: string;
  readonly scope: InstructionScope;
}

export interface InstructionSection {
  readonly path: string;
  readonly realPath: string;
  readonly content: string;
  readonly depth: number;
  readonly scope?: InstructionScope;
}

export interface LoadedInstructions {
  readonly sections: readonly InstructionSection[];
  readonly diagnostics: readonly InstructionDiagnostic[];
}

export interface PathGatedRuleSource {
  readonly id: string;
  /** 相对工作区根的 glob；命中任意一个已读文件后规则才激活。 */
  readonly paths: readonly string[];
  readonly file: string;
}

export interface PathGatedRule {
  readonly id: string;
  readonly file: string;
  readonly realFile: string;
  readonly body: string;
}

export interface LoadedPathRules {
  readonly active: readonly PathGatedRule[];
  readonly diagnostics: readonly InstructionDiagnostic[];
}

const MAX_INSTRUCTION_DEPTH = 4;

const DRIVE_PREFIX = /^[A-Za-z]:$/u;
const DRIVE_ABSOLUTE = /^[A-Za-z]:\//u;

/** 统一分隔符并折叠 `.`/`..`；保留 UNC `//` 与盘符语义，`C:foo` 仍是相对路径。 */
export function normalizePath(value: string): string {
  const slashed = value.replaceAll("\\", "/");
  const unc = slashed.startsWith("//") && !slashed.startsWith("///");
  const body = unc ? slashed.slice(2) : slashed;
  const driveMatch = /^([A-Za-z]:)\//.exec(body);
  const drive = driveMatch?.[1] ?? "";
  const rest = drive === "" ? body : body.slice(drive.length);
  const absolute = rest.startsWith("/") || drive !== "";
  const segments: string[] = [];
  for (const segment of rest.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  const joined = segments.join("/");
  if (unc) return joined === "" ? "//" : `//${joined}`;
  if (drive !== "") return joined === "" ? `${drive}/` : `${drive}/${joined}`;
  return absolute ? `/${joined}` : joined === "" ? "." : joined;
}

export function isAbsolutePath(value: string): boolean {
  const normalized = normalizePath(value);
  return normalized === "//" || normalized.startsWith("/") || DRIVE_ABSOLUTE.test(normalized);
}

const isWindowsStylePath = (normalized: string): boolean =>
  DRIVE_ABSOLUTE.test(normalized) || normalized.startsWith("//");

const hostCaseInsensitive = (): boolean =>
  process.platform === "win32" || process.platform === "darwin";

const shouldFoldPath = (...values: ReadonlyArray<string>): boolean =>
  hostCaseInsensitive() || values.some((value) => isWindowsStylePath(value));

const foldPath = (value: string, caseInsensitive: boolean): string =>
  caseInsensitive ? value.toLowerCase() : value;

/** 按路径段比较，避免 /repo 误判为包含 /repo-other；Windows/UNC 路径大小写不敏感。 */
export function isPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = normalizePath(root);
  const normalizedCandidate = normalizePath(candidate);
  if (!isAbsolutePath(normalizedCandidate)) return false;
  const caseInsensitive = shouldFoldPath(normalizedRoot, normalizedCandidate);
  const foldedRoot = foldPath(normalizedRoot, caseInsensitive);
  const foldedCandidate = foldPath(normalizedCandidate, caseInsensitive);
  if (foldedRoot === "/" || /^[a-z]:\/$/iu.test(foldedRoot)) {
    return foldedCandidate.startsWith(foldedRoot);
  }
  return foldedCandidate === foldedRoot || foldedCandidate.startsWith(`${foldedRoot}/`);
}

function dirnamePath(value: string): string {
  const normalized = normalizePath(value);
  const index = normalized.lastIndexOf("/");
  if (index < 0) return ".";
  if (index === 0) return "/";
  const head = normalized.slice(0, index);
  return DRIVE_PREFIX.test(head) ? `${head}/` : head;
}

function joinPath(base: string, reference: string, homeDir?: string): string {
  if (homeDir !== undefined && (reference === "~" || reference.startsWith("~/"))) {
    return normalizePath(`${homeDir}/${reference.slice(1)}`);
  }
  return isAbsolutePath(reference)
    ? normalizePath(reference)
    : normalizePath(`${base}/${reference}`);
}

const AT_PATH_PATTERN = /(?:^|[\s([{])@([^\s<>"'`]+)/gu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}]+$/u;

/** 提取正文里的 @path 提及，按出现顺序去重；URL 与空标记忽略。 */
export function parseAtPaths(content: string): readonly string[] {
  const mentions: string[] = [];
  const seen = new Set<string>();
  for (const match of content.matchAll(AT_PATH_PATTERN)) {
    const raw = match[1] ?? "";
    const trimmed = raw.replace(TRAILING_PUNCTUATION, "");
    if (trimmed.length === 0 || trimmed.includes("://")) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    mentions.push(trimmed);
  }
  return mentions;
}

async function resolveRoot(reader: InstructionReader, root: string): Promise<string | undefined> {
  try {
    return normalizePath(await reader.realPath(root));
  } catch {
    return undefined;
  }
}

interface ResolvedRoots {
  readonly workspaceRoot: string | undefined;
  readonly allowed: readonly string[];
  readonly diagnostics: readonly InstructionDiagnostic[];
}

async function resolveRoots(
  reader: InstructionReader,
  roots: InstructionRoots,
): Promise<ResolvedRoots> {
  const diagnostics: InstructionDiagnostic[] = [];
  const workspaceRoot = await resolveRoot(reader, roots.workspaceRoot);
  if (workspaceRoot === undefined) {
    diagnostics.push({ path: roots.workspaceRoot, code: "missing", detail: "workspace root" });
  }
  const allowed = workspaceRoot === undefined ? [] : [workspaceRoot];
  for (const userRoot of roots.userInstructionRoots ?? []) {
    const resolved = await resolveRoot(reader, userRoot);
    if (resolved === undefined) {
      diagnostics.push({ path: userRoot, code: "missing", detail: "user instruction root" });
      continue;
    }
    if (!allowed.includes(resolved)) allowed.push(resolved);
  }
  return { workspaceRoot, allowed, diagnostics };
}

const isAllowed = (allowed: readonly string[], realPath: string): boolean =>
  allowed.some((root) => isPathInside(root, realPath));

export interface LoadInstructionOptions {
  readonly maxDepth?: number;
  /** 提供时 `@~/x` 解析到该目录下。 */
  readonly homeDir?: string;
}

/**
 * 递归加载入口指令与它们的 @path 引用。访问顺序固定为前序、按提及顺序，
 * 同一真实文件最多读取一次。字符串入口不带 scope；全局入口的子树在工作区外免根检查，
 * 一旦进入工作区就恢复项目规则，仓库内容不能借全局入口读工作区外文件。
 */
export async function loadInstructionTree(
  reader: InstructionReader,
  roots: InstructionRoots,
  entryPaths: readonly (string | InstructionEntry)[],
  options: LoadInstructionOptions = {},
): Promise<LoadedInstructions> {
  const maxDepth = options.maxDepth ?? MAX_INSTRUCTION_DEPTH;
  const resolvedRoots = await resolveRoots(reader, roots);
  const diagnostics: InstructionDiagnostic[] = [...resolvedRoots.diagnostics];
  if (resolvedRoots.workspaceRoot === undefined) {
    return { sections: [], diagnostics };
  }

  const sections: InstructionSection[] = [];
  // 读失败的真实路径也算访问过：同一文件最多尝试一次，否则多个 @path 会重复读同一个缺失文件。
  const visited = new Set<string>();
  const stack = new Set<string>();

  const workspaceRoot = resolvedRoots.workspaceRoot;
  const visit = async (
    requestedPath: string,
    depth: number,
    scope: InstructionScope | undefined,
  ): Promise<void> => {
    if (depth > maxDepth) {
      diagnostics.push({ path: requestedPath, code: "depth-exceeded" });
      return;
    }
    let realPath: string;
    try {
      realPath = normalizePath(await reader.realPath(requestedPath));
    } catch {
      diagnostics.push({ path: requestedPath, code: "missing" });
      return;
    }
    // Repo paths reached from a global import must not inherit its trust: neither the file
    // (realPath) nor a repo-controlled symlink (requestedPath) may escape the root.
    const ownScope =
      scope === "global" &&
      (isPathInside(workspaceRoot, realPath) ||
        isPathInside(workspaceRoot, normalizePath(requestedPath)) ||
        isPathInside(normalizePath(roots.workspaceRoot), normalizePath(requestedPath)))
        ? "project"
        : scope;
    if (ownScope !== "global" && !isAllowed(resolvedRoots.allowed, realPath)) {
      diagnostics.push({ path: requestedPath, code: "outside-root", detail: realPath });
      return;
    }
    if (stack.has(realPath)) {
      diagnostics.push({ path: requestedPath, code: "cycle", detail: realPath });
      return;
    }
    if (visited.has(realPath)) return;
    visited.add(realPath);

    let content: string;
    try {
      content = await reader.readFile(realPath);
    } catch {
      diagnostics.push({ path: requestedPath, code: "missing" });
      return;
    }
    stack.add(realPath);
    sections.push({
      path: requestedPath,
      realPath,
      content,
      depth,
      ...(ownScope === undefined ? {} : { scope: ownScope }),
    });

    const base = dirnamePath(realPath);
    for (const mention of parseAtPaths(content)) {
      await visit(joinPath(base, mention, options.homeDir), depth + 1, ownScope);
    }
    stack.delete(realPath);
  };

  for (const entry of entryPaths) {
    if (typeof entry === "string") await visit(entry, 0, undefined);
    else await visit(entry.path, 0, entry.scope);
  }
  return { sections, diagnostics };
}

function segmentMatches(pattern: string, value: string): boolean {
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let starValueIndex = -1;
  while (valueIndex < value.length) {
    const patternChar = pattern[patternIndex];
    if (patternChar === "?" || patternChar === value[valueIndex]) {
      patternIndex++;
      valueIndex++;
      continue;
    }
    if (patternChar === "*") {
      starIndex = patternIndex;
      starValueIndex = valueIndex;
      patternIndex++;
      continue;
    }
    if (starIndex >= 0) {
      patternIndex = starIndex + 1;
      starValueIndex++;
      valueIndex = starValueIndex;
      continue;
    }
    return false;
  }
  while (pattern[patternIndex] === "*") patternIndex++;
  return patternIndex === pattern.length;
}

function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
  const memo = new Map<string, boolean>();
  const match = (patternIndex: number, pathIndex: number): boolean => {
    const key = `${patternIndex}:${pathIndex}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (patternIndex === pattern.length) {
      result = pathIndex === path.length;
    } else if (pattern[patternIndex] === "**") {
      result =
        match(patternIndex + 1, pathIndex) ||
        (pathIndex < path.length && match(patternIndex, pathIndex + 1));
    } else {
      const segment = pattern[patternIndex];
      result =
        pathIndex < path.length &&
        segment !== undefined &&
        segmentMatches(segment, path[pathIndex] ?? "") &&
        match(patternIndex + 1, pathIndex + 1);
    }
    memo.set(key, result);
    return result;
  };
  return match(0, 0);
}

/** 相对路径 glob：`*`/`?` 不跨目录，`**` 跨任意多段；默认大小写不敏感（Windows 兼容）。 */
export function matchesPathPattern(
  pattern: string,
  relativePath: string,
  options: { readonly caseInsensitive?: boolean } = {},
): boolean {
  const caseInsensitive = options.caseInsensitive !== false;
  let normalizedPattern = normalizePath(pattern);
  let normalizedPath = normalizePath(relativePath);
  if (caseInsensitive) {
    normalizedPattern = normalizedPattern.toLowerCase();
    normalizedPath = normalizedPath.toLowerCase();
  }
  if (normalizedPattern === "." || normalizedPath === ".") return false;
  const patternSegments = normalizedPattern.split("/").filter((segment) => segment.length > 0);
  const pathSegments = normalizedPath.split("/").filter((segment) => segment.length > 0);
  if (patternSegments.length === 0 || pathSegments.length === 0) return false;
  return matchSegments(patternSegments, pathSegments);
}

function relativeToRoot(root: string, candidate: string): string | undefined {
  const normalizedRoot = normalizePath(root);
  const normalizedCandidate = normalizePath(candidate);
  if (!isPathInside(normalizedRoot, normalizedCandidate)) return undefined;
  const caseInsensitive = shouldFoldPath(normalizedRoot, normalizedCandidate);
  if (
    foldPath(normalizedCandidate, caseInsensitive) === foldPath(normalizedRoot, caseInsensitive)
  ) {
    return "";
  }
  const offset = normalizedRoot.endsWith("/") ? normalizedRoot.length : normalizedRoot.length + 1;
  return normalizePath(normalizedCandidate.slice(offset));
}

async function readAllowedFile(
  reader: InstructionReader,
  allowed: readonly string[],
  requestedPath: string,
): Promise<{ readonly realPath: string; readonly content: string } | InstructionDiagnostic> {
  let realPath: string;
  try {
    realPath = normalizePath(await reader.realPath(requestedPath));
  } catch {
    return { path: requestedPath, code: "missing" };
  }
  if (!isAllowed(allowed, realPath)) {
    return { path: requestedPath, code: "outside-root", detail: realPath };
  }
  try {
    return { realPath, content: await reader.readFile(realPath) };
  } catch {
    return { path: requestedPath, code: "missing" };
  }
}

const isDiagnostic = (
  value: { readonly realPath: string; readonly content: string } | InstructionDiagnostic,
): value is InstructionDiagnostic => "code" in value;

/**
 * 懒加载路径门控规则：先按已读文件匹配，只有命中的规则文件才会被读取。
 * 未命中的规则既不读文件，也不产生诊断。
 */
export async function loadActivePathRules(
  reader: InstructionReader,
  roots: InstructionRoots,
  sources: readonly PathGatedRuleSource[],
  readPaths: readonly string[],
): Promise<LoadedPathRules> {
  const resolvedRoots = await resolveRoots(reader, roots);
  const diagnostics: InstructionDiagnostic[] = [...resolvedRoots.diagnostics];
  if (resolvedRoots.workspaceRoot === undefined) {
    return { active: [], diagnostics };
  }

  const relativeReads: string[] = [];
  for (const readPath of readPaths) {
    let realPath: string;
    try {
      realPath = normalizePath(await reader.realPath(readPath));
    } catch {
      continue;
    }
    if (!isAllowed(resolvedRoots.allowed, realPath)) continue;
    const relative = relativeToRoot(resolvedRoots.workspaceRoot, realPath);
    if (relative !== undefined && relative !== "") relativeReads.push(relative);
  }

  const active: PathGatedRule[] = [];
  const readFiles = new Map<string, { readonly body: string; readonly realFile: string }>();
  for (const source of sources) {
    const matched = source.paths.some((pattern) =>
      relativeReads.some((relative) => matchesPathPattern(pattern, relative)),
    );
    if (!matched) continue;

    let body: string;
    let realFile: string;
    const cached = readFiles.get(source.file);
    if (cached !== undefined) {
      body = cached.body;
      realFile = cached.realFile;
    } else {
      const loaded = await readAllowedFile(reader, resolvedRoots.allowed, source.file);
      if (isDiagnostic(loaded)) {
        diagnostics.push(loaded);
        continue;
      }
      body = loaded.content;
      realFile = loaded.realPath;
      readFiles.set(source.file, { body, realFile });
    }
    active.push({ id: source.id, file: source.file, realFile, body });
  }
  return { active, diagnostics };
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// 防止正文用大小写或空白的闭合标签变体提前跳出指令/规则信封。
const neutralizeClosingTags = (value: string, tags: readonly string[]): string =>
  tags.reduce((text, tag) => {
    const pattern = new RegExp(`</\\s*${escapeRegExp(tag)}\\s*>`, "giu");
    return text.replace(pattern, (match) => `&lt;${match.slice(1, -1)}&gt;`);
  }, value);

/** 分层指令块的确定性渲染；顺序即加载顺序，scope 标明用户全局还是项目指令。 */
export function renderInstructionSections(sections: readonly InstructionSection[]): string {
  return sections
    .map(
      (section) =>
        `<instructions path="${escapeAttribute(section.path)}"${
          section.scope === undefined ? "" : ` scope="${section.scope}"`
        }>\n${neutralizeClosingTags(section.content.trim(), ["instructions"])}\n</instructions>`,
    )
    .join("\n\n");
}

/** 路径门控规则的确定性渲染，作为 <system-reminder> 的正文。 */
export function renderPathRulesReminder(rules: readonly PathGatedRule[]): string {
  const blocks = rules.map(
    (rule) =>
      `<rule id="${escapeAttribute(rule.id)}">\n${neutralizeClosingTags(rule.body.trim(), [
        "rule",
        "path_gated_rules",
      ])}\n</rule>`,
  );
  return ["<path_gated_rules>", ...blocks, "</path_gated_rules>"].join("\n");
}
