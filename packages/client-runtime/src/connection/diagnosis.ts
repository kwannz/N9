// 职责：把连接失败状态转换为分层降级级别、恢复动作 code 与可翻译诊断展示模型。
// 边界：只读取连接状态/错误与 relay 健康结果；结构化 code 面向 web/mobile，展示文案通过 resolve 注入。
// 不变量：每个失败态映射到确定且非空的降级级别与恢复动作；不新增未翻译英文展示文案。
import {
  n9ConnectTroubleshootingUrl,
  type N9ConnectTroubleshootingSection,
} from "@n9tools/contracts";
import type { RelayEnvironmentStatusResponse } from "@n9tools/contracts/relay";
import * as DateTime from "effect/DateTime";

import type {
  ConnectionAttemptError,
  ConnectionFailureCause,
  ConnectionHop,
  SupervisorConnectionState,
} from "./model.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type ConnectionHopResult = "ok" | "failed" | "unchecked";

/** Ordered degradation tiers: degraded retries, unreachable route, blocked access, offline device. */
export type ConnectionDegradedLevel = "degraded" | "unreachable" | "blocked" | "offline";

export type ConnectionRecoveryAction =
  | "check_network"
  | "retry"
  | "wait"
  | "approve_device"
  | "update_host"
  | "fix_clock"
  | "reauth"
  | "reapprove"
  | "repair_credentials"
  | "relink"
  | "enable_connect"
  | "copy_diagnostics"
  | "check_host_connect"
  | "wake_host"
  | "check_vpn"
  | "restart_host_app"
  | "restart_device_app"
  | "pair_again"
  | "sign_out_and_in"
  | "check_permissions"
  | "check_ssh";

export interface ConnectionDiagnosisHop {
  readonly hop: ConnectionHop;
  readonly label: string;
  readonly result: ConnectionHopResult;
}

export interface ConnectionDiagnosis {
  /** Names the part that failed, e.g. "Mac mini's tunnel is offline". */
  readonly headline: string;
  readonly hops: ReadonlyArray<ConnectionDiagnosisHop>;
  readonly steps: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [label: string, value: string]>;
  /** The troubleshooting guide section for this failure. Null for direct routes, except a pending N9 Connect sign-in. */
  readonly moreInfoUrl: string | null;
  /** Structured degradation tier; consumers format it instead of parsing localized copy. */
  readonly degradedLevel: ConnectionDegradedLevel;
  /** Primary recovery action code followed by secondary actions, all structured and localized by callers. */
  readonly recoveryActions: ReadonlyArray<ConnectionRecoveryAction>;
  /** Equal to `recoveryActions[0]`, for callers that only render one primary action. */
  readonly recoveryAction: ConnectionRecoveryAction;
}

export interface ConnectionDiagnosisInput {
  readonly hostLabel: string;
  readonly state: SupervisorConnectionState;
  /** The environment's usual route, used when the failure does not name one. */
  readonly via: "relay" | "direct";
  /** The relay's last health check, which can name a cause before any connect attempt. */
  readonly relayStatus?: Pick<
    RelayEnvironmentStatusResponse,
    "status" | "endpointFailure" | "endpointStatus" | "offlineReason"
  > | null;
  readonly clientVersion?: string | undefined;
  readonly serverVersion?: string | null | undefined;
}

interface Located {
  readonly hop: ConnectionHop;
  readonly cause:
    | ConnectionFailureCause
    | "offline"
    | "outdated"
    | "released"
    | "session_pending"
    | null;
  /** The failure named no hop, so the hops before this one were never probed. */
  readonly guessed?: true;
}

const NOT_ANSWERING: ReadonlySet<ConnectionFailureCause> = new Set([
  "origin_unreachable",
  "invalid_response",
]);

function locate(input: ConnectionDiagnosisInput): Located | null {
  const failure = input.state.lastFailure;
  if (input.state.network === "offline" || input.state.phase === "offline") {
    return { hop: "device", cause: "offline" };
  }
  if (failure?._tag === "ConnectionBlockedError" && failure.serverUpdateRequired) {
    return { hop: "server", cause: "outdated" };
  }
  if (failure?.reason === "session-pending") {
    return { hop: "device", cause: "session_pending" };
  }
  if (failure?.hop !== undefined) {
    return { hop: failure.hop, cause: failure.failureCause ?? null };
  }
  if (failure !== null) {
    const unreachable =
      failure.reason === "network" ||
      failure.reason === "timeout" ||
      failure.reason === "transport";
    const via = failure.via ?? input.via;
    return {
      hop: unreachable && via === "relay" ? "tunnel" : "server",
      cause: null,
      guessed: true,
    };
  }
  const status = input.relayStatus;
  if (status?.status !== "offline") return null;
  if (status.offlineReason === "tunnel_released") return { hop: "tunnel", cause: "released" };
  const cause = status.endpointFailure ?? null;
  return { hop: cause !== null && NOT_ANSWERING.has(cause) ? "server" : "tunnel", cause };
}

