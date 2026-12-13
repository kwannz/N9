// 职责：确定性属性测试，覆盖「同脚本同输入两次重放调用序列一致」的全称规约。
// 边界：fast-check 不在依赖树里（见 package.json），改用固定种子 LCG 生成骨架与替身结果。
// 不变量：重放的宿主调用序列与首次运行一致，且重放不调用代理端口。
import { expect, it } from "vite-plus/test";
import { runWorkflow, type DynamicWorkflowRunResult } from "./runtime.ts";
import type { AgentOutcome, AgentRequest } from "./hooks.ts";

const META = `export const meta = { name: "property", description: "deterministic skeleton" }\n`;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

interface Skeleton {
  readonly body: string;
  readonly salt: number;
}

function makeSkeleton(seed: number): Skeleton {
  const random = seededRandom(seed);
  const pick = (minimum: number, maximum: number): number =>
    minimum + Math.floor(random() * (maximum - minimum + 1));
  const sequential = pick(1, 3);
  const thunks = pick(1, 4);
  const items = pick(1, 4);
  const stages = pick(1, 2);
  const thunkList = Array.from(
    { length: thunks },
    (_, index) => `() => agent("par:${index}")`,
  ).join(", ");
  const itemList = Array.from({ length: items }, (_, index) => `"item:${index}"`).join(", ");
  const pipelineStages = Array.from(
    { length: stages },
    (_, stage) => `(previous) => agent("stage${stage}:" + previous)`,
  ).join(", ");
  const sequence = Array.from(
    { length: sequential },
    (_, index) => `await agent("seq:${index}")`,
  ).join("\n");
  return {
    salt: pick(1, 1_000_000),
    body: `${sequence}
const parallelValues = await parallel([${thunkList}])
const pipelineValues = await pipeline([${itemList}], ${pipelineStages})
return { parallelValues, pipelineValues }`,
  };
}

function deterministicPort(salt: number): {
  readonly calls: string[];
  readonly port: { agent(request: AgentRequest): Promise<AgentOutcome> };
} {
  const calls: string[] = [];
  return {
    calls,
    port: {
      async agent(request) {
        calls.push(request.prompt);
        return { status: "ok", value: `${salt}:${request.prompt}` };
      },
    },
  };
}

function agentPrompts(result: DynamicWorkflowRunResult): string[] {
  return result.journal
    .filter((entry) => entry.kind === "agent")
    .map((entry) => entry.prompt ?? "");
}

it("two replays of a generated skeleton produce the same call sequence", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const skeleton = makeSkeleton(seed);
    const script = `${META}${skeleton.body}`;
    const firstPort = deterministicPort(skeleton.salt);
    const first = await runWorkflow({ script, agentPort: firstPort.port, maxConcurrency: 3 });
    expect(first.status, `seed ${seed}`).toBe("completed");

    const replayOnePort = deterministicPort(0);
    const replayOne = await runWorkflow({
      script,
      replayJournal: first.journal,
      agentPort: replayOnePort.port,
      maxConcurrency: 3,
    });
    const replayTwoPort = deterministicPort(0);
    const replayTwo = await runWorkflow({
      script,
      replayJournal: first.journal,
      agentPort: replayTwoPort.port,
      maxConcurrency: 3,
    });

    expect(replayOne.status, `seed ${seed}`).toBe("completed");
    expect(replayTwo.status, `seed ${seed}`).toBe("completed");
    expect(replayOnePort.calls, `seed ${seed}`).toEqual([]);
    expect(replayTwoPort.calls, `seed ${seed}`).toEqual([]);
    expect(replayOne.value, `seed ${seed}`).toEqual(first.value);
    expect(replayTwo.value, `seed ${seed}`).toEqual(first.value);
    expect(agentPrompts(replayOne), `seed ${seed}`).toEqual(agentPrompts(replayTwo));
    expect(agentPrompts(replayOne), `seed ${seed}`).toEqual(agentPrompts(first));
  }
});

it("two fresh runs of the same skeleton agree on the call sequence", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const skeleton = makeSkeleton(seed);
    const script = `${META}${skeleton.body}`;
    const one = await runWorkflow({
      script,
      agentPort: deterministicPort(7).port,
      maxConcurrency: 3,
    });
    const two = await runWorkflow({
      script,
      agentPort: deterministicPort(7).port,
      maxConcurrency: 3,
    });
    expect(agentPrompts(one), `seed ${seed}`).toEqual(agentPrompts(two));
    expect(one.value, `seed ${seed}`).toEqual(two.value);
  }
});
