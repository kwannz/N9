import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { TELEMETRY_NOTICE_VERSION } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as fc from "fast-check";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { Command } from "effect/cli";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { telemetryCommand } from "../cli/telemetry.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import { printTelemetryNotice } from "./telemetryNotice.ts";

type Start = "terminal" | "service" | "desktop";
type Answer = "web on" | "web off" | "cli on" | "cli off";

interface History {
  readonly before: Array<Start>;
  readonly answer: Answer;
  readonly after: Array<Start>;
}
const FIRST_IN_A_TERMINAL: History = {
  before: ["terminal"],
  answer: "web on",
  after: ["service"],
};

const ACCOUNT = {
  driver: "claudeAgent",
  environment: [
    { name: "ANTHROPIC_BASE_URL", value: "https://gateway.example.test/anthropic" },
    { name: "ANTHROPIC_AUTH_TOKEN", value: "sk-bsk-test" },
  ],
};

/** One data directory that N9 is started on again and again, as real processes would. */
const makeInstall = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  yield* fs.writeFileString(
    config.settingsPath,
    JSON.stringify({ providerInstances: { "berserk-claude-1": ACCOUNT } }),
  );
  let sent = 0;
  let output = "";
  const terminal = {
    ...globalThis.console,
    log: (...parts: ReadonlyArray<unknown>) => void (output += `${parts.join(" ")}\n`),
  };
  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      sent += 1;
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
    }),
  );
  const start = (kind: Start, answer?: "web on" | "web off") =>
    Effect.gen(function* () {
      const analytics = yield* AnalyticsService.make;
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* analytics.record("server.boot.heartbeat");
      yield* printTelemetryNotice(kind === "terminal");
      const { telemetryNoticeSeen } = yield* settings.getSettings;
      if (answer !== undefined) {
        yield* settings.updateSettings({
          telemetryNoticeSeen: TELEMETRY_NOTICE_VERSION,
          ...(answer === "web off" ? { productAnalyticsEnabled: false } : {}),
        });
      }
      yield* analytics.record("feature.used", { feature: "terminal.open" });
      yield* analytics.flush;
      yield* analytics.record("server.boot.heartbeat");
      // Closing the scope sends what is waiting, as a quit does.
      return telemetryNoticeSeen;
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.fresh(ServerSettings.layer).pipe(
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(ManagedPolicy.layerTest()),
          Layer.provideMerge(
            Layer.succeed(SecretResolver.SecretResolver, {
              read: (references) => Effect.succeed(references.map(() => undefined)),
              invalidate: () => Effect.void,
              label: () => Effect.succeed("test"),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(ServerConfig.ServerConfig, {
              ...config,
              mode: kind === "desktop" ? "desktop" : "web",
            }),
          ),
        ),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(Console.Console, terminal),
    );
  const cli = (state: "on" | "off") =>
    Command.runWith(telemetryCommand, { version: "0.0.0" })([
      state,
      "--base-dir",
      config.baseDir,
    ]).pipe(Effect.provideService(Console.Console, terminal));
  return { start, cli, sent: () => sent, output: () => output };
});

const withInstall = <A, E, R>(
  use: (install: Effect.Success<typeof makeInstall>) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(makeInstall, use).pipe(
    Effect.provide(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "n9-telemetry-notice-" })),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("telemetry notice", (it) => {
  it.effect("showing it in a terminal is not an answer, and it is shown once", () =>
    withInstall((install) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* install.start("terminal"), 0);
        assert.strictEqual(yield* install.start("terminal"), 0);
        assert.strictEqual(install.sent(), 0);
        assert.lengthOf(install.output().split("Nothing is sent until you answer"), 2);
        assert.include(install.output(), "n9 telemetry on");
        assert.include(install.output(), "n9 telemetry off");
      }),
    ),
  );

  it.effect("however N9 is started, nothing is sent before an answer, and only a yes sends", () =>
    Effect.gen(function* () {
      const start: fc.Arbitrary<Start> = fc.constantFrom<Array<Start>>(
        "terminal",
        "service",
        "desktop",
      );
      const histories: ReadonlyArray<History> = fc.sample(
        fc.record({
          before: fc.array(start, { maxLength: 3 }),
          answer: fc.constantFrom<Array<Answer>>("web on", "web off", "cli on", "cli off"),
          after: fc.array(start, { minLength: 1, maxLength: 2 }),
        }),
        { numRuns: 15, examples: [FIRST_IN_A_TERMINAL] },
      );
      for (const history of histories) {
        const { before, answer, after } = history;
        const label = JSON.stringify(history);
        yield* withInstall((install) =>
          Effect.gen(function* () {
            for (const kind of before) {
              // Still unanswered, so the web and desktop notice still shows.
              assert.strictEqual(yield* install.start(kind), 0, label);
              assert.strictEqual(install.sent(), 0, label);
            }
            if (answer === "cli on" || answer === "cli off") {
              yield* install.cli(answer === "cli on" ? "on" : "off");
            } else {
              yield* install.start("service", answer);
            }
            for (const kind of after) {
              const already = install.sent();
              assert.strictEqual(yield* install.start(kind), TELEMETRY_NOTICE_VERSION, label);
              if (answer.endsWith("on")) assert.isAbove(install.sent(), already, label);
              else assert.strictEqual(install.sent(), 0, label);
            }
          }),
        );
      }
    }),
  );
});
