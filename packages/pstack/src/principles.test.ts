// 职责：守住 24 条叶子原则的 frontmatter、标题与描述解析。
// 边界：只验证 vendored 原文的结构，不解释原则语义。
// 不变量：缺 frontmatter 或描述时必须抛错，避免阶段指令内联空文本。

import { describe, expect, it } from "vite-plus/test";

import { EXPECTED_PRINCIPLE_COUNT } from "../../../scripts/sync-pstack.ts";
import { PRINCIPLES, parsePrinciple } from "./principles.ts";

describe("pstack principle parser", () => {
  it("parses all 24 vendored principle leaves", () => {
    expect(PRINCIPLES).toHaveLength(EXPECTED_PRINCIPLE_COUNT);
    expect(new Set(PRINCIPLES.map((principle) => principle.id)).size).toBe(
      EXPECTED_PRINCIPLE_COUNT,
    );
    for (const principle of PRINCIPLES) {
      expect(principle.id, principle.id).toMatch(/^principle-/u);
      expect(principle.title.length, principle.id).toBeGreaterThan(0);
      expect(principle.description.length, principle.id).toBeGreaterThan(0);
      expect(principle.markdown.startsWith("---\n"), principle.id).toBe(true);
    }
  });

  it("exposes the canonical title for a known leaf", () => {
    const laziness = PRINCIPLES.find((principle) => principle.id === "principle-laziness-protocol");
    expect(laziness?.title).toBe("Laziness Protocol");
    expect(laziness?.description).toContain("Bias toward deletion");
  });

  it("rejects a leaf without frontmatter", () => {
    expect(() => parsePrinciple("broken", "# Broken\n")).toThrow(
      "Cannot parse pstack principle 'broken'",
    );
  });
});
