// 职责：bot 记事的服务端存取：规范化、按 bot 读取、总字节裁剪、去重追加与删除。
// 边界：只碰 bot_notes 表，不读 bot 文件夹的 Markdown；人设仍由 bots 表提供。
// 不变量：同一 bot 内相同正文至多一条；正文 trim 后非空且不超过上限；读取按最新优先裁剪到总字节预算且不拆分 UTF-8 字符。
import type { BotId, RoomBotNote } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { utf8Bytes } from "./roomContextBlock.ts";

export const BOT_NOTE_MAX_CHARS = 2_000;
/** 单个 bot 全部记事进入上下文与磁盘回写前的总 UTF-8 字节上限。 */
export const BOT_NOTES_MAX_TOTAL_BYTES = 16 * 1024;

const textEncoder = new TextEncoder();

/** 只保留能完整放下 maxBytes 的首个码点前缀，绝不切开代理对或 UTF-8 序列。 */
function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let used = 0;
  let end = 0;
  for (const char of text) {
    const bytes = textEncoder.encode(char).length;
    if (used + bytes > maxBytes) break;
    used += bytes;
    end += char.length;
  }
  return text.slice(0, end);
}

/** 输入按 created_at, note_id 升序；从最新一条向前收纳，超预算的旧条整条丢弃。 */
export function clampBotNotesToBudget(
  notes: ReadonlyArray<RoomBotNote>,
  maxBytes: number = BOT_NOTES_MAX_TOTAL_BYTES,
): ReadonlyArray<RoomBotNote> {
  if (maxBytes <= 0 || notes.length === 0) return notes.length === 0 ? notes : [];
  const total = notes.reduce((sum, note) => sum + utf8Bytes(note.text), 0);
  if (total <= maxBytes) return notes;
  const selected: Array<RoomBotNote> = [];
  let used = 0;
  for (let index = notes.length - 1; index >= 0; index -= 1) {
    const note = notes[index]!;
    const bytes = utf8Bytes(note.text);
    if (used + bytes <= maxBytes) {
      selected.push(note);
      used += bytes;
      continue;
    }
    if (selected.length === 0) {
      const truncated = truncateUtf8(note.text, maxBytes);
      if (truncated.length > 0) selected.push({ ...note, text: truncated });
    }
    break;
  }
  return selected.toReversed();
}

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
  return trimmed.slice(0, BOT_NOTE_MAX_CHARS).trimEnd();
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
  return clampBotNotesToBudget(rows.map(toNote));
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
