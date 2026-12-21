// 职责：自动路由的决策测试：显式命令服务端拦截、流程模式与旁路来源跳过、空/模板工作区路由、
// 分类失败不再静默 direct、启动回执通知、上下文确定性序列化与草稿首条消息构造。
// 边界：分类器与启动/通知全部注入假实现，不发网络、不查库。
// 不变量：非法答案（含 direct）绝不启动流程也不落成普通回合；同一条命令只消耗一次路由结果。

import { it as effectIt } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2Command,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  type AutoRouteDeps,
  type AutoRouteOutcome,
  type AutoRouteSettings,
  type AutoRouteThread,
  type PostNoticeInput,
  type StartProcessInput,
  appendProcessContext,
  personTaskOf,
  autoRouteMessage,
  formatMessageContextForProcess,
  isOrdinaryHumanDispatch,
  makeInitialLaunchDispatchCommand,
} from "./autoRoute.ts";
import { ProcessClassifierError } from "./classifier.ts";
import { PROCESS_COMMANDS, type ProcessRoute } from "./router.ts";

// A fallback notice waits until the ordinary turn is accepted, so it never claims a failed send.
const sendFallback = (outcome: AutoRouteOutcome) =>
  outcome.kind === "dispatch" ? (outcome.afterDispatch ?? Effect.void) : Effect.void;

const settings = (overrides: Partial<AutoRouteSettings> = {}): AutoRouteSettings => ({
  processModeDefault: true,
  processModeByThread: {},
  workflowsEnabled: true,
  ...overrides,
});

const thread = (overrides: Partial<AutoRouteThread> = {}): AutoRouteThread => ({
  avoidDirect: false,
  ...overrides,
});

// oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each auto-route sample is a pure injected effect.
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

const followUpContext = (): OrchestrationMessageContext =>
  ({
    version: 1,
    records: [
      {
        version: 1,
        contextId: "mention-1",
        label: "Checkout route",
        kind: "mention",
        path: "apps/web/src/checkout.ts",
      },
      {
        version: 1,
        contextId: "skill-1",
        label: "Review skill",
        kind: "skill",
        name: "code-review",
      },
      {
        version: 1,
        contextId: "unknown-1",
        label: "Opaque context",
        kind: "custom-widget",
        payload: { beta: 2, alpha: 1 },
      },
    ],
  }) as never;

interface HarnessOptions {
  readonly settings?: AutoRouteSettings;
  readonly answers?: ReadonlyArray<unknown | Error>;
  readonly avoidDirect?: boolean;
  readonly thread?: AutoRouteThread | null;
  readonly activeProcessRun?: boolean;
  readonly hasReceipt?: boolean;
  readonly workflowStarted?: boolean;
  readonly noticeReceipt?: boolean;
  readonly kickoffReceipt?: boolean;
  readonly startRefused?: boolean;
  readonly refuseReason?: string;
  readonly noClassifier?: boolean;
}

