// 职责：建立房间 dispatch 域状态/投影表（bindings/attempts/evidence/inputs/facts/receipts/cursors）并扩容 room_command_receipts 的 domain 约束。
// 边界：只新增分支表与无损重建 receipt 约束；不创建 F022、不触碰 _legacy_*，不建第二套 outbox/ledger。
// 不变量：全部建表/索引 IF NOT EXISTS 且可重跑；receipts 重建保留全部既有行并在计数不符时回滚；dispatch 表为域状态而非副作用出箱。
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const createDispatchTables = Effect.fn("F023.createDispatchTables")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_bindings (
        binding_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        owner_instance_id TEXT,
        route_generation INTEGER NOT NULL DEFAULT 0 CHECK (route_generation >= 0),
        run TEXT NOT NULL,
        plan INTEGER NOT NULL DEFAULT 1 CHECK (plan >= 1),
        version INTEGER NOT NULL CHECK (version >= 1),
        closed INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0,1)),
        state_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_bindings_room
      ON room_dispatch_bindings(room_id, updated_at DESC)
    `;

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_attempts (
        dispatch_id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        instance_id TEXT,
        task_id TEXT NOT NULL,
        epoch INTEGER NOT NULL CHECK (epoch >= 1),
        phase TEXT NOT NULL CHECK (phase IN (
          'placing','running','rest','lost','completed_unreported','failed',
          'review_pending','accepted','cancel_requested','stop_unknown','canceled'
        )),
        live INTEGER NOT NULL DEFAULT 1 CHECK (live IN (0,1)),
        lease_owner TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
        lease_expires_at TEXT,
        route_generation INTEGER NOT NULL DEFAULT 0 CHECK (route_generation >= 0),
        route_json TEXT NOT NULL,
        project_id TEXT,
        thread_id TEXT,
        run_id TEXT,
        provider_session_id TEXT,
        provider_turn_id TEXT,
        worktree_path TEXT,
        thread_owned INTEGER NOT NULL DEFAULT 0 CHECK (thread_owned IN (0,1)),
        worktree_owned INTEGER NOT NULL DEFAULT 0 CHECK (worktree_owned IN (0,1)),
        placement_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (placement_status IN ('pending','placed','failed')),
        death_evidence_json TEXT,
        cleanup_state TEXT NOT NULL DEFAULT 'none'
          CHECK (cleanup_state IN ('none','pending','done','failed')),
        cleanup_generation INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_generation >= 0),
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (binding_id, task_id, epoch),
        FOREIGN KEY (binding_id) REFERENCES room_dispatch_bindings(binding_id) ON DELETE CASCADE,
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      )
    `;
  yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_room_dispatch_attempts_live_task
      ON room_dispatch_attempts(binding_id, task_id) WHERE live = 1
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_attempts_room_phase
      ON room_dispatch_attempts(room_id, phase, live)
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_attempts_thread
      ON room_dispatch_attempts(thread_id) WHERE thread_id IS NOT NULL
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_attempts_lease
      ON room_dispatch_attempts(phase, lease_owner) WHERE live = 1
    `;

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_evidence (
        binding_id TEXT NOT NULL,
        dispatch_id TEXT NOT NULL,
        ref TEXT NOT NULL,
        proof_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (binding_id, dispatch_id, ref),
        FOREIGN KEY (binding_id) REFERENCES room_dispatch_bindings(binding_id) ON DELETE CASCADE
      )
    `;

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_inputs (
        grant_id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        room_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version >= 1),
        run TEXT,
        plan INTEGER NOT NULL DEFAULT 1 CHECK (plan >= 1),
        task_id TEXT NOT NULL,
        epoch INTEGER NOT NULL CHECK (epoch >= 1),
        reader TEXT NOT NULL,
        pointer TEXT NOT NULL,
        digest TEXT NOT NULL CHECK (length(digest) = 64),
        required INTEGER NOT NULL CHECK (required IN (0,1)),
        bytes INTEGER NOT NULL CHECK (bytes > 0 AND bytes <= 32768),
        expires_at TEXT NOT NULL,
        content TEXT CHECK (content IS NULL OR length(CAST(content AS BLOB)) <= 32768),
        dispatch_id TEXT,
        previous_offset INTEGER CHECK (previous_offset IS NULL OR previous_offset >= 0),
        next_offset INTEGER NOT NULL DEFAULT 0 CHECK (next_offset >= 0),
        created_at TEXT NOT NULL,
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
        FOREIGN KEY (binding_id) REFERENCES room_dispatch_bindings(binding_id) ON DELETE CASCADE
      )
    `;
  yield* sql`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_room_dispatch_inputs_active
      ON room_dispatch_inputs(pointer, epoch) WHERE content IS NOT NULL
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_inputs_scope
      ON room_dispatch_inputs(scope, expires_at) WHERE content IS NOT NULL
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_inputs_expiry
      ON room_dispatch_inputs(expires_at) WHERE content IS NOT NULL
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_inputs_lookup
      ON room_dispatch_inputs(pointer, epoch, expires_at)
    `;

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_facts (
        source TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        binding_id TEXT NOT NULL,
        room_id TEXT NOT NULL,
        route_generation INTEGER NOT NULL CHECK (route_generation >= 0),
        dispatch_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        event TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('execution','acceptance','merge')),
        status TEXT NOT NULL CHECK (status IN ('succeeded','failed','accepted','merged')),
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (source, sequence),
        UNIQUE (event),
        FOREIGN KEY (binding_id) REFERENCES room_dispatch_bindings(binding_id) ON DELETE CASCADE,
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_facts_room_route
      ON room_dispatch_facts(room_id, route_generation, created_at DESC)
    `;

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_receipts (
        receipt_id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        event TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        target TEXT NOT NULL CHECK (target IN ('timeline','hub')),
        destination TEXT NOT NULL,
        room_id TEXT NOT NULL,
        route_generation INTEGER NOT NULL CHECK (route_generation >= 0),
        binding_id TEXT NOT NULL,
        dispatch_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        status TEXT NOT NULL
          CHECK (status IN ('succeeded','failed','accepted','merged','tombstone')),
        visible INTEGER NOT NULL CHECK (visible IN (0,1)),
        summary TEXT,
        denial_code TEXT,
        seal TEXT NOT NULL,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (source, target, destination, route_generation, sequence),
        UNIQUE (source, event, target, destination, route_generation),
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE,
        FOREIGN KEY (binding_id) REFERENCES room_dispatch_bindings(binding_id) ON DELETE CASCADE
      )
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_receipts_room_gen
      ON room_dispatch_receipts(room_id, route_generation, created_at DESC, receipt_id DESC)
    `;
  yield* sql`
      CREATE INDEX IF NOT EXISTS idx_room_dispatch_receipts_visible
      ON room_dispatch_receipts(room_id, destination, visible, sequence)
    `;

  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_stream_cursors (
        source TEXT NOT NULL,
        target TEXT NOT NULL CHECK (target IN ('timeline','hub')),
        destination TEXT NOT NULL,
        room_id TEXT NOT NULL,
        route_generation INTEGER NOT NULL CHECK (route_generation >= 0),
        next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source, target, destination, room_id, route_generation),
        FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
      )
    `;
  // Dispatch ids stay globally reserved after a room is deleted; room_id is informational only.
  yield* sql`
      CREATE TABLE IF NOT EXISTS room_dispatch_used_ids (
        dispatch_id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL,
        binding_id TEXT NOT NULL,
        created_at TEXT NOT NULL
      )
    `;
  yield* sql`
      INSERT OR IGNORE INTO room_dispatch_used_ids (dispatch_id, room_id, binding_id, created_at)
      SELECT dispatch_id, room_id, binding_id, created_at FROM room_dispatch_attempts
    `;
});

