// 职责：为 R1 的 F019 skill 索引表补充 TTL、来源条目与扫描来源列、部分索引，记录配置源物理根历史，并回填/清理既有行。
// 边界：只升级 context_hub_skills_index 与 context_hub_skill_source*；不修改 F001–F019 的建表定义，重复执行保持幂等。
// 不变量：仅 source_path 为空的 session skill 行按 room/owner/content 与新旧解析名称绑定到 live entry；悬空或错配引用被清空。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { sessionSkillMetadata } from "../../contextHub/skillIndex.ts";

interface SkillRow {
  readonly id: number;
  readonly room_id: string;
  readonly owner_instance_id: string;
  readonly skill_name: string;
  readonly content: string;
  readonly source_path: string | null;
  readonly source_entry_id: number | null;
  readonly expires_at: string | null;
}

interface EntryRow {
  readonly id: number;
  readonly room_id: string;
  readonly owner: string;
  readonly scope: string;
  readonly key: string;
  readonly summary: string;
  readonly content: string;
  readonly expires_at: string | null;
  readonly updated_at: string;
}

const SKILL_NAME_MAX_CHARS = 256;

// R5 wrote the canonical directory path into source_origin; normalize that legacy format to NULL
// so it follows the legacy cleanup path.
const isSourceIdentityJson = (value: string): boolean => {
  if (!value.startsWith("{")) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return false;
    const record = parsed as Record<string, unknown>;
    return typeof record.sourceKey === "string" && typeof record.directory === "string";
  } catch {
    return false;
  }
};

const candidateKey = (roomId: string, owner: string, name: string): string =>
  `${roomId}\0${owner}\0${name}`;

const truncateCodeUnits = (text: string, max: number): string => {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
};

