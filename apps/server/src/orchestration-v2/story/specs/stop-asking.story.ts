// 职责：约束「批准并在本线程不再询问」的端到端行为：一次点击批准请求、升到 full-access，任务不中断。
// 边界：只经 Story 驱动真实编排内核与桩 provider，不触达具体适配器；适配器标记由各自测试覆盖。
// 不变量：每个可自动批准的请求恰好回答一次；提问与「任何模式都会问」的提示永不自动回答；
// 不支持会话内切换的 provider，其活跃会话不得被替换，下一回合才以新会话进入 full-access。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type ProviderRequestKind,
  type RuntimeMode,
  RuntimeRequestId,
  type ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import { Provider, Story, type Steps, type StoryProviderConfig, Thread } from "../Story.ts";
import type { CommandContext } from "../ThreadCommands.ts";

/** Fixes its permission mode when the session opens, as Claude Code, Pi and most ACP agents do. */
const fixedMode: StoryProviderConfig = {
  scriptOpenSession: true,
  capabilities: {
    sessions: {
      supportsRuntimeModeSwitchInSession: false,
      supportsMultipleProviderThreadsPerSession: false,
    },
  },
};

const requestStatuses = (p: OrchestrationV2ThreadProjection) =>
  Object.fromEntries(
    p.runtimeRequests.map((request) => [
      request.id,
      request.status === "resolved" ? request.decision : request.status,
    ]),
  );

const sessionStatuses = (p: OrchestrationV2ThreadProjection) =>
  p.providerSessions.map((session) => session.status);

const requestEvents = (events: ReadonlyArray<OrchestrationV2DomainEvent>, id: string) =>
  events.flatMap((event) =>
    event.type === "runtime-request.updated" && event.payload.id === id
      ? [event.payload.status]
      : [],
  );

const ask = (
  threadId: ThreadId,
  id: string,
  input: Omit<Parameters<typeof Provider.approvalRequest>[1], "id"> = {},
) => Story.emit(Provider.approvalRequest(threadId, { id, card: {}, ...input }));

const accepted = (threadId: ThreadId, ...requestIds: ReadonlyArray<string>): ReadonlyArray<Steps> =>
  requestIds.flatMap((requestId) => [
    Story.call(Provider.respondToRuntimeRequest, {
      threadId,
      requestId: RuntimeRequestId.make(requestId),
      decision: "accept",
    }),
    Story.succeed(Provider.respondToRuntimeRequest),
  ]);

const stopAsking = (threadId: ThreadId, requestId: string, commandId?: CommandId) =>
  Thread.respond(threadId, requestId, {
    decision: "accept",
    stopAsking: true,
    ...(commandId === undefined ? {} : { commandId }),
  });

const flat = (...steps: ReadonlyArray<Steps | ReadonlyArray<Steps>>) =>
  steps.flat(2) as Exclude<Steps, ReadonlyArray<unknown>>[];

