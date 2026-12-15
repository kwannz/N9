// 职责：验证 E2EE v2 移植与 Orca 原版逐字节互通，并以属性测试固化会话安全不变量。
// 边界与依赖：参照向量 orcaVectors.fixture.json 由 Orca 1.4.301 自带运行时生成；随机输入由 fast-check 构造。
// 核心不变量：往返恒等；篡改/重放/乱序/截断恒被拒且会话永久作废；公钥不匹配或降级的握手恒失败。

// oxlint-disable-next-line effecttsgo/node-builtin-import -- stands in for a platform AES-GCM; Effect has no synchronous cipher.
import * as NodeCrypto from "node:crypto";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  BinaryChannelOpcode,
  decodeBinaryChannelFrame,
  encodeBinaryChannelFrame,
} from "./binaryChannel.ts";
import { decodeCanonicalBase64, encodeBase64 } from "./bytes.ts";
import { type E2eeCipher, encodeE2eeTranscript, validateE2eeHandshake } from "./contract.ts";

import {
  type AesGcmProvider,
  deriveKeySchedule,
  deriveSharedKey,
  keyPairFromSecretKey,
  sealFrame,
} from "./crypto.ts";
import { encodeDeviceProofMessage } from "./deviceProof.ts";
import vectors from "./orcaVectors.fixture.json" with { type: "json" };
import { type E2eeSession, acceptClientHello, createClientHandshake } from "./session.ts";
import {
  type TunnelMessage,
  decodeHostKeyParam,
  decodeTunnelMessage,
  encodeHostKeyParam,
  encodeTunnelMessage,
} from "./tunnel.ts";

const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

let seed = 1;
const deterministicRandom = (length: number) =>
  Uint8Array.from({ length }, () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff);

describe("Orca interop vectors", () => {
  it("derives the same public keys and shared key", () => {
    const client = keyPairFromSecretKey(fromHex(vectors.clientSecretKeyHex));
    const host = keyPairFromSecretKey(fromHex(vectors.hostSecretKeyHex));
    expect(toHex(client.publicKey)).toBe(vectors.clientPublicKeyHex);
    expect(toHex(host.publicKey)).toBe(vectors.hostPublicKeyHex);
    for (const vector of vectors.vectors) {
      expect(toHex(deriveSharedKey(client.secretKey, host.publicKey))).toBe(vector.sharedKeyHex);
      expect(toHex(deriveSharedKey(host.secretKey, client.publicKey))).toBe(vector.sharedKeyHex);
    }
  });

  it.each(vectors.vectors)(
    "matches transcript, key schedule and frames (cipher $cipher)",
    (vector) => {
      const handshake = validateE2eeHandshake(vector.hello, vector.ready);
      expect(handshake).not.toBeNull();
      const transcript = encodeE2eeTranscript(handshake!);
      expect(toHex(transcript)).toBe(vector.transcriptHex);
      const schedule = deriveKeySchedule({
        sharedSecret: fromHex(vector.sharedKeyHex),
        transcript,
        clientNonce: fromHex(vectors.clientNonceHex),
        desktopNonce: fromHex(vectors.hostNonceHex),
      });
      expect(toHex(schedule.mobileToDesktopKey)).toBe(vector.m2dKeyHex);
      expect(toHex(schedule.desktopToMobileKey)).toBe(vector.d2mKeyHex);
      expect(toHex(schedule.sessionId)).toBe(vector.sessionIdHex);
      expect(toHex(schedule.transcriptHash)).toBe(vector.transcriptHashHex);
      const cipher = (vector.cipher ?? "xsalsa20-poly1305") as E2eeCipher;
      for (const frame of vector.frames) {
        const direction = frame.direction as "mobile-to-desktop" | "desktop-to-mobile";
        const sealed = sealFrame({
          key:
            direction === "mobile-to-desktop"
              ? schedule.mobileToDesktopKey
              : schedule.desktopToMobileKey,
          sessionId: schedule.sessionId,
          direction,
          payloadKind: frame.payloadKind as "text" | "binary",
          counter: BigInt(frame.counter),
          cipher,
          payload: fromHex(frame.payloadHex),
        });
        expect(toHex(sealed)).toBe(frame.frameHex);
      }
    },
  );

  it("completes a live handshake that reproduces Orca's frames", () => {
    for (const vector of vectors.vectors) {
      const offered = vector.hello.capabilities.ciphers as ReadonlyArray<E2eeCipher> | undefined;
      const client = createClientHandshake({
        pinnedHostPublicKey: fromHex(vectors.hostPublicKeyHex),
        randomBytes: deterministicRandom,
        clientSecretKey: fromHex(vectors.clientSecretKeyHex),
        clientNonce: fromHex(vectors.clientNonceHex),
        ...(offered ? { ciphers: offered } : {}),
      });
      expect(client.hello).toEqual(vector.hello);
      const host = acceptClientHello({
        hello: client.hello,
        hostKeyPair: keyPairFromSecretKey(fromHex(vectors.hostSecretKeyHex)),
        randomBytes: deterministicRandom,
        supportedCiphers: [(vector.cipher ?? "xsalsa20-poly1305") as E2eeCipher],
        desktopNonce: fromHex(vectors.hostNonceHex),
      });
      expect(host?.ready).toEqual(vector.ready);
      const session = client.acceptReady(host!.ready)!;
      const first = vector.frames.find(
        (f) => f.direction === "mobile-to-desktop" && f.payloadKind === "text",
      )!;
      expect(toHex(session.seal("text", fromHex(first.payloadHex)))).toBe(first.frameHex);
    }
  });

  it("matches device proof and binary channel encodings", () => {
    const hash = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 5) & 0xff);
    expect(toHex(encodeDeviceProofMessage("auth", hash))).toBe(vectors.deviceProofMessageHex);
    for (const frame of vectors.channelFrames) {
      const encoded = encodeBinaryChannelFrame({
        opcode: frame.opcode as BinaryChannelOpcode,
        channel: frame.channel,
        payload: fromHex(frame.payloadHex),
      });
      expect(toHex(encoded)).toBe(frame.frameHex);
    }
  });
});

