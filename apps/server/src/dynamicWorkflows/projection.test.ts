import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 测试夹具拼接本机临时路径
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import {
  OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t4tools/contracts";
import type { DynamicWorkflowRunStatus } from "@t4tools/contracts";
import { agentSignature } from "@t4tools/dynamic-workflow/journal";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

import { resultEnvelope, WorkflowProjector } from "./projection.ts";

const isSubagentCard = Schema.is(OrchestrationV2Subagent);
const SCRIPT_PATH = NodePath.join(NodeOS.tmpdir(), "script.js");

const projector = (
  writes: Array<OrchestrationV2Subagent>,
  now: () => number,
  phases: ReadonlyArray<{ readonly title: string }> = [{ title: "Find" }, { title: "Verify" }],
) =>
  new WorkflowProjector({
    transport: { send: (subagent) => writes.push(subagent) },
    run: {
      runId: "run-1",
      subagentId: "dynamic-workflow:run-1" as never,
      parentThreadId: ThreadId.make("parent-1"),
      name: "audit",
      scriptPath: SCRIPT_PATH,
      driver: ProviderDriverKind.make("claude"),
      providerInstanceId: ProviderInstanceId.make("claude-default"),
      createdAt: 1000,
    },
    phases,
    now,
    intervalMs: 250,
  });

it("aggregates a burst of agent progress into one write per interval", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  let at = 1000;
  const p = projector(writes, () => at);
  p.setStatus("running");
  const before = writes.length;
  for (let index = 0; index < 50; index++) {
    p.agentStart({ prompt: `p${index}`, options: { label: `a${index}`, phase: "Find" }, line: 1 });
    p.agentEnd({
      prompt: `p${index}`,
      options: { label: `a${index}`, phase: "Find" },
      line: 1,
      outcome: { status: "ok", value: `r${index}` },
    });
  }
  // Everything inside the same 250ms window collapses; the terminal state forces one write.
  p.setStatus("completed");
  assert.isAtMost(writes.length - before, 2);
  assert.strictEqual(writes.at(-1)?.workflow?.agents.length, 50);
});

it("gives every agent the index of the phase it runs in", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 1000);
  p.setStatus("running");
  p.phase("Find");
  p.agentStart({ prompt: "a", options: { label: "a", phase: "Find" }, line: 1 });
  p.agentEnd({
    prompt: "a",
    options: { label: "a", phase: "Find" },
    line: 1,
    outcome: { status: "ok", value: "done" },
  });
  p.phase("Verify");
  p.agentStart({ prompt: "b", options: { label: "b", phase: "Verify" }, line: 2 });
  p.setStatus("completed");
  const agents = writes.at(-1)?.workflow?.agents ?? [];
  assert.deepStrictEqual(
    agents.map((agent) => agent.phaseIndex),
    [0, 1],
  );
});

it("coalesces a burst of failed agents into one trailing write", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const trailing: Array<() => void> = [];
  const p = new WorkflowProjector({
    transport: { send: (subagent) => writes.push(subagent) },
    run: {
      runId: "run-1",
      subagentId: "dynamic-workflow:run-1" as never,
      parentThreadId: ThreadId.make("parent-1"),
      name: "audit",
      scriptPath: SCRIPT_PATH,
      driver: ProviderDriverKind.make("claude"),
      providerInstanceId: ProviderInstanceId.make("claude-default"),
      createdAt: 1000,
    },
    phases: [{ title: "Find" }],
    now: () => 1000,
    intervalMs: 250,
    timer: {
      schedule: (_delayMs, callback) => {
        trailing.push(callback);
        return () => undefined;
      },
    },
  });
  p.setStatus("running");
  const before = writes.length;
  for (let index = 0; index < 100; index++) {
    const options = { label: `a${index}`, phase: "Find" };
    p.agentStart({ prompt: `p${index}`, options, line: 1 });
    p.agentEnd({
      prompt: `p${index}`,
      options,
      line: 1,
      outcome: { status: "error", message: "provider error" },
    });
  }
  // Every end lands in the same throttle window: no full-card write per failure.
  assert.strictEqual(writes.length, before);
  assert.strictEqual(trailing.length, 1);
  trailing[0]?.();
  assert.strictEqual(writes.length, before + 1);
  const agents = writes.at(-1)?.workflow?.agents ?? [];
  assert.strictEqual(agents.length, 100);
  assert.isTrue(agents.every((agent) => agent.state === "failed"));
});

