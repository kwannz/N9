// 职责：网页装饰选择器的文档级测试：富文本代码标记与代码块不产生高亮，正文里的独立词产生范围。
// 边界：只构造 ProseMirror 文档并调用纯扫描函数，不挂载编辑器。
// 不变量：范围使用文档位置且恰好覆盖 `ultracode:`；代码里的同词返回空。

import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vite-plus/test";

import { composerUltracodeKeywordRanges } from "./composerUltracodeKeyword.ts";

const schema = getSchema([StarterKit]);

const paragraph = (...content: ReadonlyArray<Record<string, unknown>>) => ({
  type: "doc",
  content: [{ type: "paragraph", content }],
});

describe("composer ultracode keyword decorations", () => {
  it("marks a standalone keyword with document positions", () => {
    const doc = schema.nodeFromJSON(paragraph({ type: "text", text: "ultracode: audit" }));
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from: 1, to: 11 }]);
  });

  it("does not mark a keyword inside an inline code mark", () => {
    const doc = schema.nodeFromJSON(
      paragraph(
        { type: "text", text: "see " },
        { type: "text", text: "ultracode:", marks: [{ type: "code" }] },
        { type: "text", text: " now" },
      ),
    );
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });

  it("does not mark a keyword inside a code block", () => {
    const doc = schema.nodeFromJSON({
      type: "doc",
      content: [{ type: "codeBlock", content: [{ type: "text", text: "ultracode: audit" }] }],
    });
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });

  it("marks a keyword split across style boundaries", () => {
    const doc = schema.nodeFromJSON(
      paragraph(
        { type: "text", text: "run " },
        { type: "text", text: "ultra", marks: [{ type: "bold" }] },
        { type: "text", text: "code:", marks: [{ type: "italic" }] },
        { type: "text", text: " now" },
      ),
    );
    expect(composerUltracodeKeywordRanges(doc)).toEqual([{ from: 5, to: 15 }]);
  });

  it("ignores words that only contain the keyword", () => {
    const doc = schema.nodeFromJSON(paragraph({ type: "text", text: "xultracode: audit" }));
    expect(composerUltracodeKeywordRanges(doc)).toEqual([]);
  });
});
