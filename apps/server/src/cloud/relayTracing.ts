import type { ManagedPolicySummary } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  nodeProcessRuntimeAttributes,
  processServiceInstanceId,
} from "@n9tools/shared/observability";
import { isRelayTracingEnabled } from "@n9tools/shared/otelEnvironment";
import { N9_HOSTED_SERVICES_ENABLED } from "@n9tools/shared/personalBuild";
import * as RelayTracing from "@n9tools/shared/relayTracing";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveRelayClientTracingConfig } from "./publicConfig.ts";

const relayClientTracingConfig = resolveRelayClientTracingConfig();

/**
 * `false` once the environment or a managed policy opted out. Until the desktop has read the
 * login shell, a shell-profile opt-out is still unknown, so tracing stays off.
 */
export const allowedFor = (
  env: Readonly<Record<string, string | undefined>>,
  policy: ManagedPolicySummary | undefined,
) =>
  N9_HOSTED_SERVICES_ENABLED &&
  policy?.limits?.telemetry !== false &&
  env.N9CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" &&
  isRelayTracingEnabled(env);

/** Relay traces leave the machine for N9 Connect, so a policy with `telemetry: false` stops them. */
export const relayLayer = (
  resource: Omit<RelayTracing.RelayClientTracingResource, "serviceInstanceId">,
  tracingConfig = relayClientTracingConfig,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const policy = yield* ManagedPolicy.ManagedPolicy;
      // Desktop shell discovery updates this record in place, so it is reread per span.
      const environment = yield* HostProcess.Environment;
      // Personal build: relay traces are never exported, whatever policy or environment says.
      const config =
        N9_HOSTED_SERVICES_ENABLED && ManagedPolicy.deniedBy(policy, "telemetry") === undefined
          ? tracingConfig
          : null;
      return RelayTracing.layer(
        config,
        // Never the operator's own `service.instance.id`: it names their machine for their receiver.
        { ...resource, serviceInstanceId: processServiceInstanceId() },
        { isEnabled: () => allowedFor(environment, undefined) },
      );
    }),
  );

export const layerHeadlessRelayClient = relayLayer({
  serviceName: "n9code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "headless-cli",
});

export const layerServerRelayBroker = relayLayer({
  serviceName: "n9code-server",
  runtime: "node",
  attributes: nodeProcessRuntimeAttributes(),
  client: "environment-server",
  component: "relay-broker",
});
