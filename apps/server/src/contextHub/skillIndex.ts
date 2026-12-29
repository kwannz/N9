// 职责：扫描本地 skill 目录并按 session -> role -> global -> builtin 层级去重索引。
// 边界：只通过共享路径包含检查访问磁盘；单源 I/O 失败仅告警跳过，不影响其余来源。
// 不变量：session 层严格绑定 (roomId, instanceId)；同名 skill 只返回最高优先级层。
// oxlint-disable effecttsgo/node-builtin-import -- Skill discovery walks local directories using shared canonical containment helpers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { RoomId, RoomMemberInstanceId } from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

import {
  isRealPathWithinRoot,
  resolveLocalPathForScan,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import { MAX_TOOL_PAYLOAD_BYTES, jsonByteLength } from "./mcpWireBudget.ts";
import {
  directory,
  parseFrontmatter,
  parseSections,
  stripBom,
  truncateCodeUnits,
} from "./sections.ts";
import type { Section } from "./sections.ts";

export class InvalidSkillSourceError extends Schema.TaggedError<InvalidSkillSourceError>()(
  "InvalidSkillSourceError",
  { message: Schema.String },
) {}

const isPathAtOrInsideDirectory = (filePath: string, directory: string): boolean => {
  const relative = NodePath.relative(directory, filePath);
  return (
    relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative)
  );
};

const unvisitedDirectoryPath = (lexicalPath: string, allowedRoot: string): string | null => {
  const resolution = resolveLocalPathForScan(lexicalPath);
  if (resolution.kind !== "found") return null;
  if (!isPathAtOrInsideDirectory(resolution.path, allowedRoot)) return null;
  try {
    if (!NodeFS.statSync(resolution.path).isDirectory()) return null;
  } catch {
    return null;
  }
  return resolution.path;
};

const recordUnvisitedSkillTarget = (unvisitedTargets: Array<string>, lexicalPath: string): void => {
  const resolution = resolveLocalPathForScan(lexicalPath);
  if (resolution.kind !== "found") return;
  try {
    if (!NodeFS.statSync(resolution.path).isFile()) return;
  } catch {
    return;
  }
  unvisitedTargets.push(resolution.path);
};

const collectSkippedSkillTargets = (
  directoryPath: string,
  allowedRoot: string,
  depth: number,
  visited: Set<string>,
  unvisitedTargets: Array<string>,
): void => {
  if (depth < 0 || visited.has(directoryPath)) return;
  visited.add(directoryPath);
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(directoryPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === "SKILL.md") {
      recordUnvisitedSkillTarget(unvisitedTargets, NodePath.join(directoryPath, entry.name));
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const child = NodePath.join(directoryPath, entry.name);
    const resolution = resolveLocalPathForScan(child);
    if (resolution.kind !== "found") continue;
    if (!isPathAtOrInsideDirectory(resolution.path, allowedRoot)) continue;
    let isDirectory = false;
    try {
      isDirectory = NodeFS.statSync(resolution.path).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) continue;
    collectSkippedSkillTargets(resolution.path, allowedRoot, depth - 1, visited, unvisitedTargets);
  }
};

const recordUnvisitedPath = (
  unvisitedPaths: Array<string>,
  unvisitedTargets: Array<string>,
  canonicalFolder: string,
  entry: NodeFS.Dirent,
  allowedRoot: string,
): void => {
  if (!entry.isDirectory() && !entry.isSymbolicLink()) return;
  const entryPath = NodePath.join(canonicalFolder, entry.name);
  const unvisitedDirectory = unvisitedDirectoryPath(entryPath, allowedRoot);
  if (unvisitedDirectory === null) return;
  unvisitedPaths.push(unvisitedDirectory);
  collectSkippedSkillTargets(
    unvisitedDirectory,
    allowedRoot,
    SKILL_FILE_MAX_DEPTH,
    new Set(),
    unvisitedTargets,
  );
};

const resolvedFallbackPath = (value: string): string =>
  value.length === 0 ? value : NodePath.resolve(value);

export type ContextHubSkillLayer = "session" | "role" | "global" | "builtin";

export interface ContextHubPrincipal {
  readonly roomId: RoomId;
  readonly instanceId: RoomMemberInstanceId;
}

export interface SkillSourceRoot {
  readonly layer: ContextHubSkillLayer;
  readonly rootDir?: string | undefined;
  readonly directory: string;
  readonly roomId?: string | undefined;
  readonly ownerInstanceId?: string | undefined;
}

export interface ScanSkillDirectoryInput {
  readonly layer: ContextHubSkillLayer;
  readonly rootDir?: string | undefined;
  readonly directory: string;
}

export interface ScannedSkill {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly sections: ReadonlyArray<Section>;
  readonly sourcePath: string;
}

export interface SkillSearchHit {
  readonly skill_id: string;
  readonly layer: ContextHubSkillLayer;
  readonly name: string;
  readonly description: string;
  readonly char_count: number;
  readonly updated_at: string;
  readonly sections: ReadonlyArray<Section>;
}

