import { OrchestratorMcpFailure, ThreadId } from "@n9tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  ProcessStartAdmission,
  ProcessStartGuards,
} from "../../../workflows/process/startGuards.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { WORKFLOW_READ_ACTIONS, WorkflowToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);
const refused = (error: Workflows.WorkflowError) => invalid(error.message);
const isRead = (action: string): action is (typeof WORKFLOW_READ_ACTIONS)[number] =>
  (WORKFLOW_READ_ACTIONS as ReadonlyArray<string>).includes(action);
const PROCESS_RUN_ACTIVE_MESSAGE =
  "This thread already has an active process run. Finish or stop it before starting another one.";
const processThreadId = (workflow: string, payload: unknown): ThreadId | undefined => {
  if (!workflow.startsWith("process-")) return undefined;
  const thread = (payload as { readonly thread?: { readonly threadId?: unknown } } | null)?.thread;
  return typeof thread?.threadId === "string" ? ThreadId.make(thread.threadId) : undefined;
};

export const layer = McpToolAccess.toLayer(WorkflowToolkit, {
  n9_workflow: McpToolAccess.either(
    (input) => isRead(input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        if (input.action === "questions") {
          const questions = yield* workflows.questions.pipe(Effect.mapError(refused));
          return {
            questions:
              input.kind === undefined
                ? questions
                : questions.filter((question) => question.kind === input.kind),
          };
        }
        if (input.action === "store") {
          return {
            entries: yield* workflows.stored(input.key ?? "").pipe(Effect.mapError(refused)),
          };
        }
        if (input.action === "list") {
          const paged = input.limit !== undefined || input.before !== undefined;
          const limit = input.limit ?? 500;
          const runs = yield* workflows
            .list({
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.tag === undefined ? {} : { tag: input.tag }),
              ...(input.subject === undefined ? {} : { subject: input.subject }),
              // One more than asked, to tell whether more follow.
              ...(paged ? { limit: limit + 1 } : {}),
              ...(input.before === undefined ? {} : { before: input.before }),
            })
            .pipe(Effect.mapError(refused));
          return paged ? { runs: runs.slice(0, limit), more: runs.length > limit } : { runs };
        }
        const runId = yield* required(input.runId, "runId");
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
    McpToolAccess.writesOwnerWork("start or change workflow runs, or read hook paths", (input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // A hook's path holds its secret, and posting to it starts a run.
        if (input.action === "hooks") {
          return { hooks: yield* workflows.hooks.pipe(Effect.mapError(refused)) };
        }
        if (input.action === "start") {
          const name = yield* required(input.workflow, "workflow");
          const idempotencyKey = yield* required(input.idempotencyKey, "idempotencyKey");
          // 与 WebSocket 同一条服务端富化/准入管线：process-* 不能借 MCP 绕过范围与脚本。
          const guards = yield* ProcessStartGuards;
          const enriched = yield* guards
            .enrich({
              workflow: name,
              payload: input.input === undefined ? {} : input.input,
              idempotencyKey,
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          const linkOrigin = callerLinkOrigin({
            scope: yield* McpInvocationContext.McpInvocationContext,
            caller: undefined,
          });
          const start = () =>
            workflows
              .start(enriched.workflow, enriched.payload, {
                idempotencyKey: enriched.idempotencyKey,
                linkOrigin,
              })
              .pipe(Effect.mapError(refused));
          const threadId = processThreadId(enriched.workflow, enriched.payload);
          const alreadyStarted =
            threadId === undefined
              ? true
              : yield* workflows
                  .started([enriched.workflow], enriched.idempotencyKey)
                  .pipe(Effect.mapError(refused));
          if (threadId !== undefined && !alreadyStarted) {
            const admission = yield* Effect.serviceOption(ProcessStartAdmission);
            const locked = Effect.gen(function* () {
              const active = yield* workflows.about({ subject: threadId }).pipe(
                Effect.map(({ runs }) =>
                  runs.some((run) => run.workflow.startsWith("process-") && run.endedAt === null),
                ),
                Effect.orElseSucceed(() => false),
              );
              if (active) return yield* invalid(PROCESS_RUN_ACTIVE_MESSAGE);
              return yield* start();
            });
            const { runId } = Option.isSome(admission)
              ? yield* admission.value.withThreadLock(threadId, locked)
              : yield* locked;
            return yield* workflows.get(runId).pipe(Effect.mapError(refused));
          }
          const { runId } = yield* start();
          return yield* workflows.get(runId).pipe(Effect.mapError(refused));
        }
        if (input.action === "signal") {
          const value = yield* required(input.value, "value");
          const byRun = input.runId !== undefined || input.wait !== undefined;
          const byChannel = input.workflow !== undefined || input.channel !== undefined;
          if (byRun && byChannel) {
            return yield* invalid(
              "Address a signal with `runId` and `wait`, or with `workflow` and `channel`, not both.",
            );
          }
          const address =
            input.runId !== undefined && input.wait !== undefined
              ? { runId: input.runId, wait: input.wait }
              : input.workflow !== undefined && input.channel !== undefined
                ? { workflow: input.workflow, channel: input.channel }
                : undefined;
          if (address === undefined) {
            return yield* invalid(
              "Address a signal with `runId` and `wait`, or `workflow` and `channel`.",
            );
          }
          const random = yield* SecureRandom.SecureRandom;
          const id = input.signalId ?? (yield* random.uuidV4());
          // The server refuses a thread's call to this tool, so the caller is a client. An agent
          // answers through the CLI, a client it names after its thread.
          const answeredBy = (yield* McpInvocationContext.McpInvocationContext).client?.label;
          const delivery = yield* workflows
            .signal(address, value, { id, ...(answeredBy === undefined ? {} : { answeredBy }) })
            .pipe(Effect.mapError(refused));
          // Older CLIs read only `delivered` and `buffered`.
          return delivery === "already_delivered"
            ? { delivery: "delivered", alreadyDelivered: true }
            : { delivery };
        }
        if (input.action === "withdraw") {
          const runId = yield* required(input.runId, "runId");
          const wait = yield* required(input.wait, "wait");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const by =
            scope.thread !== undefined
              ? `thread ${scope.thread.threadId}`
              : (scope.client?.label ?? "a person");
          const withdrawal = yield* workflows
            .withdraw(runId, wait, { by, reason: input.reason })
            .pipe(Effect.mapError(refused));
          return { withdrawal, ...(yield* workflows.get(runId).pipe(Effect.mapError(refused))) };
        }
        if (input.action === "store_set" || input.action === "store_delete") {
          const key = yield* required(input.key, "key");
          const value =
            input.action === "store_set" ? yield* required(input.value, "value") : undefined;
          yield* (
            value === undefined ? workflows.storeDelete(key) : workflows.storeSet(key, value)
          ).pipe(Effect.mapError(refused));
          return { entries: yield* workflows.stored(key).pipe(Effect.mapError(refused)) };
        }
        const runId = yield* required(input.runId, "runId");
        yield* (
          input.action === "resume"
            ? workflows.resume(runId)
            : workflows.cancel(runId, input.reason)
        ).pipe(Effect.mapError(refused));
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
  ),
});