it("does not attach a replay-hit seq to a new call with the same signature", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 1000);
  p.setStatus("running");
  const event = { prompt: "same", options: { label: "a", phase: "Find" }, line: 3 };
  const signature = agentSignature(event.prompt, event.options);
  // A resume replays an old call with the same signature, then starts a genuinely new one.
  p.recordAgentJournal({ seq: 4, kind: "agent", signature, replayed: true });
  p.recordAgentJournal({ seq: 5, kind: "agent", signature });
  p.agentStart(event);
  assert.strictEqual(p.agentJournalSeqAt(0), 5);
  // A person's restart re-runs the row but must still write back to the live call's seq.
  assert.isTrue(p.restartAgentAt(0));
  p.finishAgentAt(0, { status: "ok", value: "done" });
  assert.strictEqual(p.agentJournalSeqAt(0), 5);
});

it("forces a write on a phase boundary and on the terminal state", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  let at = 1000;
  const p = projector(writes, () => at);
  p.setStatus("running");
  at += 1;
  p.phase("Find");
  at += 1;
  p.phase("Verify");
  assert.isAtLeast(writes.length, 3);
  at += 1;
  p.setStatus("completed");
  assert.strictEqual(writes.at(-1)?.status, "completed");
  assert.deepStrictEqual(
    writes.at(-1)?.workflow?.phases.map((phase) => phase.title),
    ["Find", "Verify"],
  );
});

it("keeps the projected record app-owned and attached to the initiating thread", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 1000);
  // A phase boundary forces the first write while approval is still pending.
  p.phase("Find");
  const record = writes.at(-1);
  assert.strictEqual(record?.origin, "app_owned");
  assert.strictEqual(record?.threadId, "parent-1");
  assert.strictEqual(record?.status, "waiting");
  assert.strictEqual(record?.workflow?.runHandles?.runId, "run-1");
  assert.strictEqual(record?.workflow?.runHandles?.scriptPath, SCRIPT_PATH);
});

it("inlines a small result and points at t4_dynamic_workflow(getRunId) for a large one", () => {
  const small = resultEnvelope({
    runId: "run-1",
    name: "audit",
    status: "completed",
    result: { ok: true },
  });
  assert.isTrue(small.inline);
  assert.include(small.text, '"ok":true');

  const large = resultEnvelope({
    runId: "run-1",
    name: "audit",
    status: "completed",
    result: "x".repeat(16001),
  });
  assert.isFalse(large.inline);
  assert.include(large.text, '"resultOmitted":true');
  assert.include(large.text, '"tool":"t4_dynamic_workflow"');
  assert.include(large.text, '"getRunId":"run-1"');
  assert.notInclude(large.text, "dynamicWorkflow.get");
  assert.notInclude(large.text, "xxxxxxxxxxxxxxxxxxxxxxxx");
});

it("∀ large payloads: the fetch pointer names the real tool and omits the body", () => {
  fc.assert(
    fc.property(
      fc.string({ unit: "binary", minLength: 0, maxLength: 80 }),
      fc.string({ unit: "binary", minLength: 16001, maxLength: 19000 }),
      (runId, payload) => {
        const result = resultEnvelope({
          runId: `run:${runId}`,
          name: "audit",
          status: "completed",
          result: payload,
        });
        assert.isFalse(result.inline);
        const parsed = JSON.parse(result.text) as {
          readonly resultOmitted?: boolean;
          readonly fetch?: {
            readonly tool?: string;
            readonly arguments?: { readonly getRunId?: string };
          };
        };
        assert.isTrue(parsed.resultOmitted);
        assert.strictEqual(parsed.fetch?.tool, "t4_dynamic_workflow");
        assert.strictEqual(parsed.fetch?.arguments?.getRunId, `run:${runId}`);
        assert.notInclude(result.text, payload.slice(0, 64));
      },
    ),
    { numRuns: 50 },
  );
});

