// 职责：E2EE v2 会话两端状态机（手机发 hello 并锁定主机公钥，主机回 ready）与双向计数器帧，移植自 Orca（MIT，见 LICENSE-orca）。
// 边界：纯逻辑，随机数由调用方注入；不涉及 WebSocket、RPC 或鉴权。
// 不变量：只接受二维码锁定的主机公钥；计数器只在成功后推进；任一帧解封失败即永久作废会话，调用方须关闭连接。

import * as Schema from "effect/Schema";

import { decodeCanonicalBase64, encodeBase64, equalBytes } from "./bytes.ts";
import {
  E2EE_V2_PROTOCOL,
  type E2eeCipher,
  type E2eeContext,
  type E2eeHello,
  type E2eePayloadKind,
  type E2eeReady,
  type E2eeTransport,
  encodeE2eeTranscript,
  isE2eeHelloShape,
  validateE2eeHandshake,
} from "./contract.ts";
import {
  type AesGcmProvider,
  type E2eeDirection,
  type E2eeKeyPair,
  type E2eeKeySchedule,
  MAX_E2EE_COUNTER,
  deriveKeySchedule,
  deriveSharedKey,
  keyPairFromSecretKey,
  nobleAesGcm,
  openFrame,
  sealFrame,
} from "./crypto.ts";

export type RandomBytes = (length: number) => Uint8Array;

export class E2eeSessionClosedError extends Schema.TaggedError<E2eeSessionClosedError>()(
  "E2eeSessionClosedError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `E2EE session closed: ${this.reason}`;
  }
}

export interface E2eeSession {
  readonly cipher: E2eeCipher;
  readonly transcriptHash: Uint8Array;
  readonly transcriptHashB64: string;
  /** Seals the next outbound frame. Throws once the session is closed or the counter is exhausted. */
  seal(payloadKind: E2eePayloadKind, payload: Uint8Array): Uint8Array;
  /** Opens the next inbound frame. Any failure closes the session for good and throws. */
  open(payloadKind: E2eePayloadKind, frame: Uint8Array): Uint8Array;
  readonly closed: boolean;
}

function createSession(args: {
  readonly schedule: E2eeKeySchedule;
  readonly cipher: E2eeCipher;
  readonly outbound: E2eeDirection;
  readonly aesGcm: AesGcmProvider | undefined;
}): E2eeSession {
  const { schedule, cipher, outbound, aesGcm } = args;
  const inbound: E2eeDirection =
    outbound === "mobile-to-desktop" ? "desktop-to-mobile" : "mobile-to-desktop";
  const sealKey =
    outbound === "mobile-to-desktop" ? schedule.mobileToDesktopKey : schedule.desktopToMobileKey;
  const openKey =
    outbound === "mobile-to-desktop" ? schedule.desktopToMobileKey : schedule.mobileToDesktopKey;
  let outboundCounter = 0n;
  let inboundCounter = 0n;
  let closedReason: string | null = null;
  const fail = (reason: string): never => {
    closedReason ??= reason;
    throw new E2eeSessionClosedError({ reason: closedReason });
  };
  return {
    cipher,
    transcriptHash: schedule.transcriptHash,
    transcriptHashB64: encodeBase64(schedule.transcriptHash),
    get closed() {
      return closedReason !== null;
    },
    seal(payloadKind, payload) {
      if (closedReason !== null) return fail(closedReason);
      if (outboundCounter > MAX_E2EE_COUNTER) return fail("outbound counter exhausted");
      const frame = sealFrame({
        key: sealKey,
        sessionId: schedule.sessionId,
        direction: outbound,
        payloadKind,
        counter: outboundCounter,
        cipher,
        payload,
        ...(aesGcm ? { aesGcm } : {}),
      });
      outboundCounter++;
      return frame;
    },
    open(payloadKind, frame) {
      if (closedReason !== null) return fail(closedReason);
      if (inboundCounter > MAX_E2EE_COUNTER) return fail("inbound counter exhausted");
      const plaintext = openFrame({
        key: openKey,
        sessionId: schedule.sessionId,
        direction: inbound,
        payloadKind,
        counter: inboundCounter,
        cipher,
        frame,
        ...(aesGcm ? { aesGcm } : {}),
      });
      if (!plaintext) return fail("frame failed authentication or arrived out of order");
      inboundCounter++;
      return plaintext;
    },
  };
}

