// 职责：将房间与成员原子切换到 F017 模型（0/1/N 目录、隔离 RoomMemberInstance、独立 room_human_utterances、收紧后的时间线触发器），并一次性闭环全部 6 类历史迁移陷阱。
// 边界：只操作分支房间/bot 表与 room_timeline_message_updated 触发器，保留上游表与 F013–F016 资产（scheduled_tasks.room_id、heartbeat_json、room_posts、bot_templates）；旧表改名为 _legacy_* 供只读回溯。
// 不变量：重复执行幂等；迁移后 PRAGMA foreign_key_check 必为空；墓碑或解绑线程的迟到 message.updated 绝不写入 room_timeline_messages；历史 author_json 不可被覆盖。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto sha256 for deterministic legacy instance IDs and content digests.
import * as NodeCrypto from "node:crypto";
import {
  ModelSelection,
  ProviderInstanceId,
  RuntimeMode,
  canonicalJsonDigest,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);
const decodeRuntimeMode = Schema.decodeUnknownOption(RuntimeMode);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const DEFAULT_LEGACY_MODEL: ModelSelection = {
  instanceId: ProviderInstanceId.make("n9"),
  model: "deepseek-chat",
};

const DEFAULT_CAPABILITIES_JSON = JSON.stringify([
  "room.read_timeline",
  "room.ask",
  "room.tell",
  "room.pin.write",
  "room.note.write",
]);

const sanitizeLegacyId = (value: string): string => {
  const cleaned = value.trim().replace(/\s+/gu, "_");
  return cleaned.length > 0 ? cleaned : "unknown";
};

const deterministicInstanceId = (roomId: string, memberId: string): string => {
  const digest = NodeCrypto.createHash("sha256")
    .update(`${roomId}\0${memberId}`)
    .digest("hex")
    .slice(0, 16);
  return `rmi:legacy-${digest}`;
};

const parseLegacyModelSelection = (raw: string): ModelSelection => {
  const parsed = decodeUnknownJson(raw);
  if (Option.isNone(parsed)) return DEFAULT_LEGACY_MODEL;
  const decoded = decodeModelSelection(parsed.value);
  return Option.isSome(decoded) ? decoded.value : DEFAULT_LEGACY_MODEL;
};

const parseLegacyRuntimeMode = (raw: string): RuntimeMode => {
  const decoded = decodeRuntimeMode(raw.trim());
  return Option.isSome(decoded) ? decoded.value : "approval-required";
};

const parseJsonObject = (raw: string | null | undefined): Record<string, unknown> => {
  if (!raw) return {};
  const parsed = decodeUnknownJson(raw);
  if (
    Option.isSome(parsed) &&
    typeof parsed.value === "object" &&
    parsed.value !== null &&
    !Array.isArray(parsed.value)
  ) {
    return parsed.value as Record<string, unknown>;
  }
  return {};
};

const parseJsonArray = (raw: string | null | undefined): Array<unknown> => {
  if (!raw) return [];
  const parsed = decodeUnknownJson(raw);
  return Option.isSome(parsed) && Array.isArray(parsed.value) ? [...parsed.value] : [];
};

interface LegacyRoomRow {
  readonly room_id: string;
  readonly name: string;
  readonly project_id: string;
  readonly host_thread_id: string;
  readonly reply_policy: string;
  readonly handoff_limit: number;
  readonly epoch: number;
  readonly paused: number;
  readonly folders_json: string | null;
  readonly archived_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface LegacyMemberRow {
  readonly room_id: string;
  readonly member_id: string;
  readonly kind: string;
  readonly bot_id: string | null;
  readonly thread_id: string;
  readonly name: string;
  readonly joined_at: string;
  readonly heartbeat_json: string | null;
}

interface LegacyBotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly persona: string;
  readonly default_model_json: string;
  readonly runtime_mode_limit: string;
  readonly admin: number | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface LegacyMemberThreadRow {
  readonly room_id: string;
  readonly member_id: string;
  readonly project_id: string;
  readonly thread_id: string;
  readonly created_at: string;
}

interface LegacyBotNoteRow {
  readonly note_id: string;
  readonly bot_id: string;
  readonly text: string;
  readonly source: string;
  readonly created_at: string;
}

interface LegacySessionRow {
  readonly room_id: string;
  readonly member_id: string;
  readonly wakes_since_rotation: number;
  readonly delivered_bytes_since_rotation: number;
  readonly rotation_count: number;
  readonly last_rotation_at: string | null;
  readonly updated_at: string;
}

interface RouteStateRow {
  readonly room_id: string;
  readonly watermarks_json: string;
  readonly pending_json: string;
  readonly open_asks_json: string;
  readonly open_tells_json: string | null;
  readonly human_utterances_json: string;
}

const tableExists = (sql: SqlClient.SqlClient, name: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${name}
  `.pipe(Effect.map((rows) => rows.length > 0));

const triggerExists = (sql: SqlClient.SqlClient, name: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = ${name}
  `.pipe(Effect.map((rows) => rows.length > 0));

const columnExists = (sql: SqlClient.SqlClient, table: string, column: string) =>
  sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info(${table}) WHERE name = ${column}
  `.pipe(Effect.map((rows) => rows.length > 0));

const ensureUniqueTemplateName = Effect.fn("F017.ensureUniqueTemplateName")(function* (
  sql: SqlClient.SqlClient,
  baseName: string,
  safeBotId: string,
  excludeTemplateId?: string,
) {
  const hasCollision = (nameKey: string) =>
    excludeTemplateId === undefined
      ? sql<{ readonly template_id: string }>`
          SELECT template_id
          FROM bot_templates
          WHERE name_key = ${nameKey} AND status <> 'deleted'
          LIMIT 1
        `.pipe(Effect.map((rows) => rows.length > 0))
      : sql<{ readonly template_id: string }>`
          SELECT template_id
          FROM bot_templates
          WHERE name_key = ${nameKey}
            AND status <> 'deleted'
            AND template_id <> ${excludeTemplateId}
          LIMIT 1
        `.pipe(Effect.map((rows) => rows.length > 0));

  let resolvedName = baseName;
  let resolvedNameKey = resolvedName.toLowerCase();
  if (!(yield* hasCollision(resolvedNameKey))) {
    return { resolvedName, resolvedNameKey };
  }
  resolvedName = `${baseName} (${safeBotId})`;
  resolvedNameKey = resolvedName.toLowerCase();
  let suffix = 2;
  while (true) {
    if (!(yield* hasCollision(resolvedNameKey))) {
      return { resolvedName, resolvedNameKey };
    }
    resolvedName = `${baseName} (${safeBotId}) #${suffix}`;
    resolvedNameKey = resolvedName.toLowerCase();
    suffix += 1;
  }
});

