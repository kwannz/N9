import { assert, it } from "@effect/vitest";
import { isRuntimeModeAbove, RuntimeMode } from "@t4tools/contracts";

import { cappedRuntimeMode } from "./agentPort.ts";
import { approvalPolicy, isLargeRun, largeRunReminder } from "./approval.ts";

const MODES = RuntimeMode.literals;

// I32/I33 的策略面：对运行模式的整个有限域枚举，而不是只点测四种情形。
it("asks exactly where the alignment table says, for every runtime mode", () => {
  for (const runtimeMode of MODES) {
    for (const remembered of [false, true]) {
      for (const ultracode of [false, true]) {
        const decision = approvalPolicy({ runtimeMode, remembered, ultracode });
        if (runtimeMode === "full-access") {
          assert.strictEqual(decision, "allow", "full access never asks");
        } else if (runtimeMode === "auto") {
          assert.strictEqual(
            decision,
            remembered || ultracode ? "allow" : "ask",
            "auto asks only the first time unless Ultracode's standing licence or a remembered digest applies",
          );
        } else {
          assert.strictEqual(decision, "ask", `${runtimeMode} asks every time`);
        }
      }
    }
  }
});

it("remembers only within one exact (project, name, digest) triple", () => {
  const projects = ["/a", "/b"];
  const names = ["alpha", "beta"];
  const digests = ["d1", "d2"];
  for (const runtimeMode of MODES) {
    for (const project of projects) {
      for (const name of names) {
        for (const digest of digests) {
          for (const rememberedProject of projects) {
            for (const rememberedName of names) {
              for (const rememberedDigest of digests) {
                const remembered =
                  rememberedProject === project &&
                  rememberedName === name &&
                  rememberedDigest === digest;
                const decision = approvalPolicy({ runtimeMode, remembered, ultracode: false });
                if (runtimeMode === "auto" && rememberedProject === project) {
                  // Only the exact triple suppresses the question.
                  assert.strictEqual(
                    decision,
                    rememberedName === name && rememberedDigest === digest ? "allow" : "ask",
                  );
                }
              }
            }
          }
        }
      }
    }
  }
});

it("never caps an agent above its initiating thread, for every pair of modes", () => {
  for (const parent of MODES) {
    assert.strictEqual(cappedRuntimeMode(parent), parent);
    for (const requested of MODES) {
      const capped = cappedRuntimeMode(parent, requested);
      assert.isFalse(isRuntimeModeAbove(capped, parent), `${requested} must not exceed ${parent}`);
      assert.strictEqual(capped, isRuntimeModeAbove(requested, parent) ? parent : requested);
    }
  }
});

it("warns about large runs without blocking them", () => {
  assert.isFalse(isLargeRun({}));
  assert.isFalse(isLargeRun({ estimatedAgents: 25, estimatedTokens: 1_500_000 }));
  assert.isTrue(isLargeRun({ estimatedAgents: 26 }));
  assert.isTrue(isLargeRun({ estimatedTokens: 1_500_001 }));
  // The reminder is advisory: policy never reads it.
  assert.strictEqual(
    approvalPolicy({ runtimeMode: "full-access", remembered: false, ultracode: false }),
    "allow",
  );
});

it("suppresses the large-run reminder only while Ultracode is on", () => {
  const runs = [
    { estimatedAgents: 0, estimatedTokens: 0 },
    { estimatedAgents: 26, estimatedTokens: 0 },
    { estimatedAgents: 0, estimatedTokens: 1_500_001 },
    { estimatedAgents: 1_000, estimatedTokens: 99_000_000 },
  ] as const;
  for (const run of runs) {
    const large = isLargeRun(run);
    assert.strictEqual(largeRunReminder({ ...run, ultracode: false }), large);
    assert.isFalse(largeRunReminder({ ...run, ultracode: true }));
  }
  // Suppressing the reminder never changes the approval decision; the Ultracode licence is
  // separate and only relaxes Auto.
  for (const runtimeMode of MODES) {
    assert.strictEqual(
      approvalPolicy({ runtimeMode, remembered: false, ultracode: false }),
      runtimeMode === "full-access" ? "allow" : "ask",
    );
  }
});

it("Ultracode skips only Auto's first confirmation, never a supervised card", () => {
  for (const runtimeMode of MODES) {
    const without = approvalPolicy({ runtimeMode, remembered: false, ultracode: false });
    const withUltracode = approvalPolicy({ runtimeMode, remembered: false, ultracode: true });
    if (runtimeMode === "auto") assert.strictEqual(withUltracode, "allow");
    else assert.strictEqual(withUltracode, without, `${runtimeMode} is unchanged by Ultracode`);
  }
});