it("∀ emoji and surrogate-heavy results: summarize keeps well-formed text within the limit", () => {
  const pieces = fc.constantFrom("a", "中", "é", "😀", "👨‍👩‍👧‍👦", "🇺🇸", "✋🏽", "\n", "\u200d");
  const valueArb = fc
    .tuple(
      fc.boolean(),
      fc.integer({ min: 1, max: 1900 }),
      fc.integer({ min: 2001, max: 2200 }),
      fc.array(pieces, { minLength: 2300, maxLength: 2300 }),
    )
    .map(([truncate, shortLength, longLength, parts]) => {
      const characters = [...parts.join("")];
      return characters.slice(0, truncate ? longLength : shortLength).join("");
    });
  fc.assert(
    fc.property(valueArb, (value) => {
      const writes: Array<OrchestrationV2Subagent> = [];
      const p = projector(writes, () => 1000);
      p.setStatus("running");
      p.agentStart({ prompt: "a", options: { label: "a" }, line: 1 });
      p.agentEnd({
        prompt: "a",
        options: { label: "a" },
        line: 1,
        outcome: { status: "ok", value, usage: { inputTokens: 1, outputTokens: 1 } },
      });
      p.setStatus("completed");
      const result = writes.at(-1)?.workflow?.agents[0]?.result ?? "";
      assert.isTrue(result.isWellFormed());
      assert.isAtMost([...result].length, 2000);
      if ([...value].length > 2000) {
        assert.isTrue(result.endsWith("…"));
        assert.isTrue(value.startsWith(result.slice(0, -1)));
      }
    }),
    { numRuns: 30 },
  );
});

it("settles every phase on a terminal status and then refuses to move again", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 1000);
  p.setStatus("running");
  p.phase("Find");
  p.agentStart({ prompt: "a", options: { label: "a" }, line: 1 });
  // The agent never ends: a failed run must not leave its phase "running" forever.
  p.setStatus("failed");
  assert.deepStrictEqual(
    p.snapshot().phases.map((phase) => phase.status),
    ["pending", "pending"],
  );
  const settled = writes.at(-1);
  // 终态是单向门：迟到的 completed 不得把卡片与阶段反推回去。
  p.setStatus("completed");
  assert.strictEqual(writes.at(-1), settled);
  assert.strictEqual(writes.at(-1)?.status, "failed");
});

it("settles an agent that ends after the script moved to the next phase", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 1000);
  p.setStatus("running");
  p.phase("Find");
  const options = { label: "a" };
  p.agentStart({ prompt: "a", options, line: 1 });
  p.phase("Verify");
  p.agentEnd({
    prompt: "a",
    options,
    line: 1,
    outcome: { status: "ok", value: "done", usage: { inputTokens: 2, outputTokens: 3 } },
  });
  p.setStatus("completed");
  const snapshot = p.snapshot();
  assert.strictEqual(snapshot.agents[0]?.status, "completed");
  assert.strictEqual(snapshot.agents[0]?.tokens, 5);
  assert.strictEqual(snapshot.totalTokens, 5);
  assert.deepStrictEqual(
    snapshot.phases.map((phase) => phase.status),
    ["completed", "completed"],
  );
});

it("∀ narration lines: note() truncates by grapheme and keeps the frame bounded", () => {
  fc.assert(
    fc.property(
      fc.array(fc.string({ unit: "binary", maxLength: 900 }), { maxLength: 15 }),
      (lines) => {
        const writes: Array<OrchestrationV2Subagent> = [];
        const p = projector(writes, () => 1000);
        p.setStatus("running");
        for (const line of lines) p.note(line);
        p.setStatus("completed");
        const narration = writes.at(-1)?.workflow?.narration ?? [];
        assert.isAtMost(narration.length, 10);
        for (const [index, line] of narration.entries()) {
          const original = [...(lines.slice(-narration.length)[index] ?? "")];
          const written = [...line];
          assert.isAtMost(written.length, 501);
          // The written line is the original prefix (never cut inside a cluster) plus one ellipsis.
          if (original.length > 500) assert.strictEqual(written.at(-1), "…");
          if (written.at(-1) === "…") {
            const prefix = written.slice(0, -1).join("");
            assert.strictEqual(prefix, original.slice(0, written.length - 1).join(""));
          }
        }
        const progress = writes.at(-1)?.progress ?? "";
        assert.isAtMost(progress.length, 2000);
      },
    ),
    { numRuns: 60 },
  );
});