const createTimelineTrigger = (sql: SqlClient.SqlClient) => sql`
  CREATE TRIGGER room_timeline_message_updated
  AFTER INSERT ON orchestration_events
  WHEN NEW.application_event_version = 2
    AND NEW.event_type = 'message.updated'
    AND json_valid(NEW.payload_json)
    AND (
      EXISTS (
        SELECT 1
        FROM room_instance_threads rit
        JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
        WHERE rit.thread_id = NEW.stream_id
          AND rit.binding_status = 'active'
          AND rmi.status <> 'removed'
      )
      OR EXISTS (
        SELECT 1 FROM rooms r WHERE r.host_thread_id = NEW.stream_id
      )
    )
  BEGIN
    INSERT OR IGNORE INTO room_timeline_run_owners (thread_id, run_id, room_id, created_at)
    SELECT NEW.stream_id, json_extract(NEW.payload_json, '$.runId'), marker.room_id, NEW.occurred_at
    FROM (
      SELECT json_extract(record.value, '$.payload.roomId') AS room_id
      FROM json_each(NEW.payload_json, '$.context.records') AS record
      WHERE json_extract(record.value, '$.kind') = 'n9-room'
      LIMIT 1
    ) AS marker
    WHERE marker.room_id IS NOT NULL
      AND json_extract(NEW.payload_json, '$.runId') IS NOT NULL
      AND json_extract(NEW.payload_json, '$.role') <> 'assistant'
      AND (
        EXISTS (
          SELECT 1
          FROM room_instance_threads rit
          JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
          WHERE rit.room_id = marker.room_id
            AND rit.thread_id = NEW.stream_id
            AND rit.binding_status = 'active'
            AND rmi.status <> 'removed'
        )
        OR EXISTS (
          SELECT 1 FROM rooms r
          WHERE r.room_id = marker.room_id AND r.host_thread_id = NEW.stream_id
        )
      );

    INSERT INTO room_timeline_messages (
      room_id, message_id, thread_id, run_id, role, source_message_id, instance_id, author_json, event_sequence, created_at
    )
    SELECT
      COALESCE(owner.room_id, marker.room_id),
      json_extract(NEW.payload_json, '$.id'),
      NEW.stream_id,
      json_extract(NEW.payload_json, '$.runId'),
      json_extract(NEW.payload_json, '$.role'),
      CASE
        WHEN json_extract(NEW.payload_json, '$.role') = 'assistant' THEN NULL
        ELSE marker.source_message_id
      END,
      active_binding.instance_id,
      CASE
        WHEN json_extract(NEW.payload_json, '$.role') <> 'assistant' AND marker.author_json IS NOT NULL
          THEN marker.author_json
        WHEN active_binding.instance_id IS NOT NULL
          THEN json_object(
            'kind', 'bot',
            'instanceId', active_binding.instance_id,
            'templateId', active_binding.template_id,
            'name', active_binding.display_name
          )
        ELSE json_object(
          'kind', 'human',
          'name', COALESCE(host_room.human_name, 'User')
        )
      END,
      NEW.sequence,
      COALESCE(json_extract(NEW.payload_json, '$.createdAt'), NEW.occurred_at)
    FROM (SELECT 1) AS seed
    LEFT JOIN (
      SELECT
        json_extract(record.value, '$.payload.roomId') AS room_id,
        json_extract(record.value, '$.payload.sourceMessageId') AS source_message_id,
        json_extract(record.value, '$.payload.author') AS author_json
      FROM json_each(NEW.payload_json, '$.context.records') AS record
      WHERE json_extract(record.value, '$.kind') = 'n9-room'
      LIMIT 1
    ) AS marker ON 1 = 1
    LEFT JOIN room_timeline_run_owners owner
      ON owner.thread_id = NEW.stream_id
      AND owner.run_id = json_extract(NEW.payload_json, '$.runId')
    LEFT JOIN (
      SELECT rit.room_id, rit.instance_id, rmi.template_id, rmi.display_name
      FROM room_instance_threads rit
      JOIN room_member_instances rmi ON rmi.instance_id = rit.instance_id
      WHERE rit.thread_id = NEW.stream_id
        AND rit.binding_status = 'active'
        AND rmi.status <> 'removed'
      LIMIT 1
    ) AS active_binding
      ON active_binding.room_id = COALESCE(owner.room_id, marker.room_id)
    LEFT JOIN rooms host_room
      ON host_room.room_id = COALESCE(owner.room_id, marker.room_id)
      AND host_room.host_thread_id = NEW.stream_id
    WHERE json_extract(NEW.payload_json, '$.id') IS NOT NULL
      AND (
        json_extract(NEW.payload_json, '$.role') <> 'assistant'
        OR owner.room_id IS NOT NULL
      )
      AND COALESCE(owner.room_id, marker.room_id) IS NOT NULL
      AND (active_binding.instance_id IS NOT NULL OR host_room.room_id IS NOT NULL)
    ON CONFLICT(room_id, message_id) DO UPDATE SET
      event_sequence = MIN(room_timeline_messages.event_sequence, excluded.event_sequence),
      run_id = COALESCE(excluded.run_id, room_timeline_messages.run_id),
      role = excluded.role,
      source_message_id = COALESCE(excluded.source_message_id, room_timeline_messages.source_message_id),
      instance_id = COALESCE(room_timeline_messages.instance_id, excluded.instance_id),
      author_json = COALESCE(room_timeline_messages.author_json, excluded.author_json),
      created_at = excluded.created_at;
  END
`;

