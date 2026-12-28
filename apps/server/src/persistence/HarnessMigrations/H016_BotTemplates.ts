// 职责：为独立 BotTemplate 体系与统一命令幂等账本建立 bot_templates、bot_template_versions、room_command_receipts 三张表，并无损回填旧 bots。
// 边界：只新增分支表与回填数据，不修改旧 bots、rooms 或上游表；由 ForkMigrations.ts 按 F016 执行。
// 不变量：活跃模板按 name_key 唯一；deleted 状态与 deleted_at 非空严格等价；旧 bots.admin 剥离、非法 schema 降级到安全默认值、重名确定性去重且零静默丢行。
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

const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeModelSelectionOption = Schema.decodeUnknownOption(ModelSelection);
const decodeRuntimeModeOption = Schema.decodeUnknownOption(RuntimeMode);

const FALLBACK_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("n9"),
  model: "deepseek-chat",
};
const FALLBACK_RUNTIME_MODE: RuntimeMode = "approval-required";

interface LegacyBotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly name_key: string;
  readonly persona: string;
  readonly default_model_json: string;
  readonly runtime_mode_limit: string;
  readonly created_at: string;
  readonly updated_at: string;
}

const parseLegacyModelSelection = (raw: string): ModelSelection => {
  try {
    const parsed: unknown = JSON.parse(raw);
    const decoded = decodeModelSelectionOption(parsed);
    return Option.isSome(decoded) ? decoded.value : FALLBACK_MODEL_SELECTION;
  } catch {
    return FALLBACK_MODEL_SELECTION;
  }
};

const parseLegacyRuntimeMode = (raw: string): RuntimeMode => {
  const decoded = decodeRuntimeModeOption(raw);
  return Option.isSome(decoded) ? decoded.value : FALLBACK_RUNTIME_MODE;
};

const sanitizeLegacyBotIdForTemplateId = (botId: string): string => {
  const trimmed = botId.trim();
  const safe = trimmed.replace(/\s+/gu, "_");
  return safe.length > 0 ? safe : "unknown";
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_templates (
      template_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
      head_version INTEGER NOT NULL DEFAULT 1 CHECK (head_version >= 1),
      source_json TEXT NOT NULL DEFAULT '{"kind":"manual"}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
    )
  `;

  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bot_templates_active_name
    ON bot_templates (name_key)
    WHERE status <> 'deleted'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_bot_templates_status_updated
    ON bot_templates (status, updated_at DESC)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_template_versions (
      template_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      spec_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      change_note TEXT,
      created_at TEXT NOT NULL,
      PRIMARY KEY (template_id, version),
      FOREIGN KEY (template_id) REFERENCES bot_templates(template_id) ON DELETE CASCADE
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS room_command_receipts (
      command_id TEXT PRIMARY KEY,
      domain TEXT NOT NULL CHECK (domain IN ('bot_template', 'room')),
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

  const botsTable = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bots'
  `;
  if (botsTable.length === 0) return;
  // F026 replaced the legacy bots table with the Bot lifecycle schema; only backfill legacy-shaped rows.
  const legacyShape = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('bots') WHERE name = 'persona' LIMIT 1
  `;
  if (legacyShape.length === 0) return;

  const legacyBots = yield* sql<LegacyBotRow>`
    SELECT
      bot_id,
      name,
      name_key,
      persona,
      default_model_json,
      runtime_mode_limit,
      created_at,
      updated_at
    FROM bots
    ORDER BY created_at ASC, bot_id ASC
  `;

  for (const row of legacyBots) {
    const safeBotId = sanitizeLegacyBotIdForTemplateId(row.bot_id);
    const templateId = `tpl:legacy:${safeBotId}`;

    const existing = yield* sql<{ readonly template_id: string }>`
      SELECT template_id FROM bot_templates WHERE template_id = ${templateId} LIMIT 1
    `;
    if (existing.length > 0) continue;

    const baseName = row.name.trim().length > 0 ? row.name.trim() : safeBotId;
    let resolvedName = baseName;
    let resolvedNameKey = resolvedName.toLowerCase();

    const firstCollision = yield* sql<{ readonly template_id: string }>`
      SELECT template_id
      FROM bot_templates
      WHERE name_key = ${resolvedNameKey} AND status <> 'deleted'
      LIMIT 1
    `;
    if (firstCollision.length > 0) {
      resolvedName = `${baseName} (${safeBotId})`;
      resolvedNameKey = resolvedName.toLowerCase();
      let suffix = 2;
      while (true) {
        const collision = yield* sql<{ readonly template_id: string }>`
          SELECT template_id
          FROM bot_templates
          WHERE name_key = ${resolvedNameKey} AND status <> 'deleted'
          LIMIT 1
        `;
        if (collision.length === 0) break;
        resolvedName = `${baseName} (${safeBotId}) #${suffix}`;
        resolvedNameKey = resolvedName.toLowerCase();
        suffix += 1;
      }
    }

    const spec = {
      persona: row.persona,
      defaultModel: parseLegacyModelSelection(row.default_model_json),
      runtimeModeLimit: parseLegacyRuntimeMode(row.runtime_mode_limit),
      allowMcp: true,
      skills: [],
      seedNotes: [],
    };
    const specJson = encodeUnknownJson(spec);
    const contentHash = canonicalJsonDigest(spec);
    const sourceJson = encodeUnknownJson({
      kind: "legacy_bot",
      legacyBotId: row.bot_id.trim().length > 0 ? row.bot_id.trim() : safeBotId,
    });

    yield* sql`
      INSERT INTO bot_templates (
        template_id,
        name,
        name_key,
        status,
        head_version,
        source_json,
        created_at,
        updated_at,
        deleted_at
      )
      VALUES (
        ${templateId},
        ${resolvedName},
        ${resolvedNameKey},
        'active',
        1,
        ${sourceJson},
        ${row.created_at},
        ${row.updated_at},
        NULL
      )
    `;

    yield* sql`
      INSERT INTO bot_template_versions (
        template_id,
        version,
        spec_json,
        content_hash,
        change_note,
        created_at
      )
      VALUES (
        ${templateId},
        1,
        ${specJson},
        ${contentHash},
        'Migrated from legacy bot',
        ${row.created_at}
      )
    `;
  }
});
