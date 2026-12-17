import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import {
  admissionLayer,
  ProcessStartGuards,
  ProcessStartRefused,
} from "../../../workflows/process/startGuards.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./handlers.ts";
import { WorkflowToolkit } from "./tools.ts";

const fullAccess = { sessionId: "session-1", label: "n9 CLI", access: "full-access" } as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

const passThroughGuards: ProcessStartGuards["Service"] = ProcessStartGuards.of({
  enrich: (input) => Effect.succeed(input),
});

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
  guards: ProcessStartGuards["Service"] = passThroughGuards,
) =>
  McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:workflow"),
          requestNamespace: "client:workflow",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.succeed(ProcessStartGuards, guards),
        admissionLayer,
        Layer.mock(Workflows.Workflows)(workflows),
      ),
    ),
  );

const emptyRun = { run: undefined, steps: [], references: [] } as never;
const call = (input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("n9_workflow", input as never).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const changes = [
  { action: "start", workflow: "release", idempotencyKey: "trial" },
  { action: "signal", runId: "run-1", wait: "review", value: { choice: "yes" } },
  { action: "resume", runId: "run-1" },
  { action: "cancel", runId: "run-1" },
  { action: "withdraw", runId: "run-1", wait: "review" },
  { action: "store_set", key: "switch", value: true },
  { action: "store_delete", key: "switch" },
];

it.effect("a caller below the broadest mode reads runs but does not start or change them", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const reach = (name: string) => () => Effect.sync(() => void reached.push(name));
    const results = yield* Effect.forEach(
      [...changes, { action: "list" }, { action: "questions" }],
      call,
    ).pipe(
      Effect.provide(
        handlersWith(
          {
            start: () => Effect.sync(() => (reached.push("start"), { runId: "run-1" })),
            signal: () => Effect.sync(() => (reached.push("signal"), "delivered" as const)),
            resume: reach("resume"),
            cancel: reach("cancel"),
            withdraw: () => Effect.sync(() => (reached.push("withdraw"), "withdrawn" as const)),
            storeSet: reach("storeSet"),
            storeDelete: reach("storeDelete"),
            stored: () => Effect.succeed([]),
            get: () => Effect.succeed(emptyRun),
            list: () => Effect.succeed([]),
            questions: Effect.succeed([]),
          },
          { client: supervised },
        ),
      ),
    );
    for (const result of results.slice(0, changes.length)) {
      expect(result).toMatchObject({ code: "capability_denied" });
    }
    expect(reached).toEqual([]);
    expect(results.slice(changes.length)).toEqual([{ runs: [] }, { questions: [] }]);
  }),
);

