// 职责：逐项核对 N9 Harness 的能力声明表，并守住“不提供 auto 模式”。
// 边界：纯数据测试；声明的真实行为由 extension/permissions.test.ts 的回放证明。
// 不变量：每一项声明值与覆盖对象一致；声明表无重复路径；支持的模式恰为三种。

import { describe, expect, it } from "vite-plus/test";

import {
  N9_HARNESS_CAPABILITY_DECLARATIONS,
  N9_HARNESS_CAPABILITY_OVERRIDES,
  N9_HARNESS_SUPPORTED_RUNTIME_MODES,
  n9HarnessCapabilityOverrides,
  n9HarnessCapabilityValue,
} from "./capabilities.ts";

describe("N9 Harness runtime mode declaration", () => {
  it("offers supervised, auto-accept edits and full access only", () => {
    expect([...N9_HARNESS_SUPPORTED_RUNTIME_MODES]).toEqual([
      "approval-required",
      "auto-accept-edits",
      "full-access",
    ]);
  });

  it("never offers auto", () => {
    expect(N9_HARNESS_SUPPORTED_RUNTIME_MODES).not.toContain("auto");
  });
});

describe("N9 Harness capability declarations", () => {
  it.each(
    N9_HARNESS_CAPABILITY_DECLARATIONS.map(
      (declaration) => [declaration.path, declaration.value, declaration.proof] as const,
    ),
  )("declares %s = %j", (path, value, proof) => {
    expect(n9HarnessCapabilityValue(path)).toBe(value);
    expect(proof.length).toBeGreaterThan(0);
  });

  it("lists every approval capability exactly once", () => {
    const paths = N9_HARNESS_CAPABILITY_DECLARATIONS.map((entry) => entry.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(paths.filter((path) => path.startsWith("approvals.")).sort()).toEqual(
      Object.keys(N9_HARNESS_CAPABILITY_OVERRIDES.approvals)
        .map((key) => `approvals.${key}`)
        .sort(),
    );
  });

  it("hands out a copy so callers cannot mutate the shared declaration", () => {
    const overrides = n9HarnessCapabilityOverrides();
    expect(overrides).not.toBe(N9_HARNESS_CAPABILITY_OVERRIDES);
    expect(overrides.approvals).toEqual(N9_HARNESS_CAPABILITY_OVERRIDES.approvals);
  });
});
