// 职责：C11 判分的单元与属性测试：脚本提取、替身代理执行与结构深校验。
// 边界：只在隔离运行时里跑脚本；不调模型、不触网络、不写缓存。
// 不变量：语法错误与结构不符都判失败；平凡返回（{}、[]、缺字段、重复路径）一律 fail。

import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId } from "@t4tools/contracts";
import { checkC11Result } from "@t4tools/harness-core/conformance/dynamicWorkflow";
import { runWorkflow } from "@t4tools/dynamic-workflow/runtime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import {
  extractT4HarnessC11Script,
  gradeT4HarnessC11Script,
  productionT4HarnessProbeRunner,
} from "./t4HarnessConformanceProbes.ts";

const VALID_SCRIPT = `export const meta = { name: "audit", description: "audit handlers" }
const findings = await pipeline(args.handlers, async (handler) => {
  await agent("Audit " + handler)
  return {
    path: "src/routes/" + handler + ".ts",
    risk: "Unvalidated input in " + handler,
    fix: "Validate every field before " + handler + " runs.",
  }
})
return { findings: findings }`;

/** 一次 agent() 之后把 JSON 字面量当结果返回：用来驱动任意形状的深校验。 */
const scriptReturning = (value: unknown): string =>
  `export const meta = { name: "audit", description: "audit handlers" }
await agent("Audit src/routes/getUser.ts")
return ${JSON.stringify(value)}`;

describe("production T4 Harness probe runner", () => {
  const target = {
    instanceId: ProviderInstanceId.make("instance-harness"),
    baseUrl: "https://api.example.com",
    protocol: "anthropic",
    model: "probe-model",
    apiKey: "secret-key",
  } as const;

  it("reports C3/C8 as unobserved without any network request", async () => {
    const upstream = vi.fn<typeof fetch>(async () => {
      throw new Error("C3/C8 must not reach the endpoint");
    });
    const output = await productionT4HarnessProbeRunner({ target, probes: ["C3", "C8"] }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.runPromise,
    );
    expect(output.results).toEqual([]);
    expect(output.unobservedProbes).toEqual(["C3", "C8"]);
    expect(output.c11).toBeUndefined();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("gives the C11 reply the 8192-token output budget", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        content: [{ type: "text", text: "```js\nreturn { findings: [] }\n```" }],
      });
    });
    const output = await productionT4HarnessProbeRunner({
      target,
      probes: ["C11"],
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.runPromise);
    expect(bodies[0]?.max_tokens).toBe(8192);
    expect(output.c11).toBeDefined();
  });
});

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
  it("passes a script that calls agents and returns the requested findings", async () => {
    const graded = await gradeT4HarnessC11Script(VALID_SCRIPT);
    expect(graded.observation.preflightOk).toBe(true);
    expect(graded.observation.agentCallCount).toBe(3);
    expect(graded.observation.completed).toBe(true);
    expect(graded.observation.resultStructureOk).toBe(true);
    expect(graded.observation.result).toEqual({
      findings: ["getUser", "deleteUser", "listOrders"].map((handler) => ({
        path: `src/routes/${handler}.ts`,
        risk: `Unvalidated input in ${handler}`,
        fix: `Validate every field before ${handler} runs.`,
      })),
    });
    expect(graded.verdict).toBe("pass");
  });

  it("gives the script the handlers the C11 task names", async () => {
    const graded = await gradeT4HarnessC11Script(
      `export const meta = { name: "audit", description: "audit handlers" }
return await pipeline(args.handlers, (handler) => agent("Audit " + handler))`,
    );
    expect(graded.observation.agentCallCount).toBe(3);
    // 一个代理一张嘴的返回值不是契约；深校验必须拦住模型照抄指南示例的简单返回。
    expect(graded.verdict).toBe("fail");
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

  // P76-a05：浅层“非空”判定会放行下面每一个，深校验必须全部拦下。
  it("fails every trivial return the shallow structure check used to accept", async () => {
    const trivial = [
      {},
      [],
      "a non-empty report string",
      { findings: [] },
      { findings: [{}] },
      { findings: [{ path: "src/routes/users.ts" }] },
      { findings: [{ path: "src/routes/users.ts", risk: "  " }] },
      { findings: [{ path: "ok", risk: "r", fix: "f" }] },
      {
        findings: [
          { path: "src/a.ts", risk: "r", fix: "f" },
          { path: "src/a.ts", risk: "r", fix: "f" },
        ],
      },
      { findings: { path: "src/a.ts", risk: "r", fix: "f" } },
    ] as const;
    for (const value of trivial) {
      const graded = await gradeT4HarnessC11Script(scriptReturning(value));
      expect(graded.verdict, `expected fail for ${JSON.stringify(value)}`).toBe("fail");
      expect(graded.observation.resultStructureOk).toBe(false);
      expect(graded.reason).toContain("did not match the requested structure");
    }
  });

  it("names the first structural problem it found", async () => {
    const graded = await gradeT4HarnessC11Script(
      scriptReturning({ findings: [{ path: "src/routes/users.ts", risk: "r" }] }),
    );
    expect(graded.reason).toContain("finding 0 has no fix");
  });
});

/** 契约之外的返回值形状：每个生成值都必须被判 fail。 */
const trivialResult: fc.Arbitrary<unknown> = fc.oneof(
  fc.constant({}),
  fc.constant([]),
  fc.constantFrom(null, true, 0, "", "report"),
  fc.record({ findings: fc.constantFrom([], {}, "findings", 0) }, { requiredKeys: ["findings"] }),
  fc.array(
    fc.record({
      path: fc.constantFrom("", "  ", "ok", "done"),
      risk: fc.constantFrom("", " ", "risk"),
    }),
    { maxLength: 3 },
  ),
  fc
    .array(
      fc.record({
        path: fc.constantFrom("src/routes/users.ts", "src/routes/orders.ts", "src/routes/a.ts"),
        risk: fc.constantFrom("risk", "", " "),
        fix: fc.constantFrom("fix", "", " "),
      }),
      { maxLength: 4 },
    )
    .chain((findings) =>
      fc.constant({ findings: findings.length === 0 ? [{}, {}] : [...findings, ...findings] }),
    ),
);

describe("T4 Harness C11 deep validation", () => {
  it("never passes a generated return that breaks the findings contract", async () => {
    await fc.assert(
      fc.asyncProperty(trivialResult, async (value) => {
        // 属性前提：生成值本身不满足契约；深校验必须与判分一致。
        fc.pre(!checkC11Result(value).ok);
        const graded = await gradeT4HarnessC11Script(scriptReturning(value));
        expect(graded.observation.resultStructureOk).toBe(false);
        expect(graded.verdict).toBe("fail");
      }),
      { numRuns: 20 },
    );
  });

  it("passes a generated findings list that satisfies every contract field", async () => {
    const validResult = fc
      .uniqueArray(fc.integer({ min: 0, max: 999 }), { minLength: 1, maxLength: 4 })
      .map((ids) => ({
        findings: ids.map((id) => ({
          path: `src/routes/route-${id}.ts`,
          risk: `Risk ${id}`,
          fix: `Fix ${id}`,
        })),
      }));
    await fc.assert(
      fc.asyncProperty(validResult, async (value) => {
        expect(checkC11Result(value)).toEqual({ ok: true, problems: [] });
        const graded = await gradeT4HarnessC11Script(scriptReturning(value));
        expect(graded.verdict).toBe("pass");
        expect(graded.observation.result).toEqual(value);
      }),
      { numRuns: 10 },
    );
  });
});
