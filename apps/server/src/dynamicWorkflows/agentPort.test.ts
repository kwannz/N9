// 职责：P73-1 的代理端口接线：停滞重来、用量上限等待与三类终止原因必须真的走到 agent()。
// 边界：替身 WorkflowAgents 只实现 start/result/interrupt；不启动真实线程或 provider。
// 不变量：停滞固定 6 次尝试后报 stalled；用量上限等满两次后第三次报 usage_limit；
//          正常完成时才报 ok，且子线程登记与注销各一次。
import { assert, it } from "@effect/vitest";
import type { RuntimeMode } from "@n9tools/contracts";
import type { AgentRequest } from "@n9tools/dynamic-workflow/hooks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as fc from "fast-check";

import { WorkflowAgents, type AgentReport, type AgentResult } from "../workflows/WorkflowAgents.ts";
import { makeAgentPort, type AgentPortOptions } from "./agentPort.ts";
import { UsageLimitGate } from "./usageLimit.ts";

interface FakeTurnInput {
  readonly key: string;
  readonly title: string;
  readonly prompt: string;
  readonly model?: {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
  };
  readonly launch?: {
    readonly runtimeMode?: RuntimeMode;
    readonly workspace?: { readonly type: string; readonly baseRef?: string };
  };
}

const makeFakeAgents = (
  result: (turn: {
    readonly threadId: string;
    readonly turnId: string;
  }) => Effect.Effect<AgentResult>,
  options: {
    /** 缺省模拟 provider 从未上报用量的线程，而不是上报 0。 */
    readonly report?: (target: {
      readonly threadId: string;
      readonly since?: string | undefined;
    }) => Effect.Effect<AgentReport>;
  } = {},
) => {
  const starts: FakeTurnInput[] = [];
  const interrupts: string[] = [];
  // 生产语义：interrupt 只派发中断，回合在稍后才结束；替身用 Deferred 模拟这个终态。
  const stops = new Map<string, Deferred.Deferred<void>>();
  const service = WorkflowAgents.of({
    start: (input: FakeTurnInput) =>
      Effect.gen(function* () {
        starts.push(input);
        const index = starts.length;
        const threadId = `child-${index}`;
        const stop = yield* Deferred.make<void>();
        stops.set(threadId, stop);
        return { threadId, turnId: `turn-${index}` } as never;
      }),
    result: (turn: { readonly threadId: string; readonly turnId: string }) => {
      const stop = stops.get(turn.threadId);
      return Effect.raceFirst(
        result(turn),
        (stop === undefined ? Effect.never : Deferred.await(stop)).pipe(
          Effect.map(
            () =>
              ({
                ending: "stopped" as const,
                detail: "interrupted by test",
                reply: "",
              }) as AgentResult,
          ),
        ),
      );
    },
    interrupt: (target: { readonly threadId: string }) =>
      Effect.gen(function* () {
        interrupts.push(target.threadId);
        const stop = stops.get(target.threadId);
        if (stop !== undefined) yield* Deferred.succeed(stop, undefined);
        return "stopped" as const;
      }),
    report: (target: { readonly threadId: string; readonly since?: string | undefined }) =>
      options.report === undefined ? Effect.succeed({}) : options.report(target),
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

it.effect("holds every new attempt while the run is paused", () =>
  Effect.gen(function* () {
    const agents = makeFakeAgents(() => Effect.never);
    const starts = yield* Queue.unbounded<void>();
    const waits = yield* Queue.unbounded<Deferred.Deferred<void>>();
    let paused = true;
    let startedCount = 0;
    const port = makeAgentPort(
      optionsOf(agents, {
        stall: {
          windowMs: 5,
          intervalMs: 1,
          probe: () => Effect.succeed({ activity: false, waitingOnTool: false }),
        },
        pause: {
          isPaused: () => paused,
          waitForResume: () =>
            Effect.gen(function* () {
              const gate = yield* Deferred.make<void>();
              yield* Queue.offer(waits, gate);
              yield* Deferred.await(gate);
            }),
        },
        hooks: {
          childStarted: () => {
            startedCount += 1;
            // Pause again right after the first turn starts: the stall watchdog's restart must wait.
            if (startedCount === 1) paused = true;
            Queue.offerUnsafe(starts, undefined);
          },
        },
      }),
    );

    const signal = yield* Effect.abortSignal;
    const outcomePromise = port.agent(request(signal));
    const firstWait = yield* Queue.take(waits);
    assert.strictEqual(agents.starts.length, 0, "a paused port starts no child thread");

    paused = false;
    yield* Deferred.succeed(firstWait, undefined);
    yield* Queue.take(starts);
    assert.strictEqual(agents.starts.length, 1);

    // The stall watchdog fires while paused: the retry waits instead of creating a new child.
    const secondWait = yield* Queue.take(waits);
    assert.strictEqual(agents.starts.length, 1);
    paused = false;
    yield* Deferred.succeed(secondWait, undefined);
    yield* Queue.take(starts);
    assert.strictEqual(agents.starts.length, 2);

    const outcome = yield* Effect.promise(() => outcomePromise);
    assert.strictEqual(outcome.status, "error");
    if (outcome.status === "error") assert.match(outcome.message, /^stalled: /);
    assert.strictEqual(agents.starts.length, 6);
  }),
);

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

const completed = (output?: unknown) => () =>
  Effect.succeed({
    ending: "completed" as const,
    detail: "",
    reply: "done",
    ...(output === undefined ? {} : { output: output as never }),
  });

it("passes opts.effort through only when the target model declares that level", async () => {
  const notes: string[] = [];
  const agents = makeFakeAgents(completed());
  const port = makeAgentPort(
    optionsOf(agents, {
      modelCatalog: {
        optionDescriptors: () =>
          Effect.succeed([
            {
              id: "effort",
              label: "Reasoning",
              type: "select" as const,
              options: [
                { id: "low", label: "Low" },
                { id: "high", label: "High" },
              ],
            },
          ]),
      },
      hooks: { note: (message) => notes.push(message) },
    }),
  );
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { effort: "high" },
  });
  assert.strictEqual(outcome.status, "ok");
  assert.deepStrictEqual(agents.starts[0]?.model?.options, [{ id: "effort", value: "high" }]);
  assert.deepStrictEqual(notes, []);
});

it("ignores opts.effort with a narration note when the model does not declare it", async () => {
  const notes: string[] = [];
  const agents = makeFakeAgents(completed());
  const port = makeAgentPort(
    optionsOf(agents, {
      modelCatalog: { optionDescriptors: () => Effect.undefined },
      hooks: { note: (message) => notes.push(message) },
    }),
  );
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { effort: "high" },
  });
  assert.strictEqual(outcome.status, "ok");
  assert.strictEqual(agents.starts[0]?.model?.options, undefined);
  assert.match(notes[0] ?? "", /Effort high is not offered by model claude-sonnet/);
});

