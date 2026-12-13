import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { McpServer } from "effect/ai";

import budget from "./agentContextBudget.json" with { type: "json" };
import {
  buildModelVisibleSnapshot,
  collectModelVisibleTexts,
  compareModelVisibleSnapshots,
  layerModelVisibleSurface,
  measureBudgetFromTexts,
} from "./modelVisibleSurface.ts";

// Claude Code loads these tools up front instead of behind ToolSearch, outside this budget.
it.effect(
  "only t4_background_wait, request_secret, and send_to_user ask Claude Code to load them up front",
  () =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const alwaysLoad = mcp.tools
        .filter(({ tool }) => tool._meta?.["anthropic/alwaysLoad"] !== undefined)
        .map(({ tool }) => [tool.name, tool._meta]);
      expect(alwaysLoad).toEqual([
        ["t4_background_wait", { "anthropic/alwaysLoad": true }],
        ["request_secret", { "anthropic/alwaysLoad": true }],
        ["send_to_user", { "anthropic/alwaysLoad": true }],
      ]);
    }).pipe(Effect.provide(layerModelVisibleSurface)),
);

// CI rejects a PR that raises any value above main's agentContextBudget.json, so growth
// needs the agent-context-increase label. Lower the values when the text shrinks.
it.effect("agent context matches the committed budget", () =>
  Effect.gen(function* () {
    const texts = yield* collectModelVisibleTexts;
    const measured = measureBudgetFromTexts(texts);

    // P76-2: `mcpToolListWithDynamicWorkflowJsonBytes` is a deliberately raised, separate ceiling.
    // It covers the thread that can see t4_dynamic_workflow (Labs on, non-Claude driver, C11 pass);
    // threads that cannot see it keep the frozen mcpToolListJsonBytes unchanged.
    expect(
      measured,
      "Set agentContextBudget.json to the measured values. Before you cut text to fit, run the evals that cover it (evals/README.md).",
    ).toEqual({
      claudeSystemAppendBytes: budget.claudeSystemAppendBytes,
      codexAdditionalContextBytes: budget.codexAdditionalContextBytes,
      mcpToolListJsonBytes: budget.mcpToolListJsonBytes,
      mcpToolListWithDynamicWorkflowJsonBytes: budget.mcpToolListWithDynamicWorkflowJsonBytes,
    });
  }).pipe(Effect.provide(layerModelVisibleSurface)),
);

// The T4 Harness static prefix is measured by harness-core/src/context/staticPrefix.test.ts.
// This frozen value keeps the key from growing without routing the prefix through the MCP surface.
it("keeps the T4 Harness static prefix from growing", () => {
  expect(budget.t4HarnessStaticPrefixBytes).toBe(180);
});

it.effect("exports every registered model-visible source deterministically", () =>
  Effect.gen(function* () {
    const [firstTexts, secondTexts] = yield* Effect.all([
      collectModelVisibleTexts,
      collectModelVisibleTexts,
    ]);
    expect(firstTexts).toEqual(secondTexts);

    const [firstSnapshot, secondSnapshot] = yield* Effect.all([
      buildModelVisibleSnapshot,
      buildModelVisibleSnapshot,
    ]);
    expect(JSON.stringify(firstSnapshot)).toBe(JSON.stringify(secondSnapshot));
    expect(firstSnapshot.entries.map((entry) => entry.id)).toEqual([
      "claude-system-append",
      "codex-additional-context",
      "compaction-summary-prompt",
      "dynamic-workflow-correction-prompt",
      "dynamic-workflow-guide",
      "dynamic-workflow-handler-errors",
      "dynamic-workflow-permission-reminder",
      "dynamic-workflow-result-envelope",
      "harness-conformance-probes",
      "mcp-tool-list-json",
      "mcp-tool-list-with-dynamic-workflow-json",
      "orchestration-instructions",
      "pi-injected-extension-instructions",
      "process-routing-prompt",
      "process-verifier-brief",
      "room-context-block",
      "skill-t4-workflows",
      "t4-harness-denied-by-policy",
      "t4-harness-identity-prefix",
      "t4-harness-tool-contract",
      "t4-harness-worker-contract",
      "turn-end-gate-continuation",
      "turn-end-gate-exhausted-notice",
      "workflow-builtin-briefs",
    ]);
    for (const entry of firstSnapshot.entries) {
      expect(entry.bytes).toBeGreaterThan(0);
      expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(compareModelVisibleSnapshots(firstSnapshot, secondSnapshot).diffs).toEqual([]);
  }).pipe(Effect.provide(layerModelVisibleSurface)),
);
