// 职责：把超限错误按错误码与厂商文案归类：413 与上下文超限消息都算上下文泄洪信号。
// 边界：只看错误对象/字符串里的状态码、错误码与消息；不发请求、不读环境。
// 不变量：两类信号都映射到同一 overflow 类别集合；限流、鉴权与普通 400 不算。

/** 两类超限错误各有一个稳定的内部类别名。 */
export type OverflowErrorClass = "http-413" | "context-length-exceeded";

/**
 * L1：覆盖 Anthropic（prompt is too long）、Gemini（input token count exceeds the maximum）
 * 与 OpenAI/DeepSeek（maximum context length / too many tokens）的稳定超限文案。
 */
const CONTEXT_LENGTH_PATTERN =
  /context[_ ]?length[_ ]?exceeded|\bprompt is too long\b|\binput token count\b[^\n]{0,80}\bexceeds\s+(?:the\s+)?maximum\b|\bmaximum context length\b|\btoo many tokens\b/i;
const CODE_413_PATTERN = /(?:^|[^\d])413(?:[^\d]|$)/;
/**
 * 正文里的 413 必须带 HTTP/状态语境；普通叙述里出现数字 413（行号、计数、端口）
 * 不能当成超限错误。
 */
const MESSAGE_413_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|statuscode|api\s+error|error|response|code)\b\s*(?:(?:[:=]\s*)|\(\s*|\[\s*)?(?:http\s+)?413\b/iu,
  /(?:^|[\s([:=])413\s*[:.)-]?\s*(?:payload\s+too\s+large|request\s+entity\s+too\s+large|content\s+too\s+large|too\s+large|request\s+too\s+large)\b/iu,
  /\b(?:payload\s+too\s+large|request\s+entity\s+too\s+large|content\s+too\s+large|too\s+large)\b[^\n]{0,20}?\(?\s*413\s*\)?/iu,
  /^\s*413\s*$/u,
];

const isMessage413 = (message: string): boolean =>
  MESSAGE_413_PATTERNS.some((pattern) => pattern.test(message));

interface ErrorFacts {
  statuses: Array<number>;
  codes: Array<string>;
  messages: Array<string>;
}

function collectFacts(value: unknown, facts: ErrorFacts, depth: number, fromArray = false): void {
  if (depth > 3 || value === null || value === undefined) return;
  if (typeof value === "number") {
    // 顶层 413 仍按状态码识别；嵌套数组里的裸数字只是数据，不能冒充 HTTP 状态。
    if (!(fromArray && depth > 0)) facts.statuses.push(value);
    return;
  }
  if (typeof value === "string") {
    facts.messages.push(value);
    return;
  }
  const isError = value instanceof Error;
  if (isError) {
    // Error 子类常挂载 status/code/responseBody 等自有属性，不能只收 message 就返回。
    facts.messages.push(value.message);
  }
  if (typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectFacts(item, facts, depth + 1, true);
    return;
  }

  const record = value as Record<string, unknown>;
  for (const key of ["status", "statusCode", "httpStatus", "status_code"]) {
    const status = record[key];
    if (typeof status === "number") facts.statuses.push(status);
    if (typeof status === "string" && /^\d{3}$/.test(status)) facts.statuses.push(Number(status));
  }
  for (const key of ["code", "type", "errorCode", "error_code"]) {
    const code = record[key];
    if (typeof code === "string") facts.codes.push(code);
  }
  for (const key of ["message", "detail", "errorMessage"]) {
    // Error.message 已在上面收集；这里再读一次会重复同一文案。
    if (isError && key === "message") continue;
    const message = record[key];
    if (typeof message === "string") facts.messages.push(message);
  }
  // 传输层常把错误体放在 responseBody/payload/details 等字段里；漏掉它们会错过 400 超限信号。
  const nestedKeys = [
    "error",
    "response",
    "cause",
    "data",
    "body",
    "responseBody",
    "response_body",
    "payload",
    "details",
    "meta",
    "metadata",
  ];
  for (const key of nestedKeys) collectFacts(record[key], facts, depth + 1);
  // 未列名的包装层也可能带错误体；只递归对象与字符串，避免把任意数字当成 HTTP 状态码。
  const known = new Set([
    ...nestedKeys,
    "status",
    "statusCode",
    "httpStatus",
    "status_code",
    "code",
    "type",
    "errorCode",
    "error_code",
    "message",
    "detail",
    "errorMessage",
  ]);
  for (const [key, nested] of Object.entries(record)) {
    if (known.has(key)) continue;
    if (typeof nested === "string" || (typeof nested === "object" && nested !== null)) {
      collectFacts(nested, facts, depth + 1);
    }
  }
}

/**
 * 返回超限类别；不是超限错误时返回 undefined。
 * 413 不要求响应体；400 必须是 `context_length_exceeded`（错误码或消息里出现）。
 */
export function classifyOverflowError(error: unknown): OverflowErrorClass | undefined {
  const facts: ErrorFacts = { statuses: [], codes: [], messages: [] };
  collectFacts(error, facts, 0);

  const has413 =
    facts.statuses.includes(413) ||
    facts.codes.some((code) => CODE_413_PATTERN.test(code)) ||
    facts.messages.some((message) => isMessage413(message));
  if (has413) return "http-413";

  const hasContextLengthCode = facts.codes.some((code) => CONTEXT_LENGTH_PATTERN.test(code));
  const hasContextLengthMessage = facts.messages.some((message) =>
    CONTEXT_LENGTH_PATTERN.test(message),
  );
  if (!hasContextLengthCode && !hasContextLengthMessage) return undefined;
  // 带 400 或没有状态码的 context_length_exceeded 都属于同一类泄洪信号。
  const has400 = facts.statuses.includes(400);
  return has400 || facts.statuses.length === 0 ? "context-length-exceeded" : undefined;
}