it("prefixes the prompt with a project agent definition and keeps general-purpose default", async () => {
  const resolved: string[] = [];
  const agents = makeFakeAgents(completed());
  const port = makeAgentPort(
    optionsOf(agents, {
      agentTypes: {
        resolve: (name) => {
          resolved.push(name);
          return Effect.succeed(
            name === "reviewer" ? { name, body: "Be terse.", model: "reviewer-model" } : undefined,
          );
        },
      },
    }),
  );
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { agentType: "reviewer" },
  });
  assert.strictEqual(outcome.status, "ok");
  assert.strictEqual(agents.starts[0]?.prompt, "Be terse.\n\nwork");
  assert.deepStrictEqual(resolved, ["reviewer"]);
  assert.deepStrictEqual(agents.starts[0]?.model, {
    instanceId: "claude-default",
    model: "reviewer-model",
  });

  await port.agent({
    ...request(new AbortController().signal),
    options: { agentType: "general-purpose" },
  });
  assert.deepStrictEqual(
    resolved,
    ["reviewer"],
    "general-purpose is the default and resolves nothing",
  );
  assert.strictEqual(agents.starts[1]?.prompt, "work");
});

it("fails clearly for an unresolved agent type instead of running the default agent", async () => {
  const agents = makeFakeAgents(completed());
  const port = makeAgentPort(
    optionsOf(agents, { agentTypes: { resolve: () => Effect.undefined } }),
  );
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { agentType: "ghost" },
  });
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") {
    assert.match(outcome.message, /Unknown agent type "ghost".*\.claude\/agents\/ghost\.md/);
  }
  assert.strictEqual(agents.starts.length, 0);
});

