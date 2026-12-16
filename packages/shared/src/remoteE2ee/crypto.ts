// 职责：E2EE v2 的密码原语、HKDF 密钥派生与帧封装/解封，移植自 Orca（MIT，见 LICENSE-orca）。
// 边界：只用纯 JS 的 @noble/*（Node、浏览器、Hermes、Nitro 通用）；随机数由调用方注入，本文件不取随机。
// 不变量：共享密钥 = HSalsa20(X25519)（与 NaCl box.before 一致）；IV/nonce 由 sessionId+方向+类型+计数器
//   唯一确定，同一方向的计数器只增不复用；任何校验失败返回 null，绝不返回未认证的明文。

import { gcm } from "@noble/ciphers/aes.js";
import { hsalsa, xsalsa20poly1305 } from "@noble/ciphers/salsa.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

import { concatBytes, equalBytes, utf8, writeUint64BE } from "./bytes.ts";
import type { E2eeCipher, E2eePayloadKind } from "./contract.ts";

export type E2eeDirection = "mobile-to-desktop" | "desktop-to-mobile";

/**
 * AES-256-GCM with the AEAD's standard ciphertext||tag output. Pure JS is ~3 MB/s under an
 * interpreter (Hermes), so hosts and phones pass their platform's hardware AES here.
 */
