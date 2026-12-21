// 职责：dispatch 生命周期与交互（取消、观察、等待/信号、被动进度）的纯 reducer 规则。
// 边界：只依赖 dispatch 状态快照与注入的策略；不读 DB/Effect。
import type {
  DispatchBindingState,
  DispatchCommand,
  DispatchDeathEvidence,
  DispatchQuestion,
  DispatchTaskState,
  DispatchWait,
} from "@n9tools/contracts";
import { replace } from "./binding.ts";
import { canceled, revokeDecisions } from "./decisions.ts";
import { isDeadEvidence } from "./deathEvidence.ts";
import type { Action, Attempt, Change, Policy, Task } from "./model.ts";

function omitKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const { [key]: _removed, ...rest } = value;
  return rest;
}

export function cancel(
  item: DispatchBindingState,
  task: Task,
  revoked: NonNullable<DispatchQuestion["revoked"]>,
): Change | string {
  if (task.phase === "accepted" || canceled(task)) return "terminal";
  const affected = new Set([task.node.task]);
  for (let size = 0; size !== affected.size;) {
    size = affected.size;
    for (const t of item.tasks) {
      if (t.node.parent && affected.has(t.node.parent)) {
        affected.add(t.node.task);
      }
    }
  }
  const actions: Action[] = [];
  const tasks = item.tasks.map((original): DispatchTaskState => {
    if (!affected.has(original.node.task) || original.phase === "accepted" || canceled(original)) {
      return original;
    }
    const t = revokeDecisions(original, revoked);
    const current = t.current;
    if (!current) return { ...t, phase: "canceled" };
    if (current.exited) {
      actions.push({ kind: "cleanup", lease: current.lease, reason: "Dispatch canceled" });
      return t.phase === "failed" || t.phase === "completed_unreported"
        ? t
        : { ...t, phase: "canceled" };
    }
    actions.push({ kind: "stop", lease: current.lease });
    const { waiting: _waiting, ...rest } = current;
    return { ...t, phase: "cancel_requested", current: rest };
  });
  return { item: { ...item, tasks }, actions };
}

export function observe(
  item: DispatchBindingState,
  task: Task,
  current: Attempt,
  status: "rest" | "lost" | "exitZero" | "crash" | "stopUnknown",
  policy?: Pick<Policy, "deathEvidence" | "now">,
): Change | string {
  if (current.exited) return "terminal";
  const stopping = task.phase === "cancel_requested" || task.phase === "stop_unknown";
  const supplied: DispatchDeathEvidence[] = [
    ...(policy?.deathEvidence ?? []),
    ...(current.deathEvidence === undefined || current.deathEvidence === null
      ? []
      : [current.deathEvidence]),
  ];
  if (supplied.some((entry) => !isDeadEvidence(entry, current))) return "worker_not_at_rest";
  const dead = current.exited || supplied.some((entry) => isDeadEvidence(entry, current));
  if (status === "exitZero" || status === "crash") {
    const phase = stopping
      ? "canceled"
      : current.receipt
        ? task.phase
        : status === "exitZero"
          ? "completed_unreported"
          : "failed";
    return {
      item: replace(item, { ...task, phase, current: { ...current, exited: true } }),
      actions: [],
    };
  }
  if (status === "lost") {
    if (dead) {
      const phase = stopping ? "canceled" : current.receipt ? task.phase : "failed";
      return {
        item: replace(item, { ...task, phase, current: { ...current, exited: true } }),
        actions: [],
      };
    }
    if (task.phase !== "running" && task.phase !== "rest") return "fenced";
    return { item: replace(item, { ...task, phase: "lost" }), actions: [] };
  }
  if (stopping && status === "stopUnknown") {
    return { item: replace(item, { ...task, phase: "stop_unknown" }), actions: [] };
  }
  if (status === "stopUnknown") return "fenced";
  if (task.phase !== "running" && task.phase !== "rest") return "fenced";
  return { item: replace(item, { ...task, phase: status }), actions: [] };
}

export function interact(
  item: DispatchBindingState,
  task: Task,
  current: Attempt,
  cmd: Extract<
    DispatchCommand,
    { kind: "ask" | "escalate" | "wait" | "signal" | "comment" | "status" | "progress" }
  >,
  policy: Policy,
): Change | string {
  const live = task.phase === "running" || task.phase === "rest";
  const questions = current.questions;
  const pending = questions.find((q) => !q.answer);
  if (cmd.kind === "signal") {
    const wait = current.waiting;
    if (
      (!live && task.phase !== "review_pending") ||
      !wait ||
      wait.wait !== cmd.wait ||
      wait.provider !== cmd.provider ||
      policy.actor.id !== wait.provider ||
      wait.resource !== cmd.resource ||
      wait.digest !== cmd.digest ||
      !(policy.now < wait.deadline)
    ) {
      return "stale_signal";
    }
    return { item: replace(item, { ...task, current: omitKey(current, "waiting") }), actions: [] };
  }
  const reviewWaitingWindow = cmd.kind === "wait" && task.phase === "review_pending";
  if (!live && !reviewWaitingWindow) return "fenced";
  switch (cmd.kind) {
    case "ask": {
      if (pending || questions.some((q) => q.question === cmd.question)) {
        return "question_conflict";
      }
      return {
        item: replace(item, {
          ...task,
          current: {
            ...current,
            questions: [...questions, { question: cmd.question, user: null, decision: null }],
          },
        }),
        actions: [],
      };
    }
    case "escalate": {
      if (cmd.user !== task.node.reviewer) return "invalid_request";
      if (pending) {
        if (
          pending.question !== cmd.question ||
          pending.decision ||
          questions.some((q) => q.decision === cmd.decision)
        ) {
          return "stale_question";
        }
        return {
          item: replace(item, {
            ...task,
            current: {
              ...current,
              questions: questions.map((q) =>
                q === pending ? { ...q, decision: cmd.decision, user: cmd.user } : q,
              ),
            },
          }),
          actions: [],
        };
      }
      if (questions.some((q) => q.question === cmd.question || q.decision === cmd.decision)) {
        return "stale_question";
      }
      return {
        item: replace(item, {
          ...task,
          current: {
            ...current,
            questions: [
              ...questions,
              { question: cmd.question, decision: cmd.decision, user: cmd.user },
            ],
          },
        }),
        actions: [],
      };
    }
    case "wait": {
      if (
        pending ||
        current.waiting ||
        current.waits.some((w) => w.wait === cmd.wait) ||
        !(cmd.deadline > policy.now)
      ) {
        return "wait_conflict";
      }
      const waiting: DispatchWait = {
        wait: cmd.wait,
        provider: cmd.provider,
        resource: cmd.resource,
        digest: cmd.digest,
        deadline: cmd.deadline,
      };
      return {
        item: replace(item, {
          ...task,
          current: { ...current, waiting, waits: [...current.waits, waiting] },
        }),
        actions: [],
      };
    }
    case "comment":
    case "status":
    case "progress":
      return "passive";
  }
}
