// 职责：I30/I36 属性测试：任意用量序列下预算上限恒成立，嵌套子运行共享父运行的并发与计数。
// 边界：fast-check 不在依赖树里（见 package.json），沿用固定种子 LCG 生成用量与并行形状。
// 不变量：已花用量到顶后每次 agent() 都抛错；不上报用量时 total 为 null；
//          嵌套代理计入父运行的活跃数与 agentCalls。
import { expect, it } from "vite-plus/test";
import { runWorkflow, startWorkflow } from "./runtime.ts";
import type { AgentOutcome, AgentUsage } from "./hooks.ts";

const META = `export const meta = { name: "budget-property", description: "budget and nesting" }\n`;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const script = (body: string): string => `${META}${body}`;

const usageScript = (count: number): string =>
  script(`const outcomes = []
for (let index = 0; index < ${count}; index += 1) {
  const before = budget.spent()
  const remaining = budget.remaining()
  try {
    await agent("a" + index)
    outcomes.push({ index, before, remaining, ok: true })
  } catch (error) {
    outcomes.push({ index, before, remaining, ok: false, message: error.message })
  }
}
return { outcomes, total: budget.total, spent: budget.spent(), remaining: budget.remaining() }`);

interface UsageSequence {
  readonly usages: ReadonlyArray<number | undefined>;
  readonly total: number;
  readonly salt: number;
}

function makeUsageSequence(seed: number): UsageSequence {
  const random = seededRandom(seed);
  const count = 1 + Math.floor(random() * 8);
  // 有预算的运行必须拿到用量；无用量路径由下方专门的用例覆盖。
  const usages = Array.from({ length: count }, () => Math.floor(random() * 6));
  const totals = [3, 7, 11, 17, 23];
  return {
    usages,
    total: totals[Math.floor(random() * totals.length)] ?? 7,
    salt: seed,
  };
}

function usagePort(usages: ReadonlyArray<number | undefined>) {
  let call = 0;
  const prompts: string[] = [];
  return {
    prompts,
    port: {
      async agent(request: { readonly prompt: string }): Promise<AgentOutcome> {
        prompts.push(request.prompt);
        const tokens = usages[call];
        call += 1;
        if (tokens === undefined) return { status: "ok", value: `echo:${request.prompt}` };
        const usage: AgentUsage = { totalTokens: tokens };
        return { status: "ok", value: `echo:${request.prompt}`, usage };
      },
    },
  };
}

it("every agent() after the spent budget reaches the total throws, for any usage sequence", async () => {
  for (let seed = 1; seed <= 24; seed += 1) {
    const sequence = makeUsageSequence(seed);
    const source = usageScript(sequence.usages.length);
    const run = usagePort(sequence.usages);
    const result = await runWorkflow({
      script: source,
      budgetTotal: sequence.total,
      agentPort: run.port,
    });
    expect(result.status, `seed ${seed}`).toBe("completed");
    const value = result.value as {
      outcomes: Array<{ before: number; remaining: number | null; ok: boolean; message?: string }>;
      spent: number;
      total: number;
    };
    expect(value.total, `seed ${seed}`).toBe(sequence.total);
    for (const outcome of value.outcomes) {
      const expectedOk = outcome.before < sequence.total;
      expect(outcome.ok, `seed ${seed} call ${outcome.before}`).toBe(expectedOk);
      expect(outcome.remaining, `seed ${seed} call ${outcome.before}`).toBe(
        Math.max(0, sequence.total - outcome.before),
      );
      if (!expectedOk) expect(outcome.message ?? "", `seed ${seed}`).toMatch(/budget exhausted/);
    }
    // The reported spend is exactly what the successful calls reported.
    expect(value.spent, `seed ${seed}`).toBe(
      sequence.usages
        .slice(0, value.outcomes.filter((outcome) => outcome.ok).length)
        .reduce((sum: number, usage) => sum + (usage ?? 0), 0),
    );
  }
});

