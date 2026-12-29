// 职责：房间置顶记事 room_pins 的服务端存取：正文规范化、条数与字节上限校验、按房间读取。
// 边界：只碰 room_pins 表；作者由调用方给出（人直接写，bot 通过移交单的 pin 字段写），不解析模型输出。
// 不变量：超过条数或总字节上限的追加不改表；每条置顶正文非空且带作者；读取顺序按写入时间稳定。
import { BotId, RoomId, RoomMessageAuthor, type RoomPin } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { utf8Bytes } from "./roomContextBlock.ts";

const decodeAuthorJson = Schema.decodeUnknownOption(Schema.fromJsonString(RoomMessageAuthor));
const encodeAuthorJson = Schema.encodeSync(Schema.fromJsonString(RoomMessageAuthor));

/** 置顶是一本小本子：条数、单条字节与整本字节都设上限，超出即拒绝，不静默截断。 */
export const ROOM_PIN_MAX_COUNT = 20;
export const ROOM_PIN_MAX_TEXT_BYTES = 400;
export const ROOM_PINS_MAX_BYTES = 1024;

export type RoomPinRejection = "empty" | "too_long" | "count" | "bytes";

export type RoomPinAppendResult =
  | { readonly ok: true; readonly pin: RoomPin }
  | { readonly ok: false; readonly reason: RoomPinRejection };

const totalPinBytes = (pins: ReadonlyArray<RoomPin>): number =>
  pins.reduce((sum, pin) => sum + utf8Bytes(pin.text), 0);

/** Whether one more pin of `text` fits; pure so the routing path can fail before touching the table. */
export function checkRoomPinCapacity(
  pins: ReadonlyArray<RoomPin>,
  text: string,
): RoomPinRejection | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "empty";
  const bytes = utf8Bytes(trimmed);
  if (bytes > ROOM_PIN_MAX_TEXT_BYTES) return "too_long";
  if (pins.length >= ROOM_PIN_MAX_COUNT) return "count";
  if (totalPinBytes(pins) + bytes > ROOM_PINS_MAX_BYTES) return "bytes";
  return null;
}

interface PinRow {
  readonly pin_id: string;
  readonly room_id: string;
  readonly text: string;
  readonly author_kind: "human" | "bot";
  readonly author_name: string;
  readonly author_bot_id: string | null;
  readonly author_json: string | null;
  readonly created_at: string;
}

const authorOfRow = (row: PinRow): RoomMessageAuthor => {
  if (row.author_json !== null) {
    const decoded = decodeAuthorJson(row.author_json);
    if (Option.isSome(decoded)) return decoded.value;
  }
  return row.author_kind === "bot" && row.author_bot_id !== null
    ? { kind: "bot", botId: BotId.make(row.author_bot_id), name: row.author_name }
    : { kind: "human", name: row.author_name };
};

const pinOfRow = (row: PinRow): RoomPin => ({
  pinId: row.pin_id,
  roomId: RoomId.make(row.room_id),
  text: row.text,
  author: authorOfRow(row),
  createdAt: row.created_at,
});

export const readRoomPins = Effect.fn("roomPins.read")(function* (input: {
  readonly roomId: string;
}): Effect.fn.Return<ReadonlyArray<RoomPin>, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<PinRow>`
    SELECT pin_id, room_id, text, author_kind, author_name, author_bot_id, author_json, created_at
    FROM room_pins WHERE room_id = ${input.roomId}
    ORDER BY created_at, pin_id
  `;
  return rows.map(pinOfRow);
});

/**
 * Appends one pin inside the room's write lock. The capacity read and the insert share a
 * transaction so two writers cannot both pass a limit that only fits one.
 */
export const appendRoomPin = Effect.fn("roomPins.append")(function* (input: {
  readonly pinId: string;
  readonly roomId: RoomId;
  readonly text: string;
  readonly author: RoomMessageAuthor;
  readonly createdAt: string;
}): Effect.fn.Return<RoomPinAppendResult, SqlError.SqlError, SqlClient.SqlClient> {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const existing = yield* readRoomPins({ roomId: input.roomId });
      const rejection = checkRoomPinCapacity(existing, input.text);
      if (rejection !== null) return { ok: false as const, reason: rejection };
      const pin: RoomPin = {
        pinId: input.pinId,
        roomId: input.roomId,
        text: input.text.trim(),
        author: input.author,
        createdAt: input.createdAt,
      };
      const legacyBotId =
        pin.author.kind === "bot"
          ? "legacyBotId" in pin.author && pin.author.legacyBotId !== undefined
            ? pin.author.legacyBotId
            : (pin.author.botId ?? null)
          : null;
      const authorJson = encodeAuthorJson(pin.author);
      yield* sql`
        INSERT INTO room_pins (
          pin_id, room_id, text, author_kind, author_name, author_bot_id, author_json, created_at
        ) VALUES (
          ${pin.pinId}, ${input.roomId}, ${pin.text},
          ${pin.author.kind}, ${pin.author.name},
          ${legacyBotId}, ${authorJson}, ${pin.createdAt}
        )
      `;
      return { ok: true as const, pin };
    }),
  );
});
