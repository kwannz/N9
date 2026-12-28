import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  linkOriginIsFenced,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

import * as Sqlite from "../persistence/Sqlite.ts";
import { DispatchCaller } from "./DispatchCaller.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layer = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);

it.effect("rejects a planned fork whose source was deleted before it committed", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const sourceId = ThreadId.make("fork-source");
    const targetId = ThreadId.make("fork-target");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const source: OrchestrationV2AppThread = {
      id: sourceId,
      projectId: ProjectId.make("project"),
      title: "Source",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: sourceId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-created"),
          type: "thread.created",
          threadId: sourceId,
          occurredAt: now,
          payload: source,
        },
      ],
    });
    const plannedFork = {
      commandId: CommandId.make("fork"),
      commandType: "thread.fork",
      threadId: targetId,
      acceptedAt: now,
      effects: [],
      events: [
        {
          id: EventId.make("fork-created"),
          type: "thread.created" as const,
          threadId: targetId,
          occurredAt: now,
          payload: {
            ...source,
            id: targetId,
            forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
          },
        },
      ],
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("source-deleted"),
          type: "thread.deleted",
          threadId: sourceId,
          occurredAt: now,
          payload: { ...source, deletedAt: now },
        },
      ],
    });
    const rejected = yield* sink.commitCommand(plannedFork);
    assert.equal(rejected.receipt.status, "rejected");
    assert.isFalse(rejected.committed);
    const replayed = yield* sink.commitCommand(plannedFork);
    assert.deepEqual(replayed.receipt, rejected.receipt);
    assert.isFalse(replayed.committed);
    const missing = yield* projections.getThread(targetId).pipe(Effect.flip);
    assert.instanceOf(missing, ProjectionStore.ProjectionStoreThreadNotFoundError);
  }).pipe(Effect.provide(layer)),
);

const launchedThread = (
  id: ThreadId,
  now: DateTime.Utc,
  linkOrigin?: OrchestrationV2LinkOrigin,
): OrchestrationV2AppThread => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id,
    projectId: ProjectId.make("project"),
    title: "Launched",
    createdBy: "agent",
    creationSource: "mcp",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    ...(linkOrigin === undefined ? {} : { linkOrigin }),
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
};

it.effect("commits a client's command exactly while its session is not revoked", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    // Client 2 has no session row, as in open access; `null` is this environment itself.
    const step = fc.oneof(
      {
        weight: 3,
        arbitrary: fc.record({
          kind: fc.constant("commit" as const),
          client: fc.constantFrom(0, 1, 2, null),
        }),
      },
      {
        weight: 1,
        arbitrary: fc.record({
          kind: fc.constant("revoke" as const),
          client: fc.constantFrom(0, 1),
        }),
      },
    );
    const seen = { committed: 0, refused: 0 };
    const check = Effect.fnUntraced(function* (
      steps: ReadonlyArray<{ kind: "commit" | "revoke"; client: number | null }>,
      run: number,
    ) {
      const session = (client: number) => `session:${run}:${client}`;
      for (const client of [0, 1])
        yield* sql`
          INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
          VALUES (${session(client)}, 'mcp-client', '[]', 'bearer-access-token', '2026', '2027')
        `;
      const revoked = new Set<number | null>();
      // The order of commits and revocations is all a race can vary: each is one transaction.
      yield* Effect.forEach(
        steps,
        Effect.fnUntraced(function* ({ kind, client }, index) {
          if (kind === "revoke") {
            yield* sql`UPDATE auth_sessions SET revoked_at = '2026' WHERE session_id = ${session(client!)}`;
            revoked.add(client);
            return;
          }
          const threadId = ThreadId.make(`thread:${run}:${index}`);
          const allowed = !revoked.has(client);
          const result = yield* sink
            .commitCommand({
              commandId: CommandId.make(`command:${run}:${index}`),
              commandType: "thread.create",
              threadId,
              acceptedAt: now,
              effects: [],
              events: [
                {
                  id: EventId.make(`event:${run}:${index}`),
                  type: "thread.created",
                  threadId,
                  occurredAt: now,
                  payload: launchedThread(threadId, now),
                },
              ],
            })
            .pipe(
              Effect.provideService(
                DispatchCaller,
                client === null ? undefined : { sessionId: session(client) },
              ),
            );
          seen[allowed ? "committed" : "refused"] += 1;
          assert.equal(result.committed, allowed);
          assert.equal(result.receipt.status, allowed ? "accepted" : "rejected");
          assert.equal((yield* projections.getThreadShell(threadId)) !== null, allowed);
        }),
        { discard: true },
      );
    });
    const plans = fc.sample(fc.array(step, { minLength: 2, maxLength: 12 }), {
      seed: 98211,
      numRuns: 60,
    });
    yield* Effect.forEach(plans, check, { discard: true });
    assert.isAbove(seen.committed, 20);
    assert.isAbove(seen.refused, 20);
  }).pipe(Effect.provide(layer)),
);

