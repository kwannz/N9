import { nobleAesGcm } from "@t4tools/shared/remoteE2ee/session";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { type NativeAesGcm, resolveAesGcm } from "./e2eeAesGcm";

/** Stands in for CryptoKit / javax.crypto: same `ciphertext‖tag` layout, null on a bad tag. */
const faithfulNative: NativeAesGcm = {
  aesGcmSeal: (key, iv, aad, plaintext) => nobleAesGcm.seal(key, iv, aad, plaintext),
  aesGcmOpen: (key, iv, aad, sealed) => nobleAesGcm.open(key, iv, aad, sealed),
};

const bytes = (length: number) => fc.uint8Array({ minLength: length, maxLength: length });
const frame = fc.record({
  key: bytes(32),
  iv: bytes(12),
  aad: fc.uint8Array({ maxLength: 64 }),
  plaintext: fc.uint8Array({ maxLength: 4096 }),
});

describe("resolveAesGcm", () => {
  it("uses noble when the native module or its functions are missing", () => {
    expect(resolveAesGcm(null)).toBe(nobleAesGcm);
    expect(resolveAesGcm({})).toBe(nobleAesGcm);
    expect(resolveAesGcm({ aesGcmSeal: faithfulNative.aesGcmSeal })).toBe(nobleAesGcm);
  });

  it("uses a native provider that interoperates with noble in both directions", () => {
    const provider = resolveAesGcm(faithfulNative);
    expect(provider).not.toBe(nobleAesGcm);
    fc.assert(
      fc.property(frame, ({ key, iv, aad, plaintext }) => {
        const sealed = provider.seal(key, iv, aad, plaintext);
        expect(sealed).toEqual(nobleAesGcm.seal(key, iv, aad, plaintext));
        expect(nobleAesGcm.open(key, iv, aad, sealed)).toEqual(plaintext);
        expect(provider.open(key, iv, aad, nobleAesGcm.seal(key, iv, aad, plaintext))).toEqual(
          plaintext,
        );
      }),
    );
  });

  it("returns null, never plaintext, for a tampered frame or a throwing native open", () => {
    const provider = resolveAesGcm(faithfulNative);
    fc.assert(
      fc.property(frame, fc.nat(), ({ key, iv, aad, plaintext }, at) => {
        const sealed = provider.seal(key, iv, aad, plaintext);
        sealed[at % sealed.length]! ^= 1;
        expect(provider.open(key, iv, aad, sealed)).toBeNull();
      }),
    );
    let throwing = false;
    const flaky = resolveAesGcm({
      ...faithfulNative,
      aesGcmOpen: (...args) => {
        if (throwing) throw new Error("native failure");
        return faithfulNative.aesGcmOpen(...args);
      },
    });
    throwing = true;
    expect(
      flaky.open(new Uint8Array(32), new Uint8Array(12), new Uint8Array(), new Uint8Array(16)),
    ).toBeNull();
  });

  it("falls back to noble when the native layout disagrees or it accepts a forged tag", () => {
    const tagFirst: NativeAesGcm = {
      aesGcmSeal: (key, iv, aad, plaintext) => {
        const sealed = nobleAesGcm.seal(key, iv, aad, plaintext);
        const split = sealed.length - 16;
        return Uint8Array.from([...sealed.subarray(split), ...sealed.subarray(0, split)]);
      },
      aesGcmOpen: faithfulNative.aesGcmOpen,
    };
    const unauthenticated: NativeAesGcm = {
      aesGcmSeal: faithfulNative.aesGcmSeal,
      aesGcmOpen: (_key, _iv, _aad, sealed) => sealed.subarray(0, sealed.length - 16),
    };
    const broken: NativeAesGcm = {
      aesGcmSeal: () => {
        throw new Error("no CryptoKit");
      },
      aesGcmOpen: faithfulNative.aesGcmOpen,
    };
    const plainArrays = {
      aesGcmSeal: (...args: Parameters<NativeAesGcm["aesGcmSeal"]>) => [
        ...faithfulNative.aesGcmSeal(...args),
      ],
      aesGcmOpen: (...args: Parameters<NativeAesGcm["aesGcmOpen"]>) => {
        const opened = faithfulNative.aesGcmOpen(...args);
        return opened === null ? null : [...opened];
      },
    } as unknown as NativeAesGcm;
    // A bridge that reads the whole backing buffer instead of the view it was given.
    const wholeBuffer = (bytes: Uint8Array) => new Uint8Array(bytes.buffer);
    const ignoresOffset: NativeAesGcm = {
      aesGcmSeal: (key, iv, aad, plaintext) =>
        faithfulNative.aesGcmSeal(
          wholeBuffer(key),
          wholeBuffer(iv),
          wholeBuffer(aad),
          wholeBuffer(plaintext),
        ),
      aesGcmOpen: (key, iv, aad, sealed) =>
        faithfulNative.aesGcmOpen(
          wholeBuffer(key),
          wholeBuffer(iv),
          wholeBuffer(aad),
          wholeBuffer(sealed),
        ),
    };
    expect(resolveAesGcm(plainArrays)).toBe(nobleAesGcm);
    expect(resolveAesGcm(ignoresOffset)).toBe(nobleAesGcm);
    expect(resolveAesGcm(tagFirst)).toBe(nobleAesGcm);
    expect(resolveAesGcm(unauthenticated)).toBe(nobleAesGcm);
    expect(resolveAesGcm(broken)).toBe(nobleAesGcm);
  });
});