export interface AesGcmProvider {
  seal(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  /** Null when authentication fails. */
  open(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Uint8Array | null;
}

export const nobleAesGcm: AesGcmProvider = {
  seal: (key, iv, aad, plaintext) => gcm(key, iv, aad).encrypt(plaintext),
  open: (key, iv, aad, sealed) => {
    try {
      return gcm(key, iv, aad).decrypt(sealed);
    } catch {
      return null;
    }
  },
};

export interface E2eeKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface E2eeKeySchedule {
  readonly mobileToDesktopKey: Uint8Array;
  readonly desktopToMobileKey: Uint8Array;
  readonly sessionId: Uint8Array;
  readonly transcriptHash: Uint8Array;
}

const SIGMA = new Uint32Array([0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]);
const SALT_LABEL = utf8("orca-mobile-e2ee/v2/salt\0");
const INFO_LABEL = utf8("orca-mobile-e2ee/v2/session\0");

const SECRETBOX_NONCE_LENGTH = 24;
const SECRETBOX_TAG_LENGTH = 16;
const AES_GCM_IV_LENGTH = 12;
const AES_GCM_TAG_LENGTH = 16;
const SESSION_ID_LENGTH = 32;
const HEADER_LENGTH = SESSION_ID_LENGTH + 1 + 1 + 8;
const FRAME_VERSION = 2;
export const MAX_E2EE_COUNTER = (1n << 64n) - 1n;

export function keyPairFromSecretKey(secretKey: Uint8Array): E2eeKeyPair {
  if (secretKey.length !== 32) throw new Error("E2EE secret key must be 32 bytes");
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

/** NaCl `box.before`: HSalsa20 over the raw X25519 point with a zero input block. */
export function deriveSharedKey(ourSecretKey: Uint8Array, peerPublicKey: Uint8Array): Uint8Array {
  const point = x25519.getSharedSecret(ourSecretKey, peerPublicKey);
  const view = new DataView(point.buffer, point.byteOffset, point.byteLength);
  const key = new Uint32Array(8);
  for (let index = 0; index < 8; index++) key[index] = view.getUint32(index * 4, true);
  const out32 = new Uint32Array(8);
  hsalsa(SIGMA, key, new Uint32Array(4), out32);
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let index = 0; index < 8; index++) outView.setUint32(index * 4, out32[index]!, true);
  return out;
}

export function deriveKeySchedule(args: {
  readonly sharedSecret: Uint8Array;
  readonly transcript: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly desktopNonce: Uint8Array;
}): E2eeKeySchedule {
  if (
    args.sharedSecret.length !== 32 ||
    args.clientNonce.length !== 32 ||
    args.desktopNonce.length !== 32
  ) {
    throw new Error("E2EE key schedule inputs must be 32 bytes");
  }
  const transcriptHash = sha256(args.transcript);
  const salt = sha256(concatBytes([SALT_LABEL, args.clientNonce, args.desktopNonce]));
  const info = concatBytes([INFO_LABEL, transcriptHash]);
  const expanded = hkdf(sha256, args.sharedSecret, salt, info, 96);
  return {
    mobileToDesktopKey: expanded.slice(0, 32),
    desktopToMobileKey: expanded.slice(32, 64),
    sessionId: expanded.slice(64, 96),
    transcriptHash,
  };
}

interface FrameHeader {
  readonly sessionId: Uint8Array;
  readonly direction: E2eeDirection;
  readonly payloadKind: E2eePayloadKind;
  readonly counter: bigint;
}

const directionByte = (direction: E2eeDirection): number =>
  direction === "mobile-to-desktop" ? 0 : 1;
const payloadKindByte = (kind: E2eePayloadKind): number => (kind === "text" ? 0 : 1);

function writeHeader(target: Uint8Array, header: FrameHeader): void {
  target.set(header.sessionId, 0);
  target[SESSION_ID_LENGTH] = directionByte(header.direction);
  target[SESSION_ID_LENGTH + 1] = payloadKindByte(header.payloadKind);
  writeUint64BE(target, SESSION_ID_LENGTH + 2, header.counter);
}

function encodeHeader(header: FrameHeader): Uint8Array {
  const bytes = new Uint8Array(HEADER_LENGTH);
  writeHeader(bytes, header);
  return bytes;
}

function encodeSecretboxNonce(header: FrameHeader): Uint8Array {
  const nonce = new Uint8Array(SECRETBOX_NONCE_LENGTH);
  nonce.set(header.sessionId.subarray(0, 12), 0);
  nonce[12] = FRAME_VERSION;
  nonce[13] = directionByte(header.direction);
  nonce[14] = payloadKindByte(header.payloadKind);
  nonce[15] = 0;
  writeUint64BE(nonce, 16, header.counter);
  return nonce;
}

function encodeAesGcmIv(header: FrameHeader): Uint8Array {
  const iv = new Uint8Array(AES_GCM_IV_LENGTH);
  iv[0] = header.sessionId[0]!;
  iv[1] = header.sessionId[1]!;
  iv[2] = FRAME_VERSION;
  iv[3] = (directionByte(header.direction) << 1) | payloadKindByte(header.payloadKind);
  writeUint64BE(iv, 4, header.counter);
  return iv;
}

function validateFrameInputs(key: Uint8Array, header: FrameHeader): void {
  if (key.length !== 32) throw new Error(`Invalid E2EE v2 key length: ${key.length}`);
  if (header.sessionId.length !== SESSION_ID_LENGTH) {
    throw new Error(`Invalid E2EE v2 session ID length: ${header.sessionId.length}`);
  }
  if (header.counter < 0n || header.counter > MAX_E2EE_COUNTER) {
    throw new Error(`Invalid E2EE v2 counter: ${header.counter}`);
  }
}

interface FrameCrypto {
  readonly key: Uint8Array;
  readonly cipher: E2eeCipher;
  readonly aesGcm?: AesGcmProvider;
}

export function sealFrame(
  args: FrameHeader & FrameCrypto & { readonly payload: Uint8Array },
): Uint8Array {
  validateFrameInputs(args.key, args);
  if (args.cipher === "aes-256-gcm") {
    const iv = encodeAesGcmIv(args);
    // noble emits ciphertext||tag; Orca's wire layout is iv||tag||ciphertext.
    const sealed = (args.aesGcm ?? nobleAesGcm).seal(
      args.key,
      iv,
      encodeHeader(args),
      args.payload,
    );
    const ciphertextLength = sealed.length - AES_GCM_TAG_LENGTH;
    const out = new Uint8Array(AES_GCM_IV_LENGTH + sealed.length);
    out.set(iv, 0);
    out.set(sealed.subarray(ciphertextLength), AES_GCM_IV_LENGTH);
    out.set(sealed.subarray(0, ciphertextLength), AES_GCM_IV_LENGTH + AES_GCM_TAG_LENGTH);
    return out;
  }
  const nonce = encodeSecretboxNonce(args);
  const plaintext = new Uint8Array(HEADER_LENGTH + args.payload.length);
  writeHeader(plaintext, args);
  plaintext.set(args.payload, HEADER_LENGTH);
  const boxed = xsalsa20poly1305(args.key, nonce).encrypt(plaintext);
  const out = new Uint8Array(SECRETBOX_NONCE_LENGTH + boxed.length);
  out.set(nonce, 0);
  out.set(boxed, SECRETBOX_NONCE_LENGTH);
  return out;
}

export function openFrame(
  args: FrameHeader & FrameCrypto & { readonly frame: Uint8Array },
): Uint8Array | null {
  validateFrameInputs(args.key, args);
  const { frame } = args;
  if (args.cipher === "aes-256-gcm") {
    if (frame.length < AES_GCM_IV_LENGTH + AES_GCM_TAG_LENGTH) return null;
    const iv = encodeAesGcmIv(args);
    if (!equalBytes(frame.subarray(0, AES_GCM_IV_LENGTH), iv)) return null;
    const tag = frame.subarray(AES_GCM_IV_LENGTH, AES_GCM_IV_LENGTH + AES_GCM_TAG_LENGTH);
    const ciphertext = frame.subarray(AES_GCM_IV_LENGTH + AES_GCM_TAG_LENGTH);
    return (args.aesGcm ?? nobleAesGcm).open(
      args.key,
      iv,
      encodeHeader(args),
      concatBytes([ciphertext, tag]),
    );
  }
  if (frame.length < SECRETBOX_NONCE_LENGTH + SECRETBOX_TAG_LENGTH + HEADER_LENGTH) return null;
  const nonce = encodeSecretboxNonce(args);
  if (!equalBytes(frame.subarray(0, SECRETBOX_NONCE_LENGTH), nonce)) return null;
  let plaintext: Uint8Array;
  try {
    plaintext = xsalsa20poly1305(args.key, nonce).decrypt(frame.subarray(SECRETBOX_NONCE_LENGTH));
  } catch {
    return null;
  }
  if (!equalBytes(plaintext.subarray(0, HEADER_LENGTH), encodeHeader(args))) return null;
  return plaintext.subarray(HEADER_LENGTH);
}
