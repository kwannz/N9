// 职责：room_pins 的存取测试：作者保留、条数与字节上限拒绝、重启后从表恢复、空正文与超长正文被拒。
// 边界：用临时 SQLite 文件跑真实分支迁移，不启动 RoomService。
// 不变量：超过条数或总字节上限的追加被拒绝且不改表；同一房间读取顺序稳定；每条置顶都带作者。
import { assert, describe, it } from "@effect/vitest";
import { BotId, RoomId, type RoomMessageAuthor, type RoomPin } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
// oxlint-disable effecttsgo/node-builtin-import -- Tests create a real temporary SQLite file on the Node filesystem.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@t4tools/shared/nodeSqliteClient";

import { runMigrations } from "../persistence/Migrations.ts";
import {
  ROOM_PINS_MAX_BYTES,
  ROOM_PIN_MAX_COUNT,
  ROOM_PIN_MAX_TEXT_BYTES,
  appendRoomPin,
  checkRoomPinCapacity,
  readRoomPins,
} from "./roomPins.ts";

const roomId = RoomId.make("room:daily");
const redAuthor: RoomMessageAuthor = {
  kind: "bot",
  botId: BotId.make("bot:red"),
  name: "red",
};
const hostAuthor: RoomMessageAuthor = { kind: "human", name: "You" };

const withDatabase = <A, E>(
  file: string,
  use: Effect.Effect<A, E, SqlClient.SqlClient>,
): Effect.Effect<A, E | Error> => {
  const database = NodeSqliteClient.layer({ filename: file });
  return Effect.gen(function* () {
    yield* runMigrations();
    return yield* use;
  }).pipe(Effect.provide(database));
};

const tempFile = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t4-room-pins-"));
  return { dir, file: NodePath.join(dir, "statev2.sqlite") };
};

const pin = (index: number, overrides: Partial<RoomPin> = {}): RoomPin => ({
  pinId: `pin:${index}`,
  roomId,
  text: `pin ${index}`,
  author: index % 2 === 0 ? redAuthor : hostAuthor,
  createdAt: `2026-12-13T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
  ...overrides,
});

describe("room pins", () => {
  it.effect("keeps the author and restores pins after a restart", () =>
    Effect.gen(function* () {
      const db = tempFile();
      yield* withDatabase(
        db.file,
        Effect.gen(function* () {
          const first = yield* appendRoomPin(pin(0));
          assert.isTrue(first.ok);
          assert.strictEqual(first.ok && first.pin.author.kind, "bot");
          const second = yield* appendRoomPin(pin(1));
          assert.isTrue(second.ok);
          assert.strictEqual(second.ok && second.pin.author.name, "You");
        }),
      );
      yield* withDatabase(
        db.file,
        Effect.gen(function* () {
          const pins = yield* readRoomPins({ roomId });
          assert.deepStrictEqual(
            pins.map((entry) => [entry.pinId, entry.text, entry.author.kind]),
            [
              ["pin:0", "pin 0", "bot"],
              ["pin:1", "pin 1", "human"],
            ],
          );
        }),
      );
      NodeFS.rmSync(db.dir, { recursive: true, force: true });
    }),
  );

  it.effect("rejects empty, over-long, over-count and over-byte pins without writing", () =>
    withDatabase(
      ":memory:",
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* appendRoomPin(pin(0, { text: "   " })), {
          ok: false,
          reason: "empty",
        });
        assert.deepStrictEqual(
          yield* appendRoomPin(pin(0, { text: "x".repeat(ROOM_PIN_MAX_TEXT_BYTES + 1) })),
          { ok: false, reason: "too_long" },
        );
        assert.lengthOf(yield* readRoomPins({ roomId }), 0);

        for (let index = 0; index < ROOM_PIN_MAX_COUNT; index += 1) {
          const appended = yield* appendRoomPin(pin(index, { text: `item ${index}` }));
          assert.isTrue(appended.ok, `pin ${index} should fit`);
        }
        assert.deepStrictEqual(yield* appendRoomPin(pin(99, { text: "one too many" })), {
          ok: false,
          reason: "count",
        });
        assert.lengthOf(yield* readRoomPins({ roomId }), ROOM_PIN_MAX_COUNT);
      }),
    ),
  );

  it.effect("rejects a pin that would exceed the room's total byte budget", () =>
    withDatabase(
      ":memory:",
      Effect.gen(function* () {
        // Half the per-pin cap per entry: filling the byte budget takes fewer than the count cap.
        const text = "x".repeat(ROOM_PIN_MAX_TEXT_BYTES / 2);
        const fits = Math.floor(ROOM_PINS_MAX_BYTES / text.length);
        assert.isBelow(fits, ROOM_PIN_MAX_COUNT);
        for (let index = 0; index < fits; index += 1) {
          const appended = yield* appendRoomPin(pin(index, { text }));
          assert.isTrue(appended.ok);
        }
        assert.deepStrictEqual(yield* appendRoomPin(pin(fits, { text })), {
          ok: false,
          reason: "bytes",
        });
        assert.lengthOf(yield* readRoomPins({ roomId }), fits);
      }),
    ),
  );

  it.effect("capacity is a pure function of the current pins and the candidate text", () =>
    Effect.sync(() => {
      assert.isNull(checkRoomPinCapacity([], "hello"));
      assert.strictEqual(checkRoomPinCapacity([], "  "), "empty");
      assert.strictEqual(
        checkRoomPinCapacity([], "x".repeat(ROOM_PIN_MAX_TEXT_BYTES + 1)),
        "too_long",
      );
      assert.strictEqual(
        checkRoomPinCapacity(
          Array.from({ length: ROOM_PIN_MAX_COUNT }, (_, index) => pin(index)),
          "hello",
        ),
        "count",
      );
      assert.strictEqual(
        checkRoomPinCapacity([pin(0, { text: "x".repeat(ROOM_PINS_MAX_BYTES) })], "hello"),
        "bytes",
      );
    }),
  );
});
