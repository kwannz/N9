/**
 * 职责：验证 threadDetail 增量选择器与从零推导等价。
 * 边界：只驱动投影 reducer 与客户端 Atom；不发起 RPC，不访问真实时钟。
 * 不变量：任意事件序列及合批后，长驻 Atom 的值必须等于新建 Atom 对同一投影的值；
 * 见证计数保证命中单行替换快路径，且快路径上确有结果发生变化的情形。
 */
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@n9tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as fc from "fast-check";

import {
  applyOrchestrationV2ProjectionEvent,
  getProjectionArrayReplacementIndex,
} from "./orchestrationV2Projection.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadDetailAtoms } from "./threadDetail.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

const SLOTS = [0, 1, 2] as const;
const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
const itemId = (slot: number) => TurnItemId.make(`reply-${slot}`);
const requestId = (slot: number) => RuntimeRequestId.make(`request-${slot}`);

const itemBase = (id: TurnItemId, ordinal: number) => ({
  id,
  threadId: v2ThreadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "running" as const,
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
});
const reply = (slot: number, text: string, ordinal = slot * 2 + 1): OrchestrationV2TurnItem => ({
  ...itemBase(itemId(slot), ordinal),
  type: "assistant_message",
  messageId: MessageId.make(`reply-message-${slot}`),
  text,
  streaming: true,
});
const question = (slot: number, text: string): OrchestrationV2TurnItem => ({
  ...itemBase(TurnItemId.make(`question-${slot}`), slot * 2 + 2),
  type: "user_input_request",
  requestId: requestId(slot),
  responseMode: "message",
  questions: [
    { id: "q", header: "Q", question: text, required: true, allowCustomAnswer: true, options: [] },
  ],
});
// Only the Stop of the running run counts; one for the queued run must not show.
const stop = (slot: number, unresponsive: boolean): OrchestrationV2TurnItem => ({
  ...itemBase(TurnItemId.make(`stop-${slot}`), slot + 20),
  runId: RunId.make(`run-${slot}`),
  type: "run_interrupt_request",
  message: "Stop",
  ...(unresponsive ? { unresponsiveAt: v2Now } : {}),
});
const request = (
  slot: number,
  pending: boolean,
): OrchestrationV2ThreadProjection["runtimeRequests"][number] => ({
  id: requestId(slot),
  nodeId: NodeId.make("node"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status: pending ? "pending" : "resolved",
  responseCapability: { type: "message" },
  createdAt: v2Now,
  resolvedAt: pending ? null : v2Now,
});
const message = (
  slot: number,
  text: string,
  automatic: boolean,
): OrchestrationV2ConversationMessage => ({
  createdBy: "user",
  creationSource: "web",
  id: MessageId.make(`message-${slot}`),
  threadId: v2ThreadId,
  runId: null,
  nodeId: null,
  role: "user",
  text,
  attachments: [],
  streaming: true,
  createdAt: v2Now,
  updatedAt: v2Now,
  ...(automatic
    ? {
        notification: {
          source: { kind: "monitor" as const },
          outcome: "completed" as const,
          summary: "Done",
        },
      }
    : {}),
});
const run = (slot: number, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: RunId.make(`run-${slot}`),
  threadId: v2ThreadId,
  ordinal: slot + 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message-${slot}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: v2Now,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

type Change = Pick<OrchestrationV2DomainEvent, "type" | "payload">;
const slot = fc.constantFrom(...SLOTS);
const text = fc.constantFrom("", "Hello", "Hello world", "/compact");
const change: fc.Arbitrary<Change> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc
      .tuple(slot, text)
      .map(([at, value]): Change => ({ type: "turn-item.updated", payload: reply(at, value) })),
  },
  // Moves the row, so a remembered index goes stale.
  fc.tuple(slot, text, fc.integer({ min: 1, max: 9 })).map(([at, value, ordinal]): Change => ({
    type: "turn-item.updated",
    payload: reply(at, value, ordinal),
  })),
  fc
    .tuple(slot, text)
    .map(([at, value]): Change => ({ type: "turn-item.updated", payload: question(at, value) })),
  fc.tuple(slot, fc.boolean()).map(([at, unresponsive]): Change => ({
    type: "turn-item.updated",
    payload: stop(at, unresponsive),
  })),
  fc.tuple(slot, fc.boolean()).map(([at, pending]): Change => ({
    type: "runtime-request.updated",
    payload: request(at, pending),
  })),
  {
    weight: 4,
    arbitrary: fc.tuple(slot, text, fc.boolean()).map(([at, value, automatic]): Change => ({
      type: "message.updated",
      payload: message(at, value, automatic),
    })),
  },
  fc
    .tuple(slot, fc.constantFrom("queued", "running", "completed"))
    .map(([at, status]): Change => ({ type: "run.updated", payload: run(at, status) })),
);