const upgradeDispatchTables = Effect.fn("F023.upgradeDispatchTables")(function* (
  sql: SqlClient.SqlClient,
) {
  const attemptColumns = yield* sql<{ readonly name: string }>`
      PRAGMA table_info(room_dispatch_attempts)
    `;
  const attemptColumnNames = new Set(attemptColumns.map((column) => column.name));
  if (!attemptColumnNames.has("thread_owned")) {
    yield* sql`
        ALTER TABLE room_dispatch_attempts
        ADD COLUMN thread_owned INTEGER NOT NULL DEFAULT 0 CHECK (thread_owned IN (0,1))
      `;
  }
  if (!attemptColumnNames.has("worktree_owned")) {
    yield* sql`
        ALTER TABLE room_dispatch_attempts
        ADD COLUMN worktree_owned INTEGER NOT NULL DEFAULT 0 CHECK (worktree_owned IN (0,1))
      `;
  }
  if (!attemptColumnNames.has("cleanup_generation")) {
    yield* sql`
        ALTER TABLE room_dispatch_attempts
        ADD COLUMN cleanup_generation INTEGER NOT NULL DEFAULT 0 CHECK (cleanup_generation >= 0)
      `;
  }

  const cursorFks = yield* sql<{ readonly table: string }>`
      PRAGMA foreign_key_list(room_dispatch_stream_cursors)
    `;
  if (!cursorFks.some((fk) => fk.table === "rooms")) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
            DELETE FROM room_dispatch_stream_cursors
            WHERE room_id NOT IN (SELECT room_id FROM rooms)
          `;
        yield* sql`DROP TABLE IF EXISTS room_dispatch_stream_cursors_next`;
        yield* sql`
            CREATE TABLE room_dispatch_stream_cursors_next (
              source TEXT NOT NULL,
              target TEXT NOT NULL CHECK (target IN ('timeline','hub')),
              destination TEXT NOT NULL,
              room_id TEXT NOT NULL,
              route_generation INTEGER NOT NULL CHECK (route_generation >= 0),
              next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
              updated_at TEXT NOT NULL,
              PRIMARY KEY (source, target, destination, room_id, route_generation),
              FOREIGN KEY (room_id) REFERENCES rooms(room_id) ON DELETE CASCADE
            )
          `;
        yield* sql`
            INSERT INTO room_dispatch_stream_cursors_next (
              source, target, destination, room_id, route_generation, next_sequence, updated_at
            )
            SELECT source, target, destination, room_id, route_generation, next_sequence, updated_at
            FROM room_dispatch_stream_cursors
            WHERE room_id IN (SELECT room_id FROM rooms)
          `;
        yield* sql`DROP TABLE room_dispatch_stream_cursors`;
        yield* sql`ALTER TABLE room_dispatch_stream_cursors_next RENAME TO room_dispatch_stream_cursors`;
      }),
    );
  }

  const usedIdFks = yield* sql<{ readonly table: string }>`
      PRAGMA foreign_key_list(room_dispatch_used_ids)
    `;
  if (usedIdFks.length > 0) {
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DROP TABLE IF EXISTS room_dispatch_used_ids_next`;
        yield* sql`
            CREATE TABLE room_dispatch_used_ids_next (
              dispatch_id TEXT PRIMARY KEY,
              room_id TEXT NOT NULL,
              binding_id TEXT NOT NULL,
              created_at TEXT NOT NULL
            )
          `;
        yield* sql`
            INSERT INTO room_dispatch_used_ids_next (dispatch_id, room_id, binding_id, created_at)
            SELECT dispatch_id, room_id, binding_id, created_at FROM room_dispatch_used_ids
          `;
        yield* sql`DROP TABLE room_dispatch_used_ids`;
        yield* sql`ALTER TABLE room_dispatch_used_ids_next RENAME TO room_dispatch_used_ids`;
      }),
    );
  }
});

