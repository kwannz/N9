// 职责：压缩管线使用的确定性令牌估算：按字符数的保守比例计算，不依赖模型分词器。
// 边界：只读纯数据结构；图片按固定保守值计，不读取文件或网络。
// 不变量：相同输入得到相同估算；文本估算向上取整，空内容为 0，估算只用于比较与预算，不用于计费。

/** Pi 的保守估算口径：约 4 个 UTF-16 字符算一个令牌。 */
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

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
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
