// 职责：dispatch 决策与问题交互的纯 reducer 规则（取消、回答、等待/信号）。
// 边界：只操作 dispatch 状态快照；不读 DB 或 Orca structured registry。
import type { DispatchCommand, DispatchQuestion } from "@n9tools/contracts";
import type { Attempt, Binding, Change, Principal, Task } from "./model.ts";

export function canceled(task: Task): boolean {
  return (
    task.phase === "cancel_requested" || task.phase === "stop_unknown" || task.phase === "canceled"
  );
}

function unresolved(
  question: DispatchQuestion,
): question is DispatchQuestion & { decision: string } {
  return question.decision !== null && !question.answer && !question.revoked;
}

// Read the original attempts too, including snapshots written before retries respected decisions.
export function needsDecision(task: Task): boolean {
  return (
    !canceled(task) &&
    (!!task.current?.questions.some(unresolved) ||
      task.history.some((attempt) => attempt.questions.some(unresolved)))
  );
}

export function revokeDecisions(
  task: Task,
  revoked: NonNullable<DispatchQuestion["revoked"]>,
): Task {
  if (!needsDecision(task)) return task;
  const revoke = (attempt: Attempt): Attempt => ({
    ...attempt,
    questions: attempt.questions.map((q) => (unresolved(q) ? { ...q, revoked } : q)),
  });
  return {
    ...task,
    ...(task.current === undefined ? {} : { current: revoke(task.current) }),
    history: task.history.map(revoke),
  };
}

export function answerQuestion(
  item: Binding,
  task: Task,
  cmd: Extract<DispatchCommand, { kind: "answer" }>,
  actor: Principal,
): Change | string {
  if (canceled(task)) return "fenced";
  const matches = (attempt: Attempt) =>
    attempt.lease.dispatchId === cmd.dispatchId && attempt.lease.epoch === cmd.epoch;
  const current = task.current;
  const attempt = current && matches(current) ? current : task.history.find(matches);
  if (!attempt) return "stale_attempt";
  const live =
    attempt === current && !attempt.exited && (task.phase === "running" || task.phase === "rest");
  if (!live && !cmd.decision) return "fenced";
  const q = attempt.questions.at(-1);
  if (
    !q ||
    q.revoked ||
    q.question !== cmd.question ||
    q.decision !== cmd.decision ||
    (q.decision ? q.user !== actor.id && actor.role !== "lead" : actor.role !== "lead")
  ) {
    return "stale_question";
  }
  if (q.answer) {
    if (attempt !== current) return "stale_question";
    if (q.answer !== cmd.answer) return "answer_conflict";
    return "duplicate";
  }
  const answered = {
    ...attempt,
    questions: attempt.questions.map((entry) =>
      entry === q ? { ...entry, answer: cmd.answer } : entry,
    ),
  };
  const updated: Task =
    attempt === current
      ? { ...task, current: answered }
      : { ...task, history: task.history.map((a) => (a === attempt ? answered : a)) };
  return {
    item: { ...item, tasks: item.tasks.map((t) => (t === task ? updated : t)) },
    actions: live
      ? [{ kind: "forward", lease: attempt.lease, question: q.question, answer: cmd.answer }]
      : [],
  };
}