it("∀ agent prompts: build() truncates a long prompt to the display limit", () => {
  fc.assert(
    fc.property(fc.string({ unit: "binary", minLength: 0, maxLength: 3000 }), (prompt) => {
      const writes: Array<OrchestrationV2Subagent> = [];
      const p = projector(writes, () => 1000);
      p.setStatus("running");
      p.agentStart({ prompt, options: { label: "a" }, line: 1 });
      p.setStatus("completed");
      const written = writes.at(-1)?.workflow?.agents[0]?.prompt ?? "";
      assert.isAtMost([...written].length, 2001);
    }),
    { numRuns: 60 },
  );
});

it("∀ (status, phases): the first setStatus writes one valid card and a repeat writes none", () => {
  const cardStatus: Record<DynamicWorkflowRunStatus, OrchestrationV2Subagent["status"]> = {
    awaiting_approval: "waiting",
    running: "running",
    completed: "completed",
    failed: "failed",
    stopped: "interrupted",
    denied: "cancelled",
  };
  fc.assert(
    fc.property(
      fc.constantFrom<DynamicWorkflowRunStatus>(
        "awaiting_approval",
        "running",
        "completed",
        "failed",
        "stopped",
        "denied",
      ),
      fc.uniqueArray(fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9_-]{0,11}$/), { maxLength: 4 }),
      (status, titles) => {
        const writes: Array<OrchestrationV2Subagent> = [];
        const p = projector(
          writes,
          () => 1000,
          titles.map((title) => ({ title })),
        );
        p.setStatus(status);
        assert.strictEqual(writes.length, 1);
        const first = writes[0];
        if (first === undefined) return;
        assert.isTrue(isSubagentCard(first));
        assert.strictEqual(first.origin, "app_owned");
        assert.strictEqual(first.threadId, "parent-1");
        assert.strictEqual(first.status, cardStatus[status]);
        if (status === "awaiting_approval") {
          assert.strictEqual(first.status, "waiting");
          assert.strictEqual(first.progress, "awaiting approval");
        }
        // 同状态的第二次调用是幂等的：卡片的 waiting/running 状态不能被重复推送。
        p.setStatus(status);
        assert.strictEqual(writes.length, 1);
      },
    ),
    { numRuns: 60 },
  );
});

it("∀ action sequences: a terminal status leaves no phase running and totals equal row sums", () => {
  const action = fc.oneof(
    fc.record({ kind: fc.constant("phase" as const), title: fc.constantFrom("Find", "Verify") }),
    fc.record({
      kind: fc.constant("start" as const),
      prompt: fc.constantFrom("a", "b", "c"),
      phase: fc.option(fc.constantFrom("Find", "Verify"), { nil: undefined }),
    }),
    fc.record({
      kind: fc.constant("end" as const),
      prompt: fc.constantFrom("a", "b", "c"),
      tokens: fc.nat({ max: 1000 }),
    }),
  );
  fc.assert(
    fc.property(fc.array(action, { maxLength: 24 }), (actions) => {
      const writes: Array<OrchestrationV2Subagent> = [];
      const p = projector(writes, () => 1000);
      p.setStatus("running");
      for (const entry of actions) {
        if (entry.kind === "phase") p.phase(entry.title);
        else if (entry.kind === "start") {
          p.agentStart({
            prompt: entry.prompt,
            options: {
              label: entry.prompt,
              ...(entry.phase === undefined ? {} : { phase: entry.phase }),
            },
            line: 1,
          });
        } else {
          p.agentEnd({
            prompt: entry.prompt,
            options: { label: entry.prompt },
            line: 1,
            outcome: { status: "ok", value: "done", usage: { inputTokens: entry.tokens } },
          });
        }
      }
      p.setStatus("stopped");
      const snapshot = p.snapshot();
      assert.isTrue(snapshot.phases.every((phase) => phase.status !== "running"));
      assert.strictEqual(
        snapshot.totalTokens,
        snapshot.agents.reduce((sum, row) => sum + (row.tokens ?? 0), 0),
      );
    }),
    { numRuns: 60 },
  );
});