it("refuses an agent type whose tool restrictions this provider cannot enforce", async () => {
  const agents = makeFakeAgents(completed());
  const port = makeAgentPort(
    optionsOf(agents, {
      agentTypes: {
        resolve: () =>
          Effect.succeed({ name: "locked", body: "Do it.", toolRestrictions: ["Read"] }),
      },
    }),
  );
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { agentType: "locked" },
  });
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") assert.match(outcome.message, /restricts its tools/);
  assert.strictEqual(agents.starts.length, 0);
});

it("returns null for a terminal provider API failure so the script continues", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({
      ending: "failed",
      detail: "failed",
      reply: "",
      failureClass: "provider_error" as const,
    }),
  );
  const port = makeAgentPort(optionsOf(agents));
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "null");
  if (outcome.status === "null") assert.match(outcome.reason ?? "", /terminal provider_error/);
});

it("keeps an unclassified failed turn as an error rather than a skip", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({
      ending: "failed",
      detail: "failed",
      reply: "",
      failureClass: "unknown" as const,
    }),
  );
  const port = makeAgentPort(optionsOf(agents));
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "error");
});

it("launches a worktree-isolated agent with the strategy and releases its child", async () => {
  const agents = makeFakeAgents(completed());
  const endings: string[] = [];
  const port = makeAgentPort(
    optionsOf(agents, {
      branch: "main",
      hooks: {
        childStarted: () => endings.push("started"),
        childEnded: () => endings.push("ended"),
      },
    }),
  );
  const requestFor = (options: AgentRequest["options"]): AgentRequest => ({
    ...request(new AbortController().signal),
    options,
  });
  await port.agent(requestFor({ isolation: "worktree" }));
  await port.agent(requestFor({}));
  assert.deepStrictEqual(agents.starts[0]?.launch?.workspace, {
    type: "worktree",
    baseRef: "main",
  });
  assert.deepStrictEqual(agents.starts[1]?.launch?.workspace, { type: "root" });
  // The run's registration is released when the turn ends; an unchanged checkout itself is
  // removed by the existing storage-cleanup path, as for delegate_task worktrees.
  assert.deepStrictEqual(endings, ["started", "ended", "started", "ended"]);
});

it("treats a turn that reported no token counts as unreported, not as zero", async () => {
  // Claude/Codex write `{turns: 1}` (usageStatus "unavailable") when they saw no usage record.
  // Booking that as a reported zero would mark the budget ever-reported and disable its cap.
  const agents = makeFakeAgents(() =>
    Effect.succeed({
      ending: "completed" as const,
      detail: "",
      reply: "done",
      usage: { turns: 1 },
    }),
  );
  const port = makeAgentPort(optionsOf(agents));
  const outcome = await port.agent(request(new AbortController().signal));
  assert.deepStrictEqual(outcome, { status: "ok", value: "done" });
});

it("sums the usage of every schema correction behind one agent call", async () => {
  let turns = 0;
  const agents = makeFakeAgents(() => {
    turns += 1;
    const first = turns === 1;
    return Effect.succeed({
      ending: "completed" as const,
      detail: "",
      reply: "done",
      output: (first ? { nope: true } : { ok: true }) as never,
      usage: { turns: 1, inputTokens: first ? 10 : 1 },
    });
  });
  const port = makeAgentPort(optionsOf(agents));
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  };
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { schema: schema as never },
  });
  assert.deepStrictEqual(outcome, {
    status: "ok",
    value: { ok: true },
    usage: { inputTokens: 11, totalTokens: 11 },
  });
});

