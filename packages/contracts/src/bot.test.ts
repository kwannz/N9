import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  Bot,
  BotAddNoteInput,
  BotCreateInput,
  BotNote,
  botContextBlockOf,
  botContextBlockRecord,
} from "./bot.ts";
import { BotTemplateSource } from "./botTemplate.ts";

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

const decodeBotTemplateSource = Schema.decodeSync(BotTemplateSource);

describe("BotCreateInput contract", () => {
  const spec = {
    persona: "Engineer",
    defaultModel: { instanceId: "n9", model: "deepseek-chat" },
    runtimeModeLimit: "approval-required",
    allowMcp: true,
    skills: [],
    seedNotes: [],
  };
  const decode = Schema.decodeUnknownSync(BotCreateInput);

  it("decodes template-based input", () => {
    const input = decode({ templateId: "tpl:1", pinnedVersion: 2, name: "Scout" });
    expect(input).toEqual({
      templateId: "tpl:1",
      pinnedVersion: 2,
      name: "Scout",
    });
  });

  it("decodes spec-based input", () => {
    const input = decode({ spec, name: "Scout", saveAsTemplate: true, templateName: "Squad" });
    expect(input).toEqual({
      spec,
      name: "Scout",
      saveAsTemplate: true,
      templateName: "Squad",
    });
  });

  it("rejects input carrying both templateId and spec", () => {
    expect(() => decode({ templateId: "tpl:1", spec, name: "Scout" })).toThrow();
  });

  it("rejects input carrying neither templateId nor spec", () => {
    expect(() => decode({ name: "Scout" })).toThrow();
  });

  it("decodes bot_snapshot template sources", () => {
    expect(decodeBotTemplateSource({ kind: "bot_snapshot" })).toEqual({
      kind: "bot_snapshot",
    });
  });
});
