// 职责：P76-1 的单元测试：工具可见性、guide 按需返回、scriptPath 优先、返回值与调用拦截。
// 边界：DynamicWorkflowService 用替身记录输入；线程服务用实时线程壳模拟，不落库。
// 不变量：准入未通过的线程拿不到工具也调不动；guide 不产生运行；启动结果带运行编号与脚本路径。

import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type DynamicWorkflowResumeInput,
  ProviderInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DynamicWorkflowService from "../../../dynamicWorkflows/DynamicWorkflowService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as DynamicWorkflowHandlers from "./handlers.ts";
import { DynamicWorkflowToolkit, dynamicWorkflowToolVisible } from "./tools.ts";

const threadId = ThreadId.make("dynamic-workflow-thread");
const providerInstanceId = ProviderInstanceId.make("codex");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("dynamic-workflow-environment"),
  requestNamespace: "dynamic-workflow-session",
  thread: {
    threadId,
    providerSessionId: "dynamic-workflow-session",
    providerInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  dynamicWorkflows: true,
};

interface StartInput {
  readonly parentThreadId: string;
  readonly script?: string;
  readonly scriptPath?: string;
  readonly name?: string;
  readonly args?: unknown;
}

const started: Array<StartInput> = [];
const resumed: Array<DynamicWorkflowResumeInput> = [];
let getRunCalls = 0;
let getRun: (runId: string) => {
  parentThreadId: string;
  runId?: string;
  status?: string;
  result?: unknown;
  error?: string;
} = () => ({
  parentThreadId: threadId,
});

const service = DynamicWorkflowService.DynamicWorkflowService.of({
  start: (input) =>
    Effect.sync(() => {
      started.push(input as StartInput);
      return {
        runId: "run:dyn-1",
        status: "running" as const,
        scriptPath: "/state/workflows/run-dyn-1/script.js",
      };
    }),
  resume: (input) =>
    Effect.sync(() => {
      resumed.push(input);
      return {
        runId: input.runId,
        status: "running" as const,
        scriptPath: "/state/workflows/run-dyn-1/script.js",
      };
    }),
  get: (input) =>
    Effect.sync(() => {
      getRunCalls += 1;
      const run = getRun(input.runId);
      return {
        run: {
          runId: input.runId,
          status: "completed",
          ...run,
        } as never,
        journal: [],
      };
    }),
  approve: () => Effect.die("unused"),
  deny: () => Effect.die("unused"),
  stop: () => Effect.die("unused"),
  stopForRevokedLinks: Effect.die("unused"),
  pause: () => Effect.die("unused"),
  resumePaused: () => Effect.die("unused"),
  stopAgent: () => Effect.die("unused"),
  restartAgent: () => Effect.die("unused"),
  list: () => Effect.die("unused"),
  savedList: () => Effect.die("unused"),
  save: () => Effect.die("unused"),
});

const handlersWith = (overrides: Partial<McpInvocationContext.McpInvocationScope> = {}) =>
  McpToolAccess.HandlersLayer.layer(DynamicWorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, { ...scope, ...overrides }),
        Layer.succeed(DynamicWorkflowService.DynamicWorkflowService, service),
      ),
    ),
  );

const call = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* DynamicWorkflowToolkit;
    return yield* toolkit.handle("n9_dynamic_workflow", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

it.effect("is visible only to an admitted, non-subagent thread", () =>
  Effect.gen(function* () {
    const visible = (overrides: Partial<McpInvocationContext.McpInvocationScope>) =>
      Effect.sync(() => dynamicWorkflowToolVisible()).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scope,
          ...overrides,
        }),
      );
    const callingThread = scope.thread;
    expect(yield* visible({})).toBe(true);
    expect(yield* visible({ dynamicWorkflows: false })).toBe(false);
    expect(
      yield* visible({
        thread: callingThread === undefined ? undefined : { ...callingThread, subagent: true },
      }),
    ).toBe(false);
    expect(yield* visible({ thread: undefined })).toBe(false);
  }),
);

it.effect("returns the authoring guide on demand without starting a run", () =>
  Effect.gen(function* () {
    started.length = 0;
    const result = yield* call({ guide: true }).pipe(Effect.provide(handlersWith()));
    expect(result).toMatchObject({ guide: expect.stringContaining("Default to pipeline") });
    expect(JSON.stringify(result)).toContain("return value is the result");
    expect(started).toEqual([]);
  }),
);

it.effect("refuses a thread whose admission is not set, for runs and for the guide", () =>
  Effect.gen(function* () {
    started.length = 0;
    const denied = Effect.provide(handlersWith({ dynamicWorkflows: false }));
    const run = yield* call({ script: "export const meta = {};" }).pipe(denied);
    expect(run).toMatchObject({ code: "capability_denied" });
    const guide = yield* call({ guide: true }).pipe(denied);
    expect(guide).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual([]);
  }),
);

it.effect("gives scriptPath precedence over script and returns the run id and script path", () =>
  Effect.gen(function* () {
    started.length = 0;
    const result = yield* call({
      script: "export const meta = { name: 'ignored', description: 'ignored' };",
      scriptPath: "/workspace/audit.js",
      name: "route-audit",
      args: { handlers: ["getUser"] },
    }).pipe(Effect.provide(handlersWith()));

    expect(result).toEqual({
      runId: "run:dyn-1",
      status: "running",
      scriptPath: "/state/workflows/run-dyn-1/script.js",
    });
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      parentThreadId: threadId,
      scriptPath: "/workspace/audit.js",
      name: "route-audit",
      args: { handlers: ["getUser"] },
    });
    expect(started[0]?.script).toBeUndefined();
  }),
);

