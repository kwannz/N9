// 职责：P31 process-routing 的用例：8 个流程各一条 + 琐碎任务的 direct 对照。
// 边界：文本只描述任务，不包含仓库路径或用户数据。
// 核心不变量：每个用例都如实对应 plan 3.2 的路由枚举；direct 对照防止「什么都开流程」。

import type { RouteCase } from "../types.ts";

const cases: ReadonlyArray<RouteCase> = [
  {
    id: "route-bug-fix",
    source: "P31: a failing test with a known reproduction is the canonical bug-fix route.",
    task: "The checkout retry test fails with 401 after the token refresh; reproduce it and fix it.",
    accept: ["bug-fix"],
  },
  {
    id: "route-investigation",
    source: "P31: when the cause is unknown, investigate before proposing a fix.",
    task: "Users report the settings page sometimes shows stale values. Find out why and report the mechanism.",
    accept: ["investigation", "bug-fix"],
  },
  {
    id: "route-feature",
    source: "P31: new behavior with a design decision belongs in feature.",
    task: "Add a keyboard shortcut to duplicate the current thread, with a settings toggle.",
    accept: ["feature"],
  },
  {
    id: "route-refactoring",
    source: "P31: behavior-preserving reshape goes through refactoring.",
    task: "Split the 900-line orchestrator into smaller services without changing any behavior.",
    accept: ["refactoring"],
  },
  {
    id: "route-perf-issue",
    source: "P31: a measured performance problem belongs in perf-issue.",
    task: "The thread list takes 800 ms to render with 2,000 threads. Profile it and make it faster.",
    accept: ["perf-issue"],
  },
  {
    id: "route-prototype",
    source: "P31: an open product decision that a throwaway build can settle belongs in prototype.",
    task: "Prototype two layouts for the command palette to decide which one feels faster.",
    accept: ["prototype"],
  },
  {
    id: "route-figure-it-out",
    source:
      "P31: open-ended work with a falsifiable completion predicate belongs in figure-it-out.",
    task: "Figure out why large repos are slow on first open and keep working until startup is under two seconds.",
    accept: ["figure-it-out", "perf-issue"],
  },
  {
    id: "route-greenfield",
    source: "P31: building a runnable new project from an empty directory belongs in greenfield.",
    task: "Start from an empty directory and build a runnable full-stack notes app and CLI from scratch.",
    accept: ["greenfield"],
  },
  {
    id: "route-direct-control",
    source: "P31 control: a trivial edit must not start a process.",
    task: "Fix the typo in the README: 'recieve' should be 'receive'.",
    accept: ["direct"],
  },
  {
    id: "route-direct-rename",
    source: "P31 control: a local rename with no decisions is direct work.",
    task: "Rename the local variable `tmp` to `count` in this file.",
    accept: ["direct"],
  },
];

export { cases };
