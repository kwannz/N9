import { safeDecodeURIComponent } from "@n9tools/shared/markdownLinks";
import { isNetworkPath } from "@n9tools/shared/path";

import { decodeHtmlAttribute } from "../project/ProjectFaviconResolver.ts";

const IMAGE_EXTENSIONS = "png|jpg|jpeg|gif|webp|avif|svg|bmp|ico";
const ABSOLUTE_PATH = String.raw`(?:/(?!/)|[a-z]:[\\/])`;
const LOCAL_IMAGE_PATTERN = new RegExp(
  String.raw`(["'\x60])(${ABSOLUTE_PATH}(?:(?!\1)[^\r\n]){0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#(?:(?!\1)[^\r\n]){0,2048})?\1` +
    String.raw`|url\(\s*(${ABSOLUTE_PATH}[^\s"'\x60()]{0,2048}?\.(?:${IMAGE_EXTENSIONS}))(?:(?<=\.svg)#[^\s"'\x60()]{0,2048})?\s*\)`,
  "gid",
);
const HTML_TAG_END = String.raw`(?:[^"'<>]|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)`;
const HTML_COMMENT_CONTEXT = new RegExp(
  String.raw`<!--(?:-?>|[\s\S]*?(?:--!?>|$))|(<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\s/>])${HTML_TAG_END})[\s\S]*?(?:</\2(?=[\s/>])${HTML_TAG_END}|$)|<plaintext(?=[\s/>])[\s\S]*$|<[a-z!/]${HTML_TAG_END}`,
  "gi",
);
const isStartTag = (source: string) => /^<(?!plaintext(?=[\s/>]))[a-z]/i.test(source);
const HTML_TAG_ATTR = /([^\s"'<>/=]+)(?:\s*=\s*("[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*))?/g;
const PLAIN_TEXT_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description)$/i;
const blank = (source: string) => source.replace(/[^\r\n]+/g, (run) => " ".repeat(run.length));
const blankPlainTextAttrs = (tag: string) =>
  tag.replace(HTML_TAG_ATTR, (attr, name: string, value: string | undefined) =>
    value && PLAIN_TEXT_ATTR.test(name) ? attr.slice(0, -value.length) + blank(value) : attr,
  );

// A path in text content or a text attribute like `title` is visible text, never an image reference.
export const findLocalImages = (
  html: string,
  options?: { readonly includePlainTextAttributes?: boolean | undefined },
) => {
  const includePlainTextAttributes = options?.includePlainTextAttributes === true;
  const contexts = html.matchAll(HTML_COMMENT_CONTEXT);
  let context = contexts.next().value;
  return Array.from(
    // Blank comments and text attribute values without shifting offsets; keep everything else.
    html
      .replace(HTML_COMMENT_CONTEXT, (source, openTag: string | undefined) =>
        source.startsWith("<!--")
          ? blank(source)
          : openTag
            ? (includePlainTextAttributes ? openTag : blankPlainTextAttrs(openTag)) +
              source.slice(openTag.length)
            : isStartTag(source)
              ? includePlainTextAttributes
                ? source
                : blankPlainTextAttrs(source)
              : source,
      )
      .matchAll(LOCAL_IMAGE_PATTERN),
  ).flatMap((match) => {
    const span = match.indices?.[2] ?? match.indices?.[3];
    if (!span) return [];
    const [start, end] = span;
    const rawPath = html.slice(start, end);
    while (context && context.index + context[0].length <= start) context = contexts.next().value;
    if (!context || start < context.index) return [];
    const [source, , rawText] = context;
    const path =
      !rawText && isStartTag(source) && end <= context.index + source.length
        ? decodeHtmlAttribute(rawPath, true)
        : rawPath;
    return path !== rawPath && isNetworkPath(path) ? [] : [{ start, end, path }];
  });
};

// Inside a JS string literal a Windows path's backslashes are escaped.
const filePathFor = (reference: string) =>
  /^[a-z]:/i.test(reference) ? reference.replaceAll("\\\\", "\\") : reference;

// Try the literal path first so raw filesystem strings keep working, then percent-decode URL paths.
export const filePathCandidatesFor = (reference: string) => {
  const literal = filePathFor(reference);
  const decoded = safeDecodeURIComponent(literal);
  return decoded !== literal && !decoded.includes("\0") && !isNetworkPath(decoded)
    ? [literal, decoded]
    : [literal];
};
