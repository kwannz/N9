import { assert, it } from "@effect/vitest";
import type { ManagedPolicyDocument } from "@n9tools/contracts";
import * as RelayTracing from "@n9tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { FetchHttpClient } from "effect/http";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { allowedFor, relayLayer } from "./relayTracing.ts";

const tracesTo = (policy?: ManagedPolicyDocument) =>
  Effect.service(RelayTracing.RelayClientTracer).pipe(
    Effect.provide(
      relayLayer(
        { serviceName: "n9code-server", runtime: "node", client: "environment-server" },
        { tracesUrl: "https://traces.example.com", tracesDataset: "relay", tracesToken: "token" },
      ).pipe(Layer.provide(ManagedPolicy.layerTest(policy)), Layer.provide(FetchHttpClient.layer)),
    ),
    Effect.map(Option.isSome),
  );

it.effect("never exports relay traces to N9 Connect", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* tracesTo());
    assert.isFalse(
      yield* tracesTo({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { telemetry: false },
      }),
    );
  }),
);

it("reports relay tracing as off to clients", () => {
  assert.isFalse(allowedFor({}, undefined));
  assert.isFalse(allowedFor({ N9CODE_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(allowedFor({ CI: "true", N9CODE_TELEMETRY_ENABLED: "true" }, undefined));
  assert.isFalse(
    allowedFor(
      { N9CODE_TELEMETRY_ENABLED: "true" },
      { organization: "Example Corp", lockedSettings: [], limits: { telemetry: false } },
    ),
  );
});
