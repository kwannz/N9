// oxlint-disable effecttsgo/node-builtin-import -- Pure workspace inspection helpers for check:changed read tsconfig/vite configs synchronously.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const CODE_FILE_PATTERN = /\.(?:[cm]?[jt]sx?|astro)$/;
export const TEST_FILE_PATTERN = /\.(?:test|spec|story)\.[cm]?[jt]sx?$/;

export const GIT_SAFE_ARGS = [
  "--no-pager",
  "-c",
  "core.quotePath=false",
  "-c",
  "color.ui=false",
  "-c",
  "color.diff=false",
  "-c",
  "color.grep=false",
] as const;

export const DEFAULT_MAX_ARGV_BYTES = 24_000;
export const DEFAULT_MAX_ARGV_ITEMS = 250;

export const normalizeRepoPath = (file: string): string => file.replaceAll("\\", "/");

/**
 * Returns true unless both manifests parse as JSON objects whose only difference is `scripts`.
 * Fails closed to true on new, deleted, or malformed manifests so patch checks are never skipped.
 */
export function packageManifestHasNonScriptChange(
  baseText: string | undefined,
  currentText: string | undefined,
): boolean {
  if (baseText === undefined || currentText === undefined) return true;
  try {
    const baseObj: unknown = JSON.parse(baseText);
    const curObj: unknown = JSON.parse(currentText);
    if (
      baseObj === null ||
      typeof baseObj !== "object" ||
      Array.isArray(baseObj) ||
      curObj === null ||
      typeof curObj !== "object" ||
      Array.isArray(curObj)
    ) {
      return true;
    }
    const { scripts: _baseScripts, ...baseRest } = baseObj as Record<string, unknown>;
    const { scripts: _curScripts, ...curRest } = curObj as Record<string, unknown>;
    return JSON.stringify(baseRest) !== JSON.stringify(curRest);
  } catch {
    return true;
  }
}

export const parseNullDelimited = (raw: Uint8Array | string): Array<string> => {
  const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
  return text.split("\0").filter((entry) => entry.length > 0);
};

export const safePositionalPath = (file: string): string => {
  const normalized = normalizeRepoPath(file);
  if (normalized.startsWith("-")) return `./${normalized}`;
  return normalized;
};

export function chunkArgv(
  items: ReadonlyArray<string>,
  options: { readonly maxBytes?: number; readonly maxItems?: number } = {},
): Array<Array<string>> {
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_ARGV_BYTES);
  const maxItems = Math.max(1, options.maxItems ?? DEFAULT_MAX_ARGV_ITEMS);
  const chunks: Array<Array<string>> = [];
  let current: Array<string> = [];
  let currentBytes = 0;

  for (const item of items) {
    // Include conservative per-argument quoting and separator overhead.
    const itemBytes = Buffer.byteLength(item, "utf8") + 16;
    if (current.length > 0 && (current.length >= maxItems || currentBytes + itemBytes > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += itemBytes;
  }

  if (current.length > 0) chunks.push(current);
  return chunks;
}

export function buildTerminatedArgChunks(
  prefixArgs: ReadonlyArray<string>,
  items: ReadonlyArray<string>,
  options: {
    readonly terminator?: boolean;
    readonly maxBytes?: number;
    readonly maxItems?: number;
  } = {},
): Array<Array<string>> {
  if (items.length === 0) return [];
  const terminator = options.terminator ?? true;
  const normalized = terminator ? items.map(normalizeRepoPath) : items.map(safePositionalPath);
  const prefixBytes = prefixArgs.reduce(
    (sum, arg) => sum + Buffer.byteLength(arg, "utf8") + 16,
    terminator ? 16 : 0,
  );
  const budget = Math.max(256, (options.maxBytes ?? DEFAULT_MAX_ARGV_BYTES) - prefixBytes);
  return chunkArgv(normalized, {
    maxBytes: budget,
    ...(options.maxItems === undefined ? {} : { maxItems: options.maxItems }),
  }).map((chunk) => (terminator ? [...prefixArgs, "--", ...chunk] : [...prefixArgs, ...chunk]));
}

export function chunkRegexAlternation(
  patterns: ReadonlyArray<string>,
  maxBytes = 12_000,
): Array<string> {
  if (patterns.length === 0) return [];
  const budget = Math.max(1, maxBytes);
  const chunks: Array<string> = [];
  let current: Array<string> = [];
  let currentBytes = 0;

  for (const pattern of patterns) {
    const added = Buffer.byteLength(pattern, "utf8") + (current.length > 0 ? 1 : 0);
    if (current.length > 0 && currentBytes + added > budget) {
      chunks.push(current.join("|"));
      current = [pattern];
      currentBytes = Buffer.byteLength(pattern, "utf8");
    } else {
      current.push(pattern);
      currentBytes += added;
    }
  }
  if (current.length > 0) chunks.push(current.join("|"));
  return chunks;
}

/**
 * Strips line/block comments and trailing commas from JSONC without mangling strings
 * such as `"~/*": ["./src/*"]`.
 */
export function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let escaped = false;

  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }

  let cleaned = "";
  inString = false;
  escaped = false;
  for (let idx = 0; idx < out.length; idx += 1) {
    const ch = out[idx]!;
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let look = idx + 1;
      while (look < out.length && /\s/.test(out[look]!)) look += 1;
      if (out[look] === "}" || out[look] === "]") continue;
    }
    cleaned += ch;
  }

  return cleaned;
}

const parseJsoncObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(stripJsonCommentsAndTrailingCommas(text));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
};

export interface PathAliasRule {
  readonly prefix: string;
  readonly target: string;
  readonly exact: boolean;
  /** Repo-relative directory limiting this alias (undefined means workspace-wide). */
  readonly scopeDir?: string;
  readonly source: string;
}

export interface TypecheckProject {
  readonly dir: string;
  readonly name: string | undefined;
  readonly tsconfigPath: string;
  readonly extendsFiles: ReadonlyArray<string>;
  readonly includeTargets: ReadonlyArray<string>;
  readonly excludeTargets: ReadonlyArray<string>;
  readonly isAstro: boolean;
  readonly pathAliases: ReadonlyArray<PathAliasRule>;
}

export interface TypecheckSurface {
  readonly rootConfigs: ReadonlyArray<string>;
  readonly workspaceDirs: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<TypecheckProject>;
}

