// 职责：验证 N9 Bot 文件夹与 SQLite 的双向同步、原子写回、路径防穿越、名称归一化与唯一冲突处理。
// 边界：全部使用临时 SQLite 与临时 botsRootDir；不读写仓库真实 n9-bots，不启动 provider 或真实编排。
// 核心不变量：恶意 slug 永远解析不到 root 之外；磁盘与 UI 的 SOUL.md/MEMORY.md 往返一致；其它历史文件原封不动。
// oxlint-disable effecttsgo/node-builtin-import -- Tests create real temporary directories and SQLite files on the Node filesystem.
import { assert, describe, it } from "@effect/vitest";
import { BotId, ProviderInstanceId, type ModelSelection } from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { runMigrations } from "../persistence/Migrations.ts";
import { testDatabase } from "./testDatabase.testkit.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { readBotNotes } from "./botNotes.ts";
import * as RoomService from "./RoomService.ts";
import {
  N9_BOT_MEMORY_HEADER,
  botRenameRetryDelayMs,
  createN9BotFileSyncState,
  formatN9BotMemory,
  isRetryableBotRenameError,
  isSafeBotSlug,
  normalizeN9BotName,
  parseN9BotMemory,
  renameWithRetry,
  resolveBotDirectory,
  resolveDefaultN9BotsRootDir,
  stableN9BotId,
  syncN9BotsFromDisk,
  N9_BOT_RENAME_RETRY_DELAYS_MS,
  N9_BOT_SYNCED_FILE_MAX_BYTES,
} from "./n9BotFiles.ts";

const model = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-5",
} as const satisfies ModelSelection;

const tempDir = (prefix: string) => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));

const writeText = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, "utf8");
};

const setMtime = (path: string, iso: string) => {
  const seconds = DateTime.toEpochMillis(DateTime.makeUnsafe(iso)) / 1000;
  NodeFS.utimesSync(path, seconds, seconds);
};

const writeSampleBotDir = (
  botsRoot: string,
  slug: string,
  input: {
    readonly id: string;
    readonly name: string;
    readonly agent: string;
    readonly avatar: string;
    readonly soul: string;
    readonly memory: string;
  },
) => {
  const directory = NodePath.join(botsRoot, slug);
  writeText(
    NodePath.join(directory, "bot.json"),
    `${JSON.stringify(
      { id: input.id, name: input.name, agent: input.agent, avatar: input.avatar, members: [] },
      null,
      2,
    )}\n`,
  );
  writeText(NodePath.join(directory, "SOUL.md"), input.soul);
  writeText(NodePath.join(directory, "MEMORY.md"), input.memory);
  writeText(NodePath.join(directory, "AGENTS.md"), "keep agents untouched\n");
  writeText(NodePath.join(directory, "memory", "journal", "note.md"), "keep memory untouched\n");
  return directory;
};

const sampleMemory = (fact: string) => `${N9_BOT_MEMORY_HEADER}- ${fact}\n`;
const futureIso = (iso: string, offsetMs: number): string =>
  DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(iso), { milliseconds: offsetMs }));

