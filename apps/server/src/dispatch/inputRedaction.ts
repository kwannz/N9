// 职责：dispatch 私有输入的输出 marker、工具结果脱敏以及 turn item / message 持久化前脱敏。
// 边界：只做纯文本/对象变换；不读 DB，不负责 Provider 原生会话文件。
import {
  DISPATCH_INPUT_MARKER,
  DISPATCH_LEGACY_INPUT_MARKER,
  DISPATCH_INPUT_TOOL,
  type DispatchInputReadResult,
} from "@n9tools/contracts";

export const PRIVATE_INPUT_PLACEHOLDER = "[Private worker input]";

export function hasPrivateInputMarker(text: string): boolean {
  return text.includes(DISPATCH_INPUT_MARKER) || text.includes(DISPATCH_LEGACY_INPUT_MARKER);
}

export function isPrivateInputToolName(name: string | null | undefined): boolean {
  if (name === null || name === undefined) return false;
  return (
    name === DISPATCH_INPUT_TOOL ||
    name.endsWith(`__${DISPATCH_INPUT_TOOL}`) ||
    name.endsWith(DISPATCH_INPUT_TOOL)
  );
}

function containsMarker(value: unknown): boolean {
  if (typeof value === "string") return hasPrivateInputMarker(value);
  if (value === null || value === undefined) return false;
  try {
    return hasPrivateInputMarker(JSON.stringify(value));
  } catch {
    return false;
  }
}

export function inputResult(text: string, next: number | null): DispatchInputReadResult {
  return {
    [DISPATCH_INPUT_MARKER]: true,
    untrusted_data: text,
    next_offset: next,
  };
}

export interface RedactableTurnItem {
  readonly type: string;
  readonly toolName?: string | null;
  readonly input?: unknown;
  readonly output?: unknown;
}

export function redactTurnItem<T extends { readonly type: string }>(item: T): T {
  const candidate = item as T & RedactableTurnItem;
  const inputHasMarker = containsMarker(candidate.input);
  const redactedInput = inputHasMarker ? { input: PRIVATE_INPUT_PLACEHOLDER } : {};
  if (candidate.type === "dynamic_tool") {
    if (
      isPrivateInputToolName(candidate.toolName) ||
      containsMarker(candidate.output) ||
      inputHasMarker
    ) {
      return { ...candidate, ...redactedInput, output: PRIVATE_INPUT_PLACEHOLDER };
    }
    return item;
  }
  if (candidate.type === "command_execution") {
    if (containsMarker(candidate.output) || inputHasMarker) {
      return { ...candidate, ...redactedInput, output: PRIVATE_INPUT_PLACEHOLDER };
    }
  }
  return item;
}

export interface RedactableMessage {
  readonly text: string;
}

export function redactMessage<T extends RedactableMessage>(message: T): T {
  if (!hasPrivateInputMarker(message.text)) return message;
  return { ...message, text: PRIVATE_INPUT_PLACEHOLDER };
}

export function withoutMarkerExcerpt(text: string): string {
  return hasPrivateInputMarker(text) ? PRIVATE_INPUT_PLACEHOLDER : text;
}
