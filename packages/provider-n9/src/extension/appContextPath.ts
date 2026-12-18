// oxlint-disable effecttsgo/node-builtin-import -- runs inside the Pi process, which has no Effect runtime.
// 职责：给 appContext 文件提供唯一的线程 ID→文件名映射，服务端与 Pi 进程内扩展共用。
// 边界：纯 Node 实现，不依赖 Effect 或 Pi；调用方只提供目录，不再自行编码线程 ID。
// 不变量：任意 JS 字符串都映射到单射、可落盘（无路径分隔符、≤200 字节）的名字，同一 ID 恒得同名。
import * as NodeCrypto from "node:crypto";

const MAX_ENCODED_LENGTH = 120;
const SHORT_DIGEST = 8;
const LONG_DIGEST = 24;
const SHORT_STEM = /^([A-Za-z0-9_-]*)\.([0-9a-f]{8})$/u;

/**
 * 摘要按 UTF-16 码元计算：UTF-8 会把孤立代理项折成 U+FFFD，
 * 与真正的替换字符撞名；文件名主干仍按 UTF-8 编码以便可逆解码。
 */
function threadDigest(threadId: string): string {
  return NodeCrypto.createHash("sha256").update(Buffer.from(threadId, "utf16le")).digest("hex");
}

/** 线程 ID 的文件名主干（不含 `.json`）。 */
export function appContextFileStem(threadId: string): string {
  const digest = threadDigest(threadId);
  const encoded = Buffer.from(threadId, "utf8").toString("base64url");
  // 小写摘要后缀消除大小写不敏感文件系统上的撞名，也让超长 ID 退回定长名字。
  return encoded.length > 0 && encoded.length <= MAX_ENCODED_LENGTH
    ? `${encoded}.${digest.slice(0, SHORT_DIGEST)}`
    : `h${digest.slice(0, LONG_DIGEST)}`;
}

/** 线程 ID 在当前线程 appContext 目录里的文件名。 */
export function appContextFileName(threadId: string): string {
  return `${appContextFileStem(threadId)}.json`;
}

/**
 * 从文件名主干还原线程 ID；只有未触发的短名可逆，超长摘要名返回 undefined。
 * 解码按 UTF-8 进行，因此含孤立代理项的 ID 会还原为 U+FFFD。
 */
export function decodeAppContextThreadId(stem: string): string | undefined {
  const withoutExtension = stem.endsWith(".json") ? stem.slice(0, -".json".length) : stem;
  const match = SHORT_STEM.exec(withoutExtension);
  if (match === null) return undefined;
  return Buffer.from(match[1] as string, "base64url").toString("utf8");
}
