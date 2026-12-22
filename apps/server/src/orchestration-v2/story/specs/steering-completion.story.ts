import { assert, describe, it } from "@effect/vitest";
import { RuntimeRequestId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Steering & Completion Races", () => {
  const story = Story.make({ name: "steering-completion" });

  it.effect(
    "promotes a steering message to the next run when completion wins during delivery",
    () => {
      const t1 = Thread.ref("steer-race-delivery");
      return story(
        Story.runningTurn(t1, "first"),

        // User steers while turn 1 is running; steerTurn suspends at the provider boundary.
        Story.when(Thread.steer(t1, "follow-up")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "follow-up" }),

        // Before steerTurn responds, turn 1 finishes and the provider rejects the late steer.
        Story.emit(Provider.turnCompleted(t1)),
        Story.fail(
          Provider.steerTurn,
          Provider.steerError("turn already completed", { undelivered: true }),
        ),

        // Server automatically starts a fresh run for the steering message.
        Story.turnStarts(t1, "follow-up"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect("a failed run's unanswered steer does not block the next send", () => {
    const t1 = Thread.ref("failed-with-unanswered-steer");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.steer(t1, "follow-up")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
      Story.emit(Provider.turnFailed(t1, { message: "provider disconnected" })),
      Story.runs(t1, ["failed", "queued:held"]),

      Story.when(Thread.send(t1, "retry")),
      Story.turnStarts(t1, "retry"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "follow-up"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["failed", "completed", "completed"]),
    );
  });

  // Accepted steers wait in one lane: `delivered` reached the agent, the next one is in `phase`,
  // and the rest were never handed over when the turn ends.
  const endings = ["failed", "crash", "shutdown", "completed", "stopped"] as const;
  type Loss = {
    readonly steers: number;
    readonly delivered: number;
    readonly phase: "in-flight" | "rejected" | "exhausted";
    /** Whether the provider's errors prove that the agent did not get the steer. */
    readonly error: "refusal" | "unknown";
    readonly ending: (typeof endings)[number];
    readonly restarts: number;
  };
  const lossStory = Story.make({
    name: "steer-loss",
    continueThreadsAfterServerUpdate: false,
    allowFailedEffects: true,
  });
  const checkLoss = Effect.fn("checkLoss")(function* (loss: Loss, seen: Set<string>) {
    const t1 = Thread.ref("steer-loss");
    const texts = Array.from({ length: loss.steers }, (_, index) => `steer ${index}`);
    const lost = texts.slice(loss.delivered);
    const reject = Story.fail(
      Provider.steerTurn,
      loss.error === "refusal"
        ? Provider.steerError("turn not ready", { undelivered: true })
        : Provider.steerError("transport closed"),
    );
    const called = (text: string) => Story.call(Provider.steerTurn, { threadId: t1, text });
    // The lane is parked on the first undelivered steer unless every steer got through.
    const parked = lost.length > 0;
    const rejections =
      !parked || loss.phase === "in-flight" ? 0 : loss.phase === "rejected" ? 1 : 5;
    // Once retries run out the lane hands over the steer behind it.
    const inFlight =
      loss.phase === "in-flight" ? lost[0] : loss.phase === "exhausted" ? lost[1] : undefined;
    const unanswered = parked && inFlight !== undefined;
    const cut = ["failed", "crash", "shutdown"].includes(loss.ending);
    const completed = loss.ending === "completed";
    const maybeArrived = (text: string) =>
      (cut && text === inFlight) ||
      (loss.error === "unknown" &&
        ((completed && text === inFlight) ||
          (text === lost[0] &&
            (loss.phase === "exhausted" || (loss.phase === "rejected" && (cut || completed))))));
    const resent = lost.filter((text) => !maybeArrived(text));
    yield* lossStory(
      Story.runningTurn(t1, "first"),
      ...texts.map((text) => Story.when(Thread.steer(t1, text))),
      ...texts
        .slice(0, loss.delivered)
        .flatMap((text) => [called(text), Story.succeed(Provider.steerTurn)]),
      ...Array.from({ length: rejections }, (_, attempt) => [
        called(lost[0]!),
        reject,
        // The last attempt's backoff is what a `rejected` steer still waits for.
        ...(loss.phase === "exhausted" && attempt < 4 ? [Story.advance("5 seconds")] : []),
      ]).flat(),
      ...(unanswered ? [called(inFlight)] : []),

      ...(loss.ending === "failed"
        ? [Story.emit(Provider.turnFailed(t1, { message: "provider disconnected" }))]
        : loss.ending === "crash"
          ? [Story.reconcile("startup", { abortInFlightCalls: true })]
          : loss.ending === "shutdown"
            ? [Story.reconcile("shutdown"), Story.reconcile("startup")]
            : loss.ending === "completed"
              ? [
                  Story.emit(Provider.turnCompleted(t1)),
                  ...(unanswered ? [reject] : []),
                  Story.advance("5 seconds"),
                  ...(resent.length > 0 ? Story.turnStarts(t1, resent[0]!) : []),
                ]
              : [
                  Story.when(Thread.stop(t1)),
                  Story.turnInterrupts(t1),
                  ...(unanswered ? [reject] : []),
                  // Every steer left in the lane finds its turn gone and runs out of retries.
                  ...Array.from({ length: 5 * loss.steers }, () => Story.advance("5 seconds")),
                ]
      ).flat(),
      ...(loss.ending === "completed"
        ? []
        : Array.from({ length: loss.restarts }, () => Story.reconcile("startup"))),

      Story.projection(t1, (p) => {
        const notices = p.turnItems.filter(
          (item) => item.type === "system_notice" && item.title === "Steer delivery not confirmed",
        );
        const outcomes = texts.map((text) => {
          const message = p.messages.find((candidate) => candidate.text === text);
          assert.isDefined(message);
          const item = p.turnItems.find(
            (candidate) => candidate.type === "user_message" && candidate.messageId === message.id,
          );
          const runs = p.runs.filter((run) => run.userMessageId === message.id).length;
          const told = notices.filter(
            (notice) => notice.type === "system_notice" && notice.message?.includes(`"${text}"`),
          ).length;
          assert.isAtMost(runs + told, 1, `${text} must not be both resent and reported`);
          return runs === 1
            ? "queued"
            : told === 1
              ? "reported"
              : item?.status === "completed"
                ? "sent"
                : `lost:${item?.status}`;
        });
        for (const outcome of outcomes) seen.add(outcome);
        assert.deepEqual(
          outcomes,
          texts.map((text, index) =>
            index < loss.delivered
              ? "sent"
              : loss.ending === "stopped" || maybeArrived(text)
                ? "reported"
                : "queued",
          ),
        );
        // What is queued again keeps the order it was sent in.
        const order = p.runs
          .slice(1)
          .toSorted((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0))
          .map((run) => p.messages.find((message) => message.id === run.userMessageId)?.text);
        assert.deepEqual(
          order,
          texts.filter((_, index) => outcomes[index] === "queued"),
        );
      }),
    );
  });

  it.effect(
    "sends an undelivered steer again exactly once, or reports it, however its turn ends",
    () =>
      Effect.gen(function* () {
        const seen = new Set<string>();
        const losses = fc.sample(
          fc
            .record({
              steers: fc.integer({ min: 1, max: 3 }),
              undelivered: fc.integer({ min: 0, max: 3 }),
              phase: fc.constantFrom("in-flight", "rejected", "exhausted"),
              error: fc.constantFrom("refusal", "unknown"),
              ending: fc.constantFrom(...endings),
              restarts: fc.integer({ min: 0, max: 2 }),
            })
            .map(({ undelivered, ...loss }) => ({
              ...loss,
              delivered: Math.max(0, loss.steers - undelivered),
            })),
          { numRuns: 16, seed: 409 },
        );
        // Fixed cases so that every ending meets a never-sent steer, one in flight, and one whose
        // attempts all ended in each kind of error.
        const witnesses: Array<Loss> = endings.flatMap((ending) =>
          (
            [
              { phase: "in-flight", error: "unknown" },
              { phase: "exhausted", error: "unknown" },
              { phase: "exhausted", error: "refusal" },
            ] as const
          ).map((kind) => ({ steers: 3, delivered: 1, ending, restarts: 1, ...kind })),
        );
        witnesses.push({ ...witnesses[0]!, phase: "rejected" });
        for (const loss of [...witnesses, ...losses]) {
          yield* checkLoss(loss, seen);
        }
        assert.deepEqual([...seen].toSorted(), ["queued", "reported", "sent"]);
      }),
    120_000,
  );

  // Codex marks a steer pending before it sends it. Pending means that the provider did not report
  // reading it, so a crash mid-delivery queues it again instead of reporting it.
  it.effect(
    "queues a steer again when a crash cuts it off while the provider holds it unread",
    () => {
      const t1 = Thread.ref("pending-steer-cut-off");
      return lossStory(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.steer(t1, "follow-up")),
        Story.call(Provider.steerTurn, { threadId: t1 }),
        Story.emit(Provider.steerUpdated(t1, { status: "pending" })),
        Story.reconcile("startup", { abortInFlightCalls: true }),
        Story.runs(t1, ["cancelled", "queued:held"]),
        Story.projection(t1, (p) => {
          assert.isFalse(
            p.turnItems.some(
              (item) =>
                item.type === "system_notice" && item.title === "Steer delivery not confirmed",
            ),
          );
        }),
      );
    },
  );

  // Once the turn completed, the steer's failure can land before or after the provider answers Stop.
  it.effect.each([
    { name: "stopped-completed-failed", order: ["stopped", "completed", "failed"] },
    { name: "completed-stopped-failed", order: ["completed", "stopped", "failed"] },
    { name: "completed-failed-stopped", order: ["completed", "failed", "stopped"] },
  ] as const)("keeps the queue held when a steer fails after Stop: $name", ({ name, order }) => {
    const t1 = Thread.ref(`stop-before-steer-failure-${name}`);
    const steps = {
      stopped: Story.succeed(Provider.interruptTurn),
      completed: Story.emit(Provider.turnCompleted(t1)),
      failed: Story.fail(Provider.steerTurn, Provider.steerError("turn already completed")),
    };
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "later")),
      Story.when(Thread.steer(t1, "redirect")),
      Story.call(Provider.steerTurn, { threadId: t1 }),
      Story.when(Thread.stop(t1)),
      Story.call(Provider.interruptTurn, { threadId: t1 }),
      ...order.map((step) => steps[step]),
      Story.runs(t1, ["interrupted", "queued:held"]),
    );
  });

  it.effect(
    "queues a steering message until turn completion when the provider declines steering",
    () => {
      const t1 = Thread.ref("steer-declined");
      return story(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "second")),
        Story.call(Provider.steerTurn, { threadId: t1, text: "second" }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Still on turn 1 while running, with the declined steer queued behind it.
        Story.runs(t1, ["running", "queued"]),

        // Once turn 1 finishes, the queued steer starts automatically.
        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "second"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "queues a steering message when the provider supports neither native steering nor interrupt-restart",
    () => {
      const noSteerStory = Story.make({
        name: "no-native-steer",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: false,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("no-steer");
      return noSteerStory(
        Story.runningTurn(t1, "first"),

        // No steerTurn or interruptTurn call is made; the message queues directly behind the active turn.
        Story.when(Thread.steer(t1, "queued-instead")),
        Story.runs(t1, ["running", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "queued-instead"),
        Story.runs(t1, ["completed", "running"]),
      );
    },
  );

  it.effect(
    "restarts the active turn when native steering is unsupported but interrupt-restart is",
    () => {
      const restartStory = Story.make({
        name: "steer-interrupt-restart",
        providers: {
          codex: {
            driver: "codex",
            capabilities: {
              turns: {
                supportsActiveSteering: false,
                supportsSteeringByInterruptRestart: true,
              },
            },
          },
        },
      });
      const t1 = Thread.ref("steer-restart");
      return restartStory(
        Story.runningTurn(t1, "first"),

        Story.when(Thread.steer(t1, "redirect")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "redirect"),
        Story.runs(t1, ["running"]),
      );
    },
  );

  it.effect("drains queued messages in FIFO order after each turn completes", () => {
    const t1 = Thread.ref("fifo-queue");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.runs(t1, ["running", "queued", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["completed", "running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),
      Story.runs(t1, ["completed", "completed", "completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.messages.filter((m) => m.role === "user").map((m) => m.text),
          ["first", "second", "third"],
        );
      }),
    );
  });

  it.effect("starts a selected held message once and preserves the remaining queue order", () => {
    const t1 = Thread.ref("start-selected-held");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.queue(t1, "second")),
      Story.when(Thread.queue(t1, "third")),
      Story.when(Thread.stop(t1)),
      Story.turnInterrupts(t1),
      Story.runs(t1, ["interrupted", "queued:held", "queued:held"]),

      // Explicitly start the second held message ("third"); starting it releases the hold so "second" runs next.
      Story.when(Thread.startQueued(t1, 1)),
      Story.turnStarts(t1, "third"),
      Story.emit(Provider.turnCompleted(t1)),

      Story.turnStarts(t1, "second"),
      Story.runs(t1, ["interrupted", "completed", "running"]),
    );
  });

  it.effect("keeps a start_immediately send queued when it races an already-running turn", () => {
    const t1 = Thread.ref("send-races-running");
    return story(
      Story.runningTurn(t1, "first"),
      Story.when(Thread.send(t1, "raced-second")),
      Story.runs(t1, ["running", "queued"]),

      Story.emit(Provider.turnCompleted(t1)),
      Story.turnStarts(t1, "raced-second"),
      Story.runs(t1, ["completed", "running"]),
    );
  });

  it.effect(
    "moves a promoted message that needs its own turn to the front instead of steering",
    () => {
      const ownTurnStory = Story.make({
        name: "needs-own-turn",
        providers: {
          codex: {
            driver: "codex",
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("/review")),
          },
        },
      });
      const t1 = Thread.ref("promote-own-turn");
      return ownTurnStory(
        Story.runningTurn(t1, "first"),
        Story.when(Thread.queue(t1, "ordinary")),
        Story.when(Thread.queue(t1, "/review changes")),
        Story.runs(t1, ["running", "queued", "queued"]),

        // Promoting "/review changes" does NOT call steerTurn; it jumps ahead of "ordinary".
        Story.when(Thread.promoteQueued(t1, 1)),
        Story.runs(t1, ["running", "queued", "queued"]),

        Story.emit(Provider.turnCompleted(t1)),
        Story.turnStarts(t1, "/review changes"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.turnStarts(t1, "ordinary"),
        Story.runs(t1, ["completed", "completed", "running"]),
      );
    },
  );

  it.effect(
    "delivers approval decline with feedback to the provider and rejects responses to expired requests",
    () => {
      const t1 = Thread.ref("runtime-request-respond");
      return story(
        Story.runningTurn(t1, "run command"),
        Story.emit(Provider.approvalRequest(t1, { id: "req-decline", supportsFeedback: true })),
        Story.when(
          Thread.respond(t1, "req-decline", {
            decision: "decline",
            feedback: "Use an explicit path.",
          }),
        ),
        Story.call(Provider.respondToRuntimeRequest, {
          threadId: t1,
          requestId: RuntimeRequestId.make("req-decline"),
          decision: "decline",
          feedback: "Use an explicit path.",
        }),
        Story.succeed(Provider.respondToRuntimeRequest),

        // A pending live request expires when its session stream ends; responding afterwards is rejected.
        Story.emit(Provider.approvalRequest(t1, { id: "req-expired", supportsFeedback: true })),
        Story.emit(Provider.streamEnded(t1)),
        Story.call(Provider.interruptTurn, { threadId: t1 }),
        Story.succeed(Provider.interruptTurn),
        Story.when(
          Thread.respond(t1, "req-expired", {
            decision: "decline",
            feedback: "Too late.",
          }),
        ),
        Story.rejected("OrchestratorDispatchError", /is expired/),
      );
    },
  );
});
