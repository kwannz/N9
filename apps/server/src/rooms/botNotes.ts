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

interface InstanceNoteRow {
  readonly note_id: string;
  readonly room_id: string;
  readonly instance_id: string;
  readonly text: string;
  readonly source: "person" | "bot" | "seed";
  readonly created_at: string;
}

const instanceRowToBotNote = (row: InstanceNoteRow, botId: BotId): RoomBotNote => ({
  noteId: row.note_id,
  botId,
  text: row.text,
  source: row.source === "bot" ? "bot" : "person",
  createdAt: row.created_at,
});

/** Returns null when a proposed note has no usable text; over-long notes are cut, not rejected. */
export function normalizeBotNoteText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, BOT_NOTE_MAX_CHARS).trimEnd();
}

interface MemoryNoteRow {
  readonly note_id: string;
  readonly bot_id: string;
  readonly text: string;
  readonly source: "person" | "bot" | "seed";
  readonly created_at: string;
}

export interface InstanceNotePartitions {
  readonly roomNotes: ReadonlyArray<RoomBotNote>;
  readonly botNotes: ReadonlyArray<RoomBotNote>;
}

/** Bot-level memory is shared across rooms; each partition is budgeted independently from room-local notes. */
export const readBotMemoryNotes = Effect.fn("botNotes.readMemory")(function* (botId: BotId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<MemoryNoteRow>`
    SELECT note_id, bot_id, text, source, created_at
    FROM bot_memory_notes
    WHERE bot_id = ${botId}
    ORDER BY created_at ASC, note_id ASC
  `;
  return clampBotNotesToBudget(
    rows.map((row) => ({
      noteId: row.note_id,
      botId: row.bot_id as BotId,
      text: row.text,
      source: row.source === "bot" ? ("bot" as const) : ("person" as const),
      createdAt: row.created_at,
    })),
  );
});

export const readInstanceNotePartitions = Effect.fn("botNotes.readInstancePartitions")(
  function* (input: {
    readonly roomId: string;
    readonly instanceId: string;
    readonly botId?: BotId;
  }): Effect.fn.Return<InstanceNotePartitions, SqlError.SqlError, SqlClient.SqlClient> {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<InstanceNoteRow>`
      SELECT note_id, room_id, instance_id, text, source, created_at
      FROM room_instance_notes
      WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
      ORDER BY created_at, note_id
    `;
    const effectiveBotId = input.botId ?? (input.instanceId as BotId);
    const roomNotes = clampBotNotesToBudget(
      rows.map((row) => instanceRowToBotNote(row, effectiveBotId)),
    );
    const memberRows = yield* sql<{ readonly source_bot_id: string | null }>`
      SELECT source_bot_id FROM room_member_instances
      WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId}
      LIMIT 1
    `;
    const memoryBotId =
      memberRows[0] !== undefined && memberRows[0].source_bot_id !== null
        ? (memberRows[0].source_bot_id as BotId)
        : undefined;
    const botNotes = memoryBotId === undefined ? [] : yield* readBotMemoryNotes(memoryBotId);
    return { roomNotes, botNotes };
  },
);

export const readInstanceNotes = Effect.fn("botNotes.readInstance")(function* (input: {
  readonly roomId: string;
  readonly instanceId: string;
  readonly botId?: BotId;
}): Effect.fn.Return<ReadonlyArray<RoomBotNote>, SqlError.SqlError, SqlClient.SqlClient> {
  const partitions = yield* readInstanceNotePartitions(input);
  return [...partitions.roomNotes, ...partitions.botNotes];
});

const appendInstanceNote = Effect.fn("botNotes.appendInstance")(function* (input: {
  readonly noteId: string;
  readonly roomId: string;
  readonly instanceId: string;
  readonly botId?: BotId;
  readonly text: string;
  readonly source: "person" | "bot" | "seed";
  readonly createdAt: string;
}): Effect.fn.Return<
  { readonly note: RoomBotNote; readonly created: boolean },
  SqlError.SqlError,
  SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const effectiveBotId = input.botId ?? (input.instanceId as BotId);
  const text = normalizeBotNoteText(input.text);
  if (text === null) {
    return {
      note: {
        noteId: input.noteId,
        botId: effectiveBotId,
        text: "",
        source: input.source === "bot" ? "bot" : "person",
        createdAt: input.createdAt,
      },
      created: false,
    };
  }
  const existing = yield* sql<InstanceNoteRow>`
    SELECT note_id, room_id, instance_id, text, source, created_at
    FROM room_instance_notes
    WHERE room_id = ${input.roomId} AND instance_id = ${input.instanceId} AND text = ${text}
    LIMIT 1
  `;
  const found = existing[0];
  if (found !== undefined) {
    return { note: instanceRowToBotNote(found, effectiveBotId), created: false };
  }
  yield* sql`
    INSERT INTO room_instance_notes (note_id, room_id, instance_id, text, source, created_at)
    VALUES (${input.noteId}, ${input.roomId}, ${input.instanceId}, ${text}, ${input.source}, ${input.createdAt})
  `;
  return {
    note: {
      noteId: input.noteId,
      botId: effectiveBotId,
      text,
      source: input.source === "bot" ? "bot" : "person",
      createdAt: input.createdAt,
    },
    created: true,
  };
});

/** Compat wrapper over room_instance_notes keyed by instance_id (or template_id when legacy botId is passed). */
export const readBotNotes = Effect.fn("botNotes.read")(function* (input: {
  readonly botId: BotId;
}): Effect.fn.Return<ReadonlyArray<RoomBotNote>, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<InstanceNoteRow>`
    SELECT n.note_id, n.room_id, n.instance_id, n.text, n.source, n.created_at
    FROM room_instance_notes n
    LEFT JOIN room_member_instances rmi ON rmi.instance_id = n.instance_id
    WHERE n.instance_id = ${input.botId}
       OR rmi.template_id = ${input.botId}
       OR rmi.template_id = ${`tpl:legacy:${input.botId}`}
    ORDER BY n.created_at, n.note_id
  `;
  return clampBotNotesToBudget(rows.map((row) => instanceRowToBotNote(row, input.botId)));
});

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
  const instRows = yield* sql<{ readonly room_id: string; readonly instance_id: string }>`
    SELECT room_id, instance_id
    FROM room_member_instances
    WHERE instance_id = ${input.botId}
       OR template_id = ${input.botId}
       OR template_id = ${`tpl:legacy:${input.botId}`}
    ORDER BY joined_at ASC, instance_id ASC
    LIMIT 1
  `;
  const target = instRows[0];
  if (target === undefined) {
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
  return yield* appendInstanceNote({
    noteId: input.noteId,
    roomId: target.room_id,
    instanceId: target.instance_id,
    botId: input.botId,
    text: input.text,
    source: input.source,
    createdAt: input.createdAt,
  });
});

export const deleteBotNote = Effect.fn("botNotes.delete")(function* (input: {
  readonly botId: BotId;
  readonly noteId: string;
}): Effect.fn.Return<boolean, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly note_id: string }>`
    DELETE FROM room_instance_notes
    WHERE note_id = ${input.noteId}
      AND (
        instance_id = ${input.botId}
        OR instance_id IN (
          SELECT instance_id FROM room_member_instances
          WHERE template_id = ${input.botId}
             OR template_id = ${`tpl:legacy:${input.botId}`}
        )
      )
    RETURNING note_id
  `;
  return rows.length > 0;
});