it("reports budget.total null when the provider reports no usage and no instruction is set", async () => {
  const untracked = await runWorkflow({
    script: usageScript(3),
    agentPort: usagePort([undefined, undefined, undefined]).port,
  });
  const value = untracked.value as {
    outcomes: Array<{ ok: boolean }>;
    total: number | null;
    spent: number;
    remaining: number | null;
  };
  expect(value.total).toBeNull();
  expect(value.spent).toBe(0);
  expect(value.remaining).toBeNull();
  expect(value.outcomes.every((outcome) => outcome.ok)).toBe(true);

  // 声明了预算却拿不到用量：连续三次（P73 兜底阈值）后把 total 改成 null 并说明指令不生效，
  // 而不是让循环跑到 agent 调用上限，也不是让脚本从此失败。
  for (let seed = 1; seed <= 8; seed += 1) {
    const count = 1 + (seed % 5);
    const notes: string[] = [];
    const result = await runWorkflow({
      script: usageScript(count),
      budgetTotal: 3,
      agentPort: usagePort(new Array(count).fill(undefined)).port,
      hooks: { onLog: (event) => notes.push(event.message) },
    });
    const capped = result.value as {
      outcomes: Array<{ ok: boolean; message?: string }>;
      total: number | null;
      spent: number;
      remaining: number | null;
    };
    const flipped = count >= 3;
    expect(capped.total, `seed ${seed}`).toBe(flipped ? null : 3);
    expect(capped.spent, `seed ${seed}`).toBe(0);
    expect(capped.remaining, `seed ${seed}`).toBe(flipped ? null : 3);
    expect(
      capped.outcomes.every((outcome) => outcome.ok),
      `seed ${seed}`,
    ).toBe(true);
    expect(notes, `seed ${seed}`).toHaveLength(flipped ? 1 : 0);
    if (flipped) {
      expect(notes[0], `seed ${seed}`).toMatch(/\+3 token budget .* does not apply/);
    }
  }
});

it("keeps the three-strike fail-closed backstop when a provider reports usage only sometimes", async () => {
  // 先上报过用量、随后连续三次没有：不能把 cap 悄悄放掉，保持 P73 的 fail-closed。
  const result = await runWorkflow({
    script: usageScript(5),
    budgetTotal: 3,
    agentPort: usagePort([1, undefined, undefined, undefined, undefined]).port,
  });
  const value = result.value as {
    outcomes: Array<{ ok: boolean; message?: string }>;
    total: number | null;
    spent: number;
  };
  expect(value.total).toBe(3);
  expect(value.spent).toBe(1);
  const failures = value.outcomes.filter((outcome) => !outcome.ok);
  expect(failures).toHaveLength(1);
  expect(failures[0]?.message ?? "").toMatch(/cannot be enforced/);
});

it("replays cached usage into the budget, so a resume cannot spend past the cap", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const sequence = makeUsageSequence(seed);
    const source = usageScript(sequence.usages.length);
    const first = await runWorkflow({
      script: source,
      budgetTotal: sequence.total,
      agentPort: usagePort(sequence.usages).port,
    });
    const neverCalled = usagePort(new Array(sequence.usages.length).fill(999));
    const replay = await runWorkflow({
      script: source,
      budgetTotal: sequence.total,
      replayJournal: first.journal,
      agentPort: neverCalled.port,
    });
    expect(replay.status, `seed ${seed}`).toBe("completed");
    expect(replay.value, `seed ${seed}`).toEqual(first.value);
    expect(neverCalled.prompts, `seed ${seed}`).toEqual([]);
  }
});

it("lets cached concurrent calls hit the log after a replayed sibling spends the budget", async () => {
  const source = script(`return await parallel([() => agent("a"), () => agent("b")])`);
  const first = await runWorkflow({
    script: source,
    budgetTotal: 10,
    // Both start before either spends; the default follows the machine's cores.
    maxConcurrency: 2,
    agentPort: {
      async agent(request) {
        return { status: "ok", value: `echo:${request.prompt}`, usage: { totalTokens: 10 } };
      },
    },
  });
  expect(first.status).toBe("completed");
  expect(first.value).toEqual(["echo:a", "echo:b"]);

  const neverCalled = {
    async agent() {
      throw new Error("the agent port must not run during replay");
    },
  };
  const replay = await runWorkflow({
    script: source,
    budgetTotal: 10,
    replayJournal: first.journal,
    agentPort: neverCalled,
  });
  expect(replay.status).toBe("completed");
  expect(replay.value).toEqual(first.value);
});

