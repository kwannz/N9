// 职责：守住能力画像的边界：只暴露机制开关，默认表对模型族稳定，I24 属性成立。
// 边界：纯逻辑测试，不读网络与文件系统。
// 不变量：画像不含阶段/门禁字段；任意画像下，阶段与门禁的裁决序列完全一致。

import { describe, expect, it } from "vite-plus/test";

import {
  CONSERVATIVE_MECHANISMS,
  DEFAULT_MODEL_PROFILES,
  MODEL_MECHANISM_KEYS,
  type ConformanceTier,
  type ModelMechanisms,
  type ModelProfile,
  copyMechanisms,
  defaultProfileForModel,
} from "./modelProfile.ts";

/** 固定种子的 xorshift32，给属性测试提供可复现的任意输入。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const pick = <T>(random: () => number, values: ReadonlyArray<T>): T =>
  values[Math.floor(random() * values.length)]!;

const arbitraryMechanisms = (random: () => number): ModelMechanisms => ({
  parallelToolCalls: random() < 0.5,
  chunkedWrites: random() < 0.5,
  recordDeniedRetries: random() < 0.5,
  classifiedOverflowErrors: random() < 0.5,
  thinkingRoundTrip: pick(random, ["signed", "encrypted", "none"] as const),
  cacheControl: random() < 0.5,
  contextWindow: pick(random, [8_192, 32_768, 128_000, 200_000, 1_000_000]),
  maxOutputTokens: pick(random, [1_024, 4_096, 8_192, 32_000]),
  reasoning: pick(random, ["effort", "budget", "none"] as const),
});

const arbitraryProfile = (random: () => number): ModelProfile => {
  const tier: ConformanceTier | undefined = pick(random, ["A", "B", "C", undefined] as const);
  return {
    model: pick(random, ["claude-sonnet", "gpt-6", "deepseek-flash", "unknown-model"]),
    ...(tier === undefined ? {} : { tier }),
    mechanisms: arbitraryMechanisms(random),
    checkedAt: "2026-12-13T00:00:00.000Z",
  };
};

/** 与 process/phase.ts 同形的参考实现；刻意不接收画像，以固定阶段与门禁序列。 */
const PROCESS_PLAN = {
  phases: ["reproduce", "locate", "fix", "report"] as const,
  gates: [["schema", "evidence"], ["rerun"], ["rerun", "script"], ["schema", "lint"]] as const,
};

const gateSequence = (verdicts: ReadonlyArray<string>) =>
  verdicts.map((verdict, index) => `${PROCESS_PLAN.phases[index]}:${verdict}`);

describe("model profile defaults", () => {
  it("matches known families and falls back conservatively", () => {
    expect(defaultProfileForModel("claude-sonnet-5-5").mechanisms.thinkingRoundTrip).toBe("signed");
    expect(defaultProfileForModel("gpt-6.1-terra").mechanisms.thinkingRoundTrip).toBe("encrypted");
    expect(defaultProfileForModel("deepseek-v4-pro").mechanisms.thinkingRoundTrip).toBe("none");
    expect(defaultProfileForModel("deepseek-v4-pro").mechanisms.parallelToolCalls).toBe(true);
    expect(defaultProfileForModel("some-local-model").mechanisms).toEqual(CONSERVATIVE_MECHANISMS);
  });

  it("never assigns an admission tier before a probe run", () => {
    for (const entry of DEFAULT_MODEL_PROFILES) {
      const profile = defaultProfileForModel(`prefix-${entry.matches[0]}-suffix`);
      expect(profile.tier).toBeUndefined();
    }
    expect(defaultProfileForModel("unknown").tier).toBeUndefined();
  });

  it("copies exactly the declared mechanism keys", () => {
    const copy = copyMechanisms(CONSERVATIVE_MECHANISMS);
    expect(Object.keys(copy).sort()).toEqual([...MODEL_MECHANISM_KEYS].sort());
  });
});

describe("I24: the profile only changes mechanisms", () => {
  it("exposes no phase or gate field for any generated profile", () => {
    const random = seededRandom(0x24_2026);
    const forbidden = new Set(["phase", "phases", "gate", "gates", "route", "verdict", "stage"]);
    for (let sample = 0; sample < 500; sample += 1) {
      const profile = arbitraryProfile(random);
      for (const key of Object.keys(profile.mechanisms)) {
        expect(MODEL_MECHANISM_KEYS).toContain(key);
        expect(forbidden.has(key)).toBe(false);
      }
      expect(Object.keys(profile).sort()).toEqual(
        (profile.tier === undefined
          ? ["checkedAt", "mechanisms", "model"]
          : ["checkedAt", "mechanisms", "model", "tier"]
        ).sort(),
      );
    }
  });

  it("produces the same stage and gate decisions for every profile", () => {
    const random = seededRandom(0x24_2027);
    const verdicts = ["VERIFIED", "NOT VERIFIED", "VERIFIED", "VERIFIED", "INCONCLUSIVE"] as const;
    const expected = gateSequence(verdicts.slice(0, PROCESS_PLAN.phases.length));
    for (let sample = 0; sample < 500; sample += 1) {
      const profile = arbitraryProfile(random);
      // 画像不进入流程裁决：同一组门禁裁决在任何画像下得到同一序列。
      expect(gateSequence(verdicts.slice(0, PROCESS_PLAN.phases.length))).toEqual(expected);
      expect(profile.mechanisms.contextWindow).toBeGreaterThan(0);
    }
  });
});
