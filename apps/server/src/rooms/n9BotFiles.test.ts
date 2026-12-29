// oxlint-disable effecttsgo/node-builtin-import -- Tests create real temporary directories and SQLite files on the Node filesystem.
import { assert, describe, it } from "@effect/vitest";
import {
  AuthProvidersManageScope,
  AuthSessionId,
  BotTemplateSpec,
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { importBotBundleDirectory } from "../bots/botBundleAdapter.ts";
import { SYNTHETIC_BOT_TEMPLATE_BUNDLES } from "./__fixtures__/syntheticBotTemplates.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as fc from "fast-check";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CurrentCaller } from "./access/RoomManagementGuard.ts";
import * as RoomService from "./RoomService.ts";
import {
  N9_BOT_MEMORY_HEADER,
  N9_BOT_RENAME_RETRY_DELAYS_MS,
  botRenameRetryDelayMs,
  formatN9BotMemory,
  isRetryableBotRenameError,
  isSafeBotSlug,
  normalizeN9BotName,
  parseN9BotMemory,
  renameWithRetry,
  resolveBotDirectory,
  stableN9BotId,
} from "./n9BotFiles.ts";

const model = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-5",
} as const satisfies ModelSelection;

const providerSnapshot = {
  instanceId: model.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Claude",
  enabled: true,
  installed: true,
  status: "ready",
  availability: "available",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: model.model, name: "Claude Sonnet 4.5", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
} as unknown as ServerProvider;

const tempDir = (prefix: string) => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));

const setBotsDirEnv = (value: string): (() => void) => {
  const previous = process.env.N9_BOTS_DIR;
  process.env.N9_BOTS_DIR = value;
  return () => {
    if (previous === undefined) delete process.env.N9_BOTS_DIR;
    else process.env.N9_BOTS_DIR = previous;
  };
};

const isBotTemplateSpec = Schema.is(BotTemplateSpec);

const writeText = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, "utf8");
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
  return directory;
};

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

  it.effect(
    "synthesized bundles decode as BotTemplateSpec; runtime never scans n9-bots/ or reads N9_BOTS_DIR",
    () =>
      Effect.gen(function* () {
        for (const bundle of SYNTHETIC_BOT_TEMPLATE_BUNDLES) {
          assert.isTrue(isBotTemplateSpec(bundle.spec));
          assert.isFalse(Object.hasOwn(bundle.spec, "admin"));
        }
        const botsRoot = NodePath.join(tempDir("n9-bot-fixture-"), "n9-bots");
        const fixtureDir = NodePath.join(botsRoot, "synthetic-reviewer");
        writeText(
          NodePath.join(fixtureDir, "bot.json"),
          JSON.stringify({ name: "Synthetic Reviewer", runtimeModeLimit: "approval-required" }),
        );
        writeText(NodePath.join(fixtureDir, "SOUL.md"), "synthetic persona");

        const imported = yield* importBotBundleDirectory(fixtureDir);
        assert.strictEqual(imported.spec.runtimeModeLimit, "approval-required");

        const n9BotFilesSource = NodeFS.readFileSync(
          NodePath.join(import.meta.dirname, "n9BotFiles.ts"),
          "utf8",
        ).replace(/\/\/.*$/gmu, "");
        assert.isFalse(/N9_BOTS_DIR|n9-bots/u.test(n9BotFilesSource));
      }),
  );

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

describe("Phase 2.3 disconnected runtime disk sync", () => {
  it.effect(
    "RoomService.start and listBots do not auto-import n9-bots from disk, and createBot/updateBot do not write disk files",
    () =>
      Effect.gen(function* () {
        const work = tempDir("n9-bot-no-autosync-");
        const botsRoot = NodePath.join(work, "n9-bots");
        writeSampleBotDir(botsRoot, "disk-only-bot", {
          id: "disk-only-1",
          name: "DiskOnly",
          agent: "claude",
          avatar: "mascot:H1",
          soul: "# DiskOnly\nshould not auto-import\n",
          memory: `${N9_BOT_MEMORY_HEADER}- disk fact\n`,
        });
        const restoreBotsDir = yield* Effect.sync(() => setBotsDirEnv(botsRoot));

        const database = NodeSqliteClient.layer({
          filename: NodePath.join(work, "statev2.sqlite"),
        });
        const runtime = Layer.mergeAll(
          database,
          RoomService.layerWithOptions({ botsRootDir: botsRoot }).pipe(
            Layer.provide(
              Layer.mergeAll(
                database,
                Layer.succeed(
                  SecureRandom.SecureRandom,
                  SecureRandom.make((size) =>
                    globalThis.crypto.getRandomValues(new Uint8Array(size)),
                  ),
                ),
                Layer.succeed(ThreadManagementService.ThreadManagementService, {
                  streamDomainEventsFrom: () => Stream.empty,
                } as never),
                ProviderRegistryMock.layer([providerSnapshot]),
                ServerSettings.layerTest({ defaultModelSelection: model }),
              ),
            ),
          ),
        );

        try {
          yield* Effect.gen(function* () {
            yield* runMigrations();
            const rooms = yield* RoomService.RoomService;
            yield* rooms.start();

            // Disk directory must not be auto-imported on start or listBots.
            const listedBefore = yield* rooms.listBots();
            assert.deepStrictEqual(listedBefore.bots, []);

            // createBot / updateBot write to bot_templates only; F022 removed the legacy tables.
            const created = yield* rooms.createBot({
              name: "TemplateBacked",
              persona: "initial persona",
              defaultModel: model,
              runtimeModeLimit: "approval-required",
            });
            yield* rooms.updateBot({
              botId: created.id,
              persona: "updated persona",
            });

            assert.isFalse(
              NodeFS.existsSync(NodePath.join(botsRoot, "templatebacked")),
              "createBot must not create disk directories under botsRootDir",
            );
            assert.deepStrictEqual(NodeFS.readdirSync(botsRoot), ["disk-only-bot"]);

            const sql = yield* SqlClient.SqlClient;
            const legacyTables = yield* sql<{ readonly name: string }>`
              SELECT name FROM sqlite_master
              WHERE type = 'table' AND name IN (
                '_legacy_room_member_threads',
                '_legacy_room_member_sessions',
                '_legacy_room_members',
                '_legacy_bot_notes',
                '_legacy_bots',
                '_legacy_rooms'
              )
              ORDER BY name
            `;
            assert.deepStrictEqual(legacyTables, []);
            const templateRows = yield* sql<{ readonly template_id: string }>`
              SELECT template_id FROM bot_templates WHERE name = 'TemplateBacked'
            `;
            assert.strictEqual(templateRows.length, 1);
          }).pipe(
            Effect.provideService(CurrentCaller, {
              kind: "ws_session",
              sessionId: AuthSessionId.make("n9-bot-files-test-owner"),
              scopes: [AuthProvidersManageScope],
            }),
            Effect.provide(runtime),
          );
        } finally {
          restoreBotsDir();
          NodeFS.rmSync(work, { recursive: true, force: true });
        }
      }),
  );
});
