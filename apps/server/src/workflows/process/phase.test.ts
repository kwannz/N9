// 职责：守住流程推进的纯逻辑：I12（不全 VERIFIED 不前进）、I13（纠正有界且终止于人工）、
// I24（画像不改阶段与门禁）、I14（换模型不改状态与证据）与暂停语义。
// 边界：不启动 workflow 引擎、不调用模型；随机序列由固定种子生成，失败可复现。
// 核心不变量：advance 对任意裁决序列都只做规则允许的那一步。

import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { handoffSummary, switchModelWithHandoff } from "./handoff.ts";
import {
  type EvidenceRef,
  type PhaseDefinition,
  RUNG_ORDER,
  advance,
  answerHuman,
  initialState,
  mechanismsFor,
  pause,
  phasesUnaffectedByProfile,
  recordEvidence,
  resume,
  switchModel,
} from "./phase.ts";

const returns = Schema.Struct({ summary: Schema.String }) as unknown as PhaseDefinition["returns"];

const phase = (
  id: string,
  gates: number,
  onExhausted: "escalate-model" | "ask-human" = "escalate-model",
): PhaseDefinition => ({
  id,
  brief: `Brief for ${id}.`,
  returns,
  gates: Array.from({ length: gates }, () => ({ kind: "schema" as const })),
  maxCorrections: 2,
  onExhausted,
});

/** 固定种子的线性同余发生器：同一 seed 永远给同一串随机值。 */
const rng = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
};

const verdictAt = (value: number) =>
  value < 0.34
    ? ("VERIFIED" as const)
    : value < 0.67
      ? ("NOT VERIFIED" as const)
      : ("INCONCLUSIVE" as const);

describe("advance (I12)", () => {
  it("advances only when every gate is VERIFIED", () => {
    const phases = [phase("a", 2), phase("b", 1)];
    const state = initialState("p", phases);
    expect(advance(state, ["VERIFIED", "NOT VERIFIED"]).outcome).toBe("retry");
    expect(advance(state, ["VERIFIED", "INCONCLUSIVE"]).outcome).toBe("retry");
    expect(advance(state, ["VERIFIED"]).outcome).toBe("retry");
    const advanced = advance(state, ["VERIFIED", "VERIFIED"]);
    expect(advanced.outcome).toBe("advance");
    expect(advanced.state.current).toBe(1);
    expect(advanced.state.corrections).toBe(0);
  });

  it("treats a missing verdict as a gap, never a pass", () => {
    const state = initialState("p", [phase("a", 2)]);
    expect(advance(state, ["VERIFIED"]).outcome).toBe("retry");
    expect(advance(state, ["VERIFIED", "garbage"]).outcome).toBe("retry");
  });

  it("completes after the last phase only when all gates pass", () => {
    const state = initialState("p", [phase("only", 1)]);
    const done = advance(state, ["VERIFIED"]);
    expect(done.outcome).toBe("complete");
    expect(done.state.status).toBe("complete");
  });
});

describe("corrections and escalation (I13)", () => {
  it("gives two corrections, then a stronger model, then a person", () => {
    let state = initialState("p", [phase("a", 1)]);
    const outcomes: Array<string> = [];
    for (let index = 0; index < 10; index += 1) {
      const result = advance(state, ["NOT VERIFIED"]);
      outcomes.push(`${result.outcome}:${result.state.corrections}:${result.state.rung}`);
      state = result.state;
    }
    expect(outcomes.slice(0, 6)).toEqual([
      "retry:1:primary",
      "retry:2:primary",
      "escalate:0:stronger",
      "retry:1:stronger",
      "retry:2:stronger",
      "ask-human:2:human",
    ]);
    expect(state.status).toBe("awaiting-human");
    expect(advance(state, ["VERIFIED"])).toEqual({ outcome: "unchanged", state });
  });

  it("goes straight to a person for onExhausted ask-human", () => {
    let state = initialState("p", [phase("a", 1, "ask-human")]);
    for (let index = 0; index < 3; index += 1) state = advance(state, ["NOT VERIFIED"]).state;
    expect(state.status).toBe("awaiting-human");
    expect(state.rung).toBe("primary");
  });

  it("a person can retry, which restarts the phase from the primary rung", () => {
    let state = initialState("p", [phase("a", 1)]);
    for (let index = 0; index < 6; index += 1) state = advance(state, ["NOT VERIFIED"]).state;
    expect(state.status).toBe("awaiting-human");
    const retried = answerHuman(state, true);
    expect(retried.status).toBe("running");
    expect(retried.corrections).toBe(0);
    expect(retried.rung).toBe("primary");
    expect(answerHuman(state, false).status).toBe("complete");
  });

  it("is bounded and terminating over random failure sequences", () => {
    const random = rng(0x5eed);
    for (let sample = 0; sample < 300; sample += 1) {
      const count = 1 + Math.floor(random() * 3);
      const phases = Array.from({ length: count }, (_, index) =>
        phase(`p${index}`, 1 + Math.floor(random() * 2)),
      );
      let state = initialState("random", phases);
      for (let step = 0; step < 40; step += 1) {
        const gates = state.gateCounts[state.current] ?? 0;
        const verdicts = Array.from({ length: gates }, () => verdictAt(random()));
        const before = state;
        const result = advance(state, verdicts);
        state = result.state;
        expect(state.corrections).toBeLessThanOrEqual(2);
        // 同一阶段内阶梯只上升；进入下一阶段时允许重置。
        if (state.current === before.current && state.status === "running") {
          expect(RUNG_ORDER.indexOf(state.rung)).toBeGreaterThanOrEqual(
            RUNG_ORDER.indexOf(before.rung),
          );
        }
        if (state.status === "awaiting-human") {
          expect(advance(state, verdicts)).toEqual({ outcome: "unchanged", state });
          break;
        }
        if (state.status === "complete") break;
      }
      expect(["awaiting-human", "complete"]).toContain(state.status);
    }
  });
});