it("accounts nested workflow usage when its cached entry is replayed", async () => {
  const innerScript = `export const meta = { name: "inner", description: "inner" }\nreturn await agent("nested")`;
  const source = script(`let error = null
try { await workflow("inner", {}) } catch (caught) { error = caught.message }
try { await agent("post") } catch (caught) { error = caught.message }
return { error }`);
  const first = await runWorkflow({
    script: source,
    budgetTotal: 10,
    agentPort: {
      async agent(request) {
        return { status: "ok", value: request.prompt, usage: { totalTokens: 10 } };
      },
    },
    loadWorkflow: {
      async load() {
        return { script: innerScript };
      },
    },
  });
  expect(first.status).toBe("completed");
  expect((first.value as { error: string | null }).error).toMatch(/budget exhausted/);

  const replayCalls: string[] = [];
  const replay = await runWorkflow({
    script: source,
    budgetTotal: 10,
    replayJournal: first.journal,
    agentPort: {
      async agent(request) {
        replayCalls.push(request.prompt);
        return { status: "ok", value: request.prompt, usage: { totalTokens: 10 } };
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
  expect(replayCalls).toEqual([]);
});

it("does not dispatch a queued agent once another call spent the budget", async () => {
  const started: string[] = [];
  const result = await runWorkflow({
    script: script(`const first = agent("a")
const second = agent("b")
const a = await first.catch(() => null)
const b = await second.catch(() => null)
return [a, b]`),
    budgetTotal: 5,
    maxConcurrency: 1,
    agentPort: {
      async agent(request) {
        started.push(request.prompt);
        return { status: "ok", value: request.prompt, usage: { totalTokens: 5 } };
      },
    },
  });
  expect(result.status).toBe("completed");
  expect(started).toEqual(["a"]);
  expect(result.value).toEqual(["a", null]);
});

function nestedScript(input: {
  readonly parentParallel: number;
  readonly nestedParallel: number;
}): string {
  return script(`const parent = await parallel(${JSON.stringify(
    Array.from({ length: input.parentParallel }, (_, index) => index),
  )}.map((index) => () => agent("p" + index)))
const nested = await workflow("inner", { count: ${input.nestedParallel} })
return { parent, nested, spent: budget.spent(), total: budget.total }`);
}

function nestedLoader(source: string) {
  return {
    async load() {
      return { script: source };
    },
  };
}

it("counts nested workflow agents against the parent's concurrency limit and call count", async () => {
  for (let seed = 1; seed <= 16; seed += 1) {
    const random = seededRandom(seed);
    const concurrency = 1 + Math.floor(random() * 4);
    const parentParallel = 1 + Math.floor(random() * 4);
    const nestedParallel = 1 + Math.floor(random() * 4);
    const expectedAgents = parentParallel + nestedParallel;
    let active = 0;
    let maxActive = 0;
    const result = await runWorkflow({
      script: nestedScript({ parentParallel, nestedParallel }),
      maxConcurrency: concurrency,
      loadWorkflow: nestedLoader(
        script(
          `return await parallel(${JSON.stringify(
            Array.from({ length: nestedParallel }, (_, index) => index),
          )}.map((index) => () => agent("n" + index)))`,
        ),
      ),
      agentPort: {
        async agent(request) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          // A microtask is enough to overlap the scheduler's started jobs.
          await Promise.resolve();
          active -= 1;
          return { status: "ok", value: `echo:${request.prompt}` };
        },
      },
    });
    expect(result.status, `seed ${seed}`).toBe("completed");
    expect(maxActive, `seed ${seed} concurrency ${concurrency}`).toBeLessThanOrEqual(concurrency);
    expect(result.agentCalls, `seed ${seed}`).toBe(expectedAgents);
    expect(result.journal.filter((entry) => entry.kind === "agent").length, `seed ${seed}`).toBe(
      expectedAgents,
    );
    const value = result.value as { parent: unknown[]; nested: unknown[] };
    expect(value.parent.length + value.nested.length, `seed ${seed}`).toBe(expectedAgents);
  }
});

it("shares the parent budget with nested agents and stops the parent after the cap", async () => {
  const result = await runWorkflow({
    script: script(`const nested = await workflow("inner", {})
let parentError = null
try { await agent("parent-after") } catch (error) { parentError = error.message }
return { nested, parentError }`),
    budgetTotal: 5,
    loadWorkflow: nestedLoader(script(`return await agent("nested-only")`)),
    agentPort: {
      async agent(request) {
        return {
          status: "ok",
          value: `echo:${request.prompt}`,
          usage: { totalTokens: 5 },
        };
      },
    },
  });
  expect(result.status).toBe("completed");
  const value = result.value as { nested: string; parentError: string };
  expect(value.nested).toBe("echo:nested-only");
  expect(value.parentError).toMatch(/budget exhausted: spent 5 of 5/);
  // The refused call throws in the script prelude, so it is not an agent() the port sees.
  expect(result.agentCalls).toBe(1);
});

const deferred = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
};

it("aborts a nested workflow's agents with the parent run", async () => {
  const signals: boolean[] = [];
  const started = deferred();
  const observed = deferred();
  const gate = deferred();
  const run = startWorkflow({
    script: script(`return await workflow("inner", {})`),
    loadWorkflow: nestedLoader(script(`return await agent("nested-blocked")`)),
    agentPort: {
      async agent(request) {
        started.resolve();
        await gate.promise;
        signals.push(request.signal.aborted);
        observed.resolve();
        return { status: "ok", value: "never" };
      },
    },
  });
  await started.promise;
  run.stop();
  const result = await run.result;
  gate.resolve();
  await observed.promise;
  expect(result.status).toBe("stopped");
  expect(signals).toEqual([true]);
});
