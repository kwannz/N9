// 职责：P73-3 对齐用例集：stallMs、budget、workflow()、暂停与继续各一条行为用例。
// 边界：停滞重启与用量上限的宿主实现由 apps/server 的用例覆盖；这里断言脚本接口的可观察语义。
// 不变量：stallMs 原样送到宿主；预算到顶后每次 agent() 抛错；嵌套共享并发/计数/预算/中止；
//          暂停期间不启动新代理，继续后补上。
import { expect, it } from "vite-plus/test";
import { startWorkflow, runWorkflow } from "../runtime.ts";
import { parityScript, runParity } from "./harness.ts";

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
};

const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

it("stallMs | 原样转发，宿主报停滞时 agent() 以 rejection 到达脚本", async () => {
  let stallMs: unknown;
  const result = await runParity(
    `let message = ""
try {
  await agent("stuck", { stallMs: 2500 })
} catch (error) {
  message = error.message
}
return message`,
    {
      agentPort: {
        async agent(request) {
          stallMs = request.options.stallMs;
          return {
            status: "error",
            message: "stalled: the agent kept stalling; gave up after 6 attempts",
          };
        },
      },
    },
  );
  expect(stallMs).toBe(2500);
  expect(result.status).toBe("completed");
  expect(result.value).toMatch(/^stalled:/);
});

it("budget | remaining 可读，到顶后每次 agent() 抛错（包括失败调用上报的用量）", async () => {
  const result = await runParity(
    `const first = budget.remaining()
const failing = await agent("failing")
const afterFailure = { spent: budget.spent(), remaining: budget.remaining() }
let refused = ""
try { await agent("refused") } catch (error) { refused = error.message }
return { first, failing, afterFailure, refused }`,
    {
      budgetTotal: 10,
      agentPort: {
        async agent() {
          return { status: "error", message: "boom", usage: { totalTokens: 10 } };
        },
      },
    },
  );
  // The failing call rejects, so the script stops before reading afterFailure; assert the throw.
  expect(result.status).toBe("failed");
  expect(result.error?.message).toContain("boom");

  const caught = await runParity(
    `const outcomes = []
try { await agent("failing") } catch (error) { outcomes.push(error.message) }
const after = { spent: budget.spent(), remaining: budget.remaining() }
try { await agent("refused-one") } catch (error) { outcomes.push(error.message) }
try { await agent("refused-two") } catch (error) { outcomes.push(error.message) }
return { outcomes, after }`,
    {
      budgetTotal: 10,
      agentPort: {
        async agent() {
          return { status: "error", message: "boom", usage: { totalTokens: 10 } };
        },
      },
    },
  );
  const value = caught.value as { outcomes: string[]; after: { spent: number; remaining: number } };
  expect(value.after).toEqual({ spent: 10, remaining: 0 });
  expect(value.outcomes.slice(1)).toEqual([
    expect.stringContaining("budget exhausted: spent 10 of 10"),
    expect.stringContaining("budget exhausted: spent 10 of 10"),
  ]);
});

it("budget | 重放把缓存用量记账，续跑不会越过上限", async () => {
  const source = parityScript(
    `await agent("one")
let refused = ""
try { await agent("two") } catch (error) { refused = error.message }
return { spent: budget.spent(), refused }`,
  );
  const first = await runWorkflow({
    script: source,
    budgetTotal: 4,
    agentPort: {
      async agent() {
        return { status: "ok", value: "x", usage: { totalTokens: 4 } };
      },
    },
  });
  expect(first.status).toBe("completed");

  let calls = 0;
  const replay = await runWorkflow({
    script: source,
    budgetTotal: 4,
    replayJournal: first.journal,
    agentPort: {
      async agent() {
        calls += 1;
        return { status: "ok", value: "x", usage: { totalTokens: 4 } };
      },
    },
  });
  expect(replay.value).toEqual(first.value);
  expect((replay.value as { refused: string }).refused).toContain("budget exhausted: spent 4 of 4");
  expect(calls).toBe(0);
});

it("workflow() | 嵌套子运行共享父运行的并发、计数与预算", async () => {
  let active = 0;
  let maxActive = 0;
  const result = await runParity(
    `const parent = await parallel([0, 1, 2].map((index) => () => agent("p" + index)))
const nested = await workflow("inner", {})
return { parent, nested, spent: budget.spent() }`,
    {
      maxConcurrency: 1,
      budgetTotal: 5,
      loadWorkflow: {
        async load() {
          return {
            script: parityScript(
              `return await parallel([0, 1].map((index) => () => agent("n" + index)))`,
            ),
          };
        },
      },
      agentPort: {
        async agent(request) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await flush();
          active -= 1;
          return { status: "ok", value: `echo:${request.prompt}`, usage: { totalTokens: 1 } };
        },
      },
    },
  );
  expect(result.status).toBe("completed");
  expect(maxActive).toBe(1);
  expect(result.agentCalls).toBe(5);
  const value = result.value as { parent: string[]; nested: string[]; spent: number };
  expect(value.parent).toEqual(["echo:p0", "echo:p1", "echo:p2"]);
  expect(value.nested).toEqual(["echo:n0", "echo:n1"]);
  expect(value.spent).toBe(5);
});

it("workflow() | 嵌套代理越过父预算时拒绝启动，并按共享预算记账", async () => {
  const result = await runParity(
    `const nested = await workflow("inner", {})
let parentRefused = ""
try { await agent("parent-over") } catch (error) { parentRefused = error.message }
return { nested, parentRefused, spent: budget.spent() }`,
    {
      budgetTotal: 2,
      loadWorkflow: {
        async load() {
          return {
            script: parityScript(
              `return await parallel([0, 1].map((index) => () => agent("n" + index)))`,
            ),
          };
        },
      },
      agentPort: {
        async agent(request) {
          return { status: "ok", value: `echo:${request.prompt}`, usage: { totalTokens: 1 } };
        },
      },
    },
  );
  const value = result.value as { parentRefused: string; spent: number; nested: string[] };
  expect(result.status).toBe("completed");
  expect(value.nested).toEqual(["echo:n0", "echo:n1"]);
  expect(value.spent).toBe(2);
  expect(value.parentRefused).toContain("budget exhausted: spent 2 of 2");
});

it("暂停与继续 | 暂停期间不启动新代理，继续后按顺序补上并完成", async () => {
  const started: string[] = [];
  const firstStarted = deferred();
  const oneGate = deferred();
  const run = startWorkflow({
    script: parityScript(
      `return await parallel([() => agent("one"), () => agent("two"), () => agent("three")])`,
    ),
    maxConcurrency: 1,
    agentPort: {
      async agent(request) {
        started.push(request.prompt);
        if (request.prompt === "one") {
          firstStarted.resolve();
          await oneGate.promise;
        }
        return { status: "ok", value: request.prompt };
      },
    },
  });
  await firstStarted.promise;
  run.pause();
  expect(run.state).toBe("paused");
  oneGate.resolve();
  await flush();
  await flush();
  // The script may register the next agent() while paused; the host must not start it.
  expect(started).toEqual(["one"]);
  run.resume();
  const result = await run.result;
  expect(result.status).toBe("completed");
  expect(started).toEqual(["one", "two", "three"]);
  expect(result.value).toEqual(["one", "two", "three"]);
});
