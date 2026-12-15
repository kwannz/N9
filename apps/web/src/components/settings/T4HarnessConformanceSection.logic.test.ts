import { describe, expect, it } from "vite-plus/test";
import type { T4HarnessConformanceRunResult } from "@n9tools/contracts";

import {
  conformanceActionView,
  conformanceProbeCount,
  probesForConformanceAction,
  reconcileConformanceModel,
  showsT4HarnessConformance,
  summarizeConformanceResult,
  t4HarnessConformanceModels,
} from "./T4HarnessConformanceSection.logic";

const result: T4HarnessConformanceRunResult = {
  instanceId: "instance-harness" as T4HarnessConformanceRunResult["instanceId"],
  model: "deepseek-flash",
  endpoint: "openai-chat https://api.deepseek.com deepseek-flash",
  tier: "C",
  results: [
    {
      probe: "C1",
      verdict: "fail",
      reason: "No tool call.",
      durationMs: 10,
      tokens: 20,
    },
  ],
  failedProbes: [{ probe: "C1", reason: "No tool call." }],
  c11: {
    verdict: "fail",
    reason: "Preflight rejected.",
    durationMs: 5,
    tokens: 7,
    checkedAt: "now",
  },
  durationMs: 15,
  tokens: 27,
  probeCount: 11,
  estimatedTokens: 9000,
  checkedAt: "now",
};

describe("N9 Harness admission models", () => {
  it("lists configured models in order without duplicates", () => {
    const config = {
      customModels: ["deepseek-flash", { slug: "deepseek-pro" }, "deepseek-flash"],
    };
    expect(t4HarnessConformanceModels(config)).toEqual(["deepseek-flash", "deepseek-pro"]);
    expect(t4HarnessConformanceModels(null)).toEqual([]);
  });

  it("keeps a selected model that still exists and otherwise falls back", () => {
    expect(reconcileConformanceModel(["a", "b"], "b")).toBe("b");
    expect(reconcileConformanceModel(["a", "b"], "gone")).toBe("a");
    expect(reconcileConformanceModel([], "gone")).toBe("");
  });

  it("runs the tier probes for the main action and only C11 for the smaller one", () => {
    expect(probesForConformanceAction("all")).toEqual([
      "C1",
      "C2",
      "C3",
      "C4",
      "C5",
      "C6",
      "C7",
      "C8",
      "C9",
      "C10",
    ]);
    expect(probesForConformanceAction("c11")).toEqual(["C11"]);
    expect(conformanceProbeCount("all")).toBe(10);
    expect(conformanceProbeCount("c11")).toBe(1);
  });
});

describe("N9 Harness admission action state", () => {
  it("disables both entries without permission, without a model, or while running", () => {
    expect(
      conformanceActionView({ running: false, canRun: false, model: "m", probeCount: 11 })
        .primaryDisabled,
    ).toBe(true);
    expect(
      conformanceActionView({ running: false, canRun: true, model: "  ", probeCount: 11 })
        .primaryDisabled,
    ).toBe(true);
    const running = conformanceActionView({
      running: true,
      canRun: true,
      model: "m",
      probeCount: 11,
    });
    expect(running.primaryDisabled).toBe(true);
    expect(running.c11Disabled).toBe(true);
    expect(running.running).toEqual({ probeCount: 11 });
  });

  it("enables both entries for a runnable selection", () => {
    const view = conformanceActionView({
      running: false,
      canRun: true,
      model: "deepseek-flash",
      probeCount: 1,
    });
    expect(view.primaryDisabled).toBe(false);
    expect(view.c11Disabled).toBe(false);
    expect(view.running).toBeNull();
  });
});

describe("N9 Harness admission result summary", () => {
  it("keeps the tier, failed probes and both spend numbers", () => {
    expect(summarizeConformanceResult(result)).toEqual({
      tier: "C",
      failedProbes: [{ probe: "C1", reason: "No tool call." }],
      c11: { verdict: "fail", reason: "Preflight rejected." },
      probeCount: 11,
      estimatedTokens: 9000,
      tokens: 27,
      durationMs: 15,
    });
  });

  it("shows no tier for a C11-only result", () => {
    expect(summarizeConformanceResult({ ...result, tier: null, results: [] }).tier).toBeNull();
  });

  it("only shows the section for N9 Harness instances", () => {
    expect(showsT4HarnessConformance({ driver: "t4" as never })).toBe(true);
    expect(showsT4HarnessConformance({ driver: "pi" as never })).toBe(false);
  });
});
