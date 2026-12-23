/**
 * Markdown regions that do not name room members: fenced code blocks (backtick or tilde fences),
 * blockquote lines, and inline code spans (any backtick run length).
 */
export function stripRoomMentionMarkdown(text: string): string {
  const lines = text.normalize("NFC").split("\n");
  const output: Array<string> = [];
  let fence: { readonly char: "`" | "~"; readonly length: number } | null = null;
  for (const line of lines) {
    const marker = /^[ \t]{0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence === null) {
      if (marker !== undefined) {
        fence = { char: marker[0] as "`" | "~", length: marker.length };
        output.push("");
        continue;
      }
      output.push(line);
      continue;
    }
    if (
      marker !== undefined &&
      marker[0] === fence.char &&
      marker.length >= fence.length &&
      line.slice(line.indexOf(marker) + marker.length).trim().length === 0
    ) {
      fence = null;
    }
    output.push("");
  }
  return output
    .join("\n")
    .replace(/^[ \t]{0,3}>.*$/gmu, " ")
    .replace(/(`+)[^`\n]*?\1/gu, " ");
}
