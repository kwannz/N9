// 职责：I35 的属性测试：关键词许可只来自人类正文，代码里的同词永不授权，设置关闭后一律不授权。
// 边界：纯文本解析，不触碰消息来源判定；来源过滤由编排层单测覆盖。
// 不变量：内联代码与围栏代码块里的 `ultracode:` 不授权；独立关键词授权；Ultracode 常设优先。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  keywordPermission,
  stripFencedCode,
  stripInlineCode,
  workflowPermission,
} from "./permission.ts";

const enabled = { keywordEnabled: true };

describe("keyword permission", () => {
  it("grants for a standalone keyword in prose", () => {
    expect(keywordPermission({ ...enabled, text: "ultracode: audit every route" })).toEqual({
      granted: true,
      source: "keyword",
    });
    expect(keywordPermission({ ...enabled, text: "please Ultracode: audit it" })).toEqual({
      granted: true,
      source: "keyword",
    });
  });

  it("does not grant for the keyword inside prose words or without a colon", () => {
    expect(keywordPermission({ ...enabled, text: "xultracode: audit" })).toBeUndefined();
    expect(keywordPermission({ ...enabled, text: "ultracode audit" })).toBeUndefined();
    expect(keywordPermission({ ...enabled, text: "ULTRA-CODE: audit" })).toBeUndefined();
  });

  it("never grants when the setting is off, whatever the text", () => {
    expect(keywordPermission({ text: "ultracode: audit", keywordEnabled: false })).toBeUndefined();
  });

  it("strips inline and fenced code before matching", () => {
    expect(stripInlineCode("a `ultracode:` b")).not.toContain("ultracode");
    expect(stripFencedCode("```\nultracode: x\n```")).not.toContain("ultracode");
    expect(keywordPermission({ ...enabled, text: "`ultracode: audit`" })).toBeUndefined();
    expect(keywordPermission({ ...enabled, text: "```js\nultracode: audit\n```" })).toBeUndefined();
    expect(
      keywordPermission({ ...enabled, text: "```\nultracode: audit\n```\nultracode: real" }),
    ).toEqual({ granted: true, source: "keyword" });
  });

  it("I35: a grant exists exactly when some prose segment carries the keyword", () => {
    const segment = fc.oneof(
      fc.constant({ kind: "prose" as const, text: "ultracode: do the thing" }),
      fc.constant({ kind: "inline" as const, text: "`ultracode: do the thing`" }),
      fc.constant({ kind: "fenced" as const, text: "```\nultracode: do the thing\n```" }),
      fc
        .string({ unit: fc.constantFrom("a", "b", " ") })
        .map((text) => ({ kind: "plain" as const, text })),
    );
    const message = fc.array(segment, { minLength: 1, maxLength: 10 }).map((segments) => ({
      // 每段独占一行，围栏的关闭行才符合 Markdown（关闭行后只能有空白）。
      text: segments.map((part) => part.text).join("\n"),
      granted: segments.some((part) => part.kind === "prose"),
    }));

    fc.assert(
      fc.property(message, fc.boolean(), ({ text, granted }, on) => {
        const expected = on && granted ? { granted: true, source: "keyword" as const } : undefined;
        expect(keywordPermission({ text, keywordEnabled: on })).toEqual(expected);
      }),
      { numRuns: 300 },
    );
  });

  it("Ultracode's standing permission wins over the keyword setting", () => {
    expect(
      workflowPermission({ text: "anything", keywordEnabled: false, ultracode: true }),
    ).toEqual({ granted: true, source: "ultracode" });
  });
});