it.effect("commits an agent's command for its thread's link only while that link stands", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const origins = [
      undefined,
      { access: "full-access" as const },
      { access: "auto" as const },
      { access: "auto" as const, adopted: true as const },
    ];
    // What was written to the agent's thread, against a revocation at 12:00.
    const messages = {
      none: undefined,
      personBefore: { at: "2026-06-01T11:00:00.000Z", payload: { createdBy: "user" } },
      personAfter: { at: "2026-06-01T13:00:00.000Z", payload: { createdBy: "user" } },
      agentAfter: { at: "2026-06-01T13:00:00.000Z", payload: { createdBy: "agent" } },
      scheduleAfter: {
        at: "2026-06-01T13:00:00.000Z",
        payload: { createdBy: "user", scheduledTaskId: "scheduled-task:1" },
      },
    };
    const cases = origins.flatMap((origin) =>
      [false, true].flatMap((moved) =>
        [false, true].flatMap((revoked) =>
          Object.entries(messages).map(([written, message]) => ({
            origin,
            moved,
            revoked,
            written,
            message,
          })),
        ),
      ),
    );
    yield* Effect.forEach(
      cases,
      Effect.fnUntraced(function* ({ origin, moved, revoked, written, message }, index) {
        const sessionId = `session:${index}`;
        const linkOrigin = origin && { sessionId, label: "Desk", ...origin };
        const agent = ThreadId.make(`thread:${moved ? "import:" : ""}agent:${index}`);
        yield* sql`
          INSERT INTO auth_sessions
            (session_id, subject, scopes, method, issued_at, expires_at, revoked_at)
          VALUES (${sessionId}, 'mcp-client', '[]', 'bearer-access-token', '2026', '2027',
            ${revoked ? "2026-06-01T12:00:00.000Z" : null})
        `;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`agent:${index}`),
              type: "thread.created",
              threadId: agent,
              occurredAt: now,
              payload: launchedThread(agent, now, linkOrigin),
            },
          ],
        });
        if (message !== undefined)
          yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
            message_id: `message:${index}`,
            thread_id: agent,
            role: "user",
            streaming: 0,
            created_at: message.at,
            updated_at: message.at,
            payload_json: JSON.stringify(message.payload),
          })}`;

        const child = ThreadId.make(`thread:child:${index}`);
        const payload = launchedThread(child, now, linkOrigin);
        const result = yield* sink
          .commitCommand({
            commandId: CommandId.make(`launch:${index}`),
            commandType: "thread.create",
            threadId: child,
            acceptedAt: now,
            effects: [],
            events: [
              {
                id: EventId.make(`child:${index}`),
                type: "thread.created",
                threadId: child,
                occurredAt: now,
                payload,
              },
              {
                id: EventId.make(`child-titled:${index}`),
                type: "thread.metadata-updated",
                threadId: child,
                occurredAt: now,
                payload: { ...payload, title: "Titled" },
              },
            ],
          })
          .pipe(Effect.provideService(DispatchCaller, { threadId: agent }));

        const isOwn =
          origin === undefined ||
          (moved && (origin.access === "full-access" || "adopted" in origin));
        const takenOver = !isOwn && revoked && written === "personAfter";
        const name = JSON.stringify({ origin, moved, revoked, written });
        assert.equal(result.committed, isOwn || !revoked || takenOver, name);
        const shell = yield* projections.getThreadShell(child);
        assert.equal(shell !== null, result.committed, name);
        if (shell === null) return;
        // Work a person here started through it is not the old link's; a fence still holds.
        const fenced =
          origin !== undefined && linkOriginIsFenced({ sessionId, label: "", ...origin });
        assert.deepEqual(shell.linkOrigin, takenOver && !fenced ? undefined : linkOrigin, name);
      }),
      { discard: true },
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps usage reported after a turn settled over the run's older snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const settledAt = yield* DateTime.now;
    const threadId = ThreadId.make("late-usage-thread");
    const providerInstanceId = ProviderInstanceId.make("acp");
    const driver = ProviderDriverKind.make("acp");
    const providerThread: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("late-usage-provider-thread"),
      driver,
      providerInstanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "active",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      contextUsage: { usedTokens: 22_468 },
      nativeMetadata: null,
      createdAt: settledAt,
      updatedAt: settledAt,
    };
    const runId = RunId.make("late-usage-run");
    const providerThreadUpdate = (
      id: string,
      payload: OrchestrationV2ProviderThread,
      fromRun: boolean,
    ): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "provider-thread.updated",
      threadId,
      ...(fromRun ? { runId } : {}),
      driver,
      providerInstanceId,
      occurredAt: payload.updatedAt,
      payload,
    });
    yield* sink.write({
      events: [
        {
          id: EventId.make("late-usage-thread-created"),
          type: "thread.created",
          threadId,
          occurredAt: settledAt,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Late usage",
            createdBy: "user",
            creationSource: "web",
            providerInstanceId,
            modelSelection: { instanceId: providerInstanceId, model: "kimi" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdAt: settledAt,
            updatedAt: settledAt,
            archivedAt: null,
            deletedAt: null,
            settledOverride: null,
            settledAt: null,
            snoozedUntil: null,
            snoozedAt: null,
            lastVisitedAt: null,
          },
        },
      ],
    });
    const at = (milliseconds: number) => DateTime.add(settledAt, { milliseconds });
    // The run snapshots the thread while active (t=0) and at its close (t=10), both with
    // 22,468 tokens; the agent reports 22,521 at t=11; the run settles at t=15.
    const runTurn = (name: string) => {
      const thread = { ...providerThread, id: ProviderThreadId.make(name) };
      const write = (id: string, payload: OrchestrationV2ProviderThread, fromRun: boolean) =>
        sink.write({ events: [providerThreadUpdate(`${name}-${id}`, payload, fromRun)] });
      return {
        report: write(
          "report",
          { ...thread, status: "idle", contextUsage: { usedTokens: 22_521 }, updatedAt: at(11) },
          false,
        ),
        active: write("active", thread, true),
        closing: write("closing", { ...thread, updatedAt: at(10) }, true),
        settle: sink.writeWithEffects({
          keepStoredContextUsage: true,
          effects: [],
          events: [
            providerThreadUpdate(
              `${name}-settled`,
              { ...thread, status: "idle", updatedAt: at(15) },
              false,
            ),
          ],
        }),
        storedUsage: projections
          .getThreadRecords(threadId, ["providerThreads"])
          .pipe(
            Effect.map(
              ({ providerThreads }) =>
                providerThreads.find((candidate) => candidate.id === thread.id)?.contextUsage
                  ?.usedTokens,
            ),
          ),
      };
    };

    // The report is stored while the run's snapshots are still queued.
    const reportFirst = runTurn("report-first");
    yield* reportFirst.report;
    yield* reportFirst.active;
    yield* reportFirst.closing;
    yield* reportFirst.settle;
    assert.equal(yield* reportFirst.storedUsage, 22_521);

    // The run settles before the report is stored.
    const reportLast = runTurn("report-last");
    yield* reportLast.active;
    yield* reportLast.closing;
    yield* reportLast.settle;
    yield* reportLast.report;
    assert.equal(yield* reportLast.storedUsage, 22_521);

    // A compaction resets usage in the closing snapshot, in the same tick as the run's last update.
    const compacted = runTurn("compacted");
    yield* compacted.closing;
    yield* sink.write({
      events: [
        providerThreadUpdate(
          "compacted-reset",
          {
            ...providerThread,
            id: ProviderThreadId.make("compacted"),
            contextUsage: null,
            updatedAt: at(10),
          },
          true,
        ),
      ],
    });
    yield* compacted.settle;
    assert.isUndefined(yield* compacted.storedUsage);
  }).pipe(Effect.provide(layer)),
);

it.effect("skips a project command's pre-commit write when a thread command owns its id", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const commandId = CommandId.make("shared-command");
    yield* sink.commitRejectedCommand({
      commandId,
      threadId: ThreadId.make("thread"),
      commandType: "thread.archive",
      rejectedAt: now,
      error: "rejected",
    });
    const projectId = ProjectId.make("project");
    const planned = planProjectCommand({
      command: { type: "project.create", commandId, projectId, title: "P", workspaceRoot: "/p" },
      state: { project: undefined, workspaceOwner: undefined },
      eventId: EventId.make("project-created"),
      now,
    });
    assert.isTrue(Result.isSuccess(planned));
    if (!Result.isSuccess(planned)) return;
    let wrote = false;
    yield* sink
      .commitProjectCommand({
        commandId,
        projectId,
        commandType: "project.create",
        acceptedAt: now,
        event: planned.success,
        beforeCommit: Effect.sync(() => {
          wrote = true;
        }),
      })
      .pipe(Effect.flip);
    assert.isFalse(wrote);
  }).pipe(Effect.provide(layer)),
);

it.effect("drops a turn-end cancellation of a question answered after the terminal read it", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("question-race");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const providerTurnId = ProviderTurnId.make("provider-turn:question-race");
    const providerThreadId = ProviderThreadId.make("provider-thread:question-race");
    const nodeId = NodeId.make("node:question-race");
    const request: OrchestrationV2RuntimeRequest = {
      id: RuntimeRequestId.make("request:question-race"),
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "user_input",
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId: ProviderSessionId.make("provider-session:question-race"),
      },
      createdAt: now,
      resolvedAt: null,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId,
      runId: null,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: request.id,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item:question-race"),
      threadId,
      runId: null,
      nodeId,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "waiting",
      title: "Which option?",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "user_input_request",
      requestId: request.id,
      questions: [],
    };
    let eventSeq = 0;
    const events = (
      payloads: ReadonlyArray<
        | {
            readonly type: "runtime-request.updated";
            readonly payload: OrchestrationV2RuntimeRequest;
          }
        | { readonly type: "node.updated"; readonly payload: OrchestrationV2ExecutionNode }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem }
      >,
    ): Array<OrchestrationV2DomainEvent> =>
      payloads.map((entry) => ({
        ...entry,
        id: EventId.make(`question-race:${++eventSeq}`),
        threadId,
        occurredAt: now,
      }));
    const question = (status: {
      readonly request: OrchestrationV2RuntimeRequest["status"];
      readonly node: OrchestrationV2ExecutionNode["status"];
      readonly item: OrchestrationV2TurnItem["status"];
    }) =>
      events([
        {
          type: "runtime-request.updated",
          payload: {
            ...request,
            status: status.request,
            resolvedAt: status.request === "pending" ? null : now,
          },
        },
        {
          type: "node.updated",
          payload: {
            ...node,
            status: status.node,
            completedAt: status.node === "waiting" ? null : now,
          },
        },
        {
          type: "turn-item.updated",
          payload: {
            ...item,
            status: status.item,
            completedAt: status.item === "waiting" ? null : now,
          },
        },
      ]);
    const thread: OrchestrationV2AppThread = {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Question race",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make("question-race:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: thread,
        },
        ...question({ request: "pending", node: "waiting", item: "waiting" }),
      ],
    });
    // The turn's terminal read the question as pending, then the user's answer committed first.
    const staleCancellation = question({
      request: "cancelled",
      node: "cancelled",
      item: "cancelled",
    });
    yield* sink.write({
      events: question({ request: "resolved", node: "completed", item: "completed" }),
    });
    const stored = yield* sink.write({
      guardPendingRequestCancellations: true,
      events: staleCancellation,
    });
    assert.deepEqual(stored, []);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runtimeRequests.find((entry) => entry.id === request.id)?.status,
      "resolved",
    );
    assert.equal(projection.nodes.find((entry) => entry.id === nodeId)?.status, "completed");
    assert.equal(projection.turnItems.find((entry) => entry.id === item.id)?.status, "completed");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "ignores malformed projection JSON while normalizing provider thread and request events",
  () =>
    Effect.gen(function* () {
      const published = yield* Ref.make(0);
      return yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const threadId = ThreadId.make("malformed-normalize-thread");
        const driver = ProviderDriverKind.make("codex");
        const providerInstanceId = ProviderInstanceId.make("malformed-normalize-provider");
        yield* sink.write({
          events: [
            {
              id: EventId.make("malformed-normalize:thread"),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: trackedThread(threadId, now),
            },
          ],
        });
        const requestId = RuntimeRequestId.make("malformed-normalize:request");
        yield* sql`
      INSERT INTO orchestration_v2_projection_runtime_requests (
        runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json
      ) VALUES (
        ${requestId}, ${threadId}, ${NodeId.make("malformed-normalize:node")}, 'user_input',
        'resolved', ${nowIso}, '{broken'
      )
    `;
        const providerThreadId = ProviderThreadId.make("malformed-normalize:provider-thread");
        yield* sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
        provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
      ) VALUES (
        ${providerThreadId}, ${threadId}, NULL, 'codex', ${driver}, ${providerInstanceId},
        NULL, 'active', 1, 1, ${nowIso}, '{broken'
      )
    `;
        yield* sink.write({
          events: [
            {
              id: EventId.make("malformed-normalize:request-event"),
              type: "runtime-request.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId: NodeId.make("malformed-normalize:node"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "resolved",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: now,
              },
            },
          ],
        });
        const providerThreadUpdate: OrchestrationV2DomainEvent = {
          id: EventId.make("malformed-normalize:provider-thread-event"),
          type: "provider-thread.updated",
          threadId,
          runId: RunId.make("malformed-normalize:run"),
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            contextUsage: null,
            nativeMetadata: null,
            createdAt: now,
            updatedAt: now,
          },
        };
        const stored = yield* sink.write({ events: [providerThreadUpdate] });
        assert.lengthOf(stored, 1);
      }).pipe(Effect.provide(trackedSinkLayer(published)));
    }),
);

