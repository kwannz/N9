// 职责：P73-1 的代理端口接线：停滞重来、用量上限等待与三类终止原因必须真的走到 agent()。
// 边界：替身 WorkflowAgents 只实现 start/result/interrupt；不启动真实线程或 provider。
// 不变量：停滞固定 6 次尝试后报 stalled；用量上限等满两次后第三次报 usage_limit；
//          正常完成时才报 ok，且子线程登记与注销各一次。
import { assert, it } from "@effect/vitest";
import type { RuntimeMode } from "@t4tools/contracts";
import type { AgentRequest } from "@t4tools/dynamic-workflow/hooks";
import * as Effect from "effect/Effect";

import { WorkflowAgents, type AgentResult } from "../workflows/WorkflowAgents.ts";
import { makeAgentPort, type AgentPortOptions } from "./agentPort.ts";
import { UsageLimitGate } from "./usageLimit.ts";

interface FakeTurnInput {
  readonly key: string;
  readonly title: string;
  readonly prompt: string;
  readonly launch?: { readonly runtimeMode?: RuntimeMode };
}

const makeFakeAgents = (
  result: (turn: {
    readonly threadId: string;
    readonly turnId: string;
  }) => Effect.Effect<AgentResult>,
) => {
  const starts: FakeTurnInput[] = [];
  const interrupts: string[] = [];
  const service = WorkflowAgents.of({
    start: (input: FakeTurnInput) => {
      starts.push(input);
      const index = starts.length;
      return Effect.succeed({ threadId: `child-${index}`, turnId: `turn-${index}` });
    },
    result: (turn: { readonly threadId: string; readonly turnId: string }) => result(turn),
    interrupt: (target: { readonly threadId: string }) => {
      interrupts.push(target.threadId);
      return Effect.succeed("stopped" as const);
    },
    report: () => Effect.succeed({}),
  } as never);
  return { service, starts, interrupts };
};

const request = (signal: AbortSignal): AgentRequest => ({
  prompt: "work",
  options: {},
  line: 2,
  signal,
});

const optionsOf = (
  agents: ReturnType<typeof makeFakeAgents>,
  extra: Partial<AgentPortOptions> = {},
): AgentPortOptions => ({
  agents: agents.service,
  runId: "run-1",
  runName: "audit",
  projectId: "project-1",
  parentThreadId: "parent-1",
  runtimeMode: "full-access",
  model: { instanceId: "claude-default", model: "claude-sonnet" },
  ...extra,
});

it("restarts a stalled agent five times and then reports stalled", async () => {
  const agents = makeFakeAgents(() => Effect.never);
  const endings: string[] = [];
  const port = makeAgentPort(
    optionsOf(agents, {
      stall: {
        windowMs: 5,
        intervalMs: 1,
        probe: () => Effect.succeed({ activity: false, waitingOnTool: false }),
      },
      hooks: {
        childStarted: () => endings.push("started"),
        childEnded: () => endings.push("ended"),
      },
    }),
  );
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") {
    assert.match(outcome.message, /^stalled: /);
    assert.match(outcome.message, /after 6 attempts/);
  }
  assert.strictEqual(agents.starts.length, 6);
  assert.strictEqual(agents.interrupts.length, 6);
  assert.deepStrictEqual(
    agents.starts.map((start) => start.title),
    [
      "audit: agent",
      "audit: agent (retry 1)",
      "audit: agent (retry 2)",
      "audit: agent (retry 3)",
      "audit: agent (retry 4)",
      "audit: agent (retry 5)",
    ],
  );
  // Every started child was also unregistered, retries included.
  assert.strictEqual(endings.filter((entry) => entry === "started").length, 6);
  assert.strictEqual(endings.filter((entry) => entry === "ended").length, 6);
});

it("waits through two usage limits and reports usage_limit on the third", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({ ending: "failed", detail: "failed", reply: "" }),
  );
  const past = "1970-01-01T00:00:00.000Z";
  const port = makeAgentPort(
    optionsOf(agents, {
      usageLimit: {
        gate: new UsageLimitGate(),
        detect: () => Effect.succeed({ resetAt: past }),
      },
    }),
  );
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") {
    assert.match(outcome.message, /^usage_limit: /);
    assert.match(outcome.message, /already waited 2 times/);
  }
  assert.strictEqual(agents.starts.length, 3);
  assert.strictEqual(agents.interrupts.length, 0);
});

