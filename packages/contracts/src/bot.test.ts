import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { Bot, BotAddNoteInput, BotNote, botContextBlockOf, botContextBlockRecord } from "./bot.ts";

describe("bot contracts", () => {
  it("decodes Bot and BotNote", () => {
    const decodeBot = Schema.decodeUnknownSync(Bot);
    const bot = decodeBot({
      botId: "bot:1",
      name: "Scout",
      status: "active",
      templateId: "tpl:1",
      pinnedVersion: 1,
      baseline: {
        persona: "Engineer",
        defaultModel: { instanceId: "n9", model: "deepseek-chat" },
        runtimeModeLimit: "approval-required",
        allowMcp: true,
        skills: [],
        seedNotes: [],
      },
      overrides: {},
      standaloneThreadId: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    });
    expect(bot.botId).toBe("bot:1");
    const decodeNote = Schema.decodeUnknownSync(BotNote);
    expect(
      decodeNote({
        noteId: "n1",
        botId: "bot:1",
        text: "remember",
        source: "person",
        createdAt: "2026-01-01T00:00:00.000Z",
      }).text,
    ).toBe("remember");
    const record = botContextBlockRecord(
      { botId: "bot:1", name: "Scout", persona: "Engineer", text: "notes", blockHash: "abc" },
      "Scout",
    );
    expect(botContextBlockOf({ records: [record] })).toEqual({
      botId: "bot:1",
      name: "Scout",
      persona: "Engineer",
      text: "notes",
      blockHash: "abc",
    });
    expect(BotAddNoteInput).toBeDefined();
  });
});
