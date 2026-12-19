// 职责：扫描本地 skill 目录并按 session -> role -> global -> builtin 层级去重索引。
// 边界：只通过共享路径包含检查访问磁盘；单源 I/O 失败仅告警跳过，不影响其余来源。
// 不变量：session 层严格绑定 (roomId, instanceId)；同名 skill 只返回最高优先级层。
// oxlint-disable effecttsgo/node-builtin-import -- Skill discovery walks local directories using shared canonical containment helpers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { RoomId, RoomMemberInstanceId } from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

import {
  canonicalizeExistingLocalPath,
  isRealPathWithinRoot,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import { MAX_TOOL_PAYLOAD_BYTES, jsonByteLength } from "./mcpWireBudget.ts";
import { directory, parseSections, truncateCodeUnits } from "./sections.ts";
import type { Section } from "./sections.ts";

export class InvalidSkillSourceError extends Schema.TaggedError<InvalidSkillSourceError>()(
  "InvalidSkillSourceError",
  { message: Schema.String },
) {}

const isPathInsideDirectory = (filePath: string, directory: string): boolean => {
  const relative = NodePath.relative(directory, filePath);
  return relative.length > 0 && !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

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

export function skillIdForSkill(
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

export function parseSkillMetadata(
  content: string,
  fallbackName: string,
): { readonly name: string; readonly description: string } {
  if (content.startsWith("---")) {
    const firstNewline = content.indexOf("\n");
    if (firstNewline !== -1) {
      const closing = content.indexOf("\n---", firstNewline);
      if (closing !== -1) {
        const body = content.slice(firstNewline + 1, closing);
        const fields = new Map<string, string>();
        for (const line of body.split("\n")) {
          const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/u.exec(line);
          if (match !== null) fields.set(match[1]!, match[2]!);
        }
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
    }
  }
  const firstLine = content.split("\n")[0]?.trim() ?? "";
  return {
    name: truncateCodeUnits(fallbackName, SKILL_NAME_MAX_CHARS),
    description: truncateCodeUnits(firstLine, SKILL_DESCRIPTION_MAX_CHARS),
  };
}

function collectSkillFiles(
  folder: string,
  allowedRoot: string,
  depth: number,
  visited: Set<string>,
  warnings: Array<string>,
  out: Array<ScannedSkill>,
): void {
  let canonicalFolder: string | null;
  try {
    canonicalFolder = canonicalizeExistingLocalPath(folder);
  } catch (error) {
    canonicalFolder = null;
    warnings.push(`Cannot inspect skill path ${folder}: ${errorCode(error) ?? "I/O error"}`);
  }
  if (canonicalFolder === null) {
    if (warnings.every((warning) => !warning.includes(folder))) {
      warnings.push(`Skipping unavailable skill directory: ${folder}`);
    }
    return;
  }
  if (!isRealPathWithinRoot(canonicalFolder, allowedRoot)) {
    warnings.push(`Skipping skill directory outside allowed root: ${folder}`);
    return;
  }
  if (visited.has(canonicalFolder)) return;
  visited.add(canonicalFolder);
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(canonicalFolder, { withFileTypes: true });
  } catch (error) {
    warnings.push(
      `Skipping unreadable skill directory ${folder}: ${errorCode(error) ?? "unknown error"}`,
    );
    return;
  }
  const hasSkillFile = entries.some((entry) => entry.name === "SKILL.md");
  if (hasSkillFile) {
    const file = NodePath.join(canonicalFolder, "SKILL.md");
    let canonicalFile: string | null;
    try {
      canonicalFile = canonicalizeExistingLocalPath(file);
    } catch (error) {
      canonicalFile = null;
      warnings.push(
        `Skipping unreadable skill file ${file}: ${errorCode(error) ?? "unknown error"}`,
      );
    }
    if (canonicalFile !== null && isRealPathWithinRoot(canonicalFile, allowedRoot)) {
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
              sections: parseSections(content),
              sourcePath: canonicalFile,
            });
          }
        }
      } catch (error) {
        warnings.push(
          `Skipping unreadable skill file ${file}: ${errorCode(error) ?? "unknown error"}`,
        );
      }
    }
    return;
  }
  if (depth <= 0) return;
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const child = NodePath.join(canonicalFolder, entry.name);
    let canonicalChild: string | null;
    try {
      canonicalChild = canonicalizeExistingLocalPath(child);
    } catch (error) {
      warnings.push(
        `Skipping unreadable skill path ${child}: ${errorCode(error) ?? "unknown error"}`,
      );
      continue;
    }
    if (canonicalChild === null || !isRealPathWithinRoot(canonicalChild, allowedRoot)) {
      warnings.push(`Skipping skill entry outside allowed root: ${child}`);
      continue;
    }
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.statSync(canonicalChild);
    } catch (error) {
      warnings.push(
        `Skipping unreadable skill path ${child}: ${errorCode(error) ?? "unknown error"}`,
      );
      continue;
    }
    if (!stat.isDirectory()) continue;
    collectSkillFiles(canonicalChild, allowedRoot, depth - 1, visited, warnings, out);
  }
}

