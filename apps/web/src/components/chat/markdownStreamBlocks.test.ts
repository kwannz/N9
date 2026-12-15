import type { Root } from "hast";
import { toHtml } from "hast-util-to-html";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vite-plus/test";
import { extractMarkdownLinkHrefs } from "@n9tools/shared/markdownLinks";

import { wordsHast } from "~/markdown/wordsHast";
import { splitMarkdownBlocks, splitMarkdownBlocksDocument } from "./markdownStreamBlocks";
import {
  applyHeadingIdOverrides,
  assignHeadingIdsForBlocks,
  inspectMarkdownBlockHeadings,
} from "./markdownStreamBlocks.headings";

// Whitespace between top-level blocks collapses in the rendered message.
const renderMarkdown = (source: string, math = false) =>
  toHtml(
    wordsHast(source, {
      math,
      breaks: false,
      escapeHtml: false,
      insights: source.includes("★ Insight"),
      extensions: {},
    }),
  )
    .replace(/>\s+</g, "><")
    .trim();

const html = (source: string) => renderMarkdown(source);

const markdownOptions = (math: boolean, insights: boolean) => ({
  math,
  breaks: false,
  escapeHtml: false,
  insights,
  extensions: {},
});

function renderBlocks(blocks: ReadonlyArray<string>, math = false): string {
  const trees: Root[] = blocks.map((block) =>
    wordsHast(block, markdownOptions(math, block.includes("★ Insight"))),
  );
  const { assignments } = assignHeadingIdsForBlocks(trees.map(inspectMarkdownBlockHeadings));
  return trees
    .map((tree, index) =>
      toHtml(applyHeadingIdOverrides(tree, assignments[index]!.overrides))
        .replace(/>\s+</g, "><")
        .trim(),
    )
    .join("");
}

const punctuatedHeadings = ["Step 1: Install", "Edit `markdown-stream.ts` and **wordsHast**"];

describe("splitMarkdownBlocks", () => {
  it.each([
    "# Title\n\nFirst paragraph with `code` and **bold**.\n\nSecond [link](https://example.com).",
    "## Step 1: Install\n\n## Step 1: Install\n\n[second](#step-1-install-1)",
    "- one\n- two\n\n- loose three\n\n  continued\n\nAfter the list.",
    "1. first\n\n2. second\n\nText\n\n3) restarted",
    "```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter\n\n~~~\nx\n\n~~~~\n\ny\n~~~\n\nend",
    "> quote\n\n> another quote\n\n> [!NOTE]\n> alert",
    "| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table.",
    "para\n\n    indented code\n\nnext",
    "Setext\n===\n\nnext\n---\n\n- [ ] task\n- [x] done",
    "intro\n\n★ Insight ─────\nfirst\n\n```\n─────\n```\n\n- point\n─────\n\nafter\n\n`★ Insight ─────`\nsecond\n`─────`\n\nend",
    "\\[\nx\n\ny\n\\]",
    "> quote\n★ Insight ───\n\n  ★ Insight ───\n───\n\noutside",
    "Note: <details><summary>More</summary>\n\nBody</details>",
    "See <DIV\nclass=x>\n\ninside",
    "Hi <center>x\n\nb</center> c",
    "See \\\\`a` <details>x `b`\n\nbody</details>",
    "See \\``a` <details>x `b`\n\nbody</details>",
    "Look at `foo\nbar` <details><summary>More</summary> `baz`\n\nHidden body</details>",
    "a ` b\nUse `<details>` x\n\nbody</details>",
    "## `foo`\n\ntext\n\n## **foo**\n\n[back](#foo-1)",
    '## `foo`\n\nSee <a id="foo">x</a>\n\n[foo](#foo)',
    'See <a id="foo">x</a>\n\n## `foo`\n\n[foo](#foo)',
  ])("renders each block as the whole text renders it, at every streamed prefix: %j", (text) => {
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end);
      const blocks = splitMarkdownBlocks(source) ?? [source];
      expect(blocks.join("")).toBe(source);
      expect(renderBlocks(blocks)).toBe(html(source));
      expect(renderBlocks(blocks, true)).toBe(renderMarkdown(source, true));
    }
  });

  it.each(punctuatedHeadings)("keeps splitting headings with prose punctuation: %s", (heading) => {
    expect(splitMarkdownBlocks(`## ${heading}\n\nNext paragraph.`)).toEqual([
      `## ${heading}\n\n`,
      "Next paragraph.",
    ]);
  });

  it("splits only between closed blocks", () => {
    expect(splitMarkdownBlocks("a\n\n```\nb\n\nc\n```\n\n- d\n\n- e\n\nf")).toEqual([
      "a\n\n",
      "```\nb\n\nc\n```\n\n- d\n\n- e\n\n",
      "f",
    ]);
    expect(splitMarkdownBlocks("a\n\n---\n\nb")).toEqual(["a\n\n", "---\n\n", "b"]);
    expect(splitMarkdownBlocks("Use `<details>`\n\nb")).toEqual(["Use `<details>`\n\n", "b"]);
  });

  it("keeps splitting when a later chunk resumes from the last finished block", () => {
    splitMarkdownBlocks("# One\n\n## Two\n\n");
    expect(splitMarkdownBlocks("# One\n\n## Two\n\nPara")).toEqual([
      "# One\n\n",
      "## Two\n\n",
      "Para",
    ]);
  });

  it("splits headings with code, links, emphasis and duplicate slugs without whole-message fallback", () => {
    const text =
      '## Step: `code` [link](u) *em*\n\n## Step: `code` [link](u) *em*\n\nSee <a id="step-code-link-1">x</a>\n\nBody';
    const blocks = splitMarkdownBlocks(text);
    expect(blocks).not.toBeNull();
    expect(blocks!.join("")).toBe(text);
    expect(blocks!.length).toBeGreaterThan(1);
    expect(renderBlocks(blocks!)).toBe(html(text));
  });

  it("keeps the finished prefix token stable while only the last block grows", () => {
    const first = splitMarkdownBlocksDocument("# One\n\n## Two\n\nPara");
    const second = splitMarkdownBlocksDocument("# One\n\n## Two\n\nParagraph");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second!.finishedPrefix).toBe(first!.finishedPrefix);
    expect(second!.finishedBlocks).toBe(first!.finishedBlocks);
    expect(second!.blocks).toEqual(["# One\n\n", "## Two\n\n", "Paragraph"]);
  });

  it.each(["[ref]\n\n[ref]: /later", "<details>\n\nbody\n\n</details>", "$$\na\n\nb\n$$"])(
    "keeps text with document-wide syntax whole: %j",
    (text) => {
      expect(splitMarkdownBlocks(text)).toBeNull();
    },
  );
});