it("keeps the spend of attempts that failed before a usage-limit retry succeeded", async () => {
  let turns = 0;
  const agents = makeFakeAgents(() => {
    turns += 1;
    return Effect.succeed(
      turns === 1
        ? ({
            ending: "failed" as const,
            detail: "usage limit",
            reply: "",
            usage: { turns: 1, inputTokens: 10 },
          } as never)
        : ({
            ending: "completed" as const,
            detail: "",
            reply: "done",
            usage: { turns: 1, inputTokens: 1 },
          } as never),
    );
  });
  const port = makeAgentPort(
    optionsOf(agents, {
      usageLimit: {
        gate: new UsageLimitGate(),
        detect: () => Effect.succeed({ resetAt: "1970-01-01T00:00:00.000Z" }),
      },
    }),
  );
  const outcome = await port.agent(request(new AbortController().signal));
  assert.deepStrictEqual(outcome, {
    status: "ok",
    value: "done",
    usage: { inputTokens: 11, totalTokens: 11 },
  });
  assert.strictEqual(agents.starts.length, 2);
});

it("reports the summed usage even after every schema correction failed", async () => {
  const agents = makeFakeAgents(() =>
    Effect.succeed({
      ending: "completed" as const,
      detail: "",
      reply: "done",
      output: { ok: "not a boolean" } as never,
      usage: { turns: 1, inputTokens: 4 },
    }),
  );
  const port = makeAgentPort(optionsOf(agents));
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  };
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { schema: schema as never },
  });
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") {
    assert.deepStrictEqual(outcome.usage, { inputTokens: 20, totalTokens: 20 });
  }
  assert.strictEqual(agents.starts.length, 5);
});

it("stops after exactly five persistently misfitting schema answers", async () => {
  const agents = makeFakeAgents(completed({ ok: "not a boolean" }));
  const port = makeAgentPort(optionsOf(agents));
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  };
  const outcome = await port.agent({
    ...request(new AbortController().signal),
    options: { schema: schema as never },
  });
  assert.strictEqual(outcome.status, "error");
  if (outcome.status === "error") {
    assert.match(outcome.message, /did not fit its schema after 5 attempts/);
  }
  assert.strictEqual(agents.starts.length, 5);
});

it("bills a stalled attempt's reported tokens before the retry succeeds", async () => {
  let calls = 0;
  const agents = makeFakeAgents(
    () =>
      Effect.suspend(() => {
        calls += 1;
        return calls === 1
          ? Effect.never
          : Effect.succeed({
              ending: "completed" as const,
              detail: "",
              reply: "done",
              usage: { turns: 1, outputTokens: 1 },
            });
      }),
    {
      report: () => Effect.succeed({ usage: { turns: 1, inputTokens: 10, outputTokens: 5 } }),
    },
  );
  const port = makeAgentPort(
    optionsOf(agents, {
      stall: {
        windowMs: 5,
        intervalMs: 1,
        probe: () => Effect.succeed({ activity: false, waitingOnTool: false }),
      },
    }),
  );
  const outcome = await port.agent(request(new AbortController().signal));
  // 10 + 5 from the stalled attempt, 1 from the completed retry.
  assert.deepStrictEqual(outcome.usage, {
    inputTokens: 10,
    outputTokens: 6,
    totalTokens: 16,
  });
  assert.strictEqual(agents.starts.length, 2);
});

it("reports the reported usage when the stall watchdog exhausts every attempt", async () => {
  const agents = makeFakeAgents(() => Effect.never, {
    report: () => Effect.succeed({ usage: { turns: 1, inputTokens: 7 } }),
  });
  const port = makeAgentPort(
    optionsOf(agents, {
      stall: {
        windowMs: 2,
        intervalMs: 1,
        maxRestarts: 2,
        probe: () => Effect.succeed({ activity: false, waitingOnTool: false }),
      },
    }),
  );
  const outcome = await port.agent(request(new AbortController().signal));
  assert.strictEqual(outcome.status, "error");
  assert.deepStrictEqual(outcome.usage, { inputTokens: 21, totalTokens: 21 });
  assert.strictEqual(agents.starts.length, 3);
  assert.strictEqual(agents.interrupts.length, 3);
});