// The timeline holds its rows while text streams, so only the text may lag behind.
const withoutStreamedText = ({
  item,
  ...row
}: OrchestrationV2ThreadProjection["visibleTurnItems"][number]) => {
  if (item.type !== "assistant_message") return { ...row, item };
  const { text, ...rest } = item;
  return { ...row, item: { ...rest, empty: text.trim().length === 0 } };
};

const stateOf = (projection: OrchestrationV2ThreadProjection) =>
  AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });

function mountDetail(projection: OrchestrationV2ThreadProjection) {
  const stateAtom = Atom.make(stateOf(projection));
  const atoms = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const registry = AtomRegistry.make();
  const pending = atoms.pendingRequestsAtom(ref);
  const workflow = atoms.queueWorkflowAtom(ref);
  const count = atoms.queuedCountAtom(ref);
  const runStop = atoms.runStopAtom(ref);
  const timeline = atoms.timelineVisibleTurnItemsAtom(ref);
  const texts = SLOTS.map((at) => atoms.assistantMessageTextAtom(ref, itemId(at)));
  registry.mount(pending);
  registry.mount(workflow);
  registry.mount(count);
  registry.mount(runStop);
  registry.mount(timeline);
  for (const atom of texts) registry.mount(atom);
  return {
    set: (next: OrchestrationV2ThreadProjection) => registry.set(stateAtom, stateOf(next)),
    read: () => ({
      pending: registry.get(pending),
      workflow: registry.get(workflow),
      count: registry.get(count),
      runStop: registry.get(runStop),
      timeline: registry.get(timeline).map(withoutStreamedText),
      texts: texts.map((atom) => registry.get(atom)),
    }),
    timelineRows: () => registry.get(timeline),
    dispose: () => registry.dispose(),
  };
}

it("incremental thread detail atoms match a fresh derivation after any event sequence", () => {
  const witness = {
    itemReplacedWhilePending: 0,
    pendingChangedByReplacement: 0,
    messageReplacedWhileQueued: 0,
    queueChangedByReplacement: 0,
    countChangedByReplacement: 0,
    timelineHeldThroughText: 0,
    runStopChanged: 0,
  };
  fc.assert(
    fc.property(
      // Each batch reaches the atoms as one state, as coalesced deltas do.
      fc.array(fc.array(change, { minLength: 1, maxLength: 2 }), { minLength: 1, maxLength: 16 }),
      (batches) => {
        let projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          runs: [run(0, "running"), run(1, "queued")],
          messages: [message(0, "Go", false), message(1, "Next", false)],
          runtimeRequests: [request(0, true)],
        };
        const live = mountDetail(projection);
        let before = live.read();
        for (const batch of batches) {
          const previous = projection;
          const previousRows = live.timelineRows();
          for (const next of batch) {
            projection = applyOrchestrationV2ProjectionEvent(projection, {
              id: EventId.make("event"),
              threadId: v2ThreadId,
              occurredAt: v2Now,
              ...next,
            } as OrchestrationV2DomainEvent)!;
          }
          live.set(projection);
          const fresh = mountDetail(projection);
          const after = live.read();
          expect(after).toEqual(fresh.read());
          fresh.dispose();

          const replaced = (key: "turnItems" | "messages") =>
            previous.runs === projection.runs &&
            previous.runtimeRequests === projection.runtimeRequests &&
            getProjectionArrayReplacementIndex(previous[key], projection[key]) !== undefined;
          if (replaced("turnItems") && before.pending?.userInputs.length) {
            witness.itemReplacedWhilePending += 1;
            if (after.pending !== before.pending) witness.pendingChangedByReplacement += 1;
          }
          if (previous.turnItems !== projection.turnItems && live.timelineRows() === previousRows) {
            witness.timelineHeldThroughText += 1;
          }
          if (after.runStop?.state !== before.runStop?.state) witness.runStopChanged += 1;
          if (replaced("messages") && before.count > 0) {
            witness.messageReplacedWhileQueued += 1;
            if (after.workflow !== before.workflow) witness.queueChangedByReplacement += 1;
            if (after.count !== before.count) witness.countChangedByReplacement += 1;
          }
          before = after;
        }
        live.dispose();
      },
    ),
    { numRuns: 200, seed: 56151 },
  );
  for (const [name, hits] of Object.entries(witness)) expect(hits, name).toBeGreaterThan(0);
});
