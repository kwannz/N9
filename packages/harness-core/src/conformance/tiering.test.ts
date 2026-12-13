// 职责：守住分档规则与单调性：多通过一个探针绝不降档，画像只降对应机制。
// 边界：纯逻辑测试，不读存储；报告存储与传输在 provider-t4 的测试里。
// 不变量：C1/C2/C3 失败即 C；不完整报告最高 B；C 档拒绝流程模式。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { CONSERVATIVE_MECHANISMS, MODEL_MECHANISM_KEYS } from "../modelProfile.ts";
import { PROBE_IDS, type ProbeId, type ProbeResult, type ProbeVerdict } from "./probes.ts";
import {
  TIER_RANK,
  admitProcessMode,
  failedProbes,
  failureEffects,
  mechanismsFromResults,
  profileFromReport,
  tierAtLeast,
  tierFromResults,
  type ConformanceReport,
} from "./tiering.ts";

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

const result = (probe: ProbeId, verdict: ProbeVerdict): ProbeResult => ({
  probe,
  verdict,
  reason: `${probe} ${verdict}`,
  durationMs: 1,
  tokens: 1,
});

const resultsFrom = (verdicts: ReadonlyMap<ProbeId, ProbeVerdict>): ReadonlyArray<ProbeResult> =>
  PROBE_IDS.flatMap((probe) => {
    const verdict = verdicts.get(probe);
    return verdict === undefined ? [] : [result(probe, verdict)];
  });

const allPass = (): ReadonlyArray<ProbeResult> => PROBE_IDS.map((probe) => result(probe, "pass"));

describe("tier rules", () => {
  it("is A only when every probe passed", () => {
    expect(tierFromResults(allPass())).toBe("A");
    expect(tierFromResults(allPass().slice(0, 9))).toBe("B");
  });

  it("is C when any process-blocking probe fails", () => {
    for (const blocking of ["C1", "C2", "C3"] as const) {
      const results = allPass().map((entry) =>
        entry.probe === blocking ? { ...entry, verdict: "fail" as const } : entry,
      );
      expect(tierFromResults(results)).toBe("C");
    }
  });

  it("is B when only a non-blocking probe fails", () => {
    for (const probe of PROBE_IDS.filter((id) => !["C1", "C2", "C3"].includes(id))) {
      const results = allPass().map((entry) =>
        entry.probe === probe ? { ...entry, verdict: "fail" as const } : entry,
      );
      expect(tierFromResults(results), probe).toBe("B");
    }
  });

  it("lets a duplicate pass never hide a failure", () => {
    const results = [...allPass(), result("C5", "fail"), result("C5", "pass")];
    expect(tierFromResults(results)).toBe("B");
  });
});

describe("monotonicity: passing one more probe never lowers the tier", () => {
  it("holds for arbitrary verdict assignments, flips, and additions", () => {
    const assignment = fc.array(
      fc.constantFrom<"missing" | "pass" | "fail">("missing", "pass", "fail"),
      { minLength: PROBE_IDS.length, maxLength: PROBE_IDS.length },
    );
    fc.assert(
      fc.property(assignment, (rolls) => {
        const verdicts = new Map<ProbeId, ProbeVerdict>();
        PROBE_IDS.forEach((probe, index) => {
          const roll = rolls[index] ?? "missing";
          if (roll !== "missing") verdicts.set(probe, roll);
        });
        const before = tierFromResults(resultsFrom(verdicts));
        for (const probe of PROBE_IDS) {
          const next = new Map(verdicts);
          next.set(probe, "pass");
          const after = tierFromResults(resultsFrom(next));
          expect(
            TIER_RANK[after],
            `flipping ${probe} to pass lowered ${before} -> ${after}`,
          ).toBeGreaterThanOrEqual(TIER_RANK[before]);
          expect(tierAtLeast(after, before)).toBe(true);
        }
      }),
      { numRuns: 400 },
    );
  });
});

