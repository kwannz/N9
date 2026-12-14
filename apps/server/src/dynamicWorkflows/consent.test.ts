// 职责：I33 属性测试：「始终」许可只命中（项目路径，名称，脚本摘要）完全相同的三元组。
// 边界：脚本、单字节改动与三元组由 fast-check 生成，均衡生成器同时覆盖匹配与非匹配分支。
// 不变量：脚本任意一字节不同则摘要不同；三元组任一项变化都不命中；相同三元组稳定命中。
import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";

import { consentKeyOf, consentMatches, scriptDigest, type WorkflowConsent } from "./consent.ts";

const ALPHABET = [
  "a",
  "b",
  "c",
  "x",
  "y",
  "z",
  "0",
  "1",
  "2",
  "3",
  " ",
  "\n",
  "{",
  "}",
  "(",
  ")",
  '"',
  "中",
] as const;

const anyScript = fc.string({ unit: fc.constantFrom(...ALPHABET), maxLength: 40 });
const anyConsent = fc.record({
  projectPath: fc.string({ maxLength: 40 }),
  workflowName: fc.string({ maxLength: 40 }),
  scriptDigest: anyScript.map(scriptDigest),
});

const MUTATIONS = ["insert", "delete"] as const;
const anyMutation = fc.record({
  kind: fc.constantFrom(...MUTATIONS),
  position: fc.nat(),
  replacement: fc.constantFrom(...ALPHABET),
});

/** 一次插入或删除一个字符；删除空串不算改动，由属性里的前置条件排除。 */
function mutateOneByte(
  source: string,
  mutation: {
    readonly kind: (typeof MUTATIONS)[number];
    readonly position: number;
    readonly replacement: string;
  },
): string {
  const position = mutation.position % (source.length + 1);
  return mutation.kind === "insert"
    ? `${source.slice(0, position)}${mutation.replacement}${source.slice(position)}`
    : `${source.slice(0, position)}${source.slice(position + 1)}`;
}

it("every one-byte change makes the remembered licence miss, for any script", () => {
  fc.assert(
    fc.property(anyScript, anyMutation, (source, mutation) => {
      const changed = mutateOneByte(source, mutation);
      fc.pre(changed !== source);
      const stored: WorkflowConsent = {
        projectPath: "/repo/a",
        workflowName: "triage-issues",
        scriptDigest: scriptDigest(source),
      };
      const candidate: WorkflowConsent = { ...stored, scriptDigest: scriptDigest(changed) };
      expect(stored.scriptDigest).not.toBe(candidate.scriptDigest);
      expect(consentMatches(stored, candidate)).toBe(false);
      expect(consentKeyOf(stored)).not.toBe(consentKeyOf(candidate));
    }),
    { numRuns: 150 },
  );
});

const nonEmptySuffix = fc.string({
  unit: fc.constantFrom(...ALPHABET),
  minLength: 1,
  maxLength: 6,
});

const flipDigest = (digest: string): string => {
  const last = digest.at(-1) ?? "0";
  return `${digest.slice(0, -1)}${last === "0" ? "1" : "0"}`;
};

const matchingPair = anyConsent.map((stored) => ({ stored, candidate: { ...stored } }));
const mismatchingPair = fc.oneof(
  fc.tuple(anyConsent, nonEmptySuffix).map(([stored, suffix]) => ({
    stored,
    candidate: { ...stored, projectPath: `${stored.projectPath}${suffix}` },
  })),
  fc.tuple(anyConsent, nonEmptySuffix).map(([stored, suffix]) => ({
    stored,
    candidate: { ...stored, workflowName: `${stored.workflowName}${suffix}` },
  })),
  anyConsent.map((stored) => ({
    stored,
    candidate: { ...stored, scriptDigest: flipDigest(stored.scriptDigest) },
  })),
);
const consentPair = fc.oneof(
  { weight: 1, arbitrary: matchingPair },
  { weight: 1, arbitrary: mismatchingPair },
);

it("matches only when all three parts agree", () => {
  const base: WorkflowConsent = {
    projectPath: "/repo/a",
    workflowName: "triage-issues",
    scriptDigest: scriptDigest("return 1"),
  };
  expect(consentMatches(base, { ...base })).toBe(true);
  expect(consentMatches(base, { ...base, projectPath: "/repo/b" })).toBe(false);
  expect(consentMatches(base, { ...base, workflowName: "other" })).toBe(false);
  expect(consentMatches(base, { ...base, scriptDigest: scriptDigest("return 2") })).toBe(false);

  let trueHits = 0;
  let falseHits = 0;
  const details = fc.check(
    fc.property(consentPair, ({ stored, candidate }) => {
      const expected =
        stored.projectPath === candidate.projectPath &&
        stored.workflowName === candidate.workflowName &&
        stored.scriptDigest === candidate.scriptDigest;
      const actual = consentMatches(stored, candidate);
      expect(actual).toBe(expected);
      expect(consentKeyOf(stored) === consentKeyOf(candidate)).toBe(expected);
      if (actual) trueHits += 1;
      else falseHits += 1;
    }),
    { numRuns: 200 },
  );
  const total = details.numRuns + details.numSkips;
  const skipRate = total === 0 ? 1 : details.numSkips / total;
  expect(details.failed, details.failed ? String(details.errorInstance) : undefined).toBe(false);
  expect(details.numSkips).toBe(0);
  expect(skipRate).toBeLessThan(0.2);
  expect(trueHits / total).toBeGreaterThanOrEqual(0.1);
  expect(falseHits / total).toBeGreaterThanOrEqual(0.1);
});

it("digests are stable and never collide for the generated corpus", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(anyScript, {
        minLength: 2,
        maxLength: 60,
        selector: (source) => source,
      }),
      (sources) => {
        const digests = sources.map(scriptDigest);
        expect(new Set(digests).size).toBe(digests.length);
        for (const source of sources) expect(scriptDigest(source)).toBe(scriptDigest(source));
      },
    ),
    { numRuns: 60 },
  );
});

it("∀ colon-bearing tuples: consentKeyOf separates fields with no concatenation collisions", () => {
  fc.assert(
    fc.property(
      fc.string({ maxLength: 20 }),
      fc.string({ maxLength: 20 }),
      fc.string({ maxLength: 20 }),
      fc.string({ maxLength: 20 }),
      (left, middle, right, digest) => {
        const first: WorkflowConsent = {
          projectPath: `${left}:${middle}`,
          workflowName: right,
          scriptDigest: digest,
        };
        const second: WorkflowConsent = {
          projectPath: left,
          workflowName: `${middle}:${right}`,
          scriptDigest: digest,
        };
        expect(first.projectPath).not.toBe(second.projectPath);
        expect(consentMatches(first, second)).toBe(false);
        expect(consentKeyOf(first)).not.toBe(consentKeyOf(second));
      },
    ),
    { numRuns: 250 },
  );
});
