// 职责：dispatch source fact 的投递验真与连续投影纯规则（W3-03）。
// 边界：只依赖 dispatch 状态快照、source records 与策略；不读写 SQL/outbox。
import {
  DispatchSourceRecord,
  NonNegativeInt,
  TrimmedNonEmptyString,
  type DispatchFact,
  type DispatchFactStatus,
  type DispatchRoot,
  type DispatchRoute,
} from "@n9tools/contracts";
import * as Schema from "effect/Schema";
import { canceled } from "./decisions.ts";
import { canRoute, sameRoot, sameRoute, type Access, type State } from "./model.ts";

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

const Delivery = Schema.Struct({
  v: Schema.Literal(1),
  source: TrimmedNonEmptyString,
  event: TrimmedNonEmptyString,
  sequence: PositiveInt,
  target: Schema.Literals(["timeline", "hub"]),
  routeGeneration: NonNegativeInt,
});
export type DispatchDelivery = typeof Delivery.Type;

const decodeDelivery = Schema.decodeUnknownOption(Delivery);
const decodeSourceRecords = Schema.decodeUnknownOption(Schema.Array(DispatchSourceRecord));

export type ProjectionEntry = DispatchDelivery & {
  readonly root: DispatchRoot;
  readonly dispatchId: string;
  readonly status: DispatchFactStatus | "tombstone";
  readonly destination: string;
};
export type Inbox = readonly ProjectionEntry[];

export type Publication = {
  readonly root: DispatchRoot;
  readonly authorized: boolean;
  readonly source: string;
  readonly records: readonly DispatchSourceRecord[];
  readonly routeGeneration: number;
  readonly access?: Access;
  readonly storage?: "shared" | "restricted";
  /** Durable stream cursor when supplied; allows pruned tombstone slots below it. */
  readonly cursor?: number;
};

const factKinds: Record<DispatchFactStatus, "execution" | "acceptance" | "merge"> = {
  failed: "execution",
  succeeded: "execution",
  accepted: "acceptance",
  merged: "merge",
};

const stage: Record<DispatchFactStatus, number> = {
  failed: 1,
  succeeded: 1,
  accepted: 2,
  merged: 3,
};

function verifySource(
  channel: DispatchDelivery,
  fact: DispatchFact,
  records: readonly DispatchSourceRecord[],
): string | undefined {
  const parsed = decodeSourceRecords(records);
  if (parsed._tag === "None") return "invalid_source_records";
  const candidates = parsed.value.filter(
    (record) =>
      record.source === channel.source &&
      sameRoot(record.root, fact.root) &&
      (record.event === channel.event || record.sequence === channel.sequence),
  );
  const record = candidates[0];
  if (!record) return "missing_source_record";
  if (candidates.length !== 1) return "event_conflict";
  if (record.event !== channel.event) return "sequence_conflict";
  if (
    record.sequence !== channel.sequence ||
    record.task !== fact.task ||
    record.dispatchId !== fact.dispatchId ||
    record.epoch !== fact.epoch ||
    record.kind !== factKinds[fact.status] ||
    record.status !== fact.status ||
    !sameRoute(record.route, fact.route)
  ) {
    return "event_conflict";
  }
  return undefined;
}

export type ProjectionAction =
  | {
      readonly kind: "display";
      readonly route: DispatchRoute;
      readonly summary: DispatchFactStatus;
    }
  | { readonly kind: "publish"; readonly root: DispatchRoot; readonly summary: DispatchFactStatus };

export type Projection = {
  readonly inbox: Inbox;
  readonly actions: readonly ProjectionAction[];
  readonly rejection?: string;
  readonly replay?: boolean;
  readonly missing?: number;
};

