// Everything a definitions module is handed. A workflow file imports nothing: an installed server
// is one bundle, with no package for it to import these from, and its own copy of `effect` would
// not be the one the engine runs.
export * as Duration from "effect/Duration";
export * as Effect from "effect/Effect";
export * as Option from "effect/Option";
export * as Schedule from "effect/Schedule";
export * as Schema from "effect/Schema";

import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SchemaModule from "effect/Schema";
import { Activity } from "effect/workflow";

import { type InRun, RunContext } from "./workflow.ts";
import { AgentReport, WorkflowAgents } from "./WorkflowAgents.ts";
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
 * `since` is the window's journaled start, so a retried step keeps the usage of every round.
 * The services are captured before the activity, which runs without the body's context.
 */
const reportOf = Effect.fn("api.reportOf")(function* (
  agents: WorkflowAgents["Service"],
  run: RunContext["Service"],
  name: string,
  since: string,
): Effect.fn.Return<AgentReport> {
  if (agents.report === undefined) return {};
  const step = (yield* run.store.steps(run.runId)).find(
    (row) => row.name === name && row.thread_id !== null,
  );
  if (step === undefined || step.thread_id === null) return {};
  return yield* (
    agents
      .report({
        threadId: step.thread_id,
        ...(step.environment_id === null ? {} : { environment: step.environment_id }),
        since,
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
 * When the step's first round began, journaled. The step row's own `started_at` is rewritten on
 * every retry, so it cannot bound the turns of the earlier rounds.
 */
const reportWindow = (name: string) =>
  Activity.make({
    name: `agent-report/${name}/window`,
    success: SchemaModule.String,
    execute: Effect.map(DateTime.now, DateTime.formatIso),
  });

/** The report itself, journaled: replay returns what the first execution read, not what a
 * deleted thread or a switched branch would say now. */
const reportActivity = (
  agents: WorkflowAgents["Service"],
  run: RunContext["Service"],
  name: string,
  since: string,
) =>
  Activity.make({
    name: `agent-report/${name}`,
    success: AgentReport,
    execute: reportOf(agents, run, name, since),
  });

/**
 * The step's own result with its report added, read once after the step ended so it covers
 * exactly that step's turns. Both the window and the report are activities: a replay reuses
 * them instead of re-reading a thread that may have changed or gone.
 */
const withReport = Effect.fn("api.withReport")(function* <T extends object>(
  name: string,
  step: Effect.Effect<T, never, InRun>,
): Effect.fn.Return<T & AgentReport, never, InRun> {
  const agents = yield* WorkflowAgents;
  const run = yield* RunContext;
  const since = yield* reportWindow(name);
  const result = yield* step;
  const report = yield* reportActivity(agents, run, name, since);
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