const readWorkspaceDirs = (root: string): Array<string> => {
  const workspaceFile = NodePath.join(root, "pnpm-workspace.yaml");
  if (!NodeFS.existsSync(workspaceFile)) return [];
  const patterns: Array<string> = [];
  let inPackages = false;
  for (const line of NodeFS.readFileSync(workspaceFile, "utf8").split(/\r?\n/)) {
    if (/^\S/.test(line)) inPackages = line.startsWith("packages:");
    const entry = inPackages ? line.match(/^\s+-\s+["']?([^"'\s#]+)/) : null;
    if (entry?.[1]) patterns.push(entry[1]);
  }
  const dirs = new Set<string>();
  for (const pattern of patterns) {
    if (pattern.startsWith("!")) continue;
    if (pattern.endsWith("/*")) {
      const parent = pattern.slice(0, -2);
      const absParent = NodePath.join(root, parent);
      if (!NodeFS.existsSync(absParent)) continue;
      for (const entry of NodeFS.readdirSync(absParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        dirs.add(normalizeRepoPath(NodePath.posix.join(parent, entry.name)));
      }
    } else if (NodeFS.existsSync(NodePath.join(root, pattern))) {
      dirs.add(normalizeRepoPath(pattern));
    }
  }
  return [...dirs].sort();
};

const toRepoRelative = (root: string, absPath: string): string | undefined => {
  const rel = normalizeRepoPath(NodePath.relative(root, absPath));
  if (rel === "" || rel.startsWith("../") || rel === ".." || NodePath.isAbsolute(rel)) {
    return undefined;
  }
  return rel;
};

const resolveRelativeConfigTarget = (
  root: string,
  baseDirAbs: string,
  entry: string,
): string | undefined => {
  const abs = NodePath.resolve(baseDirAbs, entry);
  return toRepoRelative(root, abs);
};

const collectExtendsChain = (
  root: string,
  tsconfigAbsPath: string,
  visited = new Set<string>(),
): { readonly extendsFiles: Array<string>; readonly isAstro: boolean } => {
  const canonical = NodePath.resolve(tsconfigAbsPath);
  if (visited.has(canonical)) return { extendsFiles: [], isAstro: false };
  visited.add(canonical);
  if (!NodeFS.existsSync(canonical)) return { extendsFiles: [], isAstro: false };
  const parsed = parseJsoncObject(NodeFS.readFileSync(canonical, "utf8"));
  if (!parsed) return { extendsFiles: [], isAstro: false };

  const rawExtends = parsed.extends;
  const extendsList =
    typeof rawExtends === "string"
      ? [rawExtends]
      : Array.isArray(rawExtends)
        ? rawExtends.filter((item): item is string => typeof item === "string")
        : [];

  const extendsFiles: Array<string> = [];
  let isAstro = false;
  const dirAbs = NodePath.dirname(canonical);

  for (const ext of extendsList) {
    if (ext.startsWith("astro/")) isAstro = true;
    if (!ext.startsWith(".")) continue;
    const candidate = ext.endsWith(".json")
      ? NodePath.resolve(dirAbs, ext)
      : NodePath.resolve(dirAbs, `${ext}.json`);
    const resolved = NodeFS.existsSync(candidate) ? candidate : NodePath.resolve(dirAbs, ext);
    const rel = toRepoRelative(root, resolved);
    if (rel !== undefined) {
      extendsFiles.push(rel);
      const nested = collectExtendsChain(root, resolved, visited);
      extendsFiles.push(...nested.extendsFiles);
      if (nested.isAstro) isAstro = true;
    }
  }

  return { extendsFiles: [...new Set(extendsFiles)].sort(), isAstro };
};

const extractTsconfigPathAliases = (
  root: string,
  tsconfigAbsPath: string,
  scopeDir: string | undefined,
  parsed: Record<string, unknown>,
): Array<PathAliasRule> => {
  const compilerOptions = parsed.compilerOptions;
  if (
    compilerOptions === null ||
    typeof compilerOptions !== "object" ||
    Array.isArray(compilerOptions)
  ) {
    return [];
  }
  const opts = compilerOptions as Record<string, unknown>;
  const paths = opts.paths;
  if (paths === null || typeof paths !== "object" || Array.isArray(paths)) return [];
  const baseDirAbs =
    typeof opts.baseUrl === "string"
      ? NodePath.resolve(NodePath.dirname(tsconfigAbsPath), opts.baseUrl)
      : NodePath.dirname(tsconfigAbsPath);
  const sourceRel = toRepoRelative(root, tsconfigAbsPath) ?? "tsconfig.json";

  const rules: Array<PathAliasRule> = [];
  for (const [pattern, rawTargets] of Object.entries(paths as Record<string, unknown>)) {
    if (!Array.isArray(rawTargets)) continue;
    for (const rawTarget of rawTargets) {
      if (typeof rawTarget !== "string") continue;
      if (rawTarget.includes("node_modules")) continue;
      const wildcard = pattern.endsWith("/*") && rawTarget.endsWith("/*");
      const cleanPattern = wildcard ? pattern.slice(0, -1) : pattern;
      const cleanTarget = wildcard ? rawTarget.slice(0, -1) : rawTarget;
      const resolvedTarget = resolveRelativeConfigTarget(root, baseDirAbs, cleanTarget);
      if (resolvedTarget === undefined) continue;
      rules.push({
        prefix: cleanPattern,
        target: wildcard ? `${resolvedTarget.replace(/\/$/, "")}/` : resolvedTarget,
        exact: !wildcard,
        ...(scopeDir === undefined ? {} : { scopeDir }),
        source: sourceRel,
      });
    }
  }
  return rules;
};

export function discoverTypecheckSurface(root: string): TypecheckSurface {
  const workspaceDirs = readWorkspaceDirs(root);
  const rootConfigs = new Set<string>();
  for (const name of NodeFS.readdirSync(root)) {
    if (/^tsconfig(?:\.[^.]+)?\.json$/.test(name)) rootConfigs.add(name);
  }
  for (const fixed of ["pnpm-workspace.yaml", "vite.config.ts"]) {
    if (NodeFS.existsSync(NodePath.join(root, fixed))) rootConfigs.add(fixed);
  }

  const projects: Array<TypecheckProject> = [];
  for (const dir of workspaceDirs) {
    const absDir = NodePath.join(root, dir);
    if (!NodeFS.existsSync(absDir)) continue;
    const manifestPath = NodePath.join(absDir, "package.json");
    let pkgName: string | undefined;
    if (NodeFS.existsSync(manifestPath)) {
      const manifest = parseJsoncObject(NodeFS.readFileSync(manifestPath, "utf8"));
      if (typeof manifest?.name === "string") pkgName = manifest.name;
    }

    const tsconfigNames = NodeFS.readdirSync(absDir)
      .filter((entry) => /^tsconfig(?:\.[^.]+)?\.json$/.test(entry))
      .sort();

    for (const tsconfigName of tsconfigNames) {
      const tsconfigAbs = NodePath.join(absDir, tsconfigName);
      const parsed = parseJsoncObject(NodeFS.readFileSync(tsconfigAbs, "utf8"));
      if (!parsed) continue;
      const tsconfigPath = normalizeRepoPath(NodePath.posix.join(dir, tsconfigName));
      const { extendsFiles, isAstro } = collectExtendsChain(root, tsconfigAbs);

      const rawInclude = Array.isArray(parsed.include)
        ? parsed.include.filter((item): item is string => typeof item === "string")
        : [];
      const rawFiles = Array.isArray(parsed.files)
        ? parsed.files.filter((item): item is string => typeof item === "string")
        : [];
      const rawExclude = Array.isArray(parsed.exclude)
        ? parsed.exclude.filter((item): item is string => typeof item === "string")
        : [];

      const includeTargets: Array<string> = [];
      if (rawInclude.length === 0 && rawFiles.length === 0) {
        includeTargets.push(dir);
      } else {
        for (const entry of [...rawInclude, ...rawFiles]) {
          const resolved = resolveRelativeConfigTarget(root, absDir, entry);
          if (resolved !== undefined) includeTargets.push(resolved);
        }
      }

      const excludeTargets: Array<string> = [];
      for (const entry of rawExclude) {
        const resolved = resolveRelativeConfigTarget(root, absDir, entry);
        if (resolved !== undefined) excludeTargets.push(resolved);
      }

      const pathAliases = extractTsconfigPathAliases(root, tsconfigAbs, dir, parsed);
      projects.push({
        dir,
        name: pkgName,
        tsconfigPath,
        extendsFiles,
        includeTargets: [...new Set(includeTargets)].sort(),
        excludeTargets: [...new Set(excludeTargets)].sort(),
        isAstro,
        pathAliases,
      });
    }
  }

  return {
    rootConfigs: [...rootConfigs].sort(),
    workspaceDirs,
    projects,
  };
}

const globToRegExp = (pattern: string): RegExp => {
  let regex = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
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

export function matchesTsconfigTarget(file: string, target: string): boolean {
  const normFile = normalizeRepoPath(file);
  const normTarget = normalizeRepoPath(target).replace(/\/$/, "");
  if (normTarget.includes("*") || normTarget.includes("?")) {
    return globToRegExp(normTarget).test(normFile);
  }
  return normFile === normTarget || normFile.startsWith(`${normTarget}/`);
}

export interface WorkspacePackageInfo {
  readonly name: string;
  readonly dir: string;
  readonly deps: ReadonlyArray<string>;
}

export interface TypecheckPlan {
  readonly runWorkspaceWide: boolean;
  readonly runAstroCheck: boolean;
  readonly matchedProjectDirs: ReadonlyArray<string>;
  readonly checkPaths: ReadonlyArray<string>;
}

export function resolveTypecheckPlan(input: {
  readonly changedFiles: ReadonlyArray<string>;
  readonly presentCodeFiles: ReadonlyArray<string>;
  readonly surface: TypecheckSurface;
  readonly packages: ReadonlyArray<WorkspacePackageInfo>;
  readonly affectedPackages: ReadonlyArray<string>;
}): TypecheckPlan {
  const { changedFiles, presentCodeFiles, surface, packages, affectedPackages } = input;
  const rootConfigSet = new Set(surface.rootConfigs);
  let runWorkspaceWide = changedFiles.some(
    (file) => rootConfigSet.has(normalizeRepoPath(file)) || file === "package.json",
  );

  const matchedDirs = new Set<string>();
  const matchedPkgNames = new Set<string>(affectedPackages);
  let runAstroCheck = affectedPackages.includes("@n9tools/marketing");

  for (const project of surface.projects) {
    const projectMatched = changedFiles.some((rawFile) => {
      const file = normalizeRepoPath(rawFile);
      if (file === project.tsconfigPath || project.extendsFiles.includes(file)) return true;
      if (project.excludeTargets.some((pattern) => matchesTsconfigTarget(file, pattern))) {
        return false;
      }
      return project.includeTargets.some((pattern) => matchesTsconfigTarget(file, pattern));
    });
    if (!projectMatched) continue;
    matchedDirs.add(project.dir);
    if (project.name !== undefined) matchedPkgNames.add(project.name);
    if (project.isAstro) runAstroCheck = true;
  }

  // Propagate matched packages to workspace dependents so downstream callers are checked too.
  let grew = true;
  while (grew) {
    grew = false;
    for (const pkg of packages) {
      if (!matchedPkgNames.has(pkg.name) && pkg.deps.some((dep) => matchedPkgNames.has(dep))) {
        matchedPkgNames.add(pkg.name);
        grew = true;
      }
    }
  }

  for (const pkg of packages) {
    if (matchedPkgNames.has(pkg.name)) {
      matchedDirs.add(pkg.dir);
      if (pkg.name === "@n9tools/marketing") runAstroCheck = true;
    }
  }

  const astroDirs = new Set(surface.projects.filter((p) => p.isAstro).map((p) => p.dir));
  const nonAstroPackageDirs = packages.map((pkg) => pkg.dir).filter((dir) => !astroDirs.has(dir));
  const matchedNonAstroDirs = [...matchedDirs].filter((dir) => !astroDirs.has(dir)).sort();
  const matchedAstroDirs = [...matchedDirs].filter((dir) => astroDirs.has(dir)).sort();

  if (nonAstroPackageDirs.length > 0 && nonAstroPackageDirs.every((dir) => matchedDirs.has(dir))) {
    runWorkspaceWide = true;
  }

  const standaloneCode = presentCodeFiles
    .map(normalizeRepoPath)
    .filter(
      (file) =>
        !matchedNonAstroDirs.some((dir) => file.startsWith(`${dir}/`)) &&
        ![...astroDirs].some((dir) => file.startsWith(`${dir}/`)),
    );

  const checkPaths = runWorkspaceWide
    ? []
    : [...new Set([...matchedNonAstroDirs, ...matchedAstroDirs, ...standaloneCode])].sort();

  return {
    runWorkspaceWide,
    runAstroCheck,
    matchedProjectDirs: [...matchedDirs].sort(),
    checkPaths,
  };
}

export function extractViteAliases(root: string, viteConfigRelPath: string): Array<PathAliasRule> {
  const absConfig = NodePath.join(root, viteConfigRelPath);
  if (!NodeFS.existsSync(absConfig)) return [];
  const text = NodeFS.readFileSync(absConfig, "utf8");
  const configDir = NodePath.dirname(absConfig);
  const scopeDir =
    NodePath.dirname(normalizeRepoPath(viteConfigRelPath)) === "."
      ? undefined
      : NodePath.dirname(normalizeRepoPath(viteConfigRelPath));

  const rules: Array<PathAliasRule> = [];
  const resolveBlockPattern = /resolve\s*:\s*\{[\s\S]*?alias\s*:\s*(\{[\s\S]*?\}|\[[\s\S]*?\])/gu;

  for (const blockMatch of text.matchAll(resolveBlockPattern)) {
    const aliasLiteral = blockMatch[1];
    if (!aliasLiteral) continue;

    if (aliasLiteral.startsWith("{")) {
      // Matches `"~": NodeURL.fileURLToPath(new URL("./apps/web/src", import.meta.url))`
      const urlEntry =
        /["']([^"']+)["']\s*:\s*[^,\n}]*new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/gu;
      for (const m of aliasLiteral.matchAll(urlEntry)) {
        const key = m[1];
        const rawPath = m[2];
        if (!key || !rawPath) continue;
        const resolved = resolveRelativeConfigTarget(root, configDir, rawPath);
        if (resolved === undefined) continue;
        rules.push({
          prefix: key.endsWith("/") ? key : `${key}/`,
          target: `${resolved.replace(/\/$/, "")}/`,
          exact: false,
          ...(scopeDir === undefined ? {} : { scopeDir }),
          source: normalizeRepoPath(viteConfigRelPath),
        });
      }

      // Matches `"~": path.resolve(..., "./apps/web/src")` or `"~": "./apps/web/src"`
      const directEntry =
        /["']([^"']+)["']\s*:\s*(?:[A-Za-z0-9_$.]+\.resolve\(\s*(?:__dirname|import\.meta\.dirname)\s*,\s*)?["'](\.[^"']+)["']/gu;
      for (const m of aliasLiteral.matchAll(directEntry)) {
        const key = m[1];
        const rawPath = m[2];
        if (!key || !rawPath) continue;
        const resolved = resolveRelativeConfigTarget(root, configDir, rawPath);
        if (resolved === undefined) continue;
        rules.push({
          prefix: key.endsWith("/") ? key : `${key}/`,
          target: `${resolved.replace(/\/$/, "")}/`,
          exact: false,
          ...(scopeDir === undefined ? {} : { scopeDir }),
          source: normalizeRepoPath(viteConfigRelPath),
        });
      }
    } else if (aliasLiteral.startsWith("[")) {
      const arrayEntry =
        /find\s*:\s*["']([^"']+)["']\s*,\s*replacement\s*:\s*(?:[^,\n}]*new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)|["'](\.[^"']+)["'])/gu;
      for (const m of aliasLiteral.matchAll(arrayEntry)) {
        const key = m[1];
        const rawPath = m[2] ?? m[3];
        if (!key || !rawPath) continue;
        const resolved = resolveRelativeConfigTarget(root, configDir, rawPath);
        if (resolved === undefined) continue;
        rules.push({
          prefix: key.endsWith("/") ? key : `${key}/`,
          target: `${resolved.replace(/\/$/, "")}/`,
          exact: false,
          ...(scopeDir === undefined ? {} : { scopeDir }),
          source: normalizeRepoPath(viteConfigRelPath),
        });
      }
    }
  }

  return rules;
}

const extractExportTargetStrings = (value: unknown): Array<string> => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(extractExportTargetStrings);
  if (value !== null && typeof value === "object") {
    return Object.values(value).flatMap(extractExportTargetStrings);
  }
  return [];
};

export function extractWorkspacePackageExportAliases(
  root: string,
  workspaceDirs: ReadonlyArray<string>,
): Array<PathAliasRule> {
  const rules: Array<PathAliasRule> = [];
  for (const dir of workspaceDirs) {
    const absDir = NodePath.join(root, dir);
    const manifestPath = NodePath.join(absDir, "package.json");
    if (!NodeFS.existsSync(manifestPath)) continue;
    const manifest = parseJsoncObject(NodeFS.readFileSync(manifestPath, "utf8"));
    if (!manifest || typeof manifest.name !== "string" || manifest.name.length === 0) continue;
    const pkgName = manifest.name;
    const sourceRel = normalizeRepoPath(NodePath.posix.join(dir, "package.json"));

    const addTarget = (subpath: string, rawTarget: string) => {
      if (!rawTarget.startsWith(".")) return;
      if (subpath.endsWith("/*") && rawTarget.endsWith("/*")) {
        const prefixSuffix = subpath.slice(2, -1);
        const resolved = resolveRelativeConfigTarget(root, absDir, rawTarget.slice(0, -1));
        if (resolved === undefined) return;
        rules.push({
          prefix: `${pkgName}/${prefixSuffix}`,
          target: `${resolved.replace(/\/$/, "")}/`,
          exact: false,
          source: sourceRel,
        });
        return;
      }
      if (subpath.includes("*") || rawTarget.includes("*")) return;
      const specifier = subpath === "." ? pkgName : `${pkgName}/${subpath.replace(/^\.\//, "")}`;
      const resolved = resolveRelativeConfigTarget(root, absDir, rawTarget);
      if (resolved === undefined) return;
      rules.push({
        prefix: specifier,
        target: resolved,
        exact: true,
        source: sourceRel,
      });
    };

    const rawExports = manifest.exports;
    if (typeof rawExports === "string") {
      addTarget(".", rawExports);
    } else if (
      rawExports !== null &&
      typeof rawExports === "object" &&
      !Array.isArray(rawExports)
    ) {
      const entries = Object.entries(rawExports as Record<string, unknown>);
      const hasSubpathKeys = entries.some(([key]) => key.startsWith("."));
      if (!hasSubpathKeys) {
        for (const target of extractExportTargetStrings(rawExports)) {
          addTarget(".", target);
        }
      } else {
        for (const [subpath, value] of entries) {
          if (!subpath.startsWith(".")) continue;
          for (const target of extractExportTargetStrings(value)) {
            addTarget(subpath, target);
          }
        }
      }
    } else if (typeof manifest.main === "string" && CODE_FILE_PATTERN.test(manifest.main)) {
      const mainTarget = manifest.main.startsWith(".") ? manifest.main : `./${manifest.main}`;
      addTarget(".", mainTarget);
    }
  }
  return rules;
}

export function loadDynamicAliases(root: string, surface: TypecheckSurface): Array<PathAliasRule> {
  const rawRules: Array<PathAliasRule> = [];
  for (const project of surface.projects) {
    rawRules.push(...project.pathAliases);
  }
  rawRules.push(...extractWorkspacePackageExportAliases(root, surface.workspaceDirs));

  const viteConfigs: Array<string> = [];
  for (const ext of ["ts", "mts", "js", "mjs"]) {
    const rootCandidate = `vite.config.${ext}`;
    if (NodeFS.existsSync(NodePath.join(root, rootCandidate))) viteConfigs.push(rootCandidate);
    for (const dir of surface.workspaceDirs) {
      const candidate = `${dir}/vite.config.${ext}`;
      if (NodeFS.existsSync(NodePath.join(root, candidate))) viteConfigs.push(candidate);
    }
  }
  for (const viteConfig of viteConfigs) {
    rawRules.push(...extractViteAliases(root, viteConfig));
  }

  const seen = new Set<string>();
  const deduped: Array<PathAliasRule> = [];
  for (const rule of rawRules) {
    const key = `${rule.scopeDir ?? "*"}\0${rule.prefix}\0${rule.target}\0${rule.exact}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(rule);
  }
  return deduped;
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

// `!` is handled explicitly in `stripJsComments` so unary `!` keeps regex start while
// TS postfix non-null assertions (`expr! / 2`) keep division mode.
const REGEX_PRECEDING_PUNCT_RE = /[=(:,[&|?{};+\-*/%^~<>]/u;

const isIdentStart = (ch: string): boolean => /^[\p{ID_Start}_$]$/u.test(ch);
const isIdentPart = (ch: string): boolean => /^[\p{ID_Continue}$\u200C\u200D]$/u.test(ch);
const isLineTerminator = (ch: string): boolean =>
  ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029";

// Ident tokens cover both identifiers and keywords; only keywords that require a
// following operand/specifier must not be mistaken for a statement terminator.
const NON_STATEMENT_ENDING_IDENTS = new Set([
  "abstract",
  "as",
  "asserts",
  "await",
  "case",
  "catch",
  "class",
  "const",
  "declare",
  "default",
  "delete",
  "enum",
  "export",
  "extends",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "infer",
  "instanceof",
  "interface",
  "is",
  "keyof",
  "let",
  "module",
  "namespace",
  "new",
  "readonly",
  "satisfies",
  "switch",
  "throw",
  "try",
  "type",
  "typeof",
  "unique",
  "using",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const precedingTokenEndsExpression = (entry: {
  readonly kind: string;
  readonly value: string;
}): boolean =>
  entry.kind === "other" ||
  (entry.kind === "ident" && !NON_STATEMENT_ENDING_IDENTS.has(entry.value)) ||
  (entry.kind === "punct" && [")", "]", "}", "++", "--", "!"].includes(entry.value));

const precedingTokenEndsStatement = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  index: number,
): boolean => {
  const entry = tokens[index];
  if (entry === undefined) return false;
  if (entry.kind === "other") return true;
  if (entry.kind === "ident") {
    return !NON_STATEMENT_ENDING_IDENTS.has(entry.value) || entry.value === "else";
  }
  if (entry.kind !== "punct") return false;
  if (entry.value === "!") {
    let baseIdx = index - 1;
    while (baseIdx >= 0 && tokens[baseIdx]!.kind === "punct" && tokens[baseIdx]!.value === "!") {
      baseIdx -= 1;
    }
    const base = tokens[baseIdx];
    return base !== undefined && precedingTokenEndsExpression(base);
  }
  return [")", "]", "}", "++", "--"].includes(entry.value);
};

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
const isJsxNameStart = (ch: string): boolean => /^[\p{ID_Start}_$]$/u.test(ch);
const isJsxNamePart = (ch: string): boolean => /^[\p{ID_Continue}_$]$/u.test(ch);

const skipJsTriviaAt = (source: string, start: number): number => {
  let k = start;
  while (k < source.length) {
    const ch = source[k]!;
    if (isLineTerminator(ch) || /\s/u.test(ch)) {
      k += 1;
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
    break;
  }
  return k;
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

const skipBalancedBracesAt = (text: string, openBraceIdx: number, isTsx = false): number => {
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
      k = skipTemplateLiteralAt(text, k, isTsx);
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
      const jsxEnd = skipJsxElementAt(text, k, true);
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

const sourceParenGroupFollowedByArrow = (source: string, openParenIdx: number): boolean => {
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
      const jsxEnd = skipJsxElementAt(source, k, true);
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

const skipTemplateLiteralAt = (text: string, start: number, isTsx = false): number => {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") return i + 1;
    if (ch === "$" && text[i + 1] === "{") {
      i = skipBalancedBracesAt(text, i + 1, isTsx);
      continue;
    }
    i += 1;
  }
  return text.length;
};

const isJsxValueStartChar = (ch: string): boolean => "=(,:?![&|;{><~%^/+.-*".includes(ch);

const JSX_VALUE_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "yield",
  "typeof",
  "void",
  "delete",
  "await",
  "new",
  "in",
  "instanceof",
  "case",
  "of",
  "else",
  "do",
  "default",
  "as",
  "satisfies",
]);

export const isJsxValueStartBefore = (
  source: string,
  idx: number,
  lastSignificant: string | symbol,
  isTsx = true,
): boolean => {
  if (typeof lastSignificant !== "string") return false;
  if (isJsxValueStartChar(lastSignificant)) return true;
  if (lastSignificant === "+" || lastSignificant === "-" || lastSignificant === "*") {
    return true;
  }
  const p = previousSignificantTextIndex(source, idx, isTsx);
  if (p < 0) return false;
  const previous = charBeforeCodePoint(source, p);
  if (previous === "'" || previous === '"' || previous === "`") return false;
  if (isIdentPart(previous)) {
    const startAt = identifierStartEndingAt(source, p);
    return JSX_VALUE_PRECEDING_KEYWORDS.has(source.slice(startAt, p + 1));
  }
  if (previous === "*") {
    const q = previousSignificantTextIndex(source, p, isTsx);
    if (q < 0 || !isIdentPart(charBeforeCodePoint(source, q))) return false;
    const wordStart = identifierStartEndingAt(source, q);
    return source.slice(wordStart, q + 1) === "yield";
  }
  if (previous === "+" || previous === "-") return true;
  if (previous === ">") return p > 0 && source[p - 1] === "=";
  if (previous === ")") {
    const open = findMatchingOpenParenBackwardInText(source, p, isTsx);
    if (open < 0) return false;
    const q = previousSignificantTextIndex(source, open, isTsx);
    if (q < 0 || !isIdentPart(charBeforeCodePoint(source, q))) return false;
    const wordStart = identifierStartEndingAt(source, q);
    const word = source.slice(wordStart, q + 1);
    return JSX_VALUE_PRECEDING_KEYWORDS.has(word) || ["if", "while", "for", "with"].includes(word);
  }
  if (previous === "}") {
    const openBrace = findMatchingOpenBraceBackwardInText(
      source,
      p,
      REGEX_PRECEDING_KEYWORDS,
      isTsx,
    );
    if (openBrace < 0) return false;
    const beforeBrace = previousSignificantTextIndex(source, openBrace, isTsx);
    if (beforeBrace < 0 || source[beforeBrace] !== ")") return false;
    const openParen = findMatchingOpenParenBackwardInText(source, beforeBrace, isTsx);
    if (openParen < 0) return false;
    const beforeParen = previousSignificantTextIndex(source, openParen, isTsx);
    if (beforeParen < 0 || !isIdentPart(charBeforeCodePoint(source, beforeParen))) return false;
    const sAt = identifierStartEndingAt(source, beforeParen);
    const word = source.slice(sAt, beforeParen + 1);
    return ["if", "while", "for", "with"].includes(word);
  }
  return false;
};

const skipJsxQuotedAt = (source: string, start: number): number => {
  const quote = source[start]!;
  let i = start + 1;
  while (i < source.length) {
    if (source[i] === quote) return i + 1;
    i += 1;
  }
  return source.length;
};

const skipJsxElementAt = (source: string, start: number, isTsx = false): number => {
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
        i = skipJsxQuotedAt(source, i);
        lastSignificant = ch;
        continue;
      }
      if (ch === "`") {
        i = skipTemplateLiteralAt(source, i, isTsx);
        lastSignificant = "`";
        continue;
      }
      if (ch === "{") {
        const end = skipBalancedBracesAt(source, i, isTsx);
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
        const end = skipBalancedBracesAt(source, i, isTsx);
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

const skipQuotedAt = (text: string, start: number, isTsx = false): number => {
  if (text[start] === "`") return skipTemplateLiteralAt(text, start, isTsx);
  return skipSimpleQuotedAt(text, start);
};

const isIdentifierTextChar = (ch: string): boolean =>
  ch.length > 0 && /[\p{ID_Continue}$\u200C\u200D]/u.test(ch);

const isTypePredicateTypeStartInText = (text: string, afterIsIdx: number): boolean => {
  const nextIdx = skipJsTriviaAt(text, afterIsIdx);
  if (nextIdx >= text.length) return false;
  const ch = charAtCodePoint(text, nextIdx);
  if (ch === "(") return true;
  if (ch === "-") {
    const afterMinus = skipJsTriviaAt(text, nextIdx + 1);
    if (afterMinus >= text.length) return false;
    if (/[0-9]/u.test(text[afterMinus]!)) return true;
    return text[afterMinus] === "." && /[0-9]/u.test(text[afterMinus + 1] ?? "");
  }
  if (ch === "'" || ch === '"') return true;
  if (ch === "`") {
    const end = skipTemplateLiteralAt(text, nextIdx, true);
    return end > nextIdx + 1 && text[end - 1] === "`";
  }
  if (ch === "[" || ch === "{") return nextIdx > afterIsIdx;
  if (ch === "<" || ch === "|" || ch === "&" || ch === ".") return true;
  return isIdentStart(ch) || /[0-9]/u.test(ch);
};

const hasOddBackslashRunBeforeIndex = (text: string, index: number): boolean => {
  let backslashes = 0;
  let q = index - 1;
  while (q >= 0 && text[q] === "\\") {
    backslashes += 1;
    q -= 1;
  }
  return backslashes % 2 === 1;
};

const activeTemplateOpeningChecks = new Set<number>();

const skipTemplateLiteralOpeningBackwardInText = (
  text: string,
  closeQuoteIdx: number,
  isTsx = false,
): number => {
  if (activeTemplateOpeningChecks.has(closeQuoteIdx)) return -1;
  activeTemplateOpeningChecks.add(closeQuoteIdx);
  try {
    let found = -1;
    for (let p = closeQuoteIdx - 1; p >= 0; p -= 1) {
      if (text[p] !== "`") continue;
      if (hasOddBackslashRunBeforeIndex(text, p)) continue;
      if (skipTemplateLiteralAt(text, p, isTsx) === closeQuoteIdx + 1) found = p;
    }
    return found;
  } finally {
    activeTemplateOpeningChecks.delete(closeQuoteIdx);
  }
};

const skipQuotedBackwardInText = (text: string, closeQuoteIdx: number, isTsx = false): number => {
  const quote = text[closeQuoteIdx]!;
  if (quote === "`") return skipTemplateLiteralOpeningBackwardInText(text, closeQuoteIdx, isTsx);
  let p = closeQuoteIdx - 1;
  while (p >= 0) {
    const ch = charBeforeCodePoint(text, p);
    if (isLineTerminator(ch)) {
      const terminatorStart = ch === "\n" && p > 0 && text[p - 1] === "\r" ? p - 1 : p;
      if (!hasOddBackslashRunBeforeIndex(text, terminatorStart)) return -1;
      p -= 1;
      continue;
    }
    if (ch === quote && !hasOddBackslashRunBeforeIndex(text, p)) return p;
    p -= 1;
  }
  return -1;
};

const skipBalancedAngleGroupAt = (text: string, ltIdx: number): number => {
  if (text[ltIdx] !== "<") return -1;
  let depth = 1;
  let p = ltIdx + 1;
  while (p < text.length) {
    const ch = text[p]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      p = skipQuotedAt(text, p, true);
      continue;
    }
    if (ch === "/" && text[p + 1] === "/") {
      p += 2;
      while (p < text.length && !isLineTerminator(text[p]!)) p += 1;
      continue;
    }
    if (ch === "/" && text[p + 1] === "*") {
      const close = text.indexOf("*/", p + 2);
      p = close < 0 ? text.length : close + 2;
      continue;
    }
    if (ch === "=" && text[p + 1] === ">") {
      p += 2;
      continue;
    }
    if (ch === "<") depth += 1;
    else if (ch === ">") {
      depth -= 1;
      if (depth === 0) return p + 1;
    }
    p += 1;
  }
  return -1;
};

const isTypeAliasDeclarationAt = (text: string, afterTypeIdx: number): boolean => {
  let p = skipJsTriviaAt(text, afterTypeIdx);
  if (!isIdentStart(charAtCodePoint(text, p))) return false;
  p += charAtCodePoint(text, p).length;
  while (p < text.length) {
    const cp = charAtCodePoint(text, p);
    if (!isIdentPart(cp)) break;
    p += cp.length;
  }
  p = skipJsTriviaAt(text, p);
  if (text[p] === "<") {
    p = skipBalancedAngleGroupAt(text, p);
    if (p < 0) return false;
    p = skipJsTriviaAt(text, p);
  }
  return text[p] === "=" && text[p + 1] !== "=" && text[p + 1] !== ">";
};

const readWordAtText = (
  text: string,
  start: number,
): { readonly end: number; readonly word: string } => {
  let p = start;
  while (p < text.length) {
    const cp = charAtCodePoint(text, p);
    if (!isIdentPart(cp)) break;
    p += cp.length;
  }
  return { end: p, word: text.slice(start, p) };
};

const findInterfaceBodyBraceIndex = (text: string, afterInterfaceIdx: number): number => {
  let p = skipJsTriviaAt(text, afterInterfaceIdx);
  if (!isIdentStart(charAtCodePoint(text, p))) return -1;
  p = readWordAtText(text, p).end;
  p = skipJsTriviaAt(text, p);
  if (text[p] === "<") {
    p = skipBalancedAngleGroupAt(text, p);
    if (p < 0) return -1;
    p = skipJsTriviaAt(text, p);
  }
  if (isIdentStart(charAtCodePoint(text, p))) {
    const headerWord = readWordAtText(text, p);
    if (headerWord.word !== "extends") return text[p] === "{" ? p : -1;
    p = skipJsTriviaAt(text, headerWord.end);
    let expectType = true;
    let angleDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (p < text.length) {
      const ch = text[p]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        p = skipQuotedAt(text, p, true);
        if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectType = false;
        continue;
      }
      if (ch === "/" && text[p + 1] === "/") {
        p += 2;
        while (p < text.length && !isLineTerminator(text[p]!)) p += 1;
        continue;
      }
      if (ch === "/" && text[p + 1] === "*") {
        const close = text.indexOf("*/", p + 2);
        p = close < 0 ? text.length : close + 2;
        continue;
      }
      if (ch === "=" && text[p + 1] === ">") {
        p += 2;
        if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectType = false;
        continue;
      }
      if (ch === "<") {
        angleDepth += 1;
        p += 1;
        continue;
      }
      if (ch === ">" && angleDepth > 0) {
        angleDepth -= 1;
        p += 1;
        if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) expectType = false;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        p += 1;
        continue;
      }
      if (ch === ")" && parenDepth > 0) {
        parenDepth -= 1;
        p += 1;
        if (parenDepth === 0 && angleDepth === 0 && bracketDepth === 0) expectType = false;
        continue;
      }
      if (ch === "[") {
        bracketDepth += 1;
        p += 1;
        continue;
      }
      if (ch === "]" && bracketDepth > 0) {
        bracketDepth -= 1;
        p += 1;
        if (bracketDepth === 0 && angleDepth === 0 && parenDepth === 0) expectType = false;
        continue;
      }
      if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        if (ch === "{") {
          if (!expectType) return p;
          const close = skipBalancedBracesAt(text, p, true);
          if (close >= text.length) return -1;
          p = skipJsTriviaAt(text, close);
          expectType = false;
          continue;
        }
        if (ch === "," || ch === "&" || ch === "|") {
          expectType = true;
          p += 1;
          continue;
        }
        if (ch === ".") {
          p += 1;
          continue;
        }
        if (isIdentStart(charAtCodePoint(text, p))) {
          p = readWordAtText(text, p).end;
          expectType = false;
          continue;
        }
      }
      p += 1;
    }
    return -1;
  }
  return text[p] === "{" ? p : -1;
};
const isTsxGenericParameterListAt = (text: string, ltIdx: number): boolean => {
  if (text[ltIdx] !== "<") return false;
  const scanTypeExpression = (start: number): number => {
    let p = start;
    let angle = 0;
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let sawToken = false;
    while (p < text.length) {
      const ch = text[p]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        p = skipQuotedAt(text, p, true);
        sawToken = true;
        continue;
      }
      if (ch === "/" && (text[p + 1] === "/" || text[p + 1] === "*")) {
        p = skipJsTriviaAt(text, p);
        continue;
      }
      if (isLineTerminator(ch) || /\s/u.test(ch)) {
        p += 1;
        continue;
      }
      if (ch === "=" && text[p + 1] === ">") {
        p += 2;
        sawToken = true;
        continue;
      }
      if (angle === 0 && paren === 0 && bracket === 0 && brace === 0) {
        if (ch === "," || ch === ">" || ch === "=") break;
        if (ch === ")" || ch === "]" || ch === "}") return -1;
      }
      if (ch === "<") {
        angle += 1;
        sawToken = true;
        p += 1;
        continue;
      }
      if (ch === ">") {
        if (angle > 0) {
          angle -= 1;
          sawToken = true;
          p += 1;
          continue;
        }
        return -1;
      }
      if (ch === "(") {
        paren += 1;
        sawToken = true;
        p += 1;
        continue;
      }
      if (ch === ")") {
        if (paren === 0) return -1;
        paren -= 1;
        sawToken = true;
        p += 1;
        continue;
      }
      if (ch === "[") {
        bracket += 1;
        sawToken = true;
        p += 1;
        continue;
      }
      if (ch === "]") {
        if (bracket === 0) return -1;
        bracket -= 1;
        sawToken = true;
        p += 1;
        continue;
      }
      if (ch === "{") {
        brace += 1;
        sawToken = true;
        p += 1;
        continue;
      }
      if (ch === "}") {
        if (brace === 0) return -1;
        brace -= 1;
        sawToken = true;
        p += 1;
        continue;
      }
      sawToken = true;
      p += 1;
    }
    if (angle !== 0 || paren !== 0 || bracket !== 0 || brace !== 0) return -1;
    return sawToken ? p : -1;
  };
  let j = skipJsTriviaAt(text, ltIdx + 1);
  if (text[j] === ">") return false;
  let hasMarker = false;
  while (j < text.length) {
    j = skipJsTriviaAt(text, j);
    if (isIdentStart(charAtCodePoint(text, j))) {
      const constWord = readWordAtText(text, j);
      if (constWord.word === "const") {
        const after = skipJsTriviaAt(text, constWord.end);
        if (isIdentStart(charAtCodePoint(text, after))) j = after;
      }
    }
    if (!isIdentStart(charAtCodePoint(text, j))) return false;
    const nameWord = readWordAtText(text, j);
    j = skipJsTriviaAt(text, nameWord.end);
    if (isIdentStart(charAtCodePoint(text, j))) {
      const afterWord = readWordAtText(text, j);
      if (afterWord.word === "extends") {
        const typeEnd = scanTypeExpression(skipJsTriviaAt(text, afterWord.end));
        if (typeEnd < 0) return false;
        hasMarker = true;
        j = skipJsTriviaAt(text, typeEnd);
      }
    }
    if (text[j] === "=" && text[j + 1] !== ">" && text[j + 1] !== "=") {
      const typeEnd = scanTypeExpression(skipJsTriviaAt(text, j + 1));
      if (typeEnd < 0) return false;
      hasMarker = true;
      j = skipJsTriviaAt(text, typeEnd);
    }
    if (text[j] === ",") {
      hasMarker = true;
      j = skipJsTriviaAt(text, j + 1);
      if (text[j] === ">") return hasMarker;
      continue;
    }
    if (text[j] === ">") return hasMarker;
    return false;
  }
  return false;
};

