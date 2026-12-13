// 职责：bot 记事的服务端存取：规范化、按 bot 读取、去重追加与删除。
// 边界：只碰 bot_notes 表，不读 bot 文件夹的 Markdown；人设仍由 bots 表提供。
// 不变量：同一 bot 内相同正文至多一条；正文 trim 后非空且不超过上限；每条记事带来源与时间。
import type { BotId, RoomBotNote } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

export const BOT_NOTE_MAX_CHARS = 2_000;
export const BOT_NOTE_SOURCES = ["person", "bot"] as const;

interface BotNoteRow {
  readonly note_id: string;
  readonly bot_id: string;
  readonly text: string;
  readonly source: "person" | "bot";
  readonly created_at: string;
}

const toNote = (row: BotNoteRow): RoomBotNote => ({
  noteId: row.note_id,
  botId: row.bot_id as BotId,
  text: row.text,
  source: row.source,
  createdAt: row.created_at,
});

/** Returns null when a proposed note has no usable text; over-long notes are cut, not rejected. */
export function normalizeBotNoteText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, BOT_NOTE_MAX_CHARS);
}

export const readBotNotes = Effect.fn("botNotes.read")(function* (input: {
  readonly botId: BotId;
}): Effect.fn.Return<ReadonlyArray<RoomBotNote>, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<BotNoteRow>`
    SELECT note_id, bot_id, text, source, created_at
    FROM bot_notes WHERE bot_id = ${input.botId}
    ORDER BY created_at, note_id
  `;
  return rows.map(toNote);
});

/**
 * Appends a note unless the same bot already holds the same trimmed text. The existing row wins,
 * so a retried "remember" proposal cannot duplicate a note.
 */
export const appendBotNote = Effect.fn("botNotes.append")(function* (input: {
  readonly noteId: string;
  readonly botId: BotId;
  readonly text: string;
  readonly source: "person" | "bot";
  readonly createdAt: string;
}): Effect.fn.Return<
  { readonly note: RoomBotNote; readonly created: boolean },
  SqlError.SqlError,
  SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const text = normalizeBotNoteText(input.text);
  if (text === null) {
    return {
      note: {
        noteId: input.noteId,
        botId: input.botId,
        text: "",
        source: input.source,
        createdAt: input.createdAt,
      },
      created: false,
    };
  }
  const existing = yield* sql<BotNoteRow>`
    SELECT note_id, bot_id, text, source, created_at
    FROM bot_notes WHERE bot_id = ${input.botId} AND text = ${text}
    LIMIT 1
  `;
  const found = existing[0];
  if (found !== undefined) return { note: toNote(found), created: false };
  yield* sql`
    INSERT INTO bot_notes (note_id, bot_id, text, source, created_at)
    VALUES (${input.noteId}, ${input.botId}, ${text}, ${input.source}, ${input.createdAt})
  `;
  return {
    note: {
      noteId: input.noteId,
      botId: input.botId,
      text,
      source: input.source,
      createdAt: input.createdAt,
    },
    created: true,
  };
});

export const deleteBotNote = Effect.fn("botNotes.delete")(function* (input: {
  readonly botId: BotId;
  readonly noteId: string;
}): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly note_id: string }>`
    DELETE FROM bot_notes WHERE bot_id = ${input.botId} AND note_id = ${input.noteId}
    RETURNING note_id
  `;
  return rows.length > 0;
});
