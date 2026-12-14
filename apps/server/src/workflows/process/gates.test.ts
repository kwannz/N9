// 职责：守住门禁判定：缺失证据、未核查、脚本未批、重跑不符预期都不得 VERIFIED；
// interrogate 只在跨厂商评审且零存活发现时通过；lint 只能引用已内联原则。
// 边界：纯逻辑测试，不执行命令、不读文件。
// 核心不变量：任何不确定状态返回 INCONCLUSIVE 而不是通过。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  NO_CROSS_VENDOR_DIVERSITY,
  evaluateGate,
  evaluateGates,
  needsVerification,
} from "./gates.ts";
import type { Gate, PhaseSubmission } from "./phase.ts";

const submission = (overrides: Partial<PhaseSubmission> = {}): PhaseSubmission => ({
  summary: "Done.",
  ...overrides,
});

describe("schema gate", () => {
  it("passes only with a decoded submission", () => {
    expect(evaluateGate({ kind: "schema" }, undefined, {}).verdict).toBe("NOT VERIFIED");
    expect(evaluateGate({ kind: "schema" }, submission(), {}).verdict).toBe("VERIFIED");
    expect(evaluateGate({ kind: "schema" }, submission(), { schemaValid: false }).verdict).toBe(
      "NOT VERIFIED",
    );
  });
});

describe("evidence gate", () => {
  const gate: Gate = { kind: "evidence", requires: ["line"] };

  it("needs the required kind and a checker", () => {
    expect(evaluateGate(gate, submission(), {}).verdict).toBe("NOT VERIFIED");
    const cited = submission({ evidence: [{ kind: "line", ref: "src/a.ts:9" }] });
    expect(evaluateGate(gate, cited, {}).verdict).toBe("INCONCLUSIVE");
    expect(
      evaluateGate(gate, cited, {
        evidence: [{ ref: "src/a.ts:9", exists: false }],
      }).verdict,
    ).toBe("NOT VERIFIED");
    expect(
      evaluateGate(gate, cited, {
        evidence: [{ ref: "src/a.ts:9", exists: true }],
      }).verdict,
    ).toBe("VERIFIED");
  });

  it("does not accept a citation the verifier never looked at", () => {
    const cited = submission({ evidence: [{ kind: "line", ref: "src/a.ts:9" }] });
    expect(evaluateGate(gate, cited, { evidence: [] }).verdict).toBe("INCONCLUSIVE");
  });
});

