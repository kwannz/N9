import { ConnectionOnboarding } from "@t4tools/client-runtime/connection";
import { encodeHostKeyParam } from "@t4tools/shared/remoteE2ee/tunnel";
import * as fc from "fast-check";
import { describe, expect, it } from "@effect/vitest";

import { buildPairingUrl, pairingOrigin, parsePairingUrl } from "./pairing.ts";

const keyParam = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(encodeHostKeyParam);
const code = fc.stringMatching(/^[A-Za-z0-9_-]{1,24}$/);
const host = fc.constantFrom("192.168.1.20:3773", "box.tail1234.ts.net", "http://10.0.0.2:3773");

describe("pairing links", () => {
  it("keep the host's E2EE key through parse and rebuild", () => {
    fc.assert(
      fc.property(host, code, keyParam, (h, c, key) => {
        const parsed = parsePairingUrl(buildPairingUrl(h, c, key));
        expect(parsed.code).toBe(c);
        expect(parsed.e2ee).toBe(key);
        const rebuilt = buildPairingUrl(parsed.host, parsed.code, parsed.e2ee);
        expect(ConnectionOnboarding.pairingHostE2eeKey({ pairingUrl: rebuilt })).toBe(key);
      }),
    );
  });

  it("read the key from direct and hosted links, and add none when there is none", () => {
    const key = "A".repeat(43);
    expect(parsePairingUrl(`https://box.test/#token=abc&e2ee=${key}`)).toEqual({
      host: "https://box.test",
      code: "abc",
      e2ee: key,
    });
    expect(
      parsePairingUrl(`https://app.t4.codes/pair?host=https%3A%2F%2Fbox.test#token=abc&e2ee=${key}`)
        .e2ee,
    ).toBe(key);
    expect(buildPairingUrl("box.test", "abc")).toBe("https://box.test/#token=abc");
  });
});

describe("pairingOrigin", () => {
  it("ignores case, trailing slashes, paths and codes, and tells hosts apart", () => {
    expect(pairingOrigin("Box.Test/")).toBe("https://box.test");
    expect(pairingOrigin("https://box.test/#token=abc")).toBe("https://box.test");
    expect(pairingOrigin("192.168.1.20:3773")).toBe("http://192.168.1.20:3773");
    expect(pairingOrigin("other.test")).not.toBe(pairingOrigin("box.test"));
    expect(pairingOrigin("")).toBe("");
  });
});
