// 职责：回合结束验收门禁服务。每回合结束后运行项目里启用的回合结束脚本，失败时把截断输出作为续跑消息投递，最多 3 次。
// 边界：只由 ThreadSettlementService.start 启动；脚本执行复用 ProjectSetupScriptRunner 的终端通道，输出只走 CommandOutputHub。
// 核心不变量：被用户中止的回合不触发；低于 Full access 不直接执行；每次失败最多一条续跑消息且总续跑数不超过 3；
// 执行命令必须与项目中已保存动作的名称和命令摘要一致；门禁运行期间 turn-item.updated 事件数不随输出行数增长。

import {
  CommandId,
  EventId,
  isRuntimeModeAbove,
  linkOriginIsFenced,
  MessageId,
  RunId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ProjectId,
  type ProjectScript,
  type RuntimeMode,
  type ServerSettings,
  type N9ProjectFile,
  type ThreadId,
  PROJECT_FILE_NAME,
} from "@n9tools/contracts";
import * as KeyedLock from "@n9tools/shared/KeyedLock";
import { resolveProjectScripts } from "@n9tools/shared/projectScripts";
import { parseN9ProjectFile } from "@n9tools/shared/n9ProjectFile";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  GATE_CONTINUATION_MESSAGE_PREFIX,
  GATE_MAX_CONTINUATIONS,
  GATE_OUTPUT_MAX_BYTES,
  gateAttemptTitle,
  gateContinuationMessage,
  gateExhaustedNotice,
  gateFailedTitle,
  gatePassedTitle,
  gateSkipText,
  gateSkippedTitle,
  gateUnavailableText,
} from "./turnEndGateText.ts";

/** Keep enough output to find the failing line; the message itself is truncated to 4096 bytes. */
const GATE_OUTPUT_BUFFER_CHARS = 64 * 1_024;
const GATE_SCRIPT_TIMEOUT = "10 minutes";
const utf8 = new TextEncoder();

/**
 * Only a finished turn runs the gate. Interrupted, cancelled and rolled-back turns are user
 * stops; a failed run (usage limit, provider error) is not a turn the agent chose to end, and
 * its automatic recovery must not race a gate continuation.
 */
const isCompletedTurn = (status: OrchestrationV2Run["status"]): status is "completed" =>
  status === "completed";

const isGateContinuationRun = (run: OrchestrationV2Run): boolean =>
  String(run.userMessageId).startsWith(`${GATE_CONTINUATION_MESSAGE_PREFIX}:`);

/** The failure number that produced this continuation message, when a restart lost the in-memory count. */
function gateContinuationAttempt(messageId: string): number | null {
  const parts = messageId.split(":");
  if (parts[0] !== GATE_CONTINUATION_MESSAGE_PREFIX) return null;
  const attempt = Number(parts.at(-1));
  return Number.isInteger(attempt) && attempt > 0 ? attempt : null;
}

export const gateContinuationMessageId = (threadId: ThreadId, runId: string, attempt: number) =>
  MessageId.make(`${GATE_CONTINUATION_MESSAGE_PREFIX}:${threadId}:${runId}:${attempt}`);

export interface GateProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly scripts: ReadonlyArray<ProjectScript>;
}

export interface GateScriptSelectionMatched {
  readonly status: "matched";
  readonly script: ProjectScript;
}
export type GateScriptSelection =
  | { readonly status: "none" }
  | { readonly status: "unmatched"; readonly name: string }
  | GateScriptSelectionMatched;

/**
 * The trigger lives in `n9.json`; the command that runs is the action saved in the project, and
 * only when both digests are equal. An edited repository file can select an action but never
 * rewrite the command the server executes (invariant I3).
 */
