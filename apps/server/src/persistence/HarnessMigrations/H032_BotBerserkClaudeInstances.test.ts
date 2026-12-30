// 职责：验证 F032 把 Bot、模板版本、房间成员里的旧 Berserk N9 Harness 选择改到新的 Claude Code 实例，并为已有会话排待同步。
// 边界：直接在 SQLite 上构造数据；不启动 RoomService，也不改会话投影。
// 不变量：非 Berserk 的选择与损坏 JSON 原样保留；手工排队的待同步不被覆盖；重复执行结果一致。
import { canonicalJsonDigest } from "@n9tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { harnessMigrationManifest, runHarnessMigrations } from "../HarnessMigrations.ts";
import { runMigrations } from "../Migrations.ts";
import { applyF032BotBerserkClaudeInstances } from "./H032_BotBerserkClaudeInstances.ts";

const now = "2026-01-01T00:00:00.000Z";
const legacy = { instanceId: "berserk-n9-7", model: "n9-harness/deepseek-v4.1-flash" };
const migrated = { instanceId: "berserk-claude-7", model: "deepseek-v4.1-flash" };
const custom = { instanceId: "my-endpoint", model: "berserk-n9-lookalike" };
const spec = (defaultModel: unknown) => ({ persona: "P", defaultModel, skills: [] });

const insertBot = Effect.fn(function* (
  sql: SqlClient.SqlClient,
  id: string,
  baseline: string,
  overrides: string,
  standaloneThreadId: string | null,
) {
  yield* sql`
    INSERT INTO bots (
      bot_id, name, name_key, status, template_id, pinned_version,
      baseline_json, overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
    ) VALUES (
      ${id}, ${id}, ${id}, 'active', 'tpl:f032', 1,
      ${baseline}, ${overrides}, ${standaloneThreadId}, ${now}, ${now}, NULL
    )
  `;
});

