// 职责：自动路由的决策测试：显式命令优先、流程模式与脏来源跳过、合法流程启动、禁止 direct、
// 两次非法问人、分类调用失败回退普通回合、既有凭据不重复分类。
// 边界：分类器与启动/通知全部注入假实现，不发网络、不查库。
// 不变量：非法答案（含 direct）绝不启动流程也不落成普通回合；同一条命令只消耗一次路由结果。

import { it as effectIt } from "@effect/vitest";
import { CommandId, MessageId, type OrchestrationV2Command, ThreadId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  type AutoRouteDeps,
  type AutoRouteSettings,
  type PostNoticeInput,
  type StartProcessInput,
  autoRouteMessage,
} from "./autoRoute.ts";
import { ProcessClassifierError } from "./classifier.ts";

const settings = (overrides: Partial<AutoRouteSettings> = {}): AutoRouteSettings => ({
  processModeDefault: true,
  processModeByThread: {},
  workflowsEnabled: true,
  ...overrides,
});

// oxlint-disable-next-line t4code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each auto-route sample is a pure injected effect.
const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const message = (
  overrides: Partial<Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>> = {},
): OrchestrationV2Command =>
  ({
    type: "message.dispatch",
    commandId: CommandId.make("command-1"),
    threadId: ThreadId.make("thread-1"),
    messageId: MessageId.make("message-1"),
    text: "Fix the checkout loop",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
    ...overrides,
  }) as OrchestrationV2Command;

const harness = (
  options: {
    readonly settings?: AutoRouteSettings;
    readonly answers?: ReadonlyArray<unknown | Error>;
    readonly avoidDirect?: boolean;
    readonly activeProcessRun?: boolean;
    readonly hasReceipt?: boolean;
    readonly workflowStarted?: boolean;
    readonly noticeReceipt?: boolean;
    readonly startRefused?: boolean;
    readonly noClassifier?: boolean;
  } = {},
) => {
  const calls = {
    classify: 0,
    classifyOptions: [] as Array<{ readonly disallowDirect?: boolean } | undefined>,
    starts: [] as StartProcessInput[],
    notices: [] as PostNoticeInput[],
  };
  const answers = options.answers ?? ["bug-fix"];
  const deps: AutoRouteDeps<never> = {
    hasReceipt: (commandId) =>
      Effect.succeed(
        options.hasReceipt === true ||
          (options.noticeReceipt === true && String(commandId).startsWith("process-notice:")),
      ),
    workflowStarted: () => Effect.succeed(options.workflowStarted === true),
    settings: Effect.succeed(options.settings ?? settings()),
    classifier: () =>
      Effect.succeed(
        options.noClassifier === true
          ? null
          : {
              model: "judge",
              classify: (
                _task: string,
                classifyOptions?: { readonly disallowDirect?: boolean },
              ) => {
                const answer = answers[Math.min(calls.classify, answers.length - 1)];
                calls.classifyOptions.push(classifyOptions);
                calls.classify += 1;
                return answer instanceof Error
                  ? Effect.fail(new ProcessClassifierError({ message: answer.message }))
                  : Effect.succeed(answer);
              },
            },
      ),
    thread: () => Effect.succeed({ avoidDirect: options.avoidDirect === true }),
    activeProcessRun: () => Effect.succeed(options.activeProcessRun === true),
    latestSequence: Effect.succeed(7),
    startProcess: (input) => {
      calls.starts.push(input);
      return Effect.succeed(
        options.startRefused === true
          ? ({ kind: "refused", reason: "not admitted" } as const)
          : ({ kind: "started", runId: "run-1" } as const),
      );
    },
    postNotice: (input) => {
      calls.notices.push(input);
      return Effect.succeed({ sequence: 9 });
    },
  };
  return { deps, calls };
};

