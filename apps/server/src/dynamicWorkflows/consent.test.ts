// 职责：I33 属性测试：「始终」许可只命中（项目路径，名称，脚本摘要）完全相同的三元组。
// 边界：fast-check 不在依赖树里，沿用固定种子 LCG 生成脚本与单字节改动。
// 不变量：脚本任意一字节不同则摘要不同；三元组任一项变化都不命中；相同三元组稳定命中。
import { expect, it } from "vite-plus/test";

import { consentKeyOf, consentMatches, scriptDigest, type WorkflowConsent } from "./consent.ts";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const ALPHABET = 'abcxyz0123 \n{}()"中';

function randomScript(random: () => number): string {
  const length = 1 + Math.floor(random() * 40);
  let text = "";
  for (let index = 0; index < length; index += 1) {
    text += ALPHABET[Math.floor(random() * ALPHABET.length)] ?? "a";
  }
  return text;
}

function mutateOneByte(source: string, random: () => number): string {
  const position = Math.floor(random() * (source.length + 1));
  const replacement = ALPHABET[Math.floor(random() * ALPHABET.length)] ?? "a";
  return random() < 0.5
    ? `${source.slice(0, position)}${replacement}${source.slice(position)}`
    : `${source.slice(0, position)}${source.slice(position + 1)}`;
}

it("every one-byte change makes the remembered licence miss, for any script", () => {
  for (let seed = 1; seed <= 120; seed += 1) {
    const random = seededRandom(seed);
    const source = randomScript(random);
    const changed = mutateOneByte(source, random);
    if (changed === source) continue;
    const stored: WorkflowConsent = {
      projectPath: "/repo/a",
      workflowName: "triage-issues",
      scriptDigest: scriptDigest(source),
    };
    const candidate: WorkflowConsent = { ...stored, scriptDigest: scriptDigest(changed) };
    expect(stored.scriptDigest, `seed ${seed}`).not.toBe(candidate.scriptDigest);
    expect(consentMatches(stored, candidate), `seed ${seed}`).toBe(false);
    expect(consentKeyOf(stored), `seed ${seed}`).not.toBe(consentKeyOf(candidate));
  }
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
});

it("digests are stable and never collide for the generated corpus", () => {
  const seen = new Map<string, string>();
  for (let seed = 1; seed <= 60; seed += 1) {
    const source = randomScript(seededRandom(seed));
    const digest = scriptDigest(source);
    expect(scriptDigest(source)).toBe(digest);
    expect(seen.get(digest) ?? source).toBe(source);
    seen.set(digest, source);
  }
});
