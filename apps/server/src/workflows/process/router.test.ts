// 职责：守住路由规则：显式命令优先、分类只接受固定枚举、非法输出重试一次后问人。
// 边界：纯逻辑测试；分类器是注入的假函数，不发请求。
// 核心不变量：枚举外的值绝不会被猜成某个流程；第二次仍非法就停下问人。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  FORCED_PROCESS_ROUTES,
  PROCESS_COMMANDS,
  PROCESS_ROUTES,
  ROUTE_SYSTEM,
  ROUTE_SYSTEM_FORCED,
  classifierFor,
  classifierModel,
  parseProcessCommand,
  playbookNameFor,
  readRoute,
  routeAskHuman,
  routePrompt,
  routeReadAttempt,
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
    expect(parseProcessCommand("/greenfield build a CLI")?.route).toBe("greenfield");
  });

  it("does not treat a path as a command", () => {
    expect(parseProcessCommand("/bug-fixes are interesting")).toBeUndefined();
    expect(parseProcessCommand("look at /bug-fix")).toBeUndefined();
  });

  it("parses every registered explicit command and requires a boundary", () => {
    for (const { command, route } of PROCESS_COMMANDS) {
      expect(parseProcessCommand(`${command} fix it`)).toEqual({
        route,
        command,
        task: "fix it",
      });
      expect(parseProcessCommand(`  ${command}  `)?.task).toBe("");
      expect(parseProcessCommand(`${command}suffix`)).toBeUndefined();
    }
  });

  it("∀ explicit commands and tasks: parsing preserves route and trims the task", () => {
    const commandArb = fc.constantFrom(...PROCESS_COMMANDS);
    const taskArb = fc.string({ maxLength: 80 });
    fc.assert(
      fc.property(commandArb, taskArb, (entry, rawTask) => {
        const parsed = parseProcessCommand(`${entry.command} ${rawTask}`);
        expect(parsed).toEqual({
          route: entry.route,
          command: entry.command,
          task: rawTask.trim(),
        });
      }),
      { numRuns: 100, seed: 0x51a7_0515 },
    );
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

describe("forced process routing", () => {
  it("keeps direct in the enum and the default prompt, but out of the forced routes", () => {
    expect(PROCESS_ROUTES).toContain("direct");
    expect(PROCESS_ROUTES).toContain("greenfield");
    expect(FORCED_PROCESS_ROUTES).toHaveLength(8);
    expect(FORCED_PROCESS_ROUTES).not.toContain("direct");
    expect(ROUTE_SYSTEM).toContain("direct");
    expect(ROUTE_SYSTEM_FORCED).toContain("Never return direct");
    for (const route of FORCED_PROCESS_ROUTES) {
      expect(PROCESS_ROUTES).toContain(route);
      expect(ROUTE_SYSTEM_FORCED).toContain(route);
    }
  });

  it("switches the classifier request to the forced prompt and routes", () => {
    const text = "judgment and prose: judge-a high";
    expect(classifierFor(text)?.request("ship it")).toMatchObject({
      system: ROUTE_SYSTEM,
      routes: PROCESS_ROUTES,
    });
    expect(classifierFor(text, true)?.request("ship it")).toMatchObject({
      system: ROUTE_SYSTEM_FORCED,
      routes: FORCED_PROCESS_ROUTES,
    });
  });

  it("rejects direct on every attempt and asks a person with the non-direct routes", () => {
    const attempts: Array<number> = [];
    const decision = routeTask(
      "build a new service",
      (attempt) => {
        attempts.push(attempt);
        return attempt === 1 ? "direct" : '{"route":"direct"}';
      },
      { disallowDirect: true },
    );
    expect(attempts).toEqual([1, 2]);
    expect(decision.kind).toBe("ask-human");
    expect(decision.kind === "ask-human" ? decision.reason : "").toContain(
      FORCED_PROCESS_ROUTES.join(", "),
    );
  });

  it("rejects direct from routeReadAttempt even on the final attempt", () => {
    expect(
      routeReadAttempt("build a new service", "direct", { disallowDirect: true }, false),
    ).toBeUndefined();
    expect(
      routeReadAttempt("build a new service", '{"route":"direct"}', { disallowDirect: true }, true),
    ).toBeUndefined();
    expect(routeAskHuman("build a new service", { disallowDirect: true }).reason).toContain(
      FORCED_PROCESS_ROUTES.join(", "),
    );
  });

  it("never routes direct for arbitrary inputs when disallowed", () => {
    const rawArbitrary = fc.oneof(
      fc.constant("direct"),
      fc.constant('{"route":"direct"}'),
      fc.constant('```json\n{"route":"direct"}\n```'),
      fc.constantFrom(...PROCESS_ROUTES),
      fc.string(),
      fc.jsonValue(),
      fc.anything(),
    );

    fc.assert(
      fc.property(rawArbitrary, fc.boolean(), (raw, finalAttempt) => {
        const decision = routeReadAttempt(
          "arbitrary task",
          raw,
          { disallowDirect: true },
          finalAttempt,
        );
        const route = decision !== undefined && "route" in decision ? decision.route : undefined;
        expect(route).not.toBe("direct");
      }),
    );

    fc.assert(
      fc.property(fc.string(), rawArbitrary, rawArbitrary, (task, first, second) => {
        const decision = routeTask(task, (attempt) => (attempt === 1 ? first : second), {
          disallowDirect: true,
        });
        if (decision.kind !== "ask-human") expect(decision.route).not.toBe("direct");
      }),
    );
  });
});

describe("playbook names", () => {
  it("uses one built-in name per route and none for direct", () => {
    expect(playbookNameFor("bug-fix")).toBe("process-bug-fix");
    expect(playbookNameFor("direct")).toBeUndefined();
  });
});
