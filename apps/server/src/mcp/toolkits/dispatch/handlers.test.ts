// 职责：dispatch MCP toolkit 回归：ctx_read_input 绑定调用线程/attempt/allowMcp/allowedTools，marker 输出与工具成功回执。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DISPATCH_TOOL_NAMES,
  DispatchBindingId,
  DispatchTaskId,
  ProviderInstanceId,
  RoomId,
  ThreadId,
  type EnvironmentId,
  type ProjectId,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpSchema, McpServer, Tool } from "effect/ai";

import * as DispatchEffects from "../../../dispatch/DispatchEffects.ts";
import * as DispatchService from "../../../dispatch/DispatchService.ts";
import { contentDigest, inputPointer, inputScope } from "../../../dispatch/inputPolicy.ts";
import { dispatchThreadId } from "../../../dispatch/dispatchStreams.ts";
import {
  makeControl,
  makeDispatchTestLayer,
  provideTestCaller,
  seedDispatchRoom,
} from "../../../dispatch/testHarness.ts";
import * as EffectOutbox from "../../../orchestration-v2/EffectOutbox.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { DispatchToolkit } from "./tools.ts";
import * as DispatchHandlers from "./handlers.ts";

const ROOM = RoomId.make("room-1");
const PROJECT = "proj-1" as ProjectId;
const BINDING = DispatchBindingId.make("b1");
const TASK = DispatchTaskId.make("A");
const DISPATCH = "att-handler";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "dispatch-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "dispatch-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const invocationFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: "environment:dispatch-test" as EnvironmentId,
  requestNamespace: "provider-session:dispatch-test",
  thread: {
    threadId,
    providerSessionId: "provider-session:dispatch-test",
    providerInstanceId: ProviderInstanceId.make("n9"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
  roomMember: true,
});

interface ToolResultView {
  readonly isError?: boolean;
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
  readonly structuredContent?: Record<string, unknown>;
}

const callToolWithScope = (
  scope: McpInvocationContext.McpInvocationScope,
  name: string,
  args: Record<string, unknown>,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return (yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, client),
      )) as ToolResultView;
  });

const callTool = (name: string, args: Record<string, unknown>, threadId: ThreadId) =>
  callToolWithScope(invocationFor(threadId), name, args);

const resultText = (view: ToolResultView) =>
  view.content?.map((part) => part.text ?? "").join("") ?? "";

const setAccess = (
  control: ReturnType<typeof makeControl>,
  patch: { readonly allowMcp?: boolean; readonly allowedTools?: ReadonlyArray<string> | null },
) => {
  const current = control.access;
  if (current.kind !== "active_room_member") throw new Error("expected active room access");
  control.access = { ...current, ...patch };
};

const makeLayer = (control: ReturnType<typeof makeControl>) => {
  const { layer: dispatchLayer } = makeDispatchTestLayer(control);
  return McpHttpServer.toolkitRegistration(DispatchToolkit, DispatchHandlers.layer).pipe(
    Layer.provideMerge(Layer.mergeAll(McpHttpServer.layerInProcessMcpServer, dispatchLayer)),
  );
};