const trackedSinkLayer = (published: Ref.Ref<number>) =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        Layer.effect(
          EventStore.EventStoreV2,
          Effect.gen(function* () {
            const inner = yield* EventStore.EventStoreV2;
            return EventStore.EventStoreV2.of({
              ...inner,
              publishCommitted: (events) =>
                Ref.update(published, (count) => count + 1).pipe(
                  Effect.andThen(inner.publishCommitted(events)),
                ),
            });
          }),
        ).pipe(Layer.provide(EventStore.layer)),
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
  );

const trackedThread = (threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  return {
    id: threadId,
    projectId: ProjectId.make("project"),
    title: "Tracked",
    createdBy: "user",
    creationSource: "web",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
};

it.effect("checks nativeThreadRef ownership through the partial expression index", () =>
  Effect.gen(function* () {
    const published = yield* Ref.make(0);
    return yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const driver = ProviderDriverKind.make("codex");
      const providerInstanceId = ProviderInstanceId.make("provider-instance-hot-path");
      const appThreadId = ThreadId.make("native-owner-check-target");
      const ownerThreadId = ThreadId.make("native-owner-check-owner");
      const writeProviderThread = (input: {
        readonly id: ProviderThreadId;
        readonly threadId: ThreadId;
        readonly payloadJson: string;
      }) =>
        sql`
        INSERT INTO orchestration_v2_projection_provider_threads (
          provider_thread_id, thread_id, owner_node_id, provider, driver, provider_instance_id,
          provider_session_id, status, first_run_ordinal, last_run_ordinal, updated_at, payload_json
        ) VALUES (
          ${input.id}, ${input.threadId}, NULL, 'codex', ${driver}, ${providerInstanceId},
          NULL, 'active', 1, 1, ${nowIso}, ${input.payloadJson}
        )
      `;
      yield* writeProviderThread({
        id: ProviderThreadId.make("provider-thread:malformed"),
        threadId: ownerThreadId,
        payloadJson: "{broken",
      });
      yield* writeProviderThread({
        id: ProviderThreadId.make("provider-thread:owner"),
        threadId: ownerThreadId,
        payloadJson: JSON.stringify({
          id: "provider-thread:owner",
          driver,
          providerInstanceId,
          appThreadId: ownerThreadId,
          nativeThreadRef: { driver, nativeId: "native-owned", strength: "strong" },
        }),
      });
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const blocked = yield* sink
        .write({
          events: [
            {
              id: EventId.make("native-owner-blocked"),
              type: "thread.created",
              threadId: appThreadId,
              occurredAt: now,
              payload: trackedThread(appThreadId, now),
            },
          ],
          unlessNativeThreadOwned: {
            driver,
            providerInstanceId,
            appThreadId,
            nativeThreadRef: { driver, nativeId: "native-owned", strength: "strong" },
          },
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      assert.isEmpty(blocked);
      const ownerQuery = statements.find(([query]) => query.includes("nativeThreadRef.nativeId"));
      assert.isDefined(ownerQuery);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${ownerQuery![0]}`,
        ownerQuery![1],
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.match(
        plan,
        /SEARCH orchestration_v2_projection_provider_threads USING (COVERING )?INDEX orchestration_v2_projection_provider_threads_native_ref_idx/,
      );
      assert.notInclude(plan, "SCAN");
      const malformedOnly = yield* sink.write({
        events: [
          {
            id: EventId.make("native-owner-malformed"),
            type: "thread.created",
            threadId: ThreadId.make("native-owner-check-malformed-target"),
            occurredAt: now,
            payload: trackedThread(ThreadId.make("native-owner-check-malformed-target"), now),
          },
        ],
        unlessNativeThreadOwned: {
          driver,
          providerInstanceId,
          appThreadId: ThreadId.make("native-owner-check-malformed-target"),
          nativeThreadRef: { driver, nativeId: "native-malformed", strength: "strong" },
        },
      });
      assert.isNotEmpty(malformedOnly);
    }).pipe(Effect.provide(trackedSinkLayer(published)));
  }),
);

it.effect("publishes after the outermost SQL transaction commits", () =>
  Effect.gen(function* () {
    const published = yield* Ref.make(0);
    const layerTracked = trackedSinkLayer(published);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("outer-tx-commit");
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sink.write({
            events: [
              {
                id: EventId.make("outer-tx-commit:thread"),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: trackedThread(threadId, now),
              },
            ],
          });
          assert.equal(yield* Ref.get(published), 0);
        }),
      );
      assert.equal(yield* Ref.get(published), 1);
      assert.equal(yield* sink.latestSequence({ threadId }), 1);
    }).pipe(Effect.provide(layerTracked));
  }),
);

it.effect("does not publish events whose outermost SQL transaction rolled back", () =>
  Effect.gen(function* () {
    const published = yield* Ref.make(0);
    const layerTracked = trackedSinkLayer(published);
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("outer-tx-rollback");
      const exit = yield* Effect.exit(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sink.write({
              events: [
                {
                  id: EventId.make("outer-tx-rollback:thread"),
                  type: "thread.created",
                  threadId,
                  occurredAt: now,
                  payload: trackedThread(threadId, now),
                },
              ],
            });
            assert.equal(yield* Ref.get(published), 0);
            return yield* Effect.fail("rollback");
          }),
        ),
      );
      assert.isTrue(Exit.isFailure(exit));
      assert.equal(yield* Ref.get(published), 0);
      assert.equal(yield* sink.latestSequence({ threadId }), 0);
    }).pipe(Effect.provide(layerTracked));
  }),
);

// ∀ order of viewers opening, viewers closing and mixed-thread commits, a viewer sees every event
// of its own thread once and in order, and nothing of another thread.
it.effect("delivers each thread's events once to exactly its own open viewers", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    let runs = 0;
    let survivedSiblingClose = 0;
    const thread = fc.integer({ min: 0, max: 2 });
    const steps = fc.array(
      fc.oneof(
        fc.record({ kind: fc.constant("open" as const), thread }),
        fc.record({ kind: fc.constant("close" as const), viewer: fc.nat(5) }),
        fc.record({
          kind: fc.constant("write" as const),
          threads: fc.array(thread, { minLength: 1, maxLength: 6 }),
        }),
      ),
      { minLength: 1, maxLength: 12 },
    );
    type Steps = typeof steps extends fc.Arbitrary<infer T> ? T : never;

    const check = Effect.fnUntraced(function* (plan: Steps) {
      const sink = yield* EventSink.EventSinkV2;
      const run = runs++;
      const threadIds = [0, 1, 2].map((index) => ThreadId.make(`viewers-${run}-${index}`));
      const history = yield* sink.write({
        events: threadIds.map((threadId) => ({
          id: EventId.make(`${threadId}:created`),
          type: "thread.created" as const,
          threadId,
          occurredAt: now,
          payload: trackedThread(threadId, now),
        })),
      });
      const expected = history.map((stored) => [stored.sequence]);
      const viewers: Array<{
        readonly thread: number;
        readonly received: Queue.Queue<number>;
        readonly fiber: Fiber.Fiber<unknown, unknown>;
        siblingClosed: boolean;
      }> = [];
      let written = 0;
      for (const step of plan) {
        if (step.kind === "open") {
          const received = yield* Queue.unbounded<number>();
          const fiber = yield* sink.stream({ threadId: threadIds[step.thread]! }).pipe(
            Stream.runForEach((stored) => Queue.offer(received, stored.sequence)),
            Effect.forkScoped,
          );
          // The replay starts after the live subscription, so later writes reach it live.
          assert.equal(yield* Queue.peek(received), expected[step.thread]![0]);
          viewers.push({ thread: step.thread, received, fiber, siblingClosed: false });
        } else if (step.kind === "close") {
          const [closed] = viewers.splice(step.viewer, 1);
          if (closed === undefined) continue;
          yield* Fiber.interrupt(closed.fiber);
          for (const viewer of viewers) {
            if (viewer.thread === closed.thread) viewer.siblingClosed = true;
          }
        } else {
          const stored = yield* sink.write({
            events: step.threads.map((index) => ({
              id: EventId.make(`viewers-${run}:write:${written++}`),
              type: "thread.metadata-updated" as const,
              threadId: threadIds[index]!,
              occurredAt: now,
              payload: trackedThread(threadIds[index]!, now),
            })),
          });
          step.threads.forEach((index, at) => expected[index]!.push(stored[at]!.sequence));
          survivedSiblingClose += viewers.filter(
            (viewer) => viewer.siblingClosed && step.threads.includes(viewer.thread),
          ).length;
        }
      }
      for (const viewer of viewers) {
        const wanted = expected[viewer.thread]!;
        assert.deepEqual(
          yield* Queue.takeN(viewer.received, wanted.length).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Queue.takeAll(viewer.received),
            }),
            TestClock.withLive,
          ),
          wanted,
          JSON.stringify(plan),
        );
        assert.equal(yield* Queue.size(viewer.received), 0);
      }
    }, Effect.scoped);

    const plans: ReadonlyArray<Steps> = [
      [
        { kind: "open", thread: 0 },
        { kind: "open", thread: 0 },
        { kind: "close", viewer: 0 },
        { kind: "write", threads: [1, 0, 2, 0] },
      ],
      ...fc.sample(steps, { seed: 54287, numRuns: 40 }),
    ];
    yield* Effect.forEach(plans, check, { discard: true });
    assert.isAbove(survivedSiblingClose, 0);
  }).pipe(Effect.provide(layer)),
);
