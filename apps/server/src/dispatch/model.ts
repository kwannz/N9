// 职责：dispatch reducer 的内部类型、策略输入与纯 helper（不碰 DB/Effect）。
// 边界：唯一权威线上 ID 复用 @n9tools/contracts；Principal/Access/Policy 仅描述 reducer 所需最小语义。
// oxlint-disable effecttsgo/node-builtin-import -- Uses node:crypto sha256 for deterministic request/scope hashes.
import type {
  DispatchAttemptState,
  DispatchBindingState,
  DispatchDeathEvidence,
  DispatchEvidence,
  DispatchFact,
  DispatchLease,
  DispatchRole,
  DispatchRoot,
  DispatchRoute,
  DispatchStopRecord,
  DispatchTaskState,
} from "@n9tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

export type Principal = {
  readonly role: DispatchRole;
  readonly id: string;
  readonly fingerprint: string;
  readonly authorized: boolean;
  readonly lease?: DispatchLease;
};

export type Access = {
  readonly route: DispatchRoute;
  readonly allowed: boolean;
  readonly exists: boolean;
  readonly active: boolean;
};

export type InputAvailability = {
  readonly pointer: string;
  readonly digest: string;
  readonly reader: string;
  readonly storage: "shared" | "restricted";
  readonly accessible: boolean;
  readonly expires: number;
  readonly bytes: number;
};

export type Policy = {
  readonly item: {
    readonly root: DispatchRoot;
    readonly owner: string;
    readonly delegates: readonly string[];
    readonly version: number;
    readonly plan: number;
    readonly open: boolean;
  };
  readonly actor: Principal;
  readonly now: number;
  readonly launch?: DispatchLease;
  readonly access?: Access;
  readonly evidence: readonly DispatchEvidence[];
  readonly inputs: readonly InputAvailability[];
  readonly byteBudget: number;
  readonly deathEvidence?: readonly DispatchDeathEvidence[];
  readonly workerAtRest?: boolean;
};

export type Attempt = DispatchAttemptState;
export type Task = DispatchTaskState;
export type Binding = DispatchBindingState;

export type Result = {
  readonly version: number;
  readonly dispatchId?: string;
  readonly epoch?: number;
};

export type Stop = DispatchStopRecord;

export type State = {
  readonly items: readonly DispatchBindingState[];
  readonly stops: readonly Stop[];
  readonly requests: readonly {
    readonly key: string;
    readonly input: string;
    readonly result: Result;
  }[];
};

export type Action =
  | { readonly kind: "start"; readonly lease: DispatchLease; readonly missing: readonly string[] }
  | { readonly kind: "stop"; readonly lease: DispatchLease }
  | { readonly kind: "cleanup"; readonly lease: DispatchLease; readonly reason: string }
  | { readonly kind: "unlock"; readonly task: string }
  | {
      readonly kind: "forward";
      readonly lease: DispatchLease;
      readonly question: string;
      readonly answer: string;
    }
  | { readonly kind: "summary"; readonly fact: DispatchFact };

export type Change = {
  readonly item: DispatchBindingState;
  readonly actions: readonly Action[];
  readonly stop?: Stop;
  readonly result?: Partial<Result>;
};

export type Transition = {
  readonly state: State;
  readonly actions: readonly Action[];
  readonly rejection?: string;
  readonly audit?: { readonly code: string; readonly request: string };
  readonly result?: Result;
  readonly replay?: boolean;
};

export class DispatchRefusal extends Schema.TaggedError<DispatchRefusal>()("DispatchRefusal", {
  code: Schema.String,
}) {}

export function requireDispatch(condition: unknown, code: string): asserts condition {
  if (!condition) throw new DispatchRefusal({ code });
}

export function hash(value: unknown): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function requestKey({
  actor,
  request,
}: {
  readonly actor: Principal;
  readonly request: string;
}) {
  return hash([actor.role, actor.id, actor.fingerprint, request]);
}

export function sameRoot(a: DispatchRoot, b: DispatchRoot): boolean {
  return a.roomId === b.roomId && a.bindingId === b.bindingId;
}

export function sameRoute(a: DispatchRoute | null, b: DispatchRoute | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.roomId === b.roomId &&
    a.routeGeneration === b.routeGeneration &&
    a.instanceId === b.instanceId &&
    a.threadId === b.threadId
  );
}

export function sameLease(a: DispatchLease, b: DispatchLease | undefined): boolean {
  return (
    b !== undefined &&
    a.dispatchId === b.dispatchId &&
    a.epoch === b.epoch &&
    a.session === b.session &&
    a.incarnation === b.incarnation &&
    a.operation === b.operation &&
    a.worker === b.worker &&
    a.placement.projectId === b.placement.projectId &&
    a.placement.baseRef === b.placement.baseRef &&
    sameRoute(a.route, b.route)
  );
}

export function canRoute(
  root: DispatchRoot,
  route: DispatchRoute,
  access: Access | undefined,
  stops: readonly Stop[],
): boolean {
  if (
    !access ||
    access.allowed !== true ||
    access.exists !== true ||
    access.active !== true ||
    !sameRoute(route, access.route)
  ) {
    return false;
  }
  return !stops.some(
    (stop) =>
      sameRoot(stop.root, root) &&
      stop.route.roomId === route.roomId &&
      stop.route.routeGeneration === route.routeGeneration &&
      stop.route.threadId === route.threadId &&
      (stop.scope === "round" || stop.route.instanceId === route.instanceId),
  );
}