describe("Spec: Stop asking in a thread", () => {
  const story = Story.make({ name: "stop-asking", providers: { fixed: fixedMode } });

  const supervised = (threadId: ThreadId, runtimeMode: RuntimeMode = "approval-required") => [
    Story.when(Thread.create(threadId, { runtimeMode })),
    Story.when(Thread.send(threadId, "ship it")),
    Story.call(Provider.openSession, { threadId, runtimeMode }),
    Story.succeed(Provider.openSession),
    Story.call(Provider.startTurn, { threadId, runtimeMode }),
    Story.succeed(Provider.startTurn),
    Story.emit(Provider.turnRunning(threadId)),
  ];

  it.effect(
    "finishes the task in the session it started and opens the next turn in full access",
    () => {
      const t1 = Thread.ref("stop-asking-fixed");
      const kinds: ReadonlyArray<ProviderRequestKind> = [
        "command",
        "file-change",
        "file-read",
        "permission",
        "mcp-elicitation",
      ];
      return story(
        ...supervised(t1),
        ask(t1, "clicked"),
        Story.projection(t1, (p) => assert.equal(p.runtimeRequests[0]?.status, "pending")),
        Story.when(stopAsking(t1, "clicked")),
        ...accepted(t1, "clicked"),
        Story.projection(t1, (p) => {
          assert.equal(p.thread.runtimeMode, "full-access");
          assert.deepEqual(sessionStatuses(p), ["ready"]);
        }),

        // Every kind full access skips is answered without a person, and never shows as waiting.
        ...kinds.flatMap((kind) => [
          ask(t1, `later-${kind}`, { kind }),
          ...accepted(t1, `later-${kind}`),
        ]),
        ...kinds.map((kind) =>
          Story.events(t1, (events) =>
            assert.deepEqual(requestEvents(events, `later-${kind}`), ["resolved"]),
          ),
        ),
        Story.projection(t1, (p) => {
          for (const kind of kinds) {
            const item = p.turnItems.find(
              (candidate) =>
                candidate.type === "approval_request" && candidate.requestId === `later-${kind}`,
            );
            assert.equal(item?.status, "completed");
            assert.equal(requestStatuses(p)[`later-${kind}`], "accept");
          }
          assert.deepEqual(
            p.runs.map((run) => run.status),
            ["running"],
          );
          assert.deepEqual(sessionStatuses(p), ["ready"]);
        }),
        Story.shell(t1, (shell) => assert.isNull(shell.pendingRuntimeRequest)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed"]),

        // The provider takes a mode only when a session opens, so the next turn gets a fresh one
        // that resumes the same native conversation.
        Story.when(Thread.send(t1, "and again")),
        Story.call(Provider.openSession, {
          threadId: t1,
          runtimeMode: "full-access",
          nativeThreadId: `native:fixed:${t1}`,
        }),
        Story.succeed(Provider.openSession),
        Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "full-access" }),
        Story.succeed(Provider.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        // A session really in full access asks only what it asks in every mode.
        ask(t1, "raised-in-full-access"),
        Story.projection(t1, (p) =>
          assert.equal(requestStatuses(p)["raised-in-full-access"], "pending"),
        ),
        Story.emit(Provider.turnCompleted(t1)),
        Story.runs(t1, ["completed", "completed"]),
      );
    },
  );

  it.effect("accepts what already waits, including a native subagent's request", () => {
    const t1 = Thread.ref("stop-asking-parallel");
    const child = Thread.ref("stop-asking-child");
    return story(
      ...supervised(t1),
      Story.emit(Provider.nativeChild(t1, { child, status: "running" })),
      ask(t1, "first"),
      ask(t1, "second", { kind: "file-change" }),
      ask(t1, "childs", { child }),
      ask(t1, "every-mode", { card: { fullAccessOverride: "provider_check" } }),
      ask(t1, "no-plain-accept", {
        card: { options: [{ decision: "acceptAlways", label: "Always" }] },
      }),
      Story.emit(Provider.userInputRequest(t1, { id: "question" })),
      Story.when(stopAsking(t1, "second")),
      ...accepted(t1, "second", "childs", "first"),
      Story.projection(t1, (p) =>
        assert.deepEqual(requestStatuses(p), {
          first: "accept",
          second: "accept",
          childs: "accept",
          "every-mode": "pending",
          "no-plain-accept": "pending",
          question: "pending",
        }),
      ),
      ask(t1, "childs-next", { child }),
      ...accepted(t1, "childs-next"),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("keeps asking what a full access session would ask too", () => {
    const t1 = Thread.ref("stop-asking-every-mode");
    return story(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      ask(t1, "ask-rule", { card: { fullAccessOverride: "ask_rule" } }),
      ask(t1, "push", {
        card: { pushHooks: { branch: "main", files: ["pre-push"], commands: [] } },
      }),
      ask(t1, "always-only", {
        card: { options: [{ decision: "acceptAlways", label: "Always" }] },
      }),
      Story.emit(Provider.approvalRequest(t1, { id: "unexplained" })),
      Story.emit(Provider.userInputRequest(t1, { id: "question" })),
      Story.projection(t1, (p) =>
        assert.deepEqual(requestStatuses(p), {
          clicked: "accept",
          "ask-rule": "pending",
          push: "pending",
          "always-only": "pending",
          unexplained: "pending",
          question: "pending",
        }),
      ),
      // The button does nothing for them either: the whole command is refused.
      Story.when(stopAsking(t1, "ask-rule")),
      Story.rejected("OrchestratorStopAskingRefusedError"),
      Story.when(stopAsking(t1, "question")),
      Story.rejected("OrchestratorStopAskingRefusedError"),
      Story.projection(t1, (p) => assert.equal(requestStatuses(p)["ask-rule"], "pending")),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("asks again at once when the person picks the session's own mode mid-turn", () => {
    const t1 = Thread.ref("stop-asking-lowered");
    return story(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      Story.when(Thread.setRuntimeMode(t1, "approval-required")),
      ask(t1, "after-lowering"),
      Story.projection(t1, (p) => {
        assert.equal(p.thread.runtimeMode, "approval-required");
        assert.equal(requestStatuses(p)["after-lowering"], "pending");
        assert.deepEqual(sessionStatuses(p), ["ready"]);
      }),
      // The way back in works as often as the way out.
      Story.when(stopAsking(t1, "after-lowering")),
      ...accepted(t1, "after-lowering"),
      // A mode between the session's and full access also asks again; the session is the stricter.
      Story.when(Thread.setRuntimeMode(t1, "auto-accept-edits")),
      ask(t1, "after-second-lowering"),
      Story.projection(t1, (p) =>
        assert.equal(requestStatuses(p)["after-second-lowering"], "pending"),
      ),
      Story.when(Thread.respond(t1, "after-second-lowering", { decision: "accept" })),
      ...accepted(t1, "after-second-lowering"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "next")),
      Story.call(Provider.openSession, { threadId: t1, runtimeMode: "auto-accept-edits" }),
      Story.succeed(Provider.openSession),
      Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "auto-accept-edits" }),
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect("keeps the session when the person returns to its own mode between turns", () => {
    const t1 = Thread.ref("stop-asking-returned");
    return story(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.setRuntimeMode(t1, "approval-required")),
      Story.when(Thread.send(t1, "next")),
      Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "approval-required" }),
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect("still refuses a mode stricter than the running session's", () => {
    const t1 = Thread.ref("stop-asking-stricter");
    return story(
      ...supervised(t1, "auto-accept-edits"),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      Story.when(Thread.setRuntimeMode(t1, "approval-required")),
      Story.rejected("OrchestratorRuntimeModeBusyError"),
      Story.when(Thread.setRuntimeMode(t1, "auto-accept-edits")),
      ask(t1, "asked"),
      Story.projection(t1, (p) => assert.equal(requestStatuses(p).asked, "pending")),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("replays a repeated click and refuses an agent's", () => {
    const t1 = Thread.ref("stop-asking-repeated");
    const click = stopAsking(t1, "clicked", CommandId.make("click-once"));
    return story(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(
        Thread.respond(t1, "clicked", {
          decision: "accept",
          stopAsking: true,
          createdBy: "agent",
        }),
      ),
      Story.rejected("OrchestratorStopAskingRefusedError"),
      Story.projection(t1, (p) => {
        assert.equal(p.thread.runtimeMode, "approval-required");
        assert.equal(requestStatuses(p).clicked, "pending");
      }),
      Story.when(click),
      ...accepted(t1, "clicked"),
      Story.when(Thread.setRuntimeMode(t1, "approval-required")),
      Story.when(click),
      // The replay neither answers again nor raises the mode the person lowered since.
      Story.projection(t1, (p) => assert.equal(p.thread.runtimeMode, "approval-required")),
      Story.events(t1, (events) =>
        assert.deepEqual(requestEvents(events, "clicked"), ["pending", "resolved"]),
      ),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("keeps a session whose background work a replacement would end", () => {
    let working = true;
    const background = Story.make({
      name: "stop-asking-background",
      providers: {
        fixed: { ...fixedMode, hasPendingBackgroundWork: Effect.sync(() => working) },
      },
    });
    const t1 = Thread.ref("stop-asking-background");
    return background(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "while it builds")),
      Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "approval-required" }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      ask(t1, "second-turn"),
      ...accepted(t1, "second-turn"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.projection(t1, () => {
        working = false;
      }),
      Story.when(Thread.send(t1, "after the build")),
      Story.call(Provider.openSession, { threadId: t1, runtimeMode: "full-access" }),
      Story.succeed(Provider.openSession),
      Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "full-access" }),
      Story.succeed(Provider.startTurn),
    );
  });

  it.effect("refuses a lower mode while the next turn is starting in full access", () => {
    // The start service has read the mode and asks whether the old session still works.
    let commands: CommandContext | undefined;
    let lowersWhileStarting = false;
    let refusal: string | undefined;
    const t1 = Thread.ref("stop-asking-starting");
    const lower = Thread.setRuntimeMode(t1, "approval-required");
    const starting = Story.make({
      name: "stop-asking-starting",
      providers: {
        fixed: {
          ...fixedMode,
          hasPendingBackgroundWork: Effect.gen(function* () {
            if (lowersWhileStarting && commands !== undefined) {
              lowersWhileStarting = false;
              const command = yield* lower.build(commands, t1, t1).pipe(Effect.orDie);
              const result = yield* Effect.result(commands.orchestrator.dispatch(command));
              refusal = result._tag === "Failure" ? result.failure._tag : "accepted";
            }
            return false;
          }),
        },
      },
    });
    const send = Thread.send(t1, "next");
    return starting(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when({
        ...send,
        build: (context, threadId) => {
          commands = context;
          lowersWhileStarting = true;
          return send.build(context, threadId, threadId);
        },
      }),
      Story.call(Provider.openSession, { threadId: t1, runtimeMode: "full-access" }),
      Story.projection(t1, (p) => {
        assert.equal(refusal, "OrchestratorRuntimeModeBusyError");
        assert.equal(p.thread.runtimeMode, "full-access");
      }),
      Story.succeed(Provider.openSession),
      Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "full-access" }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(t1)),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("cancels what a stopped turn still asks instead of answering it", () => {
    const t1 = Thread.ref("stop-asking-stopped");
    return story(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      Story.when(Thread.interrupt(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      ask(t1, "late"),
      Story.projection(t1, (p) => assert.equal(requestStatuses(p).late, "pending")),
      Story.succeed(Provider.interruptTurn),
      Story.emit(Provider.turnInterrupted(t1)),
      Story.projection(t1, (p) => {
        assert.equal(requestStatuses(p).late, "cancelled");
        assert.isFalse(p.turnItems.some((item) => item.type === "error"));
      }),
    );
  });

  it.effect("refuses where the provider would run full access in a lower mode", () => {
    const limited = Story.make({
      name: "stop-asking-unsupported",
      providers: { fixed: fixedMode },
      supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
    });
    const t1 = Thread.ref("stop-asking-unsupported");
    return limited(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      Story.rejected("OrchestratorStopAskingRefusedError", /does not offer Full access/),
      Story.projection(t1, (p) => {
        assert.equal(p.thread.runtimeMode, "approval-required");
        assert.equal(requestStatuses(p).clicked, "pending");
      }),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("refuses above the organization's limit and leaves the request waiting", () => {
    const managed = Story.make({
      name: "stop-asking-managed",
      providers: { fixed: fixedMode },
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    });
    const t1 = Thread.ref("stop-asking-managed");
    const click = stopAsking(t1, "clicked", CommandId.make("managed-click"));
    return managed(
      ...supervised(t1),
      ask(t1, "clicked"),
      Story.when(click),
      Story.rejected("OrchestratorRuntimeModeAboveCeilingError"),
      Story.when(click),
      Story.rejected("OrchestratorRuntimeModeAboveCeilingError"),
      Story.projection(t1, (p) => {
        assert.equal(p.thread.runtimeMode, "approval-required");
        assert.equal(requestStatuses(p).clicked, "pending");
      }),
      Story.when(Thread.respond(t1, "clicked", { decision: "accept" })),
      ...accepted(t1, "clicked"),
      Story.emit(Provider.turnCompleted(t1)),
    );
  });

  it.effect("answers for a provider that switches in session until its next turn", () => {
    const switching = Story.make({ name: "stop-asking-switching" });
    const t1 = Thread.ref("stop-asking-switching");
    return switching(
      Story.when(Thread.create(t1, { runtimeMode: "approval-required" })),
      Story.when(Thread.send(t1, "ship it")),
      Story.turnStarts(t1),
      ask(t1, "clicked"),
      Story.when(stopAsking(t1, "clicked")),
      ...accepted(t1, "clicked"),
      ask(t1, "later"),
      ...accepted(t1, "later"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.when(Thread.send(t1, "next")),
      Story.call(Provider.startTurn, { threadId: t1, runtimeMode: "full-access" }),
      Story.succeed(Provider.startTurn),
      Story.projection(t1, (p) => assert.deepEqual(sessionStatuses(p), ["ready"])),
    );
  });

  it("∀ interleaving of a request and the click, answers each request exactly once", async () => {
    // What one side read goes stale while it pauses, unless the thread's lock holds the other back.
    let pauses: ReadonlyArray<number> = [0];
    let racing = false;
    let reads = 0;
    const paused = <A, E, R>(read: Effect.Effect<A, E, R>) =>
      Effect.tap(read, () =>
        racing
          ? Effect.yieldNow.pipe(Effect.repeat({ times: pauses[reads++ % pauses.length]! }))
          : Effect.void,
      );
    const interleaved = Story.make({
      name: "stop-asking-race",
      providers: { fixed: fixedMode },
      wrapProjectionStore: (store) => ({
        ...store,
        findThread: (threadId) => paused(store.findThread(threadId)),
        getThread: (threadId) => paused(store.getThread(threadId)),
        getRuntimeRequest: (threadId, id) => paused(store.getRuntimeRequest(threadId, id)),
        getRuntimeResponseContext: (threadId, id) =>
          paused(store.getRuntimeResponseContext(threadId, id)),
        getThreadRecords: (threadId, sections, filter) =>
          paused(store.getThreadRecords(threadId, sections, filter)),
      }),
    });
    let settledByClick = 0;
    let settledOnArrival = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("command" as const, "event" as const),
        fc.integer({ min: 0, max: 12 }),
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 9 }),
        async (first, yields, drawnPauses) => {
          const t1 = Thread.ref("stop-asking-race");
          pauses = drawnPauses;
          racing = false;
          reads = 0;
          const steps = flat(
            supervised(t1),
            ask(t1, "clicked"),
            Story.projection(t1, () => {
              racing = true;
            }),
            Story.race(
              stopAsking(t1, "clicked"),
              Provider.approvalRequest(t1, { id: "racing", card: {} }),
              { first, yields },
            ),
            Story.projection(t1, () => {
              racing = false;
            }),
            accepted(t1, "clicked", "racing"),
            Story.events(t1, (events) => {
              const statuses = requestEvents(events, "racing");
              assert.equal(statuses.filter((status) => status === "resolved").length, 1);
              if (statuses[0] === "pending") settledByClick += 1;
              else settledOnArrival += 1;
            }),
            Story.emit(Provider.turnCompleted(t1)),
          );
          // An answer too many leaves a provider call unanswered, which fails the story.
          await Effect.runPromise(interleaved(...steps).pipe(Effect.provide(TestClock.layer())));
        },
      ),
      { numRuns: 30 },
    );
    assert.isAbove(settledByClick, 0);
    assert.isAbove(settledOnArrival, 0);
  });
});
