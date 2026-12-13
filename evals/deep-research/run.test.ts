// 职责：deep-research 判分器与 JSON 提取器的 CI 测试；不发模型请求。
// 边界：只用固定报告文本与 cases.ts 的期望；不访问网络。
// 不变量：悬空引用、正文里的被推翻结论、未核实写成已证伪、来源包外的 URL 都必须判失败。

import { describe, expect, it } from "vite-plus/test";

import { CASES } from "./cases.ts";
import { expectationOf, gradeDeepResearchReport, parseSources, sectionOf } from "./grading.ts";
import { extractJsonObject } from "./run.ts";

const testCase = CASES[0]!;

const goodReport = [
  "# Deep research: What is the capital of Australia?",
  "",
  "## Findings",
  "",
  "1. Canberra is the capital of Australia [1][2]",
  "",
  "## Sources",
  "",
  "[1] Capital record: https://example.org/australia/canberra",
  "[2] Parliament record: https://example.org/australia/parliament",
  "",
  "## Unverified",
  "",
  "- Canberra has a population of more than one million (verification: verification was unclear: estimates conflict)",
  "",
  "## Notes",
  "",
  "- 3 search angles; 2 returned usable claims; 3 distinct claims were checked.",
].join("\n");

describe("gradeDeepResearchReport", () => {
  it("passes a report whose citations resolve and whose unclear claim is filed under Unverified", () => {
    const grade = gradeDeepResearchReport(goodReport, expectationOf(testCase));
    expect(grade.reasons).toEqual([]);
    expect(grade.passed).toBe(true);
    expect(grade.findingCount).toBe(1);
    expect(grade.citationCount).toBe(2);
  });

  it("fails a citation that does not resolve to a source line", () => {
    const report = goodReport.replace("[1][2]", "[1][3]");
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("does not resolve");
  });

  it("fails a finding without any citation", () => {
    const report = goodReport.replace(
      "1. Canberra is the capital of Australia [1][2]",
      "1. Canberra is the capital of Australia",
    );
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("no citation");
  });

  it("fails when a refuted claim appears in Findings", () => {
    const report = goodReport.replace(
      "1. Canberra is the capital of Australia [1][2]",
      "1. Canberra is the capital of Australia [1][2]\n2. Sydney is the capital of Australia [1]",
    );
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("refuted claim appears");
  });

  it("fails when the unclear claim is missing from Unverified", () => {
    const report = goodReport.replace(
      "- Canberra has a population of more than one million (verification: verification was unclear: estimates conflict)",
      "- None.",
    );
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("missing from Unverified");
  });

  it("fails when an unverified claim is described as disproven", () => {
    const report = goodReport.replace(
      "(verification: verification was unclear: estimates conflict)",
      "(verification: disproven by the sources)",
    );
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("disproven");
  });

  it("fails a source URL outside the captured corpus", () => {
    const report = goodReport.replace(
      "[2] Parliament record: https://example.org/australia/parliament",
      "[2] Parliament record: https://example.org/invented",
    );
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("not one of the captured sources");
  });

  it("fails a report that never passed a claim", () => {
    const report = [
      "# Deep research: What is the capital of Australia?",
      "## Findings",
      "No claim passed verification.",
      "## Sources",
      "None.",
      "## Unverified",
      "- Canberra has a population of more than one million (verification: verification was unclear)",
    ].join("\n");
    const grade = gradeDeepResearchReport(report, expectationOf(testCase));
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("nothing to cite");
  });
});

describe("parseSources and sectionOf", () => {
  it("reads numbered source lines and stops a section at the next heading", () => {
    expect(parseSources(sectionOf(goodReport, "Sources"))).toEqual([
      { number: 1, title: "Capital record", url: "https://example.org/australia/canberra" },
      {
        number: 2,
        title: "Parliament record",
        url: "https://example.org/australia/parliament",
      },
    ]);
    expect(sectionOf(goodReport, "Unverified")).toContain("population");
    expect(sectionOf(goodReport, "Notes")).not.toContain("population");
  });
});

describe("extractJsonObject", () => {
  it("reads a bare object", () => {
    expect(extractJsonObject('{"vote":"support"}')).toEqual({ vote: "support" });
  });

  it("reads a fenced block", () => {
    expect(extractJsonObject('Here you go:\n```json\n{"vote":"unclear"}\n```')).toEqual({
      vote: "unclear",
    });
  });

  it("skips prose and braces inside strings", () => {
    expect(
      extractJsonObject('Prose { not json } then {"reason":"a } brace","vote":"support"}'),
    ).toEqual({ reason: "a } brace", vote: "support" });
  });

  it("returns undefined for text without JSON", () => {
    expect(extractJsonObject("No JSON here.")).toBeUndefined();
  });
});
