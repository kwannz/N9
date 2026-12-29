// 职责：格式化大文本 handle 指针（600 字符预览 + 目录 + `<` 转义），并在写指针失败或超时后回退全文。
// 边界：不记录正文内容；超时默认 2s；错误信息只包含键与长度。
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  DEFAULT_LARGE_TEXT_THRESHOLD,
  LESS_THAN_ESCAPE,
  PREVIEW_CHARS,
  escapeLessThan,
} from "./mcpWireBudget.ts";
import { truncateCodeUnits } from "./sections.ts";
import type { Section } from "./sections.ts";

export interface LargeTextPointerSaved {
  readonly handle: string;
  readonly sections: ReadonlyArray<Section>;
  readonly total_sections: number;
}

export interface LargeTextPointerStoreInput {
  readonly scope: string;
  readonly key: string;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly expires_at?: string | undefined;
}

export interface LargeTextPointerOptions {
  readonly history?: boolean | undefined;
  readonly timeout?: Duration.Input | undefined;
  readonly keyHint?: string | undefined;
}

const LARGE_TEXT_WRITE_TIMEOUT = Duration.seconds(2);

export function formatLargeTextPointer(
  content: string,
  saved: LargeTextPointerSaved,
  options: LargeTextPointerOptions = {},
): string {
  const preview = truncateCodeUnits(content, PREVIEW_CHARS);
  const headings = saved.sections
    .slice(0, 8)
    .map(({ index, heading }) => `${index}. ${truncateCodeUnits(heading, 52)}`);
  const toc =
    saved.total_sections > 1 || (saved.sections[0]?.level ?? 0) > 0
      ? `\nSections (${saved.total_sections}):\n${headings.join("\n")}${saved.total_sections > headings.length ? "\n…" : ""}`
      : "";
  const read = `ctx_get({handle: "${saved.handle}"}) for full text. Add section (number as string or heading) for one section. Continue with offset = next_offset until null.`;
  if (options.history === true) {
    return JSON.stringify({ preview, toc, quoted_history: read }).replaceAll("<", LESS_THAN_ESCAPE);
  }
  return escapeLessThan(
    `${preview}…${toc}\n\nRead the rest of this message before answering: ${read}`,
  );
}

/**
 * Runs a pointer write with a bounded timeout. Any failure or timeout keeps the full text
 * and never logs the content itself.
 */
export function storeLargeTextPointer<E, R>(
  content: string,
  write: Effect.Effect<LargeTextPointerSaved, E, R>,
  options: LargeTextPointerOptions = {},
): Effect.Effect<string, never, R> {
  if (content.length <= DEFAULT_LARGE_TEXT_THRESHOLD) return Effect.succeed(content);
  return write.pipe(
    Effect.timeoutOption(options.timeout ?? LARGE_TEXT_WRITE_TIMEOUT),
    Effect.flatMap((outcome) =>
      Option.isNone(outcome)
        ? Effect.logWarning("[context-hub] Large text pointer write timed out; keeping full text", {
            key: options.keyHint ?? "",
            length: content.length,
          }).pipe(Effect.map(() => content))
        : Effect.succeed(formatLargeTextPointer(content, outcome.value, options)),
    ),
    Effect.catch(() =>
      Effect.logWarning("[context-hub] Large text pointer write failed; keeping full text", {
        key: options.keyHint ?? "",
        length: content.length,
      }).pipe(Effect.map(() => content)),
    ),
  );
}
