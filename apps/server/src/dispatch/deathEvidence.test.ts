// 职责：四类死亡证据的纯规则与 N9 信号映射（W3-01）。
import { assert, describe, it } from "@effect/vitest";
import type { DispatchDeathEvidence, DispatchLease } from "@n9tools/contracts";

import { deriveDeathEvidence, isDeadEvidence } from "./deathEvidence.ts";

const lease = { epoch: 3 } as unknown as DispatchLease;
const attempt = { lease };
const base = { ownerFence: 3 };

describe("dispatch death evidence", () => {
  it("accepts all four kinds with the matching owner fence and rejects mismatches", () => {
    for (const kind of [
      "exit-observed",
      "pid-absent",
      "identity-mismatch",
      "kill-delivered",
    ] as const) {
      assert.isTrue(isDeadEvidence({ ...base, kind }, attempt));
      assert.isFalse(isDeadEvidence({ ...base, kind, ownerFence: 2 }, attempt));
      assert.isFalse(isDeadEvidence({ ...base, kind, ownerFence: 4 }, attempt));
    }
    assert.isFalse(isDeadEvidence(null, attempt));
    assert.isFalse(
      isDeadEvidence({ ...base, kind: "unknown" } as unknown as DispatchDeathEvidence, attempt),
    );
  });

  it("derives each kind from N9-native signals", () => {
    const derive = (signals: Parameters<typeof deriveDeathEvidence>[0]) =>
      deriveDeathEvidence(signals)?.kind;
    assert.equal(
      derive({ attempt, now: 1, threadRunsTerminal: true, threadActiveRun: false }),
      "exit-observed",
    );
    assert.equal(derive({ attempt, now: 1, placeCancelled: true }), "pid-absent");
    assert.equal(derive({ attempt, now: 1, processLost: true }), "pid-absent");
    assert.equal(derive({ attempt, now: 1, threadTombstoned: true }), "identity-mismatch");
    assert.equal(derive({ attempt, now: 1, threadDeleted: true }), "identity-mismatch");
    assert.equal(derive({ attempt, now: 1, identityMismatch: true }), "identity-mismatch");
    assert.equal(derive({ attempt, now: 1, stopSettled: true }), "kill-delivered");
    assert.equal(derive({ attempt, now: 1, threadActiveRun: true }), undefined);
    assert.equal(derive({ attempt, now: 1 }), undefined);
  });

  it("gives kill-delivered precedence for a settled stop", () => {
    const evidence = deriveDeathEvidence({
      attempt,
      now: 1,
      stopSettled: true,
      threadTombstoned: true,
      threadRunsTerminal: true,
    });
    assert.equal(evidence?.kind, "kill-delivered");
    assert.equal(evidence?.ownerFence, 3);
  });
});
