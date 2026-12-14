// 职责：3.7「脚本接口对齐表」每一行至少一条用例。
// 边界：行为表（审批卡、进度视图等）由 P72/P73 覆盖，不在本包断言。
// 不变量：对齐行断言行为相同；有差异行断言登记的那个差异本身。
import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";
import type { JsonValue } from "../hooks.ts";
import { preflight, PreflightError } from "../preflight.ts";
import { runWorkflow } from "../runtime.ts";
import { echoPort, parityScript, runParity } from "./harness.ts";

it("meta | 首条语句、纯字面量、name/description 必填", () => {
  expect(preflight(parityScript("return 1")).meta).toEqual({
    name: "parity",
    description: "parity case",
  });
  try {
    preflight(`const x = 1;\n${parityScript("return 1")}`);
    throw new Error("expected a meta rejection");
  } catch (error) {
    expect((error as PreflightError).code).toBe("meta");
  }
  try {
    preflight(`const NAME = "x"; export const meta = { name: NAME, description: "d" }`);
    throw new Error("expected a literal rejection");
  } catch (error) {
    expect((error as PreflightError).code).toBe("meta");
  }
});

it("脚本语言 | 纯 JS、顶层 await；不接受 TS", async () => {
  const result = await runParity(`const value = await Promise.resolve(1)\nreturn value`, {
    agentPort: echoPort().port,
  });
  expect(result.value).toBe(1);
  const ts = await runWorkflow({
    script: parityScript("const value: number = 1;\nreturn value"),
    agentPort: echoPort().port,
  });
  expect(ts.status).toBe("failed");
  expect(ts.error?.message).toMatch(/parity\.js|script\.js/);
});

it("agent(prompt, opts) | 无 schema 返回文本，有 schema 返回对象，跳过返回 null", async () => {
  const calls: string[] = [];
  const result = await runParity(
    `const text = await agent("text")
const structured = await agent("structured", { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } })
const skipped = await agent("skipped")
return { text, structured, skipped }`,
    {
      agentPort: {
        async agent(request) {
          calls.push(request.prompt);
          if (request.prompt === "structured") return { status: "ok", value: { ok: true } };
          if (request.prompt === "skipped") return { status: "null", reason: "skipped" };
          return { status: "ok", value: "plain text" };
        },
      },
    },
  );
  expect(result.value).toEqual({ text: "plain text", structured: { ok: true }, skipped: null });
  expect(calls).toEqual(["text", "structured", "skipped"]);
});

