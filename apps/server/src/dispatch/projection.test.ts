// 职责：W3-03 source fact 投递验真、连续 sequence、tombstone/replay/stage 规则纯函数回归。
import { assert, describe, it } from "@effect/vitest";
import {
  DispatchAttemptId,
  DispatchBindingId,
  DispatchTaskId,
  RoomId,
  RoomMemberInstanceId,
  ThreadId,
  type DispatchBindingState,
  type DispatchFact,
  type DispatchLease,
  type DispatchNodePlan,
  type DispatchRoute,
  type DispatchSourceRecord,
} from "@n9tools/contracts";

import { canRoute, type State } from "./model.ts";
import { project, type Inbox, type Publication } from "./projection.ts";

const roomId = RoomId.make("room-1");
const root = { roomId, bindingId: DispatchBindingId.make("b1") };
const taskId = DispatchTaskId.make("A");
const route: DispatchRoute = {
  roomId,
  routeGeneration: 1,
  instanceId: RoomMemberInstanceId.make("rmi:worker-1"),
  threadId: ThreadId.make("dispatch-thread:att-1"),
};
const lease: DispatchLease = {
  dispatchId: DispatchAttemptId.make("att-1"),
  epoch: 1,
  session: "s",
  incarnation: "i",
  operation: "dispatch.worker",
  worker: "dispatch-thread:att-1",
  placement: { projectId: "proj-1" as never, baseRef: "main" },
  route,
};
const node: DispatchNodePlan = {
  task: taskId,
  parent: null,
  dependencies: [],
  inputs: [],
  rules: [{ key: "tests", kind: "check", issuer: "ci" }],
  reviewer: "owner",
  merge: null,
};
const digest = "a".repeat(40);

const item = (overrides: Partial<DispatchBindingState> = {}): DispatchBindingState => ({
  root,
  run: "run-1",
  plan: 1,
  version: 2,
  owner: "owner",
  closed: false,
  tasks: [
    {
      node,
      phase: "review_pending",
      history: [],
      current: {
        lease,
        mode: "initial",
        exited: false,
        missing: [],
        questions: [],
        waits: [],
        receipt: {
          v: 1,
          task: taskId,
          dispatchId: lease.dispatchId,
          epoch: 1,
          outcome: "succeeded",
          artifact: "output",
        },
        artifact: digest,
        acceptance: { reviewer: "owner", evidence: ["tests"] },
      },
    },
  ],
  ...overrides,
});
const stateOf = (binding = item(), stops: State["stops"] = []): State => ({
  items: [binding],
  stops,
  requests: [],
});

const access = { route, allowed: true, exists: true, active: true };
const record: DispatchSourceRecord = {
  source: "run",
  event: "e1",
  sequence: 1,
  root,
  task: taskId,
  dispatchId: lease.dispatchId,
  epoch: 1,
  route,
  kind: "execution",
  status: "succeeded",
};
const publication: Publication = {
  root,
  authorized: true,
  source: "run",
  records: [record],
  routeGeneration: 1,
  access,
  storage: "restricted",
};
const delivery = {
  v: 1,
  source: "run",
  event: "e1",
  sequence: 1,
  target: "timeline",
  routeGeneration: 1,
} as const;
const fact: DispatchFact = {
  root,
  task: taskId,
  dispatchId: lease.dispatchId,
  epoch: 1,
  route,
  status: "succeeded",
};

