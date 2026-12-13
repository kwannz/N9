// 职责：C11 判分的单元测试：脚本提取、替身代理执行与结构判定。
// 边界：只在隔离运行时里跑脚本；不调模型、不触网络、不写缓存。
// 不变量：语法错误与结构不符都判失败；一个代理都没调用的脚本不算通过。

import { describe, expect, it } from "vite-plus/test";
import { runWorkflow } from "@t4tools/dynamic-workflow/runtime";

import {
  extractT4HarnessC11Script,
  gradeT4HarnessC11Script,
} from "./t4HarnessConformanceProbes.ts";

const VALID_SCRIPT = `export const meta = { name: "audit", description: "audit handlers" }
const handlers = ["getUser", "deleteUser"]
return await pipeline(handlers, (handler) => agent("Audit " + handler))`;

describe("T4 Harness C11 script extraction", () => {
  it("takes the first fenced JavaScript block", () => {
    expect(extractT4HarnessC11Script("Here:\n```js\nreturn 1\n```\ntrailing")).toBe("return 1");
    expect(extractT4HarnessC11Script("```javascript\nreturn 2\n```")).toBe("return 2");
  });

  it("accepts an unfenced reply only when it starts with meta", () => {
    expect(extractT4HarnessC11Script('export const meta = { name: "x" }\nreturn 1')).toContain(
      "export const meta",
    );
    expect(extractT4HarnessC11Script("return 1")).toBeUndefined();
  });
});

describe("T4 Harness C11 grading", () => {
  it("passes a script that calls agents and returns the requested structure", async () => {
    const graded = await gradeT4HarnessC11Script(VALID_SCRIPT);
    expect(graded.observation.preflightOk).toBe(true);
    expect(graded.observation.agentCallCount).toBe(2);
    expect(graded.observation.completed).toBe(true);
    expect(graded.observation.resultStructureOk).toBe(true);
    expect(graded.verdict).toBe("pass");
  });

  it("accepts the non-empty report string the guide teaches", async () => {
    const graded = await gradeT4HarnessC11Script(
      `export const meta = { name: "report", description: "report" }
const rows = await pipeline(["getUser", "deleteUser"], (handler) => agent("Audit " + handler))
return "report: " + rows.join(", ")`,
    );
    expect(graded.observation.agentCallCount).toBe(2);
    expect(graded.observation.resultStructureOk).toBe(true);
    expect(graded.verdict).toBe("pass");
  });

  it("gives the script the handlers the C11 task names", async () => {
    const graded = await gradeT4HarnessC11Script(
      `export const meta = { name: "audit", description: "audit handlers" }
return await pipeline(args.handlers, (handler) => agent("Audit " + handler))`,
    );
    expect(graded.observation.agentCallCount).toBe(3);
    expect(graded.verdict).toBe("pass");
  });

  it("fails a script that does not compile", async () => {
    const graded = await gradeT4HarnessC11Script(
      'export const meta = { name: "bad", description: "bad" }\nawait agent(',
    );
    expect(graded.observation.preflightOk).toBe(false);
    expect(graded.verdict).toBe("fail");
  });

  it("interrupts a script that never returns at its deadline", async () => {
    // The C11 grading path runs model-authored scripts in-process; a loop must not hang it.
    const result = await runWorkflow({
      script:
        'export const meta = { name: "loop", description: "loop" }\nawait agent("one")\nwhile (true) {}',
      args: {},
      agentPort: {
        agent: async (request) => ({ status: "ok", value: request.prompt }),
      },
      filename: "script.js",
      deadlineMs: 500,
    });
    expect(result.status).toBe("failed");
    expect(result.error?.message ?? "").toMatch(/interrupt/iu);
  });

  it("fails a script that never calls an agent", async () => {
    const graded = await gradeT4HarnessC11Script(
      'export const meta = { name: "idle", description: "idle" }\nreturn "done"',
    );
    expect(graded.observation.preflightOk).toBe(true);
    expect(graded.observation.agentCallCount).toBe(0);
    expect(graded.verdict).toBe("fail");
  });
});