it("opts.label、opts.phase | 原样送达代理端口", async () => {
  let options: Record<string, unknown> | undefined;
  const result = await runParity(`return await agent("p", { label: "L", phase: "Scan" })`, {
    agentPort: {
      async agent(request) {
        options = request.options as Record<string, unknown>;
        return { status: "ok", value: "ok" };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(options?.label).toBe("L");
  expect(options?.phase).toBe("Scan");
});

it("opts.schema | 自相矛盾在代理启动前报错；合法 schema 返回校验过的对象", async () => {
  const calls = echoPort();
  const contradiction = await runParity(
    `return await agent("x", { schema: { type: "object", properties: {}, required: ["missing"], additionalProperties: false } })`,
    { agentPort: calls.port },
  );
  expect(contradiction.status).toBe("failed");
  expect(contradiction.error?.message).toMatch(/contradictory/);
  expect(calls.calls).toEqual([]);

  const valid = await runParity(
    `return await agent("x", { schema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } } })`,
    {
      agentPort: {
        async agent() {
          return { status: "ok", value: { ok: true } };
        },
      },
    },
  );
  expect(valid.value).toEqual({ ok: true });
});

it("opts.model | 有差异：档位名原样转发；解析与回退由端口完成，运行时不做静默映射", async () => {
  let model: unknown;
  const result = await runParity(`return await agent("p", { model: "opus-tier" })`, {
    agentPort: {
      async agent(request) {
        model = request.options.model;
        return { status: "ok", value: "ran" };
      },
    },
  });
  expect(result.value).toBe("ran");
  expect(model).toBe("opus-tier");

  // 端口把解析失败当终端错误时，运行时如实失败；3.7 的回退+旁白由端口实现。
  const unavailable = await runParity(`return await agent("p", { model: "opus-tier" })`, {
    agentPort: {
      async agent() {
        return { status: "error", message: 'model "opus-tier" is not available on this provider' };
      },
    },
  });
  expect(unavailable.status).toBe("failed");
  expect(unavailable.error?.message).toMatch(/not available on this provider/);
});

it("opts.effort | 有差异：档位原样转发，不支持的提供方由端口忽略", async () => {
  let effort: unknown;
  const result = await runParity(`return await agent("p", { effort: "max" })`, {
    agentPort: {
      async agent(request) {
        effort = request.options.effort;
        return { status: "ok", value: "ignored" };
      },
    },
  });
  expect(effort).toBe("max");
  expect(result.value).toBe("ignored");
});

it("opts.isolation: 'worktree' | 原样转发给隔离实现", async () => {
  let isolation: unknown;
  const result = await runParity(`return await agent("p", { isolation: "worktree" })`, {
    agentPort: {
      async agent(request) {
        isolation = request.options.isolation;
        return { status: "ok", value: "isolated" };
      },
    },
  });
  expect(isolation).toBe("worktree");
  expect(result.value).toBe("isolated");
});

it("opts.agentType | 有差异：类型原样转发；不可强制的类型由端口报错", async () => {
  let agentType: unknown;
  const supported = await runParity(`return await agent("p", { agentType: "general-purpose" })`, {
    agentPort: {
      async agent(request) {
        agentType = request.options.agentType;
        return { status: "ok", value: "ok" };
      },
    },
  });
  expect(agentType).toBe("general-purpose");
  expect(supported.value).toBe("ok");

  const unsupported = await runParity(`return await agent("p", { agentType: "reviewer" })`, {
    agentPort: {
      async agent() {
        return {
          status: "error",
          message: 'agentType "reviewer" cannot enforce its tool limits here',
        };
      },
    },
  });
  expect(unsupported.status).toBe("failed");
  expect(unsupported.error?.message).toMatch(/cannot enforce/);
});

it("opts.stallMs | 原样转发停滞窗口", async () => {
  let stallMs: unknown;
  await runParity(`return await agent("p", { stallMs: 2500 })`, {
    agentPort: {
      async agent(request) {
        stallMs = request.options.stallMs;
        return { status: "ok", value: "ok" };
      },
    },
  });
  expect(stallMs).toBe(2500);
});

it("pipeline(items, ...stages) | 无屏障；回调收到上一步结果、原项、下标；抛错项为 null", async () => {
  const result = await runParity(
    `return await pipeline(
  [1, 2, 3],
  (previous, item, index) => item === 2 ? (() => { throw new Error("boom") })() : previous + ":" + item + ":" + index,
  (previous, item, index) => previous + "|" + item + ":" + index,
)`,
    { agentPort: echoPort().port },
  );
  expect(result.value).toEqual(["1:1:0|1:0", null, "3:3:2|3:2"]);
});

it("parallel(thunks) | 屏障等待全部；自身永不 reject；失败项为 null", async () => {
  const result = await runParity(
    `return await parallel([
  () => agent("one"),
  () => { throw new Error("boom") },
  () => agent("two"),
])`,
    { agentPort: echoPort().port },
  );
  expect(result.status).toBe("completed");
  expect(result.value).toEqual(["echo:one", null, "echo:two"]);
});

it("phase(title)、log(message) | 进度分组与旁白行", async () => {
  const events: string[] = [];
  const result = await runParity(`phase("Scan")\nlog("scanning")\nreturn "ok"`, {
    agentPort: echoPort().port,
    hooks: {
      onPhase: (event) => events.push(`phase:${event.title}`),
      onLog: (event) => events.push(`log:${event.message}`),
    },
  });
  expect(result.status).toBe("completed");
  expect(events).toEqual(["phase:Scan", "log:scanning"]);
});

it("args | 工具入参原样传入", async () => {
  const result = await runParity(`return args`, {
    args: { files: ["a.ts"], nested: { n: 2 } },
    agentPort: echoPort().port,
  });
  expect(result.value).toEqual({ files: ["a.ts"], nested: { n: 2 } });
});

it("budget | 有差异：不上报用量时 total 为 null；上报时按 token 记账", async () => {
  const untracked = await runParity(
    `return { total: budget.total, remaining: budget.remaining() }`,
    {
      agentPort: echoPort().port,
    },
  );
  expect(untracked.value).toEqual({ total: null, remaining: null });

  const tracked = await runParity(
    `await agent("a")\nreturn { total: budget.total, spent: budget.spent() }`,
    {
      budgetTotal: 500,
      agentPort: {
        async agent() {
          return { status: "ok", value: "x", usage: { inputTokens: 10, outputTokens: 5 } };
        },
      },
    },
  );
  expect(tracked.value).toEqual({ total: 500, spent: 15 });

  // 有指令但端点从不报用量：连续三次后 total 为 null，指令不再执行，脚本继续跑完。
  const notes: string[] = [];
  const unreported = await runParity(
    `for (let i = 0; i < 4; i += 1) { await agent("a" + i) }
return { total: budget.total, remaining: budget.remaining() }`,
    {
      budgetTotal: 500,
      hooks: { onLog: (event) => notes.push(event.message) },
      agentPort: echoPort().port,
    },
  );
  expect(unreported.value).toEqual({ total: null, remaining: null });
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatch(/\+500 token budget .* does not apply/);
});

it("workflow(nameOrRef, args) | 内联一层，共享代理计数；第二层抛错", async () => {
  const result = await runParity(`return await workflow("inner", { n: 1 })`, {
    agentPort: echoPort().port,
    loadWorkflow: {
      async load() {
        return {
          script: `export const meta = { name: "inner", description: "inner" }\nreturn await agent("inner-agent")`,
        };
      },
    },
  });
  expect(result.value).toBe("echo:inner-agent");

  const tooDeep = await runParity(`return await workflow("inner", {})`, {
    agentPort: echoPort().port,
    loadWorkflow: {
      async load() {
        return {
          script: `export const meta = { name: "inner", description: "inner" }\nreturn await workflow("second", {})`,
        };
      },
    },
  });
  expect(tooDeep.status).toBe("failed");
  expect(tooDeep.error?.message).toMatch(/nested workflow depth limit|only one level/);
});

it("确定性 | Date.now/Math.random/无参 new Date/Date.parse/字符串日期抛错；含 import() 的脚本不启动", async () => {
  const result = await runParity(
    `let guarded = 0
try { Date.now() } catch { guarded += 1 }
try { Math.random() } catch { guarded += 1 }
try { new Date() } catch { guarded += 1 }
try { Date.parse("2020-01-01") } catch { guarded += 1 }
try { new Date("2020-01-01") } catch { guarded += 1 }
return guarded`,
    { agentPort: echoPort().port },
  );
  expect(result.value).toBe(5);

  const imported = await runWorkflow({
    script: parityScript(`return await import("node:fs")`),
    agentPort: echoPort().port,
  });
  expect(imported.status).toBe("failed");
  expect(imported.error?.message).toMatch(/import\(\)/);
});

it("并发上限 | 默认 min(16, CPU-2)，可设 1..256；活跃代理不越上限", async () => {
  const cases = await Promise.all(
    [1, 2, 256].map((maxConcurrency) =>
      runParity(`return await parallel([0,1,2,3].map((index) => () => agent("a" + index)))`, {
        maxConcurrency,
        agentPort: echoPort().port,
      }),
    ),
  );
  expect(cases.every((result) => result.status === "completed")).toBe(true);
  const invalid = await runWorkflow({
    script: parityScript(`return 1`),
    maxConcurrency: 257,
    agentPort: echoPort().port,
  });
  expect(invalid.status).toBe("failed");
  expect(invalid.error?.message).toMatch(/1 to 256/);
});

it("单次调用的规模 | 一次 parallel 或 pipeline 最多 4096 项，超出显式报错", async () => {
  const rejected = await runParity(
    `await parallel(new Array(4097).fill(0).map(() => () => 1))\nreturn 1`,
    {
      agentPort: echoPort().port,
    },
  );
  expect(rejected.status).toBe("failed");
  expect(rejected.error?.message).toMatch(/4097 items; the limit is 4096/);
});

it("每次运行的代理数 | 最多 1000 次 agent()", async () => {
  const result = await runParity(
    `for (let index = 0; index < 1001; index += 1) { await agent("a" + index) }\nreturn "unreachable"`,
    { agentPort: echoPort().port },
  );
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/#1001/);
  expect(result.agentCalls).toBe(1000);
});

it("opts.effort/agentType 属性 | 任意字符串选项原样转发，非法类型在代理启动前拒绝", async () => {
  const keys = ["label", "phase", "model", "effort", "agentType"] as const;
  const validCase = fc
    .array(fc.tuple(fc.constantFrom(...keys), fc.stringMatching(/^[A-Za-z0-9 _./:-]{0,16}$/u)), {
      maxLength: 5,
    })
    .map((entries) => ({
      kind: "valid" as const,
      options: Object.fromEntries(entries) as Record<string, string>,
    }));
  const invalidCase = fc
    .tuple(
      fc.constantFrom(...keys),
      fc.oneof(
        fc.constant(1),
        fc.constant(true),
        fc.constant(null),
        fc.constant([]),
        fc.constant({}),
      ),
    )
    .map(([key, value]) => ({
      kind: "invalid" as const,
      options: { [key]: value } as JsonValue,
    }));
  await fc.assert(
    fc.asyncProperty(fc.oneof(validCase, invalidCase), async (input) => {
      const calls: Array<Record<string, unknown>> = [];
      const result = await runParity(`return await agent("p", args.options)`, {
        args: { options: input.options },
        agentPort: {
          async agent(request) {
            calls.push(request.options as Record<string, unknown>);
            return { status: "ok", value: "ok" };
          },
        },
      });
      if (input.kind === "valid") {
        expect(result.status).toBe("completed");
        expect(result.value).toBe("ok");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual(input.options);
      } else {
        expect(result.status).toBe("failed");
        expect(result.error?.message).toMatch(/must be a string/);
        expect(calls).toEqual([]);
      }
    }),
    { numRuns: 10 },
  );
});
