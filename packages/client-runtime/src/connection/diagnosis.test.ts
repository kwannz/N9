// 职责：验证连接诊断的降级分级与恢复动作映射覆盖所有失败原因和路径。
// 边界：只调用纯诊断函数，不建立真实网络连接或依赖时钟。
// 不变量：所有原因/跳点组合都产出合法级别与确定性动作 code。
import {
  EnvironmentAuthInvalidError,
  EnvironmentId,
  EnvironmentScopeRequiredError,
} from "@n9tools/contracts";
import * as fc from "fast-check";
import {
  RelayEnvironmentEndpointUnavailableError,
  type RelayProtectedError,
} from "@n9tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import { presentConnectionDiagnosis } from "./diagnosis.ts";
import {
  environmentMismatchError,
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionFailureCause,
  ConnectionHop,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type SupervisorConnectionState,
} from "./model.ts";
import { ManagedRelayRequestFailedError } from "../relay/managedRelay.ts";

const backoff = (lastFailure: ConnectionAttemptError): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "backoff",
  attempt: 3,
  lastFailure,
  retryAt: Date.UTC(2026, 9, 19, 12, 0, 30),
});

const fromRelay = (relayError: RelayProtectedError) =>
  mapManagedRelayError(
    new ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: relayError,
      relayError,
    }),
  );

const unavailable = (endpointFailure: "tunnel_down" | "origin_unreachable") =>
  fromRelay(
    new RelayEnvironmentEndpointUnavailableError({
      code: "environment_endpoint_unavailable",
      reason: "endpoint_request_failed",
      endpointFailure,
      endpointStatus: endpointFailure === "tunnel_down" ? 530 : 502,
      traceId: "trace-1",
    }),
  );

const diagnose = (state: SupervisorConnectionState, via: "relay" | "direct" = "relay") =>
  presentConnectionDiagnosis({ hostLabel: "Mac mini", state, via });

const results = (state: SupervisorConnectionState, via?: "relay" | "direct") =>
  diagnose(state, via)?.hops.map((hop) => `${hop.hop}:${hop.result}`);