it("∀ stalled attempts: the outcome bills exactly what each attempt reported", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          inputTokens: fc.nat({ max: 10_000 }),
          outputTokens: fc.nat({ max: 10_000 }),
        }),
        { minLength: 1, maxLength: 3 },
      ),
      async (usages) => {
        const agents = makeFakeAgents(() => Effect.never, {
          report: (target) => {
            const index = Number(target.threadId.slice("child-".length)) - 1;
            const usage = usages[index] ?? { inputTokens: 0, outputTokens: 0 };
            return Effect.succeed({
              usage: { turns: 1, ...usage },
            });
          },
        });
        const port = makeAgentPort(
          optionsOf(agents, {
            stall: {
              windowMs: 2,
              intervalMs: 1,
              maxRestarts: usages.length - 1,
              probe: () => Effect.succeed({ activity: false, waitingOnTool: false }),
            },
          }),
        );
        const outcome = await port.agent(request(new AbortController().signal));
        const expected = usages.reduce(
          (sum, usage) => sum + usage.inputTokens + usage.outputTokens,
          0,
        );
        assert.strictEqual(outcome.status, "error");
        assert.strictEqual(outcome.usage?.totalTokens, expected);
        assert.strictEqual(agents.starts.length, usages.length);
        assert.strictEqual(agents.interrupts.length, usages.length);
      },
    ),
    { numRuns: 12 },
  );
});

it("∀ missing or partial usage reports: absent counts stay absent and reported fields sum once", async () => {
  const reportCase = fc.oneof(
    fc.record({ turns: fc.constant(1), inputTokens: fc.nat({ max: 1_000 }) }),
    fc.record({ turns: fc.constant(1), outputTokens: fc.nat({ max: 1_000 }) }),
    fc.record({
      turns: fc.constant(1),
      inputTokens: fc.nat({ max: 1_000 }),
      outputTokens: fc.nat({ max: 1_000 }),
    }),
    fc.record({ turns: fc.constant(1) }),
  );
  const attemptsArb = fc.array(fc.option(reportCase, { nil: undefined }), {
    minLength: 1,
    maxLength: 3,
  });
  await fc.assert(
    fc.asyncProperty(attemptsArb, async (attempts) => {
      const agents = makeFakeAgents(() => Effect.never, {
        report: (target) => {
          const index = Number(target.threadId.slice("child-".length)) - 1;
          const usage = attempts[index];
          return Effect.succeed(usage === undefined ? {} : { usage });
        },
      });
      const port = makeAgentPort(
        optionsOf(agents, {
          stall: {
            windowMs: 2,
            intervalMs: 1,
            maxRestarts: attempts.length - 1,
            probe: () => Effect.succeed({ activity: false, waitingOnTool: false }),
          },
        }),
      );
      const outcome = await port.agent(request(new AbortController().signal));
      let inputTotal = 0;
      let outputTotal = 0;
      let hasInput = false;
      let hasOutput = false;
      let totalTokens = 0;
      let hasTokenReport = false;
      for (const attempt of attempts) {
        if (attempt === undefined) continue;
        const inputTokens = "inputTokens" in attempt ? attempt.inputTokens : undefined;
        const outputTokens = "outputTokens" in attempt ? attempt.outputTokens : undefined;
        if (inputTokens === undefined && outputTokens === undefined) continue;
        hasTokenReport = true;
        if (inputTokens !== undefined) {
          hasInput = true;
          inputTotal += inputTokens;
        }
        if (outputTokens !== undefined) {
          hasOutput = true;
          outputTotal += outputTokens;
        }
        totalTokens += (inputTokens ?? 0) + (outputTokens ?? 0);
      }
      const expectedUsage = hasTokenReport
        ? {
            ...(hasInput ? { inputTokens: inputTotal } : {}),
            ...(hasOutput ? { outputTokens: outputTotal } : {}),
            totalTokens,
          }
        : undefined;
      assert.strictEqual(outcome.status, "error");
      assert.deepStrictEqual(outcome.usage, expectedUsage);
      assert.strictEqual(agents.starts.length, attempts.length);
      assert.strictEqual(agents.interrupts.length, attempts.length);
    }),
    { numRuns: 24, seed: 0x51a7_0502 },
  );
});
