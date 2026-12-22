// 职责：bot_notes 的存取测试：去重追加、按 bot 隔离、来源与时间保留、删除与正文规范化。
// 边界：用临时 SQLite 文件跑真实分支迁移，不启动 RoomService 或 provider。
// 不变量：同一 bot 内相同正文至多一条；空正文不写入；来源只允许 person 与 bot。
import { assert, describe, it } from "@effect/vitest";
import { BotId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as fc from "fast-check";
// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary SQLite file on the Node filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  BOT_NOTE_MAX_CHARS,
  BOT_NOTES_MAX_TOTAL_BYTES,
  appendBotNote,
  clampBotNotesToBudget,
  deleteBotNote,
  normalizeBotNoteText,
  readBotMemoryNotes,
  readBotNotes,
  readInstanceNotePartitions,
  readInstanceNotes,
} from "./botNotes.ts";

const red = BotId.make("bot:red");
const blue = BotId.make("bot:blue");

const withDatabase = <A, E>(
  use: Effect.Effect<A, E, SqlClient.SqlClient>,
): Effect.Effect<A, E | Error> => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-bot-notes-"));
  const file = NodePath.join(dir, "statev2.sqlite");
  const database = NodeSqliteClient.layer({ filename: file });
  return Effect.gen(function* () {
    yield* runMigrations();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO bot_templates (
        template_id, name, name_key, status, head_version, source_json, created_at, updated_at, deleted_at
      ) VALUES
        ('tpl:legacy:bot:red', 'red', 'red', 'active', 1, '{"kind":"manual"}', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL),
        ('tpl:legacy:bot:blue', 'blue', 'blue', 'active', 1, '{"kind":"manual"}', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL)
    `;
    yield* sql`
      INSERT INTO bot_template_versions (
        template_id, version, content_hash, spec_json, created_at
      ) VALUES
        ('tpl:legacy:bot:red', 1, 'hash:red', '{}', '2026-12-13T00:00:00.000Z'),
        ('tpl:legacy:bot:blue', 1, 'hash:blue', '{}', '2026-12-13T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO rooms (
        room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
        paused, archived_at, created_at, updated_at
      ) VALUES (
        'room:notes', 'Notes', NULL, 'User', 'all', 8,
        'approval-required', '{"mode":"router","replyPolicy":"all","handoffLimit":8}',
        0, 0, 0, 0, NULL, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z'
      )
    `;
    yield* sql`
      INSERT INTO room_member_instances (
        instance_id, room_id, legacy_member_id, template_id, pinned_version, status,
        display_name, baseline_json, overrides_json, folder_access_json, capabilities_json,
        current_thread_id, heartbeat_json, joined_at, removed_at, removed_at_sequence,
        created_at, updated_at
      ) VALUES
        ('rmi:red', 'room:notes', NULL, 'tpl:legacy:bot:red', 1, 'active', 'red', '{}', '{}', '{"kind":"none"}', '[]', NULL, NULL, '2026-12-13T00:00:00.000Z', NULL, NULL, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z'),
        ('rmi:blue', 'room:notes', NULL, 'tpl:legacy:bot:blue', 1, 'active', 'blue', '{}', '{}', '{"kind":"none"}', '[]', NULL, NULL, '2026-12-13T00:00:00.000Z', NULL, NULL, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z')
    `;
    return yield* use;
  }).pipe(
    Effect.provide(database),
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
  );
};

describe("bot notes", () => {
  it.effect("deduplicates the same text per bot and keeps source and time", () =>
    withDatabase(
      Effect.gen(function* () {
        const first = yield* appendBotNote({
          noteId: "note:1",
          botId: red,
          text: "  prefer small diffs ",
          source: "person",
          createdAt: "2026-12-13T00:00:00.000Z",
        });
        assert.isTrue(first.created);
        assert.strictEqual(first.note.text, "prefer small diffs");
        const duplicate = yield* appendBotNote({
          noteId: "note:2",
          botId: red,
          text: "prefer small diffs",
          source: "bot",
          createdAt: "2026-12-13T00:00:01.000Z",
        });
        assert.isFalse(duplicate.created);
        assert.strictEqual(duplicate.note.noteId, "note:1");
        // The same text on another bot is a separate note.
        const other = yield* appendBotNote({
          noteId: "note:3",
          botId: blue,
          text: "prefer small diffs",
          source: "bot",
          createdAt: "2026-12-13T00:00:02.000Z",
        });
        assert.isTrue(other.created);
        const notes = yield* readBotNotes({ botId: red });
        assert.deepStrictEqual(
          notes.map((entry) => [entry.noteId, entry.text, entry.source, entry.createdAt]),
          [["note:1", "prefer small diffs", "person", "2026-12-13T00:00:00.000Z"]],
        );
      }),
    ),
  );

  it.effect("rejects empty text and deletes only the addressed bot's note", () =>
    withDatabase(
      Effect.gen(function* () {
        const empty = yield* appendBotNote({
          noteId: "note:empty",
          botId: red,
          text: "   \n ",
          source: "person",
          createdAt: "2026-12-13T00:00:00.000Z",
        });
        assert.isFalse(empty.created);
        const note = yield* appendBotNote({
          noteId: "note:1",
          botId: red,
          text: "keep this",
          source: "person",
          createdAt: "2026-12-13T00:00:00.000Z",
        });
        assert.isTrue(note.created);
        assert.isFalse(yield* deleteBotNote({ botId: blue, noteId: "note:1" }));
        assert.isTrue(yield* deleteBotNote({ botId: red, noteId: "note:1" }));
        assert.lengthOf(yield* readBotNotes({ botId: red }), 0);
      }),
    ),
  );

  it.effect("normalizes text and caps its length", () =>
    Effect.sync(() => {
      assert.isNull(normalizeBotNoteText("  "));
      assert.strictEqual(normalizeBotNoteText("  hi  "), "hi");
      assert.lengthOf(
        normalizeBotNoteText("x".repeat(BOT_NOTE_MAX_CHARS + 50))!,
        BOT_NOTE_MAX_CHARS,
      );
    }),
  );

  it.effect("property: total byte budget keeps the newest contiguous notes within the cap", () =>
    Effect.sync(() => {
      const NoteGen = fc.record({
        createdAt: fc
          .integer({ min: 0, max: 40 })
          .map((index) => `2026-12-13T00:00:${String(index).padStart(2, "0")}.000Z`),
        text: fc.string({ minLength: 1, maxLength: 120 }),
      });
      const encoder = new TextEncoder();
      fc.assert(
        fc.property(
          fc.array(NoteGen, { maxLength: 25 }),
          fc.integer({ min: 0, max: 2_000 }),
          (raw, maxBytes) => {
            const sorted = [...raw]
              .map((entry, index) => ({ ...entry, index }))
              .toSorted(
                (left, right) =>
                  (left.createdAt < right.createdAt
                    ? -1
                    : left.createdAt > right.createdAt
                      ? 1
                      : 0) || left.index - right.index,
              )
              .map((entry, index) => ({
                noteId: `note:${String(index).padStart(3, "0")}`,
                botId: red,
                text: entry.text,
                source: "person" as const,
                createdAt: entry.createdAt,
              }));
            const clamped = clampBotNotesToBudget(sorted, maxBytes);
            const totalBytes = clamped.reduce(
              (sum, note) => sum + encoder.encode(note.text).length,
              0,
            );
            assert.isAtMost(totalBytes, maxBytes);
            if (maxBytes === 0 || sorted.length === 0) {
              assert.lengthOf(clamped, 0);
              return;
            }
            const newest = sorted.at(-1)!;
            assert.strictEqual(clamped.at(-1)?.noteId, newest.noteId);
            const suffix = sorted.slice(sorted.length - clamped.length);
            for (const [index, note] of clamped.entries()) {
              assert.strictEqual(note.noteId, suffix[index]!.noteId);
              assert.strictEqual(note.createdAt, suffix[index]!.createdAt);
            }
            if (clamped.length === 1) {
              if (encoder.encode(newest.text).length <= maxBytes) {
                assert.strictEqual(clamped[0]!.text, newest.text);
              } else {
                assert.isTrue(newest.text.startsWith(clamped[0]!.text));
                assert.isAbove(clamped[0]!.text.length, 0);
                assert.strictEqual(clamped[0]!.text, newest.text.slice(0, clamped[0]!.text.length));
              }
            }
            for (const note of clamped) {
              assert.isTrue(encoder.encode(note.text).length <= maxBytes);
            }
          },
        ),
        { numRuns: 250, seed: 0xb071_0e5 },
      );
    }),
  );

  it.effect("merges Bot memory for bot members in a separate partition", () =>
    withDatabase(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, status, template_id, pinned_version, baseline_json,
            overrides_json, standalone_thread_id, created_at, updated_at, deleted_at
          ) VALUES (
            'bot:scout', 'scout', 'scout', 'active', 'tpl:legacy:bot:red', 1, '{}', '{}',
            NULL, '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', NULL
          )
        `;
        yield* sql`
          UPDATE room_member_instances SET source_bot_id = 'bot:scout'
          WHERE instance_id = 'rmi:red'
        `;
        yield* sql`
          INSERT INTO room_instance_notes (note_id, room_id, instance_id, text, source, created_at)
          VALUES ('note:room-1', 'room:notes', 'rmi:red', 'room-local', 'person', '2026-12-13T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO bot_memory_notes (note_id, bot_id, text, source, created_at)
          VALUES ('note:memory-1', 'bot:scout', 'shared memory', 'seed', '2026-12-13T00:00:00.000Z')
        `;
        const partitions = yield* readInstanceNotePartitions({
          roomId: "room:notes",
          instanceId: "rmi:red",
          botId: BotId.make("bot:scout"),
        });
        assert.deepStrictEqual(
          partitions.roomNotes.map((entry) => entry.text),
          ["room-local"],
        );
        assert.deepStrictEqual(
          partitions.botNotes.map((entry) => entry.text),
          ["shared memory"],
        );
        const merged = yield* readInstanceNotes({
          roomId: "room:notes",
          instanceId: "rmi:red",
          botId: BotId.make("bot:scout"),
        });
        assert.deepStrictEqual(
          merged.map((entry) => entry.text),
          ["room-local", "shared memory"],
        );
        const memory = yield* readBotMemoryNotes(BotId.make("bot:scout"));
        assert.deepStrictEqual(
          memory.map((entry) => entry.text),
          ["shared memory"],
        );
        const templateMember = yield* readInstanceNotePartitions({
          roomId: "room:notes",
          instanceId: "rmi:blue",
        });
        assert.lengthOf(templateMember.botNotes, 0);
      }),
    ),
  );

  it.effect("readBotNotes drops the oldest notes when the total exceeds the byte cap", () =>
    withDatabase(
      Effect.gen(function* () {
        const total = Math.ceil(BOT_NOTES_MAX_TOTAL_BYTES / 2_000) + 2;
        for (let index = 0; index < total; index += 1) {
          yield* appendBotNote({
            noteId: `note:${String(index).padStart(2, "0")}`,
            botId: red,
            text: `${String(index).padStart(2, "0")}-${String(index).repeat(1_980)}`,
            source: "person",
            createdAt: `2026-12-13T00:00:${String(index).padStart(2, "0")}.000Z`,
          });
        }
        const notes = yield* readBotNotes({ botId: red });
        const bytes = notes.reduce(
          (sum, note) => sum + new TextEncoder().encode(note.text).length,
          0,
        );
        assert.isAtMost(bytes, BOT_NOTES_MAX_TOTAL_BYTES);
        assert.isBelow(notes.length, total);
        assert.strictEqual(notes.at(-1)?.noteId, `note:${String(total - 1).padStart(2, "0")}`);
        assert.strictEqual(
          notes[0]?.noteId,
          `note:${String(total - notes.length).padStart(2, "0")}`,
        );
      }),
    ),
  );
});