it.effect("hook paths go only to a caller at the broadest mode", () =>
  Effect.gen(function* () {
    const hooks = [{ workflow: "release", name: "push", path: "/api/hooks/wf-release.push/token" }];
    const read = (client: McpInvocationContext.McpClientCaller) =>
      call({ action: "hooks" }).pipe(
        Effect.provide(handlersWith({ hooks: Effect.succeed(hooks as never) }, { client })),
      );
    expect(yield* read(fullAccess)).toEqual({ hooks });
    const refused = yield* read(supervised);
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(refused)).not.toContain("token");
  }),
);

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start = { action: "start", workflow: "release", idempotencyKey: "trial" };
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) => Effect.sync(() => (started.push(name), { runId: "run-1" })),
      get: () => Effect.succeed(emptyRun),
    };
    const narrowedTo = (runtimeMode: "auto" | "approval-required") => ({
      runtimeModeCeiling: "auto" as const,
      client: { ...fullAccess, narrowedTo: { runtimeMode, interactionMode: "default" as const } },
    });
    expect(
      yield* call(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual({ steps: [], references: [] });
    expect(started).toEqual(["release"]);
    expect(
      yield* call(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect("an MCP start of a process workflow uses the server's enrichment", () =>
  Effect.gen(function* () {
    const starts: Array<{ readonly workflow: string; readonly payload: unknown }> = [];
    const workflows = {
      start: (workflow: string, payload: unknown) =>
        Effect.sync(() => (starts.push({ workflow, payload }), { runId: "run-1" })),
      started: () => Effect.succeed(false),
      about: () => Effect.succeed({ runs: [], questions: [] }),
      get: () => Effect.succeed(emptyRun),
    };
    const enriched: Array<string> = [];
    const guards: ProcessStartGuards["Service"] = ProcessStartGuards.of({
      enrich: (input) =>
        Effect.sync(() => {
          enriched.push(input.workflow);
          const payload = input.payload as Record<string, unknown>;
          return {
            ...input,
            payload: {
              ...payload,
              project: "server-project",
              approvedScripts: [],
              ultracode: undefined,
            },
          };
        }),
    });
    const result = yield* call({
      action: "start",
      workflow: "process-bug-fix",
      input: { thread: { threadId: "thread-1" }, project: "forged-project" },
      idempotencyKey: "key",
    }).pipe(Effect.provide(handlersWith(workflows, {}, guards)));
    expect(result).toEqual({ steps: [], references: [] });
    expect(enriched).toEqual(["process-bug-fix"]);
    expect(starts[0]?.payload).toMatchObject({
      project: "server-project",
      approvedScripts: [],
    });
    expect(starts[0]?.payload).not.toMatchObject({ project: "forged-project" });
  }),
);

it.effect("an MCP start refuses a process workflow the guard rejects", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const workflows = {
      start: (workflow: string) => Effect.sync(() => (starts.push(workflow), { runId: "run-1" })),
      get: () => Effect.succeed(emptyRun),
    };
    const guards: ProcessStartGuards["Service"] = ProcessStartGuards.of({
      enrich: () =>
        Effect.fail(
          new ProcessStartRefused({
            reason: "thread thread-1 was not found or could not be read.",
          }),
        ),
    });
    const result = yield* call({
      action: "start",
      workflow: "process-bug-fix",
      input: { thread: { threadId: "thread-1" } },
      idempotencyKey: "key",
    }).pipe(Effect.provide(handlersWith(workflows, {}, guards)));
    expect(result).toMatchObject({ code: "invalid_request" });
    expect(JSON.stringify(result)).toContain("thread-1");
    expect(starts).toEqual([]);
  }),
);

it.effect("an MCP process start is refused while the thread already runs a process", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const workflows = {
      start: (workflow: string) => Effect.sync(() => (starts.push(workflow), { runId: "run-1" })),
      started: () => Effect.succeed(false),
      about: () =>
        Effect.succeed({
          runs: [{ workflow: "process-greenfield", endedAt: null }],
          questions: [],
        } as never),
      get: () => Effect.succeed(emptyRun),
    };
    const result = yield* call({
      action: "start",
      workflow: "process-greenfield",
      input: { thread: { threadId: "thread-1" } },
      idempotencyKey: "key",
    }).pipe(Effect.provide(handlersWith(workflows)));
    expect(result).toMatchObject({ code: "invalid_request" });
    expect(JSON.stringify(result)).toContain("active process run");
    expect(starts).toEqual([]);
  }),
);

it.effect("concurrent MCP process starts for one thread let only one through", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    let activeRun = false;
    const workflows = {
      start: (workflow: string) =>
        Effect.gen(function* () {
          yield* Effect.yieldNow;
          starts.push(workflow);
          activeRun = true;
          return { runId: "run-1" };
        }),
      started: () => Effect.succeed(false),
      about: () =>
        Effect.succeed({
          runs: activeRun ? [{ workflow: "process-greenfield", endedAt: null }] : [],
          questions: [],
        } as never),
      get: () => Effect.succeed(emptyRun),
    };
    const results = yield* Effect.all(
      [
        call({
          action: "start",
          workflow: "process-greenfield",
          input: { thread: { threadId: "thread-1" } },
          idempotencyKey: "key-1",
        }),
        call({
          action: "start",
          workflow: "process-greenfield",
          input: { thread: { threadId: "thread-1" } },
          idempotencyKey: "key-2",
        }),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.provide(handlersWith(workflows)));
    expect(starts).toEqual(["process-greenfield"]);
    const errored = results.filter(
      (result) =>
        result !== undefined && result !== null && typeof result === "object" && "code" in result,
    );
    expect(errored).toHaveLength(1);
    expect(results).toHaveLength(2);
  }),
);