it("∀ (terminal, later): a terminal card never moves and never writes again", () => {
  const TERMINAL: ReadonlyArray<DynamicWorkflowRunStatus> = [
    "completed",
    "failed",
    "stopped",
    "denied",
  ];
  const ANY: ReadonlyArray<DynamicWorkflowRunStatus> = [
    "awaiting_approval",
    "running",
    ...TERMINAL,
  ];
  const cardStatus: Record<DynamicWorkflowRunStatus, OrchestrationV2Subagent["status"]> = {
    awaiting_approval: "waiting",
    running: "running",
    completed: "completed",
    failed: "failed",
    stopped: "interrupted",
    denied: "cancelled",
  };
  fc.assert(
    fc.property(
      fc.constantFrom(...TERMINAL),
      fc.array(fc.constantFrom(...ANY), { maxLength: 12 }),
      (terminal, later) => {
        const writes: Array<OrchestrationV2Subagent> = [];
        const p = projector(writes, () => 1000);
        p.setStatus("running");
        p.setStatus(terminal);
        const locked = writes.at(-1);
        assert.isDefined(locked);
        assert.strictEqual(locked?.status, cardStatus[terminal]);
        const before = writes.length;
        for (const status of later) p.setStatus(status);
        // 终态后不再写盘：重启后滞后的事件不能把卡片抖回 running/waiting。
        assert.strictEqual(writes.length, before);
        assert.strictEqual(writes.at(-1), locked);
      },
    ),
    { numRuns: 80 },
  );
});

it("flushes the de-pause card on setStatus(running) and keeps a following setPaused(false) silent", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 1000);
  p.setStatus("running");
  p.setPaused(true);
  assert.strictEqual(writes.at(-1)?.status, "waiting");
  assert.isTrue(writes.at(-1)?.workflow?.paused);
  const beforeResume = writes.length;
  // active.resume() 先把生命周期报成 running：状态没变，但暂停被清掉，卡片必须当场跟上。
  p.setStatus("running");
  assert.strictEqual(writes.length, beforeResume + 1);
  assert.strictEqual(writes.at(-1)?.status, "running");
  assert.isUndefined(writes.at(-1)?.workflow?.paused);
  assert.isFalse(p.isPaused());
  // 紧随其后的 projector.setPaused(false) 幂等：暂停已经清掉，不再重发一次。
  p.setPaused(false);
  assert.strictEqual(writes.length, beforeResume + 1);
});

it("∀ (status, pause) sequences: every card mirrors isPaused() and the paused status mapping", () => {
  const cardStatusOf = (
    status: DynamicWorkflowRunStatus,
    paused: boolean,
  ): OrchestrationV2Subagent["status"] =>
    status === "awaiting_approval"
      ? "waiting"
      : status === "running"
        ? paused
          ? "waiting"
          : "running"
        : status === "completed"
          ? "completed"
          : status === "failed"
            ? "failed"
            : status === "stopped"
              ? "interrupted"
              : "cancelled";
  const isTerminal = (status: DynamicWorkflowRunStatus): boolean =>
    status === "completed" || status === "failed" || status === "stopped" || status === "denied";
  const action = fc.oneof(
    fc.record({
      kind: fc.constant("status" as const),
      status: fc.constantFrom<DynamicWorkflowRunStatus>(
        "awaiting_approval",
        "running",
        "completed",
        "failed",
        "stopped",
        "denied",
      ),
    }),
    fc.record({ kind: fc.constant("pause" as const), paused: fc.boolean() }),
    fc.record({ kind: fc.constant("phase" as const), title: fc.constantFrom("Find", "Verify") }),
    fc.record({
      kind: fc.constant("start" as const),
      prompt: fc.constantFrom("a", "b"),
      phase: fc.option(fc.constantFrom("Find", "Verify"), { nil: undefined }),
    }),
    fc.record({ kind: fc.constant("end" as const), prompt: fc.constantFrom("a", "b") }),
  );
  fc.assert(
    fc.property(fc.array(action, { minLength: 1, maxLength: 24 }), (actions) => {
      const writes: Array<OrchestrationV2Subagent> = [];
      const p = projector(writes, () => 1000);
      let status: DynamicWorkflowRunStatus = "awaiting_approval";
      let paused = false;
      let settled = false;
      const check = (): void => {
        const card = writes.at(-1);
        assert.isDefined(card);
        // 卡片上的 workflow.paused 与 isPaused() 互为充要，且状态要符合 (运行状态, paused) 映射。
        assert.strictEqual(card?.workflow?.paused === true, p.isPaused());
        assert.strictEqual(card?.status, cardStatusOf(status, paused));
      };
      p.setStatus("running");
      status = "running";
      check();
      for (const entry of actions) {
        if (entry.kind === "status") {
          // 终态是吸收态：运行不会从 completed/failed/stopped/denied 回到 running。
          if (settled) continue;
          p.setStatus(entry.status);
          status = entry.status;
          if (entry.status === "running") paused = false;
          if (isTerminal(entry.status)) {
            paused = false;
            settled = true;
          }
          check();
        } else if (entry.kind === "pause") {
          p.setPaused(entry.paused);
          if (status === "running") paused = entry.paused;
          check();
        } else if (entry.kind === "phase") {
          p.phase(entry.title);
        } else if (entry.kind === "start") {
          p.agentStart({
            prompt: entry.prompt,
            options: {
              label: entry.prompt,
              ...(entry.phase === undefined ? {} : { phase: entry.phase }),
            },
            line: 1,
          });
        } else {
          p.agentEnd({
            prompt: entry.prompt,
            options: { label: entry.prompt },
            line: 1,
            outcome: { status: "ok", value: "done" },
          });
        }
      }
    }),
    { numRuns: 60 },
  );
});