export interface ContextHubSkillSearchInput {
  readonly query: string;
  readonly layer?: ContextHubSkillLayer | "all" | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface ContextHubSkillSearchResult {
  readonly query: string;
  readonly layer: ContextHubSkillLayer | null;
  readonly count: number;
  readonly skills: ReadonlyArray<SkillSearchHit>;
  readonly offset: number;
  readonly next_offset: number | null;
  readonly truncated_by_budget: boolean;
}

export interface SkillGetRow {
  readonly id: number;
  readonly room_id: string;
  readonly owner_instance_id: string;
  readonly skill_id: string;
  readonly skill_name: string;
  readonly description: string;
  readonly content: string;
  readonly sections_json: string;
  readonly char_count: number;
  readonly source_path: string | null;
  readonly updated_at: string;
}

const SKILL_LAYERS: ReadonlyArray<ContextHubSkillLayer> = ["session", "role", "global", "builtin"];

const SKILL_DESCRIPTION_MAX_CHARS = 2000;
const SKILL_NAME_MAX_CHARS = 256;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error
    ? typeof (error as { readonly code?: unknown }).code === "string"
      ? (error as { readonly code: string }).code
      : undefined
    : undefined;

export function isSkillLayer(value: string): value is ContextHubSkillLayer {
  return (SKILL_LAYERS as ReadonlyArray<string>).includes(value);
}

function skillIdForSkill(
  layer: ContextHubSkillLayer,
  roomId: string,
  ownerInstanceId: string,
  skillName: string,
): string {
  let hash = 0x811c9dc5;
  const input = `${layer}\0${roomId}\0${ownerInstanceId}\0${skillName}`;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `skill:${layer}:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function unquoteYamlScalar(raw: string): string {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value.at(-1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseSkillMetadata(
  content: string,
  fallbackName: string,
): { readonly name: string; readonly description: string } {
  const frontmatter = parseFrontmatter(content);
  if (frontmatter !== undefined) {
    const fields = frontmatter.fields;
    const name = unquoteYamlScalar(fields.get("name") ?? "") || fallbackName;
    const description = (unquoteYamlScalar(fields.get("description") ?? "") || "")
      .replace(/\s+/gu, " ")
      .trim();
    return {
      name: truncateCodeUnits(
        name.replace(/\s+/gu, " ").trim() || fallbackName,
        SKILL_NAME_MAX_CHARS,
      ),
      description: truncateCodeUnits(description, SKILL_DESCRIPTION_MAX_CHARS),
    };
  }
  const firstLine =
    stripBom(content)
      .split(/\r\n|\r|\n/u)[0]
      ?.trim() ?? "";
  return {
    name: truncateCodeUnits(fallbackName, SKILL_NAME_MAX_CHARS),
    description: truncateCodeUnits(firstLine, SKILL_DESCRIPTION_MAX_CHARS),
  };
}

export function sessionSkillMetadata(
  content: string,
  key: string,
  summary: string,
): { readonly name: string; readonly description: string } {
  const metadata = parseSkillMetadata(content, key);
  return {
    name: (metadata.name.trim() || key).slice(0, SKILL_NAME_MAX_CHARS),
    description: (metadata.description || summary).slice(0, SKILL_DESCRIPTION_MAX_CHARS),
  };
}

interface CollectSkillFilesResult {
  readonly complete: boolean;
  readonly rootUnreadable: boolean;
}

const isUnreadableFsCode = (code: string | undefined): boolean =>
  code === "EACCES" || code === "EPERM" || code === "EIO";

function recordUnavailableSkillPath(
  kind: "skill path" | "skill file",
  path: string,
  resolution: Exclude<ReturnType<typeof resolveLocalPathForScan>, { readonly kind: "found" }>,
  warnings: Array<string>,
  failedPaths: Array<string>,
): void {
  if (resolution.kind === "unreadable") {
    warnings.push(`Skipping unreadable ${kind} ${path}: access denied`);
    failedPaths.push(resolution.path);
    return;
  }
  if (resolution.kind === "loop") {
    warnings.push(`Skipping looping ${kind} ${path}`);
    return;
  }
  if (resolution.kind === "denied") {
    warnings.push(`Skipping unreadable ${kind} ${path}`);
    return;
  }
  warnings.push(`Skipping unavailable ${kind} ${path}`);
}

function collectSkillFiles(
  folder: string,
  allowedRoot: string,
  depth: number,
  visited: Set<string>,
  warnings: Array<string>,
  out: Array<ScannedSkill>,
  failedPaths: Array<string>,
  scannedPaths: Array<string>,
  unvisitedPaths: Array<string>,
  unvisitedTargets: Array<string>,
  isRoot: boolean,
): CollectSkillFilesResult {
  const folderResolution = resolveLocalPathForScan(folder);
  if (folderResolution.kind !== "found") {
    recordUnavailableSkillPath("skill path", folder, folderResolution, warnings, failedPaths);
    return { complete: false, rootUnreadable: isRoot };
  }
  const canonicalFolder = folderResolution.path;
  if (!isRealPathWithinRoot(canonicalFolder, allowedRoot)) {
    warnings.push(`Skipping skill directory outside allowed root: ${folder}`);
    failedPaths.push(canonicalFolder);
    return { complete: false, rootUnreadable: isRoot };
  }
  if (visited.has(canonicalFolder)) return { complete: true, rootUnreadable: false };
  visited.add(canonicalFolder);
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(canonicalFolder, { withFileTypes: true });
  } catch (error) {
    warnings.push(
      `Skipping unreadable skill directory ${folder}: ${errorCode(error) ?? "unknown error"}`,
    );
    failedPaths.push(canonicalFolder);
    return { complete: false, rootUnreadable: isRoot };
  }
  scannedPaths.push(canonicalFolder);
  const hasSkillFile = entries.some((entry) => entry.name === "SKILL.md");
  if (hasSkillFile) {
    for (const entry of entries) {
      if (entry.name === "SKILL.md") continue;
      recordUnvisitedPath(unvisitedPaths, unvisitedTargets, canonicalFolder, entry, allowedRoot);
    }
    const file = NodePath.join(canonicalFolder, "SKILL.md");
    const fileResolution = resolveLocalPathForScan(file);
    if (fileResolution.kind !== "found") {
      recordUnavailableSkillPath("skill file", file, fileResolution, warnings, failedPaths);
      return { complete: false, rootUnreadable: false };
    }
    const canonicalFile = fileResolution.path;
    if (!isRealPathWithinRoot(canonicalFile, allowedRoot)) {
      warnings.push(`Skipping skill file outside allowed root: ${file}`);
      failedPaths.push(canonicalFile);
      return { complete: false, rootUnreadable: false };
    }
    scannedPaths.push(canonicalFile);
    let readFailed = false;
    try {
      const stat = NodeFS.statSync(canonicalFile);
      if (stat.isFile() && stat.size <= 1_000_000) {
        const content = NodeFS.readFileSync(canonicalFile, "utf8");
        if (content.isWellFormed() && !content.includes("\0")) {
          const metadata = parseSkillMetadata(content, NodePath.basename(canonicalFolder));
          out.push({
            name: truncateCodeUnits(
              metadata.name.replace(/\s+/gu, " ").trim() || NodePath.basename(canonicalFolder),
              SKILL_NAME_MAX_CHARS,
            ),
            description: truncateCodeUnits(metadata.description, SKILL_DESCRIPTION_MAX_CHARS),
            content,
            sections: parseSections(content, { frontmatter: true }),
            sourcePath: canonicalFile,
          });
        }
      }
    } catch (error) {
      warnings.push(
        `Skipping unreadable skill file ${file}: ${errorCode(error) ?? "unknown error"}`,
      );
      failedPaths.push(canonicalFile);
      readFailed = true;
    }
    return { complete: !readFailed, rootUnreadable: false };
  }
  if (depth <= 0) {
    for (const entry of entries) {
      recordUnvisitedPath(unvisitedPaths, unvisitedTargets, canonicalFolder, entry, allowedRoot);
    }
    return { complete: true, rootUnreadable: false };
  }
  let complete = true;
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      recordUnvisitedPath(unvisitedPaths, unvisitedTargets, canonicalFolder, entry, allowedRoot);
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const child = NodePath.join(canonicalFolder, entry.name);
    const childResolution = resolveLocalPathForScan(child);
    if (childResolution.kind !== "found") {
      recordUnavailableSkillPath("skill path", child, childResolution, warnings, failedPaths);
      complete = false;
      continue;
    }
    const canonicalChild = childResolution.path;
    if (!isRealPathWithinRoot(canonicalChild, allowedRoot)) {
      warnings.push(`Skipping skill entry outside allowed root: ${child}`);
      failedPaths.push(canonicalChild);
      complete = false;
      continue;
    }
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.statSync(canonicalChild);
    } catch (error) {
      warnings.push(
        `Skipping unreadable skill path ${child}: ${errorCode(error) ?? "unknown error"}`,
      );
      if (isUnreadableFsCode(errorCode(error))) failedPaths.push(canonicalChild);
      complete = false;
      continue;
    }
    if (!stat.isDirectory()) continue;
    const childResult = collectSkillFiles(
      canonicalChild,
      allowedRoot,
      depth - 1,
      visited,
      warnings,
      out,
      failedPaths,
      scannedPaths,
      unvisitedPaths,
      unvisitedTargets,
      false,
    );
    if (!childResult.complete) complete = false;
  }
  return { complete, rootUnreadable: false };
}

export type SkillScanSourceState = "scanned" | "missing" | "unreadable" | "escaped";

export interface ScanSkillDirectoryResult {
  readonly skills: ReadonlyArray<ScannedSkill>;
  readonly warnings: ReadonlyArray<string>;
  /** True when the root, source directory, and each explored non-hidden entry were inspected without read or canonicalization failures. */
  readonly scanned: boolean;
  readonly root: string | null;
  readonly failedPaths: ReadonlyArray<string>;
  readonly scannedPaths: ReadonlyArray<string>;
  /** Paths inside the scan tree that were intentionally not traversed (hidden entries or children under SKILL.md). */
  readonly unvisitedPaths: ReadonlyArray<string>;
  /** Canonical source directory used to attribute indexed rows; null when the source itself could not be scanned. */
  readonly origin: string | null;
  /** Why the source could not produce an origin; missing sources clean stale rows, unreadable/escaped sources preserve them. */
  readonly sourceState: SkillScanSourceState;
}

export function scanSkillDirectory(input: ScanSkillDirectoryInput): ScanSkillDirectoryResult {
  const warnings: Array<string> = [];
  const failedPaths: Array<string> = [];
  const scannedPaths: Array<string> = [];
  const unvisitedPaths: Array<string> = [];
  const unvisitedTargets: Array<string> = [];
  const rootDir = input.rootDir ?? input.directory;
  if (isDriveRelativeConfiguredPath(rootDir) || isDriveRelativeConfiguredPath(input.directory)) {
    warnings.push(`Skipping drive-relative skill path: ${input.directory}`);
    failedPaths.push(rootDir);
    return {
      skills: [],
      warnings,
      scanned: false,
      root: null,
      failedPaths,
      scannedPaths,
      unvisitedPaths,
      origin: null,
      sourceState: "unreadable",
    };
  }
  const rootResolution = resolveLocalPathForScan(rootDir);
  if (rootResolution.kind !== "found") {
    warnings.push(
      rootResolution.kind === "unreadable"
        ? `Cannot inspect skill root ${rootDir}: access denied`
        : `Skipping unavailable skill root: ${rootDir}`,
    );
    failedPaths.push(
      rootResolution.kind === "denied" ? resolvedFallbackPath(rootDir) : rootResolution.path,
    );
    return {
      skills: [],
      warnings,
      scanned: false,
      root: null,
      failedPaths,
      scannedPaths,
      unvisitedPaths,
      origin: null,
      sourceState: rootResolution.kind === "missing" ? "missing" : "unreadable",
    };
  }
  const canonicalRoot = rootResolution.path;
  const directoryResolution = resolveLocalPathForScan(input.directory);
  if (directoryResolution.kind !== "found") {
    warnings.push(
      directoryResolution.kind === "unreadable"
        ? `Cannot inspect skill directory ${input.directory}: access denied`
        : `Skipping unavailable skill directory: ${input.directory}`,
    );
    failedPaths.push(
      directoryResolution.kind === "denied"
        ? resolvedFallbackPath(input.directory)
        : directoryResolution.path,
    );
    return {
      skills: [],
      warnings,
      scanned: false,
      root: null,
      failedPaths,
      scannedPaths,
      unvisitedPaths,
      origin: null,
      sourceState: directoryResolution.kind === "missing" ? "missing" : "unreadable",
    };
  }
  const canonicalDirectory = directoryResolution.path;
  if (!isRealPathWithinRoot(canonicalDirectory, canonicalRoot)) {
    warnings.push(`Skipping skill directory outside allowed root: ${input.directory}`);
    failedPaths.push(canonicalDirectory);
    return {
      skills: [],
      warnings,
      scanned: false,
      root: null,
      failedPaths,
      scannedPaths,
      unvisitedPaths,
      origin: null,
      sourceState: "escaped",
    };
  }
  const skills: Array<ScannedSkill> = [];
  const collected = collectSkillFiles(
    canonicalDirectory,
    canonicalRoot,
    SKILL_FILE_MAX_DEPTH,
    new Set(),
    warnings,
    skills,
    failedPaths,
    scannedPaths,
    unvisitedPaths,
    unvisitedTargets,
    true,
  );
  for (const target of unvisitedTargets) {
    if (!unvisitedPaths.includes(target)) unvisitedPaths.push(target);
  }
  return {
    skills,
    warnings,
    scanned: collected.complete,
    root: collected.rootUnreadable ? null : canonicalRoot,
    failedPaths,
    scannedPaths,
    unvisitedPaths,
    origin: collected.rootUnreadable ? null : canonicalDirectory,
    sourceState: collected.rootUnreadable ? "unreadable" : "scanned",
  };
}

const SKILL_FILE_MAX_DEPTH = 6;

// Known limitation: an expired winning session row stays hidden until prune reconciles an older live same-name entry.
const VISIBILITY_WHERE = `(
  (s.source_layer = 'session' AND s.room_id = ? AND s.owner_instance_id = ?)
  OR (s.source_layer = 'role' AND s.room_id = ? AND s.owner_instance_id IN ('', ?))
  OR (s.source_layer IN ('global', 'builtin') AND s.room_id IN ('', ?) AND s.owner_instance_id IN ('', ?))
) AND (s.expires_at IS NULL OR s.expires_at > ?)
  AND (s.source_layer <> 'session' OR s.source_path IS NOT NULL OR s.source_entry_id IS NOT NULL)`;

const skillRowColumns = `d.id,d.room_id,d.owner_instance_id,d.skill_id,d.skill_name,d.source_layer,d.description,d.content,d.sections_json,d.char_count,d.source_path,d.updated_at`;

const visibilityParams = (
  principal: { readonly roomId: string; readonly instanceId: string },
  now: string,
) => [
  principal.roomId,
  principal.instanceId,
  principal.roomId,
  principal.instanceId,
  principal.roomId,
  principal.instanceId,
  now,
];

function parseStoredSections(_raw: string, content: string): ReadonlyArray<Section> {
  // Persisted sections predate frontmatter-aware parsing; always recompute from content.
  return parseSections(content, { frontmatter: true });
}

function fitRows<T>(rows: ReadonlyArray<T>, reserved: number): ReadonlyArray<T> {
  const result: T[] = [];
  let size = reserved;
  for (const row of rows) {
    size += jsonByteLength(row) + 1;
    if (size > MAX_TOOL_PAYLOAD_BYTES) break;
    result.push(row);
  }
  return result;
}

function escapeFtsQuery(raw: string): string {
  return raw
    .trim()
    .split(/\s+/u)
    .filter((term) => term.length > 0)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(" ");
}

const foldSkillName = (name: string): string =>
  name.normalize("NFKC").toLowerCase().toUpperCase().toLowerCase();
const skillLayerRank = (layer: string): number =>
  layer === "session" ? 0 : layer === "role" ? 1 : layer === "global" ? 2 : 3;
const compareSkillRows = (left: SkillQueryRow, right: SkillQueryRow): number =>
  skillLayerRank(String(left.source_layer)) - skillLayerRank(String(right.source_layer)) ||
  (String(left.updated_at) < String(right.updated_at)
    ? 1
    : String(left.updated_at) > String(right.updated_at)
      ? -1
      : 0) ||
  Number(right.id) - Number(left.id);

function selectShadowedSkillRows(rows: ReadonlyArray<SkillQueryRow>): ReadonlyArray<SkillQueryRow> {
  const seen = new Set<string>();
  const winners: SkillQueryRow[] = [];
  for (const row of rows) {
    const key = foldSkillName(String(row.skill_name));
    if (seen.has(key)) continue;
    seen.add(key);
    winners.push(row);
  }
  return winners;
}

const loadVisibleSkillRows = (
  sql: SqlClient.SqlClient,
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  now: string,
) =>
  sql.unsafe<SkillQueryRow>(
    `WITH visible AS (
      SELECT s.*, CASE s.source_layer WHEN 'session' THEN 0 WHEN 'role' THEN 1 WHEN 'global' THEN 2 ELSE 3 END AS layer_rank
      FROM context_hub_skills_index s
      WHERE ${VISIBILITY_WHERE}
    )
    SELECT ${skillRowColumns} FROM visible d
    ORDER BY d.layer_rank ASC, CASE WHEN d.room_id = ? THEN 0 ELSE 1 END ASC, d.updated_at DESC, d.id DESC`,
    [...visibilityParams(principal, now), principal.roomId],
  );

export const searchSkillsIndex = Effect.fn("contextHub.skillIndex.search")(function* (
  sql: SqlClient.SqlClient,
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  input: ContextHubSkillSearchInput,
  now: string,
) {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(input.limit ?? DEFAULT_LIMIT)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const raw = input.query.trim();
  if (raw.length === 0) {
    return emptySkillSearchResult(input);
  }
  const layer = input.layer ?? "all";
  const visible: ReadonlyArray<SkillQueryRow> = yield* loadVisibleSkillRows(sql, principal, now);
  const ftsRows = yield* sql<{ readonly rowid: number }>`
    SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH ${escapeFtsQuery(raw)}
  `.pipe(Effect.option);
  const ftsMatches = Option.isSome(ftsRows)
    ? new Set(ftsRows.value.map((row) => Number(row.rowid)))
    : undefined;
  const foldedQuery = foldSkillName(raw);
  const matching = selectShadowedSkillRows(visible).filter(
    (row) =>
      (layer === "all" || String(row.source_layer) === layer) &&
      (ftsMatches?.has(Number(row.id)) === true ||
        foldSkillName(String(row.skill_name)).includes(foldedQuery) ||
        foldSkillName(String(row.description)).includes(foldedQuery) ||
        foldSkillName(String(row.content)).includes(foldedQuery)),
  );
  const page = matching
    .toSorted((left, right) => compareSkillRows(left, right))
    .slice(offset, offset + limit + 1);
  const fetched: ReadonlyArray<SkillSearchHit> = page.slice(0, limit).map(toSkillHit);
  const skills: ReadonlyArray<SkillSearchHit> = fitRows(fetched, 256 + jsonByteLength(raw));
  const truncated = page.length > limit || skills.length < fetched.length;
  const advanced = skills.length > 0 ? skills.length : fetched.length > 0 ? 1 : 0;
  return {
    query: raw,
    layer: input.layer === undefined || input.layer === "all" ? null : input.layer,
    count: skills.length,
    skills,
    offset,
    next_offset: truncated && advanced > 0 ? offset + advanced : null,
    truncated_by_budget: skills.length < fetched.length,
  } satisfies ContextHubSkillSearchResult;
});

function emptySkillSearchResult(input: ContextHubSkillSearchInput): ContextHubSkillSearchResult {
  return {
    query: input.query.trim(),
    layer: input.layer === undefined || input.layer === "all" ? null : input.layer,
    count: 0,
    skills: [],
    offset: Math.max(0, Math.trunc(input.offset ?? 0)),
    next_offset: null,
    truncated_by_budget: false,
  };
}

interface SkillQueryRow {
  readonly id: number;
  readonly room_id: string;
  readonly owner_instance_id: string;
  readonly skill_id: string;
  readonly skill_name: string;
  readonly source_layer: string;
  readonly description: string;
  readonly content: string;
  readonly sections_json: string;
  readonly char_count: number;
  readonly source_path: string | null;
  readonly updated_at: string;
}

function toSkillHit(row: SkillQueryRow): SkillSearchHit {
  const layer = isSkillLayer(row.source_layer) ? row.source_layer : "global";
  return {
    skill_id: row.skill_id.length > 0 ? row.skill_id : row.skill_name,
    layer,
    name: truncateCodeUnits(row.skill_name, SKILL_NAME_MAX_CHARS),
    description: truncateCodeUnits(row.description, SKILL_DESCRIPTION_MAX_CHARS),
    char_count: row.char_count > 0 ? row.char_count : row.content.length,
    updated_at: row.updated_at,
    sections: directory(parseStoredSections(row.sections_json, row.content), 1536).sections,
  };
}

interface SkillScanOriginState {
  readonly allowedRoots: Set<string>;
  readonly skillsByPath: Map<string, Set<string>>;
  readonly scannedPaths: Set<string>;
  readonly failedPaths: Set<string>;
  readonly unvisitedPaths: Set<string>;
}

interface SkillRefreshGroup {
  readonly layer: ContextHubSkillLayer;
  readonly roomId: string;
  readonly ownerInstanceId: string;
  readonly origins: Map<string, SkillScanOriginState>;
  readonly sources: Array<SkillRefreshSource>;
}

interface SkillSourceIdentity {
  readonly version: 2;
  readonly sourceKey: string;
  readonly configuredRootDir: string;
  readonly configuredDirectory: string;
  readonly allowedRoot: string;
  readonly directory: string;
  readonly rootDir: string;
}

interface ParsedSkillSourceIdentity {
  readonly kind: "current" | "legacy_json";
  readonly sourceKey: string;
  readonly configuredRootDir: string | null;
  readonly configuredDirectory: string | null;
  readonly allowedRoot: string;
  readonly directory: string;
}

interface SkillRefreshSource {
  readonly identity: string;
  readonly payload: SkillSourceIdentity;
  readonly sourceState: SkillScanSourceState;
  readonly canonicalDirectory: string | null;
  readonly allowedRoot: string | null;
  readonly physicalDirectory: string;
}

interface SkillSourceHistoryEntry {
  readonly configuredRootDir: string;
  readonly configuredDirectory: string;
  readonly physicalRootDirs: Set<string>;
  readonly physicalDirectories: Set<string>;
}

type SkillSourceHistoryMap = ReadonlyMap<string, SkillSourceHistoryEntry>;
type SkillSourceObservedMap = ReadonlyMap<string, Set<string>>;

type ConfiguredPathApi = Pick<
  typeof NodePath,
  "dirname" | "isAbsolute" | "parse" | "resolve" | "sep"
>;

const isDriveRelativeConfiguredPath = (value: string): boolean =>
  /^[A-Za-z]:(?![\\/])/u.test(value);

const configuredPathApiFor = (value: string): ConfiguredPathApi =>
  NodePath.sep === "\\" ||
  /^[A-Za-z]:/u.test(value) ||
  value.startsWith("\\\\") ||
  /^\/\/[^/]+\/[^/]+/u.test(value)
    ? NodePath.win32
    : NodePath;

const splitConfiguredPath = (
  value: string,
  root: string,
  pathApi: ConfiguredPathApi,
): Array<string> =>
  value
    .slice(root.length)
    .split(pathApi.sep === "\\" ? /[\\/]+/u : /\/+/u)
    .filter((component) => component.length > 0 && component !== ".");

export const joinConfiguredPath = (
  root: string,
  components: ReadonlyArray<string>,
  pathApi: Pick<typeof NodePath, "sep"> = NodePath,
): string => {
  const separator = pathApi.sep;
  const canonicalRoot =
    separator === "\\"
      ? (() => {
          const withSeparators = root.replace(/\//gu, "\\");
          return withSeparators.length === 0
            ? "\\"
            : withSeparators.endsWith("\\")
              ? withSeparators
              : `${withSeparators}\\`;
        })()
      : root.length === 0 || root.endsWith(separator)
        ? root
        : `${root}${separator}`;
  if (components.length === 0) return canonicalRoot;
  return `${canonicalRoot}${components.join(separator)}`;
};

export const normalizeConfiguredPath = (value: string): string => {
  if (value.length === 0) return value;
  if (isDriveRelativeConfiguredPath(value)) return `denied:${value}`;
  const pathApi = configuredPathApiFor(value);
  if (pathApi.isAbsolute(value)) {
    const { root } = pathApi.parse(value);
    const components = splitConfiguredPath(value, root, pathApi);
    return joinConfiguredPath(root, components, pathApi);
  }
  const cwd = process.cwd();
  const cwdApi = configuredPathApiFor(cwd);
  const cwdRoot = cwdApi.parse(cwd).root;
  const components = splitConfiguredPath(cwd, cwdRoot, cwdApi);
  let prefixOnly = true;
  for (const component of splitConfiguredPath(value, "", pathApi)) {
    if (component === "..") {
      if (prefixOnly) {
        if (components.length > 0) components.pop();
      } else {
        components.push(component);
      }
      continue;
    }
    prefixOnly = false;
    components.push(component);
  }
  return joinConfiguredPath(cwdRoot, components, cwdApi);
};

const resolveConfiguredLexically = (value: string): string => {
  if (isDriveRelativeConfiguredPath(value)) return `denied:${value}`;
  return configuredPathApiFor(value).resolve(value);
};

const isHistoryAmbiguousForRow = (
  history: SkillSourceHistoryMap,
  ownConfigKey: string,
  sourcePath: string,
): boolean => {
  for (const [configKey, entry] of history) {
    if (configKey === ownConfigKey) continue;
    const candidates = [entry.configuredDirectory, ...entry.physicalDirectories];
    if (
      candidates.some(
        (candidate) => candidate.length > 0 && isPathAtOrInsideDirectory(sourcePath, candidate),
      )
    ) {
      return true;
    }
  }
  return false;
};

const historyContextForRow = (
  history: SkillSourceHistoryMap,
  source: SkillRefreshSource,
  sourcePath: string,
): {
  readonly history: SkillSourceHistoryEntry | undefined;
  readonly ambiguous: boolean;
} => {
  const configKey = sourceConfigKeyForSource(source);
  const historyEntry = history.get(configKey);
  if (historyEntry === undefined) return { history: undefined, ambiguous: false };
  return {
    history: historyEntry,
    ambiguous: isHistoryAmbiguousForRow(history, configKey, sourcePath),
  };
};

const normalizedPathForComparison = (value: string | null): string | null =>
  value === null || value.length === 0 || value.startsWith("denied:")
    ? null
    : normalizeConfiguredPath(value);

const sourceConfigKey = (configuredRootDir: string, configuredDirectory: string): string =>
  `${normalizeConfiguredPath(configuredRootDir)}\0${normalizeConfiguredPath(configuredDirectory)}`;

const sourceConfigKeyForSource = (source: SkillRefreshSource): string =>
  sourceConfigKey(source.payload.configuredRootDir, source.payload.configuredDirectory);

const physicalSourcePath = (value: string): string => {
  if (isDriveRelativeConfiguredPath(value)) return `denied:${value}`;
  const resolution = resolveLocalPathForScan(value);
  return resolution.kind === "denied" ? `denied:${value}` : resolution.path;
};

const rawDirIdentityMatches = (
  rawDir: string,
  candidate: string,
  sourceDirectories: ReadonlyArray<string | null> = [],
): boolean => {
  const target = normalizedPathForComparison(candidate);
  if (target === null) return false;
  for (const directory of [
    rawDir,
    resolveConfiguredLexically(rawDir),
    physicalSourcePath(rawDir),
    ...sourceDirectories,
  ]) {
    if (normalizedPathForComparison(directory) === target) return true;
  }
  return false;
};

const sourceDirectoriesForRawOrigin = (
  source: SkillRefreshSource,
): ReadonlyArray<string | null> => [
  source.payload.directory,
  source.canonicalDirectory,
  source.physicalDirectory,
];

const rawOriginMatchesSource = (source: SkillRefreshSource, rawOrigin: string): boolean =>
  rawDirIdentityMatches(
    source.payload.configuredDirectory,
    rawOrigin,
    sourceDirectoriesForRawOrigin(source),
  );

const configDirectoryIdentities = (
  configuredDirectory: string,
  physicalDirectories: Iterable<string>,
  extraDirectories: ReadonlyArray<string | null> = [],
): Set<string> => {
  const identities = new Set<string>();
  const add = (value: string | null): void => {
    const normalized = normalizedPathForComparison(value);
    if (normalized !== null) identities.add(normalized);
  };
  if (normalizedPathForComparison(configuredDirectory) !== null) {
    add(configuredDirectory);
    add(resolveConfiguredLexically(configuredDirectory));
    add(physicalSourcePath(configuredDirectory));
  }
  for (const directory of physicalDirectories) add(directory);
  for (const directory of extraDirectories) add(directory);
  return identities;
};

const rawConfigIdentitiesCache = new WeakMap<SkillRefreshGroup, Map<string, Set<string>>>();

const rawConfigIdentitiesFor = (
  group: SkillRefreshGroup,
  historyByConfig: SkillSourceHistoryMap,
): Map<string, Set<string>> => {
  const cached = rawConfigIdentitiesCache.get(group);
  if (cached !== undefined) return cached;
  const identitiesByConfig = new Map<string, Set<string>>();
  const add = (configKey: string, identities: Set<string>): void => {
    const existing = identitiesByConfig.get(configKey);
    if (existing === undefined) {
      identitiesByConfig.set(configKey, identities);
      return;
    }
    for (const identity of identities) existing.add(identity);
  };
  for (const [configKey, entry] of historyByConfig) {
    add(configKey, configDirectoryIdentities(entry.configuredDirectory, entry.physicalDirectories));
  }
  for (const sourceInfo of group.sources) {
    add(
      sourceConfigKeyForSource(sourceInfo),
      configDirectoryIdentities(
        sourceInfo.payload.configuredDirectory,
        [],
        sourceDirectoriesForRawOrigin(sourceInfo),
      ),
    );
  }
  rawConfigIdentitiesCache.set(group, identitiesByConfig);
  return identitiesByConfig;
};

const rawOriginOwnerKeys = (
  group: SkillRefreshGroup,
  historyByConfig: SkillSourceHistoryMap,
  rawOrigin: string,
): Set<string> => {
  const owners = new Set<string>();
  const target = normalizedPathForComparison(rawOrigin);
  if (target === null) return owners;
  for (const [configKey, identities] of rawConfigIdentitiesFor(group, historyByConfig)) {
    if (identities.has(target)) owners.add(configKey);
  }
  return owners;
};

const isFailureProtected = (state: SkillScanOriginState, sourcePath: string): boolean =>
  [...state.failedPaths].some(
    (failed) =>
      [...state.allowedRoots].some((root) => isPathAtOrInsideDirectory(failed, root)) &&
      isPathAtOrInsideDirectory(sourcePath, failed),
  );

const isUnvisitedProtected = (state: SkillScanOriginState, sourcePath: string): boolean =>
  [...state.unvisitedPaths].some(
    (unvisited) =>
      isPathAtOrInsideDirectory(sourcePath, unvisited) &&
      ![...state.scannedPaths].some((scannedPath) =>
        isPathAtOrInsideDirectory(scannedPath, unvisited),
      ),
  );

const isProtectedRow = (state: SkillScanOriginState, sourcePath: string): boolean =>
  isFailureProtected(state, sourcePath) || isUnvisitedProtected(state, sourcePath);

const stateDecision = (
  state: SkillScanOriginState,
  sourcePath: string,
  skillName: string,
): "keep" | "delete" => {
  if (state.skillsByPath.get(sourcePath)?.has(skillName) === true) return "keep";
  if (isProtectedRow(state, sourcePath)) return "keep";
  return "delete";
};

const makeSourceIdentity = (
  source: SkillSourceRoot,
  roomId: string,
  ownerInstanceId: string,
): SkillSourceIdentity => {
  const rawRootDir = source.rootDir ?? source.directory;
  const physicalRootDir = physicalSourcePath(rawRootDir);
  return {
    version: 2,
    sourceKey: `${source.layer}\0${roomId}\0${ownerInstanceId}`,
    configuredRootDir: normalizeConfiguredPath(rawRootDir),
    configuredDirectory: normalizeConfiguredPath(source.directory),
    allowedRoot: physicalRootDir,
    directory: physicalSourcePath(source.directory),
    rootDir: physicalRootDir,
  };
};

const parseSourceIdentity = (raw: string): ParsedSkillSourceIdentity | null => {
  if (!raw.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.sourceKey !== "string" ||
    typeof record.directory !== "string" ||
    typeof record.allowedRoot !== "string" ||
    typeof record.rootDir !== "string"
  ) {
    return null;
  }
  const configuredDirectory =
    typeof record.configuredDirectory === "string"
      ? normalizeConfiguredPath(record.configuredDirectory)
      : null;
  const configuredRootDir =
    typeof record.configuredRootDir === "string"
      ? normalizeConfiguredPath(record.configuredRootDir)
      : null;
  return {
    kind: configuredDirectory !== null && configuredRootDir !== null ? "current" : "legacy_json",
    sourceKey: record.sourceKey,
    configuredRootDir,
    configuredDirectory,
    allowedRoot: record.allowedRoot,
    directory: record.directory,
  };
};

const evaluateMatchingSources = (
  group: SkillRefreshGroup,
  matchingSources: ReadonlyArray<SkillRefreshSource>,
  sourcePath: string,
  skillName: string,
): { readonly decided: boolean; readonly keep: boolean } => {
  let decided = false;
  let keep = false;
  for (const sourceInfo of matchingSources) {
    const state = group.origins.get(sourceInfo.identity);
    if (state !== undefined) {
      decided = true;
      if (stateDecision(state, sourcePath, skillName) === "keep") keep = true;
    } else if (sourceInfo.sourceState === "missing") {
      decided = true;
    } else {
      decided = true;
      keep = true;
    }
  }
  return { decided, keep };
};

const sourceMatchesParsedIdentity = (
  source: SkillRefreshSource,
  parsed: ParsedSkillSourceIdentity,
  sourcePath: string,
  state: SkillScanOriginState | undefined,
  history: SkillSourceHistoryEntry | undefined,
  observedPaths: Set<string> | undefined,
): boolean => {
  if (source.payload.sourceKey !== parsed.sourceKey) return false;
  if (
    parsed.kind === "current" &&
    parsed.configuredDirectory !== null &&
    parsed.configuredRootDir !== null
  ) {
    return (
      source.payload.configuredDirectory === parsed.configuredDirectory &&
      source.payload.configuredRootDir === parsed.configuredRootDir
    );
  }
  const parsedDirectory = normalizedPathForComparison(parsed.directory);
  const parsedRoot = normalizedPathForComparison(parsed.allowedRoot);
  if (parsedDirectory === null || parsedRoot === null) return false;
  const sourceDirectories = new Set<string>();
  for (const candidate of [
    source.payload.directory,
    source.payload.configuredDirectory,
    source.canonicalDirectory,
    ...(history?.physicalDirectories ?? []),
    resolveConfiguredLexically(source.payload.configuredDirectory),
  ]) {
    const normalized = normalizedPathForComparison(candidate);
    if (normalized !== null) sourceDirectories.add(normalized);
  }
  if (!sourceDirectories.has(parsedDirectory)) return false;
  const sourceRoots = new Set<string>();
  for (const candidate of [
    source.payload.allowedRoot,
    source.payload.rootDir,
    source.payload.configuredRootDir,
    ...(history?.physicalRootDirs ?? []),
    resolveConfiguredLexically(source.payload.configuredRootDir),
  ]) {
    const normalized = normalizedPathForComparison(candidate);
    if (normalized !== null) sourceRoots.add(normalized);
  }
  if (!sourceRoots.has(parsedRoot)) return false;
  if (sourceOwnsRowPath(source, state, sourcePath, history, observedPaths)) return true;
  // A missing source cannot prove row ownership from scanned paths; matching the parsed
  // configured directory/root is the only remaining attribution for legacy identities.
  return source.sourceState === "missing";
};

const sourceOwnsRowPath = (
  source: SkillRefreshSource,
  state: SkillScanOriginState | undefined,
  sourcePath: string,
  history: SkillSourceHistoryEntry | undefined,
  observedPaths: Set<string> | undefined,
): boolean => {
  if (state !== undefined) {
    if (state.skillsByPath.has(sourcePath)) return true;
    if (
      [...state.scannedPaths].some((scannedPath) =>
        isPathAtOrInsideDirectory(sourcePath, scannedPath),
      )
    ) {
      return true;
    }
    if (isFailureProtected(state, sourcePath) || isUnvisitedProtected(state, sourcePath)) {
      return true;
    }
  }
  for (const candidate of [
    source.canonicalDirectory,
    source.physicalDirectory,
    source.payload.directory,
  ]) {
    const normalized = normalizedPathForComparison(candidate);
    if (normalized !== null && isPathAtOrInsideDirectory(sourcePath, normalized)) return true;
  }
  if (history !== undefined) {
    for (const directory of history.physicalDirectories) {
      if (isPathAtOrInsideDirectory(sourcePath, directory)) return true;
    }
  }
  return observedPaths?.has(sourcePath) === true;
};

const sourceCoversLegacyRow = (
  source: SkillRefreshSource,
  sourcePath: string,
  history: SkillSourceHistoryEntry | undefined,
  ambiguous: boolean,
): boolean => {
  if (source.sourceState !== "scanned" && source.sourceState !== "missing") return false;
  const directories = new Set<string>();
  for (const candidate of [source.physicalDirectory, source.canonicalDirectory]) {
    const normalized = normalizedPathForComparison(candidate);
    if (normalized !== null) directories.add(normalized);
  }
  if (history !== undefined && !ambiguous) {
    for (const directory of history.physicalDirectories) directories.add(directory);
  }
  return [...directories].some((directory) => isPathAtOrInsideDirectory(sourcePath, directory));
};

const nullOriginOwnerKeys = (
  group: SkillRefreshGroup,
  historyByConfig: SkillSourceHistoryMap,
  observedByConfig: SkillSourceObservedMap,
  sourcePath: string,
): Set<string> => {
  const owners = new Set<string>();
  const matches = (directories: ReadonlyArray<string | null>): boolean =>
    directories.some((directory) => {
      const normalized = normalizedPathForComparison(directory);
      return normalized !== null && isPathAtOrInsideDirectory(sourcePath, normalized);
    });
  for (const [configKey, entry] of historyByConfig) {
    if (matches([entry.configuredDirectory, ...entry.physicalDirectories])) {
      owners.add(configKey);
    }
  }
  const groupConfigKeys = new Set<string>();
  for (const sourceInfo of group.sources) {
    const configKey = sourceConfigKeyForSource(sourceInfo);
    groupConfigKeys.add(configKey);
    if (
      matches([
        sourceInfo.payload.configuredDirectory,
        sourceInfo.payload.directory,
        sourceInfo.canonicalDirectory,
        sourceInfo.physicalDirectory,
      ])
    ) {
      owners.add(configKey);
    }
  }
  // Configured root/parent paths are shared by unregistered siblings, so only a
  // registered non-refreshed source that observed the exact path may co-own it.
  for (const [configKey, observedPaths] of observedByConfig) {
    if (!groupConfigKeys.has(configKey) && observedPaths.has(sourcePath)) {
      owners.add(configKey);
    }
  }
  return owners;
};

const rawOriginBelongsToObservedSource = (
  group: SkillRefreshGroup,
  historyByConfig: SkillSourceHistoryMap,
  source: SkillRefreshSource,
  rawOrigin: string,
): boolean => {
  const ownConfigKey = sourceConfigKeyForSource(source);
  const owners = rawOriginOwnerKeys(group, historyByConfig, rawOrigin);
  if (owners.size !== 1 || !owners.has(ownConfigKey)) return false;
  // History can retain a pre-repoint physical directory; only provenance that still
  // belongs to the refreshed source may mark a raw row as observed.
  if (
    !sourceRowOriginBelongsToConfig(
      source.payload.configuredRootDir,
      source.payload.configuredDirectory,
      rawOrigin,
      sourceDirectoriesForRawOrigin(source),
    )
  ) {
    return false;
  }
  return rawOriginMatchesSource(source, rawOrigin);
};

const observedSourceOwnsRow = (
  group: SkillRefreshGroup,
  observedByConfig: SkillSourceObservedMap,
  historyByConfig: SkillSourceHistoryMap,
  source: SkillRefreshSource,
  parsedOrigin: ParsedSkillSourceIdentity | null,
  rawOrigin: string | null,
  sourcePath: string,
): boolean => {
  if (parsedOrigin !== null) {
    const historyContext = historyContextForRow(historyByConfig, source, sourcePath);
    return sourceMatchesParsedIdentity(
      source,
      parsedOrigin,
      sourcePath,
      group.origins.get(source.identity),
      historyForRowSource(source, historyContext, parsedOrigin, rawOrigin),
      observedByConfig.get(sourceConfigKeyForSource(source)),
    );
  }
  if (rawOrigin !== null) {
    return rawOriginBelongsToObservedSource(group, historyByConfig, source, rawOrigin);
  }
  const owners = nullOriginOwnerKeys(group, historyByConfig, observedByConfig, sourcePath);
  return owners.size === 1 && owners.has(sourceConfigKeyForSource(source));
};

const evaluateObservedRow = (
  group: SkillRefreshGroup,
  observedByConfig: SkillSourceObservedMap,
  historyByConfig: SkillSourceHistoryMap,
  parsedOrigin: ParsedSkillSourceIdentity | null,
  rawOrigin: string | null,
  sourcePath: string,
  skillName: string,
): { readonly observed: boolean; readonly deleteAllowed: boolean } => {
  let observed = false;
  let keep = false;
  for (const sourceInfo of group.sources) {
    const observedPaths = observedByConfig.get(sourceConfigKeyForSource(sourceInfo));
    if (observedPaths?.has(sourcePath) !== true) continue;
    if (
      !observedSourceOwnsRow(
        group,
        observedByConfig,
        historyByConfig,
        sourceInfo,
        parsedOrigin,
        rawOrigin,
        sourcePath,
      )
    ) {
      continue;
    }
    observed = true;
    const state = group.origins.get(sourceInfo.identity);
    if (state !== undefined) {
      if (stateDecision(state, sourcePath, skillName) === "keep") keep = true;
    } else if (sourceInfo.sourceState === "missing") {
      // missing source has an empty origin state and cleans stale rows
    } else {
      keep = true;
    }
  }
  return { observed, deleteAllowed: observed && !keep };
};

const sourceRowOriginBelongsToConfig = (
  rawRoot: string,
  rawDir: string,
  rawOrigin: string | null,
  sourceDirectories: ReadonlyArray<string | null> = [],
): boolean => {
  if (rawOrigin === null) return false;
  const parsed = parseSourceIdentity(rawOrigin);
  if (parsed === null) {
    return rawDirIdentityMatches(rawDir, rawOrigin, sourceDirectories);
  }
  if (parsed.kind === "current") {
    return (
      parsed.configuredRootDir === normalizeConfiguredPath(rawRoot) &&
      parsed.configuredDirectory === normalizeConfiguredPath(rawDir)
    );
  }
  const parsedDirectory = normalizedPathForComparison(parsed.directory);
  const parsedRoot = normalizedPathForComparison(parsed.allowedRoot);
  if (parsedDirectory === null || parsedRoot === null) return false;
  const configuredRoot = normalizedPathForComparison(rawRoot);
  const configuredDirectory = normalizedPathForComparison(rawDir);
  const lexicalRoot = normalizedPathForComparison(resolveConfiguredLexically(rawRoot));
  const lexicalDirectory = normalizedPathForComparison(resolveConfiguredLexically(rawDir));
  const directoryMatches =
    (configuredDirectory !== null &&
      isPathAtOrInsideDirectory(parsedDirectory, configuredDirectory)) ||
    (lexicalDirectory !== null && isPathAtOrInsideDirectory(parsedDirectory, lexicalDirectory));
  const rootMatches =
    (configuredRoot !== null && parsedRoot === configuredRoot) ||
    (lexicalRoot !== null && parsedRoot === lexicalRoot);
  return directoryMatches && rootMatches;
};

const historyForRowSource = (
  source: SkillRefreshSource,
  historyContext: {
    readonly history: SkillSourceHistoryEntry | undefined;
    readonly ambiguous: boolean;
  },
  parsedOrigin: ParsedSkillSourceIdentity | null,
  rawOrigin: string | null,
): SkillSourceHistoryEntry | undefined => {
  if (parsedOrigin === null || parsedOrigin.sourceKey !== source.payload.sourceKey) {
    return undefined;
  }
  if (
    !sourceRowOriginBelongsToConfig(
      source.payload.configuredRootDir,
      source.payload.configuredDirectory,
      rawOrigin,
    )
  ) {
    return undefined;
  }
  return historyContext.ambiguous ? undefined : historyContext.history;
};

export const refreshSkillIndex = Effect.fn("contextHub.skillIndex.refresh")(function* (
  sql: SqlClient.SqlClient,
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  sources: ReadonlyArray<SkillSourceRoot>,
) {
  const warnings: Array<string> = [];
  const upserts: Array<{
    readonly origin: string;
    readonly source: SkillSourceRoot;
    readonly roomId: string;
    readonly ownerInstanceId: string;
    readonly skill: ScannedSkill;
  }> = [];
  const groups = new Map<string, SkillRefreshGroup>();
  for (const source of sources) {
    const roleRoomId =
      source.roomId !== undefined && source.roomId.trim().length > 0
        ? source.roomId
        : principal.roomId;
    const roomId = source.layer === "role" ? roleRoomId : (source.roomId ?? "");
    const ownerInstanceId =
      source.layer === "role"
        ? (source.ownerInstanceId ?? principal.instanceId)
        : (source.ownerInstanceId ?? "");
    if (source.layer === "session") {
      if (
        source.roomId === undefined ||
        source.roomId.trim().length === 0 ||
        source.roomId !== principal.roomId ||
        source.ownerInstanceId === undefined ||
        source.ownerInstanceId.trim().length === 0 ||
        source.ownerInstanceId !== principal.instanceId
      ) {
        return yield* new InvalidSkillSourceError({
          message: "Session skill source must match the principal room and instance.",
        });
      }
    }
    const groupKey = `${source.layer}\0${roomId}\0${ownerInstanceId}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        layer: source.layer,
        roomId,
        ownerInstanceId,
        origins: new Map(),
        sources: [],
      };
      groups.set(groupKey, group);
    }
    const scanned = scanSkillDirectory(source);
    warnings.push(...scanned.warnings);
    const identity = makeSourceIdentity(source, roomId, ownerInstanceId);
    const sourceId = encodeUnknownJson(identity);
    group.sources.push({
      identity: sourceId,
      payload: identity,
      sourceState: scanned.sourceState,
      canonicalDirectory: scanned.origin,
      allowedRoot: scanned.root,
      physicalDirectory: identity.directory,
    });
    if (scanned.origin === null) {
      if (scanned.sourceState === "missing" && !group.origins.has(sourceId)) {
        group.origins.set(sourceId, {
          allowedRoots: new Set(),
          skillsByPath: new Map(),
          scannedPaths: new Set(),
          failedPaths: new Set(),
          unvisitedPaths: new Set(),
        });
      }
      continue;
    }
    let originState = group.origins.get(sourceId);
    if (originState === undefined) {
      originState = {
        allowedRoots: new Set(),
        skillsByPath: new Map(),
        scannedPaths: new Set(),
        failedPaths: new Set(),
        unvisitedPaths: new Set(),
      };
      group.origins.set(sourceId, originState);
    }

    if (scanned.root !== null) originState.allowedRoots.add(scanned.root);
    for (const failedPath of scanned.failedPaths) originState.failedPaths.add(failedPath);
    for (const scannedPath of scanned.scannedPaths) originState.scannedPaths.add(scannedPath);
    for (const unvisitedPath of scanned.unvisitedPaths)
      originState.unvisitedPaths.add(unvisitedPath);
    for (const skill of scanned.skills) {
      upserts.push({ origin: sourceId, source, roomId, ownerInstanceId, skill });
      const names = originState.skillsByPath.get(skill.sourcePath) ?? new Set<string>();
      names.add(skill.name);
      originState.skillsByPath.set(skill.sourcePath, names);
    }
  }
  for (const warning of warnings) {
    yield* Effect.logWarning("[context-hub] Skill source skipped", { warning });
  }
  if (groups.size > 0) {
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const entry of upserts) {
          yield* sql`
            INSERT INTO context_hub_skills_index (
              room_id, source_layer, owner_instance_id, skill_id, skill_name,
              description, content, sections_json, char_count, source_path, source_origin,
              updated_at
            ) VALUES (
              ${entry.roomId},
              ${entry.source.layer},
              ${entry.ownerInstanceId},
              ${skillIdForSkill(entry.source.layer, entry.roomId, entry.ownerInstanceId, entry.skill.name)},
              ${entry.skill.name},
              ${entry.skill.description},
              ${entry.skill.content},
              ${encodeUnknownJson(entry.skill.sections)},
              ${entry.skill.content.length},
              ${entry.skill.sourcePath},
              ${entry.origin},
              ${now}
            )
            ON CONFLICT (room_id, source_layer, owner_instance_id, skill_name) DO UPDATE SET
              skill_id = excluded.skill_id,
              description = excluded.description,
              content = excluded.content,
              sections_json = excluded.sections_json,
              char_count = excluded.char_count,
              source_path = excluded.source_path,
              source_origin = excluded.source_origin,
              expires_at = NULL,
              source_entry_id = NULL,
              updated_at = excluded.updated_at
          `;
        }
        for (const group of groups.values()) {
          for (const sourceInfo of group.sources) {
            if (sourceInfo.sourceState !== "scanned") continue;
            if (
              sourceInfo.payload.allowedRoot.startsWith("denied:") ||
              sourceInfo.payload.directory.startsWith("denied:") ||
              sourceInfo.payload.configuredRootDir.startsWith("denied:") ||
              sourceInfo.payload.configuredDirectory.startsWith("denied:")
            ) {
              continue;
            }
            yield* sql`
              INSERT INTO context_hub_skill_sources (
                source_layer, room_id, owner_instance_id,
                configured_root_dir, configured_directory,
                physical_root_dir, physical_directory
              ) VALUES (
                ${group.layer}, ${group.roomId}, ${group.ownerInstanceId},
                ${sourceInfo.payload.configuredRootDir},
                ${sourceInfo.payload.configuredDirectory},
                ${sourceInfo.payload.allowedRoot},
                ${sourceInfo.payload.directory}
              )
              ON CONFLICT DO NOTHING
            `;
          }
          const existingRows = yield* sql<{
            readonly id: number;
            readonly source_path: string | null;
            readonly skill_name: string;
            readonly source_origin: string | null;
          }>`
            SELECT id, source_path, skill_name, source_origin
            FROM context_hub_skills_index
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
              AND source_path IS NOT NULL
          `;
          const historyByConfig = new Map<string, SkillSourceHistoryEntry>();
          for (const historyRow of yield* sql<{
            readonly configured_root_dir: string;
            readonly configured_directory: string;
            readonly physical_root_dir: string;
            readonly physical_directory: string;
          }>`
            SELECT configured_root_dir, configured_directory, physical_root_dir, physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
          `) {
            const rawRoot = String(historyRow.configured_root_dir);
            const rawDir = String(historyRow.configured_directory);
            const key = sourceConfigKey(rawRoot, rawDir);
            const existing = historyByConfig.get(key) ?? {
              configuredRootDir: normalizedPathForComparison(rawRoot) ?? "",
              configuredDirectory: normalizedPathForComparison(rawDir) ?? "",
              physicalRootDirs: new Set<string>(),
              physicalDirectories: new Set<string>(),
            };
            const root = normalizedPathForComparison(String(historyRow.physical_root_dir));
            const dir = normalizedPathForComparison(String(historyRow.physical_directory));
            if (root !== null) existing.physicalRootDirs.add(root);
            if (dir !== null) existing.physicalDirectories.add(dir);
            historyByConfig.set(key, existing);
          }
          const observedByConfig = new Map<string, Set<string>>();
          for (const observedRow of yield* sql<{
            readonly configured_root_dir: string;
            readonly configured_directory: string;
            readonly source_path: string;
          }>`
            SELECT configured_root_dir, configured_directory, source_path
            FROM context_hub_skill_source_paths
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
          `) {
            const key = sourceConfigKey(
              String(observedRow.configured_root_dir),
              String(observedRow.configured_directory),
            );
            const observedPaths = observedByConfig.get(key) ?? new Set<string>();
            observedPaths.add(String(observedRow.source_path));
            observedByConfig.set(key, observedPaths);
          }
          const activeStates = [...group.origins.values()];
          for (const row of existingRows) {
            const sourcePath = row.source_path;
            if (sourcePath === null) continue;
            const skillName = String(row.skill_name);
            const rawOrigin = row.source_origin === null ? null : String(row.source_origin);
            const parsedOrigin = rawOrigin === null ? null : parseSourceIdentity(rawOrigin);

            if (parsedOrigin !== null) {
              const matchingSources = group.sources.filter((sourceInfo) => {
                const state = group.origins.get(sourceInfo.identity);
                const historyContext = historyContextForRow(
                  historyByConfig,
                  sourceInfo,
                  sourcePath,
                );
                return sourceMatchesParsedIdentity(
                  sourceInfo,
                  parsedOrigin,
                  sourcePath,
                  state,
                  historyForRowSource(sourceInfo, historyContext, parsedOrigin, rawOrigin),
                  observedByConfig.get(sourceConfigKeyForSource(sourceInfo)),
                );
              });
              if (matchingSources.length > 0) {
                const decision = evaluateMatchingSources(
                  group,
                  matchingSources,
                  sourcePath,
                  skillName,
                );
                if (decision.decided && !decision.keep) {
                  yield* sql`DELETE FROM context_hub_skills_index WHERE id = ${row.id}`;
                }
                continue;
              }
            } else if (rawOrigin !== null) {
              const candidateOrigin = normalizedPathForComparison(rawOrigin);
              if (candidateOrigin === null) {
                // Invalid configured spelling; fall through to generic cleanup.
              } else {
                const ownerKeys = rawOriginOwnerKeys(group, historyByConfig, rawOrigin);
                const matchedSources =
                  ownerKeys.size === 1
                    ? group.sources.filter(
                        (sourceInfo) =>
                          ownerKeys.has(sourceConfigKeyForSource(sourceInfo)) &&
                          sourceRowOriginBelongsToConfig(
                            sourceInfo.payload.configuredRootDir,
                            sourceInfo.payload.configuredDirectory,
                            rawOrigin,
                            [...sourceDirectoriesForRawOrigin(sourceInfo)],
                          ),
                      )
                    : [];
                if (matchedSources.length > 0) {
                  let hasDecision = false;
                  let keep = false;
                  for (const sourceInfo of matchedSources) {
                    const state = group.origins.get(sourceInfo.identity);
                    if (state !== undefined) {
                      hasDecision = true;
                      if (stateDecision(state, sourcePath, skillName) === "keep") keep = true;
                    } else if (sourceInfo.sourceState !== "missing") {
                      hasDecision = true;
                      keep = true;
                    }
                  }
                  if (hasDecision) {
                    if (!keep)
                      yield* sql`DELETE FROM context_hub_skills_index WHERE id = ${row.id}`;
                    continue;
                  }
                }
              }
            }

            const coveringStates = activeStates.filter((state) =>
              [...state.scannedPaths].some((scannedPath) =>
                isPathAtOrInsideDirectory(sourcePath, scannedPath),
              ),
            );
            if (coveringStates.length === 0) {
              const observedResult = evaluateObservedRow(
                group,
                observedByConfig,
                historyByConfig,
                parsedOrigin,
                rawOrigin,
                sourcePath,
                skillName,
              );
              const covered = group.sources.some((sourceInfo) => {
                const historyContext = historyContextForRow(
                  historyByConfig,
                  sourceInfo,
                  sourcePath,
                );
                return sourceCoversLegacyRow(
                  sourceInfo,
                  sourcePath,
                  historyForRowSource(sourceInfo, historyContext, parsedOrigin, rawOrigin),
                  historyContext.ambiguous,
                );
              });
              if (!covered && !observedResult.deleteAllowed) continue;
              if (activeStates.some((state) => isFailureProtected(state, sourcePath))) continue;
              if (activeStates.some((state) => isUnvisitedProtected(state, sourcePath))) continue;
            } else {
              if (activeStates.some((state) => isFailureProtected(state, sourcePath))) continue;
              if (
                activeStates.some(
                  (state) => state.skillsByPath.get(sourcePath)?.has(skillName) === true,
                )
              ) {
                continue;
              }
              // Another origin's unvisited subtree must not keep a legacy row alive once a refreshed
              // origin actually traversed its directory and did not find it or fail on it.
              const actuallyTraversed = coveringStates.some(
                (state) => !isUnvisitedProtected(state, sourcePath),
              );
              if (!actuallyTraversed) continue;
            }
            yield* sql`DELETE FROM context_hub_skills_index WHERE id = ${row.id}`;
          }
          for (const sourceInfo of group.sources) {
            if (sourceInfo.sourceState !== "scanned") continue;
            if (
              sourceInfo.payload.allowedRoot.startsWith("denied:") ||
              sourceInfo.payload.directory.startsWith("denied:") ||
              sourceInfo.payload.configuredRootDir.startsWith("denied:") ||
              sourceInfo.payload.configuredDirectory.startsWith("denied:")
            ) {
              continue;
            }
            const originState = group.origins.get(sourceInfo.identity);
            if (originState === undefined) continue;
            for (const sourcePath of originState.skillsByPath.keys()) {
              yield* sql`
                INSERT INTO context_hub_skill_source_paths (
                  source_layer, room_id, owner_instance_id,
                  configured_root_dir, configured_directory, source_path
                ) VALUES (
                  ${group.layer}, ${group.roomId}, ${group.ownerInstanceId},
                  ${sourceInfo.payload.configuredRootDir},
                  ${sourceInfo.payload.configuredDirectory},
                  ${sourcePath}
                )
                ON CONFLICT DO NOTHING
              `;
            }
          }
          const remainingRows = yield* sql<{
            readonly source_path: string | null;
            readonly source_origin: string | null;
          }>`
            SELECT source_path, source_origin
            FROM context_hub_skills_index
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
              AND source_path IS NOT NULL
          `;
          const observedRows = yield* sql<{
            readonly configured_root_dir: string;
            readonly configured_directory: string;
            readonly source_path: string;
          }>`
            SELECT configured_root_dir, configured_directory, source_path
            FROM context_hub_skill_source_paths
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
          `;
          for (const observedRow of observedRows) {
            const observedPath = String(observedRow.source_path);
            const rawRoot = String(observedRow.configured_root_dir);
            const rawDir = String(observedRow.configured_directory);
            const observedConfigKey = sourceConfigKey(rawRoot, rawDir);
            const currentlyObserved = group.sources.some((sourceInfo) => {
              if (sourceConfigKeyForSource(sourceInfo) !== observedConfigKey) return false;
              return (
                group.origins.get(sourceInfo.identity)?.skillsByPath.has(observedPath) === true
              );
            });
            if (currentlyObserved) continue;
            const stillReferenced = remainingRows.some((remainingRow) => {
              if (String(remainingRow.source_path) !== observedPath) return false;
              const rowOrigin =
                remainingRow.source_origin === null ? null : String(remainingRow.source_origin);
              if (rowOrigin === null) return true;
              if (sourceRowOriginBelongsToConfig(rawRoot, rawDir, rowOrigin)) return true;
              if (parseSourceIdentity(rowOrigin) !== null) return false;
              const ownerKeys = rawOriginOwnerKeys(group, historyByConfig, rowOrigin);
              return ownerKeys.size !== 1 || ownerKeys.has(observedConfigKey);
            });
            if (stillReferenced) continue;
            yield* sql`
              DELETE FROM context_hub_skill_source_paths
              WHERE source_layer = ${group.layer}
                AND room_id = ${group.roomId}
                AND owner_instance_id = ${group.ownerInstanceId}
                AND configured_root_dir = ${rawRoot}
                AND configured_directory = ${rawDir}
                AND source_path = ${observedPath}
            `;
          }
          const remainingHistoryRows = yield* sql<{
            readonly configured_root_dir: string;
            readonly configured_directory: string;
            readonly physical_root_dir: string;
            readonly physical_directory: string;
          }>`
            SELECT configured_root_dir, configured_directory, physical_root_dir, physical_directory
            FROM context_hub_skill_sources
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
          `;
          const refreshedConfigKeys = new Set(
            group.sources.map((sourceInfo) => sourceConfigKeyForSource(sourceInfo)),
          );
          for (const historyRow of remainingHistoryRows) {
            const rawRoot = String(historyRow.configured_root_dir);
            const rawDir = String(historyRow.configured_directory);
            const key = sourceConfigKey(rawRoot, rawDir);
            if (!refreshedConfigKeys.has(key)) continue;
            const physicalRoot = normalizedPathForComparison(String(historyRow.physical_root_dir));
            const physicalDir = normalizedPathForComparison(String(historyRow.physical_directory));
            const isCurrent = group.sources.some((sourceInfo) => {
              if (sourceConfigKeyForSource(sourceInfo) !== key) return false;
              return (
                normalizedPathForComparison(sourceInfo.payload.allowedRoot) === physicalRoot &&
                normalizedPathForComparison(sourceInfo.payload.directory) === physicalDir
              );
            });
            // Only the refreshed source's exact current physical root/directory may keep history rows;
            // protected rows retaining an old origin must not pin ancestor history.
            if (isCurrent) continue;
            yield* sql`
              DELETE FROM context_hub_skill_sources
              WHERE source_layer = ${group.layer}
                AND room_id = ${group.roomId}
                AND owner_instance_id = ${group.ownerInstanceId}
                AND configured_root_dir = ${rawRoot}
                AND configured_directory = ${rawDir}
                AND physical_root_dir = ${String(historyRow.physical_root_dir)}
                AND physical_directory = ${String(historyRow.physical_directory)}
            `;
          }
        }
      }),
    );
  }
  return { indexed: upserts.length, warnings };
});

