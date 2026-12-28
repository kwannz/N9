// 职责：保存每个 Bot 的暂停状态与技能、MCP 开关，以及每条成员线程上次同步到的开关版本，并计算同步差异。
// 边界：只读写 bot_controls、bot_thread_tools 两张附加表；不派发命令、不碰 bots 表，也不从 bot.json 读取。
// 不变量：两张表启动时按需建立且不进迁移账本，旧版 N9 忽略它们仍能打开同一个库；缺行等于未暂停、无开关；
//         同步只改 Bot 这次变动过的名字，线程上其他开关原样保留。
import { ThreadToolOverrides, type BotId, type ThreadId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const ToolOverridesJson = Schema.fromJsonString(ThreadToolOverrides);
const decodeStored = Schema.decodeUnknownOption(ToolOverridesJson);
const encodeStored = Schema.encodeSync(ToolOverridesJson);

export const decodeBotToolOverrides = (raw: string | null | undefined): ThreadToolOverrides =>
  Option.getOrElse(decodeStored(raw), () => ({}));

/** A fork migration would make every older build refuse the database, so these stay outside it. */
export const ensureBotControlTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_controls (
      bot_id TEXT PRIMARY KEY NOT NULL,
      paused INTEGER NOT NULL DEFAULT 0,
      tool_overrides_json TEXT NOT NULL DEFAULT '{}'
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS bot_thread_tools (
      thread_id TEXT PRIMARY KEY NOT NULL,
      tool_overrides_json TEXT NOT NULL
    )
  `;
});

export const saveBotPaused = Effect.fn("botControls.savePaused")(function* (
  botId: BotId,
  paused: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot_controls (bot_id, paused) VALUES (${botId}, ${paused ? 1 : 0})
    ON CONFLICT (bot_id) DO UPDATE SET paused = excluded.paused
  `;
});

export const saveBotToolOverrides = Effect.fn("botControls.saveToolOverrides")(function* (
  botId: BotId,
  overrides: ThreadToolOverrides,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot_controls (bot_id, tool_overrides_json) VALUES (${botId}, ${encodeStored(overrides)})
    ON CONFLICT (bot_id) DO UPDATE SET tool_overrides_json = excluded.tool_overrides_json
  `;
});

export const readSyncedToolOverrides = Effect.fn("botControls.readSyncedToolOverrides")(function* (
  threadId: ThreadId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly tool_overrides_json: string }>`
    SELECT tool_overrides_json FROM bot_thread_tools WHERE thread_id = ${threadId}
  `;
  return decodeBotToolOverrides(rows[0]?.tool_overrides_json);
});

export const saveSyncedToolOverrides = Effect.fn("botControls.saveSyncedToolOverrides")(function* (
  threadId: ThreadId,
  overrides: ThreadToolOverrides,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO bot_thread_tools (thread_id, tool_overrides_json)
    VALUES (${threadId}, ${encodeStored(overrides)})
    ON CONFLICT (thread_id) DO UPDATE SET tool_overrides_json = excluded.tool_overrides_json
  `;
});

type Switches = Readonly<Record<string, boolean>>;

function mergeSwitches(
  thread: Switches | undefined,
  synced: Switches | undefined,
  bot: Switches | undefined,
): Switches {
  const next = new Map(Object.entries(thread ?? {}));
  const before = new Map(Object.entries(synced ?? {}));
  const now = new Map(Object.entries(bot ?? {}));
  for (const name of new Set([...before.keys(), ...now.keys()])) {
    const wanted = now.get(name);
    if (wanted === before.get(name)) continue;
    if (wanted !== undefined) next.set(name, wanted);
    // Clearing the bot's switch leaves a value the person has since chosen in the thread.
    else if (next.get(name) === before.get(name)) next.delete(name);
  }
  return Object.fromEntries(next);
}

/** The thread's switches after taking in what the bot changed since the last sync. */
export function mergeBotToolOverrides(input: {
  readonly thread: ThreadToolOverrides | undefined;
  readonly synced: ThreadToolOverrides;
  readonly bot: ThreadToolOverrides;
}): ThreadToolOverrides {
  const { thread, synced, bot } = input;
  const mcpServers = mergeSwitches(thread?.mcpServers, synced.mcpServers, bot.mcpServers);
  const skills = mergeSwitches(thread?.skills, synced.skills, bot.skills);
  return {
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcpServers }),
    ...(Object.keys(skills).length === 0 ? {} : { skills }),
  };
}