const cipherArb = fc.constantFrom<E2eeCipher>("xsalsa20-poly1305", "aes-256-gcm");
const payloadArb = fc.uint8Array({ maxLength: 256 });
const kindArb = fc.constantFrom<"text" | "binary">("text", "binary");

function pair(cipher: E2eeCipher, random = deterministicRandom) {
  const hostKeyPair = keyPairFromSecretKey(random(32));
  const client = createClientHandshake({
    pinnedHostPublicKey: hostKeyPair.publicKey,
    randomBytes: random,
    ciphers: [cipher],
  });
  const host = acceptClientHello({
    hello: client.hello,
    hostKeyPair,
    randomBytes: random,
    supportedCiphers: ["xsalsa20-poly1305", "aes-256-gcm"],
  })!;
  return { client: client.acceptReady(host.ready)!, host: host.session };
}

const expectClosed = (session: E2eeSession, run: () => unknown) => {
  expect(run).toThrow();
  expect(session.closed).toBe(true);
  expect(() => session.seal("text", new Uint8Array(1))).toThrow();
};

describe("E2EE session properties", () => {
  it("∀ frame sequences, open(seal(m)) = m in both directions", () => {
    fc.assert(
      fc.property(
        cipherArb,
        fc.array(fc.tuple(fc.boolean(), kindArb, payloadArb), { maxLength: 20 }),
        (cipher, messages) => {
          const { client, host } = pair(cipher);
          for (const [toHost, kind, payload] of messages) {
            const [sender, receiver] = toHost ? [client, host] : [host, client];
            expect(receiver.open(kind, sender.seal(kind, payload))).toEqual(payload);
          }
        },
      ),
    );
  });

  it("∀ single-bit tampering, the frame is rejected and the session closes", () => {
    fc.assert(
      fc.property(
        cipherArb,
        payloadArb,
        fc.nat(),
        fc.integer({ min: 0, max: 7 }),
        (cipher, payload, at, bit) => {
          const { client, host } = pair(cipher);
          const frame = client.seal("binary", payload);
          const index = at % frame.length;
          frame[index]! ^= 1 << bit;
          expectClosed(host, () => host.open("binary", frame));
        },
      ),
    );
  });

  it("∀ replays, reorders, kind swaps and truncations, the receiver rejects", () => {
    fc.assert(
      fc.property(
        cipherArb,
        payloadArb,
        payloadArb,
        fc.constantFrom("replay", "reorder", "kind", "truncate"),
        (cipher, a, b, attack) => {
          const { client, host } = pair(cipher);
          const first = client.seal("text", a);
          const second = client.seal("text", b);
          if (attack === "replay") {
            host.open("text", first);
            expectClosed(host, () => host.open("text", first));
          } else if (attack === "reorder") {
            expectClosed(host, () => host.open("text", second));
          } else if (attack === "kind") {
            expectClosed(host, () => host.open("binary", first));
          } else {
            expectClosed(host, () => host.open("text", first.subarray(0, first.length - 1)));
          }
        },
      ),
    );
  });

  it("∀ host keys other than the pinned one, the client refuses the ready", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (otherSecret) => {
        const pinned = keyPairFromSecretKey(deterministicRandom(32));
        const impostor = keyPairFromSecretKey(otherSecret);
        fc.pre(toHex(impostor.publicKey) !== toHex(pinned.publicKey));
        const client = createClientHandshake({
          pinnedHostPublicKey: pinned.publicKey,
          randomBytes: deterministicRandom,
        });
        const host = acceptClientHello({
          hello: client.hello,
          hostKeyPair: impostor,
          randomBytes: deterministicRandom,
          supportedCiphers: ["xsalsa20-poly1305"],
        });
        expect(host === null || client.acceptReady(host.ready) === null).toBe(true);
      }),
    );
  });

  it("refuses a ready that drops or swaps the negotiated cipher, or is reused", () => {
    const hostKeyPair = keyPairFromSecretKey(deterministicRandom(32));
    const make = () =>
      createClientHandshake({
        pinnedHostPublicKey: hostKeyPair.publicKey,
        randomBytes: deterministicRandom,
        ciphers: ["aes-256-gcm"],
      });
    const client = make();
    const { ready } = acceptClientHello({
      hello: client.hello,
      hostKeyPair,
      randomBytes: deterministicRandom,
      supportedCiphers: ["aes-256-gcm"],
    })!;
    const { cipher: _dropped, ...withoutCipher } = ready.selection;
    expect(make().acceptReady({ ...ready, selection: withoutCipher })).toBeNull();
    expect(
      make().acceptReady({
        ...ready,
        selection: { ...ready.selection, cipher: "xsalsa20-poly1305" },
      }),
    ).toBeNull();
    expect(client.acceptReady(ready)).not.toBeNull();
    expect(client.acceptReady(ready)).toBeNull();
  });

  it("refuses hellos with extra fields or offering only unsupported ciphers", () => {
    const hostKeyPair = keyPairFromSecretKey(deterministicRandom(32));
    const { hello } = createClientHandshake({
      pinnedHostPublicKey: hostKeyPair.publicKey,
      randomBytes: deterministicRandom,
      ciphers: ["aes-256-gcm"],
    });
    const base = {
      hostKeyPair,
      randomBytes: deterministicRandom,
      supportedCiphers: ["xsalsa20-poly1305"] as const,
    };
    expect(acceptClientHello({ ...base, hello })).toBeNull();
    expect(acceptClientHello({ ...base, hello: { ...hello, extra: 1 } })).toBeNull();
  });
});

