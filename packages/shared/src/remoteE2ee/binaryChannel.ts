// 职责：一条加密连接上多路二进制流（如 HTTP 隧道）的 8 字节帧头编解码，移植自 Orca（MIT，见 LICENSE-orca），线上格式逐字节一致。
// 边界：纯函数，只处理帧头，不关心加密、通道生命周期或载荷。
// 不变量：0x6d | 版本 1 | opcode Data=1/Close=2 | 保留 0 | u32 LE 通道号 1..2^32-1；不合规帧返回 null。

export const BINARY_CHANNEL_HEADER_BYTES = 8;
export const MAX_OPEN_BINARY_CHANNELS = 256;

const BINARY_CHANNEL_KIND = 0x6d;
const BINARY_CHANNEL_VERSION = 1;

export const BinaryChannelOpcode = { Data: 1, Close: 2 } as const;
export type BinaryChannelOpcode = (typeof BinaryChannelOpcode)[keyof typeof BinaryChannelOpcode];

export interface BinaryChannelFrame {
  readonly opcode: BinaryChannelOpcode;
  readonly channel: number;
  readonly payload: Uint8Array;
}

export const isBinaryChannelNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff;

export function encodeBinaryChannelFrame(frame: BinaryChannelFrame): Uint8Array {
  if (!isBinaryChannelNumber(frame.channel)) {
    throw new RangeError("Binary channel numbers run from 1 to 2^32-1.");
  }
  const out = new Uint8Array(BINARY_CHANNEL_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint8(0, BINARY_CHANNEL_KIND);
  view.setUint8(1, BINARY_CHANNEL_VERSION);
  view.setUint8(2, frame.opcode);
  view.setUint8(3, 0);
  view.setUint32(4, frame.channel, true);
  out.set(frame.payload, BINARY_CHANNEL_HEADER_BYTES);
  return out;
}

export function decodeBinaryChannelFrame(bytes: Uint8Array): BinaryChannelFrame | null {
  if (
    bytes.byteLength < BINARY_CHANNEL_HEADER_BYTES ||
    bytes[0] !== BINARY_CHANNEL_KIND ||
    bytes[1] !== BINARY_CHANNEL_VERSION ||
    bytes[3] !== 0
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const opcode = view.getUint8(2);
  const channel = view.getUint32(4, true);
  if (
    (opcode !== BinaryChannelOpcode.Data && opcode !== BinaryChannelOpcode.Close) ||
    !isBinaryChannelNumber(channel)
  ) {
    return null;
  }
  return { opcode, channel, payload: bytes.subarray(BINARY_CHANNEL_HEADER_BYTES) };
}