describe("pause and resume", () => {
  it("a stop pauses and never advances by itself", () => {
    const state = pause(initialState("p", [phase("a", 1)]), "user stopped");
    expect(state.status).toBe("paused");
    expect(advance(state, ["VERIFIED"])).toEqual({ outcome: "unchanged", state });
    expect(resume(state).status).toBe("running");
    expect(advance(resume(state), ["VERIFIED"]).outcome).toBe("complete");
  });
});

describe("capability profiles (I24)", () => {
  it("changes mechanisms only, never phases or gates", () => {
    const phases = [phase("a", 2), phase("b", 1)];
    const slow = {
      parallelTools: false,
      thinking: "none" as const,
      cacheControl: false,
      contextWindow: 32_000,
    };
    const fast = {
      parallelTools: true,
      thinking: "signed" as const,
      cacheControl: true,
      contextWindow: 200_000,
    };
    expect(phasesUnaffectedByProfile(phases, slow)).toEqual(
      phasesUnaffectedByProfile(phases, fast),
    );
    expect(mechanismsFor(slow)).not.toEqual(mechanismsFor(fast));
  });
});

describe("model switch (I14)", () => {
  it("keeps the state and every evidence pointer", () => {
    const phases = [phase("a", 1), phase("b", 1)];
    const evidence: EvidenceRef = { kind: "line", ref: "src/a.ts:10" };
    let state = recordEvidence(initialState("p", phases), [evidence]);
    state = advance(state, ["NOT VERIFIED"]).state;
    const before = JSON.parse(JSON.stringify(state));
    expect(switchModel(state)).toEqual(state);
    const switched = switchModelWithHandoff(state, phases);
    expect(switched.state).toEqual(state);
    expect(JSON.parse(JSON.stringify(state))).toEqual(before);
    expect(switched.summary).toContain("Current phase: a");
    expect(switched.summary).toContain("src/a.ts:10");
    expect(switched.summary).toContain("Remaining phases: b");
    expect(handoffSummary(state, "brief")).toContain("Current phase instructions");
  });

  it("keeps the current instructions verbatim when the evidence is long", () => {
    const phases = [phase("a", 1), phase("b", 1)];
    let state = initialState("p", phases);
    state = recordEvidence(
      state,
      Array.from({ length: 400 }, (_, index) => ({
        kind: "line" as const,
        ref: `src/a-very-long-directory-name/file-${index}.ts:${index + 1}`,
      })),
    );
    const brief = "Follow these instructions exactly.\n".repeat(80);
    const summary = handoffSummary(state, brief, {
      task: "Fix the rate-limit bug.",
      lastSubmission: {
        summary: "Attempted a fix.",
        evidence: [{ kind: "line", ref: "src/a.ts:1" }],
      },
    });
    expect(summary).toContain(brief);
    expect(summary).toContain("User task: Fix the rate-limit bug.");
    expect(summary).toContain("Attempted a fix.");
    // 截断只发生在证据与记录部分。
    expect(summary).toContain("…");
    expect(summary.indexOf("Current phase instructions")).toBeGreaterThan(0);
  });
});