it.effect("passes an inline script when no scriptPath is given", () =>
  Effect.gen(function* () {
    started.length = 0;
    const script = "export const meta = { name: 'n', description: 'd' }; return 'ok';";
    yield* call({ script }).pipe(Effect.provide(handlersWith()));
    expect(started[0]?.script).toBe(script);
    expect(started[0]?.scriptPath).toBeUndefined();
  }),
);

it.effect("rejects a call with nothing to run", () =>
  Effect.gen(function* () {
    started.length = 0;
    const result = yield* call({}).pipe(Effect.provide(handlersWith()));
    expect(result).toMatchObject({ code: "invalid_request" });
    expect(started).toEqual([]);
  }),
);

it.effect("runs a saved command by name with structured args", () =>
  Effect.gen(function* () {
    started.length = 0;
    const result = yield* call({
      name: "triage-issues",
      args: { issues: [1024, 1025] },
    }).pipe(Effect.provide(handlersWith()));
    expect(result).toMatchObject({ runId: "run:dyn-1" });
    expect(started).toEqual([
      {
        parentThreadId: threadId,
        name: "triage-issues",
        args: { issues: [1024, 1025] },
      },
    ]);
  }),
);

it.effect("resumes a run from the same thread", () =>
  Effect.gen(function* () {
    resumed.length = 0;
    getRun = () => ({ parentThreadId: threadId });
    const result = yield* call({
      resumeFromRunId: "run:dyn-1",
      script: "export const meta = { name: 'n', description: 'd' };",
    }).pipe(Effect.provide(handlersWith()));
    expect(result).toMatchObject({ runId: "run:dyn-1" });
    expect(resumed).toEqual([
      {
        runId: "run:dyn-1",
        script: "export const meta = { name: 'n', description: 'd' };",
      },
    ]);
  }),
);

it.effect("refuses to resume another thread's run", () =>
  Effect.gen(function* () {
    resumed.length = 0;
    getRun = () => ({ parentThreadId: ThreadId.make("someone-else") });
    const result = yield* call({ resumeFromRunId: "run:dyn-1" }).pipe(
      Effect.provide(handlersWith()),
    );
    expect(result).toMatchObject({ code: "invalid_request" });
    expect(resumed).toEqual([]);
  }),
);

it.effect("returns a full oversized result through getRunId without starting or resuming", () =>
  Effect.gen(function* () {
    started.length = 0;
    resumed.length = 0;
    const samples = fc.sample(
      fc.record({
        runId: fc.stringMatching(/^[A-Za-z0-9:_-]{1,24}$/),
        payload: fc.string({ unit: "binary", minLength: 16001, maxLength: 17000 }),
      }),
      6,
    );
    for (const sample of samples) {
      getRun = () => ({
        parentThreadId: threadId,
        runId: sample.runId,
        status: "completed",
        result: sample.payload,
      });
      const result = yield* call({ getRunId: sample.runId }).pipe(Effect.provide(handlersWith()));
      expect(result).toMatchObject({
        runId: sample.runId,
        status: "completed",
        result: sample.payload,
      });
    }
    expect(started).toEqual([]);
    expect(resumed).toEqual([]);
  }),
);

it.effect("keeps getRunId behind admission and rejects cross-thread reads", () =>
  Effect.gen(function* () {
    getRun = () => ({ parentThreadId: ThreadId.make("someone-else"), result: { ok: true } });
    const denied = yield* call({ getRunId: "run:dyn-1" }).pipe(
      Effect.provide(handlersWith({ dynamicWorkflows: false })),
    );
    expect(denied).toMatchObject({ code: "capability_denied" });
    const isolated = yield* call({ getRunId: "run:dyn-1" }).pipe(Effect.provide(handlersWith()));
    expect(isolated).toMatchObject({ code: "invalid_request" });
    expect(JSON.stringify(isolated)).toContain("thread that started the run");

    // Even naming the owning thread explicitly does not grant a cross-thread read.
    const other = ThreadId.make("someone-else");
    getRunCalls = 0;
    const crossThread = yield* call({ getRunId: "run:dyn-1", thread: other }).pipe(
      Effect.provide(handlersWith()),
    );
    expect(crossThread).toMatchObject({ code: "invalid_request" });
    expect(getRunCalls).toBe(0);

    // The calling thread remains readable, both with and without an explicit thread argument.
    getRun = () => ({ parentThreadId: threadId, result: { ok: true } });
    const same = yield* call({ getRunId: "run:dyn-1", thread: threadId }).pipe(
      Effect.provide(handlersWith()),
    );
    expect(same).toMatchObject({ runId: "run:dyn-1", result: { ok: true } });
  }),
);

it.effect("∀ foreign thread ids: getRunId never reads another thread's run", () =>
  Effect.gen(function* () {
    const foreignThreads = fc
      .sample(fc.string({ maxLength: 32 }), 250)
      .map((suffix) => ThreadId.make(`foreign:${suffix}`));
    for (const foreign of foreignThreads) {
      getRun = () => ({ parentThreadId: foreign, result: { secret: "other-thread" } });
      const named = yield* call({ getRunId: "run:dyn-1", thread: foreign }).pipe(
        Effect.provide(handlersWith()),
      );
      expect(named).toMatchObject({ code: "invalid_request" });
      const implicit = yield* call({ getRunId: "run:dyn-1" }).pipe(Effect.provide(handlersWith()));
      expect(implicit).toMatchObject({ code: "invalid_request" });
    }
  }),
);
