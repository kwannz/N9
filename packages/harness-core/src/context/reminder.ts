// 职责：渲染 <system-reminder>，并把动态上下文追加到最新的用户消息或工具结果。
// 边界：纯函数，不读文件也不发请求；Pi 消息形状用结构化最小类型描述。
// 不变量：不改写历史消息；同一提醒重复调用不重复追加；提醒正文不能伪造闭合标签。

export interface PiMessagePart {
  readonly type?: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface PiMessageLike {
  readonly role: string;
  readonly content?: unknown;
  readonly [key: string]: unknown;
}

const SYSTEM_REMINDER_OPEN = "<system-reminder>";
const SYSTEM_REMINDER_CLOSE = "</system-reminder>";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isToolResultPart = (part: unknown): boolean =>
  isRecord(part) && (part["type"] === "tool_result" || part["type"] === "tool-result");

/** 正文里的闭合标签被转义，提醒通道不能借此注入新的消息边界。 */
export function renderSystemReminder(body: string): string {
  const sanitized = body.replaceAll(SYSTEM_REMINDER_CLOSE, "&lt;/system-reminder&gt;").trim();
  return `${SYSTEM_REMINDER_OPEN}\n${sanitized}\n${SYSTEM_REMINDER_CLOSE}`;
}

function messageText(message: PiMessageLike): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : ""))
    .join("");
}

const isReminderTarget = (message: PiMessageLike): boolean => {
  // Pi's AgentMessage calls tool results "toolResult"; Anthropic shapes use "user" + tool_result.
  if (message.role === "user" || message.role === "tool" || message.role === "toolResult") {
    return true;
  }
  const content = message.content;
  return Array.isArray(content) && content.some(isToolResultPart);
};

/** 最新的用户消息或工具结果下标；没有可追加目标时返回 -1。 */
export function latestReminderTargetIndex(messages: ReadonlyArray<PiMessageLike>): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message !== undefined && isReminderTarget(message)) return index;
  }
  return -1;
}

/**
 * 把已渲染的提醒追加到最新的用户消息或工具结果，返回新数组。
 * 没有目标、内容形状不支持或提醒已存在时返回 undefined，调用方保持原消息不变。
 */
export function appendSystemReminder(
  messages: ReadonlyArray<PiMessageLike>,
  reminder: string,
): ReadonlyArray<PiMessageLike> | undefined {
  const index = latestReminderTargetIndex(messages);
  if (index < 0) return undefined;
  const target = messages[index];
  if (target === undefined || messageText(target).includes(reminder)) return undefined;

  const content = target.content;
  let nextContent: unknown;
  if (typeof content === "string") {
    nextContent = `${content}\n\n${reminder}`;
  } else if (Array.isArray(content)) {
    nextContent = [...content, { type: "text", text: `\n\n${reminder}` }];
  } else {
    return undefined;
  }

  const next = messages.slice();
  next[index] = { ...target, content: nextContent };
  return next;
}
