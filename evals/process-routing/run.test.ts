// 职责：在 CI 里测 process-routing 的纯评分器与用例形状；不发任何模型请求。
// 边界：只读用例数据与 grader；不导入模型客户端。
// 核心不变量：枚举外的值永远失败；direct 对照存在且可接受集合非空。
// oxlint-disable effecttsgo/node-builtin-import -- 评测脚本在 evals/ 内直接读 cases 目录。

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  FORCED_PROCESS_ROUTES,
  PROCESS_ROUTES,
  ROUTE_SYSTEM_FORCED,
} from "../../apps/server/src/workflows/process/router.ts";
import { gradeRoute } from "./grade.ts";
import type { RouteCase } from "./types.ts";

const loadCases = async (): Promise<ReadonlyArray<RouteCase>> => {
  const directory = NodePath.join(import.meta.dirname, "cases");
  const files = NodeFS.readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && file !== "types.ts",
  );
  const modules = await Promise.all(
    files.map(
      async (file) =>
        (await import(NodeURL.pathToFileURL(NodePath.join(directory, file)).href)) as {
          readonly cases: ReadonlyArray<RouteCase>;
        },
    ),
  );
  return modules.flatMap((module) => module.cases);
};

describe("route grader", () => {
  it("passes an accepted route and fails everything else", () => {
    expect(gradeRoute("bug-fix", { accept: ["bug-fix"] }, PROCESS_ROUTES)).toEqual([]);
    expect(gradeRoute("feature", { accept: ["bug-fix"] }, PROCESS_ROUTES)).toHaveLength(1);
    expect(gradeRoute(undefined, { accept: ["bug-fix"] }, PROCESS_ROUTES)).toHaveLength(1);
    expect(gradeRoute("fix-it", { accept: ["bug-fix"] }, PROCESS_ROUTES)).toEqual([
      '"fix-it" is outside the routing enum.',
    ]);
  });

  it("keeps direct out of the forced process routes", () => {
    expect(FORCED_PROCESS_ROUTES).toEqual([
      "investigation",
      "bug-fix",
      "feature",
      "refactoring",
      "perf-issue",
      "prototype",
      "figure-it-out",
      "greenfield",
    ]);
    expect(FORCED_PROCESS_ROUTES).not.toContain("direct");
    expect(gradeRoute("direct", { accept: ["greenfield"] }, FORCED_PROCESS_ROUTES)).toEqual([
      '"direct" is outside the routing enum.',
    ]);
    expect(ROUTE_SYSTEM_FORCED).toContain(FORCED_PROCESS_ROUTES.join(", "));
    expect(ROUTE_SYSTEM_FORCED).not.toContain(PROCESS_ROUTES.join(", "));
  });
});

describe("case shape", () => {
  it("has unique ids and only enum routes", async () => {
    const cases = await loadCases();
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((entry) => entry.id)).size).toBe(cases.length);
    for (const entry of cases) {
      expect(entry.source.length, entry.id).toBeGreaterThan(0);
      expect(entry.task.length, entry.id).toBeGreaterThan(0);
      expect(entry.accept.length, entry.id).toBeGreaterThan(0);
      for (const route of entry.accept) {
        expect(PROCESS_ROUTES, entry.id).toContain(route);
      }
    }
  });

  it("keeps a direct control for trivial work and covers greenfield", async () => {
    const cases = await loadCases();
    expect(cases.some((entry) => entry.accept.includes("direct"))).toBe(true);
    expect(cases.some((entry) => entry.accept.includes("greenfield"))).toBe(true);
  });
});