describe("dispatch projection", () => {
  it("projects verified timeline facts and refuses gaps, replays and forged records", () => {
    const first = project(stateOf(), [], delivery, fact, publication);
    assert.deepEqual(first.actions, [{ kind: "display", route, summary: "succeeded" }]);
    const replay = project(stateOf(), first.inbox, delivery, fact, publication);
    assert.deepEqual(replay, { inbox: first.inbox, replay: true, actions: [] });

    const gapRecord: DispatchSourceRecord = { ...record, event: "e2", sequence: 2 };
    const gap = project(stateOf(), [], { ...delivery, event: "e2", sequence: 2 }, fact, {
      ...publication,
      records: [gapRecord],
    });
    assert.equal(gap.rejection, "sequence_gap");
    assert.equal(gap.missing, 1);

    const forged = project(stateOf(), [], delivery, { ...fact, status: "accepted" }, publication);
    assert.equal(forged.rejection, "event_conflict");

    const acceptedFact: DispatchFact = { ...fact, status: "accepted" };
    const acceptedRecord: DispatchSourceRecord = {
      ...record,
      event: "e2",
      sequence: 2,
      kind: "acceptance",
      status: "accepted",
    };
    const accepted = project(
      stateOf(),
      first.inbox,
      { ...delivery, event: "e2", sequence: 2 },
      acceptedFact,
      { ...publication, records: [acceptedRecord] },
    );
    assert.isUndefined(accepted.rejection);
    assert.deepEqual(accepted.actions, [{ kind: "display", route, summary: "accepted" }]);
  });

  it("accepts hub delivery only with restricted storage and keeps stale attempts fenced", () => {
    const hub = project(stateOf(), [], { ...delivery, target: "hub" }, fact, publication);
    assert.deepEqual(hub.actions, [{ kind: "publish", root, summary: "succeeded" }]);
    const shared = project(stateOf(), [], { ...delivery, target: "hub" }, fact, {
      ...publication,
      storage: "shared",
    });
    assert.equal(shared.rejection, "storage_denied");
  });

  it("checks route stops with member/round scope", () => {
    const other = RoomMemberInstanceId.make("rmi:other");
    const otherRoute: DispatchRoute = { ...route, instanceId: other };
    const otherAccess = { route: otherRoute, allowed: true, exists: true, active: true };
    const memberStops = [{ root, route, scope: "member" as const }];
    assert.isFalse(canRoute(root, route, access, memberStops));
    assert.isTrue(canRoute(root, otherRoute, otherAccess, memberStops));
    const roundStops = [{ root, route, scope: "round" as const }];
    assert.isFalse(canRoute(root, route, access, roundStops));
    assert.isFalse(canRoute(root, otherRoute, otherAccess, roundStops));
    assert.isFalse(canRoute(root, route, { ...access, active: false }, []));
    assert.isFalse(canRoute(root, route, { ...access, route: otherRoute }, []));
  });

  it("suppresses historical failures and old visible stages while keeping their slots", () => {
    const newerLease: DispatchLease = {
      ...lease,
      dispatchId: DispatchAttemptId.make("att-2"),
      epoch: 2,
      incarnation: "i2",
    };
    const binding: DispatchBindingState = {
      ...item(),
      tasks: [
        {
          node,
          phase: "running",
          history: [
            {
              lease,
              mode: "initial",
              exited: true,
              missing: [],
              questions: [],
              waits: [],
              receipt: {
                v: 1,
                task: taskId,
                dispatchId: lease.dispatchId,
                epoch: 1,
                outcome: "failed",
                artifact: null,
              },
            },
          ],
          current: {
            lease: newerLease,
            mode: "initial",
            exited: false,
            missing: [],
            questions: [],
            waits: [],
          },
        },
      ],
    };
    const state: State = { items: [binding], stops: [], requests: [] };
    const historicalFact: DispatchFact = { ...fact, epoch: 1, status: "failed" };
    const historicalRecord: DispatchSourceRecord = {
      ...record,
      kind: "execution",
      status: "failed",
    };
    const historical = project(state, [], delivery, historicalFact, {
      ...publication,
      records: [historicalRecord],
    });
    assert.isUndefined(historical.rejection);
    assert.deepEqual(historical.actions, []);
    assert.equal(historical.inbox.length, 1);

    const firstSaved: Inbox = project(stateOf(), [], delivery, fact, publication).inbox;
    const acceptedRecord: DispatchSourceRecord = {
      ...record,
      event: "e2",
      sequence: 2,
      kind: "acceptance",
      status: "accepted",
    };
    const accepted = project(
      stateOf(),
      firstSaved,
      { ...delivery, event: "e2", sequence: 2 },
      { ...fact, status: "accepted" },
      { ...publication, records: [acceptedRecord] },
    );
    assert.equal(accepted.inbox.length, 2);
    const oldRecord: DispatchSourceRecord = { ...record, event: "e3", sequence: 3 };
    const suppressed = project(
      stateOf(),
      accepted.inbox,
      { ...delivery, event: "e3", sequence: 3 },
      fact,
      { ...publication, records: [oldRecord] },
    );
    assert.isUndefined(suppressed.rejection);
    assert.deepEqual(suppressed.actions, []);
    assert.equal(suppressed.inbox.length, 3);
  });

  it("accepts historical facts when a gap tombstone in the inbox shares the dispatch id", () => {
    const oldRoute: DispatchRoute = {
      ...route,
      threadId: ThreadId.make("dispatch-thread:att-0"),
    };
    const oldLease: DispatchLease = {
      ...lease,
      dispatchId: DispatchAttemptId.make("att-0"),
      epoch: 1,
      worker: "dispatch-thread:att-0",
      route: oldRoute,
    };
    const currentLease: DispatchLease = {
      ...lease,
      dispatchId: DispatchAttemptId.make("att-2"),
      epoch: 2,
      worker: "dispatch-thread:att-2",
      route: { ...route, threadId: ThreadId.make("dispatch-thread:att-2") },
    };
    const oldRecord: DispatchSourceRecord = {
      ...record,
      event: "e2",
      sequence: 2,
      dispatchId: oldLease.dispatchId,
      epoch: 1,
      route: oldRoute,
      status: "failed",
    };
    const binding: DispatchBindingState = {
      root,
      run: "run-1",
      plan: 1,
      version: 3,
      owner: "owner",
      closed: false,
      tasks: [
        {
          node,
          phase: "placing",
          history: [
            {
              lease: oldLease,
              mode: "initial",
              exited: true,
              missing: [],
              questions: [],
              waits: [],
              receipt: {
                v: 1,
                task: taskId,
                dispatchId: oldLease.dispatchId,
                epoch: 1,
                outcome: "failed",
                artifact: null,
              },
              placementStatus: "failed",
            },
          ],
          current: {
            lease: currentLease,
            mode: "retry",
            exited: false,
            missing: [],
            questions: [],
            waits: [],
          },
        },
      ],
    };
    const inbox: Inbox = [
      {
        v: 1,
        source: "run",
        event: "gap:run:1",
        sequence: 1,
        target: "timeline",
        routeGeneration: 1,
        root,
        dispatchId: oldLease.dispatchId,
        status: "tombstone",
        destination: "room:room-1",
      },
    ];
    const decision = project(
      stateOf(binding),
      inbox,
      { ...delivery, event: "e2", sequence: 2 },
      { ...fact, dispatchId: oldLease.dispatchId, route: oldRoute, status: "failed" },
      {
        ...publication,
        records: [oldRecord],
        access: { route: oldRoute, allowed: true, exists: true, active: true },
      },
    );
    assert.isUndefined(decision.rejection);
    assert.deepEqual(decision.actions, []);
    assert.equal(decision.inbox.length, 2);
  });
});