export interface ScanSkillDirectoryResult {
  readonly skills: ReadonlyArray<ScannedSkill>;
  readonly warnings: ReadonlyArray<string>;
}

export function scanSkillDirectory(input: ScanSkillDirectoryInput): ScanSkillDirectoryResult {
  const warnings: Array<string> = [];
  const rootDir = input.rootDir ?? input.directory;
  let canonicalRoot: string | null;
  try {
    canonicalRoot = canonicalizeExistingLocalPath(rootDir);
  } catch (error) {
    canonicalRoot = null;
    warnings.push(`Cannot inspect skill root: ${errorCode(error) ?? "I/O error"}`);
  }
  if (canonicalRoot === null) {
    if (warnings.length === 0) warnings.push(`Skipping unavailable skill root: ${rootDir}`);
    return { skills: [], warnings };
  }
  let canonicalDirectory: string | null;
  try {
    canonicalDirectory = canonicalizeExistingLocalPath(input.directory);
  } catch (error) {
    canonicalDirectory = null;
    warnings.push(
      `Cannot inspect skill directory ${input.directory}: ${errorCode(error) ?? "I/O error"}`,
    );
  }
  if (canonicalDirectory === null) {
    if (warnings.length === 0)
      warnings.push(`Skipping unavailable skill directory: ${input.directory}`);
    return { skills: [], warnings };
  }
  if (!isRealPathWithinRoot(canonicalDirectory, canonicalRoot)) {
    warnings.push(`Skipping skill directory outside allowed root: ${input.directory}`);
    return { skills: [], warnings };
  }
  const skills: Array<ScannedSkill> = [];
  collectSkillFiles(
    canonicalDirectory,
    canonicalRoot,
    SKILL_FILE_MAX_DEPTH,
    new Set(),
    warnings,
    skills,
  );
  return { skills, warnings };
}

const SKILL_FILE_MAX_DEPTH = 6;

const VISIBILITY_WHERE = `(
  (s.source_layer = 'session' AND s.room_id = ? AND s.owner_instance_id = ?)
  OR (s.source_layer = 'role' AND s.room_id = ? AND s.owner_instance_id IN ('', ?))
  OR (s.source_layer IN ('global', 'builtin') AND s.room_id IN ('', ?) AND s.owner_instance_id IN ('', ?))
) AND (s.expires_at IS NULL OR s.expires_at > ?)`;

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

function parseStoredSections(raw: string, content: string): ReadonlyArray<Section> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed as ReadonlyArray<Section>;
    }
  } catch {
    // fall through
  }
  return parseSections(content);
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