it("restores archived result and agents when re-projecting a terminal run", () => {
  const writes: Array<OrchestrationV2Subagent> = [];
  const p = projector(writes, () => 2000);
  p.restorePersisted({
    resultText: '{"answer":42}',
    startedAt: 1000,
    endedAt: 1500,
    agents: [
      {
        id: "journal-1-0",
        status: "completed",
        label: "Find",
        phase: "Find",
        prompt: "look around",
        result: "done",
        tokens: 7,
      },
    ],
  });
  p.setStatus("completed");
  const card = writes.at(-1);
  assert.strictEqual(card?.status, "completed");
  assert.strictEqual(card?.result, '{"answer":42}');
  assert.strictEqual(card?.workflow?.agents.length, 1);
  assert.strictEqual(card?.workflow?.agents[0]?.label, "Find");
  assert.strictEqual(card?.workflow?.agents[0]?.phaseTitle, "Find");
  assert.strictEqual(card?.workflow?.agents[0]?.state, "completed");
  assert.strictEqual(card?.workflow?.agents[0]?.result, "done");
  assert.strictEqual(card?.workflow?.agents[0]?.totalTokens, 7);
  assert.strictEqual(card?.workflow?.totalTokens, 7);
});

const projectionTokenField = fc.oneof(
  fc.constant(undefined),
  fc.constant(Number.NaN),
  fc.constant(Number.POSITIVE_INFINITY),
  fc.constant(Number.NEGATIVE_INFINITY),
  fc.integer({ min: -500, max: 500 }),
  fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }),
);

const validProjectionTokens = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

it("∀ corrupt usage fields: projected tokens stay finite and non-negative", () => {
  fc.assert(
    fc.property(
      projectionTokenField,
      projectionTokenField,
      projectionTokenField,
      (totalTokens, inputTokens, outputTokens) => {
        const writes: Array<OrchestrationV2Subagent> = [];
        const p = projector(writes, () => 1000);
        p.setStatus("running");
        const options = { label: "a", phase: "Find" };
        p.agentStart({ prompt: "p", options, line: 1 });
        p.agentEnd({
          prompt: "p",
          options,
          line: 1,
          outcome: {
            status: "ok",
            value: "done",
            usage: {
              ...(totalTokens === undefined ? {} : { totalTokens }),
              ...(inputTokens === undefined ? {} : { inputTokens }),
              ...(outputTokens === undefined ? {} : { outputTokens }),
            },
          },
        });
        p.setStatus("completed");
        const card = writes.at(-1);
        const expected =
          validProjectionTokens(totalTokens) ??
          (validProjectionTokens(inputTokens) ?? 0) + (validProjectionTokens(outputTokens) ?? 0);
        const agentTokens = card?.workflow?.agents[0]?.totalTokens ?? 0;
        const totalProjected = card?.workflow?.totalTokens ?? 0;
        assert.isTrue(Number.isFinite(agentTokens));
        assert.isAtLeast(agentTokens, 0);
        assert.isTrue(Number.isFinite(totalProjected));
        assert.isAtLeast(totalProjected, 0);
        assert.strictEqual(agentTokens, expected);
        assert.strictEqual(totalProjected, expected);
      },
    ),
    { numRuns: 250 },
  );
});