interface SessionSkillEntryRow {
  readonly id: number;
  readonly key: string;
  readonly summary: string;
  readonly content: string;
  readonly expires_at: string | null;
  readonly updated_at: string;
}

interface SessionSkillCandidate {
  readonly row: SessionSkillEntryRow;
  readonly name: string;
  readonly description: string;
  readonly live: boolean;
}

export const reconcileSessionSkillRows = Effect.fn(
  "contextHub.skillIndex.reconcileSessionSkillRows",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly roomId: string;
    readonly ownerInstanceId: string;
    readonly names: ReadonlyArray<string>;
    readonly now: string;
  },
) {
  const targets = new Set(input.names);
  if (targets.size === 0) return;
  const entries = yield* sql<SessionSkillEntryRow>`
    SELECT id, key, summary, content, expires_at, updated_at
    FROM context_hub_entries
    WHERE room_id = ${input.roomId}
      AND owner = ${input.ownerInstanceId}
      AND scope GLOB 'skill:session:*'
    ORDER BY updated_at DESC, id DESC
  `;
  const chosen = new Map<string, SessionSkillCandidate>();
  for (const row of entries) {
    const metadata = sessionSkillMetadata(row.content, row.key, row.summary);
    if (!targets.has(metadata.name)) continue;
    const live = row.expires_at === null || String(row.expires_at) > input.now;
    const current = chosen.get(metadata.name);
    if (current === undefined) {
      chosen.set(metadata.name, {
        row,
        name: metadata.name,
        description: metadata.description,
        live,
      });
    } else if (!current.live && live) {
      chosen.set(metadata.name, {
        row,
        name: metadata.name,
        description: metadata.description,
        live,
      });
    }
  }
  for (const name of targets) {
    const candidate = chosen.get(name);
    if (candidate === undefined) {
      yield* sql`
        DELETE FROM context_hub_skills_index
        WHERE room_id = ${input.roomId}
          AND source_layer = 'session'
          AND owner_instance_id = ${input.ownerInstanceId}
          AND skill_name = ${name}
          AND source_entry_id IS NOT NULL
      `;
      continue;
    }
    const sections = parseSections(candidate.row.content, { frontmatter: true });
    yield* sql`
      INSERT INTO context_hub_skills_index (
        room_id, source_layer, owner_instance_id, skill_id, skill_name,
        description, content, sections_json, char_count, source_path, expires_at,
        source_entry_id, updated_at
      ) VALUES (
        ${input.roomId}, 'session', ${input.ownerInstanceId},
        ${skillIdForSkill("session", input.roomId, input.ownerInstanceId, candidate.name)},
        ${candidate.name}, ${candidate.description}, ${candidate.row.content},
        ${encodeUnknownJson(sections)}, ${candidate.row.content.length}, NULL,
        ${candidate.row.expires_at}, ${candidate.row.id}, ${candidate.row.updated_at}
      )
      ON CONFLICT (room_id, source_layer, owner_instance_id, skill_name) DO UPDATE SET
        skill_id = excluded.skill_id,
        description = excluded.description,
        content = excluded.content,
        sections_json = excluded.sections_json,
        char_count = excluded.char_count,
        source_path = excluded.source_path,
        expires_at = excluded.expires_at,
        source_entry_id = excluded.source_entry_id,
        updated_at = excluded.updated_at
      WHERE context_hub_skills_index.source_path IS NULL
    `;
  }
});

