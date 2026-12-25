import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as HostProcess from "@n9tools/shared/HostProcess";
import type { ManagedPolicyDocument } from "@n9tools/contracts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as AnalyticsService from "./AnalyticsService.ts";

const INGEST_ENV = {
  N9CODE_TELEMETRY_HOST: "https://ingest.example.test",
  N9CODE_TELEMETRY_KEY: "phc_test",
};

const recordAndFlush = Effect.fn("test.recordAndFlush")(function* (options: {
  readonly optedIn?: boolean;
  readonly policy?: ManagedPolicyDocument;
}) {
  const sent: Array<{
    readonly url: string;
    readonly apiKey: string;
    readonly events: ReadonlyArray<string>;
  }> = [];
  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const payload: {
        readonly api_key: string;
        readonly batch: ReadonlyArray<{ readonly event: string }>;
      } = JSON.parse(new TextDecoder().decode(bytes));
      sent.push({
        url: request.url,
        apiKey: payload.api_key,
        events: payload.batch.map((event) => event.event),
      });
      return HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }));
    }),
  );
  const recorded = yield* Effect.gen(function* () {
    const analytics = yield* AnalyticsService.make;
    const queued = yield* analytics.record("feature.used", { feature: "test" });
    yield* analytics.flush;
    return queued;
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ManagedPolicy.layerTest(options.policy),
        ServerSettingsService.layerTest(
          options.optedIn === undefined ? {} : { productAnalyticsEnabled: options.optedIn },
        ),
        ServerConfig.layerTest(process.cwd(), { prefix: "n9-analytics-service-" }),
      ),
    ),
    Effect.provideService(HttpClient.HttpClient, httpClient),
    Effect.provideService(HostProcess.Environment, INGEST_ENV),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnv({ env: INGEST_ENV }),
    ),
  );
  return { recorded, sent };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("AnalyticsService", (it) => {
  it.effect("sends nothing until the user opts in", () =>
    Effect.gen(function* () {
      const { recorded, sent } = yield* recordAndFlush({});
      assert.isFalse(recorded);
      assert.deepEqual(sent, []);
    }),
  );

  it.effect("sends to the configured ingest once the user opts in", () =>
    Effect.gen(function* () {
      const { recorded, sent } = yield* recordAndFlush({ optedIn: true });
      assert.isTrue(recorded);
      assert.deepEqual(sent, [
        {
          url: "https://ingest.example.test/batch/",
          apiKey: "phc_test",
          events: ["feature.used"],
        },
      ]);
    }),
  );

  it.effect("a managed policy that denies telemetry wins over the opt-in", () =>
    Effect.gen(function* () {
      const { recorded, sent } = yield* recordAndFlush({
        optedIn: true,
        policy: { schemaVersion: 1, organization: "Acme", limits: { telemetry: false } },
      });
      assert.isFalse(recorded);
      assert.deepEqual(sent, []);
    }),
  );

  it.effect("detects whether product analytics has an enabled ingest target", () =>
    Effect.sync(() => {
      assert.isFalse(AnalyticsService.isProductAnalyticsConfigured({}));
      assert.isFalse(
        AnalyticsService.isProductAnalyticsConfigured({
          N9CODE_TELEMETRY_HOST: "https://ingest.example.test",
        }),
      );
      assert.isFalse(
        AnalyticsService.isProductAnalyticsConfigured({
          ...INGEST_ENV,
          N9CODE_TELEMETRY_ENABLED: "false",
        }),
      );
      assert.isFalse(
        AnalyticsService.isProductAnalyticsConfigured({
          ...INGEST_ENV,
          DO_NOT_TRACK: "1",
        }),
      );
      assert.isFalse(
        AnalyticsService.isProductAnalyticsConfigured({
          ...INGEST_ENV,
          CI: "true",
        }),
      );
      assert.isTrue(AnalyticsService.isProductAnalyticsConfigured(INGEST_ENV));
      assert.isTrue(
        AnalyticsService.isProductAnalyticsConfigured({
          ...INGEST_ENV,
          CI: "true",
          N9CODE_TELEMETRY_ENABLED: "true",
        }),
      );
    }),
  );
});
