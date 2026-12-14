// 职责：压缩管线的确定性令牌估算、UTF-16 安全切片与共享 tokenEstimate 口径适配。
// 边界：纯字符串与数值逻辑；复用 @t4tools/shared/tokenEstimate 的实现，不依赖 Node 或模型分词器。
// 不变量：相同输入得到相同估算；空内容为 0；切片不劈断 UTF-16 代理对；估算只用于比较与预算。

import {
  estimateTokens as sharedEstimateTokens,
  utf8ByteLength as sharedUtf8ByteLength,
} from "../../../shared/src/tokenEstimate.ts";

export { sharedUtf8ByteLength as utf8ByteLength };

/** 与共享估算器一致的 ASCII 字节/token 换算常量；文本预算按 UTF-16 字符/令牌估算时使用。 */
export const CHARS_PER_TOKEN = 4;

/** 图片无法按字符估算，按一个偏高的固定值计，宁可多压缩也不越线。 */
export const IMAGE_TOKEN_ESTIMATE = 1_000;

/** 每条消息的角色与结构开销。 */
export const MESSAGE_OVERHEAD_TOKENS = 4;

/** 一次工具调用的名称与参数之外的结构开销。 */
export const TOOL_CALL_OVERHEAD_TOKENS = 6;

/**
 * 真实请求里每条消息还带 role、content 数组与 JSON 键名，4 个令牌只是文本骨架；
 * 压缩底座用两倍作为结构下限，结构开销才不会被“总量相减”钳成 0。
 */
export const MESSAGE_STRUCTURAL_TOKENS = MESSAGE_OVERHEAD_TOKENS * 2;

/** 工具调用骨架（id、name、arguments 的包装）同样高于 6 个令牌。 */
export const TOOL_CALL_STRUCTURAL_TOKENS = TOOL_CALL_OVERHEAD_TOKENS * 2;

/** 共享 tokenEstimate 口径：ASCII 4 字节/token，非 ASCII 2 字节/token（2 倍保守权重）。 */
export function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : sharedEstimateTokens(text);
}

/** 单个 Unicode 码点在共享估算器里的权重（1 token = 4 权重单位）。 */
export function codePointTokenWeight(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 4;
  if (codePoint <= 0xffff) return 6;
  return 8;
}

/** 文本的共享估算权重（不含向上取整）；用于按令牌预算精确截断。 */
export function tokenWeight(text: string): number {
  let weight = 0;
  for (const character of text) weight += codePointTokenWeight(character.codePointAt(0) ?? 0);
  return weight;
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff;
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/** 从头部截断时使用的安全边界：若切点落在代理对中间则退回一个码元。 */
export function safeHeadEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))
    ? end - 1
    : end;
}

/** 从尾部截断时使用的安全边界：若起点落在代理对中间则前进一个码元。 */
export function safeTailStart(text: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= text.length) return text.length;
  return isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))
    ? start + 1
    : start;
}

/** 按共享权重取前缀；不劈断代理对。 */
export function takePrefixByTokenWeight(text: string, maxWeight: number): string {
  if (maxWeight <= 0 || text.length === 0) return "";
  let used = 0;
  let end = 0;
  for (const character of text) {
    const weight = codePointTokenWeight(character.codePointAt(0) ?? 0);
    if (used + weight > maxWeight) break;
    used += weight;
    end += character.length;
  }
  return text.slice(0, end);
}

/** 按共享权重取后缀；不劈断代理对。 */
export function takeSuffixByTokenWeight(text: string, maxWeight: number): string {
  if (maxWeight <= 0 || text.length === 0) return "";
  let used = 0;
  let start = text.length;
  while (start > 0) {
    let characterStart = start - 1;
    if (
      isLowSurrogate(text.charCodeAt(characterStart)) &&
      characterStart > 0 &&
      isHighSurrogate(text.charCodeAt(characterStart - 1))
    ) {
      characterStart -= 1;
    }
    const weight = codePointTokenWeight(text.codePointAt(characterStart) ?? 0);
    if (used + weight > maxWeight) break;
    used += weight;
    start = characterStart;
  }
  return text.slice(start);
}

/** JSON.stringify 对循环引用会抛错；估算只需要一个稳定的近似值。 */
export function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