export const selectTurnEndGateScript = Effect.fn("selectTurnEndGateScript")(
  (input: {
    readonly file: N9ProjectFile | null;
    readonly scripts: ReadonlyArray<ProjectScript>;
    readonly digestCommand: (command: string) => Effect.Effect<string | null>;
  }): Effect.Effect<GateScriptSelection> =>
    Effect.gen(function* () {
      const declared = input.file?.scripts?.find((script) => script.runOnTurnEnd === true);
      if (declared === undefined) return { status: "none" } as const;
      const saved = input.scripts.find((script) => script.name === declared.name);
      if (saved === undefined) return { status: "unmatched", name: declared.name } as const;
      const [declaredDigest, savedDigest] = yield* Effect.all([
        input.digestCommand(declared.command),
        input.digestCommand(saved.command),
      ]);
      return declaredDigest !== null && declaredDigest === savedDigest
        ? ({ status: "matched", script: saved } as const)
        : ({ status: "unmatched", name: declared.name } as const);
    }),
);

export type GateAccess =
  | { readonly status: "run" }
  | { readonly status: "skip"; readonly reason: "below-full-access" | "linked-access" };

/** A Full access thread may run its project's gate; everything else only shows a status row. */
export function gateAccess(
  thread: Pick<OrchestrationV2AppThread, "runtimeMode" | "interactionMode" | "linkOrigin">,
  maxRuntimeMode?: RuntimeMode,
): GateAccess {
  if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
    return { status: "skip", reason: "linked-access" };
  }
  // The administrator's ceiling outranks the mode the thread records, as it does for setup scripts.
  return thread.runtimeMode === "full-access" &&
    thread.interactionMode === "default" &&
    !isRuntimeModeAbove(thread.runtimeMode, maxRuntimeMode)
    ? { status: "run" }
    : { status: "skip", reason: "below-full-access" };
}

/** Truncate to at most `maxBytes` UTF-8 bytes from the end, never splitting a code point. */
export function truncateGateOutput(
  text: string,
  maxBytes = GATE_OUTPUT_MAX_BYTES,
): { readonly text: string; readonly truncated: boolean } {
  if (utf8.encode(text).byteLength <= maxBytes) return { text, truncated: false };
  const codePoints = Array.from(text);
  let bytes = 0;
  let index = codePoints.length;
  while (index > 0) {
    const size = utf8.encode(codePoints[index - 1]!).byteLength;
    if (bytes + size > maxBytes) break;
    bytes += size;
    index -= 1;
  }
  return { text: codePoints.slice(index).join(""), truncated: true };
}

export type GateScriptRunOutcome =
  | { readonly status: "skipped"; readonly reason: "no-script" | "command-not-written" | "link" }
  | { readonly status: "ran"; readonly exitCode: number | null; readonly timedOut: boolean };

export interface GateScriptRunInput {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly cwd: string;
  readonly scripts: ReadonlyArray<ProjectScript>;
  readonly scriptName: string;
  readonly onOutputLine: (line: string) => Effect.Effect<void>;
}

export interface GateOutputTarget {
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
}

export interface GateContinuationCommand {
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly text: string;
}

/** Everything the decision needs, separated from the services so the policy is unit-testable. */
export interface TurnEndGateDeps {
  readonly findThread: (threadId: ThreadId) => Effect.Effect<OrchestrationV2AppThread | null>;
  /** The newest run of the thread, which tells a stale gate that the thread moved on. */
  readonly latestRunState: (
    threadId: ThreadId,
  ) => Effect.Effect<{ readonly id: RunId; readonly status: OrchestrationV2Run["status"] } | null>;
  readonly getProject: (projectId: ProjectId) => Effect.Effect<GateProject | undefined>;
  readonly getSettings: Effect.Effect<ServerSettings | null>;
  /** The administrator's runtime-mode ceiling, read from the settings service, not the snapshot. */
  readonly maxRuntimeMode: RuntimeMode | undefined;
  readonly readProjectFile: (workspaceRoot: string) => Effect.Effect<N9ProjectFile | null>;
  /** Null when the server cannot hash; the gate then refuses rather than comparing two failures. */
  readonly digestCommand: (command: string) => Effect.Effect<string | null>;
  readonly runGateScript: (input: GateScriptRunInput) => Effect.Effect<GateScriptRunOutcome>;
  readonly writeEvents: (events: ReadonlyArray<OrchestrationV2DomainEvent>) => Effect.Effect<void>;
  readonly appendOutput: (
    input: GateOutputTarget & { readonly chunk: string },
  ) => Effect.Effect<void>;
  readonly finishOutput: (input: GateOutputTarget) => Effect.Effect<void>;
  readonly dispatchContinuation: (command: GateContinuationCommand) => Effect.Effect<void>;
}

