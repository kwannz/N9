import { isPrivateNetworkHost, isTailnetHost } from "@n9tools/shared/hostClassification";
import { readHostedPairingRequest } from "@n9tools/shared/remote";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";

// apps/mobile's features/connection/pairing.ts.

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";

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

export interface PairingFields {
  readonly host: string;
  readonly code: string;
  /** The host's pinned E2EE key (`e2ee=` in the link's fragment); empty when the link has none. */
  readonly e2ee: string;
}

export function buildPairingUrl(host: string, code: string, e2ee = ""): string {
  const h = host.trim();
  const c = code.trim();
  const k = e2ee.trim();
  if (!h) return "";
  if (!c) return h;
  const fragment = new URLSearchParams([["token", c], ...(k ? [["e2ee", k]] : [])]).toString();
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

export function parsePairingUrl(url: string): PairingFields {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "", e2ee: "" };
  try {
    const parsed = new URL(trimmed);
    const hashParams = new URLSearchParams(parsed.hash.slice(1));
    const e2ee = hashParams.get("e2ee")?.trim() ?? "";
    const hosted = readHostedPairingRequest(parsed);
    if (hosted) return { host: hosted.host.replace(/\/$/, ""), code: hosted.token, e2ee };
    const code = hashParams.get("token") || parsed.searchParams.get("token") || "";
    parsed.hash = "";
    parsed.search = "";
    parsed.pathname = "/";
    return { host: parsed.toString().replace(/\/$/, ""), code, e2ee };
  } catch {
    return { host: trimmed, code: "", e2ee: "" };
  }
}

/** QR deep links: `n9:`, or `n9code:` from servers older than the N9 rename. */
const PAIRING_LINK_PROTOCOL = /^(?:n9|n9code):$/;

/** The pairing link in a scanned QR code: an app deep link's `pairingUrl`, or the text. */
export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) throw new Error(m(msg("Scanned QR code did not contain a pairing URL.")));
  try {
    const url = new URL(trimmed);
    if (PAIRING_LINK_PROTOCOL.test(url.protocol)) {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) return pairingUrl;
    }
  } catch {}
  return trimmed;
}