function collectElementIds(tree: Root): string[] {
  const ids: string[] = [];
  const visit = (node: Root | Root["children"][number]): void => {
    if (node.type !== "root" && node.type !== "element") return;
    if (node.type === "element" && typeof node.properties.id === "string") {
      ids.push(`${node.tagName}:${node.properties.id}`);
    }
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return ids;
}

describe("splitMarkdownBlocks properties", () => {
  const headingArb = fc.constantFrom(
    "# Alpha",
    "## Step: `code` *em*",
    "## Step: `code` *em*",
    "### `markdown-stream.ts` and **bold**",
    "## C#: *star* & [link](https://example.com/heading)",
    "#### Title: `a` `b`",
  );
  const blockArb = fc.oneof(
    headingArb,
    fc
      .tuple(
        fc.constantFrom("alpha", "step-code-em", "code", "custom-1", "title-a-b"),
        fc.constantFrom("anchor", "text"),
        fc.constantFrom("https://example.com/a", "https://example.com/b"),
      )
      .map(([id, text, href]) => `See <a id="${id}">${text}</a> and [docs](${href})`),
    fc.constantFrom(
      "```ts\nconst value = `x`;\n\n# not a heading\n```",
      "~~~md\n## hidden: `code`\n~~~",
      "Paragraph with *em* and [notes](https://example.com/notes).\nStill same block.",
    ),
  );
  const docArb = fc
    .array(blockArb, { minLength: 1, maxLength: 5 })
    .map((blocks) => `${blocks.join("\n\n")}\n`);
  const cutsArb = fc.array(fc.integer({ min: 1, max: 28 }), {
    minLength: 1,
    maxLength: 20,
  });

  const splitIntoPrefixes = (text: string, cuts: ReadonlyArray<number>): string[] => {
    const prefixes: string[] = [];
    let offset = 0;
    for (const cut of cuts) {
      if (offset >= text.length) break;
      offset = Math.min(text.length, offset + cut);
      prefixes.push(text.slice(0, offset));
    }
    if (prefixes.at(-1) !== text) prefixes.push(text);
    return prefixes;
  };

  it("incremental prefixes match one-shot blocks, heading/anchor ids and links", async () => {
    await fc.assert(
      fc.asyncProperty(docArb, cutsArb, async (fullText, cuts) => {
        let finalDocument: ReturnType<typeof splitMarkdownBlocksDocument> = null;
        for (const prefix of splitIntoPrefixes(fullText, cuts)) {
          const document = splitMarkdownBlocksDocument(prefix);
          expect(document).not.toBeNull();
          expect(document!.blocks.join("")).toBe(prefix);
          if (prefix === fullText) finalDocument = document;
        }
        expect(finalDocument).not.toBeNull();
        const blocks = [...finalDocument!.blocks];

        vi.resetModules();
        const fresh = await import("./markdownStreamBlocks");
        const oneShot = fresh.splitMarkdownBlocksDocument(fullText);
        expect(oneShot).not.toBeNull();
        expect(oneShot!.blocks).toEqual(blocks);
        expect(fresh.splitMarkdownBlocks(fullText)).toEqual(blocks);

        const options = {
          math: false,
          breaks: false,
          escapeHtml: false,
          insights: false,
          extensions: {},
        };
        const trees = blocks.map((block) => wordsHast(block, options));
        const assignments = assignHeadingIdsForBlocks(
          trees.map(inspectMarkdownBlockHeadings),
        ).assignments;
        const blockIds = trees.flatMap((tree, index) =>
          collectElementIds(applyHeadingIdOverrides(tree, assignments[index]!.overrides)),
        );
        const wholeIds = collectElementIds(wordsHast(fullText, options));
        expect(blockIds).toEqual(wholeIds);

        const blockLinks = [
          ...new Set(blocks.flatMap((block) => extractMarkdownLinkHrefs(block))),
        ].sort();
        const wholeLinks = [...new Set(extractMarkdownLinkHrefs(fullText))].sort();
        expect(blockLinks).toEqual(wholeLinks);
      }),
      { numRuns: 35 },
    );
  });

  it("rejects approximate checkpoint matches for >4KB documents after any single-position mutation", async () => {
    const largeDocArb = fc.array(blockArb, { minLength: 60, maxLength: 100 }).map((blocks) => {
      let document = `${blocks.join("\n\n")}\n`;
      let index = 0;
      while (document.length <= 4096) {
        document += `\nParagraph filler ${index} with [docs](https://example.com/filler) and more prose.\n`;
        index += 1;
      }
      return document;
    });
    const mutationArb = largeDocArb.chain((baseDoc) =>
      fc
        .tuple(
          fc.integer({ min: 0, max: baseDoc.length - 1 }),
          fc.constantFrom("x", "Z", "mutated", "77"),
        )
        .map(([offset, replacement]) => ({
          baseDoc,
          mutatedDoc: `${baseDoc.slice(0, offset)}${replacement}${baseDoc.slice(offset + 1)}`,
          offset,
          replacement,
        })),
    );

    await fc.assert(
      fc.asyncProperty(mutationArb, async ({ baseDoc, mutatedDoc }) => {
        expect(baseDoc.length).toBeGreaterThan(4096);
        expect(mutatedDoc.length).toBeGreaterThan(4096);

        const step = Math.max(512, Math.floor(baseDoc.length / 4));
        for (let end = step; end < baseDoc.length; end += step) {
          const prefixDocument = splitMarkdownBlocksDocument(baseDoc.slice(0, end));
          expect(prefixDocument).not.toBeNull();
        }
        const baseDocument = splitMarkdownBlocksDocument(baseDoc);
        expect(baseDocument).not.toBeNull();
        expect(baseDocument!.blocks.join("")).toBe(baseDoc);

        const mutatedDocument = splitMarkdownBlocksDocument(mutatedDoc);
        expect(mutatedDocument).not.toBeNull();
        expect(mutatedDocument!.blocks.join("")).toBe(mutatedDoc);

        vi.resetModules();
        const fresh = await import("./markdownStreamBlocks");
        const oneShot = fresh.splitMarkdownBlocks(mutatedDoc);
        expect(oneShot).toEqual([...mutatedDocument!.blocks]);
        expect(mutatedDocument!.blocks).toEqual(oneShot!);

        const baseAgain = splitMarkdownBlocksDocument(baseDoc);
        expect(baseAgain).not.toBeNull();
        expect(baseAgain!.blocks).toEqual(baseDocument!.blocks);
      }),
      { numRuns: 20 },
    );
  });
});
