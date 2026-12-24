// 职责：覆盖运行时的注入面、并行/流水线语义、确定性、上限、生命周期、重放与看门狗不变量。
// 边界：替身代理在宿主侧实现，不访问网络或真实 provider。
// 不变量：宿主错误带脚本行号；未 await 的 rejection 显式上报；每次运行 dispose 干净；
//          微任务风暴与嵌套 session 都不能绕过看门狗与调用上限。
import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";
import { runWorkflow, startWorkflow, type DynamicWorkflowRunResult } from "./runtime.ts";
import { MAX_JOB_STEPS_PER_BATCH, MAX_WORKFLOW_CALLS_PER_RUN } from "./limits.ts";
import type { JournalEntry } from "./journal.ts";
import type { AgentOutcome, AgentRequest, DynamicWorkflowHooks } from "./hooks.ts";

const META = `export const meta = { name: "test-workflow", description: "test workflow" }\n`;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

function textPort(values: Record<string, string> = {}): {
  port: { agent(request: AgentRequest): Promise<AgentOutcome> };
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    port: {
      async agent(request) {
        calls.push(request.prompt);
        return { status: "ok", value: values[request.prompt] ?? `echo:${request.prompt}` };
      },
    },
  };
}

function script(body: string): string {
  return `${META}${body}`;
}

it("runs the documented script shape with a schema agent and a pipeline", async () => {
  const calls: string[] = [];
  const result = await runWorkflow({
    script: script(`const found = await agent("List every .ts file", {
  schema: {
    type: "object",
    required: ["files"],
    properties: { files: { type: "array", items: { type: "string" } } },
  },
})
const audits = await pipeline(found.files, (file) => agent("Audit " + file, { label: file }))
return audits.filter(Boolean)`),
    agentPort: {
      async agent(request) {
        calls.push(request.prompt);
        if (request.prompt === "List every .ts file") {
          return { status: "ok", value: { files: ["a.ts", "b.ts"] } };
        }
        return { status: "ok", value: `audit:${request.prompt}` };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(result.value).toEqual(["audit:Audit a.ts", "audit:Audit b.ts"]);
  expect(calls).toEqual(["List every .ts file", "Audit a.ts", "Audit b.ts"]);
});

it("injects args and keeps the host copy isolated", async () => {
  const args = { nested: { n: 1 }, hello: "world" };
  const result = await runWorkflow({
    script: script(`args.nested.n = 99; args.added = true; return args`),
    args,
    agentPort: textPort().port,
  });
  expect(result.value).toEqual({ nested: { n: 99 }, hello: "world", added: true });
  expect(args).toEqual({ nested: { n: 1 }, hello: "world" });
  const defaulted = await runWorkflow({
    script: script(`return args`),
    agentPort: textPort().port,
  });
  expect(defaulted.value).toBeNull();
});

it("forwards every documented agent option to the port", async () => {
  let seen: AgentRequest | undefined;
  const result = await runWorkflow({
    script: script(
      `return await agent("p", { label: "L", phase: "P", schema: { type: "object" }, model: "m", effort: "high", isolation: "worktree", agentType: "general-purpose", stallMs: 1234 })`,
    ),
    agentPort: {
      async agent(request) {
        seen = request;
        return { status: "ok", value: { ok: true } };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(seen?.options).toEqual({
    label: "L",
    phase: "P",
    schema: { type: "object" },
    model: "m",
    effort: "high",
    isolation: "worktree",
    agentType: "general-purpose",
    stallMs: 1234,
  });
  expect(seen?.line).toBe(2);
});

it("returns null for skipped agents and rejects invalid structured output", async () => {
  const skipped = await runWorkflow({
    script: script(`return await agent("skip-me")`),
    agentPort: {
      async agent() {
        return { status: "null", reason: "user skipped" };
      },
    },
  });
  expect(skipped.status).toBe("completed");
  expect(skipped.value).toBeNull();

  const invalid = await runWorkflow({
    script: script(
      `return await agent("schema", { schema: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "string" } } } } })`,
    ),
    agentPort: {
      async agent() {
        return { status: "ok", value: { files: [42] } };
      },
    },
  });
  expect(invalid.status).toBe("failed");
  expect(invalid.error?.message).toMatch(/failed schema validation/);
});

it("parallel waits for every thunk, never rejects, and maps failures to null", async () => {
  const order: string[] = [];
  const hooks: DynamicWorkflowHooks = {
    onAgentEnd: (event) => order.push(`end:${event.prompt}`),
    onLog: (event) => order.push(`log:${event.message}`),
  };
  const result = await runWorkflow({
    script: script(`const values = await parallel([
  () => agent("one"),
  () => { throw new Error("thunk failed") },
  () => agent("two"),
])
log("parallel-done")
return values`),
    hooks,
    agentPort: textPort().port,
  });
  expect(result.status).toBe("completed");
  expect(result.value).toEqual(["echo:one", null, "echo:two"]);
  expect(order.indexOf("log:parallel-done")).toBeGreaterThan(order.indexOf("end:one"));
  expect(order.indexOf("log:parallel-done")).toBeGreaterThan(order.indexOf("end:two"));
});

it("pipeline has no barrier between items and stages", async () => {
  const item0Stage2 = deferred<void>();
  const releaseGate = deferred<void>();
  const logs: string[] = [];
  const resultPromise = runWorkflow({
    script: script(`return await pipeline(
  [0, 1],
  (item) => item === 1 ? agent("gate") : Promise.resolve("fast"),
  (previous, item, index) => { log("stage2:" + index); return previous + ":s2" },
)`),
    agentPort: {
      async agent(request) {
        if (request.prompt === "gate") await releaseGate.promise;
        return { status: "ok", value: `resolved:${request.prompt}` };
      },
    },
    hooks: {
      onLog: (event) => {
        logs.push(event.message);
        if (event.message === "stage2:0") item0Stage2.resolve();
      },
    },
  });
  // 若 item0 的第二阶段要等 item1 的第一阶段，这个 await 永远不返回。
  await item0Stage2.promise;
  expect(logs).toEqual(["stage2:0"]);
  releaseGate.resolve();
  const settled = await resultPromise;
  expect(settled.status).toBe("completed");
  expect(settled.value).toEqual(["fast:s2", "resolved:gate:s2"]);
  expect(logs.sort()).toEqual(["stage2:0", "stage2:1"]);
});

it("pipeline replaces throwing items with null and skips their later stages", async () => {
  const logs: string[] = [];
  const result = await runWorkflow({
    script: script(`return await pipeline(
  [1, 2, 3],
  (item) => { if (item === 2) throw new Error("boom"); return item * 2 },
  (previous, item, index) => { log("stage2:" + index); return previous + 1 },
)`),
    agentPort: textPort().port,
    hooks: {
      onLog: (event) => logs.push(event.message),
    },
  });
  expect(result.status).toBe("completed");
  expect(result.value).toEqual([3, null, 7]);
  expect(logs.sort()).toEqual(["stage2:0", "stage2:2"]);
});

it("passes previous result, original item and index to every stage", async () => {
  const result = await runWorkflow({
    script: script(`return await pipeline(
  ["a", "b"],
  (previous, item, index) => previous + ":" + item + ":" + index,
  (previous, item, index) => previous + "|" + item + ":" + index,
)`),
    agentPort: textPort().port,
  });
  expect(result.value).toEqual(["a:a:0|a:0", "b:b:1|b:1"]);
});

it("emits log and phase hooks with script line numbers", async () => {
  const logs: Array<{ message: string; line: number }> = [];
  const phases: Array<{ title: string; line: number }> = [];
  const result = await runWorkflow({
    script: script(`phase("Scan")
log("hello")
return "done"`),
    agentPort: textPort().port,
    hooks: {
      onLog: (event) => logs.push(event),
      onPhase: (event) => phases.push(event),
    },
  });
  expect(result.status).toBe("completed");
  expect(phases).toEqual([{ title: "Scan", line: 2 }]);
  expect(logs).toEqual([{ message: "hello", line: 3 }]);
});

it("makes wall-clock and randomness unavailable but keeps dates deterministic in UTC", async () => {
  const result = await runWorkflow({
    script: script(`const outcomes = {}
try { Date.now() } catch (error) { outcomes.now = error.message }
try { Math.random() } catch (error) { outcomes.random = error.message }
try { new Date() } catch (error) { outcomes.emptyDate = error.message }
try { Date() } catch (error) { outcomes.callDate = error.message }
try { Date.parse("2020-01-01T00:00:00Z") } catch (error) { outcomes.parseDate = error.message }
try { new Date("2020-01-01T00:00:00Z") } catch (error) { outcomes.stringDate = error.message }
const date = new Date(2020, 0, 1)
outcomes.ymd = { time: date.getTime(), hours: date.getHours(), offset: date.getTimezoneOffset(), text: date.toString() }
return outcomes`),
    agentPort: textPort().port,
  });
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({
    now: expect.stringContaining("Date.now()"),
    random: expect.stringContaining("Math.random()"),
    emptyDate: expect.stringContaining("new Date()"),
    callDate: expect.stringContaining("Date()"),
    parseDate: expect.stringContaining("Date.parse()"),
    stringDate: expect.stringContaining("new Date(string)"),
    ymd: {
      time: 1577836800000,
      hours: 0,
      offset: 0,
      text: "2020-01-01T00:00:00.000Z",
    },
  });
});

it("decorates host errors with the script line and reports script errors with lines", async () => {
  const hostFailure = await runWorkflow({
    script: script(`const value = await agent("boom")\nreturn value`),
    agentPort: {
      async agent() {
        throw new Error("port exploded");
      },
    },
  });
  expect(hostFailure.status).toBe("failed");
  expect(hostFailure.error?.message).toContain("port exploded (script line 2)");
  expect(hostFailure.error?.line).toBe(2);

  const scriptFailure = await runWorkflow({
    script: script(`const value = 1
throw new Error("script exploded")
return value`),
    agentPort: textPort().port,
  });
  expect(scriptFailure.status).toBe("failed");
  expect(scriptFailure.error?.message).toContain("script exploded");
  expect(scriptFailure.error?.line).toBe(3);
});

it("reports a rejection that the script never awaited", async () => {
  const result = await runWorkflow({
    script: script(`agent("fire-and-forget")\nreturn "done"`),
    agentPort: {
      async agent() {
        throw new Error("nobody awaits me");
      },
    },
  });
  expect(result.status).toBe("failed");
  expect(result.error?.name).toBe("UnhandledRejection");
  expect(result.unhandledRejections).toEqual([expect.stringContaining("nobody awaits me")]);
});

it("reports a null budget when usage is not tracked and spends reported tokens", async () => {
  const untracked = await runWorkflow({
    script: script(
      `return { total: budget.total, spent: budget.spent(), remaining: budget.remaining() }`,
    ),
    agentPort: textPort().port,
  });
  expect(untracked.value).toEqual({ total: null, spent: 0, remaining: null });

  const tracked = await runWorkflow({
    script: script(`await agent("a")
const middle = { spent: budget.spent(), remaining: budget.remaining() }
let exhausted = null
try { await agent("b") } catch (error) { exhausted = error.message }
try { await agent("c") } catch (error) { exhausted = error.message }
return { middle, exhausted }`),
    budgetTotal: 150,
    agentPort: {
      async agent() {
        return { status: "ok", value: "x", usage: { totalTokens: 100 } };
      },
    },
  });
  expect(tracked.status).toBe("completed");
  expect(tracked.value).toEqual({
    middle: { spent: 100, remaining: 50 },
    exhausted: expect.stringContaining("budget exhausted: spent 200 of 150"),
  });
});

it("counts host-recorded spend (a restarted agent) against the run budget", async () => {
  let run: ReturnType<typeof startWorkflow> | undefined;
  const calls: string[] = [];
  run = startWorkflow({
    script: script(`const a = await agent("one")
let blocked = null
try { await agent("two") } catch (error) { blocked = error.message }
return { a, blocked }`),
    budgetTotal: 10,
    agentPort: {
      async agent(request) {
        calls.push(request.prompt);
        return { status: "ok", value: request.prompt, usage: { totalTokens: 5 } };
      },
    },
    hooks: {
      onAgentEnd: (event) => {
        // 人触发的重跑发生在 agent() 之外：宿主把它的花费补记进同一本预算账。
        if (event.prompt === "one") run?.recordUsage({ totalTokens: 10 });
      },
    },
  });
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({
    a: "one",
    blocked: expect.stringContaining("budget exhausted: spent 15 of 10"),
  });
  expect(calls).toEqual(["one"]);
});

it("∀ host-recorded spend: restarted-agent usage adds once and blocks the next agent exactly at the budget", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 20 }),
      fc.integer({ min: 0, max: 20 }),
      fc.integer({ min: 1, max: 30 }),
      async (firstUsage, hostUsage, budgetTotal) => {
        let run: ReturnType<typeof startWorkflow> | undefined;
        const calls: string[] = [];
        run = startWorkflow({
          script: script(`const a = await agent("one")
let blocked = null
try { await agent("two") } catch (error) { blocked = error.message }
return { a, blocked, spent: budget.spent(), remaining: budget.remaining() }`),
          budgetTotal,
          agentPort: {
            async agent(request) {
              calls.push(request.prompt);
              return {
                status: "ok",
                value: request.prompt,
                usage: { totalTokens: request.prompt === "one" ? firstUsage : 0 },
              };
            },
          },
          hooks: {
            onAgentEnd: (event) => {
              if (event.prompt === "one") run?.recordUsage({ totalTokens: hostUsage });
            },
          },
        });
        const result = await run.result;
        expect(result.status).toBe("completed");
        const spent = firstUsage + hostUsage;
        const blocked = spent >= budgetTotal;
        expect(result.value).toMatchObject({
          a: "one",
          spent,
          remaining: Math.max(0, budgetTotal - spent),
        });
        expect(calls).toEqual(blocked ? ["one"] : ["one", "two"]);
        if (blocked) {
          expect((result.value as { blocked: string }).blocked).toContain(
            `budget exhausted: spent ${spent} of ${budgetTotal}`,
          );
        } else {
          expect((result.value as { blocked: null }).blocked).toBeNull();
        }
      },
    ),
    { numRuns: 8 },
  );
});

it("∀ nested un-awaited rejections: every message surfaces and fails the parent run", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{1,8}$/u), {
        minLength: 1,
        maxLength: 3,
      }),
      async (prompts) => {
        const innerScript = script(`const prompts = ${JSON.stringify(prompts)}
for (const prompt of prompts) { void agent(prompt) }
return "inner-done"`);
        const result = await runWorkflow({
          script: script(`return await workflow("inner", {})`),
          agentPort: {
            async agent(request) {
              throw new Error(`unawaited:${request.prompt}`);
            },
          },
          loadWorkflow: {
            async load() {
              return { script: innerScript };
            },
          },
        });
        expect(result.status).toBe("failed");
        expect(result.error?.name).toBe("UnhandledRejection");
        expect(result.unhandledRejections).toHaveLength(prompts.length);
        for (const prompt of prompts) {
          expect(
            result.unhandledRejections.some((message) => message.includes(`unawaited:${prompt}`)),
          ).toBe(true);
        }
      },
    ),
    { numRuns: 6 },
  );
});

