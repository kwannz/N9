// 职责：守住路由规则：显式命令优先、分类只接受固定枚举、非法输出重试一次后问人。
// 边界：纯逻辑测试；分类器是注入的假函数，不发请求。
// 核心不变量：枚举外的值绝不会被猜成某个流程；第二次仍非法就停下问人。

import { describe, expect, it } from "vite-plus/test";

import {
  PROCESS_ROUTES,
  ROUTE_SYSTEM,
  classifierFor,
  classifierModel,
  parseProcessCommand,
  playbookNameFor,
  readRoute,
  routePrompt,
  routeTask,
} from "./router.ts";

describe("classification prompt", () => {
  it("lists the fixed enum and carries the task", () => {
    expect(ROUTE_SYSTEM).toContain("direct");
    for (const route of PROCESS_ROUTES) expect(ROUTE_SYSTEM).toContain(route);
    expect(routePrompt("fix the login loop")).toContain("fix the login loop");
  });
});

describe("explicit commands", () => {
  it("maps every command and keeps the task text", () => {
    expect(parseProcessCommand("/bug-fix the login loop")).toEqual({
      route: "bug-fix",
      command: "/bug-fix",
      task: "the login loop",
    });
    expect(parseProcessCommand("/refactor\nsplit the parser")?.route).toBe("refactoring");
    expect(parseProcessCommand("/investigate")?.task).toBe("");
  });

  it("does not treat a path as a command", () => {
    expect(parseProcessCommand("/bug-fixes are interesting")).toBeUndefined();
    expect(parseProcessCommand("look at /bug-fix")).toBeUndefined();
  });

  it("wins over classification", () => {
    let called = 0;
    const decision = routeTask("/perf find the p99", () => {
      called += 1;
      return "direct";
    });
    expect(decision).toEqual({ kind: "explicit", route: "perf-issue", task: "find the p99" });
    expect(called).toBe(0);
  });
});

describe("classification", () => {
  it("accepts only the fixed enum", () => {
    for (const route of PROCESS_ROUTES) expect(readRoute(route)).toBe(route);
    expect(readRoute('  "bug-fix". ')).toBe("bug-fix");
    expect(readRoute('{"route":"feature"}')).toBe("feature");
    expect(readRoute("```json\nrefactoring\n```")).toBe("refactoring");
    expect(readRoute("fix-it")).toBeUndefined();
    expect(readRoute("directly")).toBeUndefined();
    expect(readRoute(42)).toBeUndefined();
  });

  it("retries once and then asks a person", () => {
    const attempts: Array<number> = [];
    const decision = routeTask("do something vague", (attempt) => {
      attempts.push(attempt);
      return attempt === 1 ? "maybe feature?" : '{"route":"someday"}';
    });
    expect(attempts).toEqual([1, 2]);
    expect(decision.kind).toBe("ask-human");
  });

  it("takes a valid second attempt", () => {
    const decision = routeTask("make the checkout faster", (attempt) =>
      attempt === 1 ? "unknown" : "perf-issue",
    );
    expect(decision).toEqual({
      kind: "classified",
      route: "perf-issue",
      task: "make the checkout faster",
    });
  });

  it("treats a classified direct as a valid route", () => {
    expect(routeTask("rename this local variable", () => "direct").kind).toBe("classified");
  });

  it("routes via the judgment role and falls back, never via the work model", () => {
    const text = ["bug-fix: work-model", "judgment and prose: judge-a high"].join("\n");
    expect(classifierModel(text)).toBe("judge-a");
    expect(classifierFor(text)?.model).toBe("judge-a");
    expect(classifierModel("")).toBeUndefined();
  });
});

describe("playbook names", () => {
  it("uses one built-in name per route and none for direct", () => {
    expect(playbookNameFor("bug-fix")).toBe("process-bug-fix");
    expect(playbookNameFor("direct")).toBeUndefined();
  });
});
