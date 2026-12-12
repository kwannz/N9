// 职责：守住流程准入拦截：C 档模型在启动任何流程时被拒并说明原因。
// 边界：纯逻辑测试；分类器是注入的假函数，不发请求。
// 不变量：没有档位或 A/B 档不受影响；direct 不算流程，C 档仍可普通对话。

import { describe, expect, it } from "vite-plus/test";

import { admitProcessModel, routeTask } from "./router.ts";

describe("process admission", () => {
  it("admits models without a profile and A/B tiers", () => {
    expect(admitProcessModel(undefined)).toEqual({ admitted: true });
    expect(admitProcessModel("A")).toEqual({ admitted: true });
    expect(admitProcessModel("B")).toEqual({ admitted: true });
  });

  it("rejects tier C with a reason", () => {
    const decision = admitProcessModel("C");
    expect(decision.admitted).toBe(false);
    if (!decision.admitted) expect(decision.reason).toContain("tier C");
  });
});

describe("routing with admission", () => {
  it("rejects an explicit process command from a C-tier model without classifying", () => {
    let called = 0;
    const decision = routeTask(
      "/bug-fix the checkout loop",
      () => {
        called += 1;
        return "direct";
      },
      "C",
    );
    expect(decision).toEqual({
      kind: "rejected",
      route: "bug-fix",
      task: "the checkout loop",
      reason: expect.stringContaining("tier C"),
    });
    expect(called).toBe(0);
  });

  it("rejects a classified process route from a C-tier model", () => {
    const decision = routeTask("make the checkout faster", () => "perf-issue", "C");
    expect(decision.kind).toBe("rejected");
    if (decision.kind === "rejected") expect(decision.route).toBe("perf-issue");
  });

  it("lets a C-tier model route direct, which starts no process", () => {
    const decision = routeTask("rename this variable", () => "direct", "C");
    expect(decision).toEqual({
      kind: "classified",
      route: "direct",
      task: "rename this variable",
    });
  });

  it("keeps A/B routing unchanged", () => {
    expect(routeTask("/feature add a flag", () => "direct", "A")).toEqual({
      kind: "explicit",
      route: "feature",
      task: "add a flag",
    });
    expect(routeTask("fix the loop", () => "bug-fix", "B")).toEqual({
      kind: "classified",
      route: "bug-fix",
      task: "fix the loop",
    });
  });

  it("asks a person when classification stays invalid, regardless of tier", () => {
    const decision = routeTask("vague", () => "unknown", "C");
    expect(decision.kind).toBe("ask-human");
  });
});
