import { isPrivateNetworkHost, isTailnetHost } from "@n9tools/shared/hostClassification";
import { readHostedPairingRequest } from "@n9tools/shared/remote";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { isAppLinkProtocol } from "../../lib/appLinking";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";
/** The host's X25519 key (unpadded base64url) in the link fragment; it pins the route to E2EE. */
const HOST_E2EE_KEY_PARAM = "e2ee";

/** N9 serves plain HTTP on a local network; a public or MagicDNS name sits behind TLS. */
function servesPlainHttp(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    if (hostname.includes(":")) return true;
    if (isPrivateNetworkHost(hostname) && !isTailnetHost(hostname)) return true;

    const octets = hostname.split(".");
    return (
      octets.length === 4 &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    );
  } catch {
    return false;
  }
}

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return m(msg("Scanned QR code did not contain a pairing URL."));
  }
}

export interface ParsedPairingUrl {
  readonly host: string;
  readonly code: string;
  readonly hostE2eeKey?: string;
}

export function buildPairingUrl(host: string, code: string, hostE2eeKey?: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  if (!c) return h;
  const key = hostE2eeKey?.trim();
  const fragment = new URLSearchParams([
    ["token", c],
    ...(key ? [[HOST_E2EE_KEY_PARAM, key]] : []),
  ]).toString();

  try {
    const url = new URL(h.includes("://") ? h : `${servesPlainHttp(h) ? "http" : "https"}://${h}`);
    // The code goes to the address shown, so a query cannot name another destination.
    url.search = "";
    url.hash = fragment;
    return url.toString();
  } catch {
    return `${h}#${fragment}`;
  }
}

/** The origin a typed or pasted address pairs with, or "" when it names none. */
export function pairingOrigin(host: string): string {
  const url = buildPairingUrl(host, "-");
  try {
    return url ? new URL(url).origin : "";
  } catch {
    return "";
  }
}

const withHostE2eeKey = (pairing: ParsedPairingUrl, hashParams: URLSearchParams) => {
  const hostE2eeKey = hashParams.get(HOST_E2EE_KEY_PARAM)?.trim();
  return hostE2eeKey ? { ...pairing, hostE2eeKey } : pairing;
};

export function parsePairingUrl(url: string): ParsedPairingUrl {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };

  try {
    const parsed = new URL(trimmed);
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const hostedPairingRequest = readHostedPairingRequest(parsed);
    if (hostedPairingRequest) {
      return withHostE2eeKey(
        {
          host: hostedPairingRequest.host.replace(/\/$/, ""),
          code: hostedPairingRequest.token,
        },
        hashParams,
      );
    }

    const hashToken = hashParams.get("token");
    const queryToken = parsed.searchParams.get("token");
    const code = hashToken || queryToken || "";

    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return withHostE2eeKey({ host: parsed.toString().replace(/\/$/, ""), code }, hashParams);
  } catch {
    return { host: trimmed, code: "" };
  }
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }

  try {
    const url = new URL(trimmed);
    if (isAppLinkProtocol(url.protocol)) {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) {
        return pairingUrl;
      }
    }
  } catch {}

  return trimmed;
}
