// 职责：守住 playbook 解析契约：22 篇全覆盖、编号连续、步骤数与原文编号一致。
// 边界：只读 `?raw` 内联的 vendored 原文，不访问文件系统。
// 不变量：任何 vendored 原文漂移都必须让这些测试失败，而不是被解析器静默吞掉。

import { describe, expect, it } from "vite-plus/test";

import { PLAYBOOKS, parsePlaybook } from "./playbooks.ts";

const numberedLineCount = (markdown: string): number =>
  markdown.split("\n").filter((line) => /^\d+\.\s/u.test(line)).length;

describe("pstack playbook parser", () => {
  it("parses all 22 vendored playbooks", () => {
    expect(PLAYBOOKS).toHaveLength(22);
    expect(new Set(PLAYBOOKS.map((playbook) => playbook.id)).size).toBe(22);
    for (const playbook of PLAYBOOKS) {
      expect(playbook.title.length, playbook.id).toBeGreaterThan(0);
      expect(playbook.markdown.trim().length, playbook.id).toBeGreaterThan(0);
    }
  });

  it("keeps every step numbered like the original", () => {
    for (const playbook of PLAYBOOKS) {
      expect(playbook.steps.length, playbook.id).toBe(numberedLineCount(playbook.markdown));
      expect(
        playbook.steps.map((step) => step.number),
        playbook.id,
      ).toEqual(Array.from({ length: playbook.steps.length }, (_, index) => index + 1));
      for (const step of playbook.steps) {
        expect(step.text.length, `${playbook.id} step ${step.number}`).toBeGreaterThan(0);
        const firstLine = step.text.split("\n")[0] ?? "";
        expect(playbook.markdown, `${playbook.id} step ${step.number}`).toContain(
          `${step.number}. ${firstLine}`,
        );
      }
    }
  });

  it("extracts the title, owner contract, and intro", () => {
    const bugFix = PLAYBOOKS.find((playbook) => playbook.id === "bug-fix");
    expect(bugFix?.title).toBe("Bug fix");
    expect(bugFix?.owner).toBe("You own this task. Plan, review, verify.");
    expect(bugFix?.intro).toContain("Be scientific.");
    expect(bugFix?.steps[0]?.text).toContain("Reproduce it yourself");
  });

  it("allows playbooks without numbered steps", () => {
    const babysit = parsePlaybook("babysit", "### Babysit\n\n- one\n- two\n");
    expect(babysit.steps).toHaveLength(0);
    expect(babysit.intro).toBe("- one\n- two");
  });

  it("rejects a missing title and non-sequential numbering", () => {
    expect(() => parsePlaybook("no-title", "1. step\n")).toThrow(
      "Cannot parse pstack playbook 'no-title'",
    );
    expect(() => parsePlaybook("skipped", "### Skipped\n\n1. one\n3. three\n")).toThrow(
      "expected step 2 but found 3",
    );
  });
});