describe("script and rerun gates", () => {
  it("requires an approved, successful script", () => {
    const gate: Gate = { kind: "script", scriptId: "test" };
    expect(evaluateGate(gate, submission(), {}).verdict).toBe("INCONCLUSIVE");
    expect(
      evaluateGate(gate, submission(), {
        scripts: [{ scriptId: "test", exitCode: null }],
      }).verdict,
    ).toBe("INCONCLUSIVE");
    expect(
      evaluateGate(gate, submission(), {
        scripts: [{ scriptId: "test", exitCode: 1 }],
      }).verdict,
    ).toBe("NOT VERIFIED");
    expect(
      evaluateGate(gate, submission(), {
        scripts: [{ scriptId: "test", exitCode: 0 }],
      }).verdict,
    ).toBe("VERIFIED");
  });

  it("matches the rerun expectation against the real exit code", () => {
    const gate: Gate = { kind: "rerun", field: "reproduce", expect: "fails" };
    const cited = submission({
      commands: [{ name: "reproduce", command: "pnpm test", exitCode: 1 }],
    });
    expect(evaluateGate(gate, cited, {}).verdict).toBe("INCONCLUSIVE");
    expect(
      evaluateGate(gate, cited, {
        reruns: [{ command: "pnpm test", exitCode: 1 }],
      }).verdict,
    ).toBe("VERIFIED");
    expect(
      evaluateGate(gate, cited, {
        reruns: [{ command: "pnpm test", exitCode: 0 }],
      }).verdict,
    ).toBe("NOT VERIFIED");
    expect(
      evaluateGate({ ...gate, expect: "passes" }, cited, {
        reruns: [{ command: "pnpm test", exitCode: 1 }],
      }).verdict,
    ).toBe("NOT VERIFIED");
  });

  it("binds a later rerun to the command an earlier gate verified", () => {
    const gate: Gate = { kind: "rerun", field: "fix", expect: "passes", sameAs: "reproduce" };
    const fix = (command: string) =>
      submission({ commands: [{ name: "fix", command, exitCode: 0 }] });
    const checks = (command: string) => ({
      reruns: [{ command, exitCode: 0 }],
      sameCommands: { reproduce: "pnpm test" },
    });
    for (const different of ["pnpm test2", "pnpm lint", "", "pnpm test --watch"]) {
      expect(evaluateGate(gate, fix(different), checks(different)).verdict).toBe("NOT VERIFIED");
    }
    expect(evaluateGate(gate, fix("pnpm test"), checks("pnpm test")).verdict).toBe("VERIFIED");
    // 没有绑定命令时 fail-closed：不凭空通过，也不假装失败。
    expect(
      evaluateGate({ ...gate, sameAs: "missing" }, fix("pnpm lint"), {
        reruns: [{ command: "pnpm lint", exitCode: 0 }],
        sameCommands: { reproduce: "pnpm test" },
      }).verdict,
    ).toBe("INCONCLUSIVE");
  });

  it("reports a missing command rather than guessing", () => {
    const gate: Gate = { kind: "rerun", field: "probe", expect: "passes" };
    expect(evaluateGate(gate, submission(), { reruns: [] }).verdict).toBe("NOT VERIFIED");
  });

  it("∀ bound reruns: sameAs verifies only the exact recorded command and fails closed on a missing binding", () => {
    const scenario = fc.constantFrom(
      "unbound",
      "wrongCommand",
      "missingReruns",
      "wrongRerun",
      "verified",
      "failedRerun",
    );
    const sampleArb = fc.record({
      bound: fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/u),
      scenario,
    });
    fc.assert(
      fc.property(sampleArb, (sample) => {
        const candidate =
          sample.scenario === "wrongCommand" ? `${sample.bound}-other` : sample.bound;
        const checks =
          sample.scenario === "unbound"
            ? {}
            : sample.scenario === "missingReruns"
              ? { sameCommands: { reproduce: sample.bound } }
              : sample.scenario === "wrongRerun"
                ? {
                    sameCommands: { reproduce: sample.bound },
                    reruns: [{ command: `${sample.bound}-other`, exitCode: 0 }],
                  }
                : {
                    sameCommands: { reproduce: sample.bound },
                    reruns: [
                      {
                        command: sample.bound,
                        exitCode: sample.scenario === "failedRerun" ? 1 : 0,
                      },
                    ],
                  };
        const expected =
          sample.scenario === "unbound" ||
          sample.scenario === "missingReruns" ||
          sample.scenario === "wrongRerun"
            ? "INCONCLUSIVE"
            : sample.scenario === "verified"
              ? "VERIFIED"
              : "NOT VERIFIED";
        const gate: Gate = {
          kind: "rerun",
          field: "fix",
          expect: "passes",
          sameAs: "reproduce",
        };
        expect(
          evaluateGate(
            gate,
            submission({ commands: [{ name: "fix", command: candidate, exitCode: 0 }] }),
            checks,
          ).verdict,
        ).toBe(expected);
      }),
      { numRuns: 120, seed: 0x51a7_0508 },
    );
  });
});

