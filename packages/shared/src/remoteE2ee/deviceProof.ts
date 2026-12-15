// 职责：设备证明消息编码：`orca-device-proof/v1 \0 purpose \0 transcriptHash`，把设备签名绑定到单条连接、单一用途。
//   消息格式移植自 Orca device-key-proof（MIT，见 LICENSE-orca）；T4 用现有 DPoP P-256 密钥做 ES256 签名而非 Ed25519。
// 边界：只编码待签消息，签名与验签由持有密钥的一方（手机原生模块 / 服务端 dpop 校验）完成。
// 不变量：transcriptHash 必须恰为 32 字节；purpose 不同则消息不同，签名不可跨用途或跨连接复用。

import { concatBytes, utf8 } from "./bytes.ts";

const DOMAIN = "orca-device-proof/v1";

export function encodeDeviceProofMessage(purpose: string, transcriptHash: Uint8Array): Uint8Array {
  if (transcriptHash.length !== 32) throw new Error("device proof needs a 32-byte transcript hash");
  return concatBytes([utf8(`${DOMAIN}\0${purpose}\0`), transcriptHash]);
}
