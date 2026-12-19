// 职责：为 R1 的 F019 skill 索引表补充 TTL 与来源条目列、部分索引，并回填/清理既有行。
// 边界：只升级 context_hub_skills_index；不修改 F001–F019 的建表定义，重复执行保持幂等。
// 不变量：仅 source_path 为空的 session skill 行按精确 skill_name 绑定到 live entry；悬空或错配引用被清空。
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

const candidateKey = (roomId: string, owner: string, name: string): string =>
  `${roomId}\0${owner}\0${name}`;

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
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_context_hub_skills_expires
    ON context_hub_skills_index (expires_at)
    WHERE expires_at IS NOT NULL
  `;

  const nowRows = yield* sql<{ readonly now: string }>`
    SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now
  `;
  const now = String(nowRows[0]?.now ?? "");
  const entries = yield* sql<EntryRow>`
    SELECT id, room_id, owner, scope, key, summary, content, expires_at, updated_at
    FROM context_hub_entries
    WHERE scope LIKE 'skill:session:%'
    ORDER BY updated_at DESC, id DESC
  `;
  const entriesById = new Map<number, EntryRow>();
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
    if (row.expires_at !== null && row.expires_at <= now) continue;
    const name = sessionSkillMetadata(row.content, row.key, row.summary).name;
    const key = candidateKey(row.room_id, row.owner, name);
    const candidates = liveCandidates.get(key) ?? [];
    candidates.push(row);
    liveCandidates.set(key, candidates);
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
    const matchesEntry = (entry: EntryRow): boolean =>
      entry.room_id === String(row.room_id) &&
      entry.owner === String(row.owner_instance_id) &&
      entry.content === String(row.content) &&
      sessionSkillMetadata(entry.content, entry.key, entry.summary).name === String(row.skill_name);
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
        nextSourceId = bound.id;
        nextExpires = bound.expires_at;
      }
    }
    if (nextSourceId === null) {
      const match = liveCandidates
        .get(
          candidateKey(String(row.room_id), String(row.owner_instance_id), String(row.skill_name)),
        )
        ?.find(matchesEntry);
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