function headline(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  resolve: M,
): string {
  switch (located.cause) {
    case "offline":
      return resolve(msg("This device is offline"));
    case "session_pending":
      return resolve(msg("This device is still loading its N9 Connect sign-in"));
    case "approval_pending":
      return resolve(msg`${{ host }} is waiting for someone to approve this device`);
    case "outdated":
      return resolve(msg`${{ host }} runs an older N9`);
    case "other_environment":
      return resolve(msg`Another N9 install answers at ${{ host }}'s address`);
    case "clock_skew":
      return resolve(msg("This device's clock is off"));
    case "session_expired":
      return resolve(msg`This device's session on ${{ host }} expired`);
    case "session_revoked":
      return resolve(msg`This device's access to ${{ host }} was revoked`);
    case "missing_credential":
      return resolve(msg`N9 on ${{ host }} did not receive this device's sign-in`);
    case "dpop_proof_rejected":
      return located.hop === "relay"
        ? resolve(msg("N9 Connect rejected this device's sign-in proof"))
        : resolve(msg`N9 on ${{ host }} rejected this device's sign-in proof`);
    case "not_linked":
      return resolve(msg`${{ host }} is not linked to your N9 Connect account`);
    case "relay_error":
      return resolve(msg("N9 Connect returned an error"));
    case "tunnel_pending":
      return resolve(msg`${{ host }}'s tunnel is still being set up`);
    case "tunnel_not_enabled":
      return resolve(msg`N9 Connect is not turned on for ${{ host }}`);
    case "released":
    case "tunnel_down":
      return resolve(msg`${{ host }}'s tunnel is offline`);
    case "origin_unreachable":
      return resolve(msg`Tunnel works, but N9 on ${{ host }} did not answer`);
    case "invalid_response":
      return resolve(msg`N9 on ${{ host }} sent an unexpected answer`);
    case "dns":
      return resolve(msg`${{ host }}'s tunnel address did not resolve`);
    case "tls":
      return resolve(msg`Secure connection to ${{ host }}'s tunnel failed`);
    case "refused":
      return resolve(msg`${{ host }}'s tunnel refused the connection`);
    case "timeout":
      return resolve(msg`${{ host }} did not answer in time`);
    case "ssh":
      return resolve(msg`N9 could not set up ${{ host }} over SSH`);
    case "unknown":
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return resolve(msg("This device could not prepare the connection"));
    case "relay":
      return failure?.reason === "authentication"
        ? resolve(msg("N9 Connect did not accept this device's sign-in"))
        : resolve(msg("This device can't reach N9 Connect"));
    case "tunnel":
      // The relay already reached the host when this device fails on its own.
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? resolve(msg`This device can't reach ${{ host }}'s tunnel`)
        : resolve(msg`N9 Connect could not reach ${{ host }}'s tunnel`);
    case "server":
      if (failure?.reason === "permission") {
        return resolve(msg`This device does not have permission to access ${{ host }}`);
      }
      return failure?.reason === "authentication"
        ? resolve(msg`N9 on ${{ host }} did not accept this device`)
        : resolve(msg`N9 on ${{ host }} did not answer`);
  }
}