describe("n9 bot file path safety", () => {
  it.effect("property: arbitrary strings resolve only when they are safe direct child slugs", () =>
    Effect.sync(() => {
      const root = NodePath.join(NodeOS.tmpdir(), "n9-bots-root");
      const resolvedRoot = NodePath.resolve(root);
      fc.assert(
        fc.property(fc.string(), (slug) => {
          const resolved = resolveBotDirectory(root, slug);
          if (isSafeBotSlug(slug)) {
            assert.isNotNull(resolved);
            assert.strictEqual(NodePath.dirname(resolved!), resolvedRoot);
          } else {
            assert.isNull(resolved);
          }
        }),
      );
    }),
  );

  it.effect("property: traversal, separators, percent escapes and leading dots are rejected", () =>
    Effect.sync(() => {
      const root = NodePath.join(NodeOS.tmpdir(), "n9-bots-root");
      const malicious = [
        "",
        ".",
        "..",
        "../../etc",
        "../escape",
        "a/b",
        "a\\b",
        "%2e%2e",
        "a%2fb",
        ".hidden",
        ".claude",
        "..secret",
        "with space",
        " nul\0byte",
      ];
      for (const slug of malicious) {
        assert.isFalse(isSafeBotSlug(slug), slug);
        assert.isNull(resolveBotDirectory(root, slug), slug);
      }
      fc.assert(
        fc.property(
          fc.string({ minLength: 1, maxLength: 16 }),
          fc.string({ minLength: 1, maxLength: 16 }),
          (left, right) => {
            const attempts = [
              `../${left}`,
              `${left}/../${right}`,
              `${left}/${right}`,
              `${left}\\${right}`,
              `.${left}`,
              `%2e%2e${left}`,
              `%2f${left}`,
            ];
            for (const slug of attempts) {
              assert.isNull(resolveBotDirectory(root, slug), slug);
            }
          },
        ),
      );
    }),
  );

  it.effect("parses and formats MEMORY.md without losing plain lines", () =>
    Effect.sync(() => {
      const memory = `${N9_BOT_MEMORY_HEADER}- newest fact\nplain fact\n\n# Memory\n`;
      assert.deepStrictEqual(parseN9BotMemory(memory), ["newest fact", "plain fact"]);
      assert.strictEqual(
        formatN9BotMemory(["newest fact", "plain fact"]),
        `${N9_BOT_MEMORY_HEADER}- newest fact\n- plain fact\n`,
      );
      assert.strictEqual(normalizeN9BotName("  Bug   调查  "), "Bug_调查");
    }),
  );

  it.effect("property: bot ids starting with bot: stay verbatim and never double-prefix", () =>
    Effect.sync(() => {
      fc.assert(
        fc.property(fc.string({ minLength: 1, maxLength: 40 }), (rawId) => {
          const stable = stableN9BotId(rawId);
          if (rawId.startsWith("bot:")) {
            assert.strictEqual(stable, rawId);
          } else {
            assert.strictEqual(stable, `bot:n9:${rawId}`);
            assert.isFalse(stable.startsWith("bot:n9:bot:"));
          }
        }),
        { numRuns: 250 },
      );
    }),
  );

  it("default bots root prefers N9_BOTS_DIR, then baseDir's n9-bots", () => {
    const previous = process.env.N9_BOTS_DIR;
    const base = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bots-base-"));
    try {
      delete process.env.N9_BOTS_DIR;
      assert.strictEqual(
        resolveDefaultN9BotsRootDir({ baseDir: base }),
        NodePath.join(base, "n9-bots"),
      );
      const override = NodePath.join(base, "override-bots");
      process.env.N9_BOTS_DIR = override;
      assert.strictEqual(resolveDefaultN9BotsRootDir({ baseDir: base }), override);
    } finally {
      NodeFS.rmSync(base, { recursive: true, force: true });
      if (previous === undefined) delete process.env.N9_BOTS_DIR;
      else process.env.N9_BOTS_DIR = previous;
    }
  });

  it.effect("property: Windows rename retry delays are bounded and non-decreasing", () =>
    Effect.sync(() => {
      fc.assert(
        fc.property(fc.integer({ min: -5, max: 12 }), (failureIndex) => {
          const delay = botRenameRetryDelayMs(failureIndex);
          if (
            !Number.isInteger(failureIndex) ||
            failureIndex < 0 ||
            failureIndex >= N9_BOT_RENAME_RETRY_DELAYS_MS.length
          ) {
            assert.isNull(delay);
            return;
          }
          assert.strictEqual(delay, N9_BOT_RENAME_RETRY_DELAYS_MS[failureIndex]);
          assert.isAtLeast(delay!, 1);
          if (failureIndex > 0) assert.isAtLeast(delay!, botRenameRetryDelayMs(failureIndex - 1)!);
        }),
        { numRuns: 200 },
      );
      assert.isTrue(isRetryableBotRenameError({ code: "EPERM" }));
      assert.isTrue(isRetryableBotRenameError({ code: "EBUSY" }));
      assert.isFalse(isRetryableBotRenameError({ code: "ENOENT" }));
      assert.isFalse(isRetryableBotRenameError(new Error("not retryable")));
    }),
  );

  it.effect(
    "property: renameWithRetry retries only EPERM/EBUSY with short backoff and rethrows",
    () =>
      Effect.promise(async () => {
        await fc.assert(
          fc.asyncProperty(
            fc.array(fc.constantFrom("ok", "EPERM", "EBUSY", "ENOENT"), {
              minLength: 0,
              maxLength: 8,
            }),
            async (outcomes) => {
              const delays: Array<number> = [];
              let attempts = 0;
              let actualError: unknown = null;
              try {
                await renameWithRetry({
                  from: "temp",
                  to: "target",
                  rename: async () => {
                    const outcome = (outcomes[attempts] ?? "ok") as
                      | "ok"
                      | "EPERM"
                      | "EBUSY"
                      | "ENOENT";
                    attempts += 1;
                    if (outcome !== "ok")
                      throw Object.assign(new Error(outcome), { code: outcome });
                  },
                  sleep: async (ms) => {
                    delays.push(ms);
                  },
                });
              } catch (error) {
                actualError = error;
              }
              let expectedAttempts = 0;
              let expectedError = false;
              const expectedDelays: Array<number> = [];
              let failureIndex = 0;
              while (true) {
                const outcome = outcomes[expectedAttempts] ?? "ok";
                expectedAttempts += 1;
                if (outcome === "ok") break;
                if (outcome === "ENOENT") {
                  expectedError = true;
                  break;
                }
                const delay = N9_BOT_RENAME_RETRY_DELAYS_MS[failureIndex];
                if (delay === undefined) {
                  expectedError = true;
                  break;
                }
                expectedDelays.push(delay);
                failureIndex += 1;
              }
              assert.strictEqual(attempts, expectedAttempts);
              assert.strictEqual(actualError !== null, expectedError);
              assert.deepStrictEqual(delays, expectedDelays);
              assert.deepStrictEqual(delays, N9_BOT_RENAME_RETRY_DELAYS_MS.slice(0, delays.length));
            },
          ),
          { numRuns: 150, seed: 0x7e51_7e51 },
        );
      }),
  );
});

