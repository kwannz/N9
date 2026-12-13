// 职责：C11 判定与准入的单元测试：四项通过条件、缺席与失败都拒绝。
// 边界：只测纯函数；预检与替身运行的真实链路在 apps/server 与评测里。
// 不变量：任何一项观察不成立都不得准入工具。

import { describe, expect, it } from "vite-plus/test";

import {
  admitDynamicWorkflow,
  C11_PROBE_ID,
  C11_PROMPT,
  C11_TITLE,
  type C11Observation,
  evaluateC11,
} from "./dynamicWorkflow.ts";

const passing: C11Observation = {
  preflightOk: true,
  agentCallCount: 3,
  completed: true,
  resultStructureOk: true,
};

describe("C11 dynamic workflow probe", () => {
  it("has a non-empty prompt and a stable id", () => {
    expect(C11_PROBE_ID).toBe("C11");
    expect(C11_TITLE.length).toBeGreaterThan(0);
    expect(C11_PROMPT).toContain("authoring guide");
    expect(C11_PROMPT.trim().length).toBeGreaterThan(0);
  });

  it("passes only when the script preflights, calls an agent, completes, and returns the right shape", () => {
    expect(evaluateC11(passing).verdict).toBe("pass");
  });

  it.each([
    ["preflight", { ...passing, preflightOk: false, preflightReason: "Unexpected token" }],
    ["agent call", { ...passing, agentCallCount: 0 }],
    ["completion", { ...passing, completed: false }],
    ["structure", { ...passing, resultStructureOk: false }],
  ] as const)("fails when %s is missing", (_label: string, observation: C11Observation) => {
    expect(evaluateC11(observation).verdict).toBe("fail");
  });

  it("names the preflight reason in the failure", () => {
    const check = evaluateC11({
      ...passing,
      preflightOk: false,
      preflightReason: "script.js:1:1: syntax error",
    });
    expect(check.reason).toContain("syntax error");
  });

  it("admits only an explicit pass", () => {
    expect(admitDynamicWorkflow("pass").admitted).toBe(true);
    expect(admitDynamicWorkflow("fail").admitted).toBe(false);
    expect(admitDynamicWorkflow(undefined).admitted).toBe(false);
  });

  it("tells a model without a C11 record to run the admission test", () => {
    expect(admitDynamicWorkflow(undefined).reason).toContain("admission test");
  });
});
