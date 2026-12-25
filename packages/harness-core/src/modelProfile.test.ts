// 职责：守住能力画像的边界：只暴露机制开关，默认表对模型族稳定，I24 属性成立。
// 边界：纯逻辑测试，不读网络与文件系统。
// 不变量：任何模型名与机制输入下，画像只带机制开关；copyMechanisms 不增键、不改值。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  CONSERVATIVE_MECHANISMS,
  DEFAULT_MODEL_PROFILES,
  MODEL_MECHANISM_KEYS,
  copyMechanisms,
  defaultProfileForModel,
  type ModelMechanisms,
} from "./modelProfile.ts";

const THINKING_ROUND_TRIPS = ["signed", "encrypted", "none"] as const;
const REASONING_MAPPINGS = ["effort", "budget", "none"] as const;

const mechanismsArb: fc.Arbitrary<ModelMechanisms> = fc.record({
  parallelToolCalls: fc.boolean(),
  chunkedWrites: fc.boolean(),
  recordDeniedRetries: fc.boolean(),
  classifiedOverflowErrors: fc.boolean(),
  thinkingRoundTrip: fc.constantFrom(...THINKING_ROUND_TRIPS),
  cacheControl: fc.boolean(),
  contextWindow: fc.integer({ min: 1, max: 2_000_000 }),
  maxOutputTokens: fc.integer({ min: 1, max: 200_000 }),
  reasoning: fc.constantFrom(...REASONING_MAPPINGS),
});

const modelArb = fc.string({ maxLength: 40 });

const KNOWN_FAMILIES = ["claude", "anthropic", "gpt", "deepseek", "gemini"] as const;
const UNKNOWN_MODEL_FRAGMENTS = [...KNOWN_FAMILIES, "openai", "google", "o3", "o4"] as const;

const unknownModelArb = fc.string({ minLength: 1, maxLength: 24 }).filter((name) => {
  const lowered = name.toLowerCase();
  return UNKNOWN_MODEL_FRAGMENTS.every((fragment) => !lowered.includes(fragment));
});

/** 随机大小写与空白包装已知族名，用来验证匹配与输入格式无关。 */
const casedFamilyArb = fc
  .tuple(fc.constantFrom(...KNOWN_FAMILIES), fc.nat({ max: 3 }), fc.nat({ max: 4 }))
  .map(([family, spaces, seed]) => {
    const cased = [...family]
      .map((letter, index) => ((index + seed) % 2 === 0 ? letter : letter.toUpperCase()))
      .join("");
    return `${" ".repeat(spaces)}vendor-${cased}-suffix${" ".repeat(spaces)}`;
  });

const selectorsOf = (value: object): ReadonlyArray<string> => Object.keys(value).sort();

describe("model profile defaults", () => {
  it("matches known families and falls back conservatively", () => {
    expect(defaultProfileForModel("claude-sonnet-5-5").mechanisms.thinkingRoundTrip).toBe("signed");
    expect(defaultProfileForModel("gpt-6.1-terra").mechanisms.thinkingRoundTrip).toBe("encrypted");
    expect(defaultProfileForModel("deepseek-v4-pro").mechanisms.thinkingRoundTrip).toBe("none");
    expect(defaultProfileForModel("deepseek-v4-pro").mechanisms.parallelToolCalls).toBe(true);
    expect(defaultProfileForModel("some-local-model").mechanisms).toEqual(CONSERVATIVE_MECHANISMS);
  });

  it("widens only the exact deepseek-v4.1-flash id", () => {
    const generic = defaultProfileForModel("deepseek-v4-pro").mechanisms;
    expect(generic).toMatchObject({ contextWindow: 128_000, maxOutputTokens: 8_192 });
    expect(defaultProfileForModel(" DeepSeek-V4.1-Flash ").mechanisms).toEqual({
      ...generic,
      contextWindow: 1_048_576,
      maxOutputTokens: 32_768,
    });
    fc.assert(
      fc.property(fc.string({ maxLength: 12 }), fc.string({ maxLength: 12 }), (before, after) => {
        const model = `${before}deepseek-v4.1-flash${after}`;
        fc.pre(model.trim().toLowerCase() !== "deepseek-v4.1-flash");
        expect(defaultProfileForModel(model).mechanisms.contextWindow).toBeLessThan(1_048_576);
      }),
    );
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
    expect(selectorsOf(copy)).toEqual([...MODEL_MECHANISM_KEYS].sort());
  });

  it("matches a family the same way for any casing and padding", () => {
    fc.assert(
      fc.property(casedFamilyArb, (model) => {
        const mechanisms = defaultProfileForModel(model).mechanisms;
        const expected = DEFAULT_MODEL_PROFILES.find((entry) =>
          entry.matches.some((match) => model.toLowerCase().includes(match)),
        );
        expect(mechanisms).toEqual(expected?.mechanisms ?? CONSERVATIVE_MECHANISMS);
      }),
    );
  });

  it("falls back to the conservative mechanisms for every unknown model name", () => {
    fc.assert(
      fc.property(unknownModelArb, (model) => {
        expect(defaultProfileForModel(model).mechanisms).toEqual(CONSERVATIVE_MECHANISMS);
      }),
    );
  });
});

describe("I24: the profile only changes mechanisms", () => {
  const forbidden = ["phase", "phases", "gate", "gates", "route", "verdict", "stage"];

  it("copies exactly the declared mechanism values and drops everything else", () => {
    fc.assert(
      fc.property(mechanismsArb, fc.dictionary(fc.string(), fc.string()), (mechanisms, extra) => {
        const smuggled = { ...mechanisms, ...extra } as ModelMechanisms;
        const copy = copyMechanisms(smuggled);
        expect(selectorsOf(copy)).toEqual([...MODEL_MECHANISM_KEYS].sort());
        for (const key of MODEL_MECHANISM_KEYS) {
          expect(copy[key]).toEqual(mechanisms[key]);
          expect(forbidden).not.toContain(key);
        }
      }),
    );
  });

  it("builds profiles without a phase or gate field for every model name", () => {
    fc.assert(
      fc.property(modelArb, (model) => {
        const profile = defaultProfileForModel(model);
        expect(selectorsOf(profile)).toEqual(["mechanisms", "model"]);
        expect(selectorsOf(profile.mechanisms)).toEqual([...MODEL_MECHANISM_KEYS].sort());
        for (const key of selectorsOf(profile.mechanisms)) expect(forbidden).not.toContain(key);
        expect(profile.model).toBe(model.trim());
        expect(profile.tier).toBeUndefined();
        expect(profile.checkedAt).toBeUndefined();
      }),
    );
  });

  it("gives every profile usable mechanism bounds instead of stage switches", () => {
    fc.assert(
      fc.property(modelArb, mechanismsArb, (model, mechanisms) => {
        const profile = defaultProfileForModel(model);
        expect(profile.mechanisms.contextWindow).toBeGreaterThan(0);
        expect(profile.mechanisms.maxOutputTokens).toBeGreaterThan(0);
        expect(copyMechanisms(mechanisms).contextWindow).toBe(mechanisms.contextWindow);
        expect(copyMechanisms(mechanisms).maxOutputTokens).toBe(mechanisms.maxOutputTokens);
      }),
    );
  });

  it("is idempotent, so a profile cannot drift when it is copied again", () => {
    fc.assert(
      fc.property(modelArb, (model) => {
        const first = defaultProfileForModel(model).mechanisms;
        expect(copyMechanisms(first)).toEqual(first);
        expect(defaultProfileForModel(model).mechanisms).toEqual(first);
      }),
    );
  });
});
