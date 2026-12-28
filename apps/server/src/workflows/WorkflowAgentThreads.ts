// Agent steps as threads: a step's turn is an ordinary thread turn that was asked for a result.
import {
  CommandId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  type RunAttemptId,
  type RunId,
  ThreadId,
} from "@n9tools/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  subagentResultForRun,
} from "@n9tools/provider-core/server/subagentProjection";
import { resolveProjectSettings } from "@n9tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@n9tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { OrchestratorCommandRejectedError } from "../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import { DispatchCaller } from "../orchestration-v2/DispatchCaller.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import {
  AGENT_TURN_ID_PREFIX,
  type AgentReport,
  agentUsageOf,
  isProjectPath,
  launchOnContinue,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import { noteReference } from "./runReferences.ts";
import { type IssueAddress, linkedPullRequestReferences, WorkflowForge } from "./WorkflowForge.ts";
import { withoutRoutineSpans } from "@n9tools/shared/observability";

// A turn can run for hours. Each look is bounded so a wait that lost its event is asked again.
const WAIT_SLICE = Duration.minutes(10);
const ISSUE_LINK_TIMEOUT = Duration.seconds(30);

// A message refused before it was stored says why (such as its length), so the script can fix it.
const isRejected = Schema.is(OrchestratorCommandRejectedError);
const isLaunchError = Schema.is(ThreadLaunch.ThreadLaunchError);
const refusalOf = (cause: unknown): string | undefined =>
  isRejected(cause)
    ? typeof cause.cause === "string"
      ? cause.cause
      : undefined
    : isLaunchError(cause)
      ? refusalOf(cause.cause)
      : undefined;