/** Null for a low-order peer key, which noble refuses with a throw. */
function safeSharedKey(secretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array | null {
  try {
    return deriveSharedKey(secretKey, peerPublicKey);
  } catch {
    return null;
  }
}

const directContext = (transport: E2eeTransport, relayHostId?: string): E2eeContext => ({
  protocol: E2EE_V2_PROTOCOL,
  initiator: "mobile",
  responder: "desktop",
  transport,
  ...(relayHostId ? { relayHostId } : {}),
});

export interface E2eeClientHandshake {
  readonly hello: E2eeHello;
  /** Null unless the ready matches this hello and names the pinned host key. */
  acceptReady(ready: unknown): E2eeSession | null;
}

export function createClientHandshake(args: {
  readonly pinnedHostPublicKey: Uint8Array;
  readonly randomBytes: RandomBytes;
  readonly ciphers?: ReadonlyArray<E2eeCipher>;
  readonly transport?: E2eeTransport;
  readonly relayHostId?: string;
  readonly aesGcm?: AesGcmProvider;
  /** Tests only: fixed keys and nonce for reproducible vectors. */
  readonly clientSecretKey?: Uint8Array;
  readonly clientNonce?: Uint8Array;
}): E2eeClientHandshake {
  if (args.pinnedHostPublicKey.length !== 32) throw new Error("Pinned host key must be 32 bytes");
  const keyPair = keyPairFromSecretKey(args.clientSecretKey ?? args.randomBytes(32));
  const clientNonce = args.clientNonce ?? args.randomBytes(32);
  if (clientNonce.length !== 32) throw new Error("Client nonce must be 32 bytes");
  const hello: E2eeHello = {
    type: "e2ee_hello",
    v: 2,
    clientPublicKeyB64: encodeBase64(keyPair.publicKey),
    clientNonceB64: encodeBase64(clientNonce),
    capabilities: {
      framing: [2],
      payloadKinds: ["text", "binary"],
      ...(args.ciphers && args.ciphers.length > 0 ? { ciphers: [...args.ciphers] } : {}),
    },
    context: directContext(args.transport ?? "direct", args.relayHostId),
  };
  let used = false;
  return {
    hello,
    acceptReady(ready) {
      if (used) return null;
      used = true;
      const handshake = validateE2eeHandshake(hello, ready);
      if (!handshake || !equalBytes(handshake.desktopPublicKey, args.pinnedHostPublicKey))
        return null;
      const sharedSecret = safeSharedKey(keyPair.secretKey, args.pinnedHostPublicKey);
      if (!sharedSecret) return null;
      const schedule = deriveKeySchedule({
        sharedSecret,
        transcript: encodeE2eeTranscript(handshake),
        clientNonce: handshake.clientNonce,
        desktopNonce: handshake.desktopNonce,
      });
      return createSession({
        schedule,
        cipher: handshake.ready.selection.cipher ?? "xsalsa20-poly1305",
        outbound: "mobile-to-desktop",
        aesGcm: args.aesGcm,
      });
    },
  };
}

/** Host side: answers a hello with its ready, or null when the hello is not one it accepts. */
export function acceptClientHello(args: {
  readonly hello: unknown;
  readonly hostKeyPair: E2eeKeyPair;
  readonly randomBytes: RandomBytes;
  readonly supportedCiphers: ReadonlyArray<E2eeCipher>;
  readonly aesGcm?: AesGcmProvider;
  /** Tests only. */
  readonly desktopNonce?: Uint8Array;
}): { readonly ready: E2eeReady; readonly session: E2eeSession } | null {
  const { hello } = args;
  if (!isE2eeHelloShape(hello)) return null;
  const offered = hello.capabilities.ciphers;
  let cipher: E2eeCipher | undefined;
  if (offered) {
    cipher = offered.find((candidate) => args.supportedCiphers.includes(candidate));
    if (!cipher) return null;
  } else if (!args.supportedCiphers.includes("xsalsa20-poly1305")) {
    return null;
  }
  const desktopNonce = args.desktopNonce ?? args.randomBytes(32);
  const ready: E2eeReady = {
    type: "e2ee_ready",
    v: 2,
    desktopPublicKeyB64: encodeBase64(args.hostKeyPair.publicKey),
    clientNonceB64: hello.clientNonceB64,
    desktopNonceB64: encodeBase64(desktopNonce),
    selection: { framing: 2, payloadKinds: ["text", "binary"], ...(cipher ? { cipher } : {}) },
    context: hello.context,
  };
  const handshake = validateE2eeHandshake(hello, ready);
  const clientPublicKey = decodeCanonicalBase64(hello.clientPublicKeyB64, 32);
  if (!handshake || !clientPublicKey) return null;
  const sharedSecret = safeSharedKey(args.hostKeyPair.secretKey, clientPublicKey);
  if (!sharedSecret) return null;
  const schedule = deriveKeySchedule({
    sharedSecret,
    transcript: encodeE2eeTranscript(handshake),
    clientNonce: handshake.clientNonce,
    desktopNonce: handshake.desktopNonce,
  });
  return {
    ready,
    session: createSession({
      schedule,
      cipher: cipher ?? "xsalsa20-poly1305",
      outbound: "desktop-to-mobile",
      aesGcm: args.aesGcm,
    }),
  };
}

export { keyPairFromSecretKey, nobleAesGcm, type AesGcmProvider, type E2eeKeyPair };