const harness = (options: HarnessOptions = {}) => {
  const calls = {
    classify: 0,
    classifyOptions: [] as Array<{ readonly disallowDirect?: boolean } | undefined>,
    classifyTasks: [] as string[],
    classifierLookups: 0,
    threadLookups: 0,
    starts: [] as StartProcessInput[],
    notices: [] as PostNoticeInput[],
  };
  const answers = options.answers ?? ["bug-fix"];
  const deps: AutoRouteDeps<never> = {
    hasReceipt: (commandId) =>
      Effect.succeed(
        options.hasReceipt === true ||
          (options.noticeReceipt === true && String(commandId).startsWith("process-notice:")) ||
          (options.kickoffReceipt === true && String(commandId).startsWith("process-kickoff:")),
      ),
    workflowStarted: () => Effect.succeed(options.workflowStarted === true),
    settings: Effect.succeed(options.settings ?? settings()),
    classifier: () => {
      calls.classifierLookups += 1;
      return Effect.succeed(
        options.noClassifier === true
          ? null
          : {
              model: "judge",
              classify: (task: string, classifyOptions?: { readonly disallowDirect?: boolean }) => {
                const answer = answers[Math.min(calls.classify, answers.length - 1)];
                calls.classifyOptions.push(classifyOptions);
                calls.classifyTasks.push(task);
                calls.classify += 1;
                return answer instanceof Error
                  ? Effect.fail(new ProcessClassifierError({ message: answer.message }))
                  : Effect.succeed(answer);
              },
            },
      );
    },
    thread: () => {
      calls.threadLookups += 1;
      return Effect.succeed(
        options.thread !== undefined
          ? options.thread
          : thread({
              avoidDirect: options.avoidDirect === true,
            }),
      );
    },
    activeProcessRun: () => Effect.succeed(options.activeProcessRun === true),
    latestSequence: Effect.succeed(7),
    startProcess: (input) => {
      calls.starts.push(input);
      return Effect.succeed(
        options.startRefused === true
          ? ({ kind: "refused", reason: options.refuseReason ?? "not admitted" } as const)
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

describe("ordinary human dispatch detection", () => {
  it("accepts ordinary web/mobile human dispatches including context and attachments", () => {
    expect(isOrdinaryHumanDispatch(message())).toBe(true);
    expect(isOrdinaryHumanDispatch(message({ creationSource: "mobile" }))).toBe(true);
    expect(isOrdinaryHumanDispatch(message({ attachments: [{ id: "a" } as never] }))).toBe(true);
    expect(isOrdinaryHumanDispatch(message({ context: followUpContext() }))).toBe(true);
  });

  it("rejects non-message and bypass dispatches", () => {
    expect(
      isOrdinaryHumanDispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-1"),
        threadId: ThreadId.make("thread-1"),
      }),
    ).toBe(false);
    const bypasses: ReadonlyArray<OrchestrationV2Command> = [
      message({ createdBy: "agent" }),
      message({ createdBy: "system" }),
      message({ creationSource: "mcp" }),
      message({ creationSource: "provider" }),
      message({ creationSource: "server" }),
      message({ guestMessageId: "guest-1" as never }),
      message({ scheduledTaskId: "task-1" as never }),
      message({ senderThreadId: ThreadId.make("parent-1") }),
      message({ linkedSender: { environmentId: "e", threadId: ThreadId.make("t") } as never }),
      message({ notification: { source: "server", outcome: "completed" } as never }),
      message({ deliveryIntent: "steer" }),
      message({ steerFollowUpOfRunId: "run-0" as never }),
      message({ dispatchMode: { type: "steer_active", targetRunId: "run-0" as never } }),
      message({ dispatchMode: { type: "defer_start" } }),
      message({ freshContext: true }),
      message({ outputSchema: { type: "object" } }),
    ];
    for (const command of bypasses) {
      expect(isOrdinaryHumanDispatch(command)).toBe(false);
    }
  });

  it("∀ subset of bypass flags: any set flag is rejected and all-clear is accepted", () => {
    const sampleArb = fc.record({
      createdByAgent: fc.boolean(),
      creationSource: fc.constantFrom("web", "mobile", "mcp", "provider", "server"),
      guest: fc.boolean(),
      scheduled: fc.boolean(),
      sender: fc.boolean(),
      linked: fc.boolean(),
      notification: fc.boolean(),
      steerIntent: fc.boolean(),
      steerFollowUp: fc.boolean(),
      steerMode: fc.boolean(),
      deferMode: fc.boolean(),
      fresh: fc.boolean(),
      outputSchema: fc.boolean(),
    });
    fc.assert(
      fc.property(sampleArb, (sample) => {
        const command = message({
          createdBy: sample.createdByAgent ? "agent" : "user",
          creationSource: sample.creationSource,
          ...(sample.guest ? { guestMessageId: "guest" as never } : {}),
          ...(sample.scheduled ? { scheduledTaskId: "task" as never } : {}),
          ...(sample.sender ? { senderThreadId: ThreadId.make("parent") } : {}),
          ...(sample.linked
            ? { linkedSender: { environmentId: "e", threadId: ThreadId.make("t") } as never }
            : {}),
          ...(sample.notification
            ? { notification: { source: "server", outcome: "completed" } as never }
            : {}),
          ...(sample.steerIntent ? { deliveryIntent: "steer" as const } : {}),
          ...(sample.steerFollowUp ? { steerFollowUpOfRunId: "run-0" as never } : {}),
          ...(sample.steerMode
            ? { dispatchMode: { type: "steer_active" as const, targetRunId: "run-0" as never } }
            : {}),
          ...(sample.deferMode ? { dispatchMode: { type: "defer_start" as const } } : {}),
          ...(sample.fresh ? { freshContext: true } : {}),
          ...(sample.outputSchema ? { outputSchema: { type: "object" } } : {}),
        });
        const expected =
          !sample.createdByAgent &&
          (sample.creationSource === "web" || sample.creationSource === "mobile") &&
          !sample.guest &&
          !sample.scheduled &&
          !sample.sender &&
          !sample.linked &&
          !sample.notification &&
          !sample.steerIntent &&
          !sample.steerFollowUp &&
          !sample.steerMode &&
          !sample.deferMode &&
          !sample.fresh &&
          !sample.outputSchema;
        expect(isOrdinaryHumanDispatch(command)).toBe(expected);
      }),
      { numRuns: 80, seed: 0x51a7_0501 },
    );
  });
});

describe("explicit process commands", () => {
  effectIt.effect(
    "intercepts all 8 explicit commands before process mode, slash and scratch checks",
    () =>
      Effect.gen(function* () {
        for (const entry of PROCESS_COMMANDS) {
          const workflow = `process-${entry.route}`;
          const { deps, calls } = harness({
            noClassifier: true,
            settings: settings({ processModeByThread: { "thread-1": false } }),
            thread: thread({ isScratchProject: true, workspaceState: "empty" }),
          });
          const outcome = yield* autoRouteMessage(
            message({ text: `  ${entry.command}  ship the change  ` }),
            deps,
          );
          expect(outcome).toEqual({
            kind: "started",
            route: entry.route,
            workflow,
            runId: "run-1",
            sequence: 9,
          });
          expect(calls.classify).toBe(0);
          expect(calls.classifierLookups).toBe(0);
          expect(calls.threadLookups).toBe(0);
          expect(calls.starts).toEqual([
            {
              workflow,
              task: "ship the change",
              threadId: "thread-1",
              idempotencyKey: "process:command-1",
            },
          ]);
          expect(calls.notices).toHaveLength(1);
          expect(calls.notices[0]).toMatchObject({
            commandId: "process-kickoff:command-1",
            threadId: "thread-1",
            title: `Started ${workflow}`,
          });
          expect(calls.notices[0]?.text).toContain("ship the change");
        }
      }),
  );

  effectIt.effect("does not intercept explicit commands while workflows are off", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({
        settings: settings({ workflowsEnabled: false }),
      });
      expect(yield* autoRouteMessage(message({ text: "/greenfield build a CLI" }), deps)).toEqual({
        kind: "dispatch",
      });
      expect(calls.classify).toBe(0);
      expect(calls.starts).toHaveLength(0);
    }),
  );

  effectIt.effect("honors receipts and kickoff idempotency for explicit commands", () =>
    Effect.gen(function* () {
      const cases = [
        { options: { hasReceipt: true }, expected: { kind: "dispatch" } },
        { options: { workflowStarted: true }, expected: { kind: "already-handled", sequence: 7 } },
        { options: { noticeReceipt: true }, expected: { kind: "already-handled", sequence: 7 } },
        { options: { kickoffReceipt: true }, expected: { kind: "already-handled", sequence: 7 } },
      ] as const;
      for (const scenario of cases) {
        const { deps, calls } = harness(scenario.options);
        const outcome = yield* autoRouteMessage(message({ text: "/bug-fix the login loop" }), deps);
        expect(outcome).toEqual(scenario.expected);
        expect(calls.starts).toHaveLength(0);
        expect(calls.notices).toHaveLength(0);
      }
    }),
  );

  effectIt.effect("asks with a notice when a process is already running on the thread", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ activeProcessRun: true });
      const outcome = yield* autoRouteMessage(message({ text: "/greenfield build it" }), deps);
      expect(outcome).toEqual({ kind: "asked", sequence: 9 });
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-notice:command-1");
      expect(calls.notices[0]?.text).toContain("running process");
    }),
  );

  effectIt.effect("asks for a task description when an explicit command has no task", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness();
      const outcome = yield* autoRouteMessage(message({ text: "/greenfield" }), deps);
      expect(outcome).toEqual({ kind: "asked", sequence: 9 });
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-notice:command-1");
      expect(calls.notices[0]?.text).toContain("/greenfield");
      expect(calls.notices[0]?.text).toContain("task");
    }),
  );

  effectIt.effect("refuses attachments in explicit commands with a notice", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness();
      const outcome = yield* autoRouteMessage(
        message({
          text: "/bug-fix look at the screenshot",
          attachments: [{ id: "a" } as never],
        }),
        deps,
      );
      expect(outcome).toEqual({ kind: "asked", sequence: 9 });
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices[0]?.commandId).toBe("process-notice:command-1");
      expect(calls.notices[0]?.text).toContain("binary attachments");
      expect(calls.notices[0]?.text).toContain("Process mode: off");
    }),
  );

  effectIt.effect("surfaces process start refusal as a notice instead of a silent turn", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({
        startRefused: true,
        refuseReason: "Conformance tier C: blocked",
      });
      const outcome = yield* autoRouteMessage(message({ text: "/feature ship it" }), deps);
      expect(outcome).toEqual({ kind: "asked", sequence: 9 });
      expect(calls.starts).toHaveLength(1);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-notice:command-1");
      expect(calls.notices[0]?.text).toContain("Conformance tier C: blocked");
    }),
  );

  effectIt.effect("appends serialized context to explicit command tasks", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness();
      const outcome = yield* autoRouteMessage(
        message({ text: "/greenfield build billing", context: followUpContext() }),
        deps,
      );
      expect(outcome.kind).toBe("started");
      expect(calls.starts).toHaveLength(1);
      expect(calls.starts[0]?.task).toBe(
        [
          "build billing",
          "",
          "Attached context:",
          "- [mention] Checkout route (mention-1): apps/web/src/checkout.ts",
          "- [skill] Review skill (skill-1): code-review",
          '- [custom-widget] Opaque context (unknown-1): {"alpha":1,"beta":2}',
        ].join("\n"),
      );
    }),
  );
});