function steps(
  host: string,
  located: Located,
  failure: ConnectionAttemptError | null,
  relayPath: boolean,
  resolve: M,
): string[] {
  const checkHost = resolve(
    msg`On ${{ host }}, check Settings > Sharing & access or run \`n9 connect status\`.`,
  );
  switch (located.cause) {
    case "offline":
      return [resolve(msg("Connect this device to the internet. N9 reconnects on its own."))];
    case "session_pending":
      return [
        resolve(msg("Wait a moment. N9 retries on its own.")),
        resolve(msg("If it keeps waiting, reload or restart N9 on this device.")),
      ];
    case "approval_pending": {
      const code =
        failure?._tag === "ConnectionTransientError" ? failure.verificationCode : undefined;
      return [
        code
          ? resolve(
              msg`On a device already connected to ${{ host }}, open Settings > Sharing & access and approve the device showing ${{ code }}.`,
            )
          : resolve(
              msg`On a device already connected to ${{ host }}, open Settings > Sharing & access and approve this device.`,
            ),
        resolve(
          msg`Or run \`n9 auth connect-device approve ${{ code: code ?? "<code>" }}\` on ${{ host }}.`,
        ),
      ];
    }
    case "outdated":
      return [resolve(msg`Update N9 on ${{ host }}.`)];
    case "other_environment":
      return [
        resolve(
          msg`Check that this address still belongs to ${{ host }}. It can change hands, for example on another network.`,
        ),
        resolve(
          msg`If N9 was reinstalled on ${{ host }}, remove it from this device and add it again.`,
        ),
      ];
    case "clock_skew":
      return [
        resolve(
          msg`Turn on automatic date and time on this device and on ${{ host }}, then retry.`,
        ),
      ];
    case "session_expired":
      return [
        relayPath
          ? resolve(
              msg`This device's session on ${{ host }} expired. Retry, or sign out of N9 Connect and sign in again.`,
            )
          : resolve(
              msg`This device's session on ${{ host }} expired. Pair it again with a new pairing link from ${{ host }}.`,
            ),
      ];
    case "session_revoked":
      return [
        relayPath
          ? resolve(
              msg`This device's access to ${{ host }} was revoked. Retry, or approve this device again on ${{ host }}.`,
            )
          : resolve(
              msg`This device's access to ${{ host }} was revoked. Pair it again with a new pairing link from ${{ host }}.`,
            ),
      ];
    case "missing_credential":
      return [
        relayPath
          ? resolve(msg("Retry. If it keeps failing, sign out of N9 Connect and sign in again."))
          : resolve(
              msg`Check whether a reverse proxy in front of ${{ host }} is stripping the Authorization header, or pair this device again with a new pairing link from ${{ host }}.`,
            ),
      ];
    case "dpop_proof_rejected":
      return [
        relayPath
          ? resolve(msg("Retry. If it keeps failing, sign out of N9 Connect and sign in again."))
          : resolve(
              msg`Retry. If it keeps failing, check any proxy between this device and ${{ host }}, or pair this device again.`,
            ),
      ];
    case "not_linked":
      return [
        resolve(
          msg("Check that this device is signed in to the same N9 Connect account as the host."),
        ),
        resolve(msg`On ${{ host }}, open Settings > Sharing & access and turn N9 Connect on.`),
      ];
    case "tunnel_pending":
      return [resolve(msg("Wait a minute. N9 retries on its own.")), checkHost];
    case "relay_error":
      return [
        resolve(msg("Wait a few minutes. N9 retries on its own.")),
        resolve(msg("If it keeps failing, copy the diagnostics and report it.")),
      ];
    case "tunnel_not_enabled":
      return [
        resolve(msg`On ${{ host }}, open Settings > Sharing & access and turn N9 Connect on.`),
      ];
    case "released":
    case "tunnel_down":
      return [
        resolve(msg`Make sure ${{ host }} is awake and N9 is running on it.`),
        checkHost,
        resolve(
          msg`A VPN or Tailscale exit node on ${{ host }} can block the tunnel (port 7844). Turn it off or allow the tunnel.`,
        ),
      ];
    case "origin_unreachable":
    case "invalid_response":
      return [resolve(msg`Open or restart N9 on ${{ host }}.`), checkHost];
    // The relay saw these on its way to the host, so the fix is on the host.
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
      return [resolve(msg`Make sure ${{ host }} is awake and online.`), checkHost];
    case "ssh":
      return failure === null ? [] : [failure.detail.split("\n\n", 1)[0]!];
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return [
        resolve(msg("Restart N9 on this device.")),
        resolve(msg`If it keeps failing, remove ${{ host }} from this device and add it again.`),
      ];
    case "relay":
      return failure?.reason === "authentication"
        ? [resolve(msg("Sign out of N9 Connect and sign in again."))]
        : [
            resolve(msg("Check this device's internet connection.")),
            resolve(msg("A VPN, firewall, or ad blocker on this device can block N9 Connect.")),
          ];
    case "tunnel":
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? [
            resolve(msg("A VPN, firewall, or DNS filter on this device can block the tunnel.")),
            resolve(msg("Try another network, or add a direct route such as a Tailscale address.")),
          ]
        : [resolve(msg`Make sure ${{ host }} is awake and online.`), checkHost];
    case "server":
      if (failure?.reason === "permission") {
        return [
          relayPath
            ? resolve(
                msg`This device's sign-in to ${{ host }} does not grant the required access. Retry, or sign out of N9 Connect and sign in again.`,
              )
            : resolve(
                msg`This device's sign-in to ${{ host }} does not grant the required access. Pair it again with a pairing link from ${{ host }} that grants the needed permissions.`,
              ),
        ];
      }
      return failure?.reason === "authentication"
        ? [
            relayPath
              ? resolve(
                  msg`N9 on ${{ host }} did not accept this device's sign-in. Retry, or sign out of N9 Connect and sign in again.`,
                )
              : resolve(
                  msg`This device's sign-in to ${{ host }} expired or was revoked. Pair it again with a new pairing link from ${{ host }}.`,
                ),
          ]
        : [
            resolve(msg`Make sure N9 is running on ${{ host }}.`),
            resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
          ];
  }
}

