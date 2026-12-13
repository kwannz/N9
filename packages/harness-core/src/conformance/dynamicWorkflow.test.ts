// 职责：C11 判定与准入的单元测试：args 契约、四项通过条件、平凡返回必 fail、缺席与失败都拒绝。
// 边界：只测纯函数；预检与替身运行的真实链路在 apps/server 与评测里。
// 不变量：结构深校验不通过就绝不准入，调用方给的浅层布尔值不能放行平凡返回。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  admitDynamicWorkflow,
  C11_ARGS,
  C11_PROBE_ID,
  C11_PROMPT,
  C11_RESULT_CONTRACT,
  C11_TITLE,
  checkC11Result,
  type C11Observation,
  evaluateC11,
} from "./dynamicWorkflow.ts";

const passing: C11Observation = {
  preflightOk: true,
  agentCallCount: 3,
  completed: true,
  resultStructureOk: true,
};

const findings = [
  { path: "src/routes/users.ts", risk: "no auth check", fix: "require the session" },
  { path: "src/routes/orders.ts", risk: "unbounded page size", fix: "clamp the limit" },
] as const;

describe("C11 dynamic workflow probe", () => {
  it("has a non-empty prompt and a stable id", () => {
    expect(C11_PROBE_ID).toBe("C11");
    expect(C11_TITLE.length).toBeGreaterThan(0);
    expect(C11_PROMPT).toContain("authoring guide");
    expect(C11_PROMPT.trim().length).toBeGreaterThan(0);
  });

  it("states the args and result contract in the prompt the model reads", () => {
    expect(C11_PROMPT).toContain("args.handlers");
    expect(C11_PROMPT).toContain(C11_RESULT_CONTRACT);
    expect(C11_ARGS.handlers.length).toBeGreaterThan(0);
    expect(new Set(C11_ARGS.handlers).size).toBe(C11_ARGS.handlers.length);
    expect(C11_RESULT_CONTRACT).toContain("findings");
  });

  it("passes only when the script preflights, calls an agent, completes, and returns the right shape", () => {
    expect(evaluateC11(passing).verdict).toBe("pass");
    expect(evaluateC11({ ...passing, result: { findings } }).verdict).toBe("pass");
  });

  it.each([
    ["preflight", { ...passing, preflightOk: false, preflightReason: "Unexpected token" }],
    ["agent call", { ...passing, agentCallCount: 0 }],
    ["completion", { ...passing, completed: false }],
    ["structure", { ...passing, resultStructureOk: false }],
  ] as const)("fails when %s is missing", (_label: string, observation: C11Observation) => {
    expect(evaluateC11(observation).verdict).toBe("fail");
  });

  it("fails a trivial return even when the caller's shallow check said the shape was fine", () => {
    const trivial: ReadonlyArray<unknown> = [
      {},
      [],
      "",
      null,
      { findings: [] },
      { findings: [{}] },
      { findings: [{ path: "src/routes/users.ts" }] },
      { findings: [{ path: "src/routes/users.ts", risk: "   ", fix: "require the session" }] },
      { findings: [{ path: "done", risk: "low", fix: "fix it" }] },
      { ok: true },
    ];
    for (const result of trivial) {
      const check = evaluateC11({ ...passing, result });
      expect(check.verdict, JSON.stringify(result)).toBe("fail");
      expect(check.reason).toContain("structure");
    }
  });

  it("fails a result that repeats a handler path", () => {
    const repeated = { findings: [findings[0], findings[0]] };
    expect(checkC11Result(repeated).ok).toBe(false);
    expect(checkC11Result(repeated).problems).toContain("finding 1 repeats src/routes/users.ts");
    expect(evaluateC11({ ...passing, result: repeated }).verdict).toBe("fail");
  });

  it("accepts exactly the well-formed finding lists", () => {
    const routePath = fc.stringMatching(/^src\/routes\/[a-z]{1,8}\.ts$/u);
    const text = fc.stringMatching(/^[a-z0-9][a-z0-9 ]{0,23}$/u);
    const finding = fc.record({ path: routePath, risk: text, fix: text });

    fc.assert(
      fc.property(
        fc.uniqueArray(finding, { selector: (entry) => entry.path, minLength: 1, maxLength: 4 }),
        (entries) => {
          const check = checkC11Result({ findings: entries });
          expect(check.ok, check.problems.join("; ")).toBe(true);
          expect(evaluateC11({ ...passing, result: { findings: entries } }).verdict).toBe("pass");
        },
      ),
    );
  });

  it("rejects any finding whose path, risk or fix is missing or blank", () => {
    const routePath = fc.stringMatching(/^src\/routes\/[a-z]{1,8}\.ts$/u);
    const text = fc.stringMatching(/^[a-z0-9][a-z0-9 ]{0,23}$/u);
    const broken = fc.oneof(
      fc.record({ path: fc.constantFrom("", "   ", "done"), risk: text, fix: text }),
      fc.record({ path: routePath, risk: fc.constantFrom("", "  ", "\n"), fix: text }),
      fc.record({ path: routePath, risk: text, fix: fc.constantFrom("", " ", "\t") }),
      fc.constant({ path: "src/routes/users.ts", risk: "low" }),
      fc.constant({ risk: "low", fix: "require the session" }),
    );

    fc.assert(
      fc.property(broken, (finding) => {
        const check = checkC11Result({ findings: [finding] });
        expect(check.ok).toBe(false);
        expect(check.problems.length).toBeGreaterThan(0);
        expect(evaluateC11({ ...passing, result: { findings: [finding] } }).verdict).toBe("fail");
      }),
    );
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
