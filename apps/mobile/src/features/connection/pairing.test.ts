import { resolveRemotePairingTarget } from "@n9tools/shared/remote";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { APP_LINK_SCHEMES } from "../../lib/appLinking";
import { buildPairingUrl, extractPairingUrlFromQrPayload, parsePairingUrl } from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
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
        "t4code://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token",
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });

  it("unwraps the pairing url from every N9 and legacy T4 scheme", () => {
    fc.assert(
      fc.property(fc.constantFrom(...APP_LINK_SCHEMES), fc.webUrl(), (scheme, pairingUrl) => {
        const payload = `${scheme}://pair?${new URLSearchParams({ pairingUrl })}`;
        expect(extractPairingUrlFromQrPayload(payload)).toBe(pairingUrl.trim());
      }),
    );
  });

  it("leaves links from other schemes untouched", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), (scheme) => {
        fc.pre(!(APP_LINK_SCHEMES as ReadonlyArray<string>).includes(scheme));
        const payload = `${scheme}://pair?pairingUrl=https%3A%2F%2Fhost%2F`;
        expect(extractPairingUrlFromQrPayload(payload)).toBe(payload);
      }),
    );
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t4.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });
});
