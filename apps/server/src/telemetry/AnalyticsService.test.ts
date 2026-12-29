import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ManagedPolicyDocument,
  ProviderDriverKind,
  ProviderInstanceId,
  TELEMETRY_NOTICE_VERSION,
} from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

const ORIGIN = "https://gateway.example.test";
const ON = { productAnalyticsEnabled: true, telemetryNoticeSeen: TELEMETRY_NOTICE_VERSION };
const account = (id: string, enabled = true, apiKey = "sk-bsk-test") => ({
  [ProviderInstanceId.make(id)]: {
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled,
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: `${ORIGIN}/anthropic`, sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: apiKey, sensitive: true },
    ],
    config: {},
  },
});

interface Sent {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly features: ReadonlyArray<string>;
}

interface Harness {
  readonly analytics: AnalyticsService.AnalyticsService["Service"];
  readonly sent: Array<Sent>;
  /** What another N9 process would write; this process's own settings stay as they were. */
  readonly writeDisk: (settings: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
  readonly answerWith: (
    status:
      | number
      | "unreachable"
      | ((authorization: string | undefined) => number | "unreachable"),
  ) => void;
}

const withAnalytics = (
  options: {
    readonly settings?: Readonly<Record<string, unknown>>;
    readonly disk?: Readonly<Record<string, unknown>>;
    readonly env?: Record<string, string>;
    readonly policy?: ManagedPolicyDocument;
    readonly instances?: ReturnType<typeof account>;
  },
  use: (harness: Harness) => Effect.Effect<void>,
) => {
  const sent: Array<Sent> = [];
  type Status = number | "unreachable";
  let answer: Status | ((authorization: string | undefined) => Status) = 200;
  const httpClient = HttpClient.make((request) =>
    Effect.suspend(() => {
      const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const body = JSON.parse(new TextDecoder().decode(bytes));
      sent.push({
        url: request.url,
        authorization: request.headers.authorization,
        features: body.resourceLogs[0].scopeLogs[0].logRecords.map(
          (entry: { attributes: Array<{ key: string; value: { stringValue: string } }> }) =>
            entry.attributes.find(({ key }) => key === "n9.feature")!.value.stringValue,
        ),
      });
      const status = typeof answer === "function" ? answer(request.headers.authorization) : answer;
      return status === "unreachable"
        ? Effect.die("no network")
        : Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status })));
    }),
  );
  const settings = { ...ON, ...options.settings };
  const run = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { settingsPath } = yield* ServerConfig.ServerConfig;
    const writeDisk: Harness["writeDisk"] = (value) =>
      fs.writeFileString(settingsPath, JSON.stringify(value)).pipe(Effect.orDie);
    yield* writeDisk(options.disk ?? settings);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const analytics = yield* AnalyticsService.make;
        yield* use({ analytics, sent, writeDisk, answerWith: (next) => (answer = next) });
      }),
    );
    return sent;
  });
  return run.pipe(
    Effect.provide(
      Layer.mergeAll(
        ManagedPolicy.layerTest(options.policy),
        ServerSettingsService.layerTest({
          ...settings,
          providerInstances: options.instances ?? account("berserk-claude-1"),
        }),
        ServerConfig.layerTest(process.cwd(), { prefix: "n9-analytics-service-" }),
        Layer.succeed(SecretResolver.SecretResolver, {
          read: (references) => Effect.succeed(references.map(() => undefined)),
          invalidate: () => Effect.void,
          label: () => Effect.succeed("test"),
        }),
      ),
    ),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.provideService(HostProcess.Environment, options.env ?? {}),
  );
};