const unquoteYamlScalar = (raw: string): string => {
  const value = raw.trim();
  if (value.length >= 2) {
    const first = value[0];
    const last = value.at(-1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
};

// R1/R2 fell back to the key when frontmatter was BOM-prefixed, CR-only, or closed with "...".
const legacySessionSkillName = (content: string, key: string): string => {
  let rawName: string | undefined;
  if (content.startsWith("---")) {
    const firstNewline = content.indexOf("\n");
    if (firstNewline !== -1) {
      const closing = content.indexOf("\n---", firstNewline);
      if (closing !== -1) {
        const fields = new Map<string, string>();
        for (const line of content.slice(firstNewline + 1, closing).split("\n")) {
          const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/u.exec(line);
          if (match !== null) fields.set(match[1]!, match[2]!);
        }
        rawName = unquoteYamlScalar(fields.get("name") ?? "") || key;
      }
    }
  }
  const name =
    rawName === undefined
      ? truncateCodeUnits(key, SKILL_NAME_MAX_CHARS)
      : truncateCodeUnits(rawName.replace(/\s+/gu, " ").trim() || key, SKILL_NAME_MAX_CHARS);
  return (name.trim() || key).slice(0, SKILL_NAME_MAX_CHARS);
};

function entrySkillNames(entry: EntryRow): ReadonlyArray<string> {
  const current = sessionSkillMetadata(entry.content, entry.key, entry.summary).name;
  const legacy = legacySessionSkillName(entry.content, entry.key);
  return legacy === current ? [current] : [current, legacy];
}

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('context_hub_skills_index')
  `;
  const names = new Set(columns.map((column) => String(column.name)));
  if (!names.has("expires_at")) {
    yield* sql`ALTER TABLE context_hub_skills_index ADD COLUMN expires_at TEXT`;
  }
  if (!names.has("source_entry_id")) {
    yield* sql`
      ALTER TABLE context_hub_skills_index
      ADD COLUMN source_entry_id INTEGER REFERENCES context_hub_entries(id) ON DELETE CASCADE
    `;
  }
  if (!names.has("source_origin")) {
    yield* sql`ALTER TABLE context_hub_skills_index ADD COLUMN source_origin TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_expires
    ON context_hub_skills_index (expires_at)
    WHERE expires_at IS NOT NULL
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skill_sources (
      source_layer TEXT NOT NULL,
      room_id TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      configured_root_dir TEXT NOT NULL,
      configured_directory TEXT NOT NULL,
      physical_root_dir TEXT NOT NULL,
      physical_directory TEXT NOT NULL,
      PRIMARY KEY (
        source_layer,
        room_id,
        owner_instance_id,
        configured_root_dir,
        configured_directory,
        physical_root_dir,
        physical_directory
      )
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS context_hub_skill_source_paths (
      source_layer TEXT NOT NULL,
      room_id TEXT NOT NULL,
      owner_instance_id TEXT NOT NULL,
      configured_root_dir TEXT NOT NULL,
      configured_directory TEXT NOT NULL,
      source_path TEXT NOT NULL,
      PRIMARY KEY (
        source_layer,
        room_id,
        owner_instance_id,
        configured_root_dir,
        configured_directory,
        source_path
      )
    )
  `;

  const legacyOriginRows = yield* sql<{ readonly id: number; readonly source_origin: string }>`
    SELECT id, source_origin
    FROM context_hub_skills_index
    WHERE source_origin IS NOT NULL
  `;
  for (const legacyRow of legacyOriginRows) {
    if (!isSourceIdentityJson(String(legacyRow.source_origin))) {
      yield* sql`
        UPDATE context_hub_skills_index
        SET source_origin = NULL
        WHERE id = ${legacyRow.id}
      `;
    }
  }

  const nowRows = yield* sql<{ readonly now: string }>`
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now
  `;
  const now = String(nowRows[0]?.now ?? "");
  const entries = yield* sql<EntryRow>`
    SELECT id, room_id, owner, scope, key, summary, content, expires_at, updated_at
    FROM context_hub_entries
    WHERE scope GLOB 'skill:session:*'
    ORDER BY updated_at DESC, id DESC
  `;
  const entriesById = new Map<number, EntryRow>();
  const namesByEntryId = new Map<number, ReadonlyArray<string>>();
  const liveCandidates = new Map<string, Array<EntryRow>>();
  for (const entry of entries) {
    const row: EntryRow = {
      id: Number(entry.id),
      room_id: String(entry.room_id),
      owner: String(entry.owner),
      scope: String(entry.scope),
      key: String(entry.key),
      summary: String(entry.summary),
      content: String(entry.content),
      expires_at: entry.expires_at === null ? null : String(entry.expires_at),
      updated_at: String(entry.updated_at),
    };
    entriesById.set(row.id, row);
    namesByEntryId.set(row.id, entrySkillNames(row));
    if (row.expires_at !== null && row.expires_at <= now) continue;
    for (const name of entrySkillNames(row)) {
      const key = candidateKey(row.room_id, row.owner, name);
      const candidates = liveCandidates.get(key) ?? [];
      candidates.push(row);
      liveCandidates.set(key, candidates);
    }
  }

  const skillRows = yield* sql<SkillRow>`
    SELECT id, room_id, owner_instance_id, skill_name, content, source_path,
           source_entry_id, expires_at
    FROM context_hub_skills_index
    WHERE source_layer = 'session'
  `;
  for (const row of skillRows) {
    const rowId = Number(row.id);
    const sourcePath = row.source_path;
    const currentSourceId = row.source_entry_id === null ? null : Number(row.source_entry_id);
    const currentExpires = row.expires_at === null ? null : String(row.expires_at);
    const skillName = String(row.skill_name);
    const matchesEntry = (entry: EntryRow): boolean =>
      entry.room_id === String(row.room_id) &&
      entry.owner === String(row.owner_instance_id) &&
      entry.content === String(row.content) &&
      (namesByEntryId.get(entry.id) ?? []).includes(skillName);
    const findLiveMatch = (): EntryRow | undefined =>
      liveCandidates
        .get(candidateKey(String(row.room_id), String(row.owner_instance_id), skillName))
        ?.find(matchesEntry);
    if (sourcePath !== null) {
      if (currentSourceId !== null) {
        yield* sql`
          UPDATE context_hub_skills_index
          SET source_entry_id = NULL, expires_at = NULL
          WHERE id = ${rowId}
        `;
      }
      continue;
    }
    let nextSourceId: number | null = null;
    let nextExpires: string | null = null;
    if (currentSourceId !== null) {
      const bound = entriesById.get(currentSourceId);
      if (bound !== undefined && matchesEntry(bound)) {
        const boundLive = bound.expires_at === null || bound.expires_at > now;
        if (boundLive) {
          nextSourceId = bound.id;
          nextExpires = bound.expires_at;
        } else {
          const liveMatch = findLiveMatch();
          if (liveMatch !== undefined) {
            nextSourceId = liveMatch.id;
            nextExpires = liveMatch.expires_at;
          } else {
            nextSourceId = bound.id;
            nextExpires = bound.expires_at;
          }
        }
      }
    }
    if (nextSourceId === null) {
      const match = findLiveMatch();
      if (match !== undefined) {
        nextSourceId = match.id;
        nextExpires = match.expires_at;
      }
    }
    if (nextSourceId !== currentSourceId || nextExpires !== currentExpires) {
      yield* sql`
        UPDATE context_hub_skills_index
        SET source_entry_id = ${nextSourceId}, expires_at = ${nextExpires}
        WHERE id = ${rowId}
      `;
    }
  }
});