describe("automatic process routing", () => {
  effectIt.effect("keeps explicit slash commands on their existing path", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["feature"] });
      const outcome = yield* autoRouteMessage(message({ text: "/bug-fix the login loop" }), deps);
      expect(outcome).toEqual({ kind: "dispatch" });
      expect(calls.classify).toBe(0);
      expect(calls.starts).toHaveLength(0);
    }),
  );

  effectIt.effect("leaves other orchestration commands alone without reading settings", () =>
    Effect.gen(function* () {
      const { deps } = harness();
      const noSettings: AutoRouteDeps<never> = {
        ...deps,
        settings: Effect.die("settings must not be read for a non-message command"),
      };
      const outcome = yield* autoRouteMessage(
        {
          type: "thread.stop",
          commandId: CommandId.make("stop-1"),
          threadId: ThreadId.make("thread-1"),
        },
        noSettings,
      );
      expect(outcome).toEqual({ kind: "dispatch" });
    }),
  );

  effectIt.effect("does nothing when process mode is off for the thread", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({
        settings: settings({ processModeByThread: { "thread-1": false } }),
        answers: ["bug-fix"],
      });
      const outcome = yield* autoRouteMessage(message(), deps);
      expect(outcome).toEqual({ kind: "dispatch" });
      expect(calls.classify).toBe(0);
    }),
  );

  effectIt.effect("does nothing while workflows are off or no classifier is configured", () =>
    Effect.gen(function* () {
      const off = harness({
        settings: settings({ workflowsEnabled: false }),
        answers: ["bug-fix"],
      });
      expect(yield* autoRouteMessage(message(), off.deps)).toEqual({ kind: "dispatch" });
      expect(off.calls.classify).toBe(0);

      const unconfigured = harness({ noClassifier: true });
      expect(yield* autoRouteMessage(message(), unconfigured.deps)).toEqual({ kind: "dispatch" });
      expect(unconfigured.calls.classify).toBe(0);
    }),
  );

  effectIt.effect("skips guests, scheduled tasks, agent messages, steers and attachments", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<OrchestrationV2Command> = [
        message({ guestMessageId: "guest-1" as never }),
        message({ scheduledTaskId: "task-1" as never }),
        message({ createdBy: "agent" }),
        message({ creationSource: "mcp" }),
        message({ creationSource: "provider" }),
        message({ senderThreadId: ThreadId.make("parent-1") }),
        message({ linkedSender: { environmentId: "e", threadId: ThreadId.make("t") } as never }),
        message({ deliveryIntent: "steer" }),
        message({ dispatchMode: { type: "steer_active", targetRunId: "run-0" as never } }),
        message({ attachments: [{ id: "a" } as never] }),
        message({ context: { files: [] } as never }),
        message({ dispatchMode: { type: "defer_start" } }),
      ];
      for (const command of cases) {
        const { deps, calls } = harness({ answers: ["bug-fix"] });
        expect(yield* autoRouteMessage(command, deps)).toEqual({ kind: "dispatch" });
        expect(calls.classify).toBe(0);
        expect(calls.starts).toHaveLength(0);
      }
    }),
  );

  effectIt.effect("starts the routed playbook with the human message as its task", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["bug-fix"] });
      const outcome = yield* autoRouteMessage(message({ text: "  Fix the checkout loop  " }), deps);
      expect(outcome).toMatchObject({
        kind: "started",
        route: "bug-fix",
        workflow: "process-bug-fix",
      });
      expect(calls.starts).toEqual([
        {
          workflow: "process-bug-fix",
          task: "Fix the checkout loop",
          threadId: "thread-1",
          idempotencyKey: "process:command-1",
        },
      ]);
      expect(calls.notices).toHaveLength(0);
    }),
  );

  effectIt.effect("rejects direct twice and asks the person instead of dispatching", () =>
    Effect.gen(function* () {
      for (const avoidDirect of [false, true]) {
        const { deps, calls } = harness({ avoidDirect, answers: ["direct", "direct"] });
        const outcome = yield* autoRouteMessage(message(), deps);
        expect(outcome).toMatchObject({ kind: "asked", sequence: 9 });
        expect(calls.classify).toBe(2);
        expect(calls.classifyOptions).toEqual([{ disallowDirect: true }, { disallowDirect: true }]);
        expect(calls.starts).toHaveLength(0);
        expect(calls.notices).toHaveLength(1);
        expect(calls.notices[0]?.text).toContain("/bug-fix");
        expect(calls.notices[0]?.text).toContain("/feature");
        expect(calls.notices[0]?.text).toContain("Direct routing is not allowed");
      }
    }),
  );

  effectIt.effect("asks the person after two invalid answers and starts nothing", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["maybe feature?", "someday"] });
      const outcome = yield* autoRouteMessage(message(), deps);
      expect(outcome).toMatchObject({ kind: "asked", sequence: 9 });
      expect(calls.classify).toBe(2);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.text).toContain("/bug-fix");
      expect(calls.notices[0]?.text).toContain("/feature");
    }),
  );

  effectIt.effect("starts the playbook when direct is followed by a valid route", () =>
    Effect.gen(function* () {
      for (const avoidDirect of [false, true]) {
        const { deps, calls } = harness({ avoidDirect, answers: ["direct", "feature"] });
        expect(yield* autoRouteMessage(message(), deps)).toMatchObject({
          kind: "started",
          route: "feature",
          workflow: "process-feature",
        });
        expect(calls.starts).toHaveLength(1);
        expect(calls.notices).toHaveLength(0);
      }
    }),
  );

  effectIt.effect("falls back to an ordinary turn when the classifier call fails", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: [new Error("endpoint down"), "bug-fix"] });
      expect(yield* autoRouteMessage(message(), deps)).toEqual({ kind: "dispatch" });
      expect(calls.classify).toBe(1);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(0);
    }),
  );

  effectIt.effect("does not classify again once a receipt or run exists", () =>
    Effect.gen(function* () {
      for (const options of [
        { hasReceipt: true },
        { workflowStarted: true },
        { noticeReceipt: true },
      ] as const) {
        const { deps, calls } = harness({ ...options, answers: ["bug-fix"] });
        const outcome = yield* autoRouteMessage(message(), deps);
        expect(outcome.kind === "dispatch" || outcome.kind === "already-handled").toBe(true);
        expect(calls.classify).toBe(0);
        expect(calls.starts).toHaveLength(0);
      }
    }),
  );

  effectIt.effect("does not start a second process on a thread already running one", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ activeProcessRun: true, answers: ["bug-fix"] });
      expect(yield* autoRouteMessage(message(), deps)).toEqual({ kind: "dispatch" });
      expect(calls.classify).toBe(0);
    }),
  );

  effectIt.effect("falls back to an ordinary turn when the process start is refused", () =>
    Effect.gen(function* () {
      const { deps } = harness({ startRefused: true, answers: ["bug-fix"] });
      expect(yield* autoRouteMessage(message(), deps)).toEqual({ kind: "dispatch" });
    }),
  );

  it("∀ tasks and two classifier answers: invalid or direct answers never start a workflow", async () => {
    const answer = fc.constantFrom(
      "bug-fix",
      "feature",
      "investigation",
      "direct",
      "not-a-route",
      "",
    );
    const sampleArb = fc.record({
      task: fc.constantFrom("fix the bug", "  patch it  ", "thanks", "/feature ship it"),
      avoidDirect: fc.boolean(),
      providerFailsFirst: fc.constantFrom(true, false, false),
      startRefused: fc.boolean(),
      answers: fc.tuple(answer, answer),
    });
    const validRoutes = new Set(["bug-fix", "feature", "investigation"]);
    await fc.assert(
      fc.asyncProperty(sampleArb, async (sample) => {
        const answers = sample.providerFailsFirst
          ? [new Error("endpoint down"), ...sample.answers]
          : [...sample.answers];
        const { deps, calls } = harness({
          avoidDirect: sample.avoidDirect,
          startRefused: sample.startRefused,
          answers,
        });
        const outcome = await runEffect(autoRouteMessage(message({ text: sample.task }), deps));
        const trimmed = sample.task.trim();
        const candidate = trimmed !== "" && !trimmed.startsWith("/");
        let expectedKind: "dispatch" | "started" | "asked";
        let expectedClassify = 0;
        let expectedRoute: string | undefined;
        if (!candidate) {
          expectedKind = "dispatch";
        } else if (sample.providerFailsFirst) {
          expectedKind = "dispatch";
          expectedClassify = 1;
        } else {
          const first = sample.answers[0];
          const second = sample.answers[1];
          const route = validRoutes.has(first)
            ? first
            : validRoutes.has(second)
              ? second
              : undefined;
          expectedClassify = validRoutes.has(first) ? 1 : 2;
          if (route === undefined) {
            expectedKind = "asked";
          } else {
            expectedRoute = route;
            expectedKind = sample.startRefused ? "dispatch" : "started";
          }
        }
        expect(calls.classify).toBe(expectedClassify);
        expect(calls.classifyOptions).toEqual(
          Array.from({ length: expectedClassify }, () => ({ disallowDirect: true })),
        );
        expect(outcome.kind).toBe(expectedKind);
        expect(calls.starts).toHaveLength(expectedRoute === undefined ? 0 : 1);
        expect(calls.notices).toHaveLength(expectedKind === "asked" ? 1 : 0);
        if (expectedRoute !== undefined) {
          expect(calls.starts[0]).toEqual({
            workflow: `process-${expectedRoute}`,
            task: trimmed,
            threadId: "thread-1",
            idempotencyKey: "process:command-1",
          });
        }
        if (expectedKind === "started") {
          expect(outcome).toMatchObject({
            kind: "started",
            route: expectedRoute,
            workflow: `process-${expectedRoute}`,
          });
        } else if (expectedKind === "asked") {
          expect(calls.notices[0]).toMatchObject({
            commandId: "process-notice:command-1",
            threadId: "thread-1",
          });
          expect(outcome).toMatchObject({ kind: "asked", sequence: 9 });
        } else {
          expect(outcome).toEqual({ kind: "dispatch" });
        }
      }),
      { numRuns: 60, seed: 0x51a7_0503 },
    );
  });
});
