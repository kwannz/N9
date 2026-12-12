// Everything a definitions module is handed. A workflow file imports nothing: an installed server
// is one bundle, with no package for it to import these from, and its own copy of `effect` would
// not be the one the engine runs.
export * as Duration from "effect/Duration";
export * as Effect from "effect/Effect";
export * as Option from "effect/Option";
export * as Schedule from "effect/Schedule";
export * as Schema from "effect/Schema";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import { type InRun, RunContext } from "./workflow.ts";
import { type AgentReport, WorkflowAgents } from "./WorkflowAgents.ts";
import { type AgentOptions, type AgentThread, agent as plainAgent } from "./workflowAgent.ts";

export { daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
export { issues, pullRequests } from "./forgeApi.ts";
export { git } from "./gitApi.ts";
export { cancel, runs, signal, signalAll, start, store, withdraw } from "./stepServices.ts";
export { Issue, IssueDetail, PullRequest, PullRequestStanding } from "./WorkflowForge.ts";
export {
  invoke,
  skip,
  sleep,
  step,
  stop,
  subject,
  tags,
  title,
  wait,
  within,
  workflow,
} from "./workflow.ts";
export { ask } from "./workflowAgent.ts";

/**
 * What the step `name` worked on and spent, read from the run's own record of it. A workflow
 * definition gets it on the agent step's result, so a caller can price a branch or merge it.
 */
const reportOf = Effect.fn("api.reportOf")(function* (
  name: string,
): Effect.fn.Return<AgentReport, never, RunContext | WorkflowAgents> {
  const agents = yield* WorkflowAgents;
  if (agents.report === undefined) return {};
  const run = yield* RunContext;
  const step = (yield* run.store.steps(run.runId)).find(
    (row) => row.name === name && row.thread_id !== null,
  );
  if (step === undefined || step.thread_id === null) return {};
  return yield* (
    agents
      .report({
        threadId: step.thread_id,
        ...(step.environment_id === null ? {} : { environment: step.environment_id }),
        since: step.started_at,
        ...(step.ended_at === null ? {} : { until: step.ended_at }),
      })
      // What a step spent is never worth failing it over, but a cancellation is not swallowed.
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.succeed<AgentReport>({}),
        ),
      )
  );
});

/**
 * The step's own result with its report added, read after the step ended so it covers exactly
 * that step's turns. Runs in order: the report may not be read before the step settles.
 */
const withReport = Effect.fn("api.withReport")(function* <T extends object>(
  name: string,
  step: Effect.Effect<T, never, InRun>,
): Effect.fn.Return<T & AgentReport, never, InRun> {
  const result = yield* step;
  const report = yield* reportOf(name);
  return { ...result, ...report };
});

/**
 * An agent step, with what its thread worked on and spent added to the result: `branch` and
 * `usage`, absent when the server could not read them (never zero).
 */
export const agent = Object.assign(
  <A = string, I = string>(
    name: string,
    options: AgentOptions<A, I>,
  ): Effect.Effect<
    { readonly value: A; readonly thread: AgentThread } & AgentReport,
    never,
    InRun
  > => withReport(name, plainAgent(name, options)),
  {
    try: <A = string, I = string>(
      name: string,
      options: AgentOptions<A, I>,
    ): Effect.Effect<
      (
        | { readonly outcome: "done"; readonly value: A; readonly thread: AgentThread }
        | { readonly outcome: "failed"; readonly reason: string; readonly thread?: AgentThread }
      ) &
        AgentReport,
      never,
      InRun
    > => withReport(name, plainAgent.try(name, options)),
  },
);
