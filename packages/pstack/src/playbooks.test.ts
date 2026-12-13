// 职责：守住 playbook 解析契约：原文全覆盖、编号连续、行无丢失，并与同步脚本的数量常量一致。
// 边界：只读 `?raw` 内联的 vendored 原文，不访问文件系统。
// 不变量：独立的原文行扫描与解析结果逐项相等；任何 vendored 原文漂移都必须让测试失败。

import { describe, expect, it } from "vite-plus/test";

import { EXPECTED_PLAYBOOK_COUNT } from "../../../scripts/sync-pstack.ts";
import { PLAYBOOKS, parsePlaybook } from "./playbooks.ts";

interface SourceStep {
  readonly number: number;
  readonly firstLine: string;
}

/** 独立按行扫描原文的步骤标记；不复用解析器的切片逻辑。 */
function scanStepMarkers(markdown: string): ReadonlyArray<SourceStep> {
  const markers: Array<SourceStep> = [];
  for (const line of markdown.split("\n")) {
    const match = /^(\d+)\.\s+(.*)$/u.exec(line);
    if (match?.[1] === undefined) continue;
    markers.push({ number: Number.parseInt(match[1], 10), firstLine: (match[2] ?? "").trim() });
  }
  return markers;
}

const sourceTitle = (markdown: string): string => {
  const line = markdown.split("\n").find((candidate) => candidate.startsWith("### "));
  return (line ?? "").slice(4).trim();
};

describe("pstack playbook parser", () => {
  it("parses every vendored playbook the sync script expects, with distinct ids", () => {
    expect(PLAYBOOKS).toHaveLength(EXPECTED_PLAYBOOK_COUNT);
    expect(new Set(PLAYBOOKS.map((playbook) => playbook.id)).size).toBe(PLAYBOOKS.length);
    for (const playbook of PLAYBOOKS) {
      // 标题由原文首行的 `### ` 独立取出，而不是相信解析器自己算的那一份。
      expect(playbook.title, playbook.id).toBe(sourceTitle(playbook.markdown));
      expect(playbook.id, playbook.id).toMatch(/^[a-z][a-z-]*$/u);
    }
  });

  it("keeps every step numbered like the source, without dropping or duplicating lines", () => {
    for (const playbook of PLAYBOOKS) {
      const markers = scanStepMarkers(playbook.markdown);
      expect(playbook.steps.length, playbook.id).toBe(markers.length);
      expect(
        playbook.steps.map((step) => step.number),
        playbook.id,
      ).toEqual(markers.map((marker) => marker.number));
      expect(
        playbook.steps.map((step) => (step.text.split("\n")[0] ?? "").trim()),
        playbook.id,
      ).toEqual(markers.map((marker) => marker.firstLine));

      // 标题行由上面的独立扫描负责；其余每个非空行都必须落进 intro 或某个步骤。
      const covered = [playbook.intro, ...playbook.steps.map((step) => step.text)];
      for (const line of playbook.markdown.split("\n")) {
        // 步骤标记行在解析结果里已经去掉了 "1. " 前缀。
        const trimmed = line.trim().replace(/^\d+\.\s+/u, "");
        if (trimmed.length === 0 || trimmed === `### ${playbook.title}`) continue;
        expect(
          covered.some((part) => part.includes(trimmed)),
          `${playbook.id}: ${trimmed}`,
        ).toBe(true);
      }
      // 一个步骤不能把下一个步骤的标题也吞进来。
      for (const step of playbook.steps) {
        for (const other of playbook.steps) {
          if (other.number === step.number) continue;
          expect(
            step.text.includes(`\n${other.number}. `),
            `${playbook.id} step ${step.number}`,
          ).toBe(false);
        }
      }
    }
  });

  it("keeps indented numbered lists inside the step that owns them", () => {
    const perf = PLAYBOOKS.find((playbook) => playbook.id === "perf-issue");
    expect(perf?.steps).toHaveLength(6);
    // 原文有 13 个数字开头的行，其中 7 个缩进列表项属于步骤正文，不是 playbook 步骤。
    const everyNumberedLine = (perf?.markdown ?? "")
      .split("\n")
      .filter((line) => /^\s*\d+\.\s/u.test(line));
    expect(everyNumberedLine).toHaveLength(13);
    expect(perf?.steps[1]?.text).toContain("   1. Don't do it.");
    expect(perf?.steps[1]?.text).toContain("   7. Do it cheaper.");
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