const failed = (reason: string) => (cause: unknown) =>
  new WorkflowAgentError({
    reason: `${reason}: ${refusalOf(cause) ?? (cause instanceof Error ? cause.message : String(cause))}`,
  });

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;
  const linked = yield* WorkflowAgentLinks.make;
  const forge = yield* WorkflowForge;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const scope = yield* Effect.scope;
  // The step records its turn only once `start` returns, so a slow or down tracker must not
  // hold that up or cost the step its agent.
  const showIssue = (issue: IssueAddress | undefined, threadId: string) =>
    issue === undefined
      ? Effect.void
      : forge.issues.read(issue).pipe(
          Effect.flatMap((detail) =>
            threadIssues.link({
              threadId: ThreadId.make(threadId),
              ref: {
                projectId: detail.projectId,
                tracker: detail.tracker,
                host: detail.host,
                scope: detail.scope,
                key: detail.key,
              },
              url: detail.url,
              displayKey: detail.displayKey,
              title: detail.title,
              source: "agent",
            }),
          ),
          Effect.timeout(ISSUE_LINK_TIMEOUT),
          Effect.catch((error) =>
            Effect.logWarning("Could not link a workflow agent's thread to its issue", {
              threadId,
              cause: error,
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.logWarning("Stopped linking a workflow agent's thread to its issue", {
              threadId,
            }),
          ),
          Effect.forkIn(scope),
          Effect.asVoid,
        );
  // What the agent opened or linked while it worked is part of what its step touched.
  const noteLinked = (threadId: ThreadId, sinceMillis: number | undefined) =>
    threads.getThreadShell(threadId).pipe(
      Effect.flatMap((shell) =>
        shell === null
          ? Effect.void
          : Effect.forEach(linkedPullRequestReferences(shell, sinceMillis), noteReference, {
              discard: true,
            }),
      ),
      Effect.ignore,
    );
  const here = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  /** The linked environment a step names, or nothing when it names this one. */
  const elsewhere = (environment: string | undefined) =>
    environment === here ? undefined : environment;

  // Thread, message and command ids all derive from the step's key, so a start that is asked for
  // again after a crash finds the turn it already started.
  const idOf = Effect.fn("WorkflowAgentThreads.idOf")(function* (key: string) {
    const hash = yield* digest
      .digest(Digest.sha256, new TextEncoder().encode(key))
      .pipe(Effect.mapError(failed("Could not derive the turn's id")));
    return `${AGENT_TURN_ID_PREFIX}${Hex.encode(hash)}`;
  });

  const projectDefaults = Effect.fn("WorkflowAgentThreads.projectDefaults")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new WorkflowAgentError({ reason: `Project ${projectId} was not found.` });
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings")),
    );
    return resolveProjectSettings(current, projectId, project.value).settings;
  });

  const projectIdOf = Effect.fn("WorkflowAgentThreads.projectIdOf")(function* (project: string) {
    if (!isProjectPath(project)) return ProjectId.make(project);
    const found = yield* projects
      .getByWorkspaceRoot(project)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(found)) {
      return yield* new WorkflowAgentError({
        reason: `No project is registered at ${project}.`,
      });
    }
    return found.value.id;
  });

  /** The attempts of `runId` on the thread, so usage counts every retry it took, not the last one. */
  const attemptsOf = Effect.fn("WorkflowAgentThreads.attemptsOf")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const records = yield* threads
      .getThreadRecords(threadId, ["attempts"])
      .pipe(Effect.mapError(failed("Could not read the turn's attempts")));
    return records.attempts
      .filter((attempt) => attempt.runId === runId)
      .map((attempt) => attempt.id);
  });

  /** What the provider turns of these attempts reported, if any did. */
  const usageOf = (threadId: ThreadId, attemptIds: ReadonlyArray<RunAttemptId>) =>
    threads
      .getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: attemptIds,
      })
      .pipe(
        Effect.map((records) => agentUsageOf(records.providerTurns)),
        Effect.mapError(failed("Could not read the turn's usage")),
      );

  const branchOf = (branch: string | null): AgentReport => (branch === null ? {} : { branch });

  // `Required`, here and below: tests may leave out optional methods, the server may not.
  const agents: Required<WorkflowAgents["Service"]> = {
    start: Effect.fn("WorkflowAgentThreads.start")(function* (input) {
      const forLink = <A, E, R>(dispatch: Effect.Effect<A, E, R>) =>
        input.link === undefined
          ? dispatch
          : Effect.provideService(dispatch, DispatchCaller, input.link.caller);
      const id = yield* idOf(input.key);
      const environment = elsewhere(input.environment);
      if (environment !== undefined) return yield* linked.start(input, environment, id, here);
      const commandId = CommandId.make(id);
      const messageId = MessageId.make(id);
      const outputSchema =
        input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema };
      const originalTask =
        input.originalTask === undefined ? {} : { originalTask: input.originalTask };

      if (input.thread !== undefined) {
        if (input.launch !== undefined) return yield* launchOnContinue;
        const threadId = ThreadId.make(input.thread);
        const shell = yield* threads
          .getThreadShell(threadId)
          .pipe(Effect.mapError(failed("Could not read the thread to continue")));
        if (shell === null || shell.deletedAt !== null) {
          return yield* new WorkflowAgentError({
            reason: `Thread ${input.thread} no longer exists, so it cannot be continued.`,
          });
        }
        const sent = yield* threads
          .sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            text: input.prompt,
            ...originalTask,
            attachments: [],
            mode: "queue",
            ...outputSchema,
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(forLink, Effect.mapError(failed("Could not send to the thread")));
        yield* showIssue(input.issue, threadId);
        return { threadId, turnId: sent.run.id };
      }

      if (input.project === undefined) {
        return yield* new WorkflowAgentError({
          reason: "An agent step needs a `project` to start in, or a `thread` to continue.",
        });
      }
      const projectId = yield* projectIdOf(input.project);
      const defaults = yield* projectDefaults(projectId);
      const modelSelection: ModelSelection | undefined =
        input.model === undefined
          ? (resolveNewThreadModelSelection({
              defaultSelection: defaults.defaultModelSelection,
              fallbackSelection: defaults.fallbackModelSelection,
              providers: yield* providers.getProviders,
              settings: defaults,
              projectId,
              now: DateTime.toEpochMillis(yield* DateTime.now),
            }).selection ?? undefined)
          : {
              instanceId: ProviderInstanceId.make(input.model.instanceId),
              model: input.model.model,
              ...(input.model.options === undefined ? {} : { options: input.model.options }),
            };
      if (modelSelection === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Project ${input.project} has no default model. Give the agent step a \`model\`.`,
        });
      }
      const launched = yield* launches
        .launch({
          commandId,
          threadId: ThreadId.make(id),
          projectId,
          title: input.title,
          titleRenamed: true,
          modelSelection,
          runtimeMode: input.launch?.runtimeMode ?? defaults.defaultRuntimeMode,
          interactionMode: input.launch?.interactionMode ?? "default",
          workspaceStrategy: input.launch?.workspace ?? { type: "root" },
          initialMessage: {
            messageId,
            text: input.prompt,
            ...originalTask,
            attachments: [],
            ...outputSchema,
          },
          createdBy: "system",
          creationSource: "server",
          workflowRun: { environmentId: here, ...input.origin },
          ...(input.link === undefined ? {} : { linkOrigin: input.link.origin }),
        })
        .pipe(forLink, Effect.mapError(failed("Could not start the thread")));
      const run = launched.projection.runs.find(
        (candidate) => candidate.userMessageId === messageId,
      );
      if (run === undefined) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${launched.threadId} started without a turn for its first message.`,
        });
      }
      yield* showIssue(input.issue, launched.threadId);
      return { threadId: launched.threadId, turnId: run.id };
    }),
    result: Effect.fn("WorkflowAgentThreads.result")(function* (turn, options) {
      const environment = elsewhere(turn.environment);
      if (environment !== undefined) return yield* linked.result(turn, environment, options);
      const threadId = ThreadId.make(turn.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) {
        return yield* new WorkflowAgentError({
          reason: `Thread ${turn.threadId} no longer exists.`,
        });
      }
      // The newest turn already seen to end without the result, so quiet is not restarted by it.
      let quietSince = -1;
      while (true) {
        const waited = yield* threads
          .waitForThread({
            projectId: shell.projectId,
            threadId,
            runId: turn.turnId as RunId,
            timeoutMs: Duration.toMillis(WAIT_SLICE),
          })
          .pipe(Effect.mapError(failed("Could not wait for the turn")));
        let run = waited.run;
        if (waited.timedOut || run === null) continue;
        // The agent may have ended its turn to wait for something that will wake it.
        const quiet = options?.quiet;
        const owes = (candidate: NonNullable<typeof waited.run>) =>
          candidate.status === "completed" &&
          candidate.outputSchema !== undefined &&
          candidate.output === undefined;
        while (owes(run)) {
          if (quiet === undefined) break;
          const owed: ThreadManagement.ThreadManagementWaitResult = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              runId: run.id,
              untilOutput: true,
              timeoutMs: Duration.toMillis(quiet),
            })
            .pipe(Effect.mapError(failed("Could not wait for the turn's result")));
          if (owed.run === null) break;
          run = owed.run;
          if (!owed.timedOut) continue;
          // Quiet is counted from the thread's last turn, so one under way is waited out first.
          const latest = yield* threads
            .waitForThread({
              projectId: shell.projectId,
              threadId,
              timeoutMs: Duration.toMillis(WAIT_SLICE),
            })
            .pipe(Effect.mapError(failed("Could not wait for the thread")));
          if (latest.run === null || latest.run.id === run.id) break;
          if (!latest.timedOut && latest.run.ordinal <= quietSince) break;
          quietSince = latest.timedOut ? quietSince : latest.run.ordinal;
        }
        yield* noteLinked(threadId, turn.startedAt);
        const attempts = yield* attemptsOf(threadId, run.id);
        // A projection older than its attempt rows still names the attempt the run is on.
        const attemptIds =
          attempts.length > 0
            ? attempts
            : run.activeAttemptId === null
              ? []
              : [run.activeAttemptId];
        if (run.status !== "completed") {
          // Interrupted or cancelled is someone stopping it; the rest is the turn dying.
          const ending = run.status === "failed" ? ("failed" as const) : ("stopped" as const);
          const usage = yield* usageOf(threadId, attemptIds);
          // The shell read before the wait predates the failure, so re-read what it says of it.
          const failure =
            ending === "failed"
              ? yield* threads.getThreadShell(threadId).pipe(
                  Effect.map((current) =>
                    current !== null &&
                    current.latestRunId !== null &&
                    String(current.latestRunId) === run.id
                      ? current
                      : null,
                  ),
                  Effect.orElseSucceed(() => null),
                )
              : null;
          const failureClass = failure?.lastErrorClass ?? null;
          return {
            ending,
            detail: failure?.lastError?.trim().slice(0, 500) || run.status,
            reply: "",
            ...(failureClass === null ? {} : { failureClass }),
            ...branchOf(shell.branch),
            ...(usage === undefined ? {} : { usage }),
          };
        }
        const records = yield* threads
          .getThreadRecords(threadId, ["messages", "turnItems", "providerTurns"], {
            messageRoles: ["assistant"],
            messageRunIds: [run.id],
            turnItemRunId: run.id,
            turnItemTypes: SUBAGENT_RESULT_TURN_ITEM_TYPES,
            providerTurnAttemptIds: attemptIds,
          })
          .pipe(Effect.mapError(failed("Could not read the turn's reply")));
        const usage = agentUsageOf(records.providerTurns);
        return {
          ending: "completed" as const,
          detail: "",
          reply: subagentResultForRun(records, run).text,
          ...(run.output === undefined ? {} : { output: run.output.value }),
          ...branchOf(shell.branch),
          ...(usage === undefined ? {} : { usage }),
        };
      }
    }),
    report: Effect.fn("WorkflowAgentThreads.report")(function* (target) {
      const environment = elsewhere(target.environment);
      // A linked environment's records live there; this server cannot read its usage.
      if (environment !== undefined) return {};
      const threadId = ThreadId.make(target.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) return {};
      const records = yield* threads
        .getThreadRecords(threadId, ["providerTurns"])
        .pipe(Effect.mapError(failed("Could not read the turn's usage")));
      const instant = (value: string | undefined) => {
        const millis = value === undefined ? undefined : Date.parse(value);
        return millis === undefined || Number.isNaN(millis) ? undefined : millis;
      };
      const since = instant(target.since);
      const until = instant(target.until);
      const turns = records.providerTurns.filter((turn) => {
        if (since === undefined && until === undefined) return true;
        if (turn.startedAt === null) return false;
        const started = DateTime.toEpochMillis(turn.startedAt);
        return (
          (since === undefined || started >= since) && (until === undefined || started <= until)
        );
      });
      const usage = agentUsageOf(turns);
      return {
        ...branchOf(shell.branch),
        ...(usage === undefined ? {} : { usage }),
      };
    }),
    interrupt: Effect.fn("WorkflowAgentThreads.interrupt")(function* (target, options) {
      const environment = elsewhere(target.environment);
      if (environment !== undefined)
        return yield* linked.interrupt(target.threadId, environment, target.turnId, options);
      const thread = target.threadId;
      const threadId = ThreadId.make(thread);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(Effect.mapError(failed("Could not read the thread")));
      if (shell === null) return "ended" as const;
      const stopped = yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `workflow:interrupt:${thread}:${target.turnId ?? ""}:${yield* Clock.currentTimeMillis}`,
          ),
          reason: "Its workflow run was cancelled",
          ...(target.turnId === undefined
            ? {}
            : { runId: target.turnId as RunId, followRestart: true }),
        })
        .pipe(Effect.mapError(failed("Could not stop the thread")));
      return stopped.type === "interrupt_requested" ? ("stopped" as const) : ("ended" as const);
    }),
  };
  // Thread launches and sends are user work, not engine bookkeeping, so they are never sampled.
  const unsampled: Required<WorkflowAgents["Service"]> = {
    start: Effect.fnUntraced(function* (input) {
      return yield* withoutRoutineSpans(agents.start(input));
    }),
    result: Effect.fnUntraced(function* (turn, options) {
      return yield* withoutRoutineSpans(agents.result(turn, options));
    }),
    report: Effect.fnUntraced(function* (target) {
      return yield* withoutRoutineSpans(agents.report(target));
    }),
    interrupt: Effect.fnUntraced(function* (target, options) {
      return yield* withoutRoutineSpans(agents.interrupt(target, options));
    }),
  };
  return unsampled;
});

export const layer = Layer.effect(WorkflowAgents, make);
