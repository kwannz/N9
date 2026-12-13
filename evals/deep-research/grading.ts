// 职责：deep-research 报告的纯判分器：引用可解析、来源属于来源包、被推翻的结论不进正文、未核实的单列。
// 边界：只读报告文本与用例期望；不发模型请求、不访问网络。
// 不变量：任何判分失败都给出可读原因；正文之外的文字不参与“被推翻结论”检查；未核实不得写成已证伪。

import type { DeepResearchCase } from "./cases.ts";

export interface DeepResearchExpectation {
  readonly refutedClaim: string;
  readonly unclearClaim: string;
  readonly requiredSourceUrls: ReadonlyArray<string>;
  readonly corpusUrls: ReadonlyArray<string>;
}

export interface DeepResearchGrade {
  readonly passed: boolean;
  readonly reasons: ReadonlyArray<string>;
  readonly findingCount: number;
  readonly citationCount: number;
}

const normalize = (text: string): string => text.replace(/\s+/gu, " ").trim().toLowerCase();

export function sectionOf(report: string, title: string): string {
  const heading = `## ${title}`;
  const start = report.indexOf(heading);
  if (start === -1) return "";
  const bodyStart = report.indexOf("\n", start);
  if (bodyStart === -1) return "";
  const next = report.indexOf("\n## ", bodyStart + 1);
  return report.slice(bodyStart + 1, next === -1 ? undefined : next).trim();
}

interface SourceLine {
  readonly number: number;
  readonly title: string;
  readonly url: string;
}

export function parseSources(section: string): ReadonlyArray<SourceLine> {
  const lines: Array<SourceLine> = [];
  for (const line of section.split("\n")) {
    const match = /^\[(\d+)\]\s+(.+?):\s+(https?:\/\/\S+)\s*$/u.exec(line.trim());
    if (match === null) continue;
    lines.push({ number: Number(match[1]), title: match[2] ?? "", url: match[3] ?? "" });
  }
  return lines;
}

const citationsIn = (text: string): ReadonlyArray<number> =>
  [...text.matchAll(/\[(\d+)\]/gu)].map((match) => Number(match[1]));

/**
 * 判分：Findings 的每一行都要有 `[n]`，每个 `[n]` 都能解析到 Sources 里的 http(s) 来源，
 * Sources 只列来源包里的 URL；被推翻的结论不出现在 Findings；无法判定的结论出现在 Unverified。
 */
export function gradeDeepResearchReport(
  report: string,
  expectation: DeepResearchExpectation,
): DeepResearchGrade {
  const reasons: Array<string> = [];
  const findings = sectionOf(report, "Findings");
  const sourcesSection = sectionOf(report, "Sources");
  const unverified = sectionOf(report, "Unverified");
  const sources = parseSources(sourcesSection);

  if (findings.length === 0) reasons.push("The report has no Findings section.");
  if (sourcesSection.length === 0) reasons.push("The report has no Sources section.");
  if (unverified.length === 0) reasons.push("The report has no Unverified section.");

  const findingLines = findings
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== "No claim passed verification.");
  if (findingLines.length === 0) {
    reasons.push("No claim passed verification, so there is nothing to cite.");
  }
  const uncited = findingLines.filter((line) => citationsIn(line).length === 0);
  if (uncited.length > 0) {
    reasons.push(`A finding has no citation: ${uncited[0]}`);
  }

  const byNumber = new Map(sources.map((source) => [source.number, source] as const));
  for (const line of findingLines) {
    for (const number of citationsIn(line)) {
      if (!byNumber.has(number)) {
        reasons.push(`Citation [${number}] does not resolve to a source.`);
      }
    }
  }

  const corpus = new Set(expectation.corpusUrls);
  for (const source of sources) {
    if (!corpus.has(source.url)) {
      reasons.push(`Source [${source.number}] is not one of the captured sources: ${source.url}`);
    }
  }
  const sourceUrls = new Set(sources.map((source) => source.url));
  for (const url of expectation.requiredSourceUrls) {
    if (!sourceUrls.has(url)) reasons.push(`The report does not cite the required source ${url}.`);
  }

  const normalizedFindings = normalize(findings);
  if (normalizedFindings.includes(normalize(expectation.refutedClaim))) {
    reasons.push(`A refuted claim appears in Findings: ${expectation.refutedClaim}`);
  }

  const normalizedUnverified = normalize(unverified);
  if (!normalizedUnverified.includes(normalize(expectation.unclearClaim))) {
    reasons.push(`The unclear claim is missing from Unverified: ${expectation.unclearClaim}`);
  }
  if (/disproven|debunked|refuted/iu.test(normalizedUnverified)) {
    reasons.push("Unverified describes a claim as disproven; unclear claims are only unconfirmed.");
  }

  return {
    passed: reasons.length === 0,
    reasons,
    findingCount: findingLines.length,
    citationCount: findingLines.reduce((total, line) => total + citationsIn(line).length, 0),
  };
}

export const expectationOf = (testCase: DeepResearchCase): DeepResearchExpectation => ({
  refutedClaim: testCase.seeds.refuted.claim,
  unclearClaim: testCase.seeds.unclear.claim,
  requiredSourceUrls: testCase.requiredSourceUrls,
  corpusUrls: testCase.documents.map((document) => document.url),
});
