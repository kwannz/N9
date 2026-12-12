// 职责：装配并冻结 T4 Harness 的静态前缀，导出字节数与确定性前缀哈希。
// 边界：纯函数，不读文件系统、时钟、git 或环境；provider 绑定与预算测试共用这一份文本。
// 不变量：相同输入逐字节稳定；时间戳、git 状态、待办等易变字段不进入前缀，未知字段被忽略。

/** 会话开始时冻结的静态前缀输入；字段之外的值在运行期一律忽略。 */
export interface StaticPrefixParts {
  readonly identity?: string;
  readonly sections?: readonly string[];
}

export interface FrozenStaticPrefix {
  readonly text: string;
  readonly bytes: number;
  readonly hash: string;
}

/** 身份段是唯一始终存在的前缀内容；其余分段由绑定层按稳定输入追加。 */
export const T4_HARNESS_IDENTITY = [
  "<harness_identity>",
  "You are T4 Harness, a coding agent running inside T4. Work in the user's workspace and follow the instructions loaded for the files you read.",
  "</harness_identity>",
].join("\n");

const textEncoder = new TextEncoder();

/** UTF-8 字节数，与 provider 上报的字节预算同一口径。 */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const UINT64_MASK = 0xffffffffffffffffn;

/**
 * FNV-1a 64 位前缀哈希。只用于判断两轮前缀是否逐字节相同，不做安全承诺；
 * 选它是因为纯 JS、无依赖、对相同字节序列确定。
 */
export function fnv1a64(text: string): string {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of textEncoder.encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & UINT64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * 只按 allowlist 的字段装配前缀。调用方即使把 timestamp、gitStatus、todos
 * 之类的对象强转进来，也不会出现在输出里。
 */
export function buildStaticPrefix(parts: StaticPrefixParts = {}): string {
  const identity = typeof parts.identity === "string" ? parts.identity : T4_HARNESS_IDENTITY;
  const blocks: string[] = [];
  for (const block of [identity, ...(parts.sections ?? [])]) {
    const trimmed = block.trim();
    if (trimmed.length > 0) blocks.push(trimmed);
  }
  return blocks.join("\n\n");
}

export function freezeStaticPrefix(parts: StaticPrefixParts = {}): FrozenStaticPrefix {
  const text = buildStaticPrefix(parts);
  return { text, bytes: utf8ByteLength(text), hash: fnv1a64(text) };
}

/** 默认装配的字节数；agentContextBudget.json 的 t4HarnessStaticPrefixBytes 与它相等。 */
export const T4_HARNESS_STATIC_PREFIX_BYTES: number = utf8ByteLength(buildStaticPrefix());
