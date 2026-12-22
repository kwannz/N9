import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";

import { Provider, type Steps, Story, Thread } from "../Story.ts";

describe("Spec: Delegated Completion Delivery", () => {
  const story = Story.make({ name: "delegated-completion" });

  it.effect("waits for an unread child steer before waking the parent", () => {
    const parent = Thread.ref("steer-parent");
    const child = Thread.ref("steer-child");
    return story(
      Story.runningTurn(parent, "delegate a review"),
      Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
      Story.turnStarts(child),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /DIFF_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(child, "review the follow-up")),
      Story.turnStarts(child, "review the follow-up"),
      Story.when(Thread.steer(child, "check the tests too")),
      Story.call(Provider.steerTurn, { threadId: child }),
      Story.succeed(Provider.steerTurn),
      Story.emit(Provider.steerUpdated(child, { status: "pending" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, "check the tests too"),
      Story.projection(parent, (p) => {
        assert.lengthOf(p.subagents, 2);
        assert.isNull(p.subagents[1]?.result);
      }),
      Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /TESTS_REVIEWED/),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });

  // Unlike an unread steer, one whose delivery failed reads as completed, so only the outbox tells.
  it.effect.each([
    { name: "sent again once its turn completed", undelivered: true, ending: "completed" },
    { name: "only reported, because it may have arrived", undelivered: false, ending: "completed" },
    { name: "dropped by Stop", undelivered: true, ending: "stopped" },
  ] as const)(
    "a child's lost steer wakes the parent once, with the last result: $name",
    ({ name, undelivered, ending }) => {
      const parent = Thread.ref(`lost-steer-parent-${name}`);
      const child = Thread.ref(`lost-steer-child-${name}`);
      const lossStory = Story.make({ name: "delegated-lost-steer", allowFailedEffects: true });
      const resent = undelivered && ending === "completed";
      return lossStory(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.steer(child, "check the tests too")),
        ...Array.from({ length: 5 }, (_, attempt) => [
          Story.call(Provider.steerTurn, { threadId: child }),
          Story.fail(
            Provider.steerTurn,
            Provider.steerError("turn not ready", undelivered ? { undelivered } : {}),
          ),
          ...(attempt < 4 ? [Story.advance("5 seconds")] : []),
        ]).flat(),
        Story.emit(Provider.assistantMessage(child, "DIFF_REVIEWED")),
        ...(ending === "stopped"
          ? [Story.when(Thread.stop(child)), ...Story.turnInterrupts(child)]
          : [Story.emit(Provider.turnCompleted(child))]),
        ...(resent
          ? [
              Story.turnStarts(child, "check the tests too"),
              Story.projection(parent, (p) => {
                assert.lengthOf(p.subagents, 1);
                assert.isNull(p.subagents[0]?.result);
              }),
              Story.emit(Provider.assistantMessage(child, "TESTS_REVIEWED")),
              Story.emit(Provider.turnCompleted(child)),
            ]
          : []
        ).flat(),
        Story.turnStarts(parent, resent ? /TESTS_REVIEWED/ : /DIFF_REVIEWED/),
        Story.emit(Provider.turnCompleted(parent)),
        Story.runs(parent, ["completed", "completed"]),
      );
    },
  );

  it.effect(
    "wakes an idle parent when an async delegated child finishes and marks delivery delivered",
    () => {
      const parent = Thread.ref("wake-parent");
      const child = Thread.ref("wake-child");
      return story(
        Story.runningTurn(parent, "delegate a review"),
        Story.when(Thread.delegate(parent, "review diff", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /review diff/),

        // Parent finishes its own turn while the child is still running.
        Story.emit(Provider.turnCompleted(parent)),

        // Child produces its answer and completes -> continuation worker automatically wakes parent.
        Story.emit(Provider.assistantMessage(child, "FOUND_BUG_42")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /FOUND_BUG_42/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.status, "completed");
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "batches sibling completions into one queued wake, rewrites on partial ack, and cancels once all are acked",
    () => {
      const parent = Thread.ref("batch-parent");
      const first = Thread.ref("batch-first");
      const second = Thread.ref("batch-second");
      return story(
        Story.runningTurn(parent, "spawn two workers"),
        Story.when(Thread.delegate(parent, "worker one", { as: first, completionWake: "always" })),
        Story.turnStarts(first, /worker one/),

        Story.when(Thread.delegate(parent, "worker two", { as: second, completionWake: "always" })),
        Story.turnStarts(second, /worker two/),

        // First child finishes while parent is running; provider declines live steer -> queues wake.
        Story.emit(Provider.assistantMessage(first, "RESULT_ONE")),
        Story.emit(Provider.turnCompleted(first)),
        Story.call(Provider.steerTurn, { threadId: parent }),
        Story.fail(Provider.steerTurn, Provider.steerDeclined()),

        // Second child finishes while wake is queued -> batched into the same queued wake.
        Story.emit(Provider.assistantMessage(second, "RESULT_TWO")),
        Story.emit(Provider.turnCompleted(second)),

        Story.runs(parent, ["running", "queued"]),

        // Acknowledging the first child rewrites the queued wake to contain only the second child.
        Story.when(Thread.acknowledgeDelegated(parent, first)),
        Story.projection(parent, (p) => {
          const queuedWake = p.runs.find((r) => r.status === "queued");
          assert.isDefined(queuedWake);
          const wakeMessage = p.messages.find((m) => m.id === queuedWake.userMessageId);
          assert.isDefined(wakeMessage);
          assert.notInclude(wakeMessage.text, "RESULT_ONE");
          assert.include(wakeMessage.text, "RESULT_TWO");
        }),

        // Acknowledging the second child cancels the queued wake completely.
        Story.when(Thread.acknowledgeDelegated(parent, second)),
        Story.runs(parent, ["running", "cancelled"]),
        Story.projection(parent, (p) => {
          assert.isNull(p.runs[0]?.delegatedCompletion?.delivery ?? null);
        }),

        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as idempotent no-ops and never revives disposed",
    () => {
      const parent = Thread.ref("idempotent-parent");
      const child = Thread.ref("idempotent-child");
      return story(
        Story.runningTurn(parent, "start task"),
        Story.when(Thread.delegate(parent, "child job", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /child job/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "DONE_JOB")),
        Story.emit(Provider.turnCompleted(child)),
        Story.turnStarts(parent, /DONE_JOB/),
        Story.emit(Provider.turnCompleted(parent)),

        // Repeated acknowledge stays acknowledged.
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "acknowledged");
        }),

        // Repeated dispose stays disposed, and a stale acknowledge after dispose never revives it.
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.disposeDelegated(parent, child)),
        Story.when(Thread.acknowledgeDelegated(parent, child)),
        Story.projection(parent, (p) => {
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect(
    "interrupting a completion wake disposes both cohorts and ignores late child results",
    () => {
      const parent = Thread.ref("interrupt-wake-parent");
      const round1 = Thread.ref("interrupt-wake-round1");
      const round2 = Thread.ref("interrupt-wake-round2");
      return story(
        Story.runningTurn(parent, "kick off round 1"),
        Story.when(Thread.delegate(parent, "round 1", { as: round1, completionWake: "always" })),
        Story.turnStarts(round1, /round 1/),
        Story.emit(Provider.turnCompleted(parent)),

        // Round 1 finishes -> wake run starts on parent and delegates round 2.
        Story.emit(Provider.assistantMessage(round1, "ROUND_1_DONE")),
        Story.emit(Provider.turnCompleted(round1)),
        Story.turnStarts(parent, /ROUND_1_DONE/),
        Story.when(Thread.delegate(parent, "round 2", { as: round2, completionWake: "always" })),
        Story.turnStarts(round2, /round 2/),

        // User interrupts the wake run -> both cohorts are stopped and both tasks are disposed.
        Story.when(Thread.interrupt(parent)),
        Story.turnInterrupts(parent),
        Story.projection(parent, (p) => {
          assert.equal(p.runs[0]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.runs[1]?.delegatedCompletion?.disposition, "stopped");
          assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
          assert.equal(p.subagents[1]?.completionDelivery?.state, "disposed");
        }),

        // Round 2 finishes later -> records result while staying disposed and never wakes parent.
        Story.emit(Provider.assistantMessage(round2, "LATE_ROUND_2")),
        Story.emit(Provider.turnCompleted(round2)),
        Story.runs(parent, ["completed", "interrupted"]),
        Story.projection(parent, (p) => {
          const late = p.subagents[1];
          assert.equal(late?.status, "completed");
          assert.equal(late?.completionDelivery?.state, "disposed");
        }),
      );
    },
  );

  it.effect("waits for a child's self-queued run before settling and waking the parent", () => {
    const parent = Thread.ref("self-queued-parent");
    const child = Thread.ref("self-queued-child");
    return story(
      Story.runningTurn(parent, "delegate multi-step child"),
      Story.when(Thread.delegate(parent, "step 1", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /step 1/),
      Story.emit(Provider.turnCompleted(parent)),

      // Child queues a follow-up on its own thread before finishing step 1.
      Story.when(Thread.queue(child, "step 2")),
      Story.emit(Provider.assistantMessage(child, "INTERMEDIATE_STEP_1")),
      Story.emit(Provider.turnCompleted(child)),

      // Step 2 starts on child; parent's delegated task is still running (not settled on step 1).
      Story.turnStarts(child, "step 2"),
      Story.projection(parent, (p) => {
        assert.notEqual(p.subagents[0]?.status, "completed");
      }),

      // Once step 2 finishes, child settles and wakes parent with step 2's final answer.
      Story.emit(Provider.assistantMessage(child, "FINAL_STEP_2")),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(parent, /FINAL_STEP_2/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.runs(parent, ["completed", "completed"]),
    );
  });

  it.effect(
    "retries a delegated completion wake after backoff when the delivery run fails before its prompt lands",
    () => {
      const parent = Thread.ref("wake-retry-parent");
      const child = Thread.ref("wake-retry-child");
      const startStory = Story.make({ name: "delegated-wake-start-retry" });
      return startStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // First wake run fails before the provider accepts the prompt.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(Provider.startTurn, Provider.startError("transient session busy")),

        // Still claimed (not falsely marked delivered) while waiting for backoff.
        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "claimed");
        }),

        // After 5s backoff, the retry wake starts and delivers the child result.
        Story.advance("5 seconds"),
        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.runs(parent, ["completed", "failed", "completed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "stops retrying a delegated completion wake after the retry budget is exhausted",
    () => {
      const parent = Thread.ref("wake-retry-cap-parent");
      const child = Thread.ref("wake-retry-cap-child");
      const capStory = Story.make({ name: "delegated-wake-start-retry-cap" });
      return capStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        // Attempt 1 fails -> 5s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 1", { refusedBeforePrompt: true }),
        ),
        Story.advance("5 seconds"),

        // Attempt 2 fails -> 30s backoff.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 2", { refusedBeforePrompt: true }),
        ),
        Story.advance("30 seconds"),

        // Attempt 3 fails -> budget exhausted, no further retry.
        Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
        Story.fail(
          Provider.startTurn,
          Provider.startError("transient failure 3", { refusedBeforePrompt: true }),
        ),
        Story.advance("10 minutes"),

        Story.runs(parent, ["completed", "failed", "failed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );

  it.effect(
    "does not retry a delegated completion wake that failed after the provider accepted its prompt",
    () => {
      const parent = Thread.ref("wake-delivered-fail-parent");
      const child = Thread.ref("wake-delivered-fail-child");
      const deliveredFailStory = Story.make({ name: "delegated-wake-delivered-fail" });
      return deliveredFailStory(
        Story.runningTurn(parent, "Delegate work"),
        Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
        Story.turnStarts(child, /Run checks/),
        Story.emit(Provider.turnCompleted(parent)),

        Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
        Story.emit(Provider.turnCompleted(child)),

        Story.turnStarts(parent, /CHECKS_PASSED/),
        Story.emit(Provider.turnFailed(parent, { message: "mid-turn provider failure" })),
        Story.advance("1 minute"),

        Story.runs(parent, ["completed", "failed"]),
        Story.projection(parent, (p) => {
          const task = p.subagents[0];
          assert.isDefined(task);
          assert.equal(task.completionDelivery?.state, "delivered");
        }),
      );
    },
  );
  it.effect("Stop during the backoff cancels the retried completion wake", () => {
    const parent = Thread.ref("wake-retry-stop-parent");
    const child = Thread.ref("wake-retry-stop-child");
    return story(
      Story.runningTurn(parent, "Delegate work"),
      Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /Run checks/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
      Story.fail(Provider.startTurn, Provider.startError("transient session busy")),

      Story.when(Thread.stop(parent)),
      Story.advance("10 minutes"),
      Story.runs(parent, ["completed", "failed"]),
      Story.projection(parent, (p) => {
        assert.equal(p.subagents[0]?.completionDelivery?.state, "disposed");
      }),
    );
  });

  it.effect("a server restart during the backoff delivers the wake once", () => {
    const parent = Thread.ref("wake-retry-restart-parent");
    const child = Thread.ref("wake-retry-restart-child");
    return story(
      Story.runningTurn(parent, "Delegate work"),
      Story.when(Thread.delegate(parent, "Run checks", { as: child, completionWake: "always" })),
      Story.turnStarts(child, /Run checks/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.assistantMessage(child, "CHECKS_PASSED")),
      Story.emit(Provider.turnCompleted(child)),
      Story.call(Provider.startTurn, { threadId: parent, text: /CHECKS_PASSED/ }),
      Story.fail(Provider.startTurn, Provider.startError("transient session busy")),

      Story.reconcile(),
      Story.advance("5 seconds"),
      Story.turnStarts(parent, /CHECKS_PASSED/),
      Story.emit(Provider.turnCompleted(parent)),
      Story.advance("10 minutes"),
      Story.runs(parent, ["completed", "failed", "completed"]),
    );
  });

  it.effect(
    "any order of finishes, failed starts and Stop delivers each result once, unless stopped or out of retries",
    () =>
      Effect.gen(function* () {
        type Op = "finish" | "refuse" | "accept" | "fail-turn" | "stop";
        const scenarios = fc.sample(
          fc.array(
            fc.oneof(
              { arbitrary: fc.constant<Op>("finish"), weight: 2 },
              { arbitrary: fc.constant<Op>("refuse"), weight: 4 },
              { arbitrary: fc.constantFrom<Op>("accept", "fail-turn", "stop"), weight: 1 },
            ),
            { minLength: 4, maxLength: 8 },
          ),
          { numRuns: 7, seed: 59_705 },
        );
        const witness = { retried: 0, batched: 0, exhausted: 0, stoppedInBackoff: 0 };

        for (const ops of scenarios) {
          // The report names the thread, so a failure shows its sequence.
          const name = `wake-${ops.join("-")}`;
          const parent = Thread.ref(name);
          const children = [0, 1].map((n) => ({
            ref: Thread.ref(`${name}-child-${n}`),
            result: `RESULT_${n}_DONE`,
            refusals: 0,
            state: "working" as "working" | "pending" | "delivered" | "exhausted" | "stopped",
          }));
          type Child = (typeof children)[number];
          const steps: Array<Steps> = [Story.runningTurn(parent, "Delegate work")];
          for (const child of children) {
            steps.push(
              Story.when(
                Thread.delegate(parent, `job ${child.result}`, {
                  as: child.ref,
                  completionWake: "always",
                }),
              ),
              Story.turnStarts(child.ref, new RegExp(`job ${child.result}`)),
            );
          }
          steps.push(Story.emit(Provider.turnCompleted(parent)));

          const runs: Array<"completed" | "failed"> = ["completed"];
          let calling: ReadonlyArray<Child> | undefined;
          let backoff: "5 seconds" | "30 seconds" | undefined;
          let stopped = false;
          const pending = () => children.filter((child) => child.state === "pending");
          const callProvider = () => {
            calling = pending();
            backoff = undefined;
            if (calling.length === 0) {
              calling = undefined;
              return;
            }
            const included = calling;
            if (included.length > 1) witness.batched++;
            const text = children
              .map((child) => `(?${included.includes(child) ? "=" : "!"}[\\s\\S]*${child.result})`)
              .join("");
            steps.push(
              Story.call(Provider.startTurn, { threadId: parent, text: new RegExp(`^${text}`) }),
            );
          };
          const apply = (op: Op) => {
            if (stopped) return;
            if (op === "finish") {
              const child = children.find((candidate) => candidate.state === "working");
              if (child === undefined) return;
              child.state = "pending";
              steps.push(
                Story.emit(Provider.assistantMessage(child.ref, child.result)),
                Story.emit(Provider.turnCompleted(child.ref)),
              );
              if (calling === undefined && backoff === undefined) callProvider();
              return;
            }
            if (op === "stop") {
              // A working child would add interrupts to answer; the interrupt spec covers it.
              if (calling !== undefined || children.some(({ state }) => state === "working")) {
                return;
              }
              if (backoff !== undefined) witness.stoppedInBackoff++;
              steps.push(Story.when(Thread.stop(parent)));
              for (const child of pending()) child.state = "stopped";
              backoff = undefined;
              stopped = true;
              return;
            }
            if (backoff !== undefined) {
              steps.push(Story.advance(backoff));
              witness.retried++;
              callProvider();
            }
            if (calling !== undefined && op === "refuse") {
              steps.push(
                Story.fail(
                  Provider.startTurn,
                  // Otherwise repeated failures ask for a fresh session, which the stub cannot give.
                  Provider.startError("session busy", { refusedBeforePrompt: true }),
                ),
              );
              runs.push("failed");
              const refused = calling;
              calling = undefined;
              for (const child of refused) {
                child.refusals++;
                if (child.refusals === 3) {
                  child.state = "exhausted";
                  witness.exhausted++;
                }
              }
              const retried = refused.filter((child) => child.state === "pending");
              if (retried.length === 0) callProvider();
              else {
                backoff = retried.some((child) => child.refusals === 2)
                  ? "30 seconds"
                  : "5 seconds";
              }
            } else if (calling !== undefined) {
              for (const child of calling) child.state = "delivered";
              calling = undefined;
              steps.push(
                Story.succeed(Provider.startTurn),
                Story.emit(Provider.turnRunning(parent)),
                Story.emit(
                  op === "accept"
                    ? Provider.turnCompleted(parent)
                    : Provider.turnFailed(parent, { message: "mid-turn failure" }),
                ),
              );
              runs.push(op === "accept" ? "completed" : "failed");
              callProvider();
            }
          };
          for (const op of ops) apply(op);
          // Let everything still owed arrive.
          for (let turn = 0; turn < 4; turn++) {
            for (const op of ["finish", "accept"] as const) apply(op);
          }
          assert.isTrue(
            children.every(({ state }) => state !== "working" && state !== "pending"),
            `${ops.join(",")} left a result undelivered`,
          );
          yield* story(
            ...steps,
            Story.advance("10 minutes"),
            // A second delivery would add a run and leave its provider call unanswered.
            Story.runs(parent, runs),
            Story.projection(parent, (p) => {
              assert.deepEqual(
                p.subagents.map((task) => task.completionDelivery?.state),
                children.map(({ state }) => (state === "stopped" ? "disposed" : "delivered")),
              );
            }),
          );
        }
        for (const [name, count] of Object.entries(witness)) assert.isAbove(count, 0, name);
      }),
  );
});