const buildSkillSearchQuery = (
  principal: { readonly roomId: string; readonly instanceId: string },
  input: ContextHubSkillSearchInput,
  limit: number,
  offset: number,
  useFts: boolean,
  now: string,
) => {
  const raw = input.query.trim();
  const layer = input.layer ?? "all";
  const params: Array<unknown> = visibilityParams(principal, now);
  let matchesCte = "";
  let join = "";
  let filter = "";
  if (useFts) {
    matchesCte = `, matches AS MATERIALIZED (SELECT rowid FROM context_hub_skills_fts WHERE context_hub_skills_fts MATCH ?)`;
    params.push(escapeFtsQuery(raw));
    join = "LEFT JOIN matches m ON m.rowid = d.id";
    filter =
      "AND (m.rowid IS NOT NULL OR instr(lower(d.skill_name), lower(?)) > 0 OR instr(lower(d.description), lower(?)) > 0 OR instr(lower(d.content), lower(?)) > 0)";
  } else {
    filter =
      "AND (instr(lower(d.skill_name), lower(?)) > 0 OR instr(lower(d.description), lower(?)) > 0 OR instr(lower(d.content), lower(?)) > 0)";
  }
  params.push(principal.roomId);
  params.push(layer, layer);
  params.push(raw, raw, raw);
  params.push(limit + 1, offset);
  const query = `WITH visible AS (
    SELECT s.*, CASE s.source_layer WHEN 'session' THEN 0 WHEN 'role' THEN 1 WHEN 'global' THEN 2 ELSE 3 END AS layer_rank
    FROM context_hub_skills_index s
    WHERE ${VISIBILITY_WHERE}
  )${matchesCte}, ranked AS (
    SELECT visible.*, ROW_NUMBER() OVER (
      PARTITION BY lower(skill_name)
      ORDER BY layer_rank ASC, CASE WHEN room_id = ? THEN 0 ELSE 1 END ASC, updated_at DESC, id DESC
    ) AS priority
    FROM visible
  )
  SELECT ${skillRowColumns} FROM ranked d ${join}
  WHERE d.priority = 1
    AND (? = 'all' OR d.source_layer = ?)
    ${filter}
  ORDER BY CASE d.source_layer WHEN 'session' THEN 0 WHEN 'role' THEN 1 WHEN 'global' THEN 2 ELSE 3 END, d.updated_at DESC, d.id DESC LIMIT ? OFFSET ?`;
  return { query, params };
};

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
  const withFts = buildSkillSearchQuery(principal, input, limit, offset, true, now);
  const literalPlan = buildSkillSearchQuery(principal, input, limit, offset, false, now);
  const rows: ReadonlyArray<SkillQueryRow> = yield* sql
    .unsafe<SkillQueryRow>(withFts.query, withFts.params)
    .pipe(Effect.catch(() => sql.unsafe<SkillQueryRow>(literalPlan.query, literalPlan.params)));
  const fetched: ReadonlyArray<SkillSearchHit> = rows.slice(0, limit).map(toSkillHit);
  const skills: ReadonlyArray<SkillSearchHit> = fitRows(fetched, 256 + jsonByteLength(raw));
  const truncated = rows.length > limit || skills.length < fetched.length;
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

