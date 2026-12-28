import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPairingAppLink,
  normalizeRemoteBaseUrl,
  readPairingAppLink,
  resolveRemotePairingTarget,
} from "./remote.ts";

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://n9.berserkapi.com/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it.each([
    ["192.168.1.5:3773", "http://192.168.1.5:3773/"],
    ["localhost:3773", "http://localhost:3773/"],
    ["[fd00::5]:3773", "http://[fd00::5]:3773/"],
    ["studio.local", "http://studio.local/"],
    ["100.101.102.103:3773", "http://100.101.102.103:3773/"],
    ["studio.tailnet.ts.net", "https://studio.tailnet.ts.net/"],
    ["203.0.113.7:3773", "https://203.0.113.7:3773/"],
    ["https://192.168.1.5:3773", "https://192.168.1.5:3773/"],
  ])("reaches a host typed as %s at %s", (host, httpBaseUrl) => {
    expect(resolveRemotePairingTarget({ host, pairingCode: "code" }).httpBaseUrl).toBe(httpBaseUrl);
  });

  it("round-trips pairing urls through app links on every channel scheme", () => {
    const pairingUrl = "https://vps.example.com/pair#token=ABC123";
    const appLink = buildPairingAppLink(pairingUrl);
    expect(appLink.startsWith("n9code://pair?")).toBe(true);
    expect(readPairingAppLink(appLink)).toBe(pairingUrl);
    expect(readPairingAppLink(appLink.replace("n9code:", "n9code-dev:"))).toBe(pairingUrl);
    expect(readPairingAppLink("n9code://pair")).toBeNull();
    expect(readPairingAppLink(appLink.replace("//pair?", "//pair/other?"))).toBeNull();
    expect(
      readPairingAppLink(`n9code://threads?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
    expect(
      readPairingAppLink(`https://pair?pairingUrl=${encodeURIComponent(pairingUrl)}`),
    ).toBeNull();
  });
});

describe("remote embedded credentials rejection", () => {
  const expectTaggedError = (run: () => unknown, tag: string) => {
    let thrown: unknown;
    try {
      run();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ _tag: tag });
  };

  it("rejects userinfo in normalized backend and pairing urls", () => {
    expectTaggedError(
      () => normalizeRemoteBaseUrl("https://user:secret@remote.example.com", "direct-host"),
      "RemoteBackendUrlInvalidError",
    );
    expectTaggedError(
      () => normalizeRemoteBaseUrl("https://user@remote.example.com", "hosted-pairing-host"),
      "RemoteBackendUrlInvalidError",
    );
    expectTaggedError(
      () =>
        resolveRemotePairingTarget({
          pairingUrl: "https://user:secret@remote.example.com/pair#token=pairing-token",
        }),
      "RemotePairingUrlInvalidError",
    );
    expectTaggedError(
      () =>
        resolveRemotePairingTarget({
          host: "https://user@remote.example.com",
          pairingCode: "pairing-token",
        }),
      "RemoteBackendUrlInvalidError",
    );
  });

  it("∀ scheme, credentials and token carrier: userinfo is rejected everywhere", () => {
    const label = fc.stringMatching(/^[a-zA-Z0-9-]{1,12}$/);
    const credentials = fc
      .tuple(label, fc.option(label, { nil: undefined }))
      .map(([user, password]) =>
        password === undefined
          ? encodeURIComponent(user)
          : `${encodeURIComponent(user)}:${encodeURIComponent(password)}`,
      );
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https", "ws", "wss"),
        credentials,
        label,
        fc.constantFrom(null, "#token=pairing-token", "?token=pairing-token"),
        (protocol, userinfo, host, carrier) => {
          const pairingUrl = `${protocol}://${userinfo}@${host}.example.com/pair${carrier ?? ""}`;
          expectTaggedError(
            () => normalizeRemoteBaseUrl(pairingUrl, "direct-host"),
            "RemoteBackendUrlInvalidError",
          );
          expectTaggedError(
            () => resolveRemotePairingTarget({ pairingUrl }),
            "RemotePairingUrlInvalidError",
          );
          expectTaggedError(
            () =>
              resolveRemotePairingTarget({
                host: `${protocol}://${userinfo}@${host}.example.com`,
                pairingCode: "pairing-code",
              }),
            "RemoteBackendUrlInvalidError",
          );
          expectTaggedError(
            () =>
              resolveRemotePairingTarget({
                pairingUrl: `https://n9.berserkapi.com/pair?host=${encodeURIComponent(
                  `${protocol}://${userinfo}@${host}.example.com`,
                )}#token=pairing-token`,
              }),
            "RemoteBackendUrlInvalidError",
          );
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ host and token: urls without userinfo still resolve", () => {
    const label = fc.stringMatching(/^[a-zA-Z0-9-]{1,12}$/);
    const token = fc.stringMatching(/^[a-zA-Z0-9._-]{1,24}$/);
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https"),
        label,
        token,
        (protocol, host, pairingToken) => {
          const target = resolveRemotePairingTarget({
            pairingUrl: `${protocol}://${host}.example.com/pair#token=${pairingToken}`,
          });
          expect(target.credential).toBe(pairingToken);
          expect(target.httpBaseUrl).not.toContain("@");
          expect(target.wsBaseUrl).not.toContain("@");
        },
      ),
      { numRuns: 250 },
    );
  });
});
