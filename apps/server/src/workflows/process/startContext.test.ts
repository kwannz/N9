// 职责：守住流程启动载荷的服务端补齐：项目、模式上限、分支与项目脚本，以及测试脚本别名。
// 边界：纯函数测试，不查库、不启动引擎。
// 不变量：非流程、缺线程 id、缺线程壳时原样返回；脚本别名不重复。

import { describe, expect, it } from "vite-plus/test";

import { withProcessStartFields } from "./startContext.ts";

const input = (workflow = "process-bug-fix", threadId: unknown = "thread-1") => ({
  workflow,
  payload: { thread: { threadId } },
  idempotencyKey: "key-1",
});

const shell = {
  projectId: "project-1",
  runtimeMode: "approval-required" as const,
  branch: "fix/rate-limit",
};

const scripts = [
  { id: "script-a", command: "pnpm lint", icon: "lint" as const },
  { id: "script-test", command: "pnpm test", icon: "test" as const },
];

describe("process start context", () => {
  it("leaves other workflows and missing threads alone", () => {
    expect(withProcessStartFields(input("release"), shell, { scripts })).toEqual(input("release"));
    const withoutThreadId = { ...input("process-bug-fix"), payload: { thread: {} } };
    expect(withProcessStartFields(withoutThreadId, shell, { scripts })).toEqual(withoutThreadId);
    expect(withProcessStartFields(input(), null, { scripts })).toEqual(input());
  });

  it("adds the project, mode, branch and approved scripts", () => {
    const enriched = withProcessStartFields(input(), shell, { scripts });
    expect(enriched.payload).toEqual({
      thread: { threadId: "thread-1" },
      project: "project-1",
      runtimeMode: "approval-required",
      baseRef: "fix/rate-limit",
      approvedScripts: [
        { id: "script-a", command: "pnpm lint" },
        { id: "script-test", command: "pnpm test" },
        { id: "test", command: "pnpm test" },
      ],
    });
  });

  it("falls back to HEAD and does not duplicate a script already named test", () => {
    const enriched = withProcessStartFields(
      input(),
      { ...shell, branch: null },
      {
        scripts: [{ id: "test", command: "pnpm test", icon: "test" as const }],
      },
    );
    expect(enriched.payload).toMatchObject({
      baseRef: "HEAD",
      approvedScripts: [{ id: "test", command: "pnpm test" }],
    });
  });

  it("omits approved scripts when the project has none", () => {
    const enriched = withProcessStartFields(input(), shell, { scripts: [] });
    expect(enriched.payload).not.toHaveProperty("approvedScripts");
  });
});