it.effect(
  "the server refuses a thread's call, so no answer sent through the tool lacks a client",
  () =>
    Effect.gen(function* () {
      const named: Array<string | undefined> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "client:workflow",
        thread: undefined,
        client: fullAccess,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      };
      const thread = {
        threadId: ThreadId.make("thread:triage"),
        providerSessionId: "provider:triage",
        providerInstanceId: ProviderInstanceId.make("codex"),
      };
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const answer = (invocation: McpInvocationContext.McpInvocationScope) =>
          server
            .callTool({
              name: "n9_workflow",
              arguments: {
                action: "signal",
                runId: "run-1",
                wait: "review",
                value: { choice: "Yes" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(
                McpSchema.McpServerClient,
                McpSchema.McpServerClient.of({
                  clientId: 1,
                  protocolVersion: "2025-06-18",
                  clientCapabilities: {},
                  clientInfo: { name: "workflow-test", version: "1" },
                  initializePayload: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "workflow-test", version: "1" },
                  },
                  getClient: Effect.die("unused"),
                }),
              ),
            );
        // A full-access thread with every capability, and with or without a client beside it.
        const refusals = yield* Effect.forEach(
          [
            { ...scope, client: undefined, thread },
            { ...scope, thread },
          ],
          (invocation) => answer(invocation).pipe(Effect.flip),
        );
        const sent = yield* answer(scope);
        return { refusals: refusals.map((error) => error.message), sent: sent.isError };
      }).pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(Layer.succeed(ProcessStartGuards, passThroughGuards)),
            Layer.provide(
              Layer.mock(Workflows.Workflows)({
                signal: (_address, _value, options) =>
                  Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
              }),
            ),
          ),
        ),
      );
      expect(result.refusals).toEqual([
        "Tool 'n9_workflow' not found",
        "Tool 'n9_workflow' not found",
      ]);
      expect(result.sent).toBe(false);
      expect(named).toEqual(["n9 CLI"]);
    }),
);

it.effect("a paged list asks for one run more than its limit to say whether more follow", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const runs = ["r1", "r2", "r3"].map((runId) => ({
      runId,
      workflow: "review",
      version: 1,
      title: runId,
      status: "completed" as const,
      detail: null,
      result: null,
      pauses: 0,
      retired: false,
      resumesAt: null,
      parentRunId: null,
      parentStep: null,
      startedAt: "2026-11-20T00:00:00.000Z",
      updatedAt: "2026-11-20T00:00:00.000Z",
      endedAt: "2026-11-20T00:00:00.000Z",
    }));
    const workflows = {
      list: (filter?: { readonly limit?: number }) =>
        Effect.sync(() => (asked.push(filter), runs.slice(0, filter?.limit))),
    };
    const listed = (input: Record<string, unknown>) =>
      call({ action: "list", ...input }).pipe(Effect.provide(handlersWith(workflows)));
    expect(yield* listed({ limit: 2 })).toEqual({ runs: runs.slice(0, 2), more: true });
    expect(yield* listed({ limit: 3, before: "r0" })).toEqual({ runs, more: false });
    expect(yield* listed({})).toEqual({ runs });
    expect(asked).toEqual([{ limit: 3 }, { limit: 4, before: "r0" }, {}]);
  }),
);
