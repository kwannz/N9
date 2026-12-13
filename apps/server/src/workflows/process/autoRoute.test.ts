// 职责：自动路由的决策测试：显式命令优先、流程模式与脏来源跳过、合法流程启动、direct 放行、
// 两次非法问人、Ultracode 拒绝 direct、分类调用失败回退普通回合、既有凭据不重复分类。
// 边界：分类器与启动/通知全部注入假实现，不发网络、不查库。
// 不变量：非法答案绝不启动流程；同一条命令不会既启动流程又落成普通回合。

import { it as effectIt } from "@effect/vitest";
import { CommandId, MessageId, type OrchestrationV2Command, ThreadId } from "@t4tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect } from "vite-plus/test";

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
              classify: () => {
                const answer = answers[Math.min(calls.classify, answers.length - 1)];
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

  effectIt.effect("lets a classified direct run as an ordinary turn", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ answers: ["direct"] });
      expect(yield* autoRouteMessage(message(), deps)).toEqual({ kind: "dispatch" });
      expect(calls.starts).toHaveLength(0);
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

  effectIt.effect("lets direct through as an ordinary turn when Ultracode keeps seeing it", () =>
    Effect.gen(function* () {
      // A trivial message ("thanks") classifies direct even under Ultracode. The retry is the
      // Ultracode rule's one chance to pick a process; a second readable direct is still a legal
      // enum answer and must reach the model rather than be dropped by an ask-human notice.
      const { deps, calls } = harness({ avoidDirect: true, answers: ["direct", "direct"] });
      expect(yield* autoRouteMessage(message(), deps)).toEqual({ kind: "dispatch" });
      expect(calls.classify).toBe(2);
      expect(calls.starts).toHaveLength(0);
      expect(calls.notices).toHaveLength(0);
    }),
  );

  effectIt.effect("takes a valid playbook on the retry when Ultracode refused direct", () =>
    Effect.gen(function* () {
      const { deps, calls } = harness({ avoidDirect: true, answers: ["direct", "feature"] });
      expect(yield* autoRouteMessage(message(), deps)).toMatchObject({
        kind: "started",
        route: "feature",
      });
      expect(calls.starts).toHaveLength(1);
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
});
