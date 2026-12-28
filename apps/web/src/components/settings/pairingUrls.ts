import { setPairingTokenOnUrl } from "@n9tools/shared/remote";

export function resolveDesktopPairingUrl(
  endpointUrl: string,
  credential: string,
  e2eeHostKey?: string,
): string {
  const url = new URL(endpointUrl);
  url.pathname = "/pair";
  return setPairingTokenOnUrl(url, credential, e2eeHostKey).toString();
}

export function resolveHostedPairingUrl(
  endpointUrl: string,
  credential: string,
  e2eeHostKey?: string,
): string | null {
  const url = new URL(endpointUrl);
  if (url.protocol !== "https:") {
    return null;
  }

  return resolveDesktopPairingUrl(endpointUrl, credential, e2eeHostKey);
}