const verifyForeignKeys = Effect.fn("F017.verifyForeignKeys")(function* (sql: SqlClient.SqlClient) {
  const fkViolations = yield* sql<{
    readonly table: string;
    readonly rowid: number;
    readonly parent: string;
    readonly fkid: number;
  }>`PRAGMA foreign_key_check`;
  if (fkViolations.length > 0) {
    return yield* Effect.die(
      new Error(
        `F017 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${encodeUnknownJson(fkViolations.slice(0, 5))}`,
      ),
    );
  }
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Idempotency check: if F017 tables already exist and rooms no longer carries legacy project_id,
  // verify trigger presence and foreign-key integrity before exiting cleanly.
  const hasInstancesTable = yield* tableExists(sql, "room_member_instances");
  const roomsHasLegacyProjectId = (yield* tableExists(sql, "rooms"))
    ? yield* columnExists(sql, "rooms", "project_id")
    : false;
  if (hasInstancesTable && !roomsHasLegacyProjectId) {
    if (!(yield* triggerExists(sql, "room_timeline_message_updated"))) {
      yield* createTimelineTrigger(sql);
    }
    yield* verifyForeignKeys(sql);
    return;
  }

  // 1. Drop legacy timeline trigger before renaming tables.
  yield* sql`DROP TRIGGER IF EXISTS room_timeline_message_updated`;

  // 2. Rename legacy tables to _legacy_* FIRST so new FKs point to the canonical new tables.
  for (const [oldName, legacyName] of [
    ["rooms", "_legacy_rooms"],
    ["room_members", "_legacy_room_members"],
    ["room_member_threads", "_legacy_room_member_threads"],
    ["room_member_sessions", "_legacy_room_member_sessions"],
    ["bots", "_legacy_bots"],
    ["bot_notes", "_legacy_bot_notes"],
  ] as const) {
    const hasOld = yield* tableExists(sql, oldName);
    const hasLegacy = yield* tableExists(sql, legacyName);
    if (hasOld && !hasLegacy) {
      yield* sql`ALTER TABLE ${sql(oldName)} RENAME TO ${sql(legacyName)}`;
    }
  }

  // Drop old indexes that may conflict with new index names.
  yield* sql`DROP INDEX IF EXISTS idx_rooms_project`;
  yield* sql`DROP INDEX IF EXISTS idx_room_members_thread`;
  yield* sql`DROP INDEX IF EXISTS idx_room_member_threads_thread`;
  yield* sql`DROP INDEX IF EXISTS idx_bot_notes_bot`;

  // 3. Create canonical F017 tables.
  yield* sql`
    CREATE TABLE IF NOT EXISTS rooms (
      room_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host_thread_id TEXT,
      human_name TEXT NOT NULL DEFAULT 'User',
      reply_policy TEXT NOT NULL CHECK (reply_policy IN ('mentions', 'all')),
      handoff_limit INTEGER NOT NULL CHECK (handoff_limit >= 0),
      runtime_mode_ceiling TEXT NOT NULL DEFAULT 'approval-required'
        CHECK (runtime_mode_ceiling IN ('approval-required', 'auto-accept-edits', 'auto', 'full-access')),
      orchestration_json TEXT NOT NULL,
      epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
      route_generation INTEGER NOT NULL DEFAULT 0 CHECK (route_generation >= 0),
      metadata_version INTEGER NOT NULL DEFAULT 0 CHECK (metadata_version >= 0),
      paused INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_host_thread
    ON rooms (host_thread_id)
    WHERE host_thread_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_rooms_updated
    ON rooms (archived_at, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_folders (
      room_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      access TEXT NOT NULL DEFAULT 'read-write' CHECK (access IN ('read-only', 'read-write')),
      mounted_at TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
      PRIMARY KEY (room_id, project_id),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_folders_project
    ON room_folders (project_id, room_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_member_instances (
      instance_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      legacy_member_id TEXT,
      template_id TEXT NOT NULL,
      pinned_version INTEGER NOT NULL DEFAULT 1 CHECK (pinned_version >= 1),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
      display_name TEXT NOT NULL,
      baseline_json TEXT NOT NULL,
      overrides_json TEXT NOT NULL DEFAULT '{}',
      folder_access_json TEXT NOT NULL DEFAULT '{"kind":"all_mounted"}',
      capabilities_json TEXT NOT NULL DEFAULT '["room.read_timeline","room.ask","room.tell","room.pin.write","room.note.write"]',
      current_thread_id TEXT,
      heartbeat_json TEXT,
      joined_at TEXT NOT NULL,
      removed_at TEXT,
      removed_at_sequence INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      FOREIGN KEY (template_id) REFERENCES bot_templates(template_id),
      FOREIGN KEY (template_id, pinned_version) REFERENCES bot_template_versions(template_id, version)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_member_instances_room_status
    ON room_member_instances (room_id, status, joined_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_member_instances_template
    ON room_member_instances (template_id)
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_room_member_instances_active_name
    ON room_member_instances (room_id, lower(display_name))
    WHERE status <> 'removed'
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_deleted_tombstoned_threads (
      thread_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_instance_threads (
      room_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      binding_kind TEXT NOT NULL CHECK (binding_kind IN ('mounted', 'scratch')),
      binding_status TEXT NOT NULL CHECK (binding_status IN ('active', 'detached')),
      thread_id TEXT NOT NULL UNIQUE,
      scratch_dir TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, instance_id, project_id),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      FOREIGN KEY (instance_id) REFERENCES room_member_instances(instance_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_instance_threads_room_status
    ON room_instance_threads (room_id, binding_status, thread_id)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_instance_notes (
      note_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      text TEXT NOT NULL CHECK (length(trim(text)) > 0),
      source TEXT NOT NULL CHECK (source IN ('person', 'bot', 'seed')),
      created_at TEXT NOT NULL,
      UNIQUE (room_id, instance_id, text),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      FOREIGN KEY (instance_id) REFERENCES room_member_instances(instance_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_instance_notes_room_instance
    ON room_instance_notes (room_id, instance_id, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_instance_sessions (
      room_id TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      wakes_since_rotation INTEGER NOT NULL DEFAULT 0 CHECK (wakes_since_rotation >= 0),
      delivered_bytes_since_rotation INTEGER NOT NULL DEFAULT 0 CHECK (delivered_bytes_since_rotation >= 0),
      rotation_count INTEGER NOT NULL DEFAULT 0 CHECK (rotation_count >= 0),
      pending_fresh_context INTEGER NOT NULL DEFAULT 0 CHECK (pending_fresh_context IN (0, 1)),
      last_rotation_at TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (room_id, instance_id, thread_id),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
      FOREIGN KEY (instance_id) REFERENCES room_member_instances(instance_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_human_utterances (
      room_id TEXT NOT NULL,
      utterance_number INTEGER NOT NULL CHECK (utterance_number >= 1),
      message_id TEXT NOT NULL UNIQUE,
      author_name TEXT NOT NULL,
      text TEXT NOT NULL,
      event_sequence INTEGER NOT NULL CHECK (event_sequence >= 0),
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, utterance_number),
      FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_room_human_utterances_room_seq
    ON room_human_utterances (room_id, event_sequence, utterance_number)
  `;

  // 4. Incremental columns on preserved tables (room_timeline_messages, room_route_state, room_pins, room_posts).
  if (yield* tableExists(sql, "room_timeline_messages")) {
    if (!(yield* columnExists(sql, "room_timeline_messages", "instance_id"))) {
      yield* sql`ALTER TABLE room_timeline_messages ADD COLUMN instance_id TEXT`;
    }
    if (!(yield* columnExists(sql, "room_timeline_messages", "author_json"))) {
      yield* sql`ALTER TABLE room_timeline_messages ADD COLUMN author_json TEXT`;
    }
  }
  if (yield* tableExists(sql, "room_route_state")) {
    if (!(yield* columnExists(sql, "room_route_state", "route_state_version"))) {
      yield* sql`
        ALTER TABLE room_route_state
        ADD COLUMN route_state_version INTEGER NOT NULL DEFAULT 2
      `;
    }
  }
  if (yield* tableExists(sql, "room_pins")) {
    if (!(yield* columnExists(sql, "room_pins", "author_json"))) {
      yield* sql`ALTER TABLE room_pins ADD COLUMN author_json TEXT`;
    }
  }
  if (yield* tableExists(sql, "room_posts")) {
    if (!(yield* columnExists(sql, "room_posts", "instance_id"))) {
      yield* sql`ALTER TABLE room_posts ADD COLUMN instance_id TEXT`;
    }
  }

  // 5. Backfill from _legacy_* tables (closing all 6 documented migration traps).
  const hasLegacyBots = yield* tableExists(sql, "_legacy_bots");
  const hasLegacyRooms = yield* tableExists(sql, "_legacy_rooms");
  const hasLegacyMembers = yield* tableExists(sql, "_legacy_room_members");
  const hasLegacyMemberThreads = yield* tableExists(sql, "_legacy_room_member_threads");
  const hasLegacyBotNotes = yield* tableExists(sql, "_legacy_bot_notes");
  const hasLegacySessions = yield* tableExists(sql, "_legacy_room_member_sessions");

  // Map legacy bot_id -> template_id + headVersion + spec_json.
  const botIdToTemplate = new Map<
    string,
    {
      readonly templateId: string;
      readonly headVersion: number;
      readonly specJson: string;
      readonly name: string;
    }
  >();

  // Trap 1a: Catch-up mirror any _legacy_bots rows created OR edited after F016.
  if (hasLegacyBots) {
    const legacyBots = yield* sql<LegacyBotRow>`
      SELECT
        bot_id,
        name,
        name_key,
        persona,
        default_model_json,
        runtime_mode_limit,
        admin,
        created_at,
        updated_at
      FROM _legacy_bots
      ORDER BY created_at ASC, bot_id ASC
    `;
    for (const row of legacyBots) {
      const safeBotId = sanitizeLegacyId(row.bot_id);
      const templateId = `tpl:legacy:${safeBotId}`;
      const legacySpec = {
        persona: row.persona,
        defaultModel: parseLegacyModelSelection(row.default_model_json),
        runtimeModeLimit: parseLegacyRuntimeMode(row.runtime_mode_limit),
        allowMcp: true,
        skills: [],
        seedNotes: [],
      };
      const legacySpecJson = encodeUnknownJson(legacySpec);
      const legacyContentHash = canonicalJsonDigest(legacySpec);

      const existing = yield* sql<{
        readonly head_version: number;
        readonly spec_json: string;
        readonly content_hash: string;
        readonly name: string;
        readonly updated_at: string;
      }>`
        SELECT t.head_version, v.spec_json, v.content_hash, t.name, t.updated_at
        FROM bot_templates t
        JOIN bot_template_versions v
          ON v.template_id = t.template_id AND v.version = t.head_version
        WHERE t.template_id = ${templateId}
        LIMIT 1
      `;
      if (existing.length > 0 && existing[0] !== undefined) {
        const cur = existing[0];
        const trimmedLegacyName = row.name.trim().length > 0 ? row.name.trim() : cur.name;
        const specChanged = legacyContentHash !== cur.content_hash;
        const nameChanged = row.name !== cur.name && trimmedLegacyName !== cur.name;
        if ((specChanged || nameChanged) && row.updated_at >= cur.updated_at) {
          let nextName = cur.name;
          let nextNameKey = cur.name.toLowerCase();
          if (nameChanged) {
            const unique = yield* ensureUniqueTemplateName(
              sql,
              trimmedLegacyName,
              safeBotId,
              templateId,
            );
            nextName = unique.resolvedName;
            nextNameKey = unique.resolvedNameKey;
          }
          let nextVersion = cur.head_version;
          let nextSpecJson = cur.spec_json;
          if (specChanged) {
            nextVersion = cur.head_version + 1;
            nextSpecJson = legacySpecJson;
            yield* sql`
              INSERT INTO bot_template_versions (
                template_id, version, spec_json, content_hash, change_note, created_at
              )
              VALUES (
                ${templateId}, ${nextVersion}, ${legacySpecJson}, ${legacyContentHash},
                'Catch-up edit migrated from legacy bot in F017', ${row.updated_at}
              )
            `;
          }
          yield* sql`
            UPDATE bot_templates
            SET
              head_version = ${nextVersion},
              name = ${nextName},
              name_key = ${nextNameKey},
              updated_at = ${row.updated_at}
            WHERE template_id = ${templateId}
          `;
          botIdToTemplate.set(row.bot_id, {
            templateId,
            headVersion: nextVersion,
            specJson: nextSpecJson,
            name: nextName,
          });
        } else {
          botIdToTemplate.set(row.bot_id, {
            templateId,
            headVersion: cur.head_version,
            specJson: cur.spec_json,
            name: cur.name,
          });
        }
        continue;
      }

      const baseName = row.name.trim().length > 0 ? row.name.trim() : safeBotId;
      const { resolvedName, resolvedNameKey } = yield* ensureUniqueTemplateName(
        sql,
        baseName,
        safeBotId,
      );
      const sourceJson = encodeUnknownJson({
        kind: "legacy_bot",
        legacyBotId: row.bot_id.trim().length > 0 ? row.bot_id.trim() : safeBotId,
      });

      yield* sql`
        INSERT INTO bot_templates (
          template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
        )
        VALUES (
          ${templateId}, ${resolvedName}, ${resolvedNameKey}, 'active', 1, ${sourceJson},
          ${row.created_at}, ${row.updated_at}, NULL
        )
      `;
      yield* sql`
        INSERT INTO bot_template_versions (
          template_id, version, spec_json, content_hash, change_note, created_at
        )
        VALUES (
          ${templateId}, 1, ${legacySpecJson}, ${legacyContentHash}, 'Catch-up migrated from legacy bot in F017', ${row.created_at}
        )
      `;
      botIdToTemplate.set(row.bot_id, {
        templateId,
        headVersion: 1,
        specJson: legacySpecJson,
        name: resolvedName,
      });
    }
  }

  // Load legacy members so we know human names and bot memberships.
  const legacyMembers: ReadonlyArray<LegacyMemberRow> = hasLegacyMembers
    ? yield* sql<LegacyMemberRow>`
        SELECT
          room_id, member_id, kind, bot_id, thread_id, name, joined_at, heartbeat_json
        FROM _legacy_room_members
        ORDER BY joined_at ASC, room_id ASC, member_id ASC
      `
    : [];

  const humanNameByRoom = new Map<string, string>();
  const humanMemberIdByRoom = new Map<string, string>();
  for (const member of legacyMembers) {
    if (member.kind === "human" && !humanNameByRoom.has(member.room_id)) {
      humanNameByRoom.set(member.room_id, member.name.trim() || "User");
      humanMemberIdByRoom.set(member.room_id, member.member_id);
    }
  }

  // Trap 2 & Trap 3: Dedupe duplicate host_thread_id (newest room wins) & dedupe room_folders.
  const roomMountedFolders = new Map<string, Set<string>>();
  const roomNameById = new Map<string, string>();
  const validRoomIds = new Set<string>();
  const claimedHostThreads = new Set<string>();
  if (hasLegacyRooms) {
    const legacyRooms = yield* sql<LegacyRoomRow>`
      SELECT
        room_id, name, project_id, host_thread_id, reply_policy, handoff_limit,
        epoch, paused, folders_json, archived_at, created_at, updated_at
      FROM _legacy_rooms
      ORDER BY updated_at DESC, room_id ASC
    `;
    for (const room of legacyRooms) {
      validRoomIds.add(room.room_id);
      roomNameById.set(room.room_id, room.name);
      const rawHost = room.host_thread_id?.trim() ?? "";
      let hostThreadId: string | null = null;
      if (rawHost.length > 0 && !claimedHostThreads.has(rawHost)) {
        claimedHostThreads.add(rawHost);
        hostThreadId = rawHost;
      }
      const humanName = humanNameByRoom.get(room.room_id) ?? "User";
      const replyPolicy = room.reply_policy === "all" ? "all" : "mentions";
      const orchestrationJson = encodeUnknownJson({
        mode: "router",
        replyPolicy,
        handoffLimit: room.handoff_limit,
      });

      yield* sql`
        INSERT INTO rooms (
          room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
          runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
          paused, archived_at, created_at, updated_at
        )
        VALUES (
          ${room.room_id}, ${room.name}, ${hostThreadId}, ${humanName}, ${replyPolicy},
          ${room.handoff_limit}, 'approval-required', ${orchestrationJson}, ${room.epoch},
          0, 0, ${room.paused}, ${room.archived_at}, ${room.created_at}, ${room.updated_at}
        )
      `;

      // Trap 3: Home project_id at sort_order 0, then distinct folders_json entries excluding project_id.
      const folderSet = new Set<string>();
      const orderedFolders: Array<string> = [];
      if (room.project_id && room.project_id.trim().length > 0) {
        folderSet.add(room.project_id);
        orderedFolders.push(room.project_id);
      }
      for (const entry of parseJsonArray(room.folders_json)) {
        if (typeof entry === "string" && entry.trim().length > 0 && !folderSet.has(entry)) {
          folderSet.add(entry);
          orderedFolders.push(entry);
        }
      }
      roomMountedFolders.set(room.room_id, folderSet);

      for (let idx = 0; idx < orderedFolders.length; idx += 1) {
        const projectId = orderedFolders[idx]!;
        yield* sql`
          INSERT OR IGNORE INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
          VALUES (${room.room_id}, ${projectId}, 'read-write', ${room.created_at}, ${idx})
        `;
      }
    }
  }

  // Trap 1b: Synthesize deleted placeholder templates for orphan bot_ids, then insert room_member_instances.
  interface MigratedInstanceInfo {
    readonly roomId: string;
    readonly legacyMemberId: string;
    readonly instanceId: string;
    readonly templateId: string;
    readonly botId: string | null;
    readonly displayName: string;
    readonly legacyThreadId: string;
    readonly joinedAt: string;
  }
  const instanceByRoomAndMember = new Map<string, MigratedInstanceInfo>();
  const instancesByBotId = new Map<string, Array<MigratedInstanceInfo>>();

  for (const member of legacyMembers) {
    if (member.kind !== "bot" || !validRoomIds.has(member.room_id)) continue;
    const rawBotId = member.bot_id?.trim() || member.member_id;
    let templateInfo = botIdToTemplate.get(rawBotId);
    if (templateInfo === undefined) {
      const safeBotId = sanitizeLegacyId(rawBotId);
      const templateId = `tpl:legacy:${safeBotId}`;
      const existing = yield* sql<{
        readonly head_version: number;
        readonly spec_json: string;
        readonly name: string;
      }>`
        SELECT t.head_version, v.spec_json, t.name
        FROM bot_templates t
        JOIN bot_template_versions v
          ON v.template_id = t.template_id AND v.version = t.head_version
        WHERE t.template_id = ${templateId}
        LIMIT 1
      `;
      if (existing.length > 0 && existing[0] !== undefined) {
        templateInfo = {
          templateId,
          headVersion: existing[0].head_version,
          specJson: existing[0].spec_json,
          name: existing[0].name,
        };
      } else {
        const placeholderName = member.name.trim() || safeBotId;
        const spec = {
          persona: "",
          defaultModel: DEFAULT_LEGACY_MODEL,
          runtimeModeLimit: "approval-required" as const,
          allowMcp: true,
          skills: [],
          seedNotes: [],
        };
        const specJson = encodeUnknownJson(spec);
        const contentHash = canonicalJsonDigest(spec);
        const sourceJson = encodeUnknownJson({
          kind: "legacy_bot",
          legacyBotId: rawBotId,
        });
        // Deleted placeholder template does not collide with active name_key index.
        yield* sql`
          INSERT INTO bot_templates (
            template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
          )
          VALUES (
            ${templateId}, ${placeholderName}, ${placeholderName.toLowerCase()}, 'deleted', 1,
            ${sourceJson}, ${member.joined_at}, ${member.joined_at}, ${member.joined_at}
          )
        `;
        yield* sql`
          INSERT INTO bot_template_versions (
            template_id, version, spec_json, content_hash, change_note, created_at
          )
          VALUES (
            ${templateId}, 1, ${specJson}, ${contentHash}, 'Synthesized deleted placeholder for orphaned legacy bot_id', ${member.joined_at}
          )
        `;
        templateInfo = { templateId, headVersion: 1, specJson, name: placeholderName };
      }
      botIdToTemplate.set(rawBotId, templateInfo);
    }

    const instanceId = deterministicInstanceId(member.room_id, member.member_id);
    const baseDisplayName = member.name.trim() || templateInfo.name;
    let displayName = baseDisplayName;
    const existingNames = yield* sql<{ readonly display_name: string }>`
      SELECT display_name FROM room_member_instances
      WHERE room_id = ${member.room_id} AND status <> 'removed'
    `;
    const takenLower = new Set(existingNames.map((n) => n.display_name.toLowerCase()));
    if (takenLower.has(displayName.toLowerCase())) {
      let suffix = 2;
      while (takenLower.has(`${baseDisplayName} ${suffix}`.toLowerCase())) {
        suffix += 1;
      }
      displayName = `${baseDisplayName} ${suffix}`;
    }
    yield* sql`
      INSERT INTO room_member_instances (
        instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
        display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
        current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
        created_at, updated_at
      )
      VALUES (
        ${instanceId}, ${member.room_id}, ${member.member_id}, ${templateInfo.templateId},
        ${templateInfo.headVersion}, 'active',
        ${displayName}, ${templateInfo.specJson}, '{}', '{"kind":"all_mounted"}', ${DEFAULT_CAPABILITIES_JSON},
        NULL, ${member.heartbeat_json}, ${member.joined_at}, NULL, NULL,
        ${member.joined_at}, ${member.joined_at}
      )
    `;

    const info: MigratedInstanceInfo = {
      roomId: member.room_id,
      legacyMemberId: member.member_id,
      instanceId,
      templateId: templateInfo.templateId,
      botId: member.bot_id,
      displayName,
      legacyThreadId: member.thread_id,
      joinedAt: member.joined_at,
    };
    instanceByRoomAndMember.set(`${member.room_id}\0${member.member_id}`, info);
    if (member.bot_id) {
      const list = instancesByBotId.get(member.bot_id) ?? [];
      list.push(info);
      instancesByBotId.set(member.bot_id, list);
    }
  }

  // Load all legacy thread bindings BEFORE displacement so we can backfill timeline authors first.
  const legacyThreads: Array<LegacyMemberThreadRow> = hasLegacyMemberThreads
    ? [
        ...(yield* sql<LegacyMemberThreadRow>`
          SELECT room_id, member_id, project_id, thread_id, created_at
          FROM _legacy_room_member_threads
          ORDER BY created_at ASC, room_id ASC, member_id ASC
        `),
      ]
    : [];

  // Ensure every bot member's primary thread_id is represented even if room_member_threads lacked it.
  const seenLegacyThreadKeys = new Set(
    legacyThreads.map((t) => `${t.room_id}\0${t.member_id}\0${t.thread_id}`),
  );
  for (const info of instanceByRoomAndMember.values()) {
    const key = `${info.roomId}\0${info.legacyMemberId}\0${info.legacyThreadId}`;
    if (!seenLegacyThreadKeys.has(key) && info.legacyThreadId.trim().length > 0) {
      const folders = roomMountedFolders.get(info.roomId);
      const fallbackProject = folders ? Array.from(folders)[0] : undefined;
      if (fallbackProject !== undefined) {
        legacyThreads.push({
          room_id: info.roomId,
          member_id: info.legacyMemberId,
          project_id: fallbackProject,
          thread_id: info.legacyThreadId,
          created_at: info.joinedAt,
        });
        seenLegacyThreadKeys.add(key);
      }
    }
  }

  // Trap 4: Pre-displacement backfill of room_timeline_messages.(instance_id, author_json)
  // BEFORE displacing shared threads or detaching out-of-room admin threads.
  const instanceByRoomAndThread = new Map<string, MigratedInstanceInfo>();
  for (const lt of legacyThreads) {
    const info = instanceByRoomAndMember.get(`${lt.room_id}\0${lt.member_id}`);
    if (info !== undefined) {
      instanceByRoomAndThread.set(`${lt.room_id}\0${lt.thread_id}`, info);
    }
  }

  if (yield* tableExists(sql, "room_timeline_messages")) {
    const timelineRows = yield* sql<{
      readonly room_id: string;
      readonly message_id: string;
      readonly thread_id: string;
      readonly role: string;
      readonly payload_json: string | null;
    }>`
      SELECT
        t.room_id,
        t.message_id,
        t.thread_id,
        t.role,
        m.payload_json
      FROM room_timeline_messages t
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.message_id = t.message_id AND m.thread_id = t.thread_id
      WHERE t.author_json IS NULL
    `;
    for (const row of timelineRows) {
      const inst = instanceByRoomAndThread.get(`${row.room_id}\0${row.thread_id}`);
      let authorJson: string | null = null;
      let instanceId: string | null = null;

      // Check marker author first for non-assistant messages.
      if (row.role !== "assistant" && row.payload_json) {
        const payload = parseJsonObject(row.payload_json);
        const context = payload["context"];
        if (typeof context === "object" && context !== null && "records" in context) {
          const records = (context as { readonly records?: unknown }).records;
          if (Array.isArray(records)) {
            for (const rec of records) {
              if (
                typeof rec === "object" &&
                rec !== null &&
                (rec as Record<string, unknown>)["kind"] === "n9-room"
              ) {
                const markerPayload = (rec as Record<string, unknown>)["payload"];
                if (
                  typeof markerPayload === "object" &&
                  markerPayload !== null &&
                  "author" in markerPayload
                ) {
                  authorJson = encodeUnknownJson(
                    (markerPayload as Record<string, unknown>)["author"],
                  );
                  break;
                }
              }
            }
          }
        }
      }

      if (inst !== undefined) {
        instanceId = inst.instanceId;
        if (authorJson === null) {
          authorJson = encodeUnknownJson({
            kind: "bot",
            instanceId: inst.instanceId,
            templateId: inst.templateId,
            name: inst.displayName,
            ...(inst.botId ? { legacyBotId: inst.botId, botId: inst.botId } : {}),
          });
        }
      } else if (authorJson === null) {
        const humanName = humanNameByRoom.get(row.room_id) ?? "User";
        authorJson = encodeUnknownJson({ kind: "human", name: humanName });
      }

      yield* sql`
        UPDATE room_timeline_messages
        SET
          instance_id = COALESCE(instance_id, ${instanceId}),
          author_json = COALESCE(author_json, ${authorJson})
        WHERE room_id = ${row.room_id} AND message_id = ${row.message_id}
      `;
    }
  }

  // Backfill room_pins.author_json and room_posts.instance_id.
  if (yield* tableExists(sql, "room_pins")) {
    const pins = yield* sql<{
      readonly pin_id: string;
      readonly room_id: string;
      readonly author_kind: string;
      readonly author_name: string;
      readonly author_bot_id: string | null;
    }>`
      SELECT pin_id, room_id, author_kind, author_name, author_bot_id
      FROM room_pins
      WHERE author_json IS NULL
    `;
    for (const pin of pins) {
      let author: unknown;
      if (pin.author_kind === "bot" && pin.author_bot_id) {
        const matchingInst = (instancesByBotId.get(pin.author_bot_id) ?? []).find(
          (i) => i.roomId === pin.room_id,
        );
        author =
          matchingInst !== undefined
            ? {
                kind: "bot",
                instanceId: matchingInst.instanceId,
                templateId: matchingInst.templateId,
                name: pin.author_name,
                legacyBotId: pin.author_bot_id,
                botId: pin.author_bot_id,
              }
            : {
                kind: "bot",
                botId: pin.author_bot_id,
                name: pin.author_name,
              };
      } else {
        author = { kind: "human", name: pin.author_name };
      }
      yield* sql`
        UPDATE room_pins
        SET author_json = ${encodeUnknownJson(author)}
        WHERE pin_id = ${pin.pin_id}
      `;
    }
  }

  if (yield* tableExists(sql, "room_posts")) {
    const posts = yield* sql<{
      readonly room_id: string;
      readonly message_id: string;
      readonly member_id: string;
    }>`
      SELECT room_id, message_id, member_id FROM room_posts WHERE instance_id IS NULL
    `;
    for (const post of posts) {
      const inst = instanceByRoomAndMember.get(`${post.room_id}\0${post.member_id}`);
      if (inst !== undefined) {
        yield* sql`
          UPDATE room_posts
          SET instance_id = ${inst.instanceId}
          WHERE room_id = ${post.room_id} AND message_id = ${post.message_id}
        `;
      }
    }
  }

  // Trap 5: Shared-thread collision & out-of-room legacy bots.admin reconciliation.
  const botThreadCandidatesByThreadId = new Map<
    string,
    Array<{ readonly row: LegacyMemberThreadRow; readonly inst: MigratedInstanceInfo }>
  >();
  for (const row of legacyThreads) {
    const inst = instanceByRoomAndMember.get(`${row.room_id}\0${row.member_id}`);
    if (inst === undefined) continue;
    const list = botThreadCandidatesByThreadId.get(row.thread_id) ?? [];
    list.push({ row, inst });
    botThreadCandidatesByThreadId.set(row.thread_id, list);
  }

  const activeThreadsByInstance = new Map<string, Array<string>>();
  const displacedRoomInstances = new Set<string>();
  const hasTimelineTable = yield* tableExists(sql, "room_timeline_messages");
  const hasRunOwnersTable = yield* tableExists(sql, "room_timeline_run_owners");

  for (const [threadId, candidates] of botThreadCandidatesByThreadId.entries()) {
    // Prevent cross-room collision where Room A's host_thread_id matches Room B's member thread_id.
    if (claimedHostThreads.has(threadId)) {
      for (const displaced of candidates) {
        displacedRoomInstances.add(`${displaced.row.room_id}\0${displaced.inst.instanceId}`);
        if (hasRunOwnersTable) {
          yield* sql`
            DELETE FROM room_timeline_run_owners
            WHERE room_id = ${displaced.row.room_id} AND thread_id = ${threadId}
          `;
        }
      }
      continue;
    }

    // Score each candidate: in-room mounted folder FIRST (so out-of-room legacy admin never steals),
    // then MAX(event_sequence) DESC, tie-break smallest room_id.
    const scored: Array<{
      readonly row: LegacyMemberThreadRow;
      readonly inst: MigratedInstanceInfo;
      readonly isInRoomFolder: boolean;
      readonly maxSeq: number;
    }> = [];
    for (const candidate of candidates) {
      let maxSeq = -1;
      if (hasTimelineTable) {
        const seqRows = yield* sql<{ readonly max_seq: number | null }>`
          SELECT MAX(event_sequence) AS max_seq
          FROM room_timeline_messages
          WHERE room_id = ${candidate.row.room_id} AND thread_id = ${threadId}
        `;
        maxSeq = seqRows[0]?.max_seq ?? -1;
      }
      const candidateFolders = roomMountedFolders.get(candidate.row.room_id);
      const isInRoomFolder = candidateFolders?.has(candidate.row.project_id) ?? false;
      scored.push({ ...candidate, isInRoomFolder, maxSeq });
    }
    scored.sort((a, b) => {
      if (a.isInRoomFolder !== b.isInRoomFolder) return a.isInRoomFolder ? -1 : 1;
      if (b.maxSeq !== a.maxSeq) return b.maxSeq - a.maxSeq;
      if (a.row.room_id !== b.row.room_id) return a.row.room_id.localeCompare(b.row.room_id);
      return a.inst.instanceId.localeCompare(b.inst.instanceId);
    });

    const winner = scored[0]!;
    const bindingStatus = winner.isInRoomFolder ? "active" : "detached";

    yield* sql`
      INSERT OR IGNORE INTO room_instance_threads (
        room_id, instance_id, project_id, binding_kind, binding_status, thread_id, scratch_dir, created_at
      )
      VALUES (
        ${winner.row.room_id},
        ${winner.inst.instanceId},
        ${winner.row.project_id},
        'mounted',
        ${bindingStatus},
        ${threadId},
        NULL,
        ${winner.row.created_at}
      )
    `;
    // Verify the row was actually inserted (not ignored due to PK conflict) before setting current_thread_id.
    const storedBinding = yield* sql<{ readonly thread_id: string }>`
      SELECT thread_id
      FROM room_instance_threads
      WHERE room_id = ${winner.row.room_id}
        AND instance_id = ${winner.inst.instanceId}
        AND project_id = ${winner.row.project_id}
      LIMIT 1
    `;
    const actuallyInserted = storedBinding[0]?.thread_id === threadId;
    if (actuallyInserted && bindingStatus === "active") {
      const threads = activeThreadsByInstance.get(winner.inst.instanceId) ?? [];
      threads.push(threadId);
      activeThreadsByInstance.set(winner.inst.instanceId, threads);
      if (winner.inst.legacyThreadId === threadId) {
        yield* sql`
          UPDATE room_member_instances
          SET current_thread_id = ${threadId}
          WHERE instance_id = ${winner.inst.instanceId}
        `;
      }
    } else if ((!actuallyInserted || bindingStatus !== "active") && hasRunOwnersTable) {
      yield* sql`
        DELETE FROM room_timeline_run_owners
        WHERE room_id = ${winner.row.room_id} AND thread_id = ${threadId}
      `;
    }

    // Displaced rooms lose ownership of this shared thread_id while keeping their timeline history.
    for (let i = 1; i < scored.length; i += 1) {
      const loser = scored[i]!;
      displacedRoomInstances.add(`${loser.row.room_id}\0${loser.inst.instanceId}`);
      if (hasRunOwnersTable) {
        yield* sql`
          DELETE FROM room_timeline_run_owners
          WHERE room_id = ${loser.row.room_id} AND thread_id = ${threadId}
        `;
      }
    }
  }

  // Ensure any instance with active threads but no current_thread_id yet picks its first active thread.
  for (const [instanceId, threads] of activeThreadsByInstance.entries()) {
    if (threads.length === 0) continue;
    yield* sql`
      UPDATE room_member_instances
      SET current_thread_id = COALESCE(current_thread_id, ${threads[0]!})
      WHERE instance_id = ${instanceId}
    `;
  }

  // Backfill room_instance_sessions per active thread of each migrated instance.
  if (hasLegacySessions) {
    const legacySessions = yield* sql<LegacySessionRow>`
      SELECT
        room_id, member_id, wakes_since_rotation, delivered_bytes_since_rotation,
        rotation_count, last_rotation_at, updated_at
      FROM _legacy_room_member_sessions
    `;
    for (const sess of legacySessions) {
      const inst = instanceByRoomAndMember.get(`${sess.room_id}\0${sess.member_id}`);
      if (inst === undefined) continue;
      const threads = activeThreadsByInstance.get(inst.instanceId) ?? [];
      for (const threadId of threads) {
        yield* sql`
          INSERT OR IGNORE INTO room_instance_sessions (
            room_id, instance_id, thread_id, wakes_since_rotation,
            delivered_bytes_since_rotation, rotation_count, pending_fresh_context,
            last_rotation_at, updated_at
          )
          VALUES (
            ${sess.room_id}, ${inst.instanceId}, ${threadId}, ${sess.wakes_since_rotation},
            ${sess.delivered_bytes_since_rotation}, ${sess.rotation_count}, 0,
            ${sess.last_rotation_at}, ${sess.updated_at}
          )
        `;
      }
    }
  }

  // Trap 6a: Deduplicate _legacy_bot_notes by (bot_id, trim(text)) and copy into room_instance_notes.
  if (hasLegacyBotNotes) {
    const legacyNotes = yield* sql<LegacyBotNoteRow>`
      SELECT note_id, bot_id, text, source, created_at
      FROM _legacy_bot_notes
      ORDER BY created_at ASC, note_id ASC
    `;
    const seenByBotAndText = new Set<string>();
    for (const note of legacyNotes) {
      const trimmed = note.text.trim();
      if (trimmed.length === 0) continue;
      const dedupeKey = `${note.bot_id}\0${trimmed}`;
      if (seenByBotAndText.has(dedupeKey)) continue;
      seenByBotAndText.add(dedupeKey);

      const instances = instancesByBotId.get(note.bot_id) ?? [];
      for (const inst of instances) {
        const instanceNoteId = `${note.note_id}:${inst.instanceId}`;
        const source = note.source === "bot" ? "bot" : "person";
        yield* sql`
          INSERT OR IGNORE INTO room_instance_notes (
            note_id, room_id, instance_id, text, source, created_at
          )
          VALUES (
            ${instanceNoteId}, ${inst.roomId}, ${inst.instanceId}, ${trimmed}, ${source}, ${note.created_at}
          )
        `;
      }
    }
  }

  // Trap 6b: Backfill room_human_utterances (both ring + pre-ring >200) and upgrade room_route_state to v2.
  if (yield* tableExists(sql, "room_route_state")) {
    const routeStates = yield* sql<RouteStateRow>`
      SELECT
        room_id, watermarks_json, pending_json, open_asks_json, open_tells_json, human_utterances_json
      FROM room_route_state
    `;
    for (const state of routeStates) {
      if (!validRoomIds.has(state.room_id)) continue;
      const mountedFolders = roomMountedFolders.get(state.room_id) ?? new Set<string>();
      const humanMemberId = humanMemberIdByRoom.get(state.room_id);

      const remapMemberId = (id: unknown): string => {
        if (typeof id !== "string") return "";
        if (humanMemberId !== undefined && id === humanMemberId) return "human:room";
        if (id === "human:room") return "human:room";
        const inst = instanceByRoomAndMember.get(`${state.room_id}\0${id}`);
        return inst !== undefined ? inst.instanceId : id;
      };

      // 1. Insert human utterances from ring buffer first.
      const seenUtteranceNumbers = new Set<number>();
      for (const item of parseJsonArray(state.human_utterances_json)) {
        if (typeof item !== "object" || item === null) continue;
        const u = item as Record<string, unknown>;
        const num = typeof u["utteranceNumber"] === "number" ? u["utteranceNumber"] : 0;
        const msgId = typeof u["messageId"] === "string" ? u["messageId"] : "";
        const authorName =
          typeof u["authorName"] === "string" && u["authorName"].trim().length > 0
            ? u["authorName"].trim()
            : (humanNameByRoom.get(state.room_id) ?? "User");
        const text = typeof u["text"] === "string" ? u["text"] : "";
        const seq = typeof u["eventSequence"] === "number" ? Math.max(0, u["eventSequence"]) : 0;
        const createdAt =
          typeof u["createdAt"] === "string" ? u["createdAt"] : "1970-01-01T00:00:00.000Z";
        if (num >= 1 && msgId.length > 0) {
          seenUtteranceNumbers.add(num);
          yield* sql`
            INSERT OR IGNORE INTO room_human_utterances (
              room_id, utterance_number, message_id, author_name, text, event_sequence, created_at
            )
            VALUES (
              ${state.room_id}, ${num}, ${msgId}, ${authorName}, ${text}, ${seq}, ${createdAt}
            )
          `;
        }
      }

      // 2. Recover any pre-ring (>200) human utterances from room_timeline_messages + projection messages.
      const hasProjectionMessages = yield* tableExists(sql, "orchestration_v2_projection_messages");
      if (hasTimelineTable && hasProjectionMessages) {
        const roomName = roomNameById.get(state.room_id) ?? "";
        const preRingRows = yield* sql<{
          readonly message_id: string;
          readonly event_sequence: number;
          readonly created_at: string;
          readonly payload_json: string;
        }>`
          SELECT
            t.message_id,
            t.event_sequence,
            t.created_at,
            m.payload_json
          FROM room_timeline_messages t
          JOIN orchestration_v2_projection_messages m
            ON m.message_id = t.message_id AND m.thread_id = t.thread_id
          WHERE t.room_id = ${state.room_id} AND t.role = 'user'
          ORDER BY t.event_sequence ASC, t.message_id ASC
        `;
        for (const row of preRingRows) {
          const payload = parseJsonObject(row.payload_json);
          const context = payload["context"];
          if (typeof context !== "object" || context === null || !("records" in context)) continue;
          const records = (context as { readonly records?: unknown }).records;
          if (!Array.isArray(records)) continue;
          for (const rec of records) {
            if (
              typeof rec !== "object" ||
              rec === null ||
              (rec as Record<string, unknown>)["kind"] !== "n9-room"
            ) {
              continue;
            }
            const marker = (rec as Record<string, unknown>)["payload"];
            if (typeof marker !== "object" || marker === null) continue;
            const m = marker as Record<string, unknown>;
            if (m["kind"] !== "human") continue;
            const num = typeof m["utteranceNumber"] === "number" ? m["utteranceNumber"] : 0;
            if (num < 1 || seenUtteranceNumbers.has(num)) continue;
            seenUtteranceNumbers.add(num);
            const authorObj =
              typeof m["author"] === "object" && m["author"] !== null
                ? (m["author"] as Record<string, unknown>)
                : undefined;
            const authorName =
              typeof authorObj?.["name"] === "string" && authorObj["name"].trim().length > 0
                ? authorObj["name"].trim()
                : (humanNameByRoom.get(state.room_id) ?? "User");
            const rawText = typeof payload["text"] === "string" ? payload["text"] : "";
            const prefix = `[Room ${roomName}] ${authorName}: `;
            const text =
              roomName.length > 0 && rawText.startsWith(prefix)
                ? rawText.slice(prefix.length)
                : rawText;
            yield* sql`
              INSERT OR IGNORE INTO room_human_utterances (
                room_id, utterance_number, message_id, author_name, text, event_sequence, created_at
              )
              VALUES (
                ${state.room_id}, ${num}, ${row.message_id}, ${authorName}, ${text},
                ${Math.max(0, row.event_sequence)}, ${row.created_at}
              )
            `;
          }
        }
      }

      // 3. Upgrade route_state watermarks, pending, open_asks, open_tells (preserving deliveryId/askId/tellId).
      const oldWatermarks = parseJsonObject(state.watermarks_json);
      const newWatermarks: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(oldWatermarks)) {
        const mapped = remapMemberId(key);
        if (mapped.length > 0) newWatermarks[mapped] = val;
      }

      const newPending = parseJsonArray(state.pending_json)
        .filter(
          (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
        )
        .flatMap((entry) => {
          const targetId = remapMemberId(entry["targetMemberId"]);
          if (displacedRoomInstances.has(`${state.room_id}\0${targetId}`)) return [];
          const projId = entry["projectId"];
          if (typeof projId === "string" && projId.length > 0 && !mountedFolders.has(projId)) {
            return [];
          }
          const senderMemberId =
            entry["senderMemberId"] !== undefined
              ? remapMemberId(entry["senderMemberId"])
              : undefined;
          return [
            {
              ...entry,
              targetMemberId: targetId,
              ...(senderMemberId !== undefined ? { senderMemberId } : {}),
            },
          ];
        });

      const newOpenAsks = parseJsonArray(state.open_asks_json)
        .filter(
          (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
        )
        .map((entry) => ({
          ...entry,
          askerMemberId: remapMemberId(entry["askerMemberId"]),
          targetMemberId: remapMemberId(entry["targetMemberId"]),
        }));

      const newOpenTells = parseJsonArray(state.open_tells_json)
        .filter(
          (entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null,
        )
        .map((entry) => ({
          ...entry,
          senderMemberId: remapMemberId(entry["senderMemberId"]),
          targetMemberId: remapMemberId(entry["targetMemberId"]),
        }));

      yield* sql`
        UPDATE room_route_state
        SET
          route_state_version = 2,
          watermarks_json = ${encodeUnknownJson(newWatermarks)},
          pending_json = ${encodeUnknownJson(newPending)},
          open_asks_json = ${encodeUnknownJson(newOpenAsks)},
          open_tells_json = ${encodeUnknownJson(newOpenTells)}
        WHERE room_id = ${state.room_id}
      `;
    }
  }

  // 6. Rebuild room_timeline_message_updated trigger:
  //    - Preserves F008/F010/F011 run-owner, source_message_id, and assistant-gating semantics.
  //    - Joins ONLY active room_instance_threads with non-removed room_member_instances (or active rooms.host_thread_id).
  //    - Locks historical author_json via COALESCE so later edits/renames never mutate snapshots.
  yield* createTimelineTrigger(sql);

  // 7. Verify foreign key integrity across the migrated schema.
  yield* verifyForeignKeys(sql);
});