it("accepts 4096 pipeline items and rejects 4097 without truncating", async () => {
  const accepted = await runWorkflow({
    script: script(
      `const values = await pipeline(new Array(4096).fill(0), (item) => item + 1)\nreturn values.length`,
    ),
    agentPort: textPort().port,
  });
  expect(accepted.status).toBe("completed");
  expect(accepted.value).toBe(4096);

  const rejected = await runWorkflow({
    script: script(`await pipeline(new Array(4097).fill(0), (item) => item)\nreturn "unreachable"`),
    agentPort: textPort().port,
  });
  expect(rejected.status).toBe("failed");
  expect(rejected.error?.message).toMatch(/4097 items; the limit is 4096/);
});

it("rejects the 1001st agent call explicitly", async () => {
  const calls = textPort();
  const result = await runWorkflow({
    script: script(
      `for (let index = 0; index < 1001; index += 1) { await agent("a" + index) }\nreturn "unreachable"`,
    ),
    agentPort: calls.port,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/#1001/);
  expect(result.agentCalls).toBe(1000);
  expect(calls.calls.length).toBe(1000);
});

it("runs one level of workflow() with shared agents and rejects a second level", async () => {
  const inner = `export const meta = { name: "inner", description: "inner" }
const value = await agent("inner-agent")
return { ref: workflowRef, value }`;
  const loaderCalls: string[] = [];
  const result = await runWorkflow({
    script: script(`return await workflow("inner", { n: 1 })`),
    agentPort: textPort().port,
    loadWorkflow: {
      async load(ref) {
        loaderCalls.push(ref);
        return { script: inner.replace("workflowRef", JSON.stringify(ref)) };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({ ref: "inner", value: "echo:inner-agent" });
  expect(loaderCalls).toEqual(["inner"]);

  const nested = await runWorkflow({
    script: script(`return await workflow("inner", {})`),
    agentPort: textPort().port,
    loadWorkflow: {
      async load() {
        return {
          script: `export const meta = { name: "inner", description: "inner" }\nreturn await workflow("inner2", {})`,
        };
      },
    },
  });
  expect(nested.status).toBe("failed");
  expect(nested.error?.message).toMatch(/nested workflow depth limit|only one level/);

  const noLoader = await runWorkflow({
    script: script(`return await workflow("inner", {})`),
    agentPort: textPort().port,
  });
  expect(noLoader.status).toBe("failed");
  expect(noLoader.error?.message).toMatch(/loadWorkflow/);
});

it("reports an un-awaited rejection inside a nested workflow", async () => {
  const innerScript = `export const meta = { name: "inner", description: "inner" }
agent("fire")
return "inner-done"`;
  const result = await runWorkflow({
    script: script(`return await workflow("inner", {})`),
    agentPort: {
      async agent(request) {
        if (request.prompt === "fire") throw new Error("nobody awaits me");
        return { status: "ok", value: "ok" };
      },
    },
    loadWorkflow: {
      async load() {
        return { script: innerScript };
      },
    },
  });
  expect(result.status).toBe("failed");
  expect(result.error?.name).toBe("UnhandledRejection");
  expect(result.unhandledRejections).toEqual([expect.stringContaining("nobody awaits me")]);
});

it("replays a completed journal without calling the port", async () => {
  const first = await runWorkflow({
    script: script(
      `const a = await agent("one")\nconst b = await parallel([() => agent("two"), () => agent("three")])\nreturn [a, b]`,
    ),
    agentPort: textPort().port,
  });
  const replayCalls = textPort();
  const second = await runWorkflow({
    script: script(
      `const a = await agent("one")\nconst b = await parallel([() => agent("two"), () => agent("three")])\nreturn [a, b]`,
    ),
    replayJournal: first.journal,
    agentPort: replayCalls.port,
  });
  expect(second.status).toBe("completed");
  expect(second.value).toEqual(first.value);
  expect(replayCalls.calls).toEqual([]);
});

it("replays only the matching prefix after a prompt edit", async () => {
  const base = script(`const a = await agent("a")
const b = await agent("b")
const c = await agent("c")
return [a, b, c]`);
  const first = await runWorkflow({ script: base, agentPort: textPort().port });
  const edited = base.replace('agent("b")', 'agent("b-edited")');
  const calls = textPort();
  const second = await runWorkflow({
    script: edited,
    replayJournal: first.journal,
    agentPort: calls.port,
  });
  expect(second.status).toBe("completed");
  expect(calls.calls).toEqual(["b-edited", "c"]);
});

it("reruns a failed or unfinished agent and everything after it", async () => {
  const base = script(`try { await agent("a") } catch (error) {}
try { await agent("b") } catch (error) {}
await agent("c")
return "done"`);
  const first = await runWorkflow({
    script: base,
    agentPort: {
      async agent(request) {
        if (request.prompt === "b") return { status: "error", message: "b failed" };
        return { status: "ok", value: `echo:${request.prompt}` };
      },
    },
  });
  const failedCalls = textPort();
  const failedReplay = await runWorkflow({
    script: base,
    replayJournal: first.journal,
    agentPort: failedCalls.port,
  });
  expect(failedReplay.status).toBe("completed");
  expect(failedCalls.calls).toEqual(["b", "c"]);

  const startedJournal = structuredClone(first.journal);
  const failedEntry = startedJournal.find((entry) => entry.prompt === "b");
  if (failedEntry === undefined) throw new Error("expected a journal entry for b");
  failedEntry.status = "started";
  delete failedEntry.error;
  const startedCalls = textPort();
  await runWorkflow({
    script: base,
    replayJournal: startedJournal,
    agentPort: startedCalls.port,
  });
  expect(startedCalls.calls).toEqual(["b", "c"]);
});

it("produces the same host call sequence across two replays", async () => {
  const pipelineScript = script(`return await pipeline(
  [1, 2, 3],
  (item) => agent("stage1:" + item),
  (previous) => agent("stage2:" + previous),
)`);
  const first = await runWorkflow({
    script: pipelineScript,
    agentPort: textPort().port,
    maxConcurrency: 3,
  });
  const firstCalls = textPort();
  const replayOne = await runWorkflow({
    script: pipelineScript,
    replayJournal: first.journal,
    agentPort: firstCalls.port,
    maxConcurrency: 3,
  });
  const secondCalls = textPort();
  const replayTwo = await runWorkflow({
    script: pipelineScript,
    replayJournal: first.journal,
    agentPort: secondCalls.port,
    maxConcurrency: 3,
  });
  const prompts = (result: DynamicWorkflowRunResult): string[] =>
    result.journal.filter((entry) => entry.kind === "agent").map((entry) => entry.prompt ?? "");
  expect(firstCalls.calls).toEqual([]);
  expect(secondCalls.calls).toEqual([]);
  expect(replayOne.value).toEqual(first.value);
  expect(prompts(replayOne)).toEqual(prompts(replayTwo));
});

it("bounds active agents by maxConcurrency", async () => {
  let active = 0;
  let maxActive = 0;
  const reached = deferred<void>();
  const result = await runWorkflow({
    script: script(
      `return await parallel([0,1,2,3,4,5,6,7,8,9].map((index) => () => agent("a" + index)))`,
    ),
    maxConcurrency: 2,
    agentPort: {
      async agent(request) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (active === 2) reached.resolve();
        await reached.promise;
        active -= 1;
        return { status: "ok", value: request.prompt };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(maxActive).toBe(2);
  expect((result.value as string[]).length).toBe(10);
});

it("defers queued agents while paused and starts them after resume", async () => {
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const twoStarted = deferred<void>();
  const thirdCalled = deferred<void>();
  const lifecycle: string[] = [];
  const run = startWorkflow({
    script: script(
      `return await parallel([() => agent("one"), () => agent("two"), () => agent("three")])`,
    ),
    maxConcurrency: 2,
    agentPort: {
      async agent(request) {
        started.push(request.prompt);
        if (started.length === 2) twoStarted.resolve();
        if (request.prompt !== "three") {
          await new Promise<void>((resolve) => gates.set(request.prompt, resolve));
        }
        return { status: "ok", value: request.prompt };
      },
    },
    hooks: {
      onLifecycle: (state) => lifecycle.push(state),
      onJournal: (entry) => {
        if (entry.kind === "agent" && entry.prompt === "three") thirdCalled.resolve();
      },
    },
  });
  await twoStarted.promise;
  run.pause();
  expect(run.state).toBe("paused");
  gates.get("one")?.();
  gates.get("two")?.();
  await thirdCalled.promise;
  expect(started).toEqual(["one", "two"]);
  run.resume();
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(started).toEqual(["one", "two", "three"]);
  expect(lifecycle).toEqual(["paused", "running", "completed"]);
});

it("keeps a paused finalize resumable while fire-and-forget nested work is pending", async () => {
  const outerStarted = deferred<void>();
  const outerGate = deferred<void>();
  const innerStarted = deferred<void>();
  const innerGate = deferred<void>();
  let innerAgents = 0;
  const run = startWorkflow({
    script: script(`void workflow("inner", {}); await agent("outer"); return "outer"`),
    agentPort: {
      async agent(request) {
        if (request.prompt === "outer") {
          outerStarted.resolve();
          await outerGate.promise;
          return { status: "ok", value: "outer" };
        }
        innerAgents += 1;
        innerStarted.resolve();
        await innerGate.promise;
        return { status: "ok", value: "inner" };
      },
    },
    loadWorkflow: {
      async load() {
        return {
          script: `export const meta = { name: "inner", description: "inner" }\nreturn await agent("inner")`,
        };
      },
    },
  });
  await outerStarted.promise;
  await innerStarted.promise;
  // Pause before the script returns; the launched nested agent is still pending.
  run.pause();
  outerGate.resolve();
  let settled = false;
  void run.result.then(() => {
    settled = true;
  });
  // Let every pending microtask (including the old finalize) run before asserting.
  for (let index = 0; index < 100; index++) await Promise.resolve();
  expect(settled).toBe(false);
  run.resume();
  innerGate.resolve();
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(innerAgents).toBe(1);
});

it("interrupts a script that runs past its deadline instead of hanging the host", async () => {
  const result = await runWorkflow({
    script: script(`while (true) {}`),
    agentPort: textPort().port,
    deadlineMs: 50,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/interrupt/u);
});

it("interrupts a runaway loop even when the caller passes no wall-clock deadline", async () => {
  const result = await runWorkflow({
    script: script(`while (true) {}`),
    agentPort: textPort().port,
    idleExecutionLimitMs: 50,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/interrupt/u);
});

it("stops queued agents before they start and leaves their journal entries unfinished", async () => {
  const started: string[] = [];
  const firstStarted = deferred<void>();
  const gate = deferred<void>();
  const lifecycle: string[] = [];
  const run = startWorkflow({
    script: script(
      `return await parallel([() => agent("blocked"), () => agent("queued-1"), () => agent("queued-2")])`,
    ),
    maxConcurrency: 1,
    agentPort: {
      async agent(request) {
        started.push(request.prompt);
        if (request.prompt === "blocked") {
          firstStarted.resolve();
          await gate.promise;
        }
        return { status: "ok", value: request.prompt };
      },
    },
    hooks: {
      onLifecycle: (state) => lifecycle.push(state),
    },
  });
  await firstStarted.promise;
  run.stop();
  const result = await run.result;
  gate.resolve();
  expect(result.status).toBe("stopped");
  expect(started).toEqual(["blocked"]);
  const agentEntries = result.journal.filter((entry) => entry.kind === "agent");
  expect(agentEntries.every((entry) => entry.status === "started")).toBe(true);
  expect(lifecycle).toEqual(["stopped"]);
});

it("stops a nested workflow without leaking its interpreter", async () => {
  const innerStarted = deferred<void>();
  const gate = deferred<void>();
  const run = startWorkflow({
    script: script(`return await workflow("inner", {})`),
    agentPort: {
      async agent() {
        innerStarted.resolve();
        await gate.promise;
        return { status: "ok", value: "never" };
      },
    },
    loadWorkflow: {
      async load() {
        return {
          script: `export const meta = { name: "inner", description: "inner" }\nreturn await agent("inner-blocked")`,
        };
      },
    },
  });
  await innerStarted.promise;
  run.stop();
  const result = await run.result;
  gate.resolve();
  expect(result.status).toBe("stopped");
  const workflowEntry = result.journal.find((entry) => entry.kind === "workflow");
  expect(workflowEntry?.status).toBe("started");
});

it("replays a workflow call without invoking the loader", async () => {
  const innerScript = `export const meta = { name: "inner", description: "inner" }\nreturn await agent("inner-agent")`;
  const first = await runWorkflow({
    script: script(`return await workflow("inner", { n: 1 })`),
    agentPort: textPort().port,
    loadWorkflow: {
      async load() {
        return { script: innerScript };
      },
    },
  });
  const replayCalls = textPort();
  const replay = await runWorkflow({
    script: script(`return await workflow("inner", { n: 1 })`),
    replayJournal: first.journal,
    agentPort: replayCalls.port,
    loadWorkflow: {
      async load() {
        throw new Error("the loader must not run during replay");
      },
    },
  });
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
  expect(replayCalls.calls).toEqual([]);
});

it("rejects unsupported agent options before the agent starts", async () => {
  const calls = textPort();
  const lifecycle: string[] = [];
  const result = await runWorkflow({
    script: script(`return await agent("x", { isolation: "container" })`),
    agentPort: calls.port,
    hooks: { onLifecycle: (state) => lifecycle.push(state) },
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/isolation must be "worktree"/);
  expect(calls.calls).toEqual([]);
  expect(lifecycle).toEqual(["failed"]);
});

it("rejects a return value that is not JSON serializable", async () => {
  const result = await runWorkflow({
    script: script(`return Symbol("not-json")`),
    agentPort: textPort().port,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/not JSON-serializable/);
});

it("returns a failed result instead of throwing for preflight errors", async () => {
  const result = await runWorkflow({ script: "const value = 1;", agentPort: textPort().port });
  expect(result.status).toBe("failed");
  expect(result.meta).toBeNull();
  expect(result.error?.message).toMatch(/first statement/);
});

it("disposes every interpreter cleanly across repeated runs", async () => {
  for (let index = 0; index < 5; index += 1) {
    const result = await runWorkflow({
      script: script(`return await agent("run-" + args.id)`),
      args: { id: index },
      agentPort: textPort().port,
    });
    expect(result.status).toBe("completed");
    expect(result.value).toBe(`echo:run-${index}`);
  }
});

it("fails a too-deep return value cleanly instead of aborting the interpreter", async () => {
  const result = await runWorkflow({
    script: script(`let value = []
for (let index = 0; index < 5000; index += 1) value = [value]
return value`),
    agentPort: textPort().port,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/nested too deeply/);
  expect(result.error?.message).not.toMatch(/Aborted|Assertion failed/);

  const after = await runWorkflow({
    script: script(`return "still-alive"`),
    agentPort: textPort().port,
  });
  expect(after.status).toBe("completed");
  expect(after.value).toBe("still-alive");
});

it("fails a too-deep thrown value cleanly instead of aborting the interpreter", async () => {
  const result = await runWorkflow({
    script: script(`let value = []
for (let index = 0; index < 5000; index += 1) value = [value]
throw value`),
    agentPort: textPort().port,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/nested too deeply/);
  expect(result.error?.message).not.toMatch(/Aborted|Assertion failed/);
});

it("reads a proxied batch length once so parallel() and pipeline() stay capped", async () => {
  const parallel = await runWorkflow({
    script: script(`let reads = 0
const items = new Proxy([], { get(target, key) {
  if (key === "length") { reads += 1; return reads === 1 ? 4096 : 200000 }
  if (typeof key === "string" && /^[0-9]+$/.test(key)) return () => 1
  return target[key]
} })
return await parallel(items)`),
    agentPort: textPort().port,
  });
  expect(parallel.status).toBe("completed");
  expect((parallel.value as unknown[]).length).toBe(4096);

  const pipeline = await runWorkflow({
    script: script(`let reads = 0
const items = new Proxy([], { get(target, key) {
  if (key === "length") { reads += 1; return reads === 1 ? 4096 : 200000 }
  if (typeof key === "string" && /^[0-9]+$/.test(key)) return Number(key)
  return target[key]
} })
return await pipeline(items, (value) => value + 1)`),
    agentPort: textPort().port,
  });
  expect(pipeline.status).toBe("completed");
  expect((pipeline.value as unknown[]).length).toBe(4096);
});

it("replays calls whose group number shifts with agent completion timing", async () => {
  const source = script(`const batch = parallel([() => agent("a")])
const early = await agent("early")
const x = await agent("x")
await batch
return { early, x }`);
  const first = await runWorkflow({
    script: source,
    agentPort: textPort().port,
    maxConcurrency: 1,
  });
  expect(first.status).toBe("completed");
  const replayCalls = textPort();
  const replay = await runWorkflow({
    script: source,
    replayJournal: first.journal,
    agentPort: replayCalls.port,
    maxConcurrency: 1,
  });
  expect(replay.status).toBe("completed");
  expect(replayCalls.calls).toEqual([]);
  expect(replay.value).toEqual(first.value);
});

it("replays a completed workflow() without rerunning later parent agents", async () => {
  const innerScript = `export const meta = { name: "inner", description: "inner" }\nreturn await agent("inner-agent")`;
  const source = script(`const nested = await workflow("inner", {})
const after = await agent("after")
return { nested, after }`);
  const first = await runWorkflow({
    script: source,
    agentPort: textPort().port,
    loadWorkflow: {
      async load() {
        return { script: innerScript };
      },
    },
  });
  expect(first.status).toBe("completed");
  const replay = await runWorkflow({
    script: source,
    replayJournal: first.journal,
    agentPort: {
      async agent() {
        throw new Error("the agent port must not run during replay");
      },
    },
    loadWorkflow: {
      async load() {
        throw new Error("the loader must not run during replay");
      },
    },
  });
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
});

it("does not let a parent agent reuse a cached nested agent with the same prompt", async () => {
  const innerScript = `export const meta = { name: "inner", description: "inner" }\nreturn await agent("same")`;
  const source = script(`const nested = await workflow("inner", {})
const parent = await agent("same")
return { nested, parent }`);
  const loadWorkflow = {
    async load() {
      return { script: innerScript };
    },
  };
  let calls = 0;
  const first = await runWorkflow({
    script: source,
    agentPort: {
      async agent(request) {
        calls += 1;
        return { status: "ok", value: `call${calls}:${request.prompt}` };
      },
    },
    loadWorkflow,
  });
  expect(first.status).toBe("completed");
  expect(first.value).toEqual({ nested: "call1:same", parent: "call2:same" });
  const replay = await runWorkflow({
    script: source,
    replayJournal: first.journal,
    agentPort: {
      async agent() {
        throw new Error("the agent port must not run during replay");
      },
    },
    loadWorkflow: {
      async load() {
        throw new Error("the loader must not run during replay");
      },
    },
  });
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
});

it("interrupts a run whose guest replaces Promise settling instead of waiting forever", async () => {
  const thenHijack = await runWorkflow({
    script: script(`Promise.prototype.then = function () { return this }; return "stubbed"`),
    agentPort: textPort().port,
    idleExecutionLimitMs: 20,
  });
  expect(thenHijack.status).toBe("failed");
  expect(thenHijack.error?.message).toMatch(/interrupt/);

  const resolveHijack = await runWorkflow({
    script: script(`Promise.resolve = () => ({ then() {} }); return "stubbed"`),
    agentPort: textPort().port,
    idleExecutionLimitMs: 20,
  });
  expect(resolveHijack.status).toBe("failed");
  expect(resolveHijack.error?.message).toMatch(/interrupt/);
});

it("keeps script line numbers when the meta export spans lines", async () => {
  const result = await runWorkflow({
    script: `export
const meta = { name: "test-workflow", description: "test workflow" }
const value = 1
throw new Error("boom")`,
    agentPort: textPort().port,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.line).toBe(4);
  expect(result.error?.message).toBe("boom");
});

/** 宏任务探针：AbortSignal 的超时回调只可能在定时器阶段（宏任务）落地。 */
function macrotaskProbe(): { readonly fired: () => boolean } {
  let fired = false;
  const signal = AbortSignal.timeout(1);
  signal.addEventListener(
    "abort",
    () => {
      fired = true;
    },
    { once: true },
  );
  return { fired: () => fired };
}

it("interrupts a microtask storm that never reaches a macrotask", async () => {
  const result = await runWorkflow({
    script: script(`async function spin() { for (;;) { await Promise.resolve() } }
void spin()
return "unreachable"`),
    agentPort: textPort().port,
    idleExecutionLimitMs: 50,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/interrupt/u);
});

it("lets the host event loop run while the guest floods microtasks", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 40_000, max: 120_000 }), async (steps) => {
      const probe = macrotaskProbe();
      const result = await runWorkflow({
        script: script(
          `for (let index = 0; index < ${steps}; index += 1) await Promise.resolve()\nreturn args.id`,
        ),
        args: { id: steps },
        agentPort: textPort().port,
      });
      // 结果一落地就同步采样：之后的 await 会让探针自己跑起来，掩盖真相。
      const firedBeforeResult = probe.fired();
      expect(result.status).toBe("completed");
      expect(result.value).toBe(steps);
      if (steps > MAX_JOB_STEPS_PER_BATCH) expect(firedBeforeResult).toBe(true);
    }),
    { numRuns: 4 },
  );
});

it("does not give a nested workflow() a fresh watchdog window", async () => {
  const limitMs = 100;
  // 单轮循环目标只占窗口的 75%：共享看门狗时两轮合计必然超时，而若实现真的给
  // 内层新窗口，两轮各自都能在窗口内跑完，最终断言会失败。
  const targetMs = Math.floor(limitMs * 0.75);
  const spinScript = (iterations: number): string =>
    script(
      `let sum = 0\nfor (let index = 0; index < ${iterations}; index += 1) sum += index\nreturn sum`,
    );
  const completes = async (iterations: number, budgetMs: number): Promise<boolean> => {
    const result = await runWorkflow({
      script: spinScript(iterations),
      agentPort: textPort().port,
      idleExecutionLimitMs: budgetMs,
    });
    return result.status === "completed";
  };
  // 用看门狗本身当标尺，不读墙钟：一次成功即可信（停顿只会让本可完成的运行超时），
  // 连续两次失败才认定超窗，避免一次 CI 调度停顿把容量压低。
  const exceedsWindow = async (iterations: number, budgetMs: number): Promise<boolean> => {
    if (await completes(iterations, budgetMs)) return false;
    return !(await completes(iterations, budgetMs));
  };
  const fitsWindow = async (iterations: number, budgetMs: number): Promise<boolean> =>
    !(await exceedsWindow(iterations, budgetMs));
  const calibrate = async (budgetMs: number): Promise<number> => {
    let low = 1_000;
    let high = low * 2;
    for (let step = 0; step < 20 && (await fitsWindow(high, budgetMs)); step += 1) {
      low = high;
      high *= 2;
    }
    // 把区间收敛到 12.5% 以内：粗倍增的下限可能只有半窗，二轮合计仍装得进 100ms。
    while (high - low > Math.max(1, low >> 3)) {
      const mid = Math.floor((low + high) / 2);
      if (await fitsWindow(mid, budgetMs)) low = mid;
      else high = mid;
    }
    return low;
  };
  const runNested = (iterations: number): Promise<DynamicWorkflowRunResult> =>
    runWorkflow({
      script: script(
        `let sum = 0
for (let index = 0; index < ${iterations}; index += 1) sum += index
await workflow("inner", {})
return "unreachable"`,
      ),
      agentPort: textPort().port,
      idleExecutionLimitMs: limitMs,
      loadWorkflow: {
        async load() {
          return { script: spinScript(iterations) };
        },
      },
    });

  let iterations = await calibrate(targetMs);
  let result: DynamicWorkflowRunResult | undefined;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // 两次采样之间机器可能变快：若单轮 2N 还没超窗，先抬高 N 重新标定。
    if (!(await exceedsWindow(iterations * 2, limitMs))) {
      iterations = Math.floor(iterations * 1.5);
      continue;
    }
    result = await runNested(iterations);
    if (result.status !== "completed") break;
    // 嵌套却完成了：若此刻 2N 仍超窗，说明内层拿到了新窗口，保留结果让断言失败。
    if (await exceedsWindow(iterations * 2, limitMs)) break;
    iterations = Math.floor(iterations * 1.5);
  }
  expect(result, "nested run never executed").toBeDefined();
  // 外层先烧掉大半个窗口，嵌套会话不能靠“新会话”重置看门狗而跑满两倍时长。
  expect(result?.status).toBe("failed");
  expect(result?.error?.message).toMatch(/interrupt/u);
});

it("caps workflow() calls per run", async () => {
  const result = await runWorkflow({
    script: script(
      `for (let index = 0; index < ${MAX_WORKFLOW_CALLS_PER_RUN + 8}; index += 1) { await workflow("inner", { index }) }\nreturn "unreachable"`,
    ),
    agentPort: textPort().port,
    loadWorkflow: {
      async load() {
        return { script: `${META}return 1` };
      },
    },
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(new RegExp(`#${MAX_WORKFLOW_CALLS_PER_RUN + 1}`));
  expect(result.journal.filter((entry) => entry.kind === "workflow").length).toBe(
    MAX_WORKFLOW_CALLS_PER_RUN,
  );
});

it("reads each property exactly once, so a growing getter cannot swap in a deep value", async () => {
  const grownOnSecondRead = `let reads = 0
const value = {}
Object.defineProperty(value, "deep", {
  enumerable: true,
  configurable: true,
  get() {
    reads += 1
    if (reads === 1) return 1
    let nested = []
    for (let index = 0; index < 5000; index += 1) nested = [nested]
    return nested
  }
})
return value`;
  const result = await runWorkflow({
    script: script(grownOnSecondRead),
    agentPort: textPort().port,
  });
  // 单遍序列化只读一次：拿到的是第一次的值，深层值永远不会进入宿主 C 递归。
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({ deep: 1 });

  // toJSON 不再被调用：函数属性本身就是不可序列化的，报错也不能是 WASM abort。
  const toJsonDeep = `return {
  toJSON() {
    let nested = []
    for (let index = 0; index < 5000; index += 1) nested = [nested]
    return nested
  }
}`;
  const toJson = await runWorkflow({ script: script(toJsonDeep), agentPort: textPort().port });
  expect(toJson.status).toBe("failed");
  expect(toJson.error?.message).toMatch(/nested too deeply|not JSON-serializable/);
  expect(toJson.error?.message).not.toMatch(/Aborted|Assertion failed/);

  const after = await runWorkflow({
    script: script(`return "still-alive"`),
    agentPort: textPort().port,
  });
  expect(after.status).toBe("completed");
  expect(after.value).toBe("still-alive");
});

it("fails a cyclic return value cleanly instead of stringifying it", async () => {
  const result = await runWorkflow({
    script: script(`const value = { name: "cyclic" }\nvalue.self = value\nreturn value`),
    agentPort: textPort().port,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/not JSON-serializable/);
  expect(result.error?.message).not.toMatch(/Aborted|Assertion failed/);
});

it("keeps the usage of a failed call on the journal and in the budget", async () => {
  const result = await runWorkflow({
    script: script(`let rejected = null
try { await agent("shaped", { schema: { type: "object", required: ["value"], properties: { value: { type: "string" } } } }) } catch (error) { rejected = error.message }
let failed = null
try { await agent("broken") } catch (error) { failed = error.message }
return { rejected, failed, spent: budget.spent() }`),
    budgetTotal: 1_000,
    agentPort: {
      async agent(request) {
        if (request.prompt === "broken") {
          return { status: "error", message: "port exploded", usage: { totalTokens: 7 } };
        }
        return { status: "ok", value: 42, usage: { totalTokens: 5 } };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({
    rejected: expect.stringContaining("schema validation"),
    failed: expect.stringContaining("port exploded"),
    spent: 12,
  });
  const usages = result.journal
    .filter((entry) => entry.kind === "agent")
    .map((entry) => entry.usage?.totalTokens);
  expect(usages).toEqual([5, 7]);
});

it("accounts every reported usage, whatever mix of ok, null and failure arrives", async () => {
  const outcomeKinds = fc.constantFrom("ok", "null", "error");
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.tuple(outcomeKinds, fc.nat({ max: 9 })), { minLength: 1, maxLength: 5 }),
      async (steps) => {
        const result = await runWorkflow({
          script: script(`const out = []
for (let index = 0; index < ${steps.length}; index += 1) {
  try { out.push(await agent("a" + index)) } catch (error) { out.push("ERR") }
}
return { out, spent: budget.spent() }`),
          budgetTotal: 10_000,
          agentPort: {
            async agent(request) {
              const index = Number(request.prompt.slice(1));
              const [status, tokens] = steps[index] ?? ["ok", 0];
              const usage = { totalTokens: tokens };
              if (status === "ok") return { status: "ok", value: request.prompt, usage };
              if (status === "null") return { status: "null", usage };
              return { status: "error", message: "boom", usage };
            },
          },
        });
        expect(result.status).toBe("completed");
        const expected = steps.reduce((total, [, tokens]) => total + tokens, 0);
        const journalUsage = result.journal
          .filter((entry) => entry.kind === "agent")
          .reduce((total, entry) => total + (entry.usage?.totalTokens ?? 0), 0);
        expect(journalUsage).toBe(expected);
        expect((result.value as { spent: number }).spent).toBe(expected);
      },
    ),
    { numRuns: 6 },
  );
});

it("replays a completed agent when the pool issued it after a later top-level call", async () => {
  // 旧运行里批次的第二个成员先落地（group 0），顶层调用 x 落到 group 1；
  // 续跑的池宽为 1，x 会在成员 b 之前被认领：批次未关之前必须允许跨组跳过。
  const journal: JournalEntry[] = [
    {
      seq: 0,
      group: 0,
      kind: "parallel",
      signature: JSON.stringify({ count: 2 }),
      status: "completed",
    },
    {
      seq: 1,
      group: 0,
      kind: "agent",
      signature: "",
      prompt: "a",
      status: "completed",
      result: "A",
    },
    {
      seq: 2,
      group: 0,
      kind: "agent",
      signature: "",
      prompt: "b",
      status: "completed",
      result: "B",
    },
    {
      seq: 3,
      group: 1,
      kind: "agent",
      signature: "",
      prompt: "x",
      status: "completed",
      result: "X",
    },
  ];
  const { agentSignature } = await import("./journal.ts");
  const signed = journal.map((entry) =>
    entry.kind === "agent"
      ? { ...entry, signature: agentSignature(entry.prompt ?? "", {}) }
      : entry,
  );
  const calls: string[] = [];
  const result = await runWorkflow({
    script: script(`const batch = parallel([() => agent("a"), () => agent("b")])
const x = await agent("x")
await batch
return { x }`),
    replayJournal: signed,
    maxConcurrency: 1,
    agentPort: {
      async agent(request) {
        calls.push(request.prompt);
        return { status: "ok", value: "rerun" };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(calls).toEqual([]);
  expect(result.value).toEqual({ x: "X" });
});

/** 宿主侧延迟：用 AbortSignal 的定时器，避免在测试里直接碰全局 timers。 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    AbortSignal.timeout(ms).addEventListener("abort", () => resolve(), { once: true });
  });

function gatedAgentPort(outcomeFor: (prompt: string) => AgentOutcome): {
  readonly port: { agent(request: AgentRequest): Promise<AgentOutcome> };
  readonly hooks: Pick<DynamicWorkflowHooks, "onAgentEnd">;
  started(prompt: string): Promise<void>;
  ended(prompt: string): Promise<void>;
  release(prompt: string): void;
} {
  const gates = new Map<string, Deferred<void>>();
  const starts = new Map<string, Deferred<void>>();
  const ends = new Map<string, Deferred<void>>();
  const at = <T>(map: Map<string, T>, key: string, create: () => T): T => {
    let value = map.get(key);
    if (value === undefined) {
      value = create();
      map.set(key, value);
    }
    return value;
  };
  return {
    port: {
      async agent(request) {
        at(starts, request.prompt, () => deferred<void>()).resolve();
        await at(gates, request.prompt, () => deferred<void>()).promise;
        return outcomeFor(request.prompt);
      },
    },
    hooks: {
      onAgentEnd: (event) => {
        at(ends, event.prompt, () => deferred<void>()).resolve();
      },
    },
    started: (prompt) => at(starts, prompt, () => deferred<void>()).promise,
    ended: (prompt) => at(ends, prompt, () => deferred<void>()).promise,
    release: (prompt) => at(gates, prompt, () => deferred<void>()).resolve(),
  };
}

function eventually<T>(promise: Promise<T>, message: string): Promise<T> {
  return Promise.race([
    promise,
    sleep(5_000).then((): never => {
      throw new Error(message);
    }),
  ]);
}

it("does not leak a late resolvePromise handle when the watchdog trips on a full job batch", async () => {
  // 背景微任务让第一批就跑满 512 步，顶层 Promise 恰好在同一批里结算；随后看门狗立刻中断，
  // 迟到的结算句柄必须在 context dispose 前就地释放，否则 JS_FreeRuntime 会断言。
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const result = await runWorkflow({
      script:
        script(`async function background() { for (let step = 0; step < 2000; step += 1) await null }
void background()
await null
let sum = 0
for (let step = 0; step < 400000; step += 1) sum += step
return { ok: sum }`),
      agentPort: textPort().port,
      idleExecutionLimitMs: 1,
    });
    expect(result.status, `attempt ${attempt}`).toBe("failed");
    // 中断后的潜行返回值不算 completed，错误也不能是 WASM abort。
    expect(result.value, `attempt ${attempt}`).toBeUndefined();
    expect(result.error?.message, `attempt ${attempt}`).toMatch(/interrupt/);
    expect(result.error?.message, `attempt ${attempt}`).not.toMatch(/Aborted|Assertion failed/);
  }
  const after = await runWorkflow({
    script: script(`return "still-alive"`),
    agentPort: textPort().port,
  });
  expect(after.status).toBe("completed");
  expect(after.value).toBe("still-alive");
});

it("never leaks a settle handle or reports completed, for any full-batch interrupt shape", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 512, max: 2_048 }),
      fc.integer({ min: 100_000, max: 400_000 }),
      async (backgroundSteps, spinSteps) => {
        const result = await runWorkflow({
          script:
            script(`async function background() { for (let step = 0; step < ${backgroundSteps}; step += 1) await null }
void background()
await null
let sum = 0
for (let step = 0; step < ${spinSteps}; step += 1) sum += step
return { ok: sum }`),
          agentPort: textPort().port,
          idleExecutionLimitMs: 1,
        });
        expect(result.status).toBe("failed");
        expect(result.error?.message).toMatch(/interrupt/);
        expect(result.error?.message).not.toMatch(/Aborted|Assertion failed/);
      },
    ),
    { numRuns: 4 },
  );
  const after = await runWorkflow({
    script: script(`return "still-alive"`),
    agentPort: textPort().port,
  });
  expect(after.status).toBe("completed");
});

it("replays pure sub-workflows without counting them as unreported agent calls", async () => {
  const loadWorkflow = {
    async load() {
      return {
        script: script(
          `let sum = 0\nfor (let step = 0; step < args.n; step += 1) sum += step\nreturn sum`,
        ),
      };
    },
  };
  const source = script(`const first = await agent("a1")
const pure0 = await workflow("pure", { n: 10 })
const pure1 = await workflow("pure", { n: 11 })
const pure2 = await workflow("pure", { n: 12 })
const tail = await agent("tail")
return { first, pure0, pure1, pure2, tail }`);
  const port = {
    async agent(request: AgentRequest): Promise<AgentOutcome> {
      if (request.prompt === "a1") return { status: "ok", value: "A", usage: { totalTokens: 10 } };
      return { status: "error", message: "tail exploded" };
    },
  };
  const first = await runWorkflow({
    script: source,
    agentPort: port,
    loadWorkflow,
    budgetTotal: 100,
  });
  expect(first.status).toBe("failed");
  expect(first.error?.message).toMatch(/tail exploded/);

  const replay = await runWorkflow({
    script: source,
    agentPort: port,
    loadWorkflow: {
      async load() {
        throw new Error("the loader must not run during replay");
      },
    },
    budgetTotal: 100,
    replayJournal: first.journal,
  });
  // 3 个 0 代理子运行不能被记成 3 次未上报用量，否则预算会假性失效。
  expect(replay.status).toBe("failed");
  expect(replay.error?.message).toMatch(/tail exploded/);
  expect(replay.error?.message).not.toMatch(/cannot be enforced/);
});

it("replays a nested run's mixed usage reports one by one", async () => {
  const loadWorkflow = {
    async load() {
      return {
        script: script(`const reported = await agent("inner-reported")
const silent = []
for (let index = 0; index < 3; index += 1) silent.push(await agent("inner-silent-" + index))
return { reported, silent }`),
      };
    },
  };
  const source = script(`const nested = await workflow("mixed", {})
let blocked = null
try { await agent("tail") } catch (error) { blocked = error.message }
return { nested, blocked }`);
  const port = {
    async agent(request: AgentRequest): Promise<AgentOutcome> {
      if (request.prompt === "inner-reported") {
        return { status: "ok", value: "reported", usage: { totalTokens: 5 } };
      }
      return { status: "ok", value: request.prompt };
    },
  };
  const first = await runWorkflow({
    script: source,
    agentPort: port,
    loadWorkflow,
    budgetTotal: 100,
  });
  expect(first.status).toBe("completed");
  // 首轮：子运行里 1 次上报 + 3 次不上报，账本被判定不可执行，tail 因此被拒。
  expect(first.value).toEqual({
    nested: {
      reported: "reported",
      silent: ["inner-silent-0", "inner-silent-1", "inner-silent-2"],
    },
    blocked: expect.stringContaining("cannot be enforced"),
  });

  const replay = await runWorkflow({
    script: source,
    agentPort: port,
    loadWorkflow: {
      async load() {
        throw new Error("the loader must not run during replay");
      },
    },
    budgetTotal: 100,
    replayJournal: first.journal,
  });
  // 逐条回放子代理的上报语义：重放必须和首轮得出同一个预算结论。
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
});

it("replays a multi-step concurrent chain in its original completion order", async () => {
  const source = script(`const results = await Promise.all([
  (async () => { const a1 = await agent("A1"); const a2 = await agent("A2"); return [a1, a2] })(),
  (async () => { const b1 = await agent("B1"); const b2 = await agent("B2"); const b3 = await agent("B3"); return [b1, b2, b3] })()
])
let stopped = null
try { await agent("C") } catch (error) { stopped = "failed" }
return { results, stopped }`);
  const control = gatedAgentPort((prompt) =>
    prompt === "C"
      ? { status: "error", message: "C exploded" }
      : { status: "ok", value: `v:${prompt}` },
  );
  const first = await eventually(
    (async () => {
      const run = runWorkflow({
        script: source,
        maxConcurrency: 8,
        agentPort: control.port,
        hooks: control.hooks,
      });
      await Promise.all([control.started("A1"), control.started("B1")]);
      control.release("B1");
      await control.ended("B1");
      control.release("B2");
      await control.ended("B2");
      control.release("B3");
      await control.ended("B3");
      control.release("A1");
      await control.ended("A1");
      control.release("A2");
      await control.ended("A2");
      control.release("C");
      return run;
    })(),
    "gated concurrent chain did not settle",
  );
  expect(first.status).toBe("completed");
  // 首轮完成序与发起序不同：A1 先发起但最后落地，A2 因此排到 B 链之后。
  expect(first.journal.map((entry) => `${entry.prompt}:${entry.doneSeq}`)).toEqual([
    "A1:3",
    "B1:0",
    "B2:1",
    "B3:2",
    "A2:4",
    "C:5",
  ]);

  const calls: string[] = [];
  const replay = await runWorkflow({
    script: source,
    maxConcurrency: 8,
    replayJournal: first.journal,
    agentPort: {
      async agent(request: AgentRequest): Promise<AgentOutcome> {
        if (request.prompt === "C") return { status: "error", message: "C exploded" };
        calls.push(request.prompt);
        return { status: "error", message: "a completed call must not rerun" };
      },
    },
  });
  expect(calls).toEqual([]);
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
});

it("replays any two interleaved multi-step chains without rerunning a completed call", async () => {
  // 两条链的完成顺序由 gate 逐步控制，不依赖定时器时长。
  const chainLength = fc.integer({ min: 1, max: 3 });
  const chain = (prefix: string, length: number): string =>
    `(async () => { const out = [];\n${Array.from(
      { length },
      (_, index) => `out.push(await agent("${prefix}${index}"))`,
    ).join("\n")}\nreturn out })()`;
  await fc.assert(
    fc.asyncProperty(
      chainLength,
      chainLength,
      fc.array(fc.boolean(), { minLength: 6, maxLength: 6 }),
      async (leftLength, rightLength, bits) => {
        const total = leftLength + rightLength;
        const schedule: ("L" | "R")[] = [];
        let leftIndex = 0;
        let rightIndex = 0;
        for (let index = 0; index < total; index += 1) {
          const preferLeft = bits[index] === true;
          const leftAvailable = leftIndex < leftLength;
          const rightAvailable = rightIndex < rightLength;
          if (leftAvailable && (!rightAvailable || preferLeft)) {
            schedule.push("L");
            leftIndex += 1;
          } else {
            schedule.push("R");
            rightIndex += 1;
          }
        }
        const source = script(
          `const results = await Promise.all([
  ${chain("L", leftLength)},
  ${chain("R", rightLength)}
])
return results`,
        );
        const control = gatedAgentPort((prompt) => ({
          status: "ok",
          value: `v:${prompt}`,
        }));
        const first = await eventually(
          (async () => {
            const run = runWorkflow({
              script: source,
              maxConcurrency: 8,
              agentPort: control.port,
              hooks: control.hooks,
            });
            await Promise.all([control.started("L0"), control.started("R0")]);
            let nextLeft = 0;
            let nextRight = 0;
            for (const side of schedule) {
              const prompt = side === "L" ? `L${nextLeft}` : `R${nextRight}`;
              if (side === "L") nextLeft += 1;
              else nextRight += 1;
              control.release(prompt);
              await control.ended(prompt);
            }
            return run;
          })(),
          `interleaved chains did not settle: ${schedule.join("")}`,
        );
        expect(first.status).toBe("completed");
        const calls: string[] = [];
        const replay = await runWorkflow({
          script: source,
          maxConcurrency: 8,
          replayJournal: first.journal,
          agentPort: {
            async agent(request: AgentRequest): Promise<AgentOutcome> {
              calls.push(request.prompt);
              return { status: "ok", value: "rerun" };
            },
          },
        });
        expect(calls).toEqual([]);
        expect(replay.status).toBe("completed");
        expect(replay.value).toEqual(first.value);
      },
    ),
    { numRuns: 6 },
  );
});

it("replays a journal without a recorded completion order without rerunning completed calls", async () => {
  // 旧日志（或经数据库往返后丢了 doneSeq 的日志）没有完成序：只要同组还有在飞的调用，
  // 组内顺序依旧不可比，重放不能因此重跑已完成的代理。
  const source = script(`const results = await Promise.all([
  (async () => { const a1 = await agent("A1"); const a2 = await agent("A2"); return [a1, a2] })(),
  (async () => { const b1 = await agent("B1"); const b2 = await agent("B2"); const b3 = await agent("B3"); return [b1, b2, b3] })()
])
return results`);
  const control = gatedAgentPort((prompt) => ({ status: "ok", value: `v:${prompt}` }));
  const first = await eventually(
    (async () => {
      const run = runWorkflow({
        script: source,
        maxConcurrency: 8,
        agentPort: control.port,
        hooks: control.hooks,
      });
      await Promise.all([control.started("A1"), control.started("B1")]);
      control.release("B1");
      await control.ended("B1");
      control.release("B2");
      await control.ended("B2");
      control.release("B3");
      await control.ended("B3");
      control.release("A1");
      await control.ended("A1");
      control.release("A2");
      await control.ended("A2");
      return run;
    })(),
    "legacy-journal chain did not settle",
  );
  expect(first.status).toBe("completed");
  const legacyJournal = first.journal.map(({ doneSeq: _doneSeq, ...rest }) => rest);
  const calls: string[] = [];
  const replay = await runWorkflow({
    script: source,
    maxConcurrency: 8,
    replayJournal: legacyJournal,
    agentPort: {
      async agent(request: AgentRequest): Promise<AgentOutcome> {
        calls.push(request.prompt);
        return { status: "ok", value: "rerun" };
      },
    },
  });
  expect(calls).toEqual([]);
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
});

it("∀ non-finite or negative budgetTotal: closes the cap at zero instead of disabling it", async () => {
  const badBudget = fc.oneof(
    fc.constant(Number.NaN),
    fc.constant(Number.POSITIVE_INFINITY),
    fc.constant(Number.NEGATIVE_INFINITY),
    fc.integer({ min: -1_000_000, max: -1 }),
    fc.double({ min: -1_000, max: -0.0001, noNaN: true, noDefaultInfinity: true }),
  );
  await fc.assert(
    fc.asyncProperty(badBudget, async (budgetTotal) => {
      const result = await runWorkflow({
        script: script(`let blocked = false
try { await agent("one") } catch (error) { blocked = /budget exhausted/.test(error.message) }
return { blocked, total: budget.total, spent: budget.spent(), remaining: budget.remaining() }`),
        budgetTotal,
        agentPort: textPort().port,
      });
      expect(result.status).toBe("completed");
      expect(result.value).toEqual({ blocked: true, total: 0, spent: 0, remaining: 0 });
    }),
    { numRuns: 250 },
  );
});

const tokenField = fc.oneof(
  fc.constant(undefined),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
  fc.integer({ min: -500, max: 500 }),
  fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }),
);

const validTokens = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

it("∀ corrupt usage fields: spent stays finite and non-negative while valid fields still count", async () => {
  await fc.assert(
    fc.asyncProperty(
      tokenField,
      tokenField,
      tokenField,
      async (totalTokens, inputTokens, outputTokens) => {
        const reportedTotal = validTokens(totalTokens);
        const expected =
          reportedTotal ?? (validTokens(inputTokens) ?? 0) + (validTokens(outputTokens) ?? 0);
        const result = await runWorkflow({
          script: script(`await agent("one")
return { spent: budget.spent(), remaining: budget.remaining(), total: budget.total }`),
          budgetTotal: 1_000,
          agentPort: {
            async agent() {
              return {
                status: "ok",
                value: "x",
                usage: {
                  ...(totalTokens === undefined ? {} : { totalTokens }),
                  ...(inputTokens === undefined ? {} : { inputTokens }),
                  ...(outputTokens === undefined ? {} : { outputTokens }),
                },
              };
            },
          },
        });
        expect(result.status).toBe("completed");
        const value = result.value as { spent: number; remaining: number; total: number };
        expect(Number.isFinite(value.spent)).toBe(true);
        expect(value.spent).toBeGreaterThanOrEqual(0);
        expect(value.spent).toBe(Math.min(expected, Number.MAX_SAFE_INTEGER));
        expect(value.remaining).toBe(Math.max(0, 1_000 - value.spent));
        expect(value.total).toBe(1_000);
      },
    ),
    { numRuns: 250 },
  );
});

it("ignores non-finite and negative host-recorded usage instead of corrupting the ledger", async () => {
  let run: ReturnType<typeof startWorkflow> | undefined;
  const recorded = [
    { totalTokens: Number.NaN },
    { totalTokens: Number.POSITIVE_INFINITY },
    { totalTokens: -50 },
    { inputTokens: -10, outputTokens: -20 },
    { totalTokens: Number.NEGATIVE_INFINITY, inputTokens: 3, outputTokens: 4 },
  ];
  run = startWorkflow({
    script: script(`await agent("one")
return { spent: budget.spent(), remaining: budget.remaining(), total: budget.total }`),
    budgetTotal: 100,
    agentPort: {
      async agent() {
        return { status: "ok", value: "x", usage: { totalTokens: 5 } };
      },
    },
    hooks: {
      onAgentEnd: () => {
        for (const usage of recorded) run?.recordUsage(usage);
      },
    },
  });
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(result.value).toEqual({ spent: 12, remaining: 88, total: 100 });
});

it("DW-01: waits for agents started by guest microtask chains before completing", async () => {
  const bStarted = deferred<void>();
  const bGate = deferred<void>();
  const endings: string[] = [];
  const run = startWorkflow({
    script: script(`agent("A").then(() => agent("B"))\nreturn "done"`),
    budgetTotal: 1_000,
    agentPort: {
      async agent(request) {
        if (request.prompt === "A") {
          return { status: "ok", value: "a", usage: { totalTokens: 1 } };
        }
        bStarted.resolve();
        await bGate.promise;
        return { status: "ok", value: "b", usage: { totalTokens: 2 } };
      },
    },
    hooks: { onAgentEnd: (event) => endings.push(event.prompt) },
  });
  await bStarted.promise;
  let resolved = false;
  void run.result.then(() => {
    resolved = true;
  });
  for (let index = 0; index < 100; index += 1) await Promise.resolve();
  expect(resolved).toBe(false);
  bGate.resolve();
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(result.value).toBe("done");
  const agents = result.journal.filter((entry) => entry.kind === "agent");
  expect(agents.map((entry) => entry.prompt)).toEqual(["A", "B"]);
  expect(agents.find((entry) => entry.prompt === "B")).toMatchObject({
    status: "completed",
    outcome: "ok",
    usage: { totalTokens: 2 },
  });
  expect(endings).toEqual(["A", "B"]);
});

it("DW-01: nested finalize also waits for agents started by guest microtasks", async () => {
  const bStarted = deferred<void>();
  const bGate = deferred<void>();
  const run = startWorkflow({
    script: script(`return await workflow("inner", {})`),
    budgetTotal: 1_000,
    agentPort: {
      async agent(request) {
        if (request.prompt === "A") {
          return { status: "ok", value: "a", usage: { totalTokens: 1 } };
        }
        bStarted.resolve();
        await bGate.promise;
        return { status: "ok", value: "b", usage: { totalTokens: 2 } };
      },
    },
    loadWorkflow: {
      async load() {
        return {
          script: `export const meta = { name: "inner", description: "inner" }\nagent("A").then(() => agent("B"))\nreturn "inner-done"`,
        };
      },
    },
  });
  await bStarted.promise;
  let resolved = false;
  void run.result.then(() => {
    resolved = true;
  });
  for (let index = 0; index < 100; index += 1) await Promise.resolve();
  expect(resolved).toBe(false);
  bGate.resolve();
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(result.value).toBe("inner-done");
  const agents = result.journal.filter((entry) => entry.kind === "agent");
  expect(agents.map((entry) => entry.prompt)).toEqual(["A", "B"]);
  expect(agents.find((entry) => entry.prompt === "B")?.status).toBe("completed");
});

it("DW-02: deadline cancels a stuck agent when the guest loop is interrupted", async () => {
  let signal: AbortSignal | undefined;
  const run = startWorkflow({
    script: script(`void agent("stuck"); while (true) {}`),
    deadlineMs: 50,
    agentPort: {
      agent(request) {
        signal = request.signal;
        return new Promise<AgentOutcome>(() => {});
      },
    },
  });
  const outcome = await Promise.race([run.result, sleep(1_000).then(() => "pending" as const)]);
  expect(outcome).not.toBe("pending");
  if (outcome === "pending") return;
  expect(outcome.status).toBe("failed");
  expect(outcome.error?.message).toMatch(/interrupt/);
  expect(signal?.aborted).toBe(true);
});

it("DW-02: deadline during finalize releases a never-settling agent within bounded grace", async () => {
  let signal: AbortSignal | undefined;
  const started = deferred<void>();
  const run = startWorkflow({
    script: script(`void agent("stuck"); throw new Error("boom")`),
    deadlineMs: 50,
    agentPort: {
      agent(request) {
        signal = request.signal;
        started.resolve();
        return new Promise<AgentOutcome>(() => {});
      },
    },
  });
  await started.promise;
  const outcome = await Promise.race([run.result, sleep(1_000).then(() => "pending" as const)]);
  expect(outcome).not.toBe("pending");
  if (outcome === "pending") return;
  expect(outcome.status).toBe("failed");
  expect(outcome.error).toBeDefined();
  expect(signal?.aborted).toBe(true);
});

it("DW-02: deadline wakes an awaited never-settling agent instead of hanging", async () => {
  let signal: AbortSignal | undefined;
  const run = startWorkflow({
    script: script(`return await agent("stuck")`),
    deadlineMs: 50,
    agentPort: {
      agent(request) {
        signal = request.signal;
        return new Promise<AgentOutcome>(() => {});
      },
    },
  });
  const outcome = await Promise.race([run.result, sleep(1_000).then(() => "pending" as const)]);
  expect(outcome).not.toBe("pending");
  if (outcome === "pending") return;
  expect(outcome.status).toBe("failed");
  expect(outcome.error?.message).toMatch(/interrupt/);
  expect(signal?.aborted).toBe(true);
});

it("DW-02: stop returns within bounded grace when a nested loader ignores abort", async () => {
  const loaderStarted = deferred<void>();
  const run = startWorkflow({
    script: script(`return await workflow("inner", {})`),
    agentPort: textPort().port,
    loadWorkflow: {
      load(_ref, signal) {
        loaderStarted.resolve();
        expect(signal.aborted).toBe(false);
        return new Promise<never>(() => {});
      },
    },
  });
  await loaderStarted.promise;
  run.stop();
  const outcome = await Promise.race([run.result, sleep(1_000).then(() => "pending" as const)]);
  expect(outcome).not.toBe("pending");
  if (outcome === "pending") return;
  expect(outcome.status).toBe("stopped");
});

it("DW-03: invalid schema patterns fail structurally with journal, usage and hooks preserved", async () => {
  const endings: string[] = [];
  const result = await runWorkflow({
    script: script(
      `return await agent("invalid-pattern", { schema: { type: "object", additionalProperties: { pattern: "(" } } })`,
    ),
    budgetTotal: 100,
    idleExecutionLimitMs: 100,
    agentPort: {
      async agent() {
        return { status: "ok", value: { x: "y" }, usage: { totalTokens: 5 } };
      },
    },
    hooks: { onAgentEnd: (event) => endings.push(event.prompt) },
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toMatch(/schema validation/);
  const agentEntry = result.journal.find((entry) => entry.kind === "agent");
  expect(agentEntry?.status).toBe("failed");
  expect(agentEntry?.error).toMatch(/pattern|regular expression/);
  expect(agentEntry?.usage).toEqual({ totalTokens: 5 });
  expect(endings).toEqual(["invalid-pattern"]);
});

it("DW-04: resume wakes a paused wait and re-arms idle watchdog and deadline", async () => {
  for (const timing of [{ idleExecutionLimitMs: 50 }, { deadlineMs: 50 }] as const) {
    const run = startWorkflow({
      script: script(`await new Promise(() => {})`),
      agentPort: textPort().port,
      ...timing,
    });
    run.pause();
    expect(run.state, JSON.stringify(timing)).toBe("paused");
    await sleep(80);
    expect(run.state, JSON.stringify(timing)).toBe("paused");
    run.resume();
    const outcome = await Promise.race([run.result, sleep(300).then(() => "pending" as const)]);
    expect(outcome, JSON.stringify(timing)).not.toBe("pending");
    if (outcome === "pending") continue;
    expect(outcome.status, JSON.stringify(timing)).toBe("failed");
    expect(outcome.error?.message, JSON.stringify(timing)).toMatch(/interrupt/);
  }
});

it("DW-01: finalize quiesce guard preserves its explicit error instead of interrupted", async () => {
  const chain = Array.from({ length: 8 }, (_, index) => `agent("A${index}")`).reduce(
    (left, right) => `${left}.then(() => ${right})`,
  );
  const result = await runWorkflow({
    script: script(`${chain}\nreturn "done"`),
    agentPort: textPort().port,
    finalizeQuiesceLimit: 2,
  });
  expect(result.status).toBe("failed");
  expect(result.error?.message).toBe("workflow finalize did not quiesce");
  expect(result.error?.message).not.toMatch(/interrupted/);
});

it("DW-02: clears scheduler and host cancellation timers before run.result resolves", async () => {
  const timeoutCount = () =>
    process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
  const baseline = timeoutCount();
  const run = startWorkflow({
    script: script(`void agent("stuck"); while (true) {}`),
    deadlineMs: 30,
    agentPort: {
      agent() {
        return new Promise<AgentOutcome>(() => {});
      },
    },
  });
  const result = await run.result;
  expect(result.status).toBe("failed");
  expect(timeoutCount()).toBe(baseline);

  const started = deferred<void>();
  const run2 = startWorkflow({
    script: script(`return await agent("stuck")`),
    agentPort: {
      agent() {
        started.resolve();
        return new Promise<AgentOutcome>(() => {});
      },
    },
  });
  await started.promise;
  run2.stop();
  const result2 = await run2.result;
  expect(result2.status).toBe("stopped");
  expect(timeoutCount()).toBe(baseline);
});

it("DW-02: a deadline beyond the 32-bit timer limit does not interrupt early", async () => {
  const run = startWorkflow({
    script: script(`await new Promise(() => {})`),
    deadlineMs: 2_147_483_647 + 60_000,
    agentPort: textPort().port,
  });
  const outcome = await Promise.race([
    run.result.then(() => "done" as const),
    sleep(80).then(() => "pending" as const),
  ]);
  expect(outcome).toBe("pending");
  run.stop();
  const result = await run.result;
  expect(result.status).toBe("stopped");
});

it("DW-04: resume before the deadline re-arms the deadline timer", async () => {
  const run = startWorkflow({
    script: script(`await new Promise(() => {})`),
    deadlineMs: 120,
    agentPort: textPort().port,
  });
  run.pause();
  await sleep(20);
  run.resume();
  const outcome = await Promise.race([run.result, sleep(400).then(() => "pending" as const)]);
  expect(outcome).not.toBe("pending");
  if (outcome === "pending") return;
  expect(outcome.status).toBe("failed");
  expect(outcome.error?.message).toMatch(/interrupt/);
});

it("DW-03: rejects BigInt and cyclic agent values without losing settlement", async () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const malformed of [1n, cyclic]) {
    const endings: string[] = [];
    const result = await runWorkflow({
      script: script(
        `let caught = null\ntry { await agent("weird") } catch (error) { caught = error.message }\nreturn caught`,
      ),
      agentPort: {
        async agent() {
          return { status: "ok", value: malformed as never, usage: { totalTokens: 4 } };
        },
      },
      idleExecutionLimitMs: 100,
      hooks: { onAgentEnd: (event) => endings.push(event.prompt) },
    });
    expect(result.status).toBe("completed");
    expect(String(result.value)).toMatch(/JSON-serializable/);
    const entry = result.journal.find((item) => item.kind === "agent");
    expect(entry?.status).toBe("failed");
    expect(entry?.usage).toEqual({ totalTokens: 4 });
    expect(endings).toEqual(["weird"]);
  }
});