describe("n9 bot disk to SQLite sync", () => {
  it.effect("imports bot.json, SOUL.md and MEMORY.md and syncs newer disk edits", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-sync-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const sample = writeSampleBotDir(botsRoot, "bug-investigation", {
        id: "disk-uuid-1",
        name: "Bug 调查",
        agent: "antigravity",
        avatar: "mascot:H1",
        soul: "# Bug 调查\ninitial soul\n",
        memory: `${N9_BOT_MEMORY_HEADER}- first fact\nplain second fact\n`,
      });
      const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const state = createN9BotFileSyncState();
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-01T00:00:00.000Z",
        });
        const rows = yield* sql<{
          readonly bot_id: string;
          readonly name: string;
          readonly persona: string;
          readonly default_model_json: string;
          readonly runtime_mode_limit: string;
        }>`SELECT bot_id, name, persona, default_model_json, runtime_mode_limit FROM bots`;
        assert.lengthOf(rows, 1);
        assert.strictEqual(rows[0]!.bot_id, "bot:n9:disk-uuid-1");
        assert.strictEqual(rows[0]!.name, "Bug_调查");
        assert.strictEqual(rows[0]!.persona, "# Bug 调查\ninitial soul\n");
        assert.strictEqual(
          rows[0]!.default_model_json,
          JSON.stringify({
            instanceId: "antigravity",
            model: "gemini-2.5-pro",
          }),
        );
        assert.strictEqual(rows[0]!.runtime_mode_limit, "approval-required");
        const metadata = state.metadata.get(BotId.make("bot:n9:disk-uuid-1"));
        assert.deepStrictEqual(metadata, {
          sourceDir: "bug-investigation",
          agentHint: "antigravity",
          avatar: "mascot:H1",
        });
        const notes = yield* readBotNotes({ botId: BotId.make("bot:n9:disk-uuid-1") });
        assert.deepStrictEqual(
          notes.map((note) => note.text),
          ["plain second fact", "first fact"],
        );

        writeText(NodePath.join(sample, "SOUL.md"), "# Bug 调查\nexternal soul edit\n");
        writeText(
          NodePath.join(sample, "MEMORY.md"),
          `${N9_BOT_MEMORY_HEADER}- external newest fact\n- first fact\nplain second fact\n`,
        );
        setMtime(NodePath.join(sample, "SOUL.md"), "2026-01-03T00:00:00.000Z");
        setMtime(NodePath.join(sample, "MEMORY.md"), "2026-01-03T00:00:00.000Z");
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-04T00:00:00.000Z",
        });
        const [updated] = yield* sql<{ readonly persona: string }>`
          SELECT persona FROM bots WHERE bot_id = 'bot:n9:disk-uuid-1'
        `;
        assert.strictEqual(updated?.persona, "# Bug 调查\nexternal soul edit\n");
        const updatedNotes = yield* readBotNotes({ botId: BotId.make("bot:n9:disk-uuid-1") });
        assert.deepStrictEqual(
          updatedNotes.map((note) => note.text),
          ["plain second fact", "first fact", "external newest fact"],
        );

        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-05T00:00:00.000Z",
        });
        const stableNotes = yield* readBotNotes({ botId: BotId.make("bot:n9:disk-uuid-1") });
        assert.lengthOf(stableNotes, 3);
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(sample, "AGENTS.md"), "utf8"),
          "keep agents untouched\n",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(sample, "memory", "journal", "note.md"), "utf8"),
          "keep memory untouched\n",
        );
      }).pipe(
        Effect.provide(database),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("imports a bot.json carrying a bot: id verbatim instead of double-prefixing", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-prefixed-");
      const botsRoot = NodePath.join(work, "n9-bots");
      writeSampleBotDir(botsRoot, "prefixed", {
        id: "bot:existing-id",
        name: "Prefixed",
        agent: "pi",
        avatar: "mascot:P1",
        soul: "prefixed soul\n",
        memory: sampleMemory("prefixed fact"),
      });
      const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const state = createN9BotFileSyncState();
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-01T00:00:00.000Z",
        });
        const rows = yield* sql<{ readonly bot_id: string; readonly name: string }>`
          SELECT bot_id, name FROM bots
        `;
        assert.deepStrictEqual(
          rows.map((row) => [row.bot_id, row.name]),
          [["bot:existing-id", "Prefixed"]],
        );
        assert.deepStrictEqual(
          state.metadata.get(BotId.make("bot:existing-id"))?.sourceDir,
          "prefixed",
        );
        assert.isUndefined(state.metadata.get(BotId.make("bot:n9:bot:existing-id")));
      }).pipe(
        Effect.provide(database),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("adopts an existing same-name bot and suffixes duplicate disk names", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-conflict-");
      const botsRoot = NodePath.join(work, "n9-bots");
      writeSampleBotDir(botsRoot, "bug-dir", {
        id: "disk-uuid-2",
        name: "Bug 调查",
        agent: "codex",
        avatar: "mascot:H2",
        soul: "disk soul\n",
        memory: sampleMemory("adopted fact"),
      });
      writeSampleBotDir(botsRoot, "dup-a", {
        id: "dup-a-id",
        name: "Dup Name",
        agent: "pi",
        avatar: "mascot:A1",
        soul: "dup a\n",
        memory: sampleMemory("a fact"),
      });
      writeSampleBotDir(botsRoot, "dup-b", {
        id: "dup-b-id",
        name: "Dup Name",
        agent: "pi",
        avatar: "mascot:A2",
        soul: "dup b\n",
        memory: sampleMemory("b fact"),
      });
      const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit, created_at, updated_at
          ) VALUES (
            'bot:manual', 'Bug_调查', 'bug_调查', 'old persona',
            '{"instanceId":"n9","model":"deepseek-chat"}', 'full-access',
            '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'
          )
        `;
        const state = createN9BotFileSyncState();
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-01T00:00:00.000Z",
        });
        const rows = yield* sql<{
          readonly bot_id: string;
          readonly name: string;
          readonly persona: string;
        }>`SELECT bot_id, name, persona FROM bots ORDER BY name_key`;
        assert.deepStrictEqual(
          rows.map((row) => [row.bot_id, row.name]),
          [
            ["bot:manual", "Bug_调查"],
            ["bot:n9:dup-a-id", "Dup_Name"],
            ["bot:n9:dup-b-id", "Dup_Name_2"],
          ],
        );
        assert.strictEqual(rows[0]!.persona, "disk soul\n");
        const metadata = state.metadata.get(BotId.make("bot:manual"));
        assert.strictEqual(metadata?.sourceDir, "bug-dir");
        const notes = yield* readBotNotes({ botId: BotId.make("bot:manual") });
        assert.deepStrictEqual(
          notes.map((note) => note.text),
          ["adopted fact"],
        );
      }).pipe(
        Effect.provide(database),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );
});

describe("n9 bot UI and disk writeback", () => {
  it.effect(
    "round-trips persona and notes with SOUL.md and MEMORY.md while leaving other files untouched",
    () =>
      Effect.gen(function* () {
        const work = tempDir("n9-bot-ui-");
        const botsRoot = NodePath.join(work, "n9-bots");
        const sample = writeSampleBotDir(botsRoot, "bug-investigation", {
          id: "disk-uuid-3",
          name: "Bug 调查",
          agent: "antigravity",
          avatar: "mascot:H1",
          soul: "initial soul\n",
          memory: `${N9_BOT_MEMORY_HEADER}- existing fact\n`,
        });
        const agentsBefore = NodeFS.readFileSync(NodePath.join(sample, "AGENTS.md"), "utf8");
        const memoryNoteBefore = NodeFS.readFileSync(
          NodePath.join(sample, "memory", "journal", "note.md"),
          "utf8",
        );
        const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
        const secureRandom = Layer.succeed(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
        );
        const threads = Layer.succeed(
          ThreadManagementService.ThreadManagementService,
          {} as ThreadManagementService.ThreadManagementService["Service"],
        );
        const roomLayer = RoomService.layerWithOptions({ botsRootDir: botsRoot }).pipe(
          Layer.provide(database),
          Layer.provide(secureRandom),
          Layer.provide(threads),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(ProviderRegistry.layerEmpty),
        );
        yield* Effect.gen(function* () {
          yield* runMigrations();
          const rooms = yield* RoomService.RoomService;
          const listed = yield* rooms.listBots();
          assert.lengthOf(listed.bots, 1);
          const bot = listed.bots[0]!;
          assert.strictEqual(bot.name, "Bug_调查");
          assert.strictEqual(bot.sourceDir, "bug-investigation");
          assert.strictEqual(bot.agentHint, "antigravity");
          assert.strictEqual(bot.avatar, "mascot:H1");

          const updatedPersona = yield* rooms.updateBot({
            botId: bot.id,
            persona: "# 新人格\n由 UI 修改\n",
          });
          assert.strictEqual(updatedPersona.persona, "# 新人格\n由 UI 修改\n");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(sample, "SOUL.md"), "utf8"),
            "# 新人格\n由 UI 修改\n",
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(sample, "AGENTS.md"), "utf8"),
            agentsBefore,
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(sample, "memory", "journal", "note.md"), "utf8"),
            memoryNoteBefore,
          );

          const note = yield* rooms.addBotNote({
            botId: bot.id,
            text: "UI 记事一",
            source: "person",
          });
          let memoryText = NodeFS.readFileSync(NodePath.join(sample, "MEMORY.md"), "utf8");
          assert.isTrue(memoryText.startsWith(N9_BOT_MEMORY_HEADER));
          assert.include(memoryText, "- UI 记事一\n");
          assert.include(memoryText, "- existing fact\n");
          assert.isBelow(memoryText.indexOf("- UI 记事一"), memoryText.indexOf("- existing fact"));

          yield* rooms.updateBotNote({
            botId: bot.id,
            noteId: note.noteId,
            text: "UI 记事二",
          });
          memoryText = NodeFS.readFileSync(NodePath.join(sample, "MEMORY.md"), "utf8");
          assert.include(memoryText, "- UI 记事二\n");
          assert.notInclude(memoryText, "- UI 记事一\n");

          yield* rooms.removeBotNote({ botId: bot.id, noteId: note.noteId });
          memoryText = NodeFS.readFileSync(NodePath.join(sample, "MEMORY.md"), "utf8");
          assert.notInclude(memoryText, "- UI 记事二\n");
          assert.include(memoryText, "- existing fact\n");

          const renamed = yield* rooms.updateBot({ botId: bot.id, name: "Bug_调查_改" });
          assert.strictEqual(renamed.name, "Bug_调查_改");
          const botJson = JSON.parse(
            NodeFS.readFileSync(NodePath.join(sample, "bot.json"), "utf8"),
          ) as Record<string, unknown>;
          assert.strictEqual(botJson.name, "Bug_调查_改");
          assert.strictEqual(botJson.id, "disk-uuid-3");
          assert.strictEqual(botJson.agent, "antigravity");
          assert.strictEqual(botJson.avatar, "mascot:H1");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(sample, "AGENTS.md"), "utf8"),
            agentsBefore,
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(sample, "memory", "journal", "note.md"), "utf8"),
            memoryNoteBefore,
          );

          writeText(NodePath.join(sample, "SOUL.md"), "external soul\n");
          writeText(
            NodePath.join(sample, "MEMORY.md"),
            `${N9_BOT_MEMORY_HEADER}- external fact\n- existing fact\n`,
          );
          setMtime(NodePath.join(sample, "SOUL.md"), "2099-01-01T00:00:00.000Z");
          setMtime(NodePath.join(sample, "MEMORY.md"), "2099-01-01T00:00:00.000Z");
          const synced = yield* rooms.listBots();
          const syncedBot = synced.bots.find((candidate) => candidate.id === bot.id);
          assert.strictEqual(syncedBot?.persona, "external soul\n");
          const notes = yield* rooms.listBotNotes(bot.id);
          assert.include(
            notes.map((entry) => entry.text),
            "external fact",
          );
          assert.lengthOf(
            notes.filter((entry) => entry.text === "existing fact"),
            1,
          );

          // A pre-existing folder with the desired slug forces createBot to pick a unique slug.
          writeText(NodePath.join(botsRoot, "red", "keep.txt"), "existing dir\n");
          const created = yield* rooms.createBot({
            name: "red",
            persona: "# Red\n",
            defaultModel: model,
            runtimeModeLimit: "full-access",
          });
          assert.strictEqual(created.sourceDir, "red-2");
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(botsRoot, "red", "keep.txt"), "utf8"),
            "existing dir\n",
          );
          const createdDir = NodePath.join(botsRoot, "red-2");
          assert.isTrue(NodeFS.existsSync(NodePath.join(createdDir, "bot.json")));
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(createdDir, "SOUL.md"), "utf8"),
            "# Red\n",
          );
          assert.strictEqual(
            NodeFS.readFileSync(NodePath.join(createdDir, "MEMORY.md"), "utf8"),
            N9_BOT_MEMORY_HEADER,
          );
          const createdJson = JSON.parse(
            NodeFS.readFileSync(NodePath.join(createdDir, "bot.json"), "utf8"),
          ) as Record<string, unknown>;
          assert.strictEqual(createdJson.id, created.id);
          assert.strictEqual(createdJson.name, "red");
          assert.strictEqual(createdJson.agent, "claude");
        }).pipe(
          Effect.provide(Layer.merge(database, roomLayer)),
          Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
        );
      }),
  );
});

describe("n9 bot sync security, watermarks, and bidirectional notes", () => {
  const buildRoomLayer = (work: string, botsRoot: string) => {
    const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
    const secureRandom = Layer.succeed(
      SecureRandom.SecureRandom,
      SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size))),
    );
    const threads = Layer.succeed(
      ThreadManagementService.ThreadManagementService,
      {} as ThreadManagementService.ThreadManagementService["Service"],
    );
    const roomLayer = RoomService.layerWithOptions({ botsRootDir: botsRoot }).pipe(
      Layer.provide(database),
      Layer.provide(secureRandom),
      Layer.provide(threads),
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(ProviderRegistry.layerEmpty),
    );
    return { database, roomLayer };
  };

  it.effect("refuses to read a symlinked SOUL.md and keeps the existing persona", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-symlink-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const sample = writeSampleBotDir(botsRoot, "symlinked", {
        id: "symlink-id",
        name: "Symlink Bot",
        agent: "pi",
        avatar: "",
        soul: "real persona\n",
        memory: sampleMemory("safe fact"),
      });
      const secret = NodePath.join(work, "outside-secret.md");
      writeText(secret, "TOP SECRET SOUL\n");
      const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const state = createN9BotFileSyncState();
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-01T00:00:00.000Z",
        });
        NodeFS.rmSync(NodePath.join(sample, "SOUL.md"));
        NodeFS.symlinkSync(secret, NodePath.join(sample, "SOUL.md"));
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-02T00:00:00.000Z",
        });
        const [row] = yield* sql<{ readonly persona: string }>`
          SELECT persona FROM bots WHERE bot_id = 'bot:n9:symlink-id'
        `;
        assert.strictEqual(row?.persona, "real persona\n");
        assert.notInclude(row?.persona ?? "", "TOP SECRET");
      }).pipe(
        Effect.provide(database),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("keeps the previous synced mtime watermark when a bot folder sync fails", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-failure-watermark-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const sample = writeSampleBotDir(botsRoot, "retry-bot", {
        id: "retry-id",
        name: "Retry Bot",
        agent: "pi",
        avatar: "",
        soul: "old soul\n",
        memory: sampleMemory("first fact"),
      });
      const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const state = createN9BotFileSyncState();
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-01T00:00:00.000Z",
        });
        const syncedBefore = new Map(state.syncedMtimes);
        const soulPath = NodePath.join(sample, "SOUL.md");
        writeText(soulPath, "new soul\n");
        setMtime(soulPath, "2099-01-01T00:00:00.000Z");
        yield* sql`
          CREATE TRIGGER fail_bots_update BEFORE UPDATE ON bots
          BEGIN SELECT RAISE(ABORT, 'simulated bot update failure'); END
        `;
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-02T00:00:00.000Z",
        });
        const [failed] = yield* sql<{ readonly persona: string }>`
          SELECT persona FROM bots WHERE bot_id = 'bot:n9:retry-id'
        `;
        assert.strictEqual(failed?.persona, "old soul\n");
        assert.deepStrictEqual(state.syncedMtimes, syncedBefore);
        yield* sql`DROP TRIGGER fail_bots_update`;
        yield* syncN9BotsFromDisk({
          botsRootDir: botsRoot,
          state,
          now: "2026-01-03T00:00:00.000Z",
        });
        const [recovered] = yield* sql<{ readonly persona: string }>`
          SELECT persona FROM bots WHERE bot_id = 'bot:n9:retry-id'
        `;
        assert.strictEqual(recovered?.persona, "new soul\n");
      }).pipe(
        Effect.provide(database),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect(
    "syncs disk before createBot so an existing same-name folder is not renamed to _2",
    () =>
      Effect.gen(function* () {
        const work = tempDir("n9-bot-create-sync-");
        const botsRoot = NodePath.join(work, "n9-bots");
        writeSampleBotDir(botsRoot, "red", {
          id: "disk-red",
          name: "red",
          agent: "pi",
          avatar: "mascot:R1",
          soul: "disk red\n",
          memory: sampleMemory("disk fact"),
        });
        const { database, roomLayer } = buildRoomLayer(work, botsRoot);
        yield* Effect.gen(function* () {
          yield* runMigrations();
          const rooms = yield* RoomService.RoomService;
          const conflict = yield* rooms
            .createBot({
              name: "red",
              persona: "new red",
              defaultModel: model,
              runtimeModeLimit: "full-access",
            })
            .pipe(Effect.flip);
          assert.strictEqual(conflict.code, "conflict");
          const listed = yield* rooms.listBots();
          assert.deepStrictEqual(
            listed.bots.map((bot) => [bot.name, bot.sourceDir]),
            [["red", "red"]],
          );
          assert.isFalse(NodeFS.existsSync(NodePath.join(botsRoot, "red-2")));
          const botJson = JSON.parse(
            NodeFS.readFileSync(NodePath.join(botsRoot, "red", "bot.json"), "utf8"),
          ) as Record<string, unknown>;
          assert.strictEqual(botJson.id, "disk-red");
          assert.strictEqual(botJson.name, "red");
        }).pipe(
          Effect.provide(Layer.merge(database, roomLayer)),
          Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
        );
      }),
  );

  it.effect("updateBot syncs an external SOUL.md before advancing updated_at", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-update-sync-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const sample = writeSampleBotDir(botsRoot, "external-bot", {
        id: "external-id",
        name: "External",
        agent: "pi",
        avatar: "mascot:E1",
        soul: "external soul\n",
        memory: sampleMemory("external fact"),
      });
      setMtime(NodePath.join(sample, "SOUL.md"), "2026-06-01T00:00:00.000Z");
      const { database, roomLayer } = buildRoomLayer(work, botsRoot);
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const sql = yield* SqlClient.SqlClient;
        const botId = BotId.make("bot:n9:external-id");
        yield* sql`
          INSERT INTO bots (
            bot_id, name, name_key, persona, default_model_json, runtime_mode_limit,
            created_at, updated_at
          ) VALUES (
            ${botId}, 'External', 'external', 'old db soul\n', ${JSON.stringify(model)},
            'full-access', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
          )
        `;
        const rooms = yield* RoomService.RoomService;
        const updated = yield* rooms.updateBot({ botId, name: "Renamed" });
        assert.strictEqual(updated.name, "Renamed");
        assert.strictEqual(updated.persona, "external soul\n");
        const [row] = yield* sql<{ readonly persona: string; readonly name: string }>`
          SELECT persona, name FROM bots WHERE bot_id = ${botId}
        `;
        assert.strictEqual(row?.persona, "external soul\n");
        assert.strictEqual(row?.name, "Renamed");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(sample, "SOUL.md"), "utf8"),
          "external soul\n",
        );
        const botJson = JSON.parse(
          NodeFS.readFileSync(NodePath.join(sample, "bot.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.strictEqual(botJson.name, "Renamed");
        assert.strictEqual(botJson.id, "external-id");

        writeText(NodePath.join(sample, "SOUL.md"), "second external\n");
        setMtime(NodePath.join(sample, "SOUL.md"), "2099-01-01T00:00:00.000Z");
        const explicit = yield* rooms.updateBot({ botId, persona: "explicit soul\n" });
        assert.strictEqual(explicit.persona, "explicit soul\n");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(sample, "SOUL.md"), "utf8"),
          "explicit soul\n",
        );
      }).pipe(
        Effect.provide(Layer.merge(database, roomLayer)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect(
    "short-circuits unchanged mtimes with zero reads and SQL and advances memory watermarks",
    () =>
      Effect.gen(function* () {
        const work = tempDir("n9-bot-watermark-");
        const botsRoot = NodePath.join(work, "n9-bots");
        const sample = writeSampleBotDir(botsRoot, "watermark", {
          id: "watermark-id",
          name: "Watermark Bot",
          agent: "pi",
          avatar: "",
          soul: "original soul\n",
          memory: `${N9_BOT_MEMORY_HEADER}- first fact\nplain second fact\n`,
        });
        const database = testDatabase(NodePath.join(work, "statev2.sqlite"));
        yield* Effect.gen(function* () {
          yield* runMigrations();
          const sql = yield* SqlClient.SqlClient;
          const state = createN9BotFileSyncState();
          yield* syncN9BotsFromDisk({
            botsRootDir: botsRoot,
            state,
            now: "2026-01-01T00:00:00.000Z",
          });
          const noteTexts = () =>
            readBotNotes({ botId: BotId.make("bot:n9:watermark-id") }).pipe(
              Effect.map((notes) => notes.map((note) => note.text)),
            );
          assert.deepStrictEqual(yield* noteTexts(), ["plain second fact", "first fact"]);

          const soulPath = NodePath.join(sample, "SOUL.md");
          const memoryPath = NodePath.join(sample, "MEMORY.md");
          const soulStat = NodeFS.statSync(soulPath);
          const memoryStat = NodeFS.statSync(memoryPath);
          writeText(soulPath, "changed without mtime change\n");
          writeText(memoryPath, `${N9_BOT_MEMORY_HEADER}- should not be read\n`);
          NodeFS.utimesSync(soulPath, soulStat.atimeMs / 1000, soulStat.mtimeMs / 1000);
          NodeFS.utimesSync(memoryPath, memoryStat.atimeMs / 1000, memoryStat.mtimeMs / 1000);
          // Same mtime watermark: no readFile and no SQL, so the tampered content is ignored.
          yield* syncN9BotsFromDisk({
            botsRootDir: botsRoot,
            state,
            now: "2026-01-02T00:00:00.000Z",
          });
          const [unchanged] = yield* sql<{ readonly persona: string }>`
          SELECT persona FROM bots WHERE bot_id = 'bot:n9:watermark-id'
        `;
          assert.strictEqual(unchanged?.persona, "original soul\n");
          assert.deepStrictEqual(yield* noteTexts(), ["plain second fact", "first fact"]);

          // A real memory mtime change whose lines all already exist advances the watermark even though no note row is added.
          writeText(memoryPath, `${N9_BOT_MEMORY_HEADER}- first fact\nplain second fact\n`);
          setMtime(memoryPath, "2026-02-01T00:00:00.000Z");
          yield* syncN9BotsFromDisk({
            botsRootDir: botsRoot,
            state,
            now: "2026-02-02T00:00:00.000Z",
          });
          assert.deepStrictEqual(yield* noteTexts(), ["plain second fact", "first fact"]);
          yield* sql`DROP TABLE bots`;
          yield* syncN9BotsFromDisk({
            botsRootDir: botsRoot,
            state,
            now: "2026-02-03T00:00:00.000Z",
          });
        }).pipe(
          Effect.provide(database),
          Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
        );
      }),
  );

  it.effect("property: UI note edits and external restores never collide on primary keys", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-pk-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const sample = writeSampleBotDir(botsRoot, "pk-bot", {
        id: "pk-id",
        name: "PK Bot",
        agent: "pi",
        avatar: "",
        soul: "soul\n",
        memory: sampleMemory("initial fact"),
      });
      const { database, roomLayer } = buildRoomLayer(work, botsRoot);
      const samples = fc.sample(
        fc.tuple(fc.stringMatching(/^[a-z]{1,10}$/u), fc.stringMatching(/^[a-z]{1,10}$/u)),
        { numRuns: 250, seed: 0x51a7_2501 },
      );
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const rooms = yield* RoomService.RoomService;
        const listed = yield* rooms.listBots();
        const bot = listed.bots[0]!;
        const memoryPath = NodePath.join(sample, "MEMORY.md");
        for (const [index, [originalPart, editedPart]] of samples.entries()) {
          const original = `original-${index}-${originalPart}`;
          const edited = `edited-${index}-${editedPart}`;
          writeText(memoryPath, `${N9_BOT_MEMORY_HEADER}- ${original}\n`);
          setMtime(memoryPath, futureIso("2099-01-01T00:00:00.000Z", index * 3_000));
          yield* rooms.listBots();
          const before = yield* rooms.listBotNotes(bot.id);
          const existing = before.find((note) => note.text === original);
          assert.isDefined(existing, `original ${original}`);
          yield* rooms.updateBotNote({
            botId: bot.id,
            noteId: existing!.noteId,
            text: edited,
          });
          writeText(memoryPath, `${N9_BOT_MEMORY_HEADER}- ${original}\n`);
          setMtime(memoryPath, futureIso("2099-01-02T00:00:00.000Z", index * 3_000));
          yield* rooms.listBots();
          const after = yield* rooms.listBotNotes(bot.id);
          assert.deepStrictEqual(
            after.map((note) => note.text),
            [original],
            `cycle ${index}`,
          );
        }
      }).pipe(
        Effect.provide(Layer.merge(database, roomLayer)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("property: external line deletions stay deleted through resync and UI writeback", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-delete-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const sample = writeSampleBotDir(botsRoot, "delete-bot", {
        id: "delete-id",
        name: "Delete Bot",
        agent: "pi",
        avatar: "",
        soul: "soul\n",
        memory: sampleMemory("initial fact"),
      });
      const { database, roomLayer } = buildRoomLayer(work, botsRoot);
      const cases = fc.sample(
        fc.tuple(
          fc.array(fc.stringMatching(/^[a-z]{2,8}$/u), { minLength: 2, maxLength: 4 }),
          fc.integer({ min: 0, max: 3 }),
        ),
        { numRuns: 250, seed: 0x51a7_2502 },
      );
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const rooms = yield* RoomService.RoomService;
        const listed = yield* rooms.listBots();
        const bot = listed.bots[0]!;
        const memoryPath = NodePath.join(sample, "MEMORY.md");
        for (const [index, [parts, dropSeed]] of cases.entries()) {
          const notes = parts.map((part, offset) => `note-${index}-${offset}-${part}`);
          const dropIndex = dropSeed % notes.length;
          const kept = notes.filter((_, offset) => offset !== dropIndex);
          const dropped = notes[dropIndex]!;
          writeText(
            memoryPath,
            `${N9_BOT_MEMORY_HEADER}## Notes\n${notes.map((note) => `- ${note}`).join("\n")}\n`,
          );
          setMtime(memoryPath, futureIso("2099-02-01T00:00:00.000Z", index * 4_000));
          yield* rooms.listBots();
          const synced = yield* rooms.listBotNotes(bot.id);
          assert.sameMembers(
            synced.map((note) => note.text),
            notes,
            `initial ${index}`,
          );

          writeText(
            memoryPath,
            `${N9_BOT_MEMORY_HEADER}## Notes\n${kept.map((note) => `- ${note}`).join("\n")}\n`,
          );
          setMtime(memoryPath, futureIso("2099-02-02T00:00:00.000Z", index * 4_000));
          yield* rooms.listBots();
          const afterDelete = yield* rooms.listBotNotes(bot.id);
          assert.sameMembers(
            afterDelete.map((note) => note.text),
            kept,
            `deleted ${index}`,
          );
          assert.notInclude(
            afterDelete.map((note) => note.text),
            dropped,
          );

          const added = `added-${index}\nfolded`;
          const addedNote = yield* rooms.addBotNote({
            botId: bot.id,
            text: added,
            source: "person",
          });
          assert.strictEqual(addedNote.text, `added-${index} folded`);
          const disk = NodeFS.readFileSync(memoryPath, "utf8");
          assert.include(disk, "## Notes");
          assert.include(disk, `- added-${index} folded\n`);
          for (const note of kept) assert.include(disk, `- ${note}\n`);
          assert.notInclude(disk, `- ${dropped}\n`);
          const finalNotes = yield* rooms.listBotNotes(bot.id);
          assert.notInclude(
            finalNotes.map((note) => note.text),
            dropped,
          );
          assert.include(
            finalNotes.map((note) => note.text),
            addedNote.text,
          );
        }
      }).pipe(
        Effect.provide(Layer.merge(database, roomLayer)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("never writes over a file it could not read, nor imports the bot twice", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-broken-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const { database, roomLayer } = buildRoomLayer(work, botsRoot);
      const folder = writeSampleBotDir(botsRoot, "broken-bot", {
        id: "broken-id",
        name: "Broken",
        agent: "pi",
        avatar: "",
        soul: "soul\n",
        memory: sampleMemory("kept fact"),
      });
      const whole = NodeFS.readFileSync(NodePath.join(folder, "bot.json"), "utf8");
      const cases = [
        { fileName: "bot.json", bytes: Buffer.from(whole.slice(0, -4)) },
        { fileName: "MEMORY.md", bytes: Buffer.from([0x2d, 0x20, 0xc4, 0xe3, 0xba, 0xc3, 0x0a]) },
        { fileName: "MEMORY.md", bytes: Buffer.alloc(N9_BOT_SYNCED_FILE_MAX_BYTES + 1, "- a\n") },
        { fileName: "SOUL.md", bytes: Buffer.from([0xff, 0xfe, 0x41, 0x00]) },
      ];
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const rooms = yield* RoomService.RoomService;
        const bot = (yield* rooms.listBots()).bots[0]!;
        for (const [index, { fileName, bytes }] of cases.entries()) {
          const path = NodePath.join(folder, fileName);
          const before = NodeFS.readFileSync(path);
          NodeFS.writeFileSync(path, bytes);
          setMtime(path, futureIso("2099-01-01T00:00:00.000Z", index * 4_000));
          yield* syncN9BotsFromDisk({
            botsRootDir: botsRoot,
            state: createN9BotFileSyncState(),
            now: "2099-01-01T00:00:00.000Z",
          });
          yield* rooms.updateBot({
            botId: bot.id,
            name: `Renamed_${index}`,
            persona: `persona ${index}`,
          });
          yield* rooms.addBotNote({ botId: bot.id, text: `note ${index}`, source: "bot" });
          assert.isTrue(NodeFS.readFileSync(path).equals(bytes), `${index} ${fileName}`);
          assert.lengthOf((yield* rooms.listBots()).bots, 1);
          NodeFS.writeFileSync(path, before);
        }
      }).pipe(
        Effect.provide(Layer.merge(database, roomLayer)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect("keeps the whole of a line too long for a note when it writes MEMORY.md", () =>
    Effect.gen(function* () {
      const work = tempDir("n9-bot-long-");
      const botsRoot = NodePath.join(work, "n9-bots");
      const { database, roomLayer } = buildRoomLayer(work, botsRoot);
      const longLine = "long ".repeat(1_000).trim();
      const folder = writeSampleBotDir(botsRoot, "long-bot", {
        id: "long-id",
        name: "Long",
        agent: "pi",
        avatar: "",
        soul: "soul\n",
        memory: sampleMemory("kept fact"),
      });
      yield* Effect.gen(function* () {
        yield* runMigrations();
        const rooms = yield* RoomService.RoomService;
        const bot = (yield* rooms.listBots()).bots[0]!;
        const memoryPath = NodePath.join(folder, "MEMORY.md");
        // Alike for as long as a note reaches, so all three share one note.
        const alike = [longLine, `${longLine} but not the same`, longLine.slice(0, 1_999)];
        writeText(
          memoryPath,
          `${N9_BOT_MEMORY_HEADER}${alike.map((line) => `- ${line}\n`).join("")}`,
        );
        setMtime(memoryPath, "2099-02-01T00:00:00.000Z");
        yield* rooms.addBotNote({ botId: bot.id, text: "short", source: "bot" });
        const memory = NodeFS.readFileSync(memoryPath, "utf8");
        for (const line of alike) assert.lengthOf(memory.split(`- ${line}\n`), 2);
        assert.include(memory, "- short\n");
      }).pipe(
        Effect.provide(Layer.merge(database, roomLayer)),
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
      );
    }),
  );

  it.effect(
    "takes an edit of SOUL.md although the bot was last saved under a clock set ahead",
    () =>
      Effect.gen(function* () {
        const work = tempDir("n9-bot-clock-");
        const botsRoot = NodePath.join(work, "n9-bots");
        const { database, roomLayer } = buildRoomLayer(work, botsRoot);
        const folder = writeSampleBotDir(botsRoot, "clock-bot", {
          id: "clock-id",
          name: "Clock",
          agent: "pi",
          avatar: "",
          soul: "soul\n",
          memory: sampleMemory("kept fact"),
        });
        yield* Effect.gen(function* () {
          yield* runMigrations();
          yield* TestClock.setTime(Date.parse("2030-01-01T00:00:00.000Z"));
          const rooms = yield* RoomService.RoomService;
          const bot = (yield* rooms.listBots()).bots[0]!;
          yield* rooms.updateBot({ botId: bot.id, persona: "saved in 2030" });
          setMtime(NodePath.join(folder, "SOUL.md"), "2030-01-01T00:00:00.000Z");
          yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00.000Z"));
          writeText(NodePath.join(folder, "SOUL.md"), "edited by hand\n");
          setMtime(NodePath.join(folder, "SOUL.md"), "2027-01-01T00:00:00.000Z");
          assert.strictEqual((yield* rooms.listBots()).bots[0]?.persona, "edited by hand\n");
        }).pipe(
          Effect.provide(Layer.merge(database, roomLayer)),
          Effect.ensuring(Effect.sync(() => NodeFS.rmSync(work, { recursive: true, force: true }))),
        );
      }),
  );
});