interface RealCommentScan {
  readonly blockCommentOpens: Set<number>;
  readonly lineCommentStarts: Array<number>;
}

type CollectorBraceKind = "block" | "expression" | "jsxExpr" | "jsxTagExpr";

interface CollectorParenFrame {
  readonly control: string | null;
  readonly isFunctionParams: boolean;
  readonly functionIsExpression: boolean;
  forOfKeywordSeen: boolean;
}

const collectRealComments = (text: string, isTsx = false): RealCommentScan => {
  const opens = new Set<number>();
  const lineCommentStarts: Array<number> = [];
  let i = 0;
  let mode: "code" | "template" | "jsxText" | "jsxTag" = "code";
  const templateReturnModes: Array<"code" | "jsxTag"> = [];
  const jsxTagStack: Array<{
    angleDepth: number;
    readonly closing: boolean;
    readonly returnMode: "code" | "jsxText";
    lastSignificantChar: string;
  }> = [];
  const jsxElementStack: Array<"code" | "jsxText"> = [];
  let bracketDepth = 0;
  let currentLine = 1;
  let sawLineBreak = false;
  let typeRegion: {
    kind: "alias" | "interface";
    baseBrace: number;
    baseParen: number;
    baseBracket: number;
    angleDepth: number;
    enteredBody: boolean;
    bodyStart: number | null;
  } | null = null;
  let canStartRegex = true;
  let lastSigKind: "ident" | "punct" | "other" | null = null;
  const controlStack: Array<CollectorParenFrame> = [];
  const templateBraceDepths: Array<number> = [];
  const braceKindStack: Array<CollectorBraceKind> = [];
  const tokenHistory: Array<{
    readonly kind: "ident" | "punct" | "other";
    readonly value: string;
    readonly line: number;
  }> = [];
  const pushHistory = (kind: "ident" | "punct" | "other", value: string) => {
    tokenHistory.push({ kind, value, line: currentLine });
    if (tokenHistory.length > 32) tokenHistory.shift();
  };
  const advanceLineStateAcross = (start: number, end: number) => {
    for (let k = start; k < end; k += 1) {
      if (isLineTerminator(text[k]!)) {
        sawLineBreak = true;
        currentLine += 1;
      }
    }
  };

  const isStatementColonInHistory = (colonIdx: number): boolean => {
    const topKind = braceKindStack[braceKindStack.length - 1];
    if (topKind !== undefined && topKind !== "block") return false;
    const label = tokenHistory[colonIdx - 1];
    if (label?.kind === "ident" && label.value === "default") return true;
    let parenDepth = 0;
    let bracketDepthScan = 0;
    let braceDepthScan = 0;
    let nestedColons = 0;
    for (let scan = colonIdx - 1; scan >= 0; scan -= 1) {
      const tok = tokenHistory[scan]!;
      if (tok.kind === "punct") {
        if (tok.value === ")") {
          parenDepth += 1;
        } else if (tok.value === "(") {
          if (parenDepth === 0) break;
          parenDepth -= 1;
        } else if (tok.value === "]") {
          bracketDepthScan += 1;
        } else if (tok.value === "[") {
          if (bracketDepthScan === 0) break;
          bracketDepthScan -= 1;
        } else if (tok.value === "}") {
          braceDepthScan += 1;
        } else if (tok.value === "{") {
          if (braceDepthScan === 0) break;
          braceDepthScan -= 1;
        } else if (parenDepth === 0 && bracketDepthScan === 0 && braceDepthScan === 0) {
          if (tok.value === ";") break;
          if (tok.value === ":") {
            nestedColons += 1;
            continue;
          }
          if (tok.value === "?") {
            const nextTok = tokenHistory[scan + 1];
            const prevTok = tokenHistory[scan - 1];
            if (nextTok?.value === "." || prevTok?.value === "?" || nextTok?.value === "?") {
              continue;
            }
            if (nestedColons > 0) {
              nestedColons -= 1;
              continue;
            }
            break;
          }
        }
      } else if (
        parenDepth === 0 &&
        bracketDepthScan === 0 &&
        braceDepthScan === 0 &&
        tok.kind === "ident" &&
        tok.value === "case"
      ) {
        return true;
      }
    }
    if (label?.kind !== "ident") return false;
    if (tokenHistory[colonIdx - 2]?.value === "." || tokenHistory[colonIdx - 2]?.value === "?.")
      return false;
    const before = tokenHistory[colonIdx - 2];
    if (before === undefined) return true;
    if (before.line < label.line && precedingTokenEndsStatement(tokenHistory, colonIdx - 2))
      return true;
    if (before.kind === "punct") return [";", "{", "}", ")", ":"].includes(before.value);
    return before.kind === "ident" && before.value === "else";
  };
  const pendingClassContexts: Array<{
    readonly kind: CollectorBraceKind;
    readonly baseBrace: number;
    readonly baseParen: number;
  }> = [];
  let pendingControl: string | null = null;
  let pendingFunctionIsExpression: boolean | null = null;
  let pendingFunctionBody: {
    readonly kind: CollectorBraceKind;
    readonly baseBrace: number;
    readonly baseParen: number;
  } | null = null;

  const isDeclarationContextFromHistory = (): boolean => {
    let idx = tokenHistory.length - 1;
    while (idx >= 0) {
      const tok = tokenHistory[idx]!;
      if (
        tok.kind === "ident" &&
        (tok.value === "async" || tok.value === "declare" || tok.value === "abstract")
      ) {
        idx -= 1;
        continue;
      }
      if (tok.kind === "ident" && (tok.value === "export" || tok.value === "default")) {
        return true;
      }
      if (tok.kind === "punct") {
        if (tok.value === ":") return isStatementColonInHistory(idx);
        return tok.value === ";" || tok.value === "{" || tok.value === "}" || tok.value === ")";
      }
      if (tok.kind === "ident") {
        return tok.value === "else" || tok.value === "do";
      }
      return false;
    }
    return true;
  };
  const classifyOpenBrace = (): CollectorBraceKind => {
    const prev = tokenHistory[tokenHistory.length - 1];
    if (
      pendingFunctionBody !== null &&
      braceKindStack.length === pendingFunctionBody.baseBrace &&
      controlStack.length === pendingFunctionBody.baseParen
    ) {
      const kind = pendingFunctionBody.kind;
      pendingFunctionBody = null;
      return kind;
    }
    if (pendingFunctionBody !== null && braceKindStack.length < pendingFunctionBody.baseBrace) {
      pendingFunctionBody = null;
    }
    while (pendingClassContexts.length > 0) {
      const ctx = pendingClassContexts[pendingClassContexts.length - 1]!;
      if (braceKindStack.length < ctx.baseBrace || controlStack.length < ctx.baseParen) {
        pendingClassContexts.pop();
        continue;
      }
      if (braceKindStack.length !== ctx.baseBrace || controlStack.length !== ctx.baseParen) {
        break;
      }
      const prevCompleteClassHeader =
        prev === undefined
          ? false
          : prev.kind === "ident"
            ? prev.value === "class" ||
              !["extends", "implements", "new", "typeof", "keyof"].includes(prev.value)
            : prev.kind === "punct" && [">", "]", ")", "}"].includes(prev.value);
      if (prevCompleteClassHeader) {
        pendingClassContexts.pop();
        return ctx.kind === "expression" ? "expression" : "block";
      }
      break;
    }
    if (prev === undefined) return "block";
    if (prev.kind === "ident") {
      if (
        [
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
      ) {
        return "block";
      }
      if (
        [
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
      ) {
        return "expression";
      }
      return "block";
    }
    if (prev.kind === "punct") {
      if (
        prev.value === "=>" ||
        prev.value === ")" ||
        prev.value === ";" ||
        prev.value === "{" ||
        prev.value === "}" ||
        prev.value === "]"
      ) {
        return "block";
      }
      if (
        prev.value === ":" &&
        (braceKindStack.length === 0 || braceKindStack[braceKindStack.length - 1] === "block") &&
        isStatementColonInHistory(tokenHistory.length - 1)
      ) {
        return "block";
      }
      if (
        [
          "=",
          "(",
          "[",
          ",",
          ":",
          "?",
          "${",
          "&&",
          "||",
          "??",
          "|",
          "&",
          "^",
          "==",
          "===",
          "!=",
          "!==",
          "<",
          ">",
          "<=",
          ">=",
          "!",
          "~",
          "+",
          "-",
          "*",
          "/",
          "%",
          "...",
          ".",
          "?.",
        ].includes(prev.value)
      ) {
        return "expression";
      }
      return "block";
    }
    return "block";
  };
  const TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS = new Set([
    "keyof",
    "typeof",
    "readonly",
    "infer",
    "unique",
    "new",
    "import",
  ]);
  const typeTokenEndsTypeBase = (entry: (typeof tokenHistory)[number] | undefined): boolean => {
    if (entry === undefined) return false;
    if (entry.kind === "ident") return !TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS.has(entry.value);
    if (entry.kind === "punct") return [")", "]", "}", ">"].includes(entry.value);
    return (
      entry.kind === "other" &&
      (["string", "template", "regex"].includes(entry.value) || /^[0-9]/u.test(entry.value))
    );
  };
  const isTypePredicateIsTokenAt = (idx: number): boolean => {
    const prev = tokenHistory[idx - 1];
    if (prev === undefined) return false;
    if (!(
      prev.kind === "ident" ||
      prev.value === ")" ||
      prev.value === "]" ||
      prev.value === "}"
    )) {
      return false;
    }
    let k = idx - 2;
    if (tokenHistory[k]?.kind === "ident" && tokenHistory[k]!.value === "asserts") k -= 1;
    const before = tokenHistory[k];
    if (before === undefined) return false;
    if (before.kind === "punct" && before.value === "=>") return true;
    if (before.kind === "punct" && before.value === ":") {
      const beforeColon = tokenHistory[k - 1];
      return (
        beforeColon?.kind === "punct" && (beforeColon.value === ")" || beforeColon.value === ">")
      );
    }
    return false;
  };
  const typeTokenCanEndAtLineBreak = (nextWord: string): boolean => {
    const last = tokenHistory[tokenHistory.length - 1];
    if (last === undefined) return false;
    if (last.kind === "ident") {
      if (TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS.has(last.value)) return false;
      if (last.value === "abstract") return nextWord !== "new";
      if (last.value === "extends")
        return !typeTokenEndsTypeBase(tokenHistory[tokenHistory.length - 2]);
      if (last.value === "is") return !isTypePredicateIsTokenAt(tokenHistory.length - 1);
      return true;
    }
    if (last.kind === "punct") return [")", "]", "}", ">"].includes(last.value);
    if (last.kind === "other") {
      return ["string", "template", "regex"].includes(last.value) || /^[0-9]/u.test(last.value);
    }
    return false;
  };
  const nextTokenStartsTypePredicateIs = (atIdx: number): boolean => {
    if (!isIdentStart(charAtCodePoint(text, atIdx))) return false;
    let end = atIdx + charAtCodePoint(text, atIdx).length;
    while (end < text.length) {
      const cp = charAtCodePoint(text, end);
      if (!isIdentPart(cp)) break;
      end += cp.length;
    }
    if (text.slice(atIdx, end) !== "is") return false;
    if (!isTypePredicateTypeStartInText(text, end)) return false;
    const lastIdx = tokenHistory.length - 1;
    const prev = tokenHistory[lastIdx];
    if (prev === undefined) return false;
    if (!(
      prev.kind === "ident" ||
      prev.value === ")" ||
      prev.value === "]" ||
      prev.value === "}"
    )) {
      return false;
    }
    let k = lastIdx - 1;
    if (!(tokenHistory[k]?.kind === "ident" && tokenHistory[k]!.value === "asserts")) return false;
    k -= 1;
    const before = tokenHistory[k];
    if (before === undefined) return false;
    if (before.kind === "punct" && before.value === "=>") return true;
    if (before.kind === "punct" && before.value === ":") {
      const beforeColon = tokenHistory[k - 1];
      return (
        beforeColon?.kind === "punct" && (beforeColon.value === ")" || beforeColon.value === ">")
      );
    }
    return false;
  };
  const isTypeAliasLineContinuation = (atIdx: number): boolean => {
    const ch = text[atIdx]!;
    if ("|&?:.".includes(ch)) return true;
    if (ch === "=" && text[atIdx + 1] !== "=") return true;
    if (isIdentStart(charAtCodePoint(text, atIdx))) return nextTokenStartsTypePredicateIs(atIdx);
    return false;
  };
  while (i < text.length) {
    if (mode === "template") {
      const ch = text[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "`") {
        i += 1;
        const returnMode = templateReturnModes.pop() ?? "code";
        mode = returnMode;
        if (returnMode === "jsxTag") {
          const top = jsxTagStack[jsxTagStack.length - 1];
          if (top !== undefined) top.lastSignificantChar = "`";
        } else {
          canStartRegex = false;
          lastSigKind = "other";
          pushHistory("other", "template");
        }
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        i += 2;
        templateBraceDepths.push(0);
        mode = "code";
        canStartRegex = true;
        lastSigKind = "punct";
        pushHistory("punct", "${");
        continue;
      }
      i += 1;
      continue;
    }
    if (mode === "jsxText") {
      const ch = text[i]!;
      if (isLineTerminator(ch)) {
        sawLineBreak = true;
        currentLine += 1;
        i += 1;
        continue;
      }
      if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          const topIdx = templateBraceDepths.length - 1;
          templateBraceDepths[topIdx] = (templateBraceDepths[topIdx] ?? 0) + 1;
        }
        braceKindStack.push("jsxExpr");
        pushHistory("punct", "{");
        mode = "code";
        canStartRegex = true;
        lastSigKind = "punct";
        sawLineBreak = false;
        i += 1;
        continue;
      }
      if (ch === "<") {
        let look = i + 1;
        while (look < text.length && (isLineTerminator(text[look]!) || /\s/u.test(text[look]!))) {
          look += 1;
        }
        const jsxNext = charAtCodePoint(text, look);
        if (jsxNext === "/" || jsxNext === ">" || (jsxNext !== "" && isJsxNameStart(jsxNext))) {
          jsxTagStack.push({
            angleDepth: 1,
            closing: jsxNext === "/",
            returnMode: "jsxText",
            lastSignificantChar: "<",
          });
          mode = "jsxTag";
          i += 1;
          continue;
        }
      }
      i += 1;
      continue;
    }
    if (mode === "jsxTag") {
      const ch = text[i]!;
      const top = jsxTagStack[jsxTagStack.length - 1];
      if (top === undefined) {
        mode = "code";
        i += 1;
        continue;
      }
      if (isLineTerminator(ch)) {
        sawLineBreak = true;
        currentLine += 1;
        i += 1;
        continue;
      }
      if (/\s/u.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "/") {
        lineCommentStarts.push(i);
        i += 2;
        while (i < text.length && !isLineTerminator(text[i]!)) i += 1;
        continue;
      }
      if (ch === "/" && text[i + 1] === "*") {
        opens.add(i);
        const closeStar = text.indexOf("*/", i + 2);
        const commentEnd = closeStar < 0 ? text.length : closeStar + 2;
        advanceLineStateAcross(i + 2, closeStar < 0 ? text.length : closeStar);
        i = commentEnd;
        continue;
      }
      if (ch === "`") {
        i += 1;
        templateReturnModes.push("jsxTag");
        mode = "template";
        continue;
      }
      if (ch === "'" || ch === '"') {
        const end = skipJsxQuotedAt(text, i);
        if (end <= i) {
          i += 1;
          continue;
        }
        i = end;
        top.lastSignificantChar = ch;
        continue;
      }
      if (ch === "=" && text[i + 1] === ">") {
        top.lastSignificantChar = ">";
        i += 2;
        continue;
      }
      if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          const topIdx = templateBraceDepths.length - 1;
          templateBraceDepths[topIdx] = (templateBraceDepths[topIdx] ?? 0) + 1;
        }
        braceKindStack.push("jsxTagExpr");
        pushHistory("punct", "{");
        mode = "code";
        canStartRegex = true;
        lastSigKind = "punct";
        sawLineBreak = false;
        i += 1;
        continue;
      }
      if (ch === "<") {
        top.angleDepth += 1;
        top.lastSignificantChar = "<";
        i += 1;
        continue;
      }
      if (ch === ">") {
        top.angleDepth -= 1;
        const selfClosing = top.lastSignificantChar === "/";
        i += 1;
        if (top.angleDepth <= 0) {
          jsxTagStack.pop();
          if (top.closing) {
            const parent = jsxElementStack.pop() ?? "code";
            mode = parent;
            if (parent === "code") {
              canStartRegex = false;
              lastSigKind = "other";
              pushHistory("other", "jsx");
            }
          } else if (selfClosing) {
            mode = top.returnMode;
            if (mode === "code") {
              canStartRegex = false;
              lastSigKind = "other";
              pushHistory("other", "jsx");
            }
          } else {
            jsxElementStack.push(top.returnMode);
            mode = "jsxText";
          }
        } else {
          top.lastSignificantChar = ">";
        }
        continue;
      }
      top.lastSignificantChar = ch;
      i += 1;
      continue;
    }
    const ch = text[i]!;
    if (isLineTerminator(ch)) {
      sawLineBreak = true;
      currentLine += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      lineCommentStarts.push(i);
      i += 2;
      while (i < text.length && !isLineTerminator(text[i]!)) i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      opens.add(i);
      const closeStar = text.indexOf("*/", i + 2);
      const commentEnd = closeStar < 0 ? text.length : closeStar + 2;
      advanceLineStateAcross(i + 2, closeStar < 0 ? text.length : closeStar);
      i = commentEnd;
      continue;
    }
    const lineBreakBeforeToken = sawLineBreak;
    sawLineBreak = false;

    {
      const nextWord = isIdentStart(charAtCodePoint(text, i)) ? readWordAtText(text, i).word : "";
      if (
        typeRegion?.kind === "alias" &&
        lineBreakBeforeToken &&
        typeRegion.angleDepth === 0 &&
        braceKindStack.length === typeRegion.baseBrace &&
        controlStack.length === typeRegion.baseParen &&
        bracketDepth === typeRegion.baseBracket &&
        typeTokenCanEndAtLineBreak(nextWord) &&
        !isTypeAliasLineContinuation(i)
      ) {
        typeRegion = null;
        canStartRegex = true;
      }
    }

    if (ch === "'" || ch === '"') {
      const end = skipSimpleQuotedAt(text, i);
      if (end <= i) {
        i += 1;
        continue;
      }
      i = end;
      canStartRegex = false;
      lastSigKind = "other";
      pushHistory("other", "string");
      continue;
    }
    if (ch === "`") {
      i += 1;
      templateReturnModes.push("code");
      mode = "template";
      canStartRegex = false;
      lastSigKind = "other";
      pushHistory("other", "template");
      continue;
    }
    if (
      isTsx &&
      ch === "<" &&
      canStartRegex &&
      typeRegion === null &&
      !isTsxGenericParameterListAt(text, i)
    ) {
      let look = i + 1;
      while (look < text.length && (isLineTerminator(text[look]!) || /\s/u.test(text[look]!))) {
        look += 1;
      }
      const jsxNext = charAtCodePoint(text, look);
      if (jsxNext === ">" || (jsxNext !== "" && isJsxNameStart(jsxNext))) {
        jsxTagStack.push({
          angleDepth: 1,
          closing: false,
          returnMode: "code",
          lastSignificantChar: "<",
        });
        pushHistory("punct", "<");
        mode = "jsxTag";
        i += 1;
        continue;
      }
    }
    if (ch === "/") {
      if (canStartRegex && text[i - 1] !== "<") {
        const close = findRegexLiteralEndSlash(text, i);
        if (close > i) {
          i = close + 1;
          while (i < text.length && /[a-z]/iu.test(text[i]!)) i += 1;
          canStartRegex = false;
          lastSigKind = "other";
          pushHistory("other", "regex");
          continue;
        }
      }
      canStartRegex = true;
      pendingControl = null;
      lastSigKind = "punct";
      pushHistory("punct", "/");
      i += 1;
      continue;
    }
    if (isIdentifierTextChar(charAtCodePoint(text, i))) {
      const start = i;
      let wordEnd = i;
      while (wordEnd < text.length) {
        const cp = charAtCodePoint(text, wordEnd);
        if (!isIdentifierTextChar(cp)) break;
        wordEnd += cp.length;
      }
      const word = text.slice(start, wordEnd);
      const prevTokenValue = tokenHistory[tokenHistory.length - 1]?.value;
      const afterDot = prevTokenValue === "." || prevTokenValue === "?.";
      const topControl = controlStack[controlStack.length - 1];
      const isForHeader =
        topControl !== undefined &&
        (topControl.control === "for" || topControl.control === "for-await");
      const isForOfKeyword =
        word === "of" &&
        isForHeader &&
        topControl !== undefined &&
        !topControl.forOfKeywordSeen &&
        isForOfBindingEndToken(tokenHistory, tokenHistory.length - 1);
      if (isForOfKeyword && topControl !== undefined) topControl.forOfKeywordSeen = true;
      canStartRegex =
        REGEX_PRECEDING_KEYWORDS.has(word) ||
        isForOfKeyword ||
        (word === "default" && prevTokenValue === "export");
      if (
        typeRegion?.kind === "alias" &&
        lineBreakBeforeToken &&
        braceKindStack.length === typeRegion.baseBrace &&
        controlStack.length === typeRegion.baseParen &&
        bracketDepth === typeRegion.baseBracket &&
        [
          "export",
          "import",
          "const",
          "let",
          "var",
          "function",
          "class",
          "interface",
          "type",
          "enum",
          "declare",
          "abstract",
        ].includes(word)
      ) {
        typeRegion = null;
      }
      if (
        typeRegion === null &&
        !afterDot &&
        word === "type" &&
        isTypeAliasDeclarationAt(text, wordEnd)
      ) {
        typeRegion = {
          kind: "alias",
          baseBrace: braceKindStack.length,
          baseParen: controlStack.length,
          baseBracket: bracketDepth,
          angleDepth: 0,
          enteredBody: false,
          bodyStart: null,
        };
      }
      if (typeRegion === null && !afterDot && word === "interface") {
        const bodyStart = findInterfaceBodyBraceIndex(text, wordEnd);
        if (bodyStart >= 0) {
          typeRegion = {
            kind: "interface",
            baseBrace: braceKindStack.length,
            baseParen: controlStack.length,
            baseBracket: bracketDepth,
            angleDepth: 0,
            enteredBody: false,
            bodyStart,
          };
        }
      }
      if (!afterDot && word === "function") {
        pendingFunctionIsExpression = !isDeclarationContextFromHistory();
      }
      if (!afterDot && word === "class") {
        pendingClassContexts.push({
          kind: isDeclarationContextFromHistory() ? "block" : "expression",
          baseBrace: braceKindStack.length,
          baseParen: controlStack.length,
        });
      }
      if (CONTROL_HEADER_KEYWORDS.has(word) || word === "catch" || word === "switch") {
        pendingControl = word;
      } else if (word === "await" && pendingControl === "for") {
        pendingControl = "for-await";
      } else {
        pendingControl = null;
      }
      lastSigKind = "ident";
      pushHistory("ident", word);
      i = wordEnd;
      continue;
    }
    if (ch === "(") {
      const isFunctionParams = pendingFunctionIsExpression !== null;
      controlStack.push({
        control: pendingControl,
        isFunctionParams,
        functionIsExpression: pendingFunctionIsExpression === true,
        forOfKeywordSeen: false,
      });
      pendingFunctionIsExpression = null;
      pendingControl = null;
      canStartRegex = true;
      lastSigKind = "punct";
      pushHistory("punct", "(");
      i += 1;
      continue;
    }
    if (ch === ")") {
      const frame = controlStack.pop();
      pendingControl = null;
      canStartRegex = frame !== undefined && frame.control !== null;
      if (frame?.isFunctionParams) {
        pendingFunctionBody = {
          kind: frame.functionIsExpression ? "expression" : "block",
          baseBrace: braceKindStack.length,
          baseParen: controlStack.length,
        };
      } else if (frame !== undefined && frame.control !== null) {
        pendingFunctionBody = null;
      }
      lastSigKind = "punct";
      pushHistory("punct", ")");
      i += 1;
      continue;
    }
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        const topIdx = templateBraceDepths.length - 1;
        templateBraceDepths[topIdx] = (templateBraceDepths[topIdx] ?? 0) + 1;
      }
      if (
        typeRegion !== null &&
        typeRegion.kind === "interface" &&
        !typeRegion.enteredBody &&
        typeRegion.bodyStart === i &&
        braceKindStack.length === typeRegion.baseBrace &&
        controlStack.length === typeRegion.baseParen &&
        bracketDepth === typeRegion.baseBracket
      ) {
        typeRegion.enteredBody = true;
      }
      const kind = classifyOpenBrace();
      braceKindStack.push(kind);
      canStartRegex = true;
      pendingControl = null;
      lastSigKind = "punct";
      pushHistory("punct", "{");
      i += 1;
      continue;
    }
    if (ch === "}") {
      if (templateBraceDepths.length > 0) {
        const topIdx = templateBraceDepths.length - 1;
        const depth = templateBraceDepths[topIdx] ?? 0;
        if (depth === 0) {
          templateBraceDepths.pop();
          lastSigKind = "punct";
          pushHistory("punct", "}");
          mode = "template";
          i += 1;
          continue;
        }
        templateBraceDepths[topIdx] = depth - 1;
      }
      const kind = braceKindStack.pop() ?? "block";
      pendingControl = null;
      if (
        typeRegion?.kind === "interface" &&
        typeRegion.enteredBody &&
        braceKindStack.length === typeRegion.baseBrace
      ) {
        typeRegion = null;
      }
      let endedAliasAtBrace = false;
      if (
        typeRegion?.kind === "alias" &&
        typeRegion.angleDepth === 0 &&
        braceKindStack.length === typeRegion.baseBrace &&
        controlStack.length === typeRegion.baseParen &&
        bracketDepth === typeRegion.baseBracket
      ) {
        const nextIdx = skipJsTriviaAt(text, i + 1);
        const nextCh = nextIdx < text.length ? text[nextIdx]! : "";
        const nextWord = isIdentStart(charAtCodePoint(text, nextIdx))
          ? readWordAtText(text, nextIdx).word
          : "";
        let lineBreakBeforeNext = false;
        for (let k = i + 1; k < nextIdx; k += 1) {
          if (isLineTerminator(text[k]!)) {
            lineBreakBeforeNext = true;
            break;
          }
        }
        const continues =
          nextIdx < text.length &&
          ("|&?:.".includes(nextCh) ||
            (nextCh === "=" && text[nextIdx + 1] === ">") ||
            (!lineBreakBeforeNext &&
              (nextWord === "extends" || nextWord === "in" || nextCh === "[")));
        if (!continues) {
          typeRegion = null;
          endedAliasAtBrace = true;
        }
      }
      if (kind === "jsxExpr") {
        mode = "jsxText";
        canStartRegex = false;
        lastSigKind = "punct";
        pushHistory("punct", "}");
        i += 1;
        continue;
      }
      if (kind === "jsxTagExpr") {
        mode = "jsxTag";
        canStartRegex = false;
        const top = jsxTagStack[jsxTagStack.length - 1];
        if (top !== undefined) top.lastSignificantChar = "}";
        lastSigKind = "punct";
        pushHistory("punct", "}");
        i += 1;
        continue;
      }
      canStartRegex = kind === "block" || endedAliasAtBrace;
      pendingControl = null;
      lastSigKind = "punct";
      pushHistory("punct", "}");
      i += 1;
      continue;
    }
    if ((ch === "+" || ch === "-") && text[i + 1] === ch) {
      const op = ch + ch;
      canStartRegex = false;
      pendingControl = null;
      lastSigKind = "punct";
      pushHistory("punct", op);
      i += 2;
      continue;
    }
    if (ch === "=" && text[i + 1] === ">") {
      canStartRegex = true;
      pendingControl = null;
      lastSigKind = "punct";
      pushHistory("punct", "=>");
      i += 2;
      continue;
    }
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    if (typeRegion?.kind === "alias") {
      if (ch === "<") typeRegion.angleDepth += 1;
      else if (ch === ">" && typeRegion.angleDepth > 0) typeRegion.angleDepth -= 1;
    }
    if (
      ch === ";" &&
      typeRegion?.kind === "alias" &&
      braceKindStack.length === typeRegion.baseBrace &&
      controlStack.length === typeRegion.baseParen &&
      bracketDepth === typeRegion.baseBracket
    ) {
      typeRegion = null;
    }
    canStartRegex = "([{,;:?=!&|+-*%^~<>=".includes(ch);
    lastSigKind = /[0-9]/u.test(ch) ? "other" : "punct";
    pushHistory(lastSigKind, ch);
    i += 1;
  }
  return { blockCommentOpens: opens, lineCommentStarts };
};

