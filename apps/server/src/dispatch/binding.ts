// 职责：dispatch 任务图校验/绑定/放置的纯 reducer 规则。
// 边界：只依赖 contracts 类型与纯 helper，不读 DB/Effect。
import type {
  DispatchAttemptId,
  DispatchBindingState,
  DispatchCommand,
  DispatchEnvelope,
  DispatchLease,
  DispatchNodePlan,
  DispatchTaskState,
} from "@n9tools/contracts";
import { needsDecision } from "./decisions.ts";
import { isDeadEvidence } from "./deathEvidence.ts";
import { canRoute, sameLease, type Change, type Policy, type State } from "./model.ts";

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function validGraph(nodes: readonly DispatchNodePlan[]): boolean {
  const graph = new Map<string, DispatchNodePlan>(nodes.map((n) => [n.task, n]));
  if (graph.size !== nodes.length) return false;
  const active = new Set<string>();
  const done = new Set<string>();
  function visit(id: string): boolean {
    if (done.has(id)) return true;
    const node = graph.get(id);
    if (!node || active.has(id)) return false;
    active.add(id);
    if (node.parent && !visit(node.parent)) return false;
    if (!node.dependencies.every(visit)) return false;
    active.delete(id);
    done.add(id);
    return true;
  }
  return nodes.every(
    (n) =>
      unique(n.dependencies) &&
      unique(n.rules.map((r) => r.key)) &&
      unique(n.inputs.map((i) => i.pointer)) &&
      visit(n.task),
  );
}

function dispatchIdInUse(state: State, item: DispatchBindingState, dispatchId: string): boolean {
  const items = state.items.some(
    (entry) =>
      entry.root.roomId === item.root.roomId && entry.root.bindingId === item.root.bindingId,
  )
    ? state.items
    : [...state.items, item];
  return items.some((entry) =>
    entry.tasks.some(
      (task) =>
        task.current?.lease.dispatchId === dispatchId ||
        task.history.some((attempt) => attempt.lease.dispatchId === dispatchId),
    ),
  );
}

export function ready(node: DispatchNodePlan, tasks: readonly DispatchTaskState[]): boolean {
  const checked = new Set<string>();
  function satisfied(id: string): boolean {
    if (checked.has(id)) return true;
    const task = tasks.find((t) => t.node.task === id);
    if (task?.phase !== "accepted" || needsDecision(task)) return false;
    checked.add(id);
    return task.node.dependencies.every(satisfied);
  }
  return node.dependencies.every(satisfied);
}

export function bind(
  state: State,
  event: DispatchEnvelope,
  policy: Policy,
  item?: DispatchBindingState,
): Change | string {
  const { command, root, run, plan, expectedVersion } = event;
  let nodes: DispatchNodePlan[];
  let followUpOf: DispatchAttemptId | undefined;
  if (command.kind === "bind" && !item) {
    nodes = [...command.nodes];
  } else if (command.kind === "followUp" && item) {
    const parent = item.tasks.find((t) => t.node.task === command.task);
    if (
      parent?.phase !== "accepted" ||
      needsDecision(parent) ||
      !ready(parent.node, item.tasks) ||
      parent.current?.lease.dispatchId !== command.dispatchId ||
      parent.current.lease.epoch !== command.epoch
    ) {
      return "invalid_follow_up";
    }
    followUpOf = command.dispatchId;
    nodes = [command.node];
  } else {
    return "already_bound";
  }
  const existing = item?.tasks ?? [];
  if (
    state.items.some(
      (i) =>
        i.root.roomId === root.roomId &&
        i.run === run &&
        i.tasks.some((t) => nodes.some((n) => n.task === t.node.task)),
    )
  ) {
    return "already_bound";
  }
  if (
    existing.length + nodes.length > 128 ||
    !validGraph([...existing.map((t) => t.node), ...nodes])
  ) {
    return "invalid_graph";
  }
  const added: DispatchTaskState[] = nodes.map((node) => ({
    node,
    phase: ready(node, existing) ? "ready" : "pending",
    history: [],
    ...(followUpOf === undefined ? {} : { followUpOf }),
  }));
  return {
    item: {
      root,
      run,
      plan,
      version: expectedVersion,
      owner: policy.item.owner as DispatchBindingState["owner"],
      closed: false,
      tasks: [...existing, ...added],
    },
    actions: [],
  };
}

export function replace(item: DispatchBindingState, task: DispatchTaskState): DispatchBindingState {
  return {
    ...item,
    tasks: item.tasks.map((t) => (t.node.task === task.node.task ? task : t)),
  };
}

function missingInputs(
  node: DispatchNodePlan,
  lease: DispatchLease,
  policy: Policy,
): string[] | null {
  const missing: string[] = [];
  let remaining = policy.byteBudget;
  for (const input of [...node.inputs].sort((a, b) => Number(b.required) - Number(a.required))) {
    const found = policy.inputs.find(
      (i) =>
        i.pointer === input.pointer &&
        i.reader === lease.worker &&
        i.digest === input.digest &&
        i.storage === "restricted" &&
        i.accessible === true &&
        i.expires > policy.now &&
        Number.isSafeInteger(i.bytes) &&
        i.bytes >= 0 &&
        Number.isSafeInteger(remaining) &&
        i.bytes <= remaining,
    );
    if (found) {
      remaining -= found.bytes;
    } else if (input.required) {
      return null;
    } else {
      missing.push(input.pointer);
    }
  }
  return missing;
}

export function launch(
  state: State,
  item: DispatchBindingState,
  task: DispatchTaskState,
  command: Extract<DispatchCommand, { kind: "launch" }>,
  policy: Policy,
): Change | string {
  const { lease, mode, previous } = command;
  if (dispatchIdInUse(state, item, lease.dispatchId)) return "dispatch_reused";
  const old = task.current;
  if (old) {
    const dead =
      old.exited ||
      old.placementStatus === "failed" ||
      (old.deathEvidence !== undefined &&
        old.deathEvidence !== null &&
        isDeadEvidence(old.deathEvidence, old)) ||
      (policy.deathEvidence?.some((entry) => isDeadEvidence(entry, old)) ?? false);
    if (!dead || !["failed", "completed_unreported", "lost"].includes(task.phase)) {
      return "attempt_fenced";
    }
    if (previous !== old.lease.dispatchId || (mode !== "retry" && mode !== "reassign")) {
      return "wrong_lineage";
    }
  } else if (task.phase !== "ready" || mode !== "initial" || previous !== null) {
    return "not_ready";
  }
  if (needsDecision(task)) return "decision_pending";
  if (!ready(task.node, item.tasks)) return "not_ready";
  if (
    !sameLease(lease, policy.launch) ||
    lease.epoch !== (old?.lease.epoch ?? 0) + 1 ||
    (task.node.merge && lease.placement.projectId !== task.node.merge.projectId) ||
    (lease.route &&
      (!canRoute(item.root, lease.route, policy.access, state.stops) ||
        lease.route.roomId !== item.root.roomId))
  ) {
    return "invalid_placement";
  }
  const missing = missingInputs(task.node, lease, policy);
  if (!missing) return "required_context";
  const current = {
    lease,
    mode,
    exited: false,
    missing,
    placementStatus: "pending" as const,
    questions: [],
    waits: [],
  };
  return {
    item: replace(item, {
      ...task,
      phase: "placing",
      history: old ? [...task.history, old] : task.history,
      current,
    }),
    result: { dispatchId: lease.dispatchId, epoch: lease.epoch },
    actions: [{ kind: "start", lease, missing }],
  };
}