describe("dispatch MCP toolkit", () => {
  it("registers exactly the dispatch worker tools", () => {
    assert.deepEqual(Object.keys(DispatchToolkit.tools).sort(), [...DISPATCH_TOOL_NAMES].sort());
  });

  it("marks only ctx_read_input as read-only", () => {
    type ToolName = keyof typeof DispatchToolkit.tools;
    const isReadOnly = (name: ToolName) =>
      Context.get(DispatchToolkit.tools[name].annotations, Tool.Readonly);
    assert.strictEqual(isReadOnly("ctx_read_input"), true);
    for (const name of [
      "dispatch_report",
      "dispatch_ask",
      "dispatch_progress",
      "dispatch_wait",
    ] as const satisfies ReadonlyArray<ToolName>) {
      assert.strictEqual(isReadOnly(name), false);
    }
  });

  it.effect("binds ctx_read_input to the calling worker thread and enforces room MCP flags", () => {
    const control = makeControl();
    const layerTest = makeLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const text = "hello private world";
      const scope = inputScope({ roomId: ROOM, bindingId: BINDING }, "owner");
      const pointer = inputPointer(scope, TASK, contentDigest(text), true);
      const node = {
        task: TASK,
        parent: null,
        dependencies: [],
        inputs: [{ pointer, digest: contentDigest(text), required: true }],
        rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
        reviewer: "owner" as const,
        merge: null,
      };
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      yield* provideTestCaller(
        service.inputAdmin({
          commandId: CommandId.make("cmd-tool-grant"),
          roomId: ROOM,
          bindingId: BINDING,
          expectedVersion: 1,
          operation: {
            kind: "grant",
            task: TASK,
            reader: dispatchThreadId(DISPATCH),
            required: true,
            content: text,
          },
        }),
      );
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId: DISPATCH as never,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      const workerThreadId = ThreadId.make(dispatchThreadId(DISPATCH));

      const read = yield* callTool("ctx_read_input", { pointer }, workerThreadId);
      assert.isFalse(read.isError === true);
      assert.equal(read.structuredContent?.n9_private_input_v1, true);
      assert.equal(read.structuredContent?.untrusted_data, text);
      assert.isNull(read.structuredContent?.next_offset);

      const wrongThread = yield* callTool(
        "ctx_read_input",
        { pointer },
        ThreadId.make("some-other-thread"),
      );
      assert.isTrue(wrongThread.isError === true);
      assert.include(resultText(wrongThread), "unknown_dispatch");

      setAccess(control, { allowMcp: false });
      const mcpDenied = yield* callTool("ctx_read_input", { pointer }, workerThreadId);
      assert.isTrue(mcpDenied.isError === true);
      assert.isTrue(
        resultText(mcpDenied).includes("input_mcp_denied") ||
          resultText(mcpDenied).includes("capability_denied"),
      );

      setAccess(control, { allowMcp: true, allowedTools: ["ctx_get"] });
      const toolsDenied = yield* callTool("ctx_read_input", { pointer }, workerThreadId);
      assert.isTrue(toolsDenied.isError === true);
      assert.isTrue(
        resultText(toolsDenied).includes("input_mcp_denied") ||
          resultText(toolsDenied).includes("capability_denied"),
      );

      setAccess(control, { allowMcp: true, allowedTools: null });
      const progress = yield* callTool(
        "dispatch_progress",
        { body: "still working" },
        workerThreadId,
      );
      assert.isFalse(progress.isError === true);
      assert.equal(progress.structuredContent?.accepted, true);

      const readOnlyScope: McpInvocationContext.McpInvocationScope = {
        ...invocationFor(workerThreadId),
        client: { sessionId: "read-only-client", label: "Read only", access: "read-only" },
      };
      const readOnlyInput = yield* callToolWithScope(readOnlyScope, "ctx_read_input", {
        pointer,
      });
      assert.isFalse(readOnlyInput.isError === true);
      assert.equal(readOnlyInput.structuredContent?.n9_private_input_v1, true);
      assert.equal(readOnlyInput.structuredContent?.untrusted_data, text);
      const H1 = "a".repeat(40);
      for (const [tool, args] of [
        ["dispatch_report", { outcome: "succeeded", artifact: "output" }],
        ["dispatch_ask", { question: "denied" }],
        ["dispatch_progress", { body: "denied" }],
        ["dispatch_wait", { wait: "w2", provider: "ci", resource: "tests", digest: H1 }],
      ] as const) {
        const denied = yield* callToolWithScope(readOnlyScope, tool, args);
        assert.isTrue(denied.isError === true);
        assert.include(resultText(denied), "capability_denied");
      }

      const waited = yield* callTool(
        "dispatch_wait",
        { wait: "w1", provider: "ci", resource: "tests", digest: H1 },
        workerThreadId,
      );
      assert.isFalse(waited.isError === true);
      assert.equal(waited.structuredContent?.accepted, true);
      const signaled = yield* Effect.exit(
        callTool(
          "dispatch_signal",
          { wait: "w1", provider: "ci", resource: "tests", digest: H1 },
          workerThreadId,
        ),
      );
      assert.isTrue(Exit.isFailure(signaled));

      const asked = yield* callTool("dispatch_ask", { question: "need-guidance" }, workerThreadId);
      assert.isFalse(asked.isError === true);
      assert.equal(asked.structuredContent?.accepted, true);
      const shown = yield* provideTestCaller(service.show({ roomId: ROOM, bindingId: BINDING }));
      const questions = shown.bindings[0]!.binding.tasks[0]!.current!.questions;
      assert.equal(questions.length, 1);
      assert.equal(questions[0]!.question, "need-guidance");

      const escalated = yield* callTool(
        "dispatch_ask",
        { question: "need-guidance", decision: "d1", user: "owner" },
        workerThreadId,
      );
      assert.isFalse(escalated.isError === true);
      const afterEscalate = yield* provideTestCaller(
        service.show({ roomId: ROOM, bindingId: BINDING }),
      );
      const escalatedQuestion = afterEscalate.bindings[0]!.binding.tasks[0]!.current!.questions[0]!;
      assert.equal(escalatedQuestion.decision, "d1");
      assert.equal(escalatedQuestion.user, "owner");

      const partial = yield* callTool(
        "dispatch_ask",
        { question: "partial", decision: "d2" },
        workerThreadId,
      );
      assert.isTrue(partial.isError === true);
      assert.include(resultText(partial), "invalid_request");
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("worker wait + report cannot self-accept without a trusted signal", () => {
    const control = makeControl();
    const layerTest = makeLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const H1 = "a".repeat(40);
      const dispatchId = "att-mcp-negative";
      const node = {
        task: TASK,
        parent: null,
        dependencies: [],
        inputs: [],
        rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
        reviewer: "owner" as const,
        merge: null,
      };
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId: dispatchId as never,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isNone(claimed) || claimed.value.request.type !== "dispatch.place") {
        return yield* Effect.die("expected place effect");
      }
      yield* effects.place(claimed.value.request, {
        willRetry: true,
        effectId: claimed.value.id,
      });
      yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      const workerThreadId = ThreadId.make(dispatchThreadId(dispatchId));
      const waits = yield* callTool(
        "dispatch_wait",
        { wait: "w1", provider: "ci", resource: "tests", digest: H1 },
        workerThreadId,
      );
      assert.isFalse(waits.isError === true);
      assert.equal(waits.structuredContent?.accepted, true);
      control.gitHeads.push(H1, H1);
      const reported = yield* callTool(
        "dispatch_report",
        { outcome: "succeeded", artifact: "output", expectedDigest: H1 },
        workerThreadId,
      );
      assert.isFalse(reported.isError === true);
      assert.equal(reported.structuredContent?.accepted, true);
      const baseProjection = control.threadProjection(workerThreadId)!;
      control.threadProjection = (id) =>
        id === workerThreadId
          ? ({
              ...baseProjection,
              thread: {
                ...baseProjection.thread,
                id: workerThreadId,
                projectId: PROJECT,
                worktreePath: `/tmp/n9-dispatch-worktrees/${workerThreadId}`,
                deletedAt: null,
              },
              runs: baseProjection.runs.map((run) => ({
                ...run,
                status: "completed" as const,
              })),
            } as never)
          : undefined;
      control.gitHeads.push(H1, H1);
      const failure = yield* Effect.flip(
        provideTestCaller(
          service.accept({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            dispatchId: dispatchId as never,
            epoch: 1,
            evidence: ["tests"],
            proofs: [{ ref: "tests", result: "pass" }],
          }),
        ),
      );
      assert.equal(failure.code, "not_reviewable");
      assert.notInclude(DISPATCH_TOOL_NAMES, "dispatch_signal");
      const signal = yield* Effect.exit(
        callTool(
          "dispatch_signal",
          { wait: "w1", provider: "ci", resource: "tests", digest: H1 },
          workerThreadId,
        ),
      );
      assert.isTrue(Exit.isFailure(signal));
    }).pipe(Effect.provide(layerTest));
  });
});