let cachedRealCommentSource: string | null = null;
let cachedRealCommentIsTsx = false;
let cachedRealComments: RealCommentScan = { blockCommentOpens: new Set(), lineCommentStarts: [] };

const getRealCommentScan = (text: string, isTsx = false): RealCommentScan => {
  if (cachedRealCommentSource === text && cachedRealCommentIsTsx === isTsx) {
    return cachedRealComments;
  }
  const scan = collectRealComments(text, isTsx);
  cachedRealCommentSource = text;
  cachedRealCommentIsTsx = isTsx;
  cachedRealComments = scan;
  return scan;
};

const isRealBlockCommentOpenAt = (text: string, openSlashIdx: number, isTsx = false): boolean => {
  if (
    openSlashIdx < 0 ||
    openSlashIdx + 1 >= text.length ||
    text[openSlashIdx] !== "/" ||
    text[openSlashIdx + 1] !== "*"
  ) {
    return false;
  }
  return getRealCommentScan(text, isTsx).blockCommentOpens.has(openSlashIdx);
};

const activeForOfKeywordLookups = new Set<number>();

const isForOfKeywordWithGuard = (text: string, ofStartIdx: number, isTsx = false): boolean => {
  if (activeForOfKeywordLookups.has(ofStartIdx)) return false;
  activeForOfKeywordLookups.add(ofStartIdx);
  try {
    return isForOfKeywordInText(text, ofStartIdx, isTsx);
  } finally {
    activeForOfKeywordLookups.delete(ofStartIdx);
  }
};

const findBlockCommentOpenBefore = (text: string, closeSlashIdx: number, isTsx = false): number => {
  if (closeSlashIdx <= 0 || text[closeSlashIdx] !== "/" || text[closeSlashIdx - 1] !== "*") {
    return -1;
  }
  let searchFrom = closeSlashIdx - 2;
  let found = -1;
  while (searchFrom >= 1) {
    const open = text.lastIndexOf("/*", searchFrom);
    if (open < 0) break;
    const firstClose = text.indexOf("*/", open + 2);
    if (firstClose !== closeSlashIdx - 1) break;
    if (isRealBlockCommentOpenAt(text, open, isTsx)) found = open;
    searchFrom = open - 1;
  }
  return found;
};

const findLineCommentStartInLine = (
  text: string,
  lineStart: number,
  endInclusive: number,
  isTsx = false,
): number => {
  if (endInclusive < lineStart) return -1;
  const { lineCommentStarts } = getRealCommentScan(text, isTsx);
  let lo = 0;
  let hi = lineCommentStarts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (lineCommentStarts[mid]! < lineStart) lo = mid + 1;
    else hi = mid;
  }
  const start = lineCommentStarts[lo];
  return start !== undefined && start <= endInclusive ? start : -1;
};

const findLineCommentStartAtOrBefore = (text: string, p: number, isTsx = false): number => {
  let lineStart = p;
  while (lineStart > 0 && !isLineTerminator(text[lineStart - 1]!)) lineStart -= 1;
  return findLineCommentStartInLine(text, lineStart, p, isTsx);
};