it("does not wait for a reset more than 24 hours away", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({ ending: "failed", detail: "failed", reply: "" }),
  );
  const far = "2999-01-01T00:00:00.000Z";
  const port = makeAgentPort(
    optionsOf(agents, {
      usageLimit: {
        gate: new UsageLimitGate(),
        detect: () => Effect.succeed({ resetAt: far }),
      },
    }),
  );
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") assert.match(outcome.message, /^usage_limit: .*24 hours/);
  assert.strictEqual(agents.starts.length, 1);
});

it("honors a narrower script-requested runtime mode outside worktrees and never widens", async () => {
  const narrowed = makeFakeAgents(() =>
    Effect.succeed({ ending: "completed", detail: "", reply: "done" }),
  );
  const narrowPort = makeAgentPort(optionsOf(narrowed, { runtimeMode: "full-access" }));
  await narrowPort.agent({
    ...request(new AbortController().signal),
    options: { runtimeMode: "approval-required" },
  });
  assert.strictEqual(narrowed.starts[0]?.launch?.runtimeMode, "approval-required");

  const widened = makeFakeAgents(() =>
    Effect.succeed({ ending: "completed", detail: "", reply: "done" }),
  );
  const cappedPort = makeAgentPort(optionsOf(widened, { runtimeMode: "approval-required" }));
  await cappedPort.agent({
    ...request(new AbortController().signal),
    options: { runtimeMode: "full-access" },
  });
  assert.strictEqual(widened.starts[0]?.launch?.runtimeMode, "approval-required");
});

it("keeps restart ports' keys separate from the first port's sequence", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({ ending: "completed", detail: "", reply: "done" }),
  );
  const first = makeAgentPort(optionsOf(agents));
  const restarted = makeAgentPort(optionsOf(agents, { keyNamespace: "restart-1" }));
  await first.agent(request(new AbortController().signal));
  await restarted.agent(request(new AbortController().signal));
  assert.strictEqual(agents.starts[0]?.key, "run-1/agent/1");
  assert.strictEqual(agents.starts[1]?.key, "run-1/restart-1/agent/1");
});

it("reports provider failures as the error reason and keeps the line number", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({ ending: "failed", detail: "crashed", reply: "" }),
  );
  const port = makeAgentPort(optionsOf(agents));
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") {
    assert.match(outcome.message, /^error: its turn failed: crashed \(script line 2\)/);
  }
});

it("returns a successful turn with its usage and no retry marker", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({
      ending: "completed",
      detail: "",
      reply: "done",
      usage: { turns: 1, inputTokens: 2, outputTokens: 3 },
    }),
  );
  const port = makeAgentPort(optionsOf(agents));
  const outcome = await port.agent(request(new AbortController().signal));
  assert.deepStrictEqual(outcome, {
    status: "ok",
    value: "done",
    usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
  });
  assert.strictEqual(agents.starts.length, 1);
  assert.strictEqual(agents.starts[0]?.title, "audit: agent");
});

it("falls back to the thread's model once when the script names an unresolvable model", async () => {
  const starts: Array<{
    readonly model?: { readonly instanceId: string; readonly model: string };
  }> = [];
  const notes: string[] = [];
  const agents = WorkflowAgents.of({
    start: (input: {
      readonly model?: { readonly instanceId: string; readonly model: string };
    }) => {
      starts.push(input);
      return starts.length === 1
        ? Effect.fail("model not found")
        : Effect.succeed({ threadId: "child-2", turnId: "turn-2" });
    },
    result: () => Effect.succeed({ ending: "completed", detail: "", reply: "done" }),
    interrupt: () => Effect.succeed("stopped" as const),
    report: () => Effect.succeed({}),
  } as never);
  const port = makeAgentPort({
    ...optionsOf(makeFakeAgents(() => Effect.never)),
    agents,
    hooks: { note: (message) => notes.push(message) },
  });
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { model: "opus-tier" },
  });
  assert.strictEqual(outcome.status, "ok");
  assert.strictEqual(starts.length, 2);
  assert.deepStrictEqual(starts[0]?.model, { instanceId: "claude-default", model: "opus-tier" });
  assert.deepStrictEqual(starts[1]?.model, {
    instanceId: "claude-default",
    model: "claude-sonnet",
  });
  assert.match(notes[0] ?? "", /opus-tier.*thread's model/);
});