describe("interrogate and human gates", () => {
  const interrogate: Gate = { kind: "interrogate", reviewers: 2 };

  it("does not pass without an interrogation report or a person", () => {
    expect(evaluateGate(interrogate, submission(), {}).verdict).toBe("INCONCLUSIVE");
    const judged = evaluateGates([interrogate], submission(), {
      human: { verified: true },
    })[0];
    expect(judged?.verdict).toBe("VERIFIED");
  });

  it("passes with enough reviewers and no surviving finding", () => {
    const clean = {
      reviewers: 2,
      vendors: ["anthropic", "deepseek"],
      findings: 0,
      verdict: "VERIFIED" as const,
    };
    expect(evaluateGate(interrogate, submission(), { interrogation: clean }).verdict).toBe(
      "VERIFIED",
    );
    expect(
      evaluateGate(interrogate, submission(), {
        interrogation: { ...clean, findings: 1, verdict: "NOT VERIFIED" },
      }).verdict,
    ).toBe("NOT VERIFIED");
    expect(
      evaluateGate(interrogate, submission(), {
        interrogation: { reviewers: 1, vendors: ["anthropic", "deepseek"], findings: 0 },
      }).verdict,
    ).toBe("INCONCLUSIVE");
  });

  it("never turns an INCONCLUSIVE round or a missing verdict into a pass", () => {
    const round = evaluateGate(interrogate, submission(), {
      interrogation: {
        reviewers: 2,
        vendors: ["anthropic", "deepseek"],
        findings: 0,
        verdict: "INCONCLUSIVE",
        note: "The verifier did not report, so the findings are unverified.",
      },
    });
    expect(round.verdict).toBe("INCONCLUSIVE");
    expect(round.detail).toContain("did not report");
    // 旧调用方漏传裁决时也按缺口处理，绝不能因为发现数为 0 就通过。
    expect(
      evaluateGate(interrogate, submission(), {
        interrogation: { reviewers: 2, vendors: ["anthropic", "deepseek"], findings: 0 },
      }).verdict,
    ).toBe("INCONCLUSIVE");
  });

  it("D17: judges a same-vendor review normally and annotates the missing diversity", () => {
    const same = evaluateGate(interrogate, submission(), {
      interrogation: {
        reviewers: 2,
        vendors: ["Anthropic", "anthropic"],
        findings: 0,
        verdict: "VERIFIED",
      },
    });
    expect(same.verdict).toBe("VERIFIED");
    expect(same.detail).toContain(NO_CROSS_VENDOR_DIVERSITY);
    expect(
      evaluateGate(interrogate, submission(), {
        interrogation: {
          reviewers: 2,
          vendors: ["anthropic"],
          findings: 1,
          verdict: "NOT VERIFIED",
        },
      }).detail,
    ).toContain(NO_CROSS_VENDOR_DIVERSITY);
  });

  it("asks a person for a human gate", () => {
    const gate: Gate = { kind: "human", ask: { title: "Keep it?" } };
    expect(evaluateGate(gate, submission(), {}).verdict).toBe("INCONCLUSIVE");
    expect(evaluateGate(gate, submission(), { human: { verified: true } }).verdict).toBe(
      "VERIFIED",
    );
    expect(evaluateGate(gate, submission(), { human: { verified: false } }).verdict).toBe(
      "NOT VERIFIED",
    );
  });
});

describe("lint gate", () => {
  it("checks required and forbidden text", () => {
    const gate: Gate = {
      kind: "lint",
      rules: [
        { kind: "requires", pattern: "root cause", problem: "missing root cause" },
        { kind: "forbids", pattern: "\\bTODO\\b", problem: "has TODO" },
      ],
    };
    expect(evaluateGate(gate, submission({ report: "root cause: a bad check" }), {}).verdict).toBe(
      "VERIFIED",
    );
    expect(evaluateGate(gate, submission({ report: "fixed it" }), {}).verdict).toBe("NOT VERIFIED");
    expect(evaluateGate(gate, submission({ report: "root cause: TODO" }), {}).verdict).toBe(
      "NOT VERIFIED",
    );
  });

  it("only allows principles the phase inlined", () => {
    const gate: Gate = {
      kind: "lint",
      rules: [
        {
          kind: "inlined-principles",
          inlined: ["principle-fix-root-causes"],
          problem: "unknown principle",
        },
      ],
    };
    expect(
      evaluateGate(gate, submission({ report: "See principle-fix-root-causes." }), {}).verdict,
    ).toBe("VERIFIED");
    expect(
      evaluateGate(gate, submission({ report: "See principle-attack-the-premise." }), {}).verdict,
    ).toBe("NOT VERIFIED");
  });
});

describe("verification routing", () => {
  it("only asks for a verifier when a gate needs external facts", () => {
    expect(needsVerification([{ kind: "schema" }])).toBe(false);
    expect(needsVerification([{ kind: "script", scriptId: "test" }])).toBe(true);
    expect(needsVerification([{ kind: "rerun", field: "probe", expect: "passes" }])).toBe(true);
    expect(needsVerification([{ kind: "evidence", requires: ["line"] }])).toBe(true);
  });
});