const previousSignificantTextIndex = (text: string, start: number, isTsx = false): number => {
  let p = start - 1;
  while (p >= 0) {
    while (p >= 0 && /\s/u.test(text[p]!)) p -= 1;
    if (p < 0) return -1;
    if (text[p] === "/" && p > 0 && text[p - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    const lineCommentStart = findLineCommentStartAtOrBefore(text, p, isTsx);
    if (lineCommentStart >= 0) {
      p = lineCommentStart - 1;
      continue;
    }
    return p;
  }
  return -1;
};

const isPostfixBangInText = (
  text: string,
  bangIdx: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): boolean => {
  const q = previousSignificantTextIndex(text, bangIdx, isTsx);
  if (q < 0) return false;
  const ch = charBeforeCodePoint(text, q);
  if (ch === "'" || ch === '"' || ch === "`" || ch === ")" || ch === "]" || ch === "}") {
    return true;
  }
  if ((ch === "+" || ch === "-") && text[q - 1] === ch) return true;
  if (!isIdentPart(ch)) return false;
  const start = identifierStartEndingAt(text, q);
  return !precedingKeywords.has(text.slice(start, q + 1));
};

const readWordEndingAtInText = (
  text: string,
  endIdx: number,
): { readonly start: number; readonly word: string } | null => {
  const ending = charBeforeCodePoint(text, endIdx);
  if (endIdx < 0 || !isIdentPart(ending)) return null;
  const start = identifierStartEndingAt(text, endIdx);
  return { start, word: text.slice(start, endIdx + 1) };
};

const findMatchingOpenParenBackwardInText = (
  text: string,
  closeParenIdx: number,
  isTsx = false,
): number => {
  let depth = 1;
  let p = closeParenIdx - 1;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  while (p >= 0) {
    const ch = charBeforeCodePoint(text, p);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    if (ch === "/" && p > 0 && text[p - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    if (p < lineStart || p > lineEnd) {
      let ls = p;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = p;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && p >= lineCommentStart) {
      p = lineCommentStart - 1;
      continue;
    }
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      depth -= 1;
      if (depth === 0) return p;
    }
    p -= 1;
  }
  return -1;
};

const findMatchingOpenBraceBackwardInText = (
  text: string,
  closeBraceIdx: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): number => {
  let depth = 0;
  let p = closeBraceIdx;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  while (p >= 0) {
    const ch = charBeforeCodePoint(text, p);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    if (ch === "/") {
      const regexOpen = findRegexLiteralOpeningBefore(text, p, precedingKeywords, isTsx);
      if (regexOpen >= 0) {
        p = regexOpen - 1;
        continue;
      }
      if (p > 0 && text[p - 1] === "*") {
        const open = findBlockCommentOpenBefore(text, p, isTsx);
        if (open >= 0) {
          p = open - 1;
          continue;
        }
      }
    }
    if (p < lineStart || p > lineEnd) {
      let ls = p;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = p;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && p >= lineCommentStart) {
      p = lineCommentStart - 1;
      continue;
    }
    if (ch === "}") depth += 1;
    else if (ch === "{") {
      depth -= 1;
      if (depth === 0) return p;
    }
    p -= 1;
  }
  return -1;
};

const skipBalancedBackwardInText = (text: string, closeIdx: number, isTsx = false): number => {
  const closeCh = text[closeIdx]!;
  const openCh = closeCh === ")" ? "(" : closeCh === "]" ? "[" : "{";
  let depth = 0;
  let p = closeIdx;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  while (p >= 0) {
    if (p < lineStart || p > lineEnd) {
      let ls = p;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = p;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && p >= lineCommentStart) {
      p = lineCommentStart - 1;
      continue;
    }
    const ch = charBeforeCodePoint(text, p);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    if (ch === "/" && p > 0 && text[p - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    if (ch === closeCh) depth += 1;
    else if (ch === openCh) {
      depth -= 1;
      if (depth === 0) return p;
    }
    p -= 1;
  }
  return -1;
};

const isTypeAliasHeaderBeforeEquals = (text: string, eqIdx: number, isTsx = false): boolean => {
  let q = previousSignificantTextIndex(text, eqIdx, isTsx);
  if (q < 0) return false;
  if (text[q] === ">") {
    const openAngle = findMatchingOpenAngleBackwardInText(text, q, isTsx);
    if (openAngle < 0) return false;
    q = previousSignificantTextIndex(text, openAngle, isTsx);
  }
  const nameInfo = readWordEndingAtInText(text, q);
  if (nameInfo === null) return false;
  const typeIdx = previousSignificantTextIndex(text, nameInfo.start, isTsx);
  if (typeIdx < 0) return false;
  const typeInfo = readWordEndingAtInText(text, typeIdx);
  return typeInfo?.word === "type";
};

const isExpressionContextBeforeKeyword = (
  text: string,
  keywordStartIdx: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): boolean => {
  let p = previousSignificantTextIndex(text, keywordStartIdx, isTsx);
  while (p >= 0) {
    const ch = charBeforeCodePoint(text, p);
    if (ch === ">") return p > 0 && text[p - 1] === "=";
    if ("=([,?:&|+-*/%^~!<".includes(ch)) return true;
    if (ch === ")" || ch === "]" || ch === "}" || ch === ";" || ch === "{" || ch === ".") {
      return false;
    }
    if (isIdentifierTextChar(ch)) {
      const info = readWordEndingAtInText(text, p);
      if (info === null) return false;
      if (info.word === "async") {
        p = previousSignificantTextIndex(text, info.start, isTsx);
        continue;
      }
      if (
        info.word === "export" ||
        info.word === "default" ||
        info.word === "declare" ||
        info.word === "abstract"
      ) {
        return false;
      }
      if (info.word === "of") {
        return isForOfKeywordWithGuard(text, info.start, isTsx);
      }
      if (info.word === "else" || info.word === "do" || info.word === "case") {
        return false;
      }
      return precedingKeywords.has(info.word);
    }
    return false;
  }
  return false;
};

const findFunctionKeywordBeforeParams = (
  text: string,
  openParenIdx: number,
  isTsx = false,
): { readonly start: number } | null => {
  let p = previousSignificantTextIndex(text, openParenIdx, isTsx);
  if (p < 0) return null;
  if (text[p] === ">") {
    const openAngle = findMatchingOpenAngleBackwardInText(text, p, isTsx);
    if (openAngle < 0) return null;
    p = previousSignificantTextIndex(text, openAngle, isTsx);
    if (p < 0) return null;
  }
  if (text[p] === "*") {
    p = previousSignificantTextIndex(text, p, isTsx);
    if (p < 0) return null;
  }
  if (!isIdentPart(charBeforeCodePoint(text, p))) return null;
  const info = readWordEndingAtInText(text, p);
  if (info === null) return null;
  if (info.word === "function") return { start: info.start };
  let beforeName = previousSignificantTextIndex(text, info.start, isTsx);
  if (beforeName >= 0 && text[beforeName] === "*") {
    beforeName = previousSignificantTextIndex(text, beforeName, isTsx);
  }
  if (beforeName < 0 || !isIdentPart(charBeforeCodePoint(text, beforeName))) return null;
  const beforeInfo = readWordEndingAtInText(text, beforeName);
  return beforeInfo?.word === "function" ? { start: beforeInfo.start } : null;
};

const findClassKeywordBeforeBrace = (
  text: string,
  braceIdx: number,
  isTsx = false,
): { readonly start: number } | null => {
  let p = previousSignificantTextIndex(text, braceIdx, isTsx);
  while (p >= 0) {
    const ch = charBeforeCodePoint(text, p);
    if (ch === ">") {
      const openAngle = findMatchingOpenAngleBackwardInText(text, p, isTsx);
      if (openAngle < 0) return null;
      p = previousSignificantTextIndex(text, openAngle, isTsx);
      if (p < 0) return null;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = skipBalancedBackwardInText(text, p, isTsx);
      if (open < 0) return null;
      p = previousSignificantTextIndex(text, open, isTsx);
      continue;
    }
    if (isIdentifierTextChar(ch)) {
      const info = readWordEndingAtInText(text, p)!;
      if (info.word === "class") return { start: info.start };
      p = previousSignificantTextIndex(text, info.start, isTsx);
      continue;
    }
    return null;
  }
  return null;
};

const isGenericDeclarationHeaderEnd = (text: string, gtIdx: number, isTsx = false): boolean => {
  const openAngle = findMatchingOpenAngleBackwardInText(text, gtIdx, isTsx);
  if (openAngle < 0) return false;
  let p = previousSignificantTextIndex(text, openAngle, isTsx);
  if (p < 0) return false;
  const nameInfo = readWordEndingAtInText(text, p);
  if (nameInfo === null) return false;
  p = nameInfo.start;
  while (p >= 0) {
    const q = previousSignificantTextIndex(text, p, isTsx);
    if (q < 0) return false;
    if (isIdentifierTextChar(charBeforeCodePoint(text, q))) {
      const info = readWordEndingAtInText(text, q)!;
      if (
        info.word === "class" ||
        info.word === "interface" ||
        info.word === "enum" ||
        info.word === "namespace" ||
        info.word === "type"
      ) {
        return true;
      }
      p = info.start;
      continue;
    }
    return false;
  }
  return false;
};

const hasTernaryQuestionBeforeColonInText = (
  text: string,
  colonIdx: number,
  isTsx = false,
): boolean => {
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let nestedColons = 0;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  for (let k = colonIdx - 1; k >= 0; k -= 1) {
    const ch = charBeforeCodePoint(text, k);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, k, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (ch === "/" && k > 0 && text[k - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, k, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (ch === "/" && k > 0) {
      const open = findRegexLiteralOpeningBefore(text, k, REGEX_PRECEDING_KEYWORDS, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (k < lineStart || k > lineEnd) {
      let ls = k;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = k;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && k >= lineCommentStart) {
      k = lineCommentStart;
      continue;
    }
    if (ch === ")") parenDepth += 1;
    else if (ch === "(") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (ch === "]") bracketDepth += 1;
    else if (ch === "[") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (ch === "}") braceDepth += 1;
    else if (ch === "{") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === "?") {
        const prev = k > 0 ? text[k - 1] : "";
        const next = text[k + 1] ?? "";
        if (prev === "?" || prev === "." || next === ".") {
          continue;
        }
        if (nestedColons > 0) {
          nestedColons -= 1;
          continue;
        }
        return true;
      }
      if (ch === ":") {
        nestedColons += 1;
        continue;
      }
      if (ch === ";" || ch === "=" || ch === ",") return false;
    }
  }
  return false;
};

const findEnclosingBraceOpenBeforeInText = (
  text: string,
  fromIdx: number,
  isTsx = false,
): number => {
  let braceDepth = 0;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  for (let k = fromIdx; k >= 0; k -= 1) {
    const ch = charBeforeCodePoint(text, k);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, k, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (ch === "/" && k > 0 && text[k - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, k, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (ch === "/" && k > 0) {
      const open = findRegexLiteralOpeningBefore(text, k, REGEX_PRECEDING_KEYWORDS, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (k < lineStart || k > lineEnd) {
      let ls = k;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = k;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && k >= lineCommentStart) {
      k = lineCommentStart;
      continue;
    }
    if (ch === "}") braceDepth += 1;
    else if (ch === "{") {
      if (braceDepth === 0) return k;
      braceDepth -= 1;
    }
  }
  return -1;
};

const isSwitchBodyBraceInText = (text: string, openBraceIdx: number, isTsx = false): boolean => {
  const closeParenIdx = previousSignificantTextIndex(text, openBraceIdx, isTsx);
  if (closeParenIdx < 0 || text[closeParenIdx] !== ")") return false;
  const openParenIdx = findMatchingOpenParenBackwardInText(text, closeParenIdx, isTsx);
  if (openParenIdx < 0) return false;
  const switchIdx = previousSignificantTextIndex(text, openParenIdx, isTsx);
  if (switchIdx < 0) return false;
  const info = readWordEndingAtInText(text, switchIdx);
  if (info?.word !== "switch") return false;
  const before = previousSignificantTextIndex(text, info.start, isTsx);
  return !(before >= 0 && (text[before] === "." || text[before] === "?"));
};

const isCaseOrDefaultColonInText = (text: string, colonIdx: number, isTsx = false): boolean => {
  const prevIdx = previousSignificantTextIndex(text, colonIdx, isTsx);
  if (prevIdx < 0 || text[prevIdx] === "?") return false;
  const enclosingBrace = findEnclosingBraceOpenBeforeInText(text, colonIdx - 1, isTsx);
  if (enclosingBrace < 0 || !isSwitchBodyBraceInText(text, enclosingBrace, isTsx)) return false;
  if (readWordEndingAtInText(text, prevIdx)?.word === "default") return true;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let nestedColons = 0;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  for (let k = colonIdx - 1; k >= 0; k -= 1) {
    const ch = charBeforeCodePoint(text, k);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, k, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (ch === "/" && k > 0 && text[k - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, k, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (ch === "/" && k > 0) {
      const open = findRegexLiteralOpeningBefore(text, k, REGEX_PRECEDING_KEYWORDS, isTsx);
      if (open >= 0) {
        k = open;
        continue;
      }
    }
    if (k < lineStart || k > lineEnd) {
      let ls = k;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = k;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && k >= lineCommentStart) {
      k = lineCommentStart;
      continue;
    }
    if (ch === ")") parenDepth += 1;
    else if (ch === "(") {
      if (parenDepth === 0) return false;
      parenDepth -= 1;
    } else if (ch === "]") bracketDepth += 1;
    else if (ch === "[") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (ch === "}") braceDepth += 1;
    else if (ch === "{") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ":") {
        nestedColons += 1;
        continue;
      }
      if (ch === "?") {
        const prev = k > 0 ? text[k - 1] : "";
        const next = text[k + 1] ?? "";
        if (prev === "?" || prev === "." || next === ".") continue;
        if (nestedColons > 0) {
          nestedColons -= 1;
          continue;
        }
      }
      if (ch === ";") return false;
      if (isIdentPart(ch)) {
        const wordStart = identifierStartEndingAt(text, k);
        if (text.slice(wordStart, k + 1) === "case") return nestedColons === 0;
        k = wordStart;
      }
    }
  }
  return false;
};

const isExpressionColonInText = (
  text: string,
  colonIdx: number,
  precedingKeywords: ReadonlySet<string>,
  depth = 0,
  isTsx = false,
): boolean => {
  if (depth > 16) return false;
  const prevIdx = previousSignificantTextIndex(text, colonIdx, isTsx);
  if (prevIdx < 0 || text[prevIdx] === "?") return false;
  if (hasTernaryQuestionBeforeColonInText(text, colonIdx, isTsx)) return true;
  if (isCaseOrDefaultColonInText(text, colonIdx, isTsx)) return false;
  let keyStart = prevIdx;
  if (isIdentPart(charBeforeCodePoint(text, prevIdx))) {
    keyStart = identifierStartEndingAt(text, prevIdx);
  } else if (text[prevIdx] === '"' || text[prevIdx] === "'") {
    const open = skipQuotedBackwardInText(text, prevIdx, isTsx);
    if (open < 0) return false;
    keyStart = open;
  } else if (text[prevIdx] === "]") {
    const open = skipBalancedBackwardInText(text, prevIdx, isTsx);
    if (open < 0) return false;
    keyStart = open;
  } else if (/[0-9]/u.test(text[prevIdx]!)) {
    while (keyStart > 0 && /[0-9A-Za-z_$.]/u.test(text[keyStart - 1]!)) keyStart -= 1;
  } else {
    return false;
  }
  const beforeKeyIdx = previousSignificantTextIndex(text, keyStart, isTsx);
  if (beforeKeyIdx < 0) return false;
  const beforeKey = text[beforeKeyIdx]!;
  if (beforeKey === ",") return true;
  if (beforeKey === "{") {
    return isBraceExpressionStartInText(text, beforeKeyIdx, precedingKeywords, depth + 1, isTsx);
  }
  return false;
};

const isBraceExpressionStartInText = (
  text: string,
  braceIdx: number,
  precedingKeywords: ReadonlySet<string>,
  depth = 0,
  isTsx = false,
): boolean => {
  if (depth > 16) return false;
  const p = previousSignificantTextIndex(text, braceIdx, isTsx);
  if (p < 0) return false;
  const ch = charBeforeCodePoint(text, p);
  if (ch === ">") {
    if (p > 0 && text[p - 1] === "=") return false;
    return !isGenericDeclarationHeaderEnd(text, p, isTsx);
  }
  if (ch === ":") return isExpressionColonInText(text, p, precedingKeywords, depth + 1, isTsx);
  if (ch === "=") return !isTypeAliasHeaderBeforeEquals(text, p, isTsx);
  if ("([,?&|+-*/%^~!<".includes(ch)) return true;
  if (ch === ".") return p >= 2 && text.slice(p - 2, p + 1) === "...";
  if (isIdentifierTextChar(ch)) {
    const info = readWordEndingAtInText(text, p);
    return (
      info !== null &&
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
      ].includes(info.word)
    );
  }
  return false;
};

const RETURN_TYPE_SCAN_STOP_WORDS = new Set([
  "function",
  "class",
  "const",
  "let",
  "var",
  "return",
  "throw",
  "export",
  "import",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "catch",
]);

const findMatchingOpenAngleBackwardInText = (
  text: string,
  closeAngleIdx: number,
  isTsx = false,
): number => {
  let depth = 0;
  let k = closeAngleIdx;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  while (k >= 0) {
    const ch = charBeforeCodePoint(text, k);
    if (k < lineStart || k > lineEnd) {
      let ls = k;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = k;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && k >= lineCommentStart) {
      k = lineCommentStart - 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, k, isTsx);
      if (open >= 0) {
        k = open - 1;
        continue;
      }
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      const open = skipBalancedBackwardInText(text, k, isTsx);
      if (open < 0) return -1;
      k = open - 1;
      continue;
    }
    if (ch === ">" && k > 0 && text[k - 1] === "=") {
      k -= 2;
      continue;
    }
    if (ch === "/" && k > 0 && text[k - 1] === "*") {
      const open = findBlockCommentOpenBefore(text, k, isTsx);
      if (open >= 0) {
        k = open - 1;
        continue;
      }
    }
    if (ch === ">") {
      depth += 1;
    } else if (ch === "<") {
      depth -= 1;
      if (depth === 0) return k;
    } else if (ch === ";") {
      return -1;
    } else if (ch === "{") {
      return -1;
    }
    k -= 1;
  }
  return -1;
};

const findFunctionKeywordBeforeReturnTypeBrace = (
  text: string,
  braceIdx: number,
  isTsx = false,
): { readonly start: number } | null => {
  let p = previousSignificantTextIndex(text, braceIdx, isTsx);
  while (p >= 0) {
    const ch = charBeforeCodePoint(text, p);
    if (ch === ">") {
      if (p > 0 && text[p - 1] === "=") {
        p = previousSignificantTextIndex(text, p - 1, isTsx);
        continue;
      }
      const openAngle = findMatchingOpenAngleBackwardInText(text, p, isTsx);
      if (openAngle < 0) return null;
      p = previousSignificantTextIndex(text, openAngle, isTsx);
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      const open = skipBalancedBackwardInText(text, p, isTsx);
      if (open < 0) return null;
      p = previousSignificantTextIndex(text, open, isTsx);
      continue;
    }
    if (ch === ":") {
      const beforeColonIdx = previousSignificantTextIndex(text, p, isTsx);
      if (beforeColonIdx >= 0 && text[beforeColonIdx] === ")") {
        const openParenIdx = findMatchingOpenParenBackwardInText(text, beforeColonIdx, isTsx);
        if (openParenIdx < 0) return null;
        return findFunctionKeywordBeforeParams(text, openParenIdx, isTsx);
      }
      p = beforeColonIdx;
      continue;
    }
    if (ch === ";" || ch === "=" || ch === "," || ch === "(" || ch === "[" || ch === "{") {
      return null;
    }
    if (isIdentPart(ch)) {
      const info = readWordEndingAtInText(text, p);
      if (info === null || RETURN_TYPE_SCAN_STOP_WORDS.has(info.word)) return null;
      p = previousSignificantTextIndex(text, info.start, isTsx);
      continue;
    }
    p = previousSignificantTextIndex(text, p, isTsx);
  }
  return null;
};
const isExpressionClosingBraceInText = (
  text: string,
  closeIdx: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): boolean => {
  const openIdx = findMatchingOpenBraceBackwardInText(text, closeIdx, precedingKeywords, isTsx);
  if (openIdx < 0) return false;
  const returnTypeFunctionInfo = findFunctionKeywordBeforeReturnTypeBrace(text, openIdx, isTsx);
  if (returnTypeFunctionInfo !== null) {
    return isExpressionContextBeforeKeyword(
      text,
      returnTypeFunctionInfo.start,
      precedingKeywords,
      isTsx,
    );
  }
  const beforeIdx = previousSignificantTextIndex(text, openIdx, isTsx);
  if (beforeIdx < 0) return false;
  const before = charBeforeCodePoint(text, beforeIdx);
  if (before === ">") {
    if (beforeIdx > 0 && text[beforeIdx - 1] === "=") return true;
    const classInfo = findClassKeywordBeforeBrace(text, openIdx, isTsx);
    if (classInfo !== null) {
      return isExpressionContextBeforeKeyword(text, classInfo.start, precedingKeywords, isTsx);
    }
    return !isGenericDeclarationHeaderEnd(text, beforeIdx, isTsx);
  }
  if (before === "=") return !isTypeAliasHeaderBeforeEquals(text, beforeIdx, isTsx);
  if (before === ":") return isExpressionColonInText(text, beforeIdx, precedingKeywords, 0, isTsx);
  if ("([,?&|+-*/%^~<!".includes(before)) return true;
  if (before === ".") return beforeIdx >= 2 && text.slice(beforeIdx - 2, beforeIdx + 1) === "...";
  if (before === ")") {
    const openParenIdx = findMatchingOpenParenBackwardInText(text, beforeIdx, isTsx);
    if (openParenIdx < 0) return false;
    const functionInfo = findFunctionKeywordBeforeParams(text, openParenIdx, isTsx);
    if (functionInfo !== null) {
      return isExpressionContextBeforeKeyword(text, functionInfo.start, precedingKeywords, isTsx);
    }
    const classInfo = findClassKeywordBeforeBrace(text, openIdx, isTsx);
    if (classInfo !== null) {
      return isExpressionContextBeforeKeyword(text, classInfo.start, precedingKeywords, isTsx);
    }
    return false;
  }
  if (isIdentPart(before)) {
    const wordInfo = readWordEndingAtInText(text, beforeIdx)!;
    if (wordInfo.word === "class" || wordInfo.word === "function") {
      return isExpressionContextBeforeKeyword(text, wordInfo.start, precedingKeywords, isTsx);
    }
    if (wordInfo.word === "of") {
      if (isForOfKeywordWithGuard(text, wordInfo.start, isTsx)) return true;
    } else if (
      wordInfo.word !== "else" &&
      wordInfo.word !== "do" &&
      wordInfo.word !== "case" &&
      precedingKeywords.has(wordInfo.word)
    ) {
      const beforeWordIdx = previousSignificantTextIndex(text, wordInfo.start, isTsx);
      return !(beforeWordIdx >= 0 && text[beforeWordIdx] === ":");
    }
    const classInfo = findClassKeywordBeforeBrace(text, openIdx, isTsx);
    if (classInfo !== null) {
      return isExpressionContextBeforeKeyword(text, classInfo.start, precedingKeywords, isTsx);
    }
  }
  return false;
};

const findRegexLiteralEndSlash = (text: string, startSlashIdx: number): number => {
  let j = startSlashIdx + 1;
  let inCharClass = false;
  let escaped = false;
  while (j < text.length) {
    const ch = text[j]!;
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
      return j;
    }
    j += 1;
  }
  return -1;
};

const activeRegexOpeningChecks = new Set<number>();

const findRegexLiteralOpeningBefore = (
  text: string,
  closeSlashIdx: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): number => {
  if (closeSlashIdx <= 0 || text[closeSlashIdx] !== "/") return -1;
  if (activeRegexOpeningChecks.has(closeSlashIdx)) return -1;
  activeRegexOpeningChecks.add(closeSlashIdx);
  try {
    let lineStart = closeSlashIdx;
    while (lineStart > 0 && !isLineTerminator(text[lineStart - 1]!)) lineStart -= 1;
    let q = lineStart;
    const leadingClose = text.indexOf("*/", lineStart);
    if (leadingClose >= 0 && leadingClose + 1 < closeSlashIdx) {
      const open = findBlockCommentOpenBefore(text, leadingClose + 1, isTsx);
      if (open >= 0 && open < lineStart) q = leadingClose + 2;
    }
    while (q < closeSlashIdx) {
      const ch = text[q]!;
      if (ch === "'" || ch === '"') {
        q = skipSimpleQuotedAt(text, q);
        if (q > closeSlashIdx) return -1;
        continue;
      }
      if (ch === "`") {
        q = skipTemplateLiteralAt(text, q, isTsx);
        if (q > closeSlashIdx) return -1;
        continue;
      }
      if (ch === "/" && text[q + 1] === "/") return -1;
      if (ch === "/" && text[q + 1] === "*") {
        const close = text.indexOf("*/", q + 2);
        q = close < 0 ? text.length : close + 2;
        if (q > closeSlashIdx) return -1;
        continue;
      }
      if (ch === "/" && slashMayStartRegexInText(text, q, precedingKeywords, isTsx)) {
        const close = findRegexLiteralEndSlash(text, q);
        if (close === closeSlashIdx) return q;
        if (close > q) {
          q = close + 1;
          continue;
        }
      }
      q += 1;
    }
    return -1;
  } finally {
    activeRegexOpeningChecks.delete(closeSlashIdx);
  }
};

const FOR_OF_EXCLUDED_PRECEDING_WORDS = new Set([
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

const isForOfLiteralTypedEndpointInText = (text: string, idx: number, isTsx = false): boolean => {
  if (idx < 0) return false;
  const ch = charBeforeCodePoint(text, idx);
  if (ch === "'" || ch === '"' || ch === "`") {
    return skipQuotedBackwardInText(text, idx, isTsx) >= 0;
  }
  if (ch === ".") {
    let p = idx - 1;
    if (p < 0 || !/[0-9_]/u.test(text[p]!)) return false;
    while (p >= 0 && /[0-9_]/u.test(text[p]!)) p -= 1;
    return p < 0 || !isIdentifierTextChar(text[p]!);
  }
  if (isIdentifierTextChar(ch)) {
    const info = readWordEndingAtInText(text, idx);
    return info !== null && /^[0-9]/u.test(info.word);
  }
  return false;
};

const isForOfBindingEndInText = (text: string, idx: number, isTsx = false): boolean => {
  if (idx < 0) return false;
  const ch = charBeforeCodePoint(text, idx);
  if (ch === "'" || ch === '"' || ch === "`") {
    return skipQuotedBackwardInText(text, idx, isTsx) >= 0;
  }
  if (ch === ".") {
    let p = idx - 1;
    if (p < 0 || !/[0-9_]/u.test(text[p]!)) return false;
    while (p >= 0 && /[0-9_]/u.test(text[p]!)) p -= 1;
    return p < 0 || !isIdentifierTextChar(text[p]!);
  }
  if (isIdentifierTextChar(ch)) {
    const info = readWordEndingAtInText(text, idx);
    if (info === null) return false;
    return !FOR_OF_EXCLUDED_PRECEDING_WORDS.has(info.word) || info.word === "void";
  }
  return ch === "]" || ch === "}" || ch === ")" || ch === ">";
};

const forOfTypedBindingEndsAtInText = (
  text: string,
  openParenIdx: number,
  endIdx: number,
  isTsx: boolean,
): boolean => {
  const readWordAtPos = (pos: number): { readonly word: string; readonly end: number } => {
    if (!isIdentStart(charAtCodePoint(text, pos))) return { word: "", end: pos };
    let q = pos + charAtCodePoint(text, pos).length;
    while (q < text.length) {
      const cp = charAtCodePoint(text, q);
      if (!isIdentPart(cp)) break;
      q += cp.length;
    }
    return { word: text.slice(pos, q), end: q };
  };
  let p = skipJsTriviaAt(text, openParenIdx + 1);
  const first = readWordAtPos(p);
  if (!["const", "let", "var", "using"].includes(first.word)) return false;
  p = first.end;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let sawColon = false;
  let conditionalQuestions = 0;
  while (p <= endIdx) {
    p = skipJsTriviaAt(text, p);
    if (p > endIdx) break;
    const ch = charAtCodePoint(text, p);
    const next = text[p + 1] ?? "";
    if (isIdentStart(ch)) {
      const info = readWordAtPos(p);
      if (info.end > endIdx + 1) return false;
      if (info.end - 1 === endIdx && !sawColon && info.word !== "void") return false;
      p = info.end;
      continue;
    }
    if (/[0-9]/u.test(ch)) {
      let q = p;
      while (q <= endIdx) {
        const c = text[q]!;
        const prev = text[q - 1] ?? "";
        if (
          /[0-9A-Za-z_.]/u.test(c) ||
          ((c === "+" || c === "-") && (prev === "e" || prev === "E"))
        ) {
          q += 1;
          continue;
        }
        break;
      }
      p = q;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const end = skipQuotedAt(text, p, isTsx);
      if (end <= p || end > endIdx + 1) return false;
      p = end;
      continue;
    }
    if (ch === "=") {
      if (next === ">") {
        p += 2;
        continue;
      }
      if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) return false;
      p += 1;
      continue;
    }
    if (ch === "?" && (next === "." || next === "?")) {
      p += 2;
      continue;
    }
    if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      if (ch === ",") return false;
      if (ch === ":") {
        if (!sawColon) {
          sawColon = true;
          p += 1;
          continue;
        }
        if (conditionalQuestions > 0) {
          conditionalQuestions -= 1;
          p += 1;
          continue;
        }
        return false;
      }
      if (ch === "?") {
        if (!sawColon) return false;
        conditionalQuestions += 1;
        p += 1;
        continue;
      }
    }
    if (ch === "(") {
      paren += 1;
      p += 1;
      continue;
    }
    if (ch === ")") {
      if (paren === 0) return false;
      paren -= 1;
      p += 1;
      continue;
    }
    if (ch === "[") {
      bracket += 1;
      p += 1;
      continue;
    }
    if (ch === "]") {
      if (bracket === 0) return false;
      bracket -= 1;
      p += 1;
      continue;
    }
    if (ch === "{") {
      brace += 1;
      p += 1;
      continue;
    }
    if (ch === "}") {
      if (brace === 0) return false;
      brace -= 1;
      p += 1;
      continue;
    }
    if (ch === ";") {
      if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) return false;
      p += 1;
      continue;
    }
    if (ch === "<") {
      if (next === "=") return false;
      angle += 1;
      p += 1;
      continue;
    }
    if (ch === ">") {
      if (next === "=" || angle === 0) return false;
      angle -= 1;
      p += 1;
      continue;
    }
    p += 1;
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

const isForOfKeywordInText = (text: string, ofStartIdx: number, isTsx = false): boolean => {
  const beforeOfIdx = previousSignificantTextIndex(text, ofStartIdx, isTsx);
  if (beforeOfIdx < 0) return false;
  const beforeOf = charBeforeCodePoint(text, beforeOfIdx);
  const literalTypedEndpoint = isForOfLiteralTypedEndpointInText(text, beforeOfIdx, isTsx);
  if (beforeOf === "?" || beforeOf === "#") return false;
  if (beforeOf === "." && !literalTypedEndpoint) return false;
  const beforeOfWord = isIdentifierTextChar(beforeOf)
    ? readWordEndingAtInText(text, beforeOfIdx)?.word
    : undefined;
  const excludedWord =
    beforeOfWord !== undefined && FOR_OF_EXCLUDED_PRECEDING_WORDS.has(beforeOfWord);
  const bindingEnd =
    literalTypedEndpoint ||
    beforeOfWord !== undefined ||
    beforeOf === "]" ||
    beforeOf === "}" ||
    beforeOf === ")" ||
    beforeOf === ">";
  if (!bindingEnd) return false;
  const needsTypedValidation =
    literalTypedEndpoint || beforeOf === ">" || beforeOfWord === "void" || excludedWord;
  let p = ofStartIdx - 1;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let openParen = -1;
  let lineStart = -1;
  let lineEnd = -1;
  let lineCommentStart = -1;
  while (p >= 0) {
    if (p < lineStart || p > lineEnd) {
      let ls = p;
      while (ls > 0 && !isLineTerminator(text[ls - 1]!)) ls -= 1;
      let le = p;
      while (le < text.length && !isLineTerminator(text[le]!)) le += 1;
      lineStart = ls;
      lineEnd = le - 1;
      lineCommentStart = findLineCommentStartInLine(text, ls, le - 1, isTsx);
    }
    if (lineCommentStart >= 0 && p >= lineCommentStart) {
      p = lineCommentStart - 1;
      continue;
    }
    const ch = charBeforeCodePoint(text, p);
    if (ch === "'" || ch === '"' || ch === "`") {
      const open = skipQuotedBackwardInText(text, p, isTsx);
      if (open >= 0) {
        p = open - 1;
        continue;
      }
    }
    if (ch === "/") {
      const regexOpen = findRegexLiteralOpeningBefore(text, p, REGEX_PRECEDING_KEYWORDS, isTsx);
      if (regexOpen >= 0) {
        p = regexOpen - 1;
        continue;
      }
      if (p > 0 && text[p - 1] === "*") {
        const open = findBlockCommentOpenBefore(text, p, isTsx);
        if (open >= 0) {
          p = open - 1;
          continue;
        }
      }
    }
    if (isIdentifierTextChar(ch)) {
      const info = readWordEndingAtInText(text, p);
      if (info !== null) {
        if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && info.word === "of") {
          const earlierPrevIdx = previousSignificantTextIndex(text, info.start, isTsx);
          if (earlierPrevIdx >= 0 && isForOfBindingEndInText(text, earlierPrevIdx, isTsx)) {
            return false;
          }
        }
        p = info.start - 1;
        continue;
      }
    }
    if (ch === ")") parenDepth += 1;
    else if (ch === "(") {
      if (parenDepth === 0) {
        openParen = p;
        break;
      }
      parenDepth -= 1;
    } else if (ch === "]") bracketDepth += 1;
    else if (ch === "[") {
      if (bracketDepth === 0) return false;
      bracketDepth -= 1;
    } else if (ch === "}") braceDepth += 1;
    else if (ch === "{") {
      if (braceDepth === 0) return false;
      braceDepth -= 1;
    } else if (ch === ";" && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      return false;
    }
    p -= 1;
  }
  if (openParen < 0 || parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) {
    return false;
  }
  const keywordIdx = previousSignificantTextIndex(text, openParen, isTsx);
  if (keywordIdx < 0) return false;
  const keywordInfo = readWordEndingAtInText(text, keywordIdx);
  if (keywordInfo === null) return false;
  let validHeaderKeyword = false;
  if (keywordInfo.word === "for") {
    const beforeForIdx = previousSignificantTextIndex(text, keywordInfo.start, isTsx);
    validHeaderKeyword = !(
      beforeForIdx >= 0 &&
      (text[beforeForIdx] === "." || text[beforeForIdx] === "?")
    );
  } else if (keywordInfo.word === "await") {
    const beforeAwaitIdx = previousSignificantTextIndex(text, keywordInfo.start, isTsx);
    if (beforeAwaitIdx < 0) return false;
    const forInfo = readWordEndingAtInText(text, beforeAwaitIdx);
    if (forInfo?.word !== "for") return false;
    const beforeForIdx = previousSignificantTextIndex(text, forInfo.start, isTsx);
    validHeaderKeyword = !(
      beforeForIdx >= 0 &&
      (text[beforeForIdx] === "." || text[beforeForIdx] === "?")
    );
  }
  if (!validHeaderKeyword) return false;
  if (needsTypedValidation && !forOfTypedBindingEndsAtInText(text, openParen, beforeOfIdx, isTsx)) {
    return false;
  }
  return true;
};

const slashMayStartRegexInText = (
  text: string,
  start: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): boolean => {
  if (text[start] !== "/" || text[start + 1] === "/" || text[start + 1] === "*") return false;
  if (start > 0 && text[start - 1] === "<") return false;
  if (start > 0 && text[start - 1] === "*" && findBlockCommentOpenBefore(text, start, isTsx) >= 0) {
    return false;
  }
  const p = previousSignificantTextIndex(text, start, isTsx);
  if (p < 0) return true;
  const previous = charBeforeCodePoint(text, p);
  if (previous === "'" || previous === '"' || previous === "`") return false;
  if (previous === "/") return findRegexLiteralOpeningBefore(text, p, precedingKeywords, isTsx) < 0;
  if (previous === "!") return !isPostfixBangInText(text, p, precedingKeywords, isTsx);
  if (previous === "}") return !isExpressionClosingBraceInText(text, p, precedingKeywords, isTsx);
  if (previous === ")") {
    const openIdx = findMatchingOpenParenBackwardInText(text, p, isTsx);
    if (openIdx < 0) return false;
    const beforeOpenIdx = previousSignificantTextIndex(text, openIdx, isTsx);
    if (beforeOpenIdx < 0) return false;
    const beforeInfo = readWordEndingAtInText(text, beforeOpenIdx);
    if (
      beforeInfo === null ||
      !["if", "while", "for", "with", "catch", "switch"].includes(beforeInfo.word)
    ) {
      return false;
    }
    const beforeWordIdx = previousSignificantTextIndex(text, beforeInfo.start, isTsx);
    if (beforeWordIdx >= 0 && (text[beforeWordIdx] === "." || text[beforeWordIdx] === "?")) {
      return false;
    }
  } else if (previous === "]") {
    return false;
  } else if (isIdentifierTextChar(previous)) {
    const info = readWordEndingAtInText(text, p);
    if (info === null) return false;
    if (info.word === "of") {
      if (!isForOfKeywordInText(text, info.start, isTsx)) return false;
    } else if (!precedingKeywords.has(info.word)) {
      return false;
    }
  } else if (previous === "+" || previous === "-") {
    if (text[p - 1] === previous) return false;
  }
  return true;
};

export const trySkipRegexLiteralWithWords = (
  text: string,
  start: number,
  precedingKeywords: ReadonlySet<string>,
  isTsx = false,
): number => {
  if (!slashMayStartRegexInText(text, start, precedingKeywords, isTsx)) return -1;
  return tryScanRegexLiteral(text, start, isTsx);
};

const trySkipRegexLiteral = (text: string, start: number, isTsx = false): number =>
  trySkipRegexLiteralWithWords(text, start, REGEX_PRECEDING_KEYWORDS, isTsx);
interface ParenFrame {
  readonly controlKeyword: string | null;
  readonly isFunctionParams: boolean;
  readonly functionIsExpression: boolean;
  forOfKeywordSeen: boolean;
}

type BraceKind = "block" | "expression" | "type" | "jsxExpr" | "jsxTagExpr";

interface HelperTypeAliasState {
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  angleDepth: number;
}

interface HelperVarDeclState {
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  hasType: boolean;
  hasInit: boolean;
}

interface HelperPendingFunctionBodyState {
  readonly kind: "block" | "expression";
  readonly baseBrace: number;
  readonly baseParen: number;
  readonly baseBracket: number;
  inReturnType: boolean;
}

const isForHeaderFrame = (frame: ParenFrame | undefined): boolean =>
  frame?.controlKeyword === "for" || frame?.controlKeyword === "for-await";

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
  "of",
  "as",
  "satisfies",
  "extends",
]);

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

// Symmetric counterpart to parse-time detection in check-code-quality-changed.ts:
// typed bindings (`for (const y: T of ...)`) can end with `>`, `void`, or a literal type.
const isForOfLiteralTypeToken = (token: {
  readonly kind: string;
  readonly value: string;
}): boolean =>
  token.kind === "string" ||
  token.kind === "number" ||
  token.kind === "template" ||
  (token.kind === "other" &&
    ["string", "number", "template", "template-start"].includes(token.value)) ||
  (token.kind === "ident" && /^[0-9]/u.test(token.value));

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
  if (!isForOfLiteralTypeToken(endpoint)) {
    const angleClose = endpoint.kind === "punct" && endpoint.value === ">";
    const identType = endpoint.kind === "ident";
    if (!angleClose && !identType) return false;
  }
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
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let sawColon = false;
  let conditionalQuestions = 0;
  const first = tokens[forOpenIdx + 1];
  if (!(first?.kind === "ident" && ["const", "let", "var", "using"].includes(first.value))) {
    return false;
  }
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
    if (tok.kind === "punct") {
      if (tok.value === ")") {
        if (paren === 0) return false;
        paren -= 1;
        continue;
      }
      if (tok.value === "(") {
        paren += 1;
        continue;
      }
      if (tok.value === "]") {
        if (bracket === 0) return false;
        bracket -= 1;
        continue;
      }
      if (tok.value === "[") {
        bracket += 1;
        continue;
      }
      if (tok.value === "}") {
        if (brace === 0) return false;
        brace -= 1;
        continue;
      }
      if (tok.value === "{" || tok.value === "${") {
        brace += 1;
        continue;
      }
      if (paren === 0 && bracket === 0 && brace === 0) {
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
        if (angle > 0) continue;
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

const isForOfBindingEndToken = (
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }>,
  beforeOfIdx: number,
): boolean => {
  const beforeOf = tokens[beforeOfIdx];
  if (beforeOf === undefined) return false;
  if (beforeOf.kind === "ident") {
    if (/^[0-9]/u.test(beforeOf.value)) return forOfTypedBindingEndsBeforeOf(tokens, beforeOfIdx);
    if (!FOR_OF_NON_BINDING_PRECEDING_WORDS.has(beforeOf.value)) return true;
    return forOfTypedBindingEndsBeforeOf(tokens, beforeOfIdx);
  }
  if (
    beforeOf.kind === "string" ||
    beforeOf.kind === "number" ||
    beforeOf.kind === "template" ||
    (beforeOf.kind === "other" &&
      ["string", "number", "template", "template-start"].includes(beforeOf.value))
  ) {
    return forOfTypedBindingEndsBeforeOf(tokens, beforeOfIdx);
  }
  if (beforeOf.value === "]" || beforeOf.value === "}" || beforeOf.value === ")") return true;
  return beforeOf.value === ">" && forOfTypedBindingEndsBeforeOf(tokens, beforeOfIdx);
};

const isForOfKeywordToken = (
  word: string,
  topParen: ParenFrame | undefined,
  tokens: ReadonlyArray<{ readonly kind: string; readonly value: string }> | undefined,
  beforeOfIdx = -1,
): boolean => {
  if (word !== "of" || !isForHeaderFrame(topParen) || topParen === undefined) return false;
  if (topParen.forOfKeywordSeen) return false;
  if (tokens === undefined || beforeOfIdx < 0) return false;
  if (!isForOfBindingEndToken(tokens, beforeOfIdx)) return false;
  topParen.forOfKeywordSeen = true;
  return true;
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

const stripJsComments = (source: string, isTsx = false): string => {
  let out = "";
  let i = 0;
  let mode: "code" | "template" | "jsxText" | "jsxTag" = "code";
  const templateBraceDepths: Array<number> = [];
  const templateReturnModes: Array<{
    readonly mode: "code" | "jsxTag";
    readonly outStart: number;
  }> = [];
  const parenStack: Array<ParenFrame> = [];
  const parenOpenIndices: Array<number> = [];
  const braceKindStack: Array<BraceKind> = [];
  const tokenHistory: Array<{
    readonly kind: "ident" | "punct" | "other";
    readonly value: string;
    readonly line: number;
    readonly braceKind?: BraceKind;
  }> = [];
  let controlHeaderKeyword: string | null = null;
  let afterDot = false;
  let canStartRegex = true;
  let codeOnLine = false;
  let currentLine = 1;
  let pendingStatementStart = false;
  let bracketDepth = 0;
  let keywordStmtActive = false;
  let typeAliasState: HelperTypeAliasState | null = null;
  let varDeclState: HelperVarDeclState | null = null;
  let pendingFunctionBody: HelperPendingFunctionBodyState | null = null;
  let pendingFunctionContext: "declaration" | "expression" | null = null;
  let pendingFunctionExportDefault = false;
  const pendingClassContexts: Array<{
    readonly kind: "declaration" | "expression";
    readonly baseBrace: number;
    readonly baseParen: number;
    readonly baseBracket: number;
  }> = [];
  let lastClosedParen: ParenFrame | null = null;
  const jsxTagStack: Array<{
    angleDepth: number;
    readonly closing: boolean;
    readonly returnMode: "code" | "jsxText";
    lastSignificantChar: string;
  }> = [];
  const jsxElementStack: Array<"code" | "jsxText"> = [];

  const isAtBase = (base: {
    readonly baseBrace: number;
    readonly baseParen: number;
    readonly baseBracket: number;
  }): boolean =>
    braceKindStack.length === base.baseBrace &&
    parenStack.length === base.baseParen &&
    bracketDepth === base.baseBracket;

  const TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS = new Set([
    "keyof",
    "typeof",
    "readonly",
    "infer",
    "unique",
    "new",
    "import",
  ]);

  const typeTokenEndsTypeBase = (entry: (typeof tokenHistory)[number] | undefined): boolean => {
    if (entry === undefined) return false;
    if (entry.kind === "ident") return !TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS.has(entry.value);
    if (entry.kind === "punct") return [")", "]", "}", ">"].includes(entry.value);
    return entry.kind === "other" && ["number", "string", "template"].includes(entry.value);
  };

  const isTypePredicateIsTokenAt = (idx: number): boolean => {
    const prev = tokenHistory[idx - 1];
    if (prev === undefined) return false;
    if (!(
      prev.kind === "ident" ||
      prev.value === ")" ||
      prev.value === "]" ||
      prev.value === "}"
    )) {
      return false;
    }
    let k = idx - 2;
    if (tokenHistory[k]?.kind === "ident" && tokenHistory[k]!.value === "asserts") k -= 1;
    const before = tokenHistory[k];
    if (before === undefined) return false;
    if (before.kind === "punct" && before.value === "=>") return true;
    if (before.kind === "punct" && before.value === ":") {
      const beforeColon = tokenHistory[k - 1];
      return (
        beforeColon?.kind === "punct" && (beforeColon.value === ")" || beforeColon.value === ">")
      );
    }
    return false;
  };

  const tokenCanEndTypeAt = (idx: number, nextWord: string): boolean => {
    const entry = tokenHistory[idx];
    if (entry === undefined) return false;
    if (entry.kind === "ident") {
      if (TYPE_ALIAS_INCOMPLETE_PREFIX_IDENTS.has(entry.value)) return false;
      if (entry.value === "abstract") return nextWord !== "new";
      if (entry.value === "extends") return !typeTokenEndsTypeBase(tokenHistory[idx - 1]);
      if (entry.value === "is") return !isTypePredicateIsTokenAt(idx);
      return true;
    }
    if (entry.kind === "punct") return [")", "]", "}", ">"].includes(entry.value);
    return entry.kind === "other" && ["number", "string", "template"].includes(entry.value);
  };

  const nextTokenStartsTypePredicateIs = (nextWord: string): boolean => {
    if (nextWord !== "is") return false;
    if (!isTypePredicateTypeStartInText(source, i + 2)) return false;
    const lastIdx = tokenHistory.length - 1;
    const prev = tokenHistory[lastIdx];
    if (prev === undefined) return false;
    if (!(
      prev.kind === "ident" ||
      prev.value === ")" ||
      prev.value === "]" ||
      prev.value === "}"
    )) {
      return false;
    }
    let k = lastIdx - 1;
    if (!(tokenHistory[k]?.kind === "ident" && tokenHistory[k]!.value === "asserts")) return false;
    k -= 1;
    const before = tokenHistory[k];
    if (before === undefined) return false;
    if (before.kind === "punct" && before.value === "=>") return true;
    if (before.kind === "punct" && before.value === ":") {
      const beforeColon = tokenHistory[k - 1];
      return (
        beforeColon?.kind === "punct" && (beforeColon.value === ")" || beforeColon.value === ">")
      );
    }
    return false;
  };

  const trackHistoryEntry = (entry: (typeof tokenHistory)[number]) => {
    if (entry.kind === "punct") {
      if (entry.value === "[") bracketDepth += 1;
      else if (entry.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
    if (typeAliasState !== null) {
      if (entry.value === "<") typeAliasState.angleDepth += 1;
      else if (entry.value === ">" && typeAliasState.angleDepth > 0) typeAliasState.angleDepth -= 1;
    }
    if (entry.kind === "punct" && entry.value === ":") {
      if (pendingFunctionBody !== null && !pendingFunctionBody.inReturnType) {
        const prev = tokenHistory[tokenHistory.length - 2];
        if (prev?.kind === "punct" && prev.value === ")") {
          pendingFunctionBody.inReturnType = true;
        } else {
          pendingFunctionBody = null;
        }
      }
      if (varDeclState !== null && isAtBase(varDeclState)) varDeclState.hasType = true;
    }
    if (
      entry.kind === "punct" &&
      entry.value === "=" &&
      varDeclState !== null &&
      isAtBase(varDeclState)
    ) {
      varDeclState.hasInit = true;
    }
    if (entry.kind === "punct" && entry.value === ";") {
      keywordStmtActive = false;
      if (typeAliasState !== null && isAtBase(typeAliasState) && typeAliasState.angleDepth === 0) {
        typeAliasState = null;
      }
      if (varDeclState !== null && isAtBase(varDeclState)) varDeclState = null;
      if (pendingFunctionBody !== null && isAtBase(pendingFunctionBody)) pendingFunctionBody = null;
    }
    if (
      entry.kind === "ident" &&
      (entry.value === "break" || entry.value === "continue" || entry.value === "debugger") &&
      isStatementKeywordPosition(entry)
    ) {
      keywordStmtActive = true;
    }
    if (entry.kind === "punct" && entry.value === "}") {
      if (pendingFunctionBody !== null && braceKindStack.length < pendingFunctionBody.baseBrace) {
        pendingFunctionBody = null;
      }
    }
  };

  const pushHistory = (
    kind: "ident" | "punct" | "other",
    value: string,
    meta?: { readonly braceKind?: BraceKind },
  ) => {
    const entry = {
      kind,
      value,
      line: currentLine,
      ...(meta?.braceKind !== undefined ? { braceKind: meta.braceKind } : {}),
    };
    tokenHistory.push(entry);
    trackHistoryEntry(entry);
  };

  const readWordAt = (pos: number): string => {
    if (!isIdentStart(charAtCodePoint(source, pos))) return "";
    let k = pos + charAtCodePoint(source, pos).length;
    while (k < source.length) {
      const cp = charAtCodePoint(source, k);
      if (!isIdentPart(cp)) break;
      k += cp.length;
    }
    return source.slice(pos, k);
  };

  const isMethodParamsHeader = (openParenIdx: number): boolean => {
    let nameIdx = openParenIdx - 1;
    if (nameIdx < 0) return false;
    let nameTok = tokenHistory[nameIdx]!;
    if (nameTok.value === ">") {
      let angleDepth = 1;
      let k = nameIdx - 1;
      while (k >= 0 && angleDepth > 0) {
        if (tokenHistory[k]!.value === ">") angleDepth += 1;
        else if (tokenHistory[k]!.value === "<") angleDepth -= 1;
        k -= 1;
      }
      if (angleDepth !== 0) return false;
      nameIdx = k;
      nameTok = tokenHistory[nameIdx]!;
    }
    if (!nameTok) return false;
    if (!(nameTok.kind === "ident" || nameTok.value === "]")) return false;
    let p = nameIdx - 1;
    while (p >= 0) {
      const t = tokenHistory[p]!;
      if (
        t.kind === "ident" &&
        [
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
        ].includes(t.value)
      ) {
        p -= 1;
        continue;
      }
      if (t.value === "*") {
        p -= 1;
        continue;
      }
      break;
    }
    const before = p >= 0 ? tokenHistory[p] : undefined;
    if (!before) return false;
    return (
      before.value === "{" || before.value === "}" || before.value === ";" || before.value === ","
    );
  };

  const isTypeAliasEqualsBefore = (eqIdx: number): boolean => {
    if (tokenHistory[eqIdx]?.kind !== "punct" || tokenHistory[eqIdx]?.value !== "=") {
      return false;
    }
    let q = eqIdx - 1;
    if (tokenHistory[q]?.kind === "punct" && tokenHistory[q]?.value === ">") {
      let depth = 1;
      q -= 1;
      while (q >= 0 && depth > 0) {
        const tok = tokenHistory[q]!;
        if (tok.kind === "punct" && tok.value === ">") depth += 1;
        else if (tok.kind === "punct" && tok.value === "<") depth -= 1;
        q -= 1;
      }
    }
    if (tokenHistory[q]?.kind !== "ident") return false;
    q -= 1;
    return tokenHistory[q]?.kind === "ident" && tokenHistory[q]?.value === "type";
  };
  const isTypeAliasBodyBrace = (): boolean => isTypeAliasEqualsBefore(tokenHistory.length - 1);

  const isStatementColonAt = (colonIdx: number): boolean => {
    const topKind = braceKindStack[braceKindStack.length - 1];
    if (topKind !== undefined && topKind !== "block") return false;
    const label = tokenHistory[colonIdx - 1];
    if (label?.kind === "ident" && label.value === "default") return true;
    let parenDepth = 0;
    let bracketDepthScan = 0;
    let braceDepthScan = 0;
    let nestedColons = 0;
    for (let scan = colonIdx - 1; scan >= 0; scan -= 1) {
      const tok = tokenHistory[scan]!;
      if (tok.kind === "punct") {
        if (tok.value === ")") {
          parenDepth += 1;
        } else if (tok.value === "(") {
          if (parenDepth === 0) break;
          parenDepth -= 1;
        } else if (tok.value === "]") {
          bracketDepthScan += 1;
        } else if (tok.value === "[") {
          if (bracketDepthScan === 0) break;
          bracketDepthScan -= 1;
        } else if (tok.value === "}") {
          braceDepthScan += 1;
        } else if (tok.value === "{") {
          if (braceDepthScan === 0) break;
          braceDepthScan -= 1;
        } else if (parenDepth === 0 && bracketDepthScan === 0 && braceDepthScan === 0) {
          if (tok.value === ";") break;
          if (tok.value === ":") {
            nestedColons += 1;
            continue;
          }
          if (tok.value === "?") {
            if (nestedColons > 0) {
              nestedColons -= 1;
              continue;
            }
            break;
          }
        }
      } else if (
        parenDepth === 0 &&
        bracketDepthScan === 0 &&
        braceDepthScan === 0 &&
        tok.kind === "ident" &&
        tok.value === "case"
      ) {
        return true;
      }
    }
    if (label?.kind !== "ident") return false;
    if (tokenHistory[colonIdx - 2]?.value === "." || tokenHistory[colonIdx - 2]?.value === "?.")
      return false;
    const before = tokenHistory[colonIdx - 2];
    if (before === undefined) return true;
    if (before.line < label.line && precedingTokenEndsStatement(tokenHistory, colonIdx - 2))
      return true;
    if (before.kind === "punct") {
      return [";", "{", "}", ")", ":"].includes(before.value);
    }
    return before.kind === "ident" && before.value === "else";
  };
  const isBlockBraceAfterColon = (): boolean => isStatementColonAt(tokenHistory.length - 1);
  const findDecoratorPrefixInHistory = (
    endIdx: number,
  ): { readonly beforeIdx: number; readonly firstDecoratorIdx: number } | null => {
    if (endIdx < 0) return null;
    let idx = endIdx;
    let firstDecoratorIdx = -1;
    while (idx >= 0) {
      const tok = tokenHistory[idx]!;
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
          const t = tokenHistory[cursor]!;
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

  const isStatementKeywordPosition = (entry: (typeof tokenHistory)[number]): boolean => {
    const prev = tokenHistory[tokenHistory.length - 2];
    if (prev === undefined) return true;
    if (prev.kind === "punct") {
      if (prev.value === ";") return true;
      if (prev.value === "{") return prev.braceKind === "block";
      if (prev.value === "}") return prev.braceKind === "block" || prev.braceKind === "type";
      if (prev.value === ":") {
        const topKind = braceKindStack[braceKindStack.length - 1];
        if (topKind === "expression" || topKind === "type") return false;
        for (let k = tokenHistory.length - 3; k >= 0; k -= 1) {
          const t = tokenHistory[k]!;
          if (t.kind === "ident" && t.value === "case") return true;
          if (
            t.kind === "punct" &&
            (t.value === ";" ||
              t.value === ":" ||
              t.value === "{" ||
              t.value === "}" ||
              t.value === "?")
          ) {
            break;
          }
        }
        const label = tokenHistory[tokenHistory.length - 3];
        if (label?.kind === "ident") {
          const before = tokenHistory[tokenHistory.length - 4];
          return (
            before === undefined ||
            (before.line < label.line &&
              precedingTokenEndsStatement(tokenHistory, tokenHistory.length - 4)) ||
            (before.kind === "ident" && before.value === "else") ||
            (before.kind === "punct" && [";", "{", "}", ")", ":"].includes(before.value))
          );
        }
        return false;
      }
      return false;
    }
    if (entry.kind === "ident" && (prev.value === "else" || prev.value === "do")) return true;
    if (entry.line > prev.line) {
      const topKind = braceKindStack[braceKindStack.length - 1];
      return (
        topKind !== "expression" && topKind !== "type" && prev.value !== "." && prev.value !== "?."
      );
    }
    return false;
  };

  const isDeclarationContext = (atLineStart = false, endIdx = tokenHistory.length - 1): boolean => {
    let idx = endIdx;
    while (idx >= 0) {
      const tok = tokenHistory[idx]!;
      if (
        tok.kind === "ident" &&
        (tok.value === "async" || tok.value === "declare" || tok.value === "abstract")
      ) {
        idx -= 1;
        continue;
      }
      if (tok.kind === "punct") {
        if (tok.value === ":") return isStatementColonAt(idx);
        if (tok.value === ";" || tok.value === "{" || tok.value === "}" || tok.value === ")") {
          return true;
        }
        if (
          tok.value === "]" ||
          tok.value === "++" ||
          tok.value === "--" ||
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
        return !NON_CONTINUATION_IDENTS.has(tok.value);
      }
      return atLineStart;
    }
    return true;
  };

  const isExportDefaultContext = (endIdx = tokenHistory.length - 1): boolean => {
    let idx = endIdx;
    while (idx >= 0) {
      const tok = tokenHistory[idx]!;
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
        tokenHistory[idx - 1]?.kind === "ident" &&
        tokenHistory[idx - 1]?.value === "export"
      );
    }
    return false;
  };
  const isColonTypeAnnotationAt = (colonIdx: number): boolean => {
    let depth = 0;
    for (let k = colonIdx - 1; k >= 0; k -= 1) {
      const t = tokenHistory[k]!;
      if (t.kind !== "punct") continue;
      if (t.value === ")" || t.value === "]" || t.value === "}") {
        depth += 1;
        continue;
      }
      if (t.value === "(" || t.value === "[" || t.value === "{") {
        if (depth > 0) {
          depth -= 1;
          continue;
        }
        break;
      }
      if (depth === 0 && t.value === "?") return false;
      if (depth === 0 && (t.value === ";" || t.value === ":")) break;
    }
    const lhs = colonIdx - 1;
    if (lhs < 0) return false;
    if (tokenHistory[lhs]!.value === ")") return true;
    let openerDepth = 0;
    for (let k = colonIdx - 1; k >= 0; k -= 1) {
      const t = tokenHistory[k]!;
      if (t.kind !== "punct") continue;
      if (t.value === ")" || t.value === "]" || t.value === "}") {
        openerDepth += 1;
        continue;
      }
      if (t.value === "(" || t.value === "[" || t.value === "{") {
        if (openerDepth > 0) {
          openerDepth -= 1;
          continue;
        }
        if (t.value === "(") return true;
        if (t.value === "[") return false;
        return isTypeBodyBraceAt(k);
      }
    }
    let target = lhs;
    if (tokenHistory[target]?.value === "!" || tokenHistory[target]?.value === "?") target -= 1;
    if (target < 0) return false;
    const before = tokenHistory[target - 1];
    if (
      before?.kind === "ident" &&
      [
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
      ].includes(before.value)
    ) {
      return true;
    }
    return before?.value === "...";
  };

  const findEnclosingBraceBefore = (idx: number): number => {
    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    for (let k = idx - 1; k >= 0; k -= 1) {
      const tok = tokenHistory[k]!;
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
        if (braceDepth === 0) return k;
        braceDepth -= 1;
      }
    }
    return -1;
  };

  const isTypeBodyBraceAt = (braceIdx: number): boolean => {
    if (tokenHistory[braceIdx]?.kind !== "punct" || tokenHistory[braceIdx]?.value !== "{") {
      return false;
    }
    const before = tokenHistory[braceIdx - 1];
    if (before?.value === "=") return isTypeAliasEqualsBefore(braceIdx - 1);
    if (before?.value === ":") return isColonTypeAnnotationAt(braceIdx - 1);
    let q = braceIdx - 1;
    let parenDepth = 0;
    let bracketDepth = 0;
    let angleDepth = 0;
    while (q >= 0) {
      const tok = tokenHistory[q]!;
      if (tok.kind === "punct") {
        if (tok.value === ")") parenDepth += 1;
        else if (tok.value === "(") {
          if (parenDepth === 0) return false;
          parenDepth -= 1;
        } else if (tok.value === "]") bracketDepth += 1;
        else if (tok.value === "[") {
          if (bracketDepth === 0) return false;
          bracketDepth -= 1;
        } else if (parenDepth === 0 && bracketDepth === 0) {
          if (tok.value === ">") angleDepth += 1;
          else if (tok.value === "<") {
            if (angleDepth === 0) return false;
            angleDepth -= 1;
          } else if (angleDepth === 0 && [";", "{", "}", "=", "=>", ":", ","].includes(tok.value)) {
            return false;
          }
        }
      } else if (
        tok.kind === "ident" &&
        parenDepth === 0 &&
        bracketDepth === 0 &&
        angleDepth === 0
      ) {
        if (["interface", "class", "namespace", "module", "enum"].includes(tok.value)) return true;
        if (
          [
            "function",
            "if",
            "while",
            "for",
            "switch",
            "catch",
            "with",
            "return",
            "const",
            "let",
            "var",
          ].includes(tok.value)
        )
          return false;
      }
      q -= 1;
    }
    return false;
  };

  const isTypeAngleAtIndex = (idx: number, depth = 0): boolean => {
    if (depth > 12 || idx <= 0) return false;
    if (typeAliasState !== null) return true;
    const prev = tokenHistory[idx - 1];
    if (prev === undefined) return false;
    if (prev.value === "<") return isTypeAngleAtIndex(idx - 1, depth + 1);
    if (prev.value === "{") return isTypeBodyBraceAt(idx - 1);
    if (prev.value === ";" || prev.value === ",") {
      const braceIdx = findEnclosingBraceBefore(idx);
      return braceIdx >= 0 && isTypeBodyBraceAt(braceIdx);
    }
    if (prev.kind === "ident") {
      if (prev.value === "new") {
        const braceIdx = findEnclosingBraceBefore(idx);
        if (braceIdx >= 0 && isTypeBodyBraceAt(braceIdx)) return true;
      }
      let h = idx - 1;
      while (
        h >= 2 &&
        tokenHistory[h - 1]!.value === "." &&
        tokenHistory[h - 2]!.kind === "ident"
      ) {
        h -= 2;
      }
      const beforeHead = tokenHistory[h - 1];
      if (
        beforeHead?.kind === "ident" &&
        (beforeHead.value === "extends" || beforeHead.value === "implements")
      ) {
        return true;
      }
      let p = h - 1;
      while (
        p >= 0 &&
        tokenHistory[p]!.kind === "ident" &&
        ["abstract", "declare", "default", "export", "async", "const", "let", "var"].includes(
          tokenHistory[p]!.value,
        )
      ) {
        p -= 1;
      }
      if (
        p >= 0 &&
        tokenHistory[p]!.kind === "ident" &&
        ["class", "interface", "type", "function", "enum", "namespace"].includes(
          tokenHistory[p]!.value,
        )
      ) {
        return true;
      }
      if (
        beforeHead?.kind === "ident" &&
        ["as", "satisfies", "keyof", "readonly", "infer", "typeof"].includes(beforeHead.value)
      ) {
        return true;
      }
      if (beforeHead?.value === ":") return isColonTypeAnnotationAt(h - 1);
      return false;
    }
    if (prev.value === ":") return isColonTypeAnnotationAt(idx - 1);
    if (prev.value === "=") return isTypeAliasBodyBrace();
    return false;
  };

  const isCurrentAngleTypeContext = (): boolean => {
    if (typeAliasState !== null) return true;
    if (pendingFunctionBody?.inReturnType === true && isAtBase(pendingFunctionBody)) return true;
    return isTypeAngleAtIndex(tokenHistory.length);
  };

  const isControlHeaderCloseParenHelper = (closeIdx: number): boolean => {
    let depth = 0;
    for (let k = closeIdx - 1; k >= 0; k -= 1) {
      const t = tokenHistory[k]!;
      if (t.kind !== "punct") continue;
      if (t.value === ")") {
        depth += 1;
        continue;
      }
      if (t.value === "(") {
        if (depth > 0) {
          depth -= 1;
          continue;
        }
        const callee = tokenHistory[k - 1];
        if (callee?.kind === "ident") {
          return (
            callee.value === "if" ||
            callee.value === "while" ||
            callee.value === "for" ||
            callee.value === "with" ||
            (callee.value === "await" && tokenHistory[k - 2]?.value === "for")
          );
        }
        return false;
      }
    }
    return false;
  };

  const isJsxExpressionStart = (statementStart: boolean): boolean => {
    if (statementStart || pendingStatementStart) return true;
    const prev = tokenHistory[tokenHistory.length - 1];
    if (prev === undefined) return true;
    const prefixValues = new Set([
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
    if (prev.kind === "other") return false;
    if (!prefixValues.has(prev.value)) return false;
    if (
      prev.kind === "ident" &&
      (tokenHistory[tokenHistory.length - 2]?.value === "." ||
        tokenHistory[tokenHistory.length - 2]?.value === "?.")
    ) {
      return false;
    }
    if (prev.value === "!") {
      const before = tokenHistory[tokenHistory.length - 2];
      const postfix =
        before !== undefined &&
        before.line === prev.line &&
        (before.kind === "other" ||
          (before.kind === "ident" &&
            ![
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
              "const",
              "let",
              "var",
              "function",
              "class",
              "if",
              "while",
              "for",
              "with",
              "import",
              "export",
              "default",
              "extends",
              "implements",
              "as",
              "satisfies",
              "of",
            ].includes(before.value)) ||
          (before.kind === "punct" && [")", "]", "}", "!"].includes(before.value)));
      return !postfix;
    }
    if (prev.value === "default") {
      return (
        tokenHistory[tokenHistory.length - 2]?.kind === "ident" &&
        tokenHistory[tokenHistory.length - 2]?.value === "export"
      );
    }
    if (prev.value === ")") return isControlHeaderCloseParenHelper(tokenHistory.length - 1);
    if (prev.value === "}") return prev.braceKind === "block" || prev.braceKind === "type";
    return true;
  };

  const isTypeAliasStart = (afterWord: number): boolean => {
    const nameStart = skipJsTriviaAt(source, afterWord);
    if (!isIdentStart(charAtCodePoint(source, nameStart))) return false;
    let p = nameStart + charAtCodePoint(source, nameStart).length;
    while (p < source.length) {
      const cp = charAtCodePoint(source, p);
      if (!isIdentPart(cp)) break;
      p += cp.length;
    }
    p = skipJsTriviaAt(source, p);
    if (source[p] === "<") {
      let depth = 1;
      p += 1;
      while (p < source.length && depth > 0) {
        const c = source[p]!;
        if (c === "'" || c === '"' || c === "`") {
          p = skipQuotedAt(source, p, isTsx);
          continue;
        }
        if (c === "/" && source[p + 1] === "/") {
          p += 2;
          while (p < source.length && !isLineTerminator(source[p]!)) p += 1;
          continue;
        }
        if (c === "/" && source[p + 1] === "*") {
          p += 2;
          while (p < source.length && !(source[p] === "*" && source[p + 1] === "/")) p += 1;
          p = Math.min(source.length, p + 2);
          continue;
        }
        if (c === "=" && source[p + 1] === ">") {
          p += 2;
          continue;
        }
        if (c === "<") depth += 1;
        else if (c === ">") depth -= 1;
        p += 1;
      }
      if (depth !== 0) return false;
      p = skipJsTriviaAt(source, p);
      return source[p] === "=" && source[p + 1] !== "=" && source[p + 1] !== ">";
    }
    return source[p] === "=" && source[p + 1] !== "=" && source[p + 1] !== ">";
  };

  const maybeApplyAsiBoundary = () => {
    if (tokenHistory.length === 0) return;
    const last = tokenHistory[tokenHistory.length - 1]!;
    if (currentLine <= last.line) return;
    const nextChar = source[i] ?? "";
    const nextWord = isIdentStart(charAtCodePoint(source, i)) ? readWordAt(i) : "";
    let boundary = false;
    if (
      typeAliasState !== null &&
      isAtBase(typeAliasState) &&
      typeAliasState.angleDepth === 0 &&
      !nextTokenStartsTypePredicateIs(nextWord) &&
      tokenCanEndTypeAt(tokenHistory.length - 1, nextWord) &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":" &&
      !(nextChar === "=" && source[i + 1] !== "=")
    ) {
      typeAliasState = null;
      boundary = true;
    }
    if (
      pendingFunctionBody !== null &&
      isAtBase(pendingFunctionBody) &&
      tokenCanEndTypeAt(tokenHistory.length - 1, nextWord) &&
      nextChar !== "{" &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":"
    ) {
      pendingFunctionBody = null;
      boundary = true;
    }
    if (
      varDeclState !== null &&
      isAtBase(varDeclState) &&
      varDeclState.hasType &&
      !varDeclState.hasInit &&
      tokenCanEndTypeAt(tokenHistory.length - 1, nextWord) &&
      nextChar !== "|" &&
      nextChar !== "&" &&
      nextChar !== "." &&
      nextChar !== "?" &&
      nextChar !== ":"
    ) {
      varDeclState = null;
      boundary = true;
    }
    if (keywordStmtActive) {
      keywordStmtActive = false;
      boundary = true;
    }
    if (!boundary && last.kind === "other" && last.value === "string") {
      const prev = tokenHistory[tokenHistory.length - 2];
      if (prev?.kind === "ident" && (prev.value === "from" || prev.value === "import")) {
        const word = readWordAt(skipJsTriviaAt(source, i));
        if (word !== "with" && word !== "assert") boundary = true;
      }
    }
    if (boundary) {
      pendingStatementStart = true;
      canStartRegex = true;
    }
  };

  while (i < source.length) {
    if (mode === "template") {
      const ch = source[i]!;
      const next = source[i + 1];
      const templateFrame = templateReturnModes[templateReturnModes.length - 1];
      const blankTemplateText = templateFrame?.mode === "jsxTag";
      if (ch === "\\") {
        if (!blankTemplateText) out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "`") {
        const returnFrame = templateReturnModes.pop();
        if (returnFrame?.mode === "jsxTag") {
          mode = "jsxTag";
          const top = jsxTagStack[jsxTagStack.length - 1];
          if (top) top.lastSignificantChar = "`";
        } else {
          out += ch;
          mode = "code";
          canStartRegex = false;
          codeOnLine = true;
        }
        i += 1;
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
      if (isLineTerminator(ch)) currentLine += 1;
      if (!blankTemplateText) out += ch;
      i += 1;
      continue;
    }
    if (mode === "jsxText") {
      const ch = source[i]!;
      if (isLineTerminator(ch)) {
        currentLine += 1;
        i += 1;
        continue;
      }
      if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          templateBraceDepths[templateBraceDepths.length - 1] =
            templateBraceDepths[templateBraceDepths.length - 1]! + 1;
        }
        braceKindStack.push("jsxExpr");
        mode = "code";
        out += " ";
        i += 1;
        canStartRegex = true;
        controlHeaderKeyword = null;
        afterDot = false;
        continue;
      }
      if (ch === "<") {
        let look = i + 1;
        while (
          look < source.length &&
          (isLineTerminator(source[look]!) || /\s/u.test(source[look]!))
        ) {
          look += 1;
        }
        const jsxNext = charAtCodePoint(source, look);
        if (jsxNext === "/") {
          jsxTagStack.push({
            angleDepth: 1,
            closing: true,
            returnMode: "jsxText",
            lastSignificantChar: "<",
          });
          mode = "jsxTag";
          i += 1;
          continue;
        }
        if (jsxNext === ">" || (jsxNext !== undefined && isJsxNameStart(jsxNext))) {
          jsxTagStack.push({
            angleDepth: 1,
            closing: false,
            returnMode: "jsxText",
            lastSignificantChar: "<",
          });
          mode = "jsxTag";
          i += 1;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (mode === "jsxTag") {
      const ch = source[i]!;
      const top = jsxTagStack[jsxTagStack.length - 1];
      if (top === undefined) {
        mode = "code";
        i += 1;
        continue;
      }
      if (isLineTerminator(ch)) {
        currentLine += 1;
        i += 1;
        continue;
      }
      if (/\s/u.test(ch)) {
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
        while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
          if (isLineTerminator(source[i]!)) currentLine += 1;
          i += 1;
        }
        i = Math.min(source.length, i + 2);
        continue;
      }
      if (ch === "`") {
        i += 1;
        templateReturnModes.push({ mode: "jsxTag", outStart: out.length });
        mode = "template";
        continue;
      }
      if (ch === "'" || ch === '"') {
        const quote = ch;
        i += 1;
        while (i < source.length) {
          if (source[i] === quote) {
            i += 1;
            break;
          }
          if (isLineTerminator(source[i]!)) currentLine += 1;
          i += 1;
        }
        top.lastSignificantChar = quote;
        continue;
      }
      if (ch === "=" && source[i + 1] === ">") {
        i += 2;
        top.lastSignificantChar = ">";
        continue;
      }
      if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
        i += 3;
        top.lastSignificantChar = ".";
        continue;
      }
      if (ch === "<") {
        top.angleDepth += 1;
        top.lastSignificantChar = "<";
        i += 1;
        continue;
      }
      if (ch === "{") {
        if (templateBraceDepths.length > 0) {
          templateBraceDepths[templateBraceDepths.length - 1] =
            templateBraceDepths[templateBraceDepths.length - 1]! + 1;
        }
        braceKindStack.push("jsxTagExpr");
        mode = "code";
        out += " ";
        i += 1;
        canStartRegex = true;
        controlHeaderKeyword = null;
        afterDot = false;
        codeOnLine = true;
        continue;
      }
      if (ch === ">") {
        const selfClosing = top.lastSignificantChar === "/";
        top.angleDepth -= 1;
        i += 1;
        if (top.angleDepth <= 0) {
          jsxTagStack.pop();
          canStartRegex = false;
          controlHeaderKeyword = null;
          afterDot = false;
          codeOnLine = true;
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
      top.lastSignificantChar = ch;
      i += 1;
      continue;
    }

    const ch = source[i]!;
    const next = source[i + 1];
    const next2 = source[i + 2];

    if (isLineTerminator(ch)) {
      out += ch;
      i += 1;
      codeOnLine = false;
      currentLine += 1;
      continue;
    }
    if (/\s/u.test(ch)) {
      out += ch;
      i += 1;
      continue;
    }
    // Line comments
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && !isLineTerminator(source[i]!)) i += 1;
      continue;
    }
    // Block comments
    if (ch === "/" && next === "*") {
      i += 2;
      let hadNewline = false;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (isLineTerminator(source[i]!)) {
          if (source[i] === "\r" && source[i + 1] === "\n") i += 1;
          out += "\n";
          hadNewline = true;
          currentLine += 1;
        }
        i += 1;
      }
      i = Math.min(source.length, i + 2);
      out += " ";
      if (hadNewline) codeOnLine = false;
      continue;
    }
    maybeApplyAsiBoundary();
    const statementStart = pendingStatementStart;
    pendingStatementStart = false;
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
            out += escaped;
            i += 1;
          }
          out += source[i]!;
          i += 1;
          continue;
        }
        if (cur === quote || cur === "\n" || cur === "\r") break;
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
      templateReturnModes.push({ mode: "code", outStart: out.length });
      mode = "template";
      controlHeaderKeyword = null;
      afterDot = false;
      codeOnLine = true;
      pushHistory("other", "template-start");
      continue;
    }
    if (ch === "/" && canStartRegex) {
      const regexEnd = tryScanRegexLiteral(source, i, isTsx);
      if (regexEnd > 0) {
        out += " /_/ ";
        i = regexEnd;
        canStartRegex = false;
        controlHeaderKeyword = null;
        afterDot = false;
        codeOnLine = true;
        pushHistory("punct", "regex");
        continue;
      }
    }
    if (
      isTsx &&
      ch === "<" &&
      isJsxExpressionStart(statementStart) &&
      (!isCurrentAngleTypeContext() || statementStart)
    ) {
      let look = i + 1;
      while (
        look < source.length &&
        (isLineTerminator(source[look]!) || /\s/u.test(source[look]!))
      ) {
        look += 1;
      }
      const jsxNext = charAtCodePoint(source, look);
      if (
        (jsxNext === ">" || (jsxNext !== undefined && isJsxNameStart(jsxNext))) &&
        !isTsxGenericArrowStart(source, i)
      ) {
        jsxTagStack.push({
          angleDepth: 1,
          closing: false,
          returnMode: "code",
          lastSignificantChar: "<",
        });
        mode = "jsxTag";
        out += " ";
        i += 1;
        codeOnLine = true;
        continue;
      }
    }
    if (ch === "(") {
      const prev = tokenHistory[tokenHistory.length - 1];
      const prev2 = tokenHistory[tokenHistory.length - 2];
      const openParenIdx = tokenHistory.length;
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
      parenOpenIndices.push(openParenIdx);
      pushHistory("punct", "(");
      continue;
    }
    if (ch === ")") {
      const poppedOpenParenIdx = parenOpenIndices.pop();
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
      if (frame.isFunctionParams) {
        pendingFunctionBody = {
          kind: frame.functionIsExpression ? "expression" : "block",
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          inReturnType: false,
        };
      } else if (frame.controlKeyword !== null) {
        pendingFunctionBody = null;
      } else {
        const afterParen = skipJsTriviaAt(source, i);
        const nextCh = source[afterParen] ?? "";
        if (nextCh === ":" || nextCh === "{") {
          if (poppedOpenParenIdx !== undefined && isMethodParamsHeader(poppedOpenParenIdx)) {
            pendingFunctionBody = {
              kind: "block",
              baseBrace: braceKindStack.length,
              baseParen: parenStack.length,
              baseBracket: bracketDepth,
              inReturnType: false,
            };
          }
        }
      }
      continue;
    }
    if (ch === "{") {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] =
          templateBraceDepths[templateBraceDepths.length - 1]! + 1;
      }
      let kind: BraceKind = "block";
      let decided = false;
      const prev = tokenHistory[tokenHistory.length - 1];
      if (
        pendingFunctionBody !== null &&
        prev !== undefined &&
        isAtBase(pendingFunctionBody) &&
        (pendingFunctionBody.inReturnType || prev.value === ")")
      ) {
        if (prev.value === ")" || tokenCanEndTypeAt(tokenHistory.length - 1, "")) {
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
              : prev.kind === "punct" && [">", "]", ")", "}"].includes(prev.value);
          if (prevCompleteClassHeader) {
            kind = ctx.kind === "expression" ? "expression" : "block";
            pendingClassContexts.pop();
            decided = true;
          }
        }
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
              : prev.value === ":" && isBlockBraceAfterColon()
                ? "block"
                : prev.value === ":" && isColonTypeAnnotationAt(tokenHistory.length - 1)
                  ? "type"
                  : prev.value === "=" && isTypeAliasBodyBrace()
                    ? "type"
                    : prev.value === ")" && lastClosedParen?.isFunctionParams
                      ? lastClosedParen.functionIsExpression
                        ? "expression"
                        : "block"
                      : prev.value === "="
                        ? "expression"
                        : prev.value === "(" ||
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
      out += ch;
      i += 1;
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
          pushHistory("punct", "}");
          mode = "template";
          continue;
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
      }
      const kind = braceKindStack.pop() ?? "block";
      out += ch;
      i += 1;
      if (kind === "jsxExpr") {
        mode = "jsxText";
        canStartRegex = false;
        codeOnLine = true;
        pushHistory("punct", "}", { braceKind: kind });
        continue;
      }
      if (kind === "jsxTagExpr") {
        mode = "jsxTag";
        canStartRegex = false;
        codeOnLine = true;
        const jsxTop = jsxTagStack[jsxTagStack.length - 1];
        if (jsxTop) jsxTop.lastSignificantChar = "}";
        pushHistory("punct", "}", { braceKind: kind });
        continue;
      }
      canStartRegex = kind === "block" || kind === "type";
      codeOnLine = true;
      pushHistory("punct", "}", { braceKind: kind });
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
      out += word;
      if (wasAfterDot) {
        canStartRegex = false;
        controlHeaderKeyword = null;
      } else {
        const topParen = parenStack[parenStack.length - 1];
        const prevIsExport = prev?.kind === "ident" && prev.value === "export";
        canStartRegex =
          REGEX_PRECEDING_KEYWORDS.has(word) ||
          isForOfKeywordToken(word, topParen, tokenHistory, tokenHistory.length - 1) ||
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
        pendingFunctionContext = isDeclarationContext(atLineStart) ? "declaration" : "expression";
        pendingFunctionExportDefault = isExportDefaultContext();
      }
      if (word === "class" && !wasAfterDot && isClassKeywordAt(source, i)) {
        const contextEnd = tokenHistory.length - 1;
        const decoratorPrefix = findDecoratorPrefixInHistory(contextEnd);
        const declarationContextIdx = decoratorPrefix?.beforeIdx ?? contextEnd;
        const declarationAtLineStart =
          decoratorPrefix === null
            ? atLineStart
            : decoratorPrefix.beforeIdx < 0 ||
              tokenHistory[decoratorPrefix.beforeIdx]!.line <
                tokenHistory[decoratorPrefix.firstDecoratorIdx]!.line;
        const exportDefaultContext =
          isExportDefaultContext(contextEnd) ||
          (decoratorPrefix !== null && isExportDefaultContext(decoratorPrefix.beforeIdx));
        pendingClassContexts.push({
          kind:
            exportDefaultContext ||
            (isDeclarationContext(declarationAtLineStart, declarationContextIdx) &&
              !isAnonymousClassAheadInSource(source, i))
              ? "declaration"
              : "expression",
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
        });
      }
      afterDot = false;
      codeOnLine = true;
      pushHistory("ident", word);
      if (!wasAfterDot && word === "type" && isTypeAliasStart(i)) {
        typeAliasState = {
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          angleDepth: 0,
        };
      }
      if (
        !wasAfterDot &&
        (word === "const" || word === "let" || word === "var") &&
        parenStack.length === 0 &&
        (prev === undefined ||
          prev.line < currentLine ||
          (prev.kind === "punct" && [";", "{", "}", "(", ":"].includes(prev.value)) ||
          (prev.kind === "ident" && ["export", "declare"].includes(prev.value)))
      ) {
        varDeclState = {
          baseBrace: braceKindStack.length,
          baseParen: parenStack.length,
          baseBracket: bracketDepth,
          hasType: false,
          hasInit: false,
        };
      }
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

const extractViHelperSpecifiers = (cleaned: string): Array<string> => {
  const results: Array<string> = [];
  const callStartRe = /\bvi\.(?:mock|doMock|importActual|importMock)\b/gu;
  for (const match of cleaned.matchAll(callStartRe)) {
    let i = match.index + match[0].length;
    while (i < cleaned.length && /\s/u.test(cleaned[i]!)) i += 1;

    // Skip optional balanced TypeScript generic type arguments such as `vi.importActual<Record<string, unknown>>(...)`.
    if (cleaned[i] === "<") {
      let depth = 1;
      i += 1;
      while (i < cleaned.length && depth > 0) {
        const ch = cleaned[i]!;
        if (ch === "'" || ch === '"' || ch === "`") {
          const quote = ch;
          i += 1;
          while (i < cleaned.length) {
            const cur = cleaned[i]!;
            i += 1;
            if (cur === "\\" && i < cleaned.length) {
              i += 1;
              continue;
            }
            if (cur === quote) break;
          }
          continue;
        }
        if (ch === "=" && cleaned[i + 1] === ">") {
          i += 2;
          continue;
        }
        if (ch === "<") depth += 1;
        else if (ch === ">") depth -= 1;
        i += 1;
      }
      while (i < cleaned.length && /\s/u.test(cleaned[i]!)) i += 1;
    }

    if (cleaned[i] !== "(") continue;
    i += 1;
    while (i < cleaned.length && /\s/u.test(cleaned[i]!)) i += 1;
    const quote = cleaned[i];
    if (quote !== '"' && quote !== "'") continue;
    i += 1;
    const specStart = i;
    while (i < cleaned.length && cleaned[i] !== quote && cleaned[i] !== "\n") {
      i += 1;
    }
    if (cleaned[i] === quote && i > specStart) {
      results.push(cleaned.slice(specStart, i));
    }
  }
  return results;
};

export function extractModuleSpecifiers(sourceText: string, isTsx = false): Array<string> {
  const cleaned = stripJsComments(sourceText, isTsx);
  const specifiers = new Set<string>();
  const patterns = [
    // Side-effect imports: `import "./side-effect";`
    /\bimport\s+["']([^"'\n]+)["']/gu,
    // Static imports with a binding clause (never crosses statement boundaries).
    /\bimport\s+(?:type\s+)?(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}|[A-Za-z_$][\w$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][\w$]*|\{[^}]*\}))?)\s+from\s+["']([^"'\n]+)["']/gu,
    // Re-exports only (`export * [as ns] from` / `export { ... } from`); ignores `export const/function`.
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^}]*\})\s+from\s+["']([^"'\n]+)["']/gu,
    // Dynamic imports, including optional second argument for import attributes (`{ with: ... }`).
    /\bimport\s*\(\s*["']([^"'\n]+)["']\s*(?:,|\))/gu,
    /\brequire\s*\(\s*["']([^"'\n]+)["']\s*\)/gu,
  ];
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      if (match[1]) specifiers.add(match[1]);
    }
  }
  for (const spec of extractViHelperSpecifiers(cleaned)) {
    specifiers.add(spec);
  }
  return [...specifiers];
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".astro"];

