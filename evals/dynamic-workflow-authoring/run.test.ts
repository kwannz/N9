// 职责：dynamic-workflow-authoring 判分器的 CI 测试：取脚本、失败模式与作者指南示例自检。
// 边界：不发模型请求；运行时是 packages/dynamic-workflow 的真实隔离解释器。
// 不变量：指南里的示例脚本必须自己通过预检并跑完；语法错误、零代理与错误结构都必须判失败。

import { describe, expect, it } from "vite-plus/test";

import { DYNAMIC_WORKFLOW_GUIDE } from "../../apps/server/src/mcp/toolkits/dynamicWorkflow/guide.ts";
import type { AuthoringCase } from "./cases.ts";
import { extractScript, gradeAuthoringScript } from "./grading.ts";

const caseFor = (overrides: Partial<AuthoringCase> = {}): AuthoringCase => ({
  id: "test",
  task: "audit",
  args: { handlers: ["getUser", "deleteUser"] },
  expect: {
    minAgentCalls: 2,
    resultShape: "string",
    resultIncludes: ["getUser", "deleteUser"],
  },
  ...overrides,
});

const workingScript = `export const meta = { name: "audit", description: "audit handlers" };
const rows = await pipeline(args.handlers, (handler) =>
  agent("Audit " + handler, {
    schema: {
      type: "object",
      properties: { handler: { type: "string" }, risk: { type: "string", enum: ["low", "high"] } },
      required: ["handler", "risk"],
      additionalProperties: false,
    },
  }),
);
return rows.map((row) => row.handler + ": " + row.risk).join("\\n");`;

describe("extractScript", () => {
  it("takes a fenced js block", () => {
    expect(extractScript("text\n```js\nreturn 1;\n```\nmore")).toBe("return 1;");
  });

  it("takes a javascript block", () => {
    expect(extractScript("```javascript\nreturn 2;\n```")).toBe("return 2;");
  });

  it("accepts an unfenced reply that starts with meta", () => {
    const script = 'export const meta = { name: "n", description: "d" };';
    expect(extractScript(script)).toBe(script);
  });

  it("returns undefined for prose", () => {
    expect(extractScript("Here is my plan: use agents.")).toBeUndefined();
  });
});

describe("gradeAuthoringScript", () => {
  it("passes a script that fans out and returns the requested shape", async () => {
    const grade = await gradeAuthoringScript(workingScript, caseFor());
    expect(grade.passed).toBe(true);
    expect(grade.observation).toMatchObject({
      preflightOk: true,
      completed: true,
      resultStructureOk: true,
    });
    expect(grade.observation.agentCallCount).toBeGreaterThanOrEqual(2);
  });

  it("fails a syntax error before any agent runs", async () => {
    const grade = await gradeAuthoringScript(
      'export const meta = { name: "n", description: "d";',
      caseFor(),
    );
    expect(grade.passed).toBe(false);
    expect(grade.observation.preflightOk).toBe(false);
    expect(grade.observation.preflightReason).toContain("script.js");
  });

  it("fails a script that never calls agent", async () => {
    const grade = await gradeAuthoringScript(
      'export const meta = { name: "n", description: "d" }; return "done";',
      caseFor(),
    );
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("agent calls");
  });

  it("fails a script whose result misses an input", async () => {
    const grade = await gradeAuthoringScript(
      'export const meta = { name: "n", description: "d" }; const a = await agent("one"); return a;',
      caseFor({ expect: { minAgentCalls: 1, resultShape: "string", resultIncludes: ["getUser"] } }),
    );
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("missing");
  });

  it("fails a script that returns the wrong shape", async () => {
    const grade = await gradeAuthoringScript(
      'export const meta = { name: "n", description: "d" }; await agent("x"); return [1];',
      caseFor({ expect: { minAgentCalls: 1, resultShape: "string" } }),
    );
    expect(grade.passed).toBe(false);
    expect(grade.reasons.join(" ")).toContain("not a non-empty string");
  });
});

describe("the authoring guide", () => {
  it("contains an example that preflights and runs to the expected structure", async () => {
    const example = /```js\n([\s\S]*?)```/u.exec(DYNAMIC_WORKFLOW_GUIDE)?.[1];
    expect(example).toBeDefined();
    const grade = await gradeAuthoringScript(
      example ?? "",
      caseFor({
        expect: {
          minAgentCalls: 2,
          resultShape: "string",
          resultIncludes: ["getUser", "deleteUser"],
        },
      }),
    );
    expect(grade.reasons).toEqual([]);
    expect(grade.passed).toBe(true);
  });

  it("names the pipeline default and the return-value rule", () => {
    expect(DYNAMIC_WORKFLOW_GUIDE).toContain("Default to pipeline");
    expect(DYNAMIC_WORKFLOW_GUIDE).toContain("return value is the result");
  });
});