describe("automatic process routing", () => {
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

  effectIt.effect("leaves non-ordinary dispatches alone without reading settings", () =>
    Effect.gen(function* () {
      const { deps } = harness();
      const noSettings: AutoRouteDeps<never> = {
        ...deps,
        settings: Effect.die("settings must not be read for a non-ordinary dispatch"),
      };
      const outcome = yield* autoRouteMessage(message({ createdBy: "agent" }), noSettings);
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

  effectIt.effect("does nothing while workflows are off", () =>
    Effect.gen(function* () {
      const off = harness({
        settings: settings({ workflowsEnabled: false }),
        answers: ["bug-fix"],
      });
      expect(yield* autoRouteMessage(message(), off.deps)).toEqual({ kind: "dispatch" });
      expect(off.calls.classify).toBe(0);
    }),
  );

  effectIt.effect("skips bypass messages and other slash commands and empty text", () =>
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
        message({ dispatchMode: { type: "defer_start" } }),
        message({ freshContext: true }),
        message({ outputSchema: { type: "object" } }),
        message({ text: "/compact" }),
        message({ text: "   " }),
      ];
      for (const command of cases) {
        const { deps, calls } = harness({ answers: ["bug-fix"] });
        expect(yield* autoRouteMessage(command, deps)).toEqual({ kind: "dispatch" });
        expect(calls.classify).toBe(0);
        expect(calls.classifierLookups).toBe(0);
        expect(calls.starts).toHaveLength(0);
      }
    }),
  );

  effectIt.effect("asks with a notice for attachments in ordinary process-mode messages", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["bug-fix"] });
      const outcome = yield* autoRouteMessage(
        message({ attachments: [{ id: "a" } as never] }),
        deps,
      );
      expect(outcome).toEqual({ kind: "asked", sequence: 9 });
      expect(calls.classify).toBe(0);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-notice:command-1");
      expect(calls.notices[0]?.text).toContain("Process mode: off");
    }),
  );

  effectIt.effect("routes context-bearing messages and keeps empty context records clean", () =>
    Effect.gen(function* () {
      const withContext = harness({ answers: ["bug-fix"] });
      const routed = yield* autoRouteMessage(
        message({ text: "Fix the checkout loop", context: followUpContext() }),
        withContext.deps,
      );
      expect(routed.kind).toBe("started");
      expect(withContext.calls.classifyTasks[0]).toContain("Attached context:");
      expect(withContext.calls.starts[0]?.task).toBe(
        [
          "Fix the checkout loop",
          "",
          "Attached context:",
          "- [mention] Checkout route (mention-1): apps/web/src/checkout.ts",
          "- [skill] Review skill (skill-1): code-review",
          '- [custom-widget] Opaque context (unknown-1): {"alpha":1,"beta":2}',
        ].join("\n"),
      );
      expect(withContext.calls.notices[0]?.title).toBe("Started process-bug-fix");

      const emptyContext = { version: 1, records: [] } as never;
      const clean = harness({ answers: ["bug-fix"] });
      const outcome = yield* autoRouteMessage(
        message({ text: "Fix the checkout loop", context: emptyContext }),
        clean.deps,
      );
      expect(outcome.kind).toBe("started");
      expect(clean.calls.starts[0]?.task).toBe("Fix the checkout loop");
      expect(clean.calls.classifyTasks[0]).toBe("Fix the checkout loop");
      expect(clean.calls.classify).toBe(1);
    }),
  );

  effectIt.effect("starts the routed playbook and posts a kickoff notice", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["bug-fix"] });
      const outcome = yield* autoRouteMessage(message({ text: "  Fix the checkout loop  " }), deps);
      expect(outcome).toEqual({
        kind: "started",
        route: "bug-fix",
        workflow: "process-bug-fix",
        runId: "run-1",
        sequence: 9,
      });
      expect(calls.starts).toEqual([
        {
          workflow: "process-bug-fix",
          task: "Fix the checkout loop",
          threadId: "thread-1",
          idempotencyKey: "process:command-1",
        },
      ]);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]).toMatchObject({
        commandId: "process-kickoff:command-1",
        threadId: "thread-1",
        title: "Started process-bug-fix",
      });
      expect(calls.notices[0]?.text).toContain("Fix the checkout loop");
    }),
  );

  effectIt.effect("delivers the message with a notice when no classifier is available", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ noClassifier: true });
      const outcome = yield* autoRouteMessage(message(), deps);
      expect(outcome.kind).toBe("dispatch");
      expect(calls.notices).toHaveLength(0);
      yield* sendFallback(outcome);
      expect(calls.classify).toBe(0);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-fallback-notice:command-1");
      expect(calls.notices[0]?.text).toContain("sent as an ordinary message");
      expect(calls.notices[0]?.text).toContain("/greenfield");
    }),
  );

  effectIt.effect("delivers the message with a notice when the classifier call fails", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: [new Error("endpoint down"), "bug-fix"] });
      const outcome = yield* autoRouteMessage(message(), deps);
      expect(outcome.kind).toBe("dispatch");
      expect(calls.notices).toHaveLength(0);
      yield* sendFallback(outcome);
      expect(calls.classify).toBe(1);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-fallback-notice:command-1");
      expect(calls.notices[0]?.text).toContain("failed");
      expect(calls.notices[0]?.text).toContain("sent as an ordinary message");
    }),
  );

  effectIt.effect("delivers the message with a notice after two direct answers", () =>
    Effect.gen(function* () {
      for (const avoidDirect of [false, true]) {
        const { deps, calls } = harness({ avoidDirect, answers: ["direct", "direct"] });
        const outcome = yield* autoRouteMessage(message(), deps);
        expect(outcome.kind).toBe("dispatch");
        expect(calls.notices).toHaveLength(0);
        yield* sendFallback(outcome);
        expect(calls.classify).toBe(2);
        expect(calls.classifyOptions).toEqual([{ disallowDirect: true }, { disallowDirect: true }]);
        expect(calls.starts).toHaveLength(0);
        expect(calls.notices).toHaveLength(1);
        expect(calls.notices[0]?.commandId).toBe("process-fallback-notice:command-1");
        expect(calls.notices[0]?.text).toContain("sent as an ordinary message");
        expect(calls.notices[0]?.text).toContain("/bug-fix");
        expect(calls.notices[0]?.text).toContain("/feature");
        expect(calls.notices[0]?.text).toContain("Direct routing is not allowed");
      }
    }),
  );

  effectIt.effect("delivers the message with a notice after two invalid answers", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["maybe feature?", "someday"] });
      const outcome = yield* autoRouteMessage(message(), deps);
      expect(outcome.kind).toBe("dispatch");
      expect(calls.notices).toHaveLength(0);
      yield* sendFallback(outcome);
      expect(calls.classify).toBe(2);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-fallback-notice:command-1");
      expect(calls.notices[0]?.text).toContain("sent as an ordinary message");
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
          sequence: 9,
        });
        expect(calls.starts).toHaveLength(1);
        expect(calls.notices).toHaveLength(1);
        expect(calls.notices[0]?.title).toBe("Started process-feature");
      }
    }),
  );

  effectIt.effect("delivers the message with a notice when process start is refused", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({
        startRefused: true,
        refuseReason: "not admitted",
        answers: ["bug-fix"],
      });
      const outcome = yield* autoRouteMessage(message(), deps);
      expect(outcome.kind).toBe("dispatch");
      expect(calls.notices).toHaveLength(0);
      yield* sendFallback(outcome);
      expect(calls.starts).toHaveLength(1);
      expect(calls.notices).toHaveLength(1);
      expect(calls.notices[0]?.commandId).toBe("process-fallback-notice:command-1");
      expect(calls.notices[0]?.text).toContain("not admitted");
      expect(calls.notices[0]?.text).toContain("sent as an ordinary message");
    }),
  );

  effectIt.effect(
    "routes empty workspaces deterministically to greenfield without a classifier",
    () =>
      Effect.gen(function* () {
        const { deps, calls } = harness({
          noClassifier: true,
          thread: thread({ workspaceState: "empty" }),
        });
        const outcome = yield* autoRouteMessage(
          message({ text: "Build a CLI from scratch", context: followUpContext() }),
          deps,
        );
        expect(outcome).toEqual({
          kind: "started",
          route: "greenfield",
          workflow: "process-greenfield",
          runId: "run-1",
          sequence: 9,
        });
        expect(calls.classifierLookups).toBe(0);
        expect(calls.classify).toBe(0);
        expect(calls.starts).toHaveLength(1);
        expect(calls.starts[0]?.workflow).toBe("process-greenfield");
        expect(calls.starts[0]?.task).toContain("Build a CLI from scratch");
        expect(calls.starts[0]?.task).toContain("Attached context:");
        expect(calls.notices).toHaveLength(1);
        expect(calls.notices[0]).toMatchObject({
          commandId: "process-kickoff:command-1",
          title: "Started process-greenfield",
        });
        expect(calls.notices[0]?.text).toContain("Build a CLI from scratch");
      }),
  );

  effectIt.effect(
    "delivers the message with a notice when the empty-workspace greenfield start is refused",
    () =>
      Effect.gen(function* () {
        const { deps, calls } = harness({
          startRefused: true,
          refuseReason: "workspace blocked",
          thread: thread({ workspaceState: "empty" }),
        });
        const outcome = yield* autoRouteMessage(message({ text: "Build it" }), deps);
        expect(outcome.kind).toBe("dispatch");
        expect(calls.notices).toHaveLength(0);
        yield* sendFallback(outcome);
        expect(calls.notices).toHaveLength(1);
        expect(calls.notices[0]?.commandId).toBe("process-fallback-notice:command-1");
        expect(calls.notices[0]?.text).toContain("workspace blocked");
        expect(calls.notices[0]?.text).toContain("sent as an ordinary message");
      }),
  );

  effectIt.effect("adds a template hint only to the classifier prompt, not the started task", () =>
    Effect.gen(function* () {
      const template = harness({
        answers: ["greenfield"],
        thread: thread({ workspaceState: "template" }),
      });
      const outcome = yield* autoRouteMessage(message({ text: "Add billing" }), template.deps);
      expect(outcome.kind).toBe("started");
      expect(template.calls.classifyTasks[0]).toBe(
        "[Workspace state: newly created template project; prefer greenfield for 0-to-1 requests]\n\nAdd billing",
      );
      expect(template.calls.starts[0]?.task).toBe("Add billing");
      expect(template.calls.notices[0]?.title).toBe("Started process-greenfield");

      const established = harness({
        answers: ["bug-fix"],
        thread: thread({ workspaceState: "established" }),
      });
      expect(
        yield* autoRouteMessage(message({ text: "Fix login" }), established.deps),
      ).toMatchObject({
        kind: "started",
        workflow: "process-bug-fix",
      });
      expect(established.calls.classifyTasks[0]).toBe("Fix login");
      expect(established.calls.starts[0]?.task).toBe("Fix login");
    }),
  );

  effectIt.effect("skips scratch projects and missing threads for automatic routing", () =>
    Effect.gen(function* () {
      for (const threadOption of [
        thread({ isScratchProject: true, workspaceState: "empty" }),
        null,
      ]) {
        const { deps, calls } = harness({ thread: threadOption });
        expect(yield* autoRouteMessage(message(), deps)).toEqual({ kind: "dispatch" });
        expect(calls.classifierLookups).toBe(0);
        expect(calls.classify).toBe(0);
        expect(calls.starts).toHaveLength(0);
      }
    }),
  );

  effectIt.effect("does not classify again once a receipt or run exists", () =>
    Effect.gen(function* () {
      for (const options of [
        { hasReceipt: true },
        { workflowStarted: true },
        { noticeReceipt: true },
        { kickoffReceipt: true },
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
      expect(calls.notices).toHaveLength(0);
    }),
  );

  it("∀ tasks and two classifier answers: invalid or direct answers never start a workflow and never drop the message", async () => {
    const answer = fc.constantFrom(
      "bug-fix",
      "feature",
      "investigation",
      "direct",
      "not-a-route",
      "",
    );
    const sampleArb = fc.record({
      task: fc.constantFrom("fix the bug", "  patch it  ", "thanks", "/compact now"),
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
        let expectedKind: "dispatch" | "started";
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
            expectedKind = "dispatch";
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
        if (outcome.kind === "dispatch") {
          expect(calls.notices).toHaveLength(0);
          await runEffect(sendFallback(outcome));
        }
        expect(calls.notices).toHaveLength(candidate ? 1 : 0);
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
            sequence: 9,
          });
          expect(calls.notices[0]).toMatchObject({
            commandId: "process-kickoff:command-1",
            title: `Started process-${expectedRoute}`,
          });
        } else {
          expect(outcome.kind).toBe("dispatch");
          if (candidate) {
            expect(calls.notices[0]).toMatchObject({
              commandId: "process-fallback-notice:command-1",
              threadId: "thread-1",
            });
          }
        }
      }),
      { numRuns: 60, seed: 0x51a7_0503 },
    );
  });

  it("∀ explicit commands: classifier is never called and kickoff uses the command workflow", async () => {
    const commandArb = fc.constantFrom(...PROCESS_COMMANDS);
    const sampleArb = fc.record({
      command: commandArb,
      task: fc.stringMatching(/^[a-z][a-z0-9 ]{0,40}$/u).filter((task) => task.trim() !== ""),
      processModeOff: fc.boolean(),
      scratch: fc.boolean(),
    });
    await fc.assert(
      fc.asyncProperty(sampleArb, async (sample) => {
        const { deps, calls } = harness({
          noClassifier: true,
          settings: settings({
            processModeByThread: sample.processModeOff ? { "thread-1": false } : {},
          }),
          thread: thread({ isScratchProject: sample.scratch }),
        });
        const text = `${sample.command.command} ${sample.task}`;
        const outcome = await runEffect(autoRouteMessage(message({ text }), deps));
        const workflow = `process-${sample.command.route}`;
        expect(calls.classify).toBe(0);
        expect(calls.starts).toEqual([
          {
            workflow,
            task: sample.task.trim(),
            threadId: "thread-1",
            idempotencyKey: "process:command-1",
          },
        ]);
        expect(outcome).toMatchObject({
          kind: "started",
          route: sample.command.route satisfies ProcessRoute,
          workflow,
        });
        expect(calls.notices).toHaveLength(1);
        expect(calls.notices[0]).toMatchObject({
          commandId: "process-kickoff:command-1",
          title: `Started ${workflow}`,
        });
      }),
      { numRuns: 80, seed: 0x51a7_0507 },
    );
  });
});