const nodeAesGcm: AesGcmProvider = {
  seal(key, iv, aad, plaintext) {
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv).setAAD(aad);
    return new Uint8Array(
      Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]),
    );
  },
  open(key, iv, aad, sealed) {
    try {
      const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, iv).setAAD(aad);
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      return new Uint8Array(
        Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]),
      );
    } catch {
      return null;
    }
  },
};

describe("injected AES-GCM provider", () => {
  it("∀ messages, a platform provider on one side interoperates with noble on the other", () => {
    fc.assert(
      fc.property(fc.array(payloadArb, { maxLength: 10 }), (messages) => {
        const hostKeyPair = keyPairFromSecretKey(deterministicRandom(32));
        const client = createClientHandshake({
          pinnedHostPublicKey: hostKeyPair.publicKey,
          randomBytes: deterministicRandom,
          ciphers: ["aes-256-gcm"],
          aesGcm: nodeAesGcm,
        });
        const host = acceptClientHello({
          hello: client.hello,
          hostKeyPair,
          randomBytes: deterministicRandom,
          supportedCiphers: ["aes-256-gcm"],
        })!;
        const session = client.acceptReady(host.ready)!;
        for (const message of messages) {
          expect(host.session.open("binary", session.seal("binary", message))).toEqual(message);
          expect(session.open("text", host.session.seal("text", message))).toEqual(message);
        }
      }),
    );
  });
});

