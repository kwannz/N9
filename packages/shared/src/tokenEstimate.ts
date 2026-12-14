// 职责：按 UTF-8 字节与 ASCII/非 ASCII 权重估算文本 token 数，提供 Tokens/Bytes 品牌类型与安全构造。
// 边界与依赖：纯字符串与数值逻辑，不依赖 Node 或模型分词器，可在 Web/移动端安全导入。
// 核心不变量：令牌与字节均为非负安全整数；纯 ASCII 等于 ceil(bytes/4)；非 ASCII 按双倍字节权重保守估算。

declare const TokensBrand: unique symbol;
declare const BytesBrand: unique symbol;

export type Tokens = number & { readonly [TokensBrand]: "Tokens" };
export type Bytes = number & { readonly [BytesBrand]: "Bytes" };

const ASCII_MAX = 0x7f;
const TWO_BYTE_MAX = 0x7ff;
const BMP_MAX = 0xffff;
const ASCII_BYTES_PER_TOKEN = 4;
const NON_ASCII_TOKEN_WEIGHT = 2;

function nonNegativeSafeInteger(label: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer.`);
  }
  return value === 0 ? 0 : value;
}

export function makeTokens(value: number): Tokens {
  return nonNegativeSafeInteger("Tokens", value) as Tokens;
}

export function makeBytes(value: number): Bytes {
  return nonNegativeSafeInteger("Bytes", value) as Bytes;
}

export function utf8ByteLength(text: string): Bytes {
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    bytes +=
      codePoint <= ASCII_MAX ? 1 : codePoint <= TWO_BYTE_MAX ? 2 : codePoint <= BMP_MAX ? 3 : 4;
  }
  return makeBytes(bytes);
}

/**
 * ASCII 按 4 字节/token 计；非 ASCII 按 2 字节/token 计（2 倍保守权重），
 * 因此中文等三字节字符约 1.5 token/字，Emoji/代理对按 UTF-8 四字节计 2 token。
 */
export function estimateTokens(text: string): Tokens {
  let asciiBytes = 0;
  let nonAsciiBytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0)!;
    if (codePoint <= ASCII_MAX) asciiBytes += 1;
    else if (codePoint <= TWO_BYTE_MAX) nonAsciiBytes += 2;
    else if (codePoint <= BMP_MAX) nonAsciiBytes += 3;
    else nonAsciiBytes += 4;
  }
  return makeTokens(
    Math.ceil((asciiBytes + nonAsciiBytes * NON_ASCII_TOKEN_WEIGHT) / ASCII_BYTES_PER_TOKEN),
  );
}
