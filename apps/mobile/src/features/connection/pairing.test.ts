import { ConnectionOnboarding } from "@n9tools/client-runtime/connection";
import { resolveRemotePairingTarget } from "@n9tools/shared/remote";
import { encodeHostKeyParam } from "@n9tools/shared/remoteE2ee/tunnel";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it.each(["localhost:3773", "studio.local:3773", "studio:3773"])(
    "uses HTTP for %s, a name on the local network",
    (host) => {
      expect(buildPairingUrl(host, "code")).toBe(`http://${host}/#token=code`);
      expect(buildPairingUrl(parsePairingUrl(host).host, "code")).toBe(
        `http://${host}/#token=code`,
      );
    },
  );

  it("keeps HTTPS for a MagicDNS name", () => {
    expect(buildPairingUrl("studio.tailnet.ts.net", "code")).toBe(
      "https://studio.tailnet.ts.net/#token=code",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("pairs with the address's own origin when the address carries a query", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps mobile deep links that carry an encoded pairing url", () => {
    expect(
      extractPairingUrlFromQrPayload(
        "n9code://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token",
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://n9.berserkapi.com/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });
});

describe("host E2EE key", () => {
  const key = "q83vEjRWeJCrze8SNFZ4kKvN7xI0VniQq83vEjRWeJA";

  it("reads the key from the fragment of a direct and a hosted link", () => {
    expect(parsePairingUrl(`https://desktop.example.com/#token=abc&e2ee=${key}`)).toEqual({
      host: "https://desktop.example.com",
      code: "abc",
      hostE2eeKey: key,
    });
    expect(
      parsePairingUrl(
        `https://n9.berserkapi.com/pair?host=https%3A%2F%2Fdesktop.example.com%2F#token=abc&e2ee=${key}`,
      ),
    ).toEqual({ host: "https://desktop.example.com", code: "abc", hostE2eeKey: key });
  });

  it("leaves the key out when the link has none", () => {
    expect(parsePairingUrl("https://desktop.example.com/#token=abc")).not.toHaveProperty(
      "hostE2eeKey",
    );
    expect(buildPairingUrl("desktop.example.com", "abc")).toBe(
      "https://desktop.example.com/#token=abc",
    );
  });

  it("keeps the key through parse and build, where onboarding pins it", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("desktop.example.com", "192.168.1.100:3773", "http://10.0.0.2:3773"),
        fc.stringMatching(/^[\w-]{1,40}$/),
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        (host, code, publicKey) => {
          const hostE2eeKey = encodeHostKeyParam(publicKey);
          const pairingUrl = buildPairingUrl(host, code, hostE2eeKey);
          const parsed = parsePairingUrl(pairingUrl);
          expect(parsed.code).toBe(code);
          expect(parsed.hostE2eeKey).toBe(hostE2eeKey);
          expect(buildPairingUrl(parsed.host, parsed.code, parsed.hostE2eeKey)).toBe(pairingUrl);
          expect(ConnectionOnboarding.pairingHostE2eeKey({ pairingUrl })).toBe(hostE2eeKey);
          expect(resolveRemotePairingTarget({ pairingUrl }).credential).toBe(code);
        },
      ),
    );
  });
});