describe("byte helpers and channels", () => {
  it("∀ bytes, canonical base64 round-trips and rejects non-canonical forms", () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), (bytes) => {
        const encoded = encodeBase64(bytes);
        expect(decodeCanonicalBase64(encoded)).toEqual(bytes);
        expect(encoded).toBe(Buffer.from(bytes).toString("base64"));
      }),
    );
    expect(decodeCanonicalBase64("QQ")).toBeNull();
    expect(decodeCanonicalBase64("QR==")).toBeNull();
    expect(decodeCanonicalBase64("Q=Q=")).toBeNull();
  });

  it("∀ channel frames, decode(encode(f)) = f", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(BinaryChannelOpcode.Data, BinaryChannelOpcode.Close),
        fc.integer({ min: 1, max: 0xffffffff }),
        payloadArb,
        (opcode, channel, payload) => {
          const decoded = decodeBinaryChannelFrame(
            encodeBinaryChannelFrame({ opcode, channel, payload }),
          );
          expect(decoded).toEqual({ opcode, channel, payload });
        },
      ),
    );
    expect(decodeBinaryChannelFrame(Uint8Array.of(0x6d, 1, 1, 0, 0, 0, 0, 0))).toBeNull();
    expect(decodeBinaryChannelFrame(Uint8Array.of(0x6d, 1, 3, 0, 1, 0, 0, 0))).toBeNull();
  });
});

const headersArb = fc.array(
  fc.tuple(fc.string({ minLength: 1, maxLength: 20 }), fc.string({ maxLength: 40 })),
  {
    maxLength: 5,
  },
);
const pathArb = fc.webPath().map((path) => `/${path.replace(/^\/+/, "")}`);
const tunnelMessageArb: fc.Arbitrary<TunnelMessage> = fc.oneof(
  fc.record({
    kind: fc.constant("open" as const),
    open: fc.record({ t: fc.constant("ws" as const), path: pathArb, headers: headersArb }),
  }),
  fc.record({
    kind: fc.constant("open" as const),
    open: fc.record({
      t: fc.constant("http" as const),
      method: fc.constantFrom("GET", "POST", "DELETE"),
      path: pathArb,
      headers: headersArb,
    }),
  }),
  fc.record({
    kind: fc.constant("response-head" as const),
    head: fc.record({ status: fc.integer({ min: 100, max: 599 }), headers: headersArb }),
  }),
  fc.record({ kind: fc.constant("body" as const), chunk: payloadArb }),
  fc.constant({ kind: "end" as const }),
  fc.record({ kind: fc.constant("ws-text" as const), text: fc.string() }),
  fc.record({ kind: fc.constant("ws-binary" as const), data: payloadArb }),
  fc.record({
    kind: fc.constant("ws-close" as const),
    code: fc.integer({ min: 1000, max: 4999 }),
    reason: fc.string({ maxLength: 50 }),
  }),
);

describe("tunnel messages", () => {
  it("∀ messages, decode(encode(m)) = m", () => {
    fc.assert(
      fc.property(tunnelMessageArb, (message) => {
        expect(decodeTunnelMessage(encodeTunnelMessage(message))).toEqual(message);
      }),
    );
  });

  it("∀ host keys, the pairing param round-trips and rejects other lengths", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 32, maxLength: 32 }), (key) => {
        const param = encodeHostKeyParam(key);
        expect(param).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(decodeHostKeyParam(param)).toEqual(key);
      }),
    );
    expect(decodeHostKeyParam("A".repeat(42))).toBeNull();
  });

  it("refuses opens with absolute or protocol-relative paths", () => {
    for (const path of ["http://evil/x", "//evil/x", "x"]) {
      const bytes = encodeTunnelMessage({ kind: "open", open: { t: "ws", path, headers: [] } });
      expect(decodeTunnelMessage(bytes)).toBeNull();
    }
  });
});