export interface TurnEndGateState {
  /** Continuations sent in the current failure episode, per thread. */
  readonly episodes: Map<ThreadId, number>;
  readonly lastEvaluatedRun: Map<ThreadId, string>;
}

export const makeTurnEndGateState = (): TurnEndGateState => ({
  episodes: new Map(),
  lastEvaluatedRun: new Map(),
});

const gateRunningItem = (input: {
  readonly run: OrchestrationV2Run;
  readonly itemId: TurnItemId;
  readonly command: string;
  readonly title: string;
  readonly now: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
  id: input.itemId,
  threadId: input.run.threadId,
  runId: input.run.id,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "running",
  title: input.title,
  startedAt: input.now,
  completedAt: null,
  updatedAt: input.now,
  type: "command_execution",
  input: input.command,
});

const gateSettledItem = (input: {
  readonly run: OrchestrationV2Run;
  readonly itemId: TurnItemId;
  readonly command: string;
  readonly title: string;
  readonly status: "completed" | "failed" | "cancelled";
  readonly output: string;
  readonly exitCode?: number;
  readonly now: DateTime.Utc;
  readonly startedAt: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { type: "command_execution" }> => ({
  id: input.itemId,
  threadId: input.run.threadId,
  runId: input.run.id,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: input.status,
  title: input.title,
  startedAt: input.startedAt,
  completedAt: input.now,
  updatedAt: input.now,
  type: "command_execution",
  input: input.command,
  output: input.output,
  outputIndicatesFailure: input.status === "failed",
  ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
});

const gateNoticeItem = (input: {
  readonly run: OrchestrationV2Run;
  readonly itemId: TurnItemId;
  readonly message: string;
  readonly now: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { type: "system_notice" }> => ({
  id: input.itemId,
  threadId: input.run.threadId,
  runId: input.run.id,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "completed",
  title: null,
  startedAt: input.now,
  completedAt: input.now,
  updatedAt: input.now,
  type: "system_notice",
  message: input.message,
  level: "warning",
});

const gateEvent = (input: {
  readonly run: OrchestrationV2Run;
  readonly thread: Pick<OrchestrationV2AppThread, "providerInstanceId">;
  readonly item: OrchestrationV2TurnItem;
  readonly suffix: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2DomainEvent => ({
  id: EventId.make(`turn-end-gate:${input.run.id}:${input.suffix}`),
  type: "turn-item.updated",
  threadId: input.run.threadId,
  runId: input.run.id,
  providerInstanceId: input.thread.providerInstanceId,
  occurredAt: input.now,
  payload: input.item,
});

/**
 * Runs one turn-end check. Never fails: a broken gate must not fail the thread's event stream.
 * The caller serializes calls per thread.
 */
export const evaluateTurnEnd = Effect.fn("evaluateTurnEnd")(
  (input: {
    readonly run: OrchestrationV2Run;
    readonly deps: TurnEndGateDeps;
    readonly state: TurnEndGateState;
  }): Effect.Effect<void> =>
    Effect.gen(function* () {
      const { run, deps, state } = input;
      if (!isCompletedTurn(run.status)) return;

      const thread = yield* deps.findThread(run.threadId);
      if (thread === null || thread.deletedAt !== null || thread.archivedAt !== null) return;
      if (state.lastEvaluatedRun.get(run.threadId) === String(run.id)) return;
      state.lastEvaluatedRun.set(run.threadId, String(run.id));
      // A newer run started while this event was in flight; its own check owns the outcome.
      const latest = yield* deps.latestRunState(run.threadId);
      if (latest !== null && latest.id !== run.id) return;

      const project = yield* deps.getProject(thread.projectId);
      if (project === undefined) return;
      const settings = yield* deps.getSettings;
      if (settings === null) return;
      const scripts = resolveProjectScripts(settings, { id: project.id, scripts: project.scripts });
      const file = yield* deps.readProjectFile(project.workspaceRoot);
      const selection = yield* selectTurnEndGateScript({
        file,
        scripts,
        digestCommand: deps.digestCommand,
      });

      const continuationRun = isGateContinuationRun(run);
      if (selection.status === "none") {
        if (!continuationRun) state.episodes.delete(run.threadId);
        return;
      }
      if (selection.status === "unmatched") {
        yield* Effect.logWarning("turn-end gate has no matching project action; not running", {
          threadId: run.threadId,
          projectId: project.id,
          scriptName: selection.name,
        });
        if (!continuationRun) state.episodes.delete(run.threadId);
        return;
      }

      // A fresh user turn starts a new failure budget; a continuation keeps the current one.
      if (!continuationRun) state.episodes.delete(run.threadId);
      const previousContinuations = continuationRun
        ? (state.episodes.get(run.threadId) ??
          Math.max(gateContinuationAttempt(String(run.userMessageId)) ?? 1, 1))
        : 0;

      const access = gateAccess(thread, deps.maxRuntimeMode);
      const cwd = thread.worktreePath ?? project.workspaceRoot;
      const script = selection.script;
      const itemId = TurnItemId.make(`turn-item:turn-end-gate:${run.id}`);
      const acceptedAt = yield* DateTime.now;

      if (access.status === "skip") {
        const now = acceptedAt;
        yield* deps.writeEvents([
          gateEvent({
            run,
            thread: thread,
            suffix: "skipped",
            now,
            item: gateSettledItem({
              run,
              itemId,
              command: script.command,
              title: gateSkippedTitle,
              status: "cancelled",
              output: gateSkipText(access.reason),
              now,
              startedAt: now,
            }),
          }),
        ]);
        yield* deps.finishOutput({ threadId: run.threadId, itemId });
        state.episodes.delete(run.threadId);
        return;
      }

      const attempt = Math.min(previousContinuations + 1, GATE_MAX_CONTINUATIONS + 1);
      yield* deps.writeEvents([
        gateEvent({
          run,
          thread: thread,
          suffix: "running",
          now: acceptedAt,
          item: gateRunningItem({
            run,
            itemId,
            command: script.command,
            title: gateAttemptTitle(attempt),
            now: acceptedAt,
          }),
        }),
      ]);

      let collected = "";
      const onOutputLine = (line: string) =>
        Effect.suspend(() => {
          collected += line + "\n";
          if (collected.length > GATE_OUTPUT_BUFFER_CHARS) {
            collected = collected.slice(-GATE_OUTPUT_BUFFER_CHARS);
          }
          return deps.appendOutput({
            threadId: run.threadId,
            itemId,
            chunk: line + "\n",
          });
        });

      const outcome = yield* deps.runGateScript({
        threadId: run.threadId,
        projectId: project.id,
        workspaceRoot: project.workspaceRoot,
        cwd,
        scripts,
        scriptName: script.name,
        onOutputLine,
      });
      const settledAt = yield* DateTime.now;

      if (outcome.status === "skipped") {
        yield* deps.writeEvents([
          gateEvent({
            run,
            thread: thread,
            suffix: "settled",
            now: settledAt,
            item: gateSettledItem({
              run,
              itemId,
              command: script.command,
              title: gateSkippedTitle,
              status: "cancelled",
              output:
                outcome.reason === "link"
                  ? gateSkipText("linked-access")
                  : gateUnavailableText(outcome.reason),
              now: settledAt,
              startedAt: acceptedAt,
            }),
          }),
        ]);
        yield* deps.finishOutput({ threadId: run.threadId, itemId });
        state.episodes.delete(run.threadId);
        return;
      }

      const truncated = truncateGateOutput(collected);
      const passed = !outcome.timedOut && outcome.exitCode === 0;
      yield* deps.writeEvents([
        gateEvent({
          run,
          thread: thread,
          suffix: "settled",
          now: settledAt,
          item: gateSettledItem({
            run,
            itemId,
            command: script.command,
            title: passed ? gatePassedTitle(attempt) : gateFailedTitle(attempt),
            status: passed ? "completed" : "failed",
            output: truncated.text,
            ...(outcome.exitCode === null ? {} : { exitCode: outcome.exitCode }),
            now: settledAt,
            startedAt: acceptedAt,
          }),
        }),
      ]);
      yield* deps.finishOutput({ threadId: run.threadId, itemId });

      if (passed) {
        state.episodes.delete(run.threadId);
        return;
      }

      if (previousContinuations >= GATE_MAX_CONTINUATIONS) {
        // Keep the episode marked: more failures stay "needs a person" until a fresh run resets it.
        state.episodes.set(run.threadId, previousContinuations);
        const noticeAt = yield* DateTime.now;
        yield* deps.writeEvents([
          gateEvent({
            run,
            thread: thread,
            suffix: "notice",
            now: noticeAt,
            item: gateNoticeItem({
              run,
              itemId: TurnItemId.make(`turn-item:turn-end-gate-notice:${run.id}`),
              message: gateExhaustedNotice(script.name),
              now: noticeAt,
            }),
          }),
        ]);
        yield* Effect.logWarning("turn-end gate exhausted its automatic continuations", {
          threadId: run.threadId,
          projectId: project.id,
          scriptName: script.name,
          failures: previousContinuations + 1,
        });
        return;
      }

      // The thread may have moved on while the gate ran; a stale continuation would fight the user.
      const current = yield* deps.findThread(run.threadId);
      const currentLatest = yield* deps.latestRunState(run.threadId);
      if (
        current === null ||
        current.deletedAt !== null ||
        current.archivedAt !== null ||
        (currentLatest !== null && currentLatest.id !== run.id)
      ) {
        state.episodes.delete(run.threadId);
        return;
      }

      const nextContinuations = previousContinuations + 1;
      const messageId = gateContinuationMessageId(run.threadId, String(run.id), nextContinuations);
      yield* deps.dispatchContinuation({
        commandId: CommandId.make(`server:turn-end-gate:${run.threadId}:${run.id}`),
        messageId,
        threadId: run.threadId,
        text: gateContinuationMessage({
          scriptName: script.name,
          exitCode: outcome.exitCode,
          timedOut: outcome.timedOut,
          output: truncated.text,
        }),
      });
      state.episodes.set(run.threadId, nextContinuations);
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("turn-end gate evaluation failed", { cause })),
    ),
);

/**
 * The live services the worker needs. `ThreadSettlementService` yields them in its own scope so
 * the worker starts from its existing `start` effect and no server assembly file has to change.
 */
export interface TurnEndGateServices {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly projects: ProjectStore.ProjectStoreV2["Service"];
  readonly settings: ServerSettingsService.ServerSettingsService["Service"];
  /** The service's managed-policy ceiling; absent when unmanaged. */
  readonly maxRuntimeMode: RuntimeMode | undefined;
  readonly runner: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly commandOutput: CommandOutputHub.CommandOutputHub["Service"];
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly digestCommand: (command: string) => Effect.Effect<string | null>;
  readonly terminals: TerminalManager.TerminalManager["Service"];
}

/** Wires the policy to the live services and subscribes to run ends. */
export const startTurnEndGates = Effect.fn("startTurnEndGates")(
  (services: TurnEndGateServices): Effect.Effect<void, never, Scope.Scope> =>
    Effect.gen(function* () {
      const {
        orchestrator,
        projections,
        projects,
        settings,
        maxRuntimeMode,
        runner,
        eventSink,
        commandOutput,
        fileSystem,
        path,
        digestCommand,
        terminals,
      } = services;
      const perThread = yield* KeyedLock.makeRunner<ThreadId>();
      // Like settle scripts: a gate may run project-wide commands, so one at a time across the server.
      const gateSlot = yield* Semaphore.make(1);
      const state = makeTurnEndGateState();

      const deps: TurnEndGateDeps = {
        findThread: (threadId) =>
          projections.findThread(threadId).pipe(Effect.orElseSucceed(() => null)),
        latestRunState: (threadId) =>
          projections.getThreadRecords(threadId, ["runs"]).pipe(
            Effect.map((records) => {
              const latest = records.runs.toSorted(
                (left, right) => right.ordinal - left.ordinal,
              )[0];
              return latest === undefined ? null : { id: latest.id, status: latest.status };
            }),
            Effect.orElseSucceed(() => null),
          ),
        getProject: (projectId) =>
          projects.getShell(projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.map((project) =>
              project === undefined
                ? undefined
                : {
                    id: project.id,
                    workspaceRoot: project.workspaceRoot,
                    scripts: project.scripts,
                  },
            ),
            Effect.orElseSucceed(() => undefined),
          ),
        getSettings: settings.getSettings.pipe(Effect.orElseSucceed(() => null)),
        maxRuntimeMode,
        readProjectFile: (workspaceRoot) =>
          fileSystem.readFileString(path.join(workspaceRoot, PROJECT_FILE_NAME)).pipe(
            Effect.orElseSucceed(() => null),
            Effect.map((contents) => (contents === null ? null : parseN9ProjectFile(contents))),
          ),
        digestCommand,
        runGateScript: (input) =>
          gateSlot.withPermit(
            Effect.gen(function* () {
              const started = yield* runner
                .runForThread({
                  threadId: input.threadId,
                  projectId: input.projectId,
                  worktreePath: input.cwd,
                  trigger: "turn-end",
                  gateScriptName: input.scriptName,
                  observeCompletion: { onOutputLine: input.onOutputLine },
                  project: {
                    id: input.projectId,
                    workspaceRoot: input.workspaceRoot,
                    scripts: input.scripts,
                  },
                })
                .pipe(Effect.orElseSucceed(() => null));
              if (started === null || started.status !== "started") {
                return {
                  status: "skipped",
                  reason: started?.status === "skipped-for-link" ? "link" : "no-script",
                } as const;
              }
              const written = yield* started.commandWritten ?? Effect.succeed(true);
              if (!written || started.completion === undefined) {
                return { status: "skipped", reason: "command-not-written" } as const;
              }
              const completion = yield* started.completion.pipe(
                Effect.timeoutOption(GATE_SCRIPT_TIMEOUT),
                Effect.orElseSucceed(() => Option.none()),
              );
              if (Option.isNone(completion)) {
                yield* terminals
                  .close({ threadId: input.threadId, terminalId: started.terminalId })
                  .pipe(Effect.ignore);
                return { status: "ran", exitCode: null, timedOut: true } as const;
              }
              return {
                status: "ran",
                exitCode: completion.value.exitCode,
                timedOut: false,
              } as const;
            }).pipe(
              Effect.orElseSucceed(() => ({ status: "skipped", reason: "no-script" }) as const),
            ),
          ),
        writeEvents: (events) =>
          eventSink.write({ events }).pipe(
            Effect.asVoid,
            Effect.orElseSucceed(() => undefined),
          ),
        appendOutput: (target) =>
          commandOutput.append(target).pipe(Effect.orElseSucceed(() => undefined)),
        finishOutput: (target) =>
          commandOutput.finish(target).pipe(Effect.orElseSucceed(() => undefined)),
        dispatchContinuation: (command) =>
          orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: command.commandId,
              threadId: command.threadId,
              messageId: command.messageId,
              text: command.text,
              attachments: [],
              createdBy: "agent",
              creationSource: "server",
              dispatchMode: { type: "queue_after_active" },
            })
            .pipe(
              Effect.asVoid,
              Effect.catchCause((cause) =>
                Effect.logWarning("turn-end gate continuation was not dispatched", { cause }),
              ),
            ),
      };

      yield* forkParked(
        Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "run.updated" && isCompletedTurn(event.payload.status)
            ? perThread.run(event.threadId, evaluateTurnEnd({ run: event.payload, deps, state }))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("turn-end gate event stream failed", { cause }),
          ),
        ),
      );
    }),
);