export interface SkillRecord {
  readonly row: SkillGetRow;
  readonly skill_id: string;
  readonly layer: ContextHubSkillLayer;
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly sections: ReadonlyArray<Section>;
}

export const getSkillRow = Effect.fn("contextHub.skillIndex.get")(function* (
  sql: SqlClient.SqlClient,
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  selector: string,
  now: string,
) {
  const visible: ReadonlyArray<SkillQueryRow> = yield* loadVisibleSkillRows(sql, principal, now);
  const selectorFold = foldSkillName(selector);
  const row = selectShadowedSkillRows(visible)
    .filter(
      (candidate) =>
        String(candidate.skill_id) === selector ||
        foldSkillName(String(candidate.skill_name)) === selectorFold ||
        String(candidate.skill_name) === selector,
    )
    .toSorted((left, right) => compareSkillRows(left, right))[0];
  if (row === undefined) return undefined;
  const layer = isSkillLayer(row.source_layer) ? row.source_layer : "global";
  return {
    row: {
      id: Number(row.id),
      room_id: String(row.room_id),
      owner_instance_id: String(row.owner_instance_id),
      skill_id: String(row.skill_id),
      skill_name: String(row.skill_name),
      description: String(row.description),
      content: String(row.content),
      sections_json: String(row.sections_json),
      char_count: Number(row.char_count),
      source_path: row.source_path === null ? null : String(row.source_path),
      updated_at: String(row.updated_at),
    },
    skill_id: String(row.skill_id).length > 0 ? String(row.skill_id) : String(row.skill_name),
    layer,
    name: String(row.skill_name),
    description: String(row.description),
    content: String(row.content),
    sections: parseStoredSections(String(row.sections_json), String(row.content)),
  } satisfies SkillRecord;
});
