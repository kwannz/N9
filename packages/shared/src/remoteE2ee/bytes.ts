// 职责：E2EE 协议的字节工具：拼接、常量时间比较、大端整数、规范 base64。
// 边界：纯函数，不依赖 Node Buffer、atob/btoa 或任何平台 API，供 server、web、Hermes、Nitro 共用。
// 不变量：decodeCanonicalBase64 只接受唯一规范编码（重新编码必须逐字相等），拒绝一切变体。

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const DECODE = new Int8Array(128).fill(-1);
for (let index = 0; index < ALPHABET.length; index++) DECODE[ALPHABET.charCodeAt(index)] = index;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

export const utf8 = (value: string): Uint8Array => TEXT_ENCODER.encode(value);
export const fromUtf8 = (bytes: Uint8Array): string => TEXT_DECODER.decode(bytes);

export function concatBytes(parts: ReadonlyArray<Uint8Array>): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!;
  return difference === 0;
}

export function uint32BE(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, false);
  return bytes;
}

export function writeUint64BE(target: Uint8Array, offset: number, value: bigint): void {
  let remaining = value;
  for (let index = 7; index >= 0; index--) {
    target[offset + index] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

export function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const n = (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    out +=
      ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + ALPHABET[n & 63]!;
  }
  const rest = bytes.length - index;
  if (rest === 1) {
    const n = bytes[index]! << 16;
    out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + "==";
  } else if (rest === 2) {
    const n = (bytes[index]! << 16) | (bytes[index + 1]! << 8);
    out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]! + ALPHABET[(n >> 6) & 63]! + "=";
  }
  return out;
}

/** Null unless `value` is the one canonical padded base64 of its bytes (and of `length` bytes, if given). */
export function decodeCanonicalBase64(value: unknown, length?: number): Uint8Array | null {
  if (typeof value !== "string" || value.length % 4 !== 0) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const byteLength = (value.length / 4) * 3 - padding;
  if (length !== undefined && byteLength !== length) return null;
  const out = new Uint8Array(byteLength);
  let written = 0;
  for (let index = 0; index < value.length; index += 4) {
    let n = 0;
    for (let offset = 0; offset < 4; offset++) {
      const position = index + offset;
      const isPad = position >= value.length - padding;
      const code = value.charCodeAt(position);
      if (isPad) {
        if (code !== 61) return null;
        n <<= 6;
        continue;
      }
      const sextet = code < 128 ? DECODE[code]! : -1;
      if (sextet < 0) return null;
      n = (n << 6) | sextet;
    }
    if (written < byteLength) out[written++] = n >> 16;
    if (written < byteLength) out[written++] = (n >> 8) & 0xff;
    if (written < byteLength) out[written++] = n & 0xff;
  }
  return encodeBase64(out) === value ? out : null;
}
