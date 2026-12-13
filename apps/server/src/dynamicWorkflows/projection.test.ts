import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@t4tools/contracts";
import type { OrchestrationV2Subagent } from "@t4tools/contracts";

import { resultEnvelope, WorkflowProjector } from "./projection.ts";

const projector = (writes: Array<OrchestrationV2Subagent>, now: () => number) =>
  new WorkflowProjector({
    transport: { send: (subagent) => writes.push(subagent) },
    run: {
      runId: "run-1",
      subagentId: "dynamic-workflow:run-1" as never,
      parentThreadId: ThreadId.make("parent-1"),
      name: "audit",
      scriptPath: "/tmp/script.js",
      driver: ProviderDriverKind.make("claude"),
      providerInstanceId: ProviderInstanceId.make("claude-default"),
      createdAt: 1000,
    },
    phases: [{ title: "Find" }, { title: "Verify" }],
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
  assert.strictEqual(record?.workflow?.runHandles?.scriptPath, "/tmp/script.js");
});

it("inlines a small result and points at the fetch RPC for a large one", () => {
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
  assert.include(large.text, '"rpc":"dynamicWorkflow.get"');
  assert.notInclude(large.text, "xxxxxxxxxxxxxxxxxxxxxxxx");
});
