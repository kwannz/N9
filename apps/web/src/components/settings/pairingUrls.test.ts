import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ConnectionOnboarding } from "@n9tools/client-runtime/connection";
import { resolveDesktopPairingUrl, resolveHostedPairingUrl } from "./pairingUrls";

describe("settings pairing URL helpers", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("uses direct backend pairing URLs for HTTP endpoints", () => {
    expect(resolveHostedPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBeNull();
    expect(resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE")).toBe(
      "http://192.168.1.44:3773/pair#token=PAIRCODE",
    );
  });

  // Without the key, a phone that scans the code sends its sign-in and work over plain HTTP.
  it("carries the host's encryption key to the client that opens the link", () => {
    expect(
      ConnectionOnboarding.pairingHostE2eeKey({
        pairingUrl: resolveDesktopPairingUrl("http://192.168.1.44:3773", "PAIRCODE", "a-_Z09"),
      }),
    ).toBe("a-_Z09");
  });

  it("uses direct pairing URLs for HTTPS endpoints", () => {
    expect(resolveHostedPairingUrl("https://host.tailnet.example.ts.net:3773", "PAIRCODE")).toBe(
      "https://host.tailnet.example.ts.net:3773/pair#token=PAIRCODE",
    );
  });
});