export const refreshSkillIndex = Effect.fn("contextHub.skillIndex.refresh")(function* (
  sql: SqlClient.SqlClient,
  principal: { readonly roomId: RoomId; readonly instanceId: RoomMemberInstanceId },
  sources: ReadonlyArray<SkillSourceRoot>,
) {
  const warnings: Array<string> = [];
  const upserts: Array<{
    readonly source: SkillSourceRoot;
    readonly roomId: string;
    readonly ownerInstanceId: string;
    readonly skill: ScannedSkill;
  }> = [];
  const groups = new Map<
    string,
    {
      readonly layer: ContextHubSkillLayer;
      readonly roomId: string;
      readonly ownerInstanceId: string;
      readonly skillsByPath: Map<string, Set<string>>;
      readonly directories: Set<string>;
    }
  >();
  for (const source of sources) {
    const roomId =
      source.layer === "role" ? (source.roomId ?? principal.roomId) : (source.roomId ?? "");
    const ownerInstanceId =
      source.layer === "role"
        ? (source.ownerInstanceId ?? principal.instanceId)
        : (source.ownerInstanceId ?? "");
    if (source.layer === "session" && roomId.trim().length === 0) {
      return yield* new InvalidSkillSourceError({
        message: "Session skill source requires a non-empty roomId.",
      });
    }
    const groupKey = `${source.layer}\0${roomId}\0${ownerInstanceId}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      group = {
        layer: source.layer,
        roomId,
        ownerInstanceId,
        skillsByPath: new Map(),
        directories: new Set(),
      };
      groups.set(groupKey, group);
    }
    group.directories.add(
      canonicalizeExistingLocalPath(source.directory) ?? NodePath.resolve(source.directory),
    );
    const scanned = scanSkillDirectory(source);
    warnings.push(...scanned.warnings);
    for (const skill of scanned.skills) {
      upserts.push({ source, roomId, ownerInstanceId, skill });
      const names = group.skillsByPath.get(skill.sourcePath) ?? new Set<string>();
      names.add(skill.name);
      group.skillsByPath.set(skill.sourcePath, names);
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
              description, content, sections_json, char_count, source_path, updated_at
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
              ${now}
            )
            ON CONFLICT (room_id, source_layer, owner_instance_id, skill_name) DO UPDATE SET
              skill_id = excluded.skill_id,
              description = excluded.description,
              content = excluded.content,
              sections_json = excluded.sections_json,
              char_count = excluded.char_count,
              source_path = excluded.source_path,
              updated_at = excluded.updated_at
          `;
        }
        for (const group of groups.values()) {
          const existingRows = yield* sql<{
            readonly id: number;
            readonly source_path: string | null;
            readonly skill_name: string;
          }>`
            SELECT id, source_path, skill_name
            FROM context_hub_skills_index
            WHERE source_layer = ${group.layer}
              AND room_id = ${group.roomId}
              AND owner_instance_id = ${group.ownerInstanceId}
              AND source_path IS NOT NULL
          `;
          for (const row of existingRows) {
            const sourcePath = row.source_path;
            if (sourcePath === null) continue;
            const inScannedDirectory = [...group.directories].some((directory) =>
              isPathInsideDirectory(sourcePath, directory),
            );
            if (!inScannedDirectory) continue;
            if (!group.skillsByPath.get(sourcePath)?.has(String(row.skill_name))) {
              yield* sql`DELETE FROM context_hub_skills_index WHERE id = ${row.id}`;
            }
          }
        }
      }),
    );
  }
  return { indexed: upserts.length, warnings };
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
  const params: Array<unknown> = visibilityParams(principal, now);
  params.push(principal.roomId);
  params.push(selector, selector, selector);
  const rows = yield* sql.unsafe<SkillQueryRow>(
    `WITH visible AS (
      SELECT s.*, CASE s.source_layer WHEN 'session' THEN 0 WHEN 'role' THEN 1 WHEN 'global' THEN 2 ELSE 3 END AS layer_rank
      FROM context_hub_skills_index s
      WHERE ${VISIBILITY_WHERE}
    ), ranked AS (
      SELECT visible.*, ROW_NUMBER() OVER (
        PARTITION BY lower(skill_name)
        ORDER BY layer_rank ASC, CASE WHEN room_id = ? THEN 0 ELSE 1 END ASC, updated_at DESC, id DESC
      ) AS priority
      FROM visible
    )
    SELECT ${skillRowColumns} FROM ranked d
    WHERE d.priority = 1
      AND (d.skill_id = ? OR lower(d.skill_name) = lower(?) OR d.skill_name = ?)
    ORDER BY CASE d.source_layer WHEN 'session' THEN 0 WHEN 'role' THEN 1 WHEN 'global' THEN 2 ELSE 3 END, d.updated_at DESC, d.id DESC
    LIMIT 1`,
    params,
  );
  const row = rows[0];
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
