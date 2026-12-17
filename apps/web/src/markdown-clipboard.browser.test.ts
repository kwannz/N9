import { describe, expect, it } from "vite-plus/test";
import { restorePastedMarkdownLinks } from "./markdown-clipboard";

describe("restoring pasted Markdown links", () => {
  it.each([
    {
      case: "repeated labels with distinct destinations",
      plain: "Guide: Guide, Guide.",
      html: '<p>Guide: <a href="https://example.com/start">Guide</a>, <a href="https://example.com/end">Guide</a>.</p>',
      expected: "Guide: [Guide](https://example.com/start), [Guide](https://example.com/end).",
    },
    {
      case: "nested labels, punctuation and native clipboard line breaks",
      plain: "First line\n\nRead [the guide] & notes",
      html: '<p>First line</p><p>Read <a href="https://example.com/guide(part)?a=1&amp;b=2"><strong>[the guide]</strong></a> &amp; notes</p>',
      expected:
        "First line\n\nRead [\\[the guide\\]](https://example.com/guide\\(part\\)?a=1&amp;b=2) & notes",
    },
    {
      case: "linked identifiers inside code samples as code",
      plain: "pub fn new(v: Vec<u8>) -> Self",
      html: '<pre><code>pub fn new(v: <a href="https://doc.rust-lang.org/std/vec/struct.Vec.html">Vec</a>&lt;<a href="https://doc.rust-lang.org/std/primitive.u8.html">u8</a>&gt;) -&gt; Self</code></pre>',
      expected: "pub fn new(v: Vec<u8>) -> Self",
    },
    {
      case: "bare web addresses that URL normalization rewrites",
      plain:
        "See https://n9.codes, https://de.wikipedia.org/wiki/Straße, https://N9.CODES/docs, https://n9.codes:443/docs, http://n9.codes:80/docs, https://n9.codes?q=1, and https://n9.codes#top.",
      html: '<p>See <a href="https://n9.codes/">https://n9.codes</a>, <a href="https://de.wikipedia.org/wiki/Stra%C3%9Fe">https://de.wikipedia.org/wiki/Straße</a>, <a href="https://n9.codes/docs">https://N9.CODES/docs</a>, <a href="https://n9.codes/docs">https://n9.codes:443/docs</a>, <a href="http://n9.codes/docs">http://n9.codes:80/docs</a>, <a href="https://n9.codes/?q=1">https://n9.codes?q=1</a>, and <a href="https://n9.codes/#top">https://n9.codes#top</a>.</p>',
      expected:
        "See https://n9.codes, https://de.wikipedia.org/wiki/Straße, https://N9.CODES/docs, https://n9.codes:443/docs, http://n9.codes:80/docs, https://n9.codes?q=1, and https://n9.codes#top.",
    },
  ])("keeps $case", ({ plain, html, expected }) => {
    expect(restorePastedMarkdownLinks(plain, html)).toBe(expected);
  });
});