const expandRoomCommandReceipts = Effect.fn("F023.expandRoomCommandReceipts")(function* (
  sql: SqlClient.SqlClient,
) {
  const existing = yield* sql<{ readonly sql: string | null }>`
      SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'room_command_receipts'
    `;
  const row = existing[0];
  if (row === undefined) {
    yield* sql`
        CREATE TABLE IF NOT EXISTS room_command_receipts (
          command_id TEXT PRIMARY KEY,
          domain TEXT NOT NULL CHECK (domain IN ('bot_template', 'room', 'dispatch')),
          scope_id TEXT NOT NULL,
          action TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          result_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        )
      `;
    yield* sql`
        CREATE INDEX IF NOT EXISTS idx_room_command_receipts_domain_scope
        ON room_command_receipts (domain, scope_id, created_at DESC)
      `;
    return;
  }
  if ((row.sql ?? "").includes("'dispatch'")) return;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DROP TABLE IF EXISTS room_command_receipts_next`;
      yield* sql`
          CREATE TABLE room_command_receipts_next (
            command_id TEXT PRIMARY KEY,
            domain TEXT NOT NULL CHECK (domain IN ('bot_template', 'room', 'dispatch')),
            scope_id TEXT NOT NULL,
            action TEXT NOT NULL,
            request_hash TEXT NOT NULL,
            result_json TEXT NOT NULL,
            created_at TEXT NOT NULL
          )
        `;
      yield* sql`
          INSERT INTO room_command_receipts_next (
            command_id, domain, scope_id, action, request_hash, result_json, created_at
          )
          SELECT command_id, domain, scope_id, action, request_hash, result_json, created_at
          FROM room_command_receipts
        `;
      const before = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM room_command_receipts
        `;
      const after = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM room_command_receipts_next
        `;
      if ((before[0]?.count ?? 0) !== (after[0]?.count ?? 0)) {
        return yield* Effect.die(
          new Error(
            "F023_RoomDispatch: room_command_receipts row count changed while expanding domain.",
          ),
        );
      }
      yield* sql`DROP TABLE room_command_receipts`;
      yield* sql`ALTER TABLE room_command_receipts_next RENAME TO room_command_receipts`;
      yield* sql`
          CREATE INDEX IF NOT EXISTS idx_room_command_receipts_domain_scope
          ON room_command_receipts (domain, scope_id, created_at DESC)
        `;
    }),
  );
});

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* createDispatchTables(sql);
  yield* upgradeDispatchTables(sql);
  yield* expandRoomCommandReceipts(sql);
});
