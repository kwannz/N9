// 职责：bot_notes 的存取测试：去重追加、按 bot 隔离、来源与时间保留、删除与正文规范化。
// 边界：用临时 SQLite 文件跑真实分支迁移，不启动 RoomService 或 provider。
// 不变量：同一 bot 内相同正文至多一条；空正文不写入；来源只允许 person 与 bot。
import { assert, describe, it } from "@effect/vitest";
import { BotId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary SQLite file on the Node filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  BOT_NOTE_MAX_CHARS,
  appendBotNote,
  deleteBotNote,
  normalizeBotNoteText,
  readBotNotes,
} from "./botNotes.ts";

const red = BotId.make("bot:red");
const blue = BotId.make("bot:blue");

const withDatabase = <A, E>(
  use: Effect.Effect<A, E, SqlClient.SqlClient>,
): Effect.Effect<A, E | Error> => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-bot-notes-"));
  const file = NodePath.join(dir, "statev2.sqlite");
  const database = NodeSqliteClient.layer({ filename: file });
  return Effect.gen(function* () {
    yield* runMigrations();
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
});