const expandExtensionCandidates = (repoBasePath: string): Array<string> => {
  const raw = normalizeRepoPath(repoBasePath);
  const trailingSlash = raw.endsWith("/");
  const normalized = raw.replace(/^\.\//, "").replace(/\/+$/, "");
  const candidates = new Set<string>();
  if (normalized === "" || normalized === ".") {
    for (const suffix of TS_EXTENSIONS) {
      candidates.add(`index${suffix}`);
    }
    return [...candidates];
  }
  if (trailingSlash) {
    for (const suffix of TS_EXTENSIONS) {
      candidates.add(`${normalized}/index${suffix}`);
    }
    return [...candidates];
  }
  candidates.add(normalized);
  const ext = NodePath.posix.extname(normalized);
  if (ext === ".js") {
    const stem = normalized.slice(0, -3);
    candidates.add(`${stem}.ts`);
    candidates.add(`${stem}.tsx`);
  } else if (ext === ".jsx") {
    const stem = normalized.slice(0, -4);
    candidates.add(`${stem}.tsx`);
    candidates.add(`${stem}.ts`);
  } else if (ext === ".mjs") {
    candidates.add(`${normalized.slice(0, -4)}.mts`);
  } else if (ext === ".cjs") {
    candidates.add(`${normalized.slice(0, -4)}.cts`);
  } else if (ext === "") {
    for (const suffix of TS_EXTENSIONS) {
      candidates.add(`${normalized}${suffix}`);
      candidates.add(`${normalized}/index${suffix}`);
    }
  }
  return [...candidates];
};

export function resolveSpecifierCandidates(
  specifier: string,
  importerFile: string,
  aliases: ReadonlyArray<PathAliasRule>,
): Array<string> {
  const cleanSpec = specifier.split(/[?#]/, 1)[0] ?? specifier;
  const importerNorm = normalizeRepoPath(importerFile);

  if (
    cleanSpec.startsWith("./") ||
    cleanSpec.startsWith("../") ||
    cleanSpec === "." ||
    cleanSpec === ".."
  ) {
    const resolved = NodePath.posix.normalize(
      NodePath.posix.join(NodePath.posix.dirname(importerNorm), cleanSpec),
    );
    if (resolved.startsWith("../") || resolved === "..") return [];
    return expandExtensionCandidates(resolved);
  }

  const results = new Set<string>();
  for (const rule of aliases) {
    if (rule.scopeDir !== undefined && !importerNorm.startsWith(`${rule.scopeDir}/`)) continue;
    if (rule.exact) {
      if (cleanSpec !== rule.prefix) continue;
      for (const candidate of expandExtensionCandidates(rule.target)) results.add(candidate);
    } else if (cleanSpec.startsWith(rule.prefix)) {
      const remainder = cleanSpec.slice(rule.prefix.length);
      const joined = NodePath.posix.normalize(NodePath.posix.join(rule.target, remainder));
      for (const candidate of expandExtensionCandidates(joined)) results.add(candidate);
    }
  }
  return [...results];
}

export function sourceSearchTokens(
  changedSourceFiles: ReadonlyArray<string>,
  aliases: ReadonlyArray<PathAliasRule> = [],
): Array<string> {
  const tokens = new Set<string>();
  for (const rawFile of changedSourceFiles) {
    const file = normalizeRepoPath(rawFile);
    if (!CODE_FILE_PATTERN.test(file) || TEST_FILE_PATTERN.test(file)) continue;
    const base = NodePath.posix.basename(file).replace(CODE_FILE_PATTERN, "");
    if (base === "index") {
      const parent = NodePath.posix.basename(NodePath.posix.dirname(file));
      if (parent && parent !== ".") tokens.add(parent);
    }
    if (base.length > 0) tokens.add(base);

    // Emit matching workspace package / alias specifiers so kebab-case or root exports are found.
    for (const rule of aliases) {
      if (rule.exact) {
        if (expandExtensionCandidates(rule.target).includes(file)) {
          tokens.add(rule.prefix);
        }
      } else if (file.startsWith(rule.target)) {
        const remainder = file.slice(rule.target.length).replace(CODE_FILE_PATTERN, "");
        if (remainder.length > 0) {
          tokens.add(`${rule.prefix}${remainder}`);
          if (remainder.endsWith("/index")) {
            tokens.add(`${rule.prefix}${remainder.slice(0, -"/index".length)}`);
          }
        }
      }
    }
  }
  return [...tokens].sort();
}

const SKIP_WALK_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-electron",
  ".git",
  ".repos",
  "android",
  "ios",
]);

/**
 * When a barrel `index.*` file changes, collects sibling and descendant test files under its
 * directory so `import ... from "."` and `import ... from ".."` tests are never missed by grep pre-filtering.
 */
export function selectBarrelCandidateTests(
  root: string,
  changedSourceFiles: ReadonlyArray<string>,
): Array<string> {
  const barrelDirs = new Set<string>();
  for (const rawFile of changedSourceFiles) {
    const file = normalizeRepoPath(rawFile);
    if (!CODE_FILE_PATTERN.test(file) || TEST_FILE_PATTERN.test(file)) continue;
    const stem = NodePath.posix.basename(file).replace(CODE_FILE_PATTERN, "");
    if (stem === "index") {
      barrelDirs.add(NodePath.posix.dirname(file));
    }
  }
  if (barrelDirs.size === 0) return [];

  const found = new Set<string>();
  const walk = (relDir: string) => {
    const absDir = relDir === "." ? root : NodePath.join(root, relDir);
    if (!NodeFS.existsSync(absDir)) return;
    for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
      const childRel = relDir === "." ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (SKIP_WALK_DIRS.has(entry.name)) continue;
        walk(childRel);
      } else if (entry.isFile() && TEST_FILE_PATTERN.test(entry.name)) {
        found.add(normalizeRepoPath(childRel));
      }
    }
  };

  for (const dir of [...barrelDirs].sort()) {
    walk(dir);
  }
  return [...found].sort();
}

