// 职责：压缩输入里的数据信封（房间数据与 appContext）按整块保留或整块丢弃，禁止从中间截断改写。
// 边界：纯字符串函数，不解析 JSON、不依赖 Pi 类型；调用方决定预算与省略标记。
// 不变量：输出中每个开启标签都有同名闭合标签；已包含的信封正文与原文逐字节相同，未包含的整块消失。

interface EnvelopePart {
  readonly kind: "text" | "envelope";
  readonly text: string;
}

// Backreference by tag name keeps nested/foreign tags from pairing a different closer.
const ENVELOPE_SOURCE = String.raw`<(room-data-[0-9a-f]{16,64}|external_[A-Za-z0-9_-]*_[0-9a-f]{16})\b[^>]*>[\s\S]*?<\/\1>`;

/** Fresh regex per call: a shared global regex would carry `lastIndex` between callers. */
const envelopePattern = () => new RegExp(ENVELOPE_SOURCE, "gu");

/** Splits text into plain runs and whole envelopes, in original order. */
export function splitDataEnvelopes(text: string): ReadonlyArray<EnvelopePart> {
  const parts: Array<EnvelopePart> = [];
  let lastIndex = 0;
  for (const match of text.matchAll(envelopePattern())) {
    const start = match.index;
    if (start > lastIndex) {
      parts.push({ kind: "text", text: text.slice(lastIndex, start) });
    }
    parts.push({ kind: "envelope", text: match[0] });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) parts.push({ kind: "text", text: text.slice(lastIndex) });
  return parts;
}

export function containsDataEnvelope(text: string): boolean {
  return envelopePattern().test(text);
}

/**
 * Truncates to `maxChars` by keeping whole parts. An envelope that does not fit is dropped whole;
 * plain text after it may still be kept, so no reader ever sees half an envelope. The marker is
 * appended when anything was dropped.
 */
export function truncateKeepingEnvelopes(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text;
  if (marker.length >= maxChars) return "";
  const budget = Math.max(0, maxChars - marker.length);
  const kept: Array<string> = [];
  let used = 0;
  let dropped = false;
  for (const part of splitDataEnvelopes(text)) {
    if (used + part.text.length <= budget) {
      kept.push(part.text);
      used += part.text.length;
      continue;
    }
    dropped = true;
  }
  const body = kept.join("");
  return dropped ? `${body}${marker}` : body;
}
