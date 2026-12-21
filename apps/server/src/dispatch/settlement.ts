// 职责：dispatch 结算（report/accept/merge）的纯 reducer 规则。
// 边界：只校验 binding/task/attempt 与注入证据；git 可达性由服务层注入，不在此碰 DB。
import type {
  DispatchBindingState,
  DispatchCommand,
  DispatchEvidence,
  DispatchFactStatus,
  DispatchReceipt,
  DispatchTaskState,
} from "@n9tools/contracts";
import { ready, replace } from "./binding.ts";
import { needsDecision } from "./decisions.ts";
import { isDeadEvidence } from "./deathEvidence.ts";
import { activeWaiting, pruneExpiredWaits } from "./lifecycle.ts";
import {
  sameLease,
  sameRoot,
  type Action,
  type Attempt,
  type Change,
  type Policy,
} from "./model.ts";

const DIGEST = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

function proof(
  item: DispatchBindingState,
  task: DispatchTaskState,
  current: Attempt,
  policy: Policy,
  ref: string,
): DispatchEvidence | undefined {
  const matches = policy.evidence.filter((entry) => entry.ref === ref);
  const entry = matches[0];
  if (
    matches.length !== 1 ||
    !entry ||
    !sameRoot(item.root, entry.root) ||
    entry.task !== task.node.task ||
    !sameLease(current.lease, entry.lease) ||
    entry.plan !== item.plan ||
    !(entry.expires > policy.now) ||
    !DIGEST.test(entry.digest)
  ) {
    return undefined;
  }
  return entry;
}

function summary(
  item: DispatchBindingState,
  task: DispatchTaskState,
  current: Attempt,
  status: DispatchFactStatus,
): Action {
  const { dispatchId, epoch, route } = current.lease;
  return {
    kind: "summary",
    fact: { root: item.root, task: task.node.task, dispatchId, epoch, route, status },
  };
}

export function report(
  item: DispatchBindingState,
  task: DispatchTaskState,
  current: Attempt,
  receipt: DispatchReceipt,
  policy: Policy,
): Change | string {
  if (current.receipt) {
    if (
      current.receipt.outcome !== receipt.outcome ||
      current.receipt.artifact !== receipt.artifact
    ) {
      return "receipt_conflict";
    }
    if (receipt.artifact) {
      const evidence = proof(item, task, current, policy, receipt.artifact);
      if (evidence?.kind !== "artifact" || evidence.source !== "workspace") {
        return "invalid_artifact";
      }
      if (evidence.digest !== current.artifact) {
        return "receipt_conflict";
      }
    }
    return "duplicate";
  }
  if (task.phase !== "running" && task.phase !== "rest") return "fenced";
  if (needsDecision(task) || current.questions.some((q) => !q.answer)) {
    return "unanswered";
  }
  let artifact: string | undefined;
  let reportCurrent: Attempt = pruneExpiredWaits(current, policy.now);
  if (receipt.artifact) {
    const evidence = proof(item, task, current, policy, receipt.artifact);
    if (evidence?.kind !== "artifact" || evidence.source !== "workspace") {
      return "invalid_artifact";
    }
    const waiting = activeWaiting(reportCurrent, policy.now);
    const { waiting: _staleWaiting, ...withoutWaiting } = reportCurrent;
    reportCurrent =
      waiting !== undefined && waiting.digest !== evidence.digest
        ? {
            ...withoutWaiting,
            waits: reportCurrent.waits.filter((wait) => wait.digest === evidence.digest),
          }
        : {
            ...reportCurrent,
            waits: reportCurrent.waits.filter((wait) => wait.digest === evidence.digest),
          };
    artifact = evidence.digest;
  }
  const updated: Attempt = {
    ...reportCurrent,
    receipt,
    ...(artifact === undefined ? {} : { artifact }),
    ...(artifact === undefined ? { exited: true } : {}),
  };
  return {
    item: replace(item, {
      ...task,
      current: updated,
      phase: artifact ? "review_pending" : "failed",
    }),
    actions: [
      summary(item, task, updated, receipt.outcome),
      ...(artifact === undefined
        ? [{ kind: "cleanup" as const, lease: current.lease, reason: "Dispatch reported failure" }]
        : []),
    ],
  };
}