const insertThread = Effect.fn(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  modelSelection: unknown,
) {
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${threadId}, 'proj:f032', 'Thread', 'n9', 'approval-required', 'default',
      NULL, ${now}, ${now}, NULL, NULL,
      ${JSON.stringify({ id: threadId, modelSelection })}
    )
  `;
});

describe("F032 Bot Berserk instance migration", () => {
  it.effect("moves saved models to the converted instance and queues their threads", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM harness_sql_migrations WHERE migration_id >= 32`;
      yield* sql`
        INSERT INTO bot_templates (
          template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
        ) VALUES ('tpl:f032', 'F032', 'f032', 'active', 1, '{"kind":"manual"}', ${now}, ${now}, NULL)
      `;
      yield* sql`
        INSERT INTO bot_template_versions (
          template_id, version, spec_json, content_hash, change_note, created_at
        ) VALUES ('tpl:f032', 1, ${JSON.stringify(spec(legacy))}, 'old-hash', NULL, ${now})
      `;
      const override = (value: unknown) =>
        JSON.stringify({ defaultModel: { mode: "override", value } });
      yield* insertBot(
        sql,
        "bot:legacy",
        JSON.stringify(spec(legacy)),
        override({ ...legacy, options: [{ id: "effort", value: "high" }] }),
        "thread:standalone",
      );
      yield* insertBot(sql, "bot:custom", JSON.stringify(spec(custom)), "{}", null);
      yield* insertBot(sql, "bot:broken", '{"berserk-n9-7', "{}", null);
      yield* sql`
        INSERT INTO rooms (
          room_id, name, human_name, host_thread_id, reply_policy, handoff_limit,
          runtime_mode_ceiling, orchestration_json, epoch, route_generation,
          metadata_version, paused, archived_at, created_at, updated_at
        ) VALUES (
          'room:f032', 'F032', 'User', NULL, 'mentions', 4, 'approval-required',
          '{"mode":"router","replyPolicy":"mentions","handoffLimit":4}',
          0, 0, 0, 0, NULL, ${now}, ${now}
        )
      `;
      for (const [instanceId, threadId, selection] of [
        ["rmi:legacy", "thread:member", legacy],
        ["rmi:queued", "thread:queued", legacy],
        ["rmi:custom", "thread:custom", custom],
      ] as const) {
        yield* sql`
          INSERT INTO room_member_instances (
            instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
            display_name, baseline_json, overrides_json, joined_at, created_at, updated_at
          ) VALUES (
            ${instanceId}, 'room:f032', NULL, 'tpl:f032', 1, 'active',
            ${instanceId}, ${JSON.stringify(spec(selection))}, '{}', ${now}, ${now}, ${now}
          )
        `;
        yield* sql`
          INSERT INTO room_instance_threads (
            room_id, instance_id, project_id, binding_kind, binding_status, thread_id,
            scratch_dir, created_at
          ) VALUES (
            'room:f032', ${instanceId}, 'proj:f032', 'mounted', 'active', ${threadId}, NULL, ${now}
          )
        `;
        yield* insertThread(sql, threadId, selection);
      }
      yield* insertThread(sql, "thread:standalone", legacy);
      yield* sql`
        INSERT INTO room_member_pending_model_sync (
          thread_id, room_id, instance_id, previous_json, next_json, created_at, updated_at
        ) VALUES (
          'thread:queued', 'room:f032', 'rmi:queued',
          ${JSON.stringify(legacy)}, ${JSON.stringify(custom)}, ${now}, ${now}
        )
      `;

      const executed = yield* runHarnessMigrations();
      assert.deepStrictEqual(
        executed.map(([, name]) => name),
        harnessMigrationManifest.filter(([id]) => id >= 32).map(([, name]) => name),
      );

      const read = Effect.gen(function* () {
        const bots = yield* sql<{
          readonly bot_id: string;
          readonly baseline_json: string;
          readonly overrides_json: string;
        }>`SELECT bot_id, baseline_json, overrides_json FROM bots ORDER BY bot_id`;
        const members = yield* sql<{ readonly baseline_json: string }>`
          SELECT baseline_json FROM room_member_instances ORDER BY instance_id
        `;
        const versions = yield* sql<{
          readonly spec_json: string;
          readonly content_hash: string;
        }>`SELECT spec_json, content_hash FROM bot_template_versions WHERE template_id = 'tpl:f032'`;
        const pending = yield* sql<{
          readonly thread_id: string;
          readonly room_id: string | null;
          readonly previous_json: string;
          readonly next_json: string;
        }>`
          SELECT thread_id, room_id, previous_json, next_json
          FROM room_member_pending_model_sync ORDER BY thread_id
        `;
        return { bots, members, versions, pending };
      });
      const after = yield* read;
      const bot = (id: string) => after.bots.find((row) => row.bot_id === id)!;
      assert.deepStrictEqual(JSON.parse(bot("bot:legacy").baseline_json), spec(migrated));
      assert.deepStrictEqual(JSON.parse(bot("bot:legacy").overrides_json), {
        defaultModel: { mode: "override", value: migrated },
      });
      assert.deepStrictEqual(JSON.parse(bot("bot:custom").baseline_json), spec(custom));
      assert.strictEqual(bot("bot:broken").baseline_json, '{"berserk-n9-7');
      assert.deepStrictEqual(
        after.members.map(
          (row) => (JSON.parse(row.baseline_json) as { defaultModel: unknown }).defaultModel,
        ),
        [custom, migrated, migrated],
      );
      assert.deepStrictEqual(JSON.parse(after.versions[0]!.spec_json), spec(migrated));
      assert.strictEqual(after.versions[0]!.content_hash, canonicalJsonDigest(spec(migrated)));
      assert.deepStrictEqual(
        after.pending.map((row) => [
          row.thread_id,
          row.room_id,
          JSON.parse(row.previous_json),
          JSON.parse(row.next_json),
        ]),
        [
          ["thread:member", "room:f032", legacy, migrated],
          ["thread:queued", "room:f032", legacy, custom],
          ["thread:standalone", null, legacy, migrated],
        ],
      );

      yield* applyF032BotBerserkClaudeInstances(sql);
      assert.deepStrictEqual(yield* read, after);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