/**
 * Selects 1-hop direct test importers of `changedSourceFiles` (including deleted/renamed-from
 * source paths so CC-04 never drops tests broken by a deletion or rename).
 */
export function selectImportingTests(input: {
  readonly root: string;
  readonly changedSourceFiles: ReadonlyArray<string>;
  readonly candidateTestFiles: ReadonlyArray<string>;
  readonly aliases: ReadonlyArray<PathAliasRule>;
}): Array<string> {
  const targetSet = new Set(
    input.changedSourceFiles
      .map(normalizeRepoPath)
      .filter((file) => CODE_FILE_PATTERN.test(file) && !TEST_FILE_PATTERN.test(file)),
  );
  if (targetSet.size === 0 || input.candidateTestFiles.length === 0) return [];

  const selected = new Set<string>();
  for (const rawTestFile of input.candidateTestFiles) {
    const testFile = normalizeRepoPath(rawTestFile);
    if (!TEST_FILE_PATTERN.test(testFile)) continue;
    const absTestPath = NodePath.join(input.root, testFile);
    if (!NodeFS.existsSync(absTestPath)) continue;
    const content = NodeFS.readFileSync(absTestPath, "utf8");
    const specifiers = extractModuleSpecifiers(content, /\.(?:tsx|jsx)$/iu.test(testFile));
    for (const specifier of specifiers) {
      const candidates = resolveSpecifierCandidates(specifier, testFile, input.aliases);
      if (candidates.some((candidate) => targetSet.has(candidate))) {
        selected.add(testFile);
        break;
      }
    }
  }
  return [...selected].sort();
}