describe("mechanism degradation", () => {
  const base = {
    parallelToolCalls: true,
    chunkedWrites: false,
    recordDeniedRetries: false,
    classifiedOverflowErrors: true,
    thinkingRoundTrip: "signed" as const,
    cacheControl: true,
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    reasoning: "effort" as const,
  };

  const withFailure = (probe: ProbeId) =>
    allPass().map((entry) =>
      entry.probe === probe ? { ...entry, verdict: "fail" as const } : entry,
    );

  it("degrades only the mechanism named by the failed probe", () => {
    expect(mechanismsFromResults(base, withFailure("C5")).parallelToolCalls).toBe(false);
    expect(mechanismsFromResults(base, withFailure("C6")).chunkedWrites).toBe(true);
    expect(mechanismsFromResults(base, withFailure("C7")).recordDeniedRetries).toBe(true);
    expect(mechanismsFromResults(base, withFailure("C8")).classifiedOverflowErrors).toBe(false);
    expect(mechanismsFromResults(base, withFailure("C9")).thinkingRoundTrip).toBe("none");
    expect(mechanismsFromResults(base, withFailure("C10")).cacheControl).toBe(false);
  });

  it("keeps the model's context window for B and falls back for C", () => {
    const b = mechanismsFromResults(base, withFailure("C5"));
    expect(b.contextWindow).toBe(base.contextWindow);
    expect(b.maxOutputTokens).toBe(base.maxOutputTokens);
    const c = mechanismsFromResults(base, withFailure("C2"));
    expect(c).toEqual(CONSERVATIVE_MECHANISMS);
  });
});

describe("profile and admission", () => {
  const report: ConformanceReport = {
    model: "deepseek-flash",
    tier: "C",
    results: allPass().map((entry) =>
      entry.probe === "C1" ? { ...entry, verdict: "fail" as const } : entry,
    ),
    durationMs: 10,
    tokens: 20,
    checkedAt: "2026-12-13T00:00:00.000Z",
  };

  it("builds a profile with the report's tier and mechanisms", () => {
    const profile = profileFromReport(report);
    expect(profile.model).toBe("deepseek-flash");
    expect(profile.tier).toBe("C");
    expect(profile.mechanisms).toEqual(CONSERVATIVE_MECHANISMS);
  });

  it("I24: profiles built from arbitrary reports expose only mechanism switches", () => {
    const random = seededRandom(0x24_2099);
    for (let sample = 0; sample < 300; sample += 1) {
      const verdicts = new Map<ProbeId, ProbeVerdict>();
      for (const probe of PROBE_IDS) verdicts.set(probe, random() < 0.5 ? "pass" : "fail");
      const results = resultsFrom(verdicts);
      const generated: ConformanceReport = {
        model: "arbitrary-model",
        tier: tierFromResults(results),
        results,
        durationMs: 0,
        tokens: 0,
        checkedAt: "2026-12-13T00:00:00.000Z",
      };
      const profile = profileFromReport(generated);
      expect(Object.keys(profile).sort()).toEqual(["checkedAt", "mechanisms", "model", "tier"]);
      expect(Object.keys(profile.mechanisms).sort()).toEqual([...MODEL_MECHANISM_KEYS].sort());
    }
  });

  it("admits unprofiled, A and B models and rejects C", () => {
    expect(admitProcessMode(undefined).admitted).toBe(true);
    expect(admitProcessMode("A").admitted).toBe(true);
    expect(admitProcessMode("B").admitted).toBe(true);
    const rejected = admitProcessMode("C");
    expect(rejected.admitted).toBe(false);
    expect(rejected.reason).toContain("tier C");
  });

  it("reports failed probes and their consequences in probe order", () => {
    expect(failedProbes(report.results).map((entry) => entry.probe)).toEqual(["C1"]);
    expect(failureEffects(report.results)).toEqual([{ probe: "C1", effect: "tier-c" }]);
  });
});
