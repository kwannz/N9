// 职责：定义 context-hub MCP 结果的共享 wire 预算常量、UTF-8 字节截断与 `<` 转义工具。
// 边界：纯常量与纯函数，不依赖 SqlClient 或领域状态；供 Context Hub 工具与后续接入复用。
export const DEFAULT_LARGE_TEXT_THRESHOLD = 4000;
export const PREVIEW_CHARS = 600;
export const DEFAULT_MAX_CHARS = 4000;
export const HARD_MAX_CHARS = 16000;
export const MAX_PAGE_UTF8_BYTES = 16 * 1024;
export const MAX_TOOL_PAYLOAD_BYTES = 24 * 1024;
export const LESS_THAN_ESCAPE = "\\u003c";

export const escapeLessThan = (value: string): string => value.replaceAll("<", LESS_THAN_ESCAPE);

export const jsonByteLength = (value: unknown): number =>
  Buffer.byteLength(JSON.stringify(value), "utf8");
