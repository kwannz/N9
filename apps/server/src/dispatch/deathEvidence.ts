// 职责：把 N9 原生运行信号映射为四类死亡证据（exit-observed/pid-absent/identity-mismatch/kill-delivered）。
// 边界：纯函数；仅依赖注入的尝试与线程信号，不读取 Orca structured registry 或其它跨库状态。
import * as DateTime from "effect/DateTime";
import type {
  DispatchAttemptState,
  DispatchDeathEvidence,
  DispatchDeathEvidenceKind,
  DispatchPhase,
} from "@n9tools/contracts";

const DEATH_KINDS: ReadonlySet<string> = new Set<DispatchDeathEvidenceKind>([
  "exit-observed",
  "pid-absent",
  "identity-mismatch",
  "kill-delivered",
]);

export type DeathEvidenceAttempt = Pick<DispatchAttemptState, "lease"> & {
  readonly phase?: DispatchPhase | undefined;
};

export interface DeathSignals {
  readonly attempt: DeathEvidenceAttempt;
  readonly now: number;
  readonly placeCancelled?: boolean | undefined;
  readonly processLost?: boolean | undefined;
  readonly threadDeleted?: boolean | undefined;
  readonly threadTombstoned?: boolean | undefined;
  readonly threadMissing?: boolean | undefined;
  readonly threadActiveRun?: boolean | undefined;
  readonly threadRunsTerminal?: boolean | undefined;
  readonly identityMismatch?: boolean | undefined;
  readonly stopSettled?: boolean | undefined;
  readonly detail?: string | undefined;
}

export function isDeadEvidence(
  evidence: DispatchDeathEvidence | null | undefined,
  attempt: DeathEvidenceAttempt,
): boolean {
  if (evidence === null || evidence === undefined) return false;
  if (!DEATH_KINDS.has(evidence.kind)) return false;
  return evidence.ownerFence === attempt.lease.epoch;
}

export function deriveDeathEvidence(signals: DeathSignals): DispatchDeathEvidence | undefined {
  if (signals.attempt.lease.epoch <= 0) return undefined;
  const observedAt = DateTime.formatIso(DateTime.makeUnsafe(signals.now));
  const make = (kind: DispatchDeathEvidenceKind): DispatchDeathEvidence => ({
    kind,
    ownerFence: signals.attempt.lease.epoch,
    observedAt,
    ...(signals.detail === undefined ? {} : { detail: signals.detail }),
  });
  if (signals.stopSettled === true) return make("kill-delivered");
  if (signals.threadTombstoned === true || signals.identityMismatch === true) {
    return make("identity-mismatch");
  }
  if (signals.threadDeleted === true || signals.threadMissing === true) {
    return make("identity-mismatch");
  }
  if (signals.placeCancelled === true) return make("pid-absent");
  if (signals.threadRunsTerminal === true && signals.threadActiveRun !== true) {
    return make("exit-observed");
  }
  if (signals.processLost === true) return make("pid-absent");
  return undefined;
}