describe("presentConnectionDiagnosis", () => {
  it("tells a working tunnel apart from N9 not answering", () => {
    expect(diagnose(backoff(unavailable("origin_unreachable")))?.headline).toBe(
      "Tunnel works, but N9 on Mac mini did not answer",
    );
    expect(results(backoff(unavailable("origin_unreachable")), "direct")).toEqual([
      "device:ok",
      "relay:ok",
      "tunnel:ok",
      "server:failed",
    ]);
  });

  it("stops at N9 Connect when this device cannot reach the relay", () => {
    const failure = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        transportFailed: true,
        cause: new TypeError("Failed to fetch"),
      }),
    );
    expect(diagnose(backoff(failure))?.headline).toBe("This device can't reach N9 Connect");
    expect(results(backoff(failure))).toEqual([
      "device:ok",
      "relay:failed",
      "tunnel:unchecked",
      "server:unchecked",
    ]);
  });

  it("uses the relay health check before any connect attempt fails", () => {
    const diagnosis = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "relay",
      relayStatus: { status: "offline", endpointFailure: "tunnel_down", endpointStatus: 530 },
    });
    expect(diagnosis?.headline).toBe("Mac mini's tunnel is offline");
    const origin = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: AVAILABLE_CONNECTION_STATE,
      via: "direct",
      relayStatus: { status: "offline", endpointFailure: "origin_unreachable" },
    });
    expect(origin?.hops.map((hop) => hop.hop)).toEqual(["device", "relay", "tunnel", "server"]);
  });

  it("names another install at the address instead of a host that does not answer", () => {
    const mismatch = diagnose(
      backoff(
        environmentMismatchError({
          expected: EnvironmentId.make("saved"),
          actual: EnvironmentId.make("other"),
        }),
      ),
      "direct",
    );
    expect(mismatch?.headline).toBe("Another N9 install answers at Mac mini's address");
    expect(mismatch?.degradedLevel).toBe("blocked");
  });

  it("explains expired, revoked, missing, proof-rejected, and forbidden access instead of generic refusal", () => {
    const expired = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_expired",
            traceId: "trace-expired",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(expired?.headline).toBe("This device's session on Mac mini expired");
    expect(expired?.steps.join(" ")).toContain("session on Mac mini expired");
    expect(expired?.facts).toContainEqual(["Cause", "session_expired"]);

    const revoked = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            credentialFailureReason: "session_revoked",
            traceId: "trace-revoked",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(revoked?.headline).toBe("This device's access to Mac mini was revoked");
    expect(revoked?.steps.join(" ")).toContain("access to Mac mini was revoked");
    expect(revoked?.facts).toContainEqual(["Cause", "session_revoked"]);

    const missing = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(missing?.headline).toBe("N9 on Mac mini did not receive this device's sign-in");
    expect(missing?.steps.join(" ")).toContain("Authorization header");
    expect(missing?.steps.join(" ")).toContain("pair this device again");

    const missingViaRelay = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "missing_credential",
            traceId: "trace-missing-relay",
          }),
          "relay",
        ),
      ),
      "relay",
    );
    expect(missingViaRelay?.headline).toBe("N9 on Mac mini did not receive this device's sign-in");
    expect(missingViaRelay?.steps.join(" ")).toContain("sign out of N9 Connect and sign in again");
    expect(missingViaRelay?.steps.join(" ")).not.toContain("pair");

    const proofRejected = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(proofRejected?.headline).toBe("N9 on Mac mini rejected this device's sign-in proof");
    expect(proofRejected?.steps.join(" ")).not.toContain("expired or was revoked");
    expect(proofRejected?.steps.join(" ")).toContain("pair this device again");

    const proofRejectedViaRelay = diagnose(
      backoff(
        mapRemoteDpopEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            dpopFailureReason: "request_mismatch",
            traceId: "trace-proof-relay",
          }),
          "relay",
        ),
      ),
      "relay",
    );
    expect(proofRejectedViaRelay?.headline).toBe(
      "N9 on Mac mini rejected this device's sign-in proof",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).toContain(
      "sign out of N9 Connect and sign in again",
    );
    expect(proofRejectedViaRelay?.steps.join(" ")).not.toContain("pair");

    const forbidden = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentScopeRequiredError({
            code: "insufficient_scope",
            requiredScope: "orchestration:read",
            traceId: "trace-scope",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(forbidden?.headline).toBe("This device does not have permission to access Mac mini");
    expect(forbidden?.steps.join(" ")).not.toContain("Make sure N9 is running");
    expect(forbidden?.steps.join(" ")).toContain("permissions");

    const legacy = diagnose(
      backoff(
        mapRemoteEnvironmentError(
          new EnvironmentAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_credential",
            traceId: "trace-legacy",
          }),
          "direct",
        ),
      ),
      "direct",
    );
    expect(legacy?.headline).toBe("N9 on Mac mini did not accept this device");
    expect(legacy?.steps.join(" ")).toContain("expired or was revoked");
  });
});