describe("message context serialization", () => {
  it("returns an empty string for absent or empty context", () => {
    expect(formatMessageContextForProcess(undefined)).toBe("");
    expect(formatMessageContextForProcess({ version: 1, records: [] } as never)).toBe("");
    expect(appendProcessContext("fix it", { version: 1, records: [] } as never)).toBe("fix it");
  });

  it("gives back the words the person typed, without the context appended to them", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), fc.boolean(), (task, attached) => {
        const sent = appendProcessContext(task, attached ? followUpContext() : undefined);
        expect(sent !== task).toBe(attached);
        expect(personTaskOf(sent)).toBe(task);
      }),
    );
  });

  it("formats every known context kind and unknown payloads deterministically", () => {
    const records = [
      { version: 1, contextId: "m", label: "Mention", kind: "mention", path: "src/a.ts" },
      { version: 1, contextId: "s", label: "Skill", kind: "skill", name: "review" },
      {
        version: 1,
        contextId: "t",
        label: "Terminal",
        kind: "terminal",
        terminalLabel: "zsh",
        lineStart: 1,
        lineEnd: 3,
        text: "pnpm test",
      },
      {
        version: 1,
        contextId: "r",
        label: "Review",
        kind: "review-comment",
        filePath: "src/b.ts",
        rangeLabel: "L1-L2",
        text: "rename this",
        diff: "+const a = 1;",
      },
      {
        version: 1,
        contextId: "e",
        label: "Element",
        kind: "element",
        tagName: "button",
        componentName: "Submit",
        pageTitle: "Checkout",
        pageUrl: "https://app.test/checkout",
        selector: "#submit",
      },
      {
        version: 1,
        contextId: "p",
        label: "Annotation",
        kind: "preview-annotation",
        comment: "Move left",
        targetSummary: "header",
        pageUrl: "https://app.test",
      },
      {
        version: 1,
        contextId: "th",
        label: "Thread",
        kind: "thread",
        threadId: "thread-2",
        environmentId: "env-1",
        title: "Other work",
      },
      {
        version: 1,
        contextId: "env",
        label: "Environment",
        kind: "environment",
        environmentId: "env-2",
      },
      {
        version: 1,
        contextId: "resp",
        label: "Response",
        kind: "response",
        itemId: "item-1",
        citation: {
          version: 1,
          environmentId: "env-1",
          threadId: "thread-1",
          messageId: "message-2",
          text: "The root cause is in checkout.",
          start: 0,
          end: 5,
          prefix: "",
          suffix: "",
        },
      },
      {
        version: 1,
        contextId: "f",
        label: "File",
        kind: "file",
        name: "spec.md",
        mimeType: "text/markdown",
        sizeBytes: 42,
        attachmentId: "att-1",
      },
      {
        version: 1,
        contextId: "i",
        label: "Image",
        kind: "image",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 128,
        attachmentId: "att-2",
      },
      {
        version: 1,
        contextId: "u",
        label: "Unknown",
        kind: "custom-widget",
        payload: { z: 1, a: { y: 2, b: 3 } },
      },
    ];
    const context = { version: 1, records } as never;
    const formatted = formatMessageContextForProcess(context);
    expect(formatted).toBe(formatMessageContextForProcess(context));
    expect(formatted.startsWith("Attached context:\n- ")).toBe(true);
    expect(formatted).toContain("[mention] Mention (m): src/a.ts");
    expect(formatted).toContain("[skill] Skill (s): review");
    expect(formatted).toContain("[terminal] Terminal (t): zsh (1-3)\npnpm test");
    expect(formatted).toContain("[review-comment] Review (r): src/b.ts L1-L2");
    expect(formatted).toContain("[element] Element (e): Submit on Checkout");
    expect(formatted).toContain("[preview-annotation] Annotation (p): Move left");
    expect(formatted).toContain("[thread] Thread (th): thread thread-2 in environment env-1");
    expect(formatted).toContain("[environment] Environment (env): environment env-2");
    expect(formatted).toContain("[response] Response (resp): response item-1");
    expect(formatted).toContain("[file] File (f): spec.md (text/markdown, 42 bytes");
    expect(formatted).toContain("[image] Image (i): shot.png (image/png, 128 bytes");
    expect(formatted).toContain('[custom-widget] Unknown (u): {"a":{"b":3,"y":2},"z":1}');
    expect(appendProcessContext("do it", context)).toBe(`do it\n\n${formatted}`);
  });

  it("∀ context records: serialization is deterministic and leaves the task clean when empty", () => {
    const recordArb = fc.record({
      version: fc.constant(1),
      contextId: fc.stringMatching(/^[a-z0-9_-]{1,12}$/u),
      label: fc.string({ maxLength: 20 }),
      kind: fc.constantFrom("mention", "skill", "custom-widget"),
      path: fc.string({ maxLength: 30 }),
      payload: fc.dictionary(fc.stringMatching(/^[a-z]{1,5}$/u), fc.integer()),
    });
    fc.assert(
      fc.property(
        fc.array(recordArb, { maxLength: 5 }),
        fc.string({ maxLength: 30 }),
        (records, task) => {
          const context = { version: 1, records } as never;
          const first = formatMessageContextForProcess(context);
          const second = formatMessageContextForProcess(context);
          expect(second).toBe(first);
          if (records.length === 0) {
            expect(first).toBe("");
            expect(appendProcessContext(task, context)).toBe(task);
          } else {
            expect(first.startsWith("Attached context:\n- ")).toBe(true);
            expect(appendProcessContext(task, context)).toContain(first);
          }
        },
      ),
      { numRuns: 80, seed: 0x51a7_0508 },
    );
  });
});

