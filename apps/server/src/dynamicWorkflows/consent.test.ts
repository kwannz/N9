// 职责：I33 属性测试：「始终」许可只命中（项目路径，名称，脚本摘要）完全相同的三元组。
// 边界：脚本、单字节改动与三元组由 fast-check 生成，运行次数有界；不读数据库。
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

  fc.assert(
    fc.property(anyConsent, anyConsent, (stored, candidate) => {
      const expected =
        stored.projectPath === candidate.projectPath &&
        stored.workflowName === candidate.workflowName &&
        stored.scriptDigest === candidate.scriptDigest;
      expect(consentMatches(stored, candidate)).toBe(expected);
    }),
    { numRuns: 200 },
  );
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