export function selectSiblingTestsForChangedCode(
  root: string,
  allChangedCodeFiles: ReadonlyArray<string>,
): Array<string> {
  const selected = new Set<string>();
  for (const rawFile of allChangedCodeFiles) {
    const file = normalizeRepoPath(rawFile);
    if (!CODE_FILE_PATTERN.test(file)) continue;
    const dir = NodePath.posix.dirname(file);
    const absDir = NodePath.join(root, dir);
    if (!NodeFS.existsSync(absDir)) continue;
    const prefix = `${NodePath.posix.basename(file).replace(CODE_FILE_PATTERN, "")}.`;
    for (const entry of NodeFS.readdirSync(absDir)) {
      if (entry.startsWith(prefix) && TEST_FILE_PATTERN.test(entry)) {
        const candidate = dir === "." ? entry : `${dir}/${entry}`;
        if (NodeFS.existsSync(NodePath.join(root, candidate))) {
          selected.add(normalizeRepoPath(candidate));
        }
      }
    }
  }
  return [...selected].sort();
}

export interface VitestJsonVerification {
  readonly ok: boolean;
  readonly errors: ReadonlyArray<string>;
  readonly totalTests: number;
  readonly executedFiles: ReadonlyArray<string>;
}

const toRepoRelFromAnyRoot = (filePath: string, roots: ReadonlyArray<string>): string => {
  const normalizedInput = normalizeRepoPath(filePath);
  for (const candidateRoot of roots) {
    const rel = normalizeRepoPath(NodePath.relative(candidateRoot, filePath));
    if (rel !== "" && !rel.startsWith("../") && rel !== ".." && !NodePath.isAbsolute(rel)) {
      return rel;
    }
  }
  return normalizedInput;
};

/**
 * Verifies a Vitest JSON report against the expected selected test files so 0-test files or
 * unmatched filters never pass silently (CC-02).
 */
export function verifyVitestJsonReport(
  reportContent: string,
  expectedFiles: ReadonlyArray<string>,
  root: string,
): VitestJsonVerification {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reportContent);
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Invalid Vitest JSON report: ${error instanceof Error ? error.message : String(error)}`,
      ],
      totalTests: 0,
      executedFiles: [],
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: ["Vitest JSON report root must be an object."],
      totalTests: 0,
      executedFiles: [],
    };
  }

  const record = parsed as Record<string, unknown>;
  const rawResults = Array.isArray(record.testResults) ? record.testResults : [];
  const totalTests = typeof record.numTotalTests === "number" ? record.numTotalTests : 0;
  const numFailedTests = typeof record.numFailedTests === "number" ? record.numFailedTests : 0;
  const success = record.success === true;

  const roots = [root];
  try {
    const real = NodeFS.realpathSync(root);
    if (real !== root) roots.push(real);
  } catch {
    // Ignore when root does not exist in unit tests using synthetic paths.
  }

  const totalAssertionCountByFile = new Map<string, number>();
  const executedAssertionCountByFile = new Map<string, number>();
  const failedFiles = new Set<string>();
  for (const item of rawResults) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.name !== "string") continue;
    const rel = toRepoRelFromAnyRoot(entry.name, roots);
    if (entry.status === "failed") {
      failedFiles.add(rel);
    }
    const rawAssertions = Array.isArray(entry.assertionResults) ? entry.assertionResults : [];
    let executedCount = 0;
    for (const rawAssertion of rawAssertions) {
      if (
        rawAssertion === null ||
        typeof rawAssertion !== "object" ||
        Array.isArray(rawAssertion)
      ) {
        continue;
      }
      const status = (rawAssertion as Record<string, unknown>).status;
      if (status === "passed" || status === "failed") {
        executedCount += 1;
      }
    }
    totalAssertionCountByFile.set(
      rel,
      (totalAssertionCountByFile.get(rel) ?? 0) + rawAssertions.length,
    );
    executedAssertionCountByFile.set(
      rel,
      (executedAssertionCountByFile.get(rel) ?? 0) + executedCount,
    );
  }

  const errors: Array<string> = [];
  if (!success || numFailedTests > 0) {
    errors.push(`Vitest reported failure (success=${String(success)}, failed=${numFailedTests}).`);
  }
  for (const failedFile of [...failedFiles].sort()) {
    errors.push(`Vitest reported suite failure for ${failedFile}`);
  }
  if (expectedFiles.length > 0 && totalTests <= 0) {
    errors.push(
      `Vitest executed 0 tests for ${expectedFiles.length} selected file(s): ${expectedFiles.join(", ")}`,
    );
  }

  for (const expected of expectedFiles.map(normalizeRepoPath)) {
    const totalCount = totalAssertionCountByFile.get(expected);
    const executedCount = executedAssertionCountByFile.get(expected) ?? 0;
    if (totalCount === undefined) {
      errors.push(`Selected test file was not executed by Vitest: ${expected}`);
    } else if (totalCount === 0) {
      errors.push(`Selected test file executed 0 test cases: ${expected}`);
    } else if (executedCount === 0) {
      errors.push(
        `Selected test file executed 0 assertions (all ${totalCount} skipped/pending/todo): ${expected}`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    totalTests,
    executedFiles: [...totalAssertionCountByFile.keys()].sort(),
  };
}
