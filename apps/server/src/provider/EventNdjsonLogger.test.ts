// oxlint-disable effecttsgo/node-builtin-import -- reads, truncates and lists the log files the logger wrote, synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ThreadId } from "@n9tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makeEventNdjsonLogStore } from "./EventNdjsonLogger.ts";
import { redactProviderProtocolValue } from "./ProviderProtocolRedaction.ts";
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number })),
);
const decodeUnknownJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

function ownedLogPath(basePath: string, segment: string): string {
  const basename = NodePath.basename(basePath);
  const extension = NodePath.extname(basename);
  const stem = extension.length > 0 ? basename.slice(0, -extension.length) : basename;
  return NodePath.join(NodePath.dirname(basePath), `${stem}.${segment}.log`);
}

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

it.layer(NodeServices.layer)("EventNdjsonLogger", (it) => {
  it.effect("keeps shared store views non-owning when one adapter closes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const native = store.logger("native");
        const canonical = store.logger("canonical");
        const threadId = ThreadId.make("thread-shared-close");

        yield* native.write({ id: "before-close" }, threadId);
        yield* native.close();
        yield* canonical.write({ type: "item.completed", id: "after-close" }, threadId);
        yield* store.close();

        const lines = NodeFS.readFileSync(ownedLogPath(basePath, "thread-shared-close"), "utf8")
          .trim()
          .split("\n")
          .map(parseLogLine);

        assert.deepEqual(
          lines.map(({ stream, payload }) => ({ stream, payload })),
          [
            { stream: "NTIVE", payload: '{"id":"before-close"}' },
            {
              stream: "CANON",
              payload: '{"type":"item.completed","id":"after-close"}',
            },
          ],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("keeps accepting a bounded burst in order while a threshold append is stalled", () => {
    const warnings: Array<unknown> = [];
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            entered.open.pipe(
              Effect.andThen(resume.await),
              Effect.andThen(fs.writeFile(path, data, options)),
            ),
        }),
      );
      yield* Effect.addFinalizer(() => resume.open.pipe(Effect.andThen(store.close())));
      const native = store.logger("native");
      const canonical = store.logger("canonical");
      const thread = ThreadId.make("shared");
      const other = ThreadId.make("other");
      const body = "x".repeat(32 * 1024);
      const fork = Effect.forkChild({ startImmediately: true });

      // The first 32 records trigger the 1 MiB flush. Small records then fill the waiting batch.
      for (let id = 0; id < 31; id++) yield* native.write({ id, body }, thread);
      const trigger = yield* native.write({ id: 31, body }, thread).pipe(fork);
      yield* entered.await;
      const concurrent = yield* canonical.write({ id: 0 }, other).pipe(fork);
      assert.isDefined(concurrent.pollUnsafe(), "another thread waited for the blocked append");
      assert.isDefined(trigger.pollUnsafe(), "the threshold write waited for its own append");

      const expectedIds = Array.from({ length: 32 + 1024 - 1 }, (_, id) => id);
      for (let id = 32; id < expectedIds.length + 8; id++) yield* canonical.write({ id }, thread);
      const closing = yield* store.close().pipe(fork);
      assert.isUndefined(closing.pollUnsafe());
      yield* native.write({ id: "after-close" }, thread);
      yield* resume.open;
      yield* Fiber.join(closing);

      const ids = (segment: ThreadId) =>
        NodeFS.readFileSync(ownedLogPath(basePath, segment), "utf8")
          .trim()
          .split("\n")
          .map((line) => decodeRecord(parseLogLine(line).payload).id);
      assert.deepEqual(warnings, [["provider event log buffer full", { droppedRecords: 8 }]]);
      assert.deepEqual(ids(other), [0]);
      assert.deepEqual(ids(thread), expectedIds);
    }).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => warnings.push(message))])));
  });

  it.effect("flushes a small batch on the default timer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const basePath = NodePath.join(yield* fs.makeTempDirectoryScoped(), "events.log");
      const appended = yield* Latch.make();
      const store = yield* makeEventNdjsonLogStore(basePath).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (path, data, options) =>
            fs.writeFile(path, data, options).pipe(Effect.tap(() => appended.open)),
        }),
      );
      yield* Effect.addFinalizer(() => store.close());
      yield* store.logger("native").write({ id: 1 }, ThreadId.make("timer"));
      yield* TestClock.adjust("1 second");
      yield* appended.await;
      const contents = yield* fs.readFileString(ownedLogPath(basePath, "timer"));
      assert.equal(parseLogLine(contents.trim()).payload, '{"id":1}');
    }),
  );

  it.effect("summarizes large histories without reading their items", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const turns = Array.from({ length: 10_000 });
      Object.defineProperty(turns, 0, {
        get: () => {
          throw new Error("history must not be serialized");
        },
      });

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        yield* store.logger("native").write(
          {
            provider: "codex",
            event: {
              direction: "incoming",
              stage: "decoded",
              payload: { id: 42, result: { thread: { id: "native-thread", turns } } },
            },
          },
          ThreadId.make("large-history"),
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-history"), "utf8");
        assert.isBelow(Buffer.byteLength(contents), 2_048);
        const record = decodeUnknownJson(parseLogLine(contents.trim()).payload);
        assert.nestedPropertyVal(record, "event.payload.id", 42);
        assert.nestedPropertyVal(record, "event.payload.result.thread.id", "native-thread");
        assert.nestedPropertyVal(record, "event.payload.result.thread.turns.itemCount", 10_000);
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds oversized records while retaining failure details", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath);
        const logger = store.logger("native");
        const threadId = ThreadId.make("large-error");
        const failure = {
          method: "error",
          params: {
            threadId: "native-thread",
            turnId: "native-turn",
            error: { message: "The provider is unavailable.", code: "overloaded" },
            output: "x".repeat(128 * 1_024),
          },
        };
        yield* logger.write(failure, threadId);
        yield* logger.write({ id: "escaped", output: "\u0000".repeat(20_000) }, threadId);
        yield* store.close();

        const contents = NodeFS.readFileSync(ownedLogPath(basePath, "large-error"), "utf8");
        const records = contents
          .trim()
          .split("\n")
          .map((line) => decodeUnknownJson(parseLogLine(line).payload));
        assert.isBelow(Buffer.byteLength(contents), 64 * 1_024);
        assert.equal(records.length, 2);
        assert.nestedPropertyVal(records[0], "params.threadId", "native-thread");
        assert.nestedPropertyVal(records[0], "params.turnId", "native-turn");
        assert.nestedPropertyVal(
          records[0],
          "params.error.message",
          "The provider is unavailable.",
        );
        assert.nestedPropertyVal(records[0], "params.error.code", "overloaded");
        assert.propertyVal(records[1], "id", "escaped");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "provider-native.ndjson");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          maxBytes: 120,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        const native = store.logger("native");
        const canonical = store.logger("canonical");

        for (let index = 0; index < 10; index += 1) {
          const logger = index % 2 === 0 ? native : canonical;
          yield* logger.write(
            {
              type: "session.started",
              threadId: "provider-thread-rotate",
              id: `evt-${index}`,
              payload: "x".repeat(40),
            },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* store.close();

        const fileStem = NodePath.basename(ownedLogPath(basePath, "thread-rotate"));
        const matchingFiles = NodeFS.readdirSync(tempDir)
          .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
          .toSorted();

        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.1`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.3`),
          false,
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("retires a thread log once a retention interval passes without writes", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const finishedPath = ownedLogPath(basePath, "finished");
      const activePath = ownedLogPath(basePath, "active");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, {
          batchWindowMs: 0,
        });
        const logger = store.logger("native");

        yield* logger.write({ id: "finished-first" }, ThreadId.make("finished"));
        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-first" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), true);
        NodeFS.truncateSync(finishedPath, 512 * 1024 * 1024 + 1);

        yield* TestClock.adjust("5 minutes");
        yield* logger.write({ id: "active-second" }, ThreadId.make("active"));
        assert.equal(NodeFS.existsSync(finishedPath), false);
        assert.equal(NodeFS.existsSync(activePath), true);

        yield* logger.write({ id: "finished-again" }, ThreadId.make("finished"));
        yield* store.close();
        assert.deepEqual(
          NodeFS.readFileSync(finishedPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line).payload),
          ['{"id":"finished-again"}'],
        );
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("redacts credentials from apply_flag_settings protocol logs", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("thread-claude-redact");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        const logger = store.logger("native");
        yield* logger.write(
          {
            provider: "claudeAgent",
            protocol: "claude.agent-sdk.query",
            kind: "protocol",
            providerSessionId: "provider-session-claude-redact",
            event: {
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.apply_flag_settings",
                settings: {
                  fastMode: null,
                  ultracode: null,
                  env: {
                    ANTHROPIC_BASE_URL: "https://relay.example.test/anthropic",
                    ANTHROPIC_AUTH_TOKEN: "sk-secret-123",
                    ANTHROPIC_API_KEY: "sk-ant-secret",
                    ANTHROPIC_DEFAULT_OPUS_MODEL: "deepseek-v4-pro",
                    CLAUDE_CODE_EFFORT_LEVEL: "high",
                  },
                  headers: {
                    Authorization: "Bearer header-secret",
                    "X-Custom": "custom-header-secret",
                  },
                  http_headers: { "X-Api-Key": "nested-header-secret" },
                },
              },
            },
          },
          threadId,
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(
          ownedLogPath(basePath, "thread-claude-redact"),
          "utf8",
        );
        assert.notInclude(contents, "sk-secret-123");
        assert.notInclude(contents, "sk-ant-secret");
        assert.notInclude(contents, "header-secret");
        assert.notInclude(contents, "custom-header-secret");
        assert.notInclude(contents, "nested-header-secret");
        assert.include(contents, "https://relay.example.test/anthropic");
        assert.include(contents, '"ANTHROPIC_DEFAULT_OPUS_MODEL":"deepseek-v4-pro"');
        assert.include(contents, '"CLAUDE_CODE_EFFORT_LEVEL":"high"');
        assert.include(contents, '"fastMode":null');
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
  it.effect(
    "redacts JSON strings, mixed credential strings, nested env headers, and special structures",
    () =>
      Effect.sync(() => {
        const jsonRedacted = redactProviderProtocolValue(
          '{"authorization":"Bearer tok123","ANTHROPIC_AUTH_TOKEN":"raw-secret","apiKey":"plain-key","model":"keep"}',
        );
        assert.strictEqual(typeof jsonRedacted, "string");
        const parsedJson = JSON.parse(jsonRedacted as string) as {
          readonly authorization: unknown;
          readonly ANTHROPIC_AUTH_TOKEN: unknown;
          readonly apiKey: unknown;
          readonly model: unknown;
        };
        assert.strictEqual(parsedJson.authorization, "[REDACTED]");
        assert.strictEqual(parsedJson.ANTHROPIC_AUTH_TOKEN, "[REDACTED]");
        assert.strictEqual(parsedJson.apiKey, "[REDACTED]");
        assert.strictEqual(parsedJson.model, "keep");
        for (const secret of ["tok123", "raw-secret", "plain-key"]) {
          assert.notInclude(jsonRedacted as string, secret);
        }

        const mixed = redactProviderProtocolValue(
          "Bearer bearer-tok and Basic dXNlcjpwYXNz at https://user:pass@proxy.example:8443/path http://token@proxy:8080 sk-secret-123",
        ) as string;
        for (const secret of [
          "bearer-tok",
          "dXNlcjpwYXNz",
          "user:pass",
          "token@proxy",
          "sk-secret-123",
        ]) {
          assert.notInclude(mixed, secret);
        }
        assert.include(mixed, "https://[REDACTED]@proxy.example:8443/path");
        assert.include(mixed, "http://[REDACTED]@proxy:8080");

        const nested = redactProviderProtocolValue({
          env: {
            ANTHROPIC_BASE_URL: "https://relay.example/anthropic",
            ANTHROPIC_AUTH_TOKEN: "env-raw-secret",
            headers: {
              "X-Custom": "env-custom-header-secret",
              Authorization: "Bearer env-bearer-secret",
            },
            http_headers: { "X-Other": "env-http-header-secret" },
          },
        }) as { readonly env: Record<string, unknown> };
        assert.strictEqual(nested.env.ANTHROPIC_BASE_URL, "https://relay.example/anthropic");
        assert.strictEqual(nested.env.ANTHROPIC_AUTH_TOKEN, "[REDACTED]");
        assert.deepStrictEqual(nested.env.headers, {
          "X-Custom": "[REDACTED]",
          Authorization: "[REDACTED]",
        });
        assert.deepStrictEqual(nested.env.http_headers, { "X-Other": "[REDACTED]" });
        assert.notInclude(JSON.stringify(nested), "env-raw-secret");
        assert.notInclude(JSON.stringify(nested), "env-custom-header-secret");
        assert.notInclude(JSON.stringify(nested), "env-bearer-secret");
        assert.notInclude(JSON.stringify(nested), "env-http-header-secret");

        // oxlint-disable-next-line effecttsgo/global-date-in-effect -- fixed timestamp fixture for redaction structure test.
        const date = new Date("2026-12-18T00:00:00.000Z");
        const cause = new Error("inner Bearer cause-token sk-secret-999");
        const error = Object.assign(new Error("boom Bearer err-token", { cause }), {
          apiKey: "own-api-key-secret",
          detail: { token: "nested-own-secret" },
        });
        const aggregate = new AggregateError(
          [new Error("nested Bearer agg-token sk-secret-agg"), "Bearer agg-string-secret"],
          "aggregate sk-secret-outer",
          { cause: new Error("aggregate cause sk-secret-cause") },
        );
        const special = redactProviderProtocolValue({
          date,
          error,
          aggregate,
          map: new Map<unknown, unknown>([
            ["apiKey", "map-api-secret"],
            ["model", "gpt-keep"],
            ["nested", new Map([["token", "nested-map-secret"]])],
          ]),
          set: new Set(["Bearer set-token", "sk-set-secret", "plain-set"]),
        }) as {
          readonly date: unknown;
          readonly error: { readonly [key: string]: unknown };
          readonly aggregate: { readonly [key: string]: unknown };
          readonly map: unknown;
          readonly set: unknown;
        };
        assert(special.date instanceof Date);
        assert.strictEqual((special.date as Date).toISOString(), date.toISOString());
        assert.strictEqual(special.error.name, "Error");
        assert.notInclude(String(special.error.message), "err-token");
        assert.notInclude(String(special.error.stack), "err-token");
        const redactedCause = special.error.cause as { readonly message: unknown };
        assert.notInclude(String(redactedCause.message), "cause-token");
        assert.notInclude(String(redactedCause.message), "sk-secret-999");
        assert.strictEqual(special.error.apiKey, "[REDACTED]");
        assert.deepStrictEqual(special.error.detail, { token: "[REDACTED]" });
        assert(!(special.map instanceof Map));
        assert.deepStrictEqual(special.map, {
          apiKey: "[REDACTED]",
          model: "gpt-keep",
          nested: { token: "[REDACTED]" },
        });
        assert(Array.isArray(special.set));
        assert.deepStrictEqual(special.set, ["[REDACTED]", "[REDACTED]", "plain-set"]);
        const aggregateErrors = special.aggregate.errors as ReadonlyArray<unknown>;
        assert.strictEqual(aggregateErrors.length, 2);
        assert.notInclude(JSON.stringify(aggregateErrors), "agg-token");
        assert.notInclude(JSON.stringify(aggregateErrors), "sk-secret-agg");
        assert.include(aggregateErrors, "[REDACTED]");
        assert.notInclude(JSON.stringify(special.aggregate), "sk-secret-cause");

        const mixedKeyMap = redactProviderProtocolValue(
          new Map<unknown, unknown>([
            [1, "one"],
            ["token", "map-key-secret"],
          ]),
        );
        assert.deepStrictEqual(mixedKeyMap, [
          [1, "one"],
          ["token", "[REDACTED]"],
        ]);
        const cyclicMap = new Map<unknown, unknown>();
        cyclicMap.set("self", cyclicMap);
        cyclicMap.set("token", "cycle-map-secret");
        assert.deepStrictEqual(redactProviderProtocolValue(cyclicMap), {
          self: "[REDACTED]",
          token: "[REDACTED]",
        });
        const cyclicSet = new Set<unknown>();
        cyclicSet.add(cyclicSet);
        assert.deepStrictEqual(redactProviderProtocolValue(cyclicSet), ["[REDACTED]"]);
        const protoMap = redactProviderProtocolValue(
          new Map<unknown, unknown>([
            ["__proto__", { polluted: true }],
            ["safe", "keep"],
          ]),
        );
        assert.deepStrictEqual(protoMap, [
          ["__proto__", { polluted: true }],
          ["safe", "keep"],
        ]);
        assert.strictEqual(({} as { readonly polluted?: unknown }).polluted, undefined);
        const bearerCollision = redactProviderProtocolValue(
          new Map<unknown, unknown>([
            ["Bearer alpha", "one"],
            ["Bearer beta", "two"],
          ]),
        );
        assert.deepStrictEqual(bearerCollision, [
          ["[REDACTED]", "one"],
          ["[REDACTED]", "two"],
        ]);
      }),
  );

  it.effect("persists redacted Date, Error, AggregateError, Map and Set structures as JSON", () =>
    Effect.gen(function* () {
      const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-provider-log-"));
      const basePath = NodePath.join(tempDir, "events.log");
      const threadId = ThreadId.make("thread-structured-redact");

      try {
        const store = yield* makeEventNdjsonLogStore(basePath, { batchWindowMs: 0 });
        // oxlint-disable-next-line effecttsgo/global-date-in-effect -- fixed timestamp fixture for JSON persistence test.
        const date = new Date("2026-12-18T00:00:00.000Z");
        const cause = new Error("inner Bearer cause-token sk-secret-999");
        const error = Object.assign(new Error("boom Bearer err-token", { cause }), {
          apiKey: "own-api-key-secret",
          detail: { token: "nested-own-secret" },
        });
        const aggregate = new AggregateError(
          [new Error("nested Bearer agg-token sk-secret-agg"), "Bearer agg-string-secret"],
          "aggregate sk-secret-outer",
          { cause: new Error("aggregate cause sk-secret-cause") },
        );
        yield* store.logger("native").write(
          {
            date,
            error,
            aggregate,
            map: new Map<unknown, unknown>([
              ["apiKey", "map-api-secret"],
              ["model", "gpt-keep"],
              ["nested", new Map([["token", "nested-map-secret"]])],
            ]),
            set: new Set(["Bearer set-token", "sk-set-secret", "plain-set"]),
            protoMap: new Map<unknown, unknown>([
              ["__proto__", { polluted: true }],
              ["safe", "keep"],
            ]),
            bearerCollision: new Map<unknown, unknown>([
              ["Bearer alpha", "one"],
              ["Bearer beta", "two"],
            ]),
            model: "keep-model",
          },
          threadId,
        );
        yield* store.close();

        const contents = NodeFS.readFileSync(
          ownedLogPath(basePath, "thread-structured-redact"),
          "utf8",
        );
        const lines = contents.trim().split("\n");
        assert.strictEqual(lines.length, 1);
        const record = JSON.parse(parseLogLine(lines[0]!).payload) as {
          readonly date: unknown;
          readonly error: { readonly [key: string]: unknown };
          readonly aggregate: { readonly [key: string]: unknown };
          readonly map: unknown;
          readonly set: unknown;
          readonly protoMap: unknown;
          readonly bearerCollision: unknown;
          readonly model: unknown;
        };

        assert.strictEqual(record.date, "2026-12-18T00:00:00.000Z");
        assert.strictEqual(record.model, "keep-model");
        assert.strictEqual(record.error.name, "Error");
        assert.notInclude(String(record.error.message), "err-token");
        assert.notInclude(String(record.error.stack), "err-token");
        assert.strictEqual(record.error.apiKey, "[REDACTED]");
        assert.deepStrictEqual(record.error.detail, { token: "[REDACTED]" });

        assert.notStrictEqual(JSON.stringify(record.aggregate), "{}");
        assert.strictEqual(record.aggregate.name, "AggregateError");
        assert.notInclude(String(record.aggregate.message), "sk-secret-outer");
        const aggregateErrors = record.aggregate.errors as ReadonlyArray<unknown>;
        assert.strictEqual(aggregateErrors.length, 2);
        const firstAggregateError = aggregateErrors[0] as {
          readonly name: unknown;
          readonly message: unknown;
        };
        assert.strictEqual(firstAggregateError.name, "Error");
        assert.include(String(firstAggregateError.message), "[REDACTED]");
        assert.notInclude(String(firstAggregateError.message), "agg-token");
        assert.notInclude(String(firstAggregateError.message), "sk-secret-agg");
        assert.strictEqual(aggregateErrors[1], "[REDACTED]");
        assert.deepStrictEqual(record.map, {
          apiKey: "[REDACTED]",
          model: "gpt-keep",
          nested: { token: "[REDACTED]" },
        });
        assert.deepStrictEqual(record.set, ["[REDACTED]", "[REDACTED]", "plain-set"]);
        assert.deepStrictEqual(record.protoMap, [
          ["__proto__", { polluted: true }],
          ["safe", "keep"],
        ]);
        assert.deepStrictEqual(record.bearerCollision, [
          ["[REDACTED]", "one"],
          ["[REDACTED]", "two"],
        ]);
        assert.strictEqual(({} as { readonly polluted?: unknown }).polluted, undefined);
        for (const secret of [
          "err-token",
          "cause-token",
          "sk-secret-999",
          "own-api-key-secret",
          "nested-own-secret",
          "agg-token",
          "sk-secret-agg",
          "agg-string-secret",
          "sk-secret-outer",
          "sk-secret-cause",
          "map-api-secret",
          "nested-map-secret",
          "set-token",
          "sk-set-secret",
        ]) {
          assert.notInclude(contents, secret);
        }
        assert.include(contents, "keep-model");
        assert.include(contents, "plain-set");
      } finally {
        NodeFS.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
});