describe("structured degradation and recovery codes", () => {
  it("maps offline, pending, unreachable and blocked states to tiers and action codes", () => {
    const offline = presentConnectionDiagnosis({
      hostLabel: "Mac mini",
      state: { ...AVAILABLE_CONNECTION_STATE, desired: true, network: "offline", phase: "offline" },
      via: "direct",
    });
    expect(offline).toMatchObject({
      degradedLevel: "offline",
      recoveryAction: "check_network",
      recoveryActions: ["check_network", "retry"],
    });

    const blocked = diagnose(
      backoff(
        new ConnectionBlockedError({
          reason: "authentication",
          detail: "expired",
          hop: "server",
          failureCause: "session_expired",
        }),
      ),
      "direct",
    );
    expect(blocked).toMatchObject({
      degradedLevel: "blocked",
      recoveryAction: "reauth",
      recoveryActions: ["reauth", "retry"],
    });

    const unreachable = diagnose(
      backoff(
        new ConnectionTransientError({
          reason: "timeout",
          detail: "timed out",
          hop: "tunnel",
          failureCause: "timeout",
        }),
      ),
      "relay",
    );
    expect(unreachable).toMatchObject({
      degradedLevel: "unreachable",
      recoveryAction: "wake_host",
    });
    expect(unreachable?.steps.length).toBeGreaterThan(0);
  });

  it("maps every failure cause to a structured level and non-empty action codes", () => {
    for (const cause of ConnectionFailureCause.literals) {
      for (const hop of ConnectionHop.literals) {
        const diagnosis = diagnose(
          backoff(
            new ConnectionTransientError({
              reason: "network",
              detail: "fixture",
              hop,
              failureCause: cause,
            }),
          ),
          hop === "tunnel" || hop === "relay" ? "relay" : "direct",
        );
        expect(
          ["degraded", "unreachable", "blocked", "offline"].includes(
            diagnosis?.degradedLevel ?? "",
          ),
        ).toBe(true);
        expect(diagnosis?.recoveryActions.length).toBeGreaterThan(0);
        expect(diagnosis?.recoveryAction).toBe(diagnosis?.recoveryActions[0]);
      }
    }
  });

  it("∀ failures: recovery mapping is deterministic and valid", () => {
    const allowedLevels = new Set(["degraded", "unreachable", "blocked", "offline"]);
    const allowedActions = new Set([
      "check_network",
      "retry",
      "wait",
      "approve_device",
      "update_host",
      "fix_clock",
      "reauth",
      "reapprove",
      "repair_credentials",
      "relink",
      "enable_connect",
      "copy_diagnostics",
      "check_host_connect",
      "wake_host",
      "check_vpn",
      "restart_host_app",
      "restart_device_app",
      "pair_again",
      "sign_out_and_in",
      "check_permissions",
      "check_ssh",
    ]);
    const causeArb = fc.option(fc.constantFrom(...ConnectionFailureCause.literals), {
      nil: undefined,
    });
    const hopArb = fc.constantFrom(...ConnectionHop.literals);
    const failureReasonArb = fc.constantFrom(
      "network",
      "timeout",
      "transport",
      "endpoint-unavailable",
      "relay-unavailable",
      "remote-unavailable",
      "session-pending",
      "approval-pending",
      "authentication",
      "configuration",
      "permission",
      "unsupported",
    );
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom("online", "offline", "unknown"),
        hopArb,
        hopArb,
        causeArb,
        failureReasonArb,
        (hasFailure, network, viaHop, failureHop, failureCause, failureReason) => {
          const failure = hasFailure
            ? failureReason === "authentication" ||
              failureReason === "configuration" ||
              failureReason === "permission" ||
              failureReason === "unsupported"
              ? new ConnectionBlockedError({
                  reason: failureReason,
                  detail: "fixture",
                  hop: failureHop,
                  ...(failureCause === undefined ? {} : { failureCause }),
                })
              : new ConnectionTransientError({
                  reason: failureReason,
                  detail: "fixture",
                  hop: failureHop,
                  ...(failureCause === undefined ? {} : { failureCause }),
                })
            : null;
          const state: SupervisorConnectionState = {
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network,
            phase: network === "offline" ? "offline" : failure === null ? "available" : "backoff",
            lastFailure: failure,
          };
          const diagnosis = presentConnectionDiagnosis({
            hostLabel: "Host",
            state,
            via: viaHop === "relay" || viaHop === "tunnel" ? "relay" : "direct",
          });
          if (diagnosis === null) return;
          expect(allowedLevels.has(diagnosis.degradedLevel)).toBe(true);
          expect(diagnosis.recoveryActions.length).toBeGreaterThan(0);
          for (const action of diagnosis.recoveryActions) {
            expect(allowedActions.has(action)).toBe(true);
          }
          expect(diagnosis.recoveryAction).toBe(diagnosis.recoveryActions[0]);
          if (network === "offline") {
            expect(diagnosis.degradedLevel).toBe("offline");
          }
          expect(diagnosis.degradedLevel).not.toMatch(/[A-Z]/u);
        },
      ),
      { numRuns: 200 },
    );
  });
});