describe("initial launch dispatch command", () => {
  it("builds an ordinary human dispatch with deterministic defaults and overrides", () => {
    const commandId = CommandId.make("launch-1");
    const threadId = ThreadId.make("thread-launch");
    const defaults = makeInitialLaunchDispatchCommand({
      commandId,
      threadId,
      text: "Start the feature",
    });
    expect(defaults).toMatchObject({
      type: "message.dispatch",
      commandId,
      threadId,
      messageId: "launch-msg:launch-1",
      text: "Start the feature",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
      dispatchMode: { type: "start_immediately" },
    });
    expect(defaults).not.toHaveProperty("context");
    expect(defaults).not.toHaveProperty("modelSelection");
    expect(isOrdinaryHumanDispatch(defaults)).toBe(true);

    const customMessageId = MessageId.make("custom-msg");
    const context = followUpContext();
    const customized = makeInitialLaunchDispatchCommand({
      commandId,
      threadId,
      text: "/feature ship it",
      messageId: customMessageId,
      attachments: [{ id: "a" } as never],
      context,
      modelSelection: {
        instanceId: "claude" as never,
        model: "claude-opus",
      },
      createdBy: "agent",
      creationSource: "mobile",
    });
    expect(customized).toMatchObject({
      messageId: customMessageId,
      createdBy: "agent",
      creationSource: "mobile",
      context,
      modelSelection: { instanceId: "claude", model: "claude-opus" },
    });
    expect(customized.attachments).toHaveLength(1);
  });

  effectIt.effect("routes initial launch commands through the same explicit/automatic paths", () =>
    Effect.gen(function* () {
      const explicit = harness();
      const explicitOutcome = yield* autoRouteMessage(
        makeInitialLaunchDispatchCommand({
          commandId: CommandId.make("launch-explicit"),
          threadId: ThreadId.make("thread-1"),
          text: "/greenfield build it",
        }),
        explicit.deps,
      );
      expect(explicitOutcome).toMatchObject({
        kind: "started",
        route: "greenfield",
        workflow: "process-greenfield",
      });
      expect(explicit.calls.starts[0]?.idempotencyKey).toBe("process:launch-explicit");

      const automatic = harness({ answers: ["bug-fix"] });
      const automaticOutcome = yield* autoRouteMessage(
        makeInitialLaunchDispatchCommand({
          commandId: CommandId.make("launch-auto"),
          threadId: ThreadId.make("thread-1"),
          text: "Fix the checkout loop",
        }),
        automatic.deps,
      );
      expect(automaticOutcome).toMatchObject({
        kind: "started",
        route: "bug-fix",
        workflow: "process-bug-fix",
      });
      expect(automatic.calls.classify).toBe(1);
    }),
  );

  it("∀ inputs: defaults stay ordinary and explicit overrides round-trip", () => {
    const sampleArb = fc.record({
      commandId: fc.stringMatching(/^[a-z0-9-]{1,20}$/u),
      threadId: fc.stringMatching(/^[a-z0-9-]{1,20}$/u),
      text: fc.string({ maxLength: 80 }),
      creationSource: fc.constantFrom("web", "mobile", "mcp", "provider", "server"),
      createdBy: fc.constantFrom("user", "agent", "system"),
    });
    fc.assert(
      fc.property(sampleArb, (sample) => {
        const command = makeInitialLaunchDispatchCommand({
          commandId: CommandId.make(sample.commandId),
          threadId: ThreadId.make(sample.threadId),
          text: sample.text,
          createdBy: sample.createdBy,
          creationSource: sample.creationSource,
        });
        expect(command.commandId).toBe(sample.commandId);
        expect(command.threadId).toBe(sample.threadId);
        expect(command.messageId).toBe(`launch-msg:${sample.commandId}`);
        expect(command.text).toBe(sample.text);
        expect(command.attachments).toEqual([]);
        expect(command.createdBy).toBe(sample.createdBy);
        expect(command.creationSource).toBe(sample.creationSource);
        expect(command.dispatchMode).toEqual({ type: "start_immediately" });
        expect(isOrdinaryHumanDispatch(command)).toBe(
          sample.createdBy === "user" &&
            (sample.creationSource === "web" || sample.creationSource === "mobile"),
        );
      }),
      { numRuns: 80, seed: 0x51a7_0509 },
    );
  });
});
