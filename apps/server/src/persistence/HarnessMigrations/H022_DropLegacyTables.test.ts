// 职责：验证旧 Bot 笔记在升级中不丢失：在房间里的随实例保留，不在任何房间里的进入模板 seedNotes，且旧表仍被删除。
// 边界：用 F001–F015 清单建旧库再跑真实升级；不启动 BotService。
// 不变量：超出 Bot 记忆上限时保留较新的笔记；没有笔记的 Bot 模板不改写；重复执行安全。
import { BOT_MEMORY_MAX_BYTES, canonicalJsonDigest } from "@n9tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { forkMigrations, runForkMigrations } from "../ForkMigrations.ts";
import { runHarnessMigrations } from "../HarnessMigrations.ts";
import { BUILD_MIGRATION_HEAD, runMigrations } from "../Migrations.ts";
import dropLegacyTables from "./H022_DropLegacyTables.ts";

const now = "2026-01-01T00:00:00.000Z";
const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;

describe("F022 legacy Bot notes", () => {
  it.effect("keeps the notes of Bots that are in no room when the old tables go", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Stops before the fork ledger, which only runs with the newest base migration.
      yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD - 1 });
      yield* runForkMigrations(forkMigrations.slice(0, 15));
      for (const id of ["bot:solo", "bot:member", "bot:quiet", "bot:full"]) {
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, created_at, updated_at
          ) VALUES (
            ${id}, ${id}, ${id}, 'P', '{"instanceId":"codex","model":"m"}', 'approval-required', ${now}, ${now}
          )
        `;
      }
      yield* sql`
        INSERT INTO rooms (
          room_id, name, project_id, host_thread_id, reply_policy, handoff_limit, created_at, updated_at
        ) VALUES ('room:1', 'Room', 'proj:1', 'thread:host', 'mentions', 4, ${now}, ${now})
      `;
      yield* sql`
        INSERT INTO room_members (room_id, member_id, kind, bot_id, thread_id, name, joined_at)
        VALUES ('room:1', 'member:1', 'bot', 'bot:member', 'thread:1', 'Member', ${now})
      `;
      const big = (letter: string) => letter.repeat(Math.floor(BOT_MEMORY_MAX_BYTES * 0.6));
      for (const [id, botId, text, createdAt] of [
        ["n1", "bot:solo", "first", at(1)],
        ["n2", "bot:solo", " second ", at(2)],
        ["n3", "bot:solo", "first", at(3)],
        ["n4", "bot:member", "in a room", at(1)],
        ["n5", "bot:full", big("a"), at(1)],
        ["n6", "bot:full", big("b"), at(2)],
      ] as const) {
        yield* sql`
          INSERT INTO bot_notes (note_id, bot_id, text, source, created_at)
          VALUES (${id}, ${botId}, ${text}, 'person', ${createdAt})
        `;
      }

      yield* runForkMigrations();
      yield* runHarnessMigrations();

      const seeds = Effect.gen(function* () {
        const rows = yield* sql<{
          readonly template_id: string;
          readonly spec_json: string;
          readonly content_hash: string;
        }>`
          SELECT t.template_id, v.spec_json, v.content_hash
          FROM bot_templates t
          JOIN bot_template_versions v
            ON v.template_id = t.template_id AND v.version = t.head_version
          WHERE t.template_id LIKE 'tpl:legacy:%'
          ORDER BY t.template_id
        `;
        return rows.map((row) => {
          const spec = JSON.parse(row.spec_json) as { readonly seedNotes: ReadonlyArray<string> };
          assert.strictEqual(row.content_hash, canonicalJsonDigest(spec), row.template_id);
          return [row.template_id, spec.seedNotes] as const;
        });
      });
      const expected = [
        ["tpl:legacy:bot:full", [big("b")]],
        ["tpl:legacy:bot:member", []],
        ["tpl:legacy:bot:quiet", []],
        ["tpl:legacy:bot:solo", ["first", "second"]],
      ];
      assert.deepStrictEqual(yield* seeds, expected as never);
      const roomNotes = yield* sql<{ readonly text: string }>`SELECT text FROM room_instance_notes`;
      assert.deepStrictEqual(
        roomNotes.map((row) => row.text),
        ["in a room"],
      );
      const left =
        yield* sql`SELECT name FROM sqlite_master WHERE name LIKE '_legacy_%' ESCAPE '\\'`;
      assert.strictEqual(left.filter((row) => String(row.name).startsWith("_legacy_")).length, 0);

      yield* dropLegacyTables;
      assert.deepStrictEqual(yield* seeds, expected as never);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