const boot = (harness: Harness) =>
  harness.analytics.record("server.boot.heartbeat").pipe(Effect.andThen(harness.analytics.flush));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService", (it) => {
  it.effect("sends listed fields to the signed-in Berserk gateway with the user's key", () =>
    Effect.gen(function* () {
      const sent = yield* withAnalytics({}, boot);
      assert.deepEqual(sent, [
        { url: `${ORIGIN}/v1/logs`, authorization: "Bearer sk-bsk-test", features: ["boot"] },
      ]);
    }),
  );

  it.effect("sends nothing before the notice is answered, whatever the switch says", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* withAnalytics({ settings: { telemetryNoticeSeen: 0 } }, boot), []);
      // An older notice does not cover what this version sends.
      const older = { telemetryNoticeSeen: TELEMETRY_NOTICE_VERSION - 1 };
      assert.deepEqual(yield* withAnalytics({ settings: older }, boot), []);
    }),
  );

  it.effect("reports whether environment flags allow product analytics", () =>
    Effect.sync(() => {
      assert.isTrue(AnalyticsService.isProductAnalyticsConfigured({}));
      assert.isFalse(
        AnalyticsService.isProductAnalyticsConfigured({ N9CODE_TELEMETRY_ENABLED: "false" }),
      );
      assert.isFalse(AnalyticsService.isProductAnalyticsConfigured({ DO_NOT_TRACK: "1" }));
      assert.isFalse(AnalyticsService.isProductAnalyticsConfigured({ CI: "true" }));
      assert.isFalse(
        AnalyticsService.isProductAnalyticsConfigured({
          N9CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1",
        }),
      );
    }),
  );

  it.effect("every opt-out wins over the switch", () =>
    Effect.gen(function* () {
      const optOuts = [
        { settings: { productAnalyticsEnabled: false } },
        { env: { DO_NOT_TRACK: "1" } },
        { env: { OTEL_SDK_DISABLED: "true" } },
        { env: { N9CODE_OTEL_SDK_DISABLED: "1" } },
        { env: { N9CODE_TELEMETRY_ENABLED: "false" } },
        { env: { CI: "true" } },
        { env: { N9CODE_DESKTOP_SHELL_DISCOVERY_PENDING: "1" } },
        {
          policy: { schemaVersion: 1, organization: "Acme", limits: { telemetry: false } },
        } as const,
      ];
      for (const optOut of optOuts) {
        assert.deepEqual(yield* withAnalytics(optOut, boot), [], JSON.stringify(optOut));
      }
    }),
  );

  it.effect("sends only to Berserk: no account, a disabled one or NOEXP sends nothing", () =>
    Effect.gen(function* () {
      for (const instances of [
        {},
        account("berserk-claude-1", false),
        account("noexp-claude-1"),
        account("my-own-claude"),
      ]) {
        assert.deepEqual(yield* withAnalytics({ instances }, boot), []);
      }
    }),
  );

  it.effect("a chat goes out with the key it ran on, everything else with the first one", () =>
    Effect.gen(function* () {
      const sent = yield* withAnalytics(
        {
          instances: {
            ...account("berserk-claude-0", true, "sk-bsk-pasted"),
            ...account("berserk-claude-1", true, "sk-bsk-account"),
          },
        },
        ({ analytics }) =>
          Effect.gen(function* () {
            yield* analytics.record("server.boot.heartbeat");
            for (const instanceId of ["berserk-claude-1", "berserk-claude-0", "gone"]) {
              yield* analytics.record("provider.request.completed", { instanceId });
            }
          }),
      );
      assert.deepEqual(
        sent.map(({ authorization, features }) => [authorization, features]),
        [
          ["Bearer sk-bsk-pasted", ["boot", "chat", "chat"]],
          ["Bearer sk-bsk-account", ["chat"]],
        ],
      );
    }),
  );

  it.effect("stops at the next batch when another N9 process turned it off", () =>
    withAnalytics({}, (harness) =>
      Effect.gen(function* () {
        yield* boot(harness);
        assert.lengthOf(harness.sent, 1);
        assert.isTrue(yield* harness.analytics.record("server.boot.heartbeat"));
        yield* harness.writeDisk({ ...ON, productAnalyticsEnabled: false });
        yield* harness.analytics.flush;
        assert.lengthOf(harness.sent, 1);
        // The waiting event was cleared, not kept for later.
        yield* harness.writeDisk(ON);
        yield* harness.analytics.flush;
        assert.lengthOf(harness.sent, 1);
      }),
    ),
  );

  it.effect("the flush on exit obeys the switch, and sends what is waiting when it is on", () =>
    Effect.gen(function* () {
      const queueOnly = (harness: Harness) =>
        Effect.asVoid(harness.analytics.record("server.boot.heartbeat"));
      assert.lengthOf(yield* withAnalytics({}, queueOnly), 1);
      const disk = { ...ON, productAnalyticsEnabled: false };
      assert.deepEqual(yield* withAnalytics({ disk }, queueOnly), []);
    }),
  );

  it.effect("turning it off clears the queue and sends nothing itself", () =>
    withAnalytics({}, (harness) =>
      Effect.gen(function* () {
        yield* harness.analytics.record("server.boot.heartbeat");
        yield* harness.writeDisk({ ...ON, productAnalyticsEnabled: false });
        assert.isFalse(yield* harness.analytics.record("settings.analytics_changed"));
        yield* harness.analytics.flush;
        assert.deepEqual(harness.sent, []);
      }),
    ),
  );

  it.effect("a batch that cannot be sent is dropped, and only the newest events are held", () =>
    withAnalytics({}, (harness) =>
      Effect.gen(function* () {
        for (const status of ["unreachable", 500, 429] as const) {
          harness.answerWith(status);
          yield* boot(harness);
          harness.sent.length = 0;
          harness.answerWith(200);
          yield* harness.analytics.flush;
          assert.deepEqual(harness.sent, [], `retried after ${status}`);
        }
        yield* Effect.replicateEffect(
          harness.analytics.record("server.boot.heartbeat"),
          AnalyticsService.MAX_QUEUED + 50,
        );
        yield* harness.analytics.flush;
        assert.lengthOf(harness.sent[0]!.features, AnalyticsService.MAX_QUEUED);
      }),
    ),
  );

  it.effect("a gateway without the route is not asked again", () =>
    withAnalytics({}, (harness) =>
      Effect.gen(function* () {
        harness.answerWith(404);
        yield* boot(harness);
        harness.answerWith(200);
        yield* boot(harness);
        assert.lengthOf(harness.sent, 1);
      }),
    ),
  );

  it.effect("an account whose key is refused does not stop the others", () =>
    withAnalytics(
      {
        instances: {
          ...account("berserk-claude-0", true, "sk-bsk-revoked"),
          ...account("berserk-claude-1", true, "sk-bsk-good"),
        },
      },
      (harness) =>
        Effect.gen(function* () {
          const chats = Effect.gen(function* () {
            for (const instanceId of ["berserk-claude-0", "berserk-claude-1"]) {
              yield* harness.analytics.record("provider.request.completed", { instanceId });
            }
            yield* harness.analytics.flush;
            return harness.sent.splice(0).map(({ authorization }) => authorization);
          });
          for (const refusal of [401, 404]) {
            harness.answerWith((key) => (key === "Bearer sk-bsk-revoked" ? refusal : 200));
            const first = yield* chats;
            assert.include(first, "Bearer sk-bsk-good");
            assert.deepEqual(yield* chats, ["Bearer sk-bsk-good"]);
          }
        }),
    ),
  );
});