function ruleEvidenced(
  rule: DispatchTaskState["node"]["rules"][number],
  entry: DispatchEvidence | undefined,
  current: Attempt,
  actorId: string,
  now: number,
): boolean {
  if (
    entry?.kind !== "rule" ||
    entry.result !== "pass" ||
    entry.digest !== current.artifact ||
    entry.rule.key !== rule.key ||
    entry.rule.kind !== rule.kind ||
    entry.rule.issuer !== rule.issuer
  ) {
    return false;
  }
  if (rule.kind === "approval") return rule.issuer === actorId;
  if (rule.kind === "artifact") return rule.issuer === "workspace";
  return (
    activeWaiting(current, now) === undefined &&
    current.waits.some(
      (wait) =>
        wait.provider === rule.issuer &&
        wait.resource === rule.key &&
        wait.digest === current.artifact &&
        wait.attestedBy === actorId,
    )
  );
}

export function accept(
  item: DispatchBindingState,
  task: DispatchTaskState,
  current: Attempt,
  command: Extract<DispatchCommand, { kind: "accept" }>,
  policy: Policy,
): Change | string {
  const { rules, reviewer } = task.node;
  if (needsDecision(task) || !ready(task.node, item.tasks)) {
    return "decision_pending";
  }
  const normalized = pruneExpiredWaits(current, policy.now);
  if (
    task.phase !== "review_pending" ||
    !current.artifact ||
    activeWaiting(current, policy.now) ||
    policy.actor.id !== reviewer
  ) {
    return "not_reviewable";
  }
  const supplied = [
    ...(policy.deathEvidence ?? []),
    ...(current.deathEvidence === undefined || current.deathEvidence === null
      ? []
      : [current.deathEvidence]),
  ];
  if (supplied.some((entry) => !isDeadEvidence(entry, current))) {
    return "worker_not_at_rest";
  }
  const dead = current.exited || supplied.some((entry) => isDeadEvidence(entry, current));
  if (!dead && policy.workerAtRest !== true) return "worker_not_at_rest";

  const ref = current.receipt?.artifact;
  const artifact = ref ? proof(item, task, normalized, policy, ref) : undefined;
  if (
    !artifact ||
    artifact.kind !== "artifact" ||
    artifact.source !== "workspace" ||
    artifact.digest !== current.artifact
  ) {
    return "invalid_artifact";
  }
  const refs = command.evidence;
  if (refs.length !== rules.length || new Set(refs).size !== rules.length) {
    return "incomplete_evidence";
  }
  const evidence = refs.map((entry) => proof(item, task, normalized, policy, entry));
  if (
    !rules.every((rule) =>
      evidence.some((entry) => ruleEvidenced(rule, entry, normalized, policy.actor.id, policy.now)),
    )
  ) {
    return "invalid_evidence";
  }
  const updated: Attempt = { ...normalized, acceptance: { reviewer, evidence: refs } };
  const accepted = replace(item, { ...task, phase: "accepted", current: updated });
  const actions: Action[] = [summary(item, task, updated, "accepted")];
  const tasks = accepted.tasks.map((entry): DispatchTaskState => {
    if (entry.phase !== "pending" || needsDecision(entry) || !ready(entry.node, accepted.tasks)) {
      return entry;
    }
    actions.push({ kind: "unlock", task: entry.node.task });
    return { ...entry, phase: "ready" };
  });
  return { item: { ...accepted, tasks }, actions };
}

export function merge(
  item: DispatchBindingState,
  task: DispatchTaskState,
  current: Attempt,
  ref: string,
  policy: Policy,
): Change | string {
  const target = task.node.merge;
  if (needsDecision(task) || !ready(task.node, item.tasks)) {
    return "decision_pending";
  }
  const evidence = proof(item, task, current, policy, ref);
  if (
    !target ||
    task.phase !== "accepted" ||
    current.merge ||
    evidence?.kind !== "merge" ||
    evidence.reachable !== true ||
    evidence.projectId !== target.projectId ||
    evidence.targetRef !== target.targetRef ||
    evidence.digest !== current.artifact ||
    !DIGEST.test(evidence.commit)
  ) {
    return "unverified_merge";
  }
  return {
    item: replace(item, {
      ...task,
      current: { ...current, merge: { evidence: ref, commit: evidence.commit } },
    }),
    actions: [summary(item, task, current, "merged")],
  };
}
