// 职责：dispatch 事件信封的纯 reducer 入口（解析、权限、版本、重放、命令分派）。
// 边界：不读 DB/Effect；replay 由命令层 receipt 处理，本模块只做纯校验。
import {
  parseDispatchEvent,
  type DispatchBindingState,
  type DispatchCommand,
} from "@n9tools/contracts";
import { bind, launch } from "./binding.ts";
import { answerQuestion, canceled, needsDecision } from "./decisions.ts";
import { cancel, interact, observe } from "./lifecycle.ts";
import { accept, merge, report } from "./settlement.ts";
import {
  canRoute,
  requestKey,
  sameLease,
  sameRoot,
  sameRoute,
  type Change,
  type Policy,
  type Result,
  type State,
  type Transition,
} from "./model.ts";

const permissions: Readonly<
  Record<import("@n9tools/contracts").DispatchRole, readonly DispatchCommand["kind"][]>
> = {
  lead: [
    "bind",
    "launch",
    "cancel",
    "followUp",
    "stop",
    "answer",
    "wait",
    "escalate",
    "close",
    "comment",
  ],
  user: ["answer", "cancel", "comment"],
  worker: ["report", "ask", "escalate", "wait", "progress", "status", "comment"],
  provider: ["signal"],
  runtime: ["observe"],
  reviewer: ["accept"],
  repository: ["merge"],
};

function apply(
  state: State,
  event: import("@n9tools/contracts").DispatchEnvelope,
  policy: Policy,
  item?: DispatchBindingState,
): Change | string {
  const cmd = event.command;
  if (cmd.kind === "bind" || cmd.kind === "followUp") {
    return bind(state, event, policy, item);
  }
  if (!item) return "unbound";
  if (cmd.kind === "close") {
    if (!item.tasks.every((t) => t.phase === "accepted" && (!t.node.merge || t.current?.merge))) {
      return "incomplete_item";
    }
    if (item.tasks.some(needsDecision)) return "decision_pending";
    return { item: { ...item, closed: true }, actions: [] };
  }
  if (cmd.kind === "stop") {
    const matches = (task: DispatchBindingState["tasks"][number]) =>
      task.current !== undefined && sameRoute(task.current.lease.route, cmd.route);
    if (
      !canRoute(item.root, cmd.route, policy.access, state.stops) ||
      !item.tasks.some((t) => t.current && sameRoute(t.current.lease.route, cmd.route))
    ) {
      return "unknown_route";
    }
    const actions: Change["actions"][number][] = [];
    const tasks = item.tasks.map((task) => {
      if (!matches(task) || task.current === undefined) return task;
      if (task.phase === "accepted" || canceled(task)) return task;
      if (task.current.exited) {
        actions.push({ kind: "cleanup", lease: task.current.lease, reason: "Dispatch stopped" });
        return task.phase === "failed" || task.phase === "completed_unreported"
          ? task
          : { ...task, phase: "canceled" as const };
      }
      actions.push({ kind: "stop", lease: task.current.lease });
      const { waiting: _waiting, ...rest } = task.current;
      return { ...task, phase: "cancel_requested" as const, current: rest };
    });
    return {
      item: { ...item, tasks },
      actions,
      stop: { root: item.root, route: cmd.route, scope: cmd.scope },
    };
  }
  const ref = cmd.kind === "report" ? cmd.receipt : cmd;
  const task = item.tasks.find((t) => t.node.task === ref.task);
  if (!task) return "unknown_task";
  if (cmd.kind === "launch") {
    return launch(state, item, task, cmd, policy);
  }
  if (cmd.kind === "cancel") {
    return cancel(item, task, {
      actor: policy.actor.id,
      role: policy.actor.role,
      request: event.request,
      version: item.version + 1,
    });
  }
  if (cmd.kind === "answer") {
    return answerQuestion(item, task, cmd, policy.actor);
  }
  const current = task.current;
  if (
    !current ||
    !("dispatchId" in ref) ||
    ref.dispatchId !== current.lease.dispatchId ||
    ref.epoch !== current.lease.epoch
  ) {
    return "stale_attempt";
  }
  if (cmd.kind === "report") return report(item, task, current, cmd.receipt, policy);
  if (cmd.kind === "observe") return observe(item, task, current, cmd.status, policy);
  if (cmd.kind === "accept") return accept(item, task, current, cmd, policy);
  if (cmd.kind === "merge") return merge(item, task, current, cmd.evidence, policy);
  return interact(item, task, current, cmd, policy);
}

export function transition(state: State, value: unknown, policy: Policy): Transition {
  const event = parseDispatchEvent(value);
  function reject(code: string): Transition {
    return {
      state,
      actions: [],
      rejection: code,
      ...(event ? { audit: { code, request: event.request } } : {}),
    };
  }
  if (!event) return reject("invalid_event");
  const { actor, item: authority } = policy;
  const { root, run, plan, command, expectedVersion } = event;
  if (
    actor.authorized !== true ||
    !actor.fingerprint ||
    !permissions[actor.role]?.includes(command.kind) ||
    !sameRoot(root, authority.root) ||
    authority.plan !== plan ||
    (actor.role === "lead" &&
      actor.id !== authority.owner &&
      !authority.delegates.includes(actor.id)) ||
    (actor.role === "worker" && actor.lease?.worker !== actor.id)
  ) {
    return reject("unauthorized");
  }
  const item = state.items.find((i) => sameRoot(i.root, root));
  if (item && (item.run !== run || item.plan !== plan || item.owner !== authority.owner)) {
    return reject("binding_changed");
  }
  if (actor.role === "worker" || actor.role === "runtime") {
    const ref = command.kind === "report" ? command.receipt : command;
    if (
      !("task" in ref) ||
      !item?.tasks.some(
        (t) => t.node.task === ref.task && t.current && sameLease(t.current.lease, actor.lease),
      )
    ) {
      return reject("stale_instance");
    }
  }
  const key = requestKey({ actor, request: event.request });
  const input = JSON.stringify(event);
  const prior = state.requests.find((r) => r.key === key);
  if (prior) {
    return prior.input === input
      ? { state, actions: [], result: prior.result, replay: true }
      : reject("request_mismatch");
  }
  if (authority.open !== true || item?.closed) return reject("closed");
  if (authority.version !== expectedVersion || (item && item.version !== expectedVersion)) {
    return reject("stale_version");
  }
  const change = apply(state, event, policy, item);
  if (typeof change === "string") {
    if (change === "passive" || change === "duplicate") {
      return { state, actions: [], replay: change === "duplicate" };
    }
    return reject(change);
  }
  const version = expectedVersion + 1;
  const updated = { ...change.item, version };
  const result = { version, ...change.result } as Result;
  return {
    state: {
      items: item ? state.items.map((i) => (i === item ? updated : i)) : [...state.items, updated],
      requests: [...state.requests, { key, input, result }],
      stops: change.stop ? [...state.stops, change.stop] : state.stops,
    },
    result,
    actions: change.actions,
  };
}