function helpSection(
  located: Located,
  failure: ConnectionAttemptError | null,
): N9ConnectTroubleshootingSection {
  switch (located.cause) {
    case "offline":
      return "this-device-cant-reach-n9-connect";
    case "outdated":
      return "the-host-runs-an-older-n9-code";
    case "clock_skew":
      return "the-clock-is-off";
    case "session_pending":
    case "approval_pending":
    case "session_expired":
    case "session_revoked":
    case "missing_credential":
    case "dpop_proof_rejected":
    case "not_linked":
    case "tunnel_not_enabled":
    case "other_environment":
      return "sign-in-account-or-link-problems";
    case "relay_error":
      return "n9-connect-returned-an-error";
    case "released":
    case "tunnel_down":
    case "tunnel_pending":
      return "the-hosts-tunnel-is-offline";
    case "origin_unreachable":
    case "invalid_response":
      return "the-tunnel-works-but-n9-code-does-not-answer";
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
    case "ssh":
      return "the-n9-connect-address-does-not-resolve-or-answer";
    case null:
      break;
  }
  const onThisDevice =
    failure?.reason === "network" ||
    failure?.reason === "transport" ||
    failure?.reason === "timeout";
  switch (located.hop) {
    case "device":
      return "this-device-cant-reach-n9-connect";
    case "relay":
      return failure?.reason === "authentication"
        ? "sign-in-account-or-link-problems"
        : "this-device-cant-reach-n9-connect";
    case "tunnel":
      return onThisDevice ? "this-device-cant-reach-n9-connect" : "the-hosts-tunnel-is-offline";
    case "server":
      return failure?.reason === "authentication" || failure?.reason === "permission"
        ? "sign-in-account-or-link-problems"
        : "the-tunnel-works-but-n9-code-does-not-answer";
  }
}

function degradedLevel(
  located: Located,
  failure: ConnectionAttemptError | null,
): ConnectionDegradedLevel {
  switch (located.cause) {
    case "offline":
      return "offline";
    case "session_pending":
    case "tunnel_pending":
    case "relay_error":
      return "degraded";
    case "approval_pending":
    case "outdated":
    case "clock_skew":
    case "session_expired":
    case "session_revoked":
    case "missing_credential":
    case "dpop_proof_rejected":
    case "not_linked":
    case "tunnel_not_enabled":
    case "other_environment":
      return "blocked";
    case "released":
    case "tunnel_down":
    case "origin_unreachable":
    case "invalid_response":
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
    case "ssh":
      return "unreachable";
    case null:
      break;
  }
  if (
    failure?.reason === "network" ||
    failure?.reason === "timeout" ||
    failure?.reason === "transport" ||
    failure?.reason === "endpoint-unavailable" ||
    failure?.reason === "relay-unavailable" ||
    failure?.reason === "remote-unavailable"
  ) {
    return "unreachable";
  }
  if (
    failure?.reason === "authentication" ||
    failure?.reason === "permission" ||
    failure?.reason === "configuration" ||
    failure?.reason === "unsupported" ||
    failure?.reason === "approval-pending"
  ) {
    return "blocked";
  }
  return located.hop === "device" ? "degraded" : "unreachable";
}

