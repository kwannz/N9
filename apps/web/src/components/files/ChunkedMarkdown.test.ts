import { countThreadSearchOccurrences } from "@t4tools/shared/threadSearch";
import * as fc from "fast-check";
import type { Element, Root, RootContent } from "hast";
import { describe, expect, it } from "vite-plus/test";
import { renderedMarkdownText } from "./ChunkedMarkdown";
import { collectMarkdownFragments } from "./ChunkedMarkdown.fragments";
import {
  githubHeadingSlug,
  normalizeMarkdownFragmentId,
} from "~/components/chat/markdownFragments";
import { hastPlainTextDeep } from "~/components/chat/markdownHast.logic";
import { wordsHast } from "~/markdown/wordsHast";

const count = (
  markdown: string,
  query: string,
  extensions?: Parameters<typeof renderedMarkdownText>[3],
) =>
  countThreadSearchOccurrences(
    renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" }, extensions),
    query,
  );

it("counts a phrase across repeated spaces in a block, but not across two blocks", () => {
  expect(count("Please deploy  Café today", "deploy Café")).toBe(1);
  expect(count("deploy\n\nCafé", "deploy Café")).toBe(0);
});

it("skips the footnotes label that only screen readers get", () => {
  const markdown = "Release notes are out.[^1]\n\n[^1]: Footnotes live here.";
  expect(count(markdown, "notes")).toBe(2);
  expect(count(markdown, "Footnotes")).toBe(1);
  expect(count("[^1]\n\n[^1]: Detail here.", "Footnotes", { footnotes: "only" })).toBe(0);
  expect(count("[^1]\n\n[^1]: Detail here.", "Detail", { footnotes: "only" })).toBe(1);
});

it("searches a descriptive file link's label, not its hidden filename", () => {
  const markdown = "[Get the `notes.ts` packet](/repo/cases.zip) and [notes.ts](/repo/notes.ts)";
  expect(renderedMarkdownText(markdown, false, { cwd: "/repo", dir: "/repo" })).toBe(
    "Get the notes.ts packet and notes.ts",
  );
  expect(
    renderedMarkdownText("[Get ![the manifest](./manifest.json)](/repo/cases.zip)", false, {
      cwd: "/repo",
      dir: "/repo",
    }),
  ).toBe("Get the manifest");
});

it("collects heading, raw HTML and footnote fragments in rendered order", () => {
  const markdown = '# Same\n# Same\n\n<a id="custom">x</a>\n\nSee[^1].\n\n[^1]: note';
  expect(collectMarkdownFragments(markdown)).toEqual([
    { id: "same", slug: "same" },
    { id: "same-1", slug: "same" },
    { id: "custom", slug: null },
    { id: "fnref-1", slug: null },
    { id: "footnote-label", slug: null },
    { id: "fn-1", slug: null },
  ]);
});

const HEADING_TAG = /^h[1-6]$/;

function collectFragments(
  node: Root | Element | RootContent,
  fragments: Array<{ readonly id: string; readonly slug: string | null }> = [],
) {
  if (node.type !== "element" && node.type !== "root") return fragments;
  const rawId = node.type === "element" ? node.properties.id : undefined;
  if (typeof rawId === "string") {
    const id = normalizeMarkdownFragmentId(rawId);
    const slug =
      node.type === "element" && HEADING_TAG.test(node.tagName)
        ? githubHeadingSlug(hastPlainTextDeep(node))
        : "";
    const derived =
      slug !== "" &&
      (id === slug || (id.startsWith(`${slug}-`) && /^\d+$/.test(id.slice(slug.length + 1))));
    fragments.push({ id, slug: derived ? slug : null });
  }
  for (const child of node.children) collectFragments(child, fragments);
  return fragments;
}

describe("collectMarkdownFragments properties", () => {
  const inlineArb = fc.constantFrom(
    "word",
    "`code`",
    "*em*",
    "_under_",
    "[link](https://example.com/u)",
    '[title](https://example.com/t "title")',
    "![alt](img.png)",
    '<span id="raw-inline">x</span>',
    "<a id='raw-single'>y</a>",
    "&copy;",
    "[^f1]",
    "[^f2]",
    "foo_bar",
  );
  const headingTextArb = fc.constantFrom(
    "Alpha",
    "Beta",
    "`code` Path: *em*",
    "[Link](https://example.com/h)",
    "Step: `a:b` *c*",
  );
  const headingArb = fc
    .tuple(fc.integer({ min: 1, max: 3 }), headingTextArb)
    .map(([level, text]) => `${"#".repeat(level)} ${text}`);
  const setextArb = fc
    .tuple(
      fc.constantFrom("Setext Title", "Setext *em* `code`", "Setext [link](https://example.com/s)"),
      fc.constantFrom("===", "---"),
    )
    .map(([text, underline]) => `${text}\n${underline}`);
  const rawAnchorArb = fc
    .tuple(
      fc.constantFrom("raw-double", "alpha", "raw-2", "code-path-em"),
      fc.constantFrom("id", "ID"),
      fc.constantFrom('"', "'"),
    )
    .map(([id, attr, quote]) => `See <a ${attr}=${quote}${id}${quote}>anchor</a>.`);
  const paragraphArb = fc
    .array(inlineArb, { minLength: 1, maxLength: 4 })
    .map((parts) => parts.join(" "));
  const blockArb = fc.oneof(
    headingArb,
    setextArb,
    paragraphArb,
    rawAnchorArb,
    fc.constantFrom(
      '```md\n# hidden <a id="hidden">\n```',
      '    # indented code <a id="indented">',
      '<!-- <a id="comment"> -->',
      '<!--\n# hidden comment\n<a id="comment-block">\n-->',
      "[^f1]: first note",
      "[^f2]: second note",
    ),
  );
  const docArb = fc
    .array(blockArb, { minLength: 1, maxLength: 7 })
    .map((blocks) => `${blocks.join("\n\n")}\n`);

  it("matches collectFragments(wordsHast(text)) exactly", () => {
    fc.assert(
      fc.property(docArb, (text) => {
        const options = {
          math: false,
          breaks: false,
          escapeHtml: false,
          insights: false,
          extensions: {},
        };
        const expected = collectFragments(wordsHast(text, options));
        const actual = collectMarkdownFragments(text);
        expect(actual).toEqual(expected);
      }),
      { numRuns: 60 },
    );
  });
});