export function project(
  state: State,
  inbox: Inbox,
  raw: unknown,
  fact: DispatchFact,
  policy: Publication,
): Projection {
  function reject(rejection: string, missing?: number): Projection {
    return {
      inbox,
      actions: [],
      rejection,
      ...(missing === undefined ? {} : { missing }),
    };
  }
  const parsed = decodeDelivery(raw);
  if (parsed._tag === "None") return reject("invalid_delivery");
  const channel = parsed.value;
  const { source, event, sequence, target, routeGeneration } = channel;
  if (
    policy.authorized !== true ||
    source !== policy.source ||
    routeGeneration !== policy.routeGeneration ||
    !sameRoot(policy.root, fact.root)
  ) {
    return reject("unauthorized");
  }
  const failure = verifySource(channel, fact, policy.records);
  if (failure) return reject(failure);
  const item = state.items.find((i) => sameRoot(i.root, fact.root));
  const task = item?.tasks.find((t) => t.node.task === fact.task);
  if (!item || !task?.current || canceled(task)) return reject("unbound_fact");
  const historical = task.current.lease.dispatchId !== fact.dispatchId;
  const attempt = historical
    ? task.history.find((a) => a.lease.dispatchId === fact.dispatchId)
    : task.current;
  if (
    !attempt?.receipt ||
    attempt.lease.epoch !== fact.epoch ||
    !sameRoute(attempt.lease.route, fact.route) ||
    (historical &&
      (!attempt.exited ||
        attempt.lease.epoch >= task.current.lease.epoch ||
        attempt.receipt.outcome !== "failed" ||
        fact.status !== "failed"))
  ) {
    return reject("unbound_fact");
  }
  const route = attempt.lease.route;
  if (
    target === "timeline" &&
    (!route || !canRoute(item.root, route, policy.access, state.stops))
  ) {
    return reject("route_unavailable");
  }
  if (target === "hub" && policy.storage !== "restricted") {
    return reject("storage_denied");
  }
  const summary = fact.status;
  if (
    summary !== attempt.receipt.outcome &&
    !(summary === "accepted" && attempt.acceptance) &&
    !(summary === "merged" && attempt.merge)
  ) {
    return reject("unverified_fact");
  }
  const destination =
    target === "timeline" ? `room:${fact.root.roomId}` : `hub:${fact.root.roomId}`;
  const stream = inbox.filter(
    (entry) =>
      sameRoot(entry.root, fact.root) &&
      entry.source === source &&
      entry.target === target &&
      entry.destination === destination &&
      entry.routeGeneration === routeGeneration,
  );
  const prior = stream.find((entry) => entry.event === event);
  if (prior) {
    return prior.dispatchId === fact.dispatchId &&
      prior.status === fact.status &&
      prior.sequence === sequence
      ? { inbox, actions: [], replay: true }
      : reject("event_conflict");
  }
  if (policy.cursor === undefined) {
    if (sequence <= stream.length) return reject("sequence_conflict");
    if (sequence !== stream.length + 1) return reject("sequence_gap", stream.length + 1);
  } else {
    const baseline = policy.cursor;
    if (sequence < baseline) return reject("sequence_conflict");
    if (stream.some((entry) => entry.sequence >= sequence)) {
      return reject(
        stream.some((entry) => entry.sequence === sequence)
          ? "event_conflict"
          : "sequence_conflict",
      );
    }
    if (sequence > baseline) {
      const present = new Set(stream.map((entry) => entry.sequence));
      for (let missingSequence = baseline; missingSequence < sequence; missingSequence += 1) {
        if (!present.has(missingSequence)) return reject("sequence_gap", missingSequence);
      }
    }
  }
  const next: Inbox = [
    ...inbox,
    { ...channel, root: item.root, destination, dispatchId: fact.dispatchId, status: summary },
  ];
  if (historical) {
    if (
      stream.some(
        (entry) => entry.dispatchId === fact.dispatchId && !entry.event.startsWith("gap:"),
      )
    ) {
      return reject("event_conflict");
    }
    return { inbox: next, actions: [] };
  }
  const dominated = stream.some(
    (entry) =>
      entry.dispatchId === fact.dispatchId &&
      entry.status !== "tombstone" &&
      stage[entry.status] >= stage[summary],
  );
  if (dominated) return { inbox: next, actions: [] };
  if (target === "timeline" && route) {
    return { inbox: next, actions: [{ kind: "display", route, summary }] };
  }
  return { inbox: next, actions: [{ kind: "publish", root: item.root, summary }] };
}