function recoveryActions(
  located: Located,
  failure: ConnectionAttemptError | null,
): ReadonlyArray<ConnectionRecoveryAction> {
  switch (located.cause) {
    case "offline":
      return ["check_network", "retry"];
    case "session_pending":
      return ["wait", "retry"];
    case "approval_pending":
      return ["approve_device", "retry"];
    case "outdated":
      return ["update_host"];
    case "other_environment":
      return ["pair_again"];
    case "clock_skew":
      return ["fix_clock"];
    case "session_expired":
      return ["reauth", "retry"];
    case "session_revoked":
      return ["reapprove"];
    case "missing_credential":
      return ["repair_credentials"];
    case "dpop_proof_rejected":
      return ["repair_credentials", "reapprove"];
    case "not_linked":
      return ["relink", "enable_connect"];
    case "relay_error":
      return ["wait", "copy_diagnostics"];
    case "tunnel_pending":
      return ["wait", "check_host_connect"];
    case "tunnel_not_enabled":
      return ["enable_connect"];
    case "released":
    case "tunnel_down":
      return ["wake_host", "check_host_connect", "check_vpn"];
    case "origin_unreachable":
    case "invalid_response":
      return ["restart_host_app", "check_host_connect"];
    case "dns":
    case "tls":
    case "refused":
    case "timeout":
    case "unknown":
      return ["wake_host", "check_host_connect"];
    case "ssh":
      return ["check_ssh", "retry"];
    case null:
      break;
  }
  switch (located.hop) {
    case "device":
      return ["restart_device_app", "pair_again"];
    case "relay":
      return failure?.reason === "authentication"
        ? ["sign_out_and_in"]
        : ["check_network", "check_vpn"];
    case "tunnel":
      return failure?.reason === "network" ||
        failure?.reason === "transport" ||
        failure?.reason === "timeout"
        ? ["check_vpn", "check_network"]
        : ["wake_host", "check_host_connect"];
    case "server":
      if (failure?.reason === "permission") {
        return ["check_permissions", "sign_out_and_in"];
      }
      return failure?.reason === "authentication"
        ? ["reauth", "pair_again"]
        : ["restart_host_app", "retry"];
  }
}

const N9_CONNECT_NAME = "N9 Connect";

const HOP_ORDER = {
  relay: ["device", "relay", "tunnel", "server"],
  direct: ["device", "server"],
} as const;

function hopLabel(hop: ConnectionHop, host: string, resolve: M): string {
  switch (hop) {
    case "device":
      return resolve(msg("This device"));
    case "relay":
      return N9_CONNECT_NAME;
    case "tunnel":
      return resolve(msg`${{ host }} tunnel`);
    case "server":
      return resolve(msg`N9 on ${{ host }}`);
  }
}

/**
 * Turns a connection state into what failed, in order, and what to try. Returns
 * null when nothing has failed. Web and mobile render this same model.
 */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: M = mFallback,
): ConnectionDiagnosis | null {
  const located = locate(input);
  if (located === null) return null;
  const host = input.hostLabel;
  const failure = input.state.lastFailure;
  const relayPath =
    located.hop === "relay" ||
    located.hop === "tunnel" ||
    (failure === null && input.relayStatus?.status === "offline") ||
    (failure?.via ?? input.via) === "relay";
  const order: ReadonlyArray<ConnectionHop> = HOP_ORDER[relayPath ? "relay" : "direct"];
  const failedIndex = order.indexOf(located.hop);
  const hops = order.map((hop, index): ConnectionDiagnosisHop => ({
    hop,
    label: hopLabel(hop, host, resolve),
    result:
      index === failedIndex
        ? "failed"
        : index < failedIndex && located.guessed !== true
          ? "ok"
          : "unchecked",
  }));

  // The relay health check only explains the state when no attempt has failed yet.
  const httpStatus = failure !== null ? failure.httpStatus : input.relayStatus?.endpointStatus;
  const facts: Array<readonly [string, string]> = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push([label, String(value)]);
  };
  add(
    resolve(msg({ context: "diagnostics field label" })`Cause`),
    located.cause ?? failure?.reason,
  );
  add(resolve(msg("HTTP status")), httpStatus);
  add(
    resolve(msg({ context: "diagnostics field label" })`Attempts`),
    input.state.attempt > 0 ? input.state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    input.state.retryAt === null
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(input.state.retryAt)),
  );
  add(
    resolve(msg({ context: "diagnostics field label" })`Route`),
    relayPath ? "N9 Connect" : resolve(msg({ context: "connection route" })`Direct`),
  );
  add(resolve(msg("App version")), input.clientVersion);
  add(resolve(msg("Host version")), input.serverVersion);
  add(resolve(msg({ context: "diagnostics field label" })`Error`), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);

  const actions = recoveryActions(located, failure);
  return {
    headline: headline(host, located, failure, resolve),
    hops,
    steps: steps(host, located, failure, relayPath, resolve),
    facts,
    moreInfoUrl:
      relayPath || located.cause === "session_pending"
        ? n9ConnectTroubleshootingUrl(helpSection(located, failure))
        : null,
    degradedLevel: degradedLevel(located, failure),
    recoveryActions: actions,
    recoveryAction: actions[0]!,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `N9 connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
    ...(diagnosis.moreInfoUrl ? ["", `More info: ${diagnosis.moreInfoUrl}`] : []),
  ].join("\n");
}
