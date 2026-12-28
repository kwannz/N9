import {
  OrchestrationV2ProviderFailureClass,
  type ModelSelection,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@n9tools/contracts";
import { isWindowsDrivePath } from "@n9tools/shared/path";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { DispatchCallerValue } from "../orchestration-v2/DispatchCaller.ts";
import type { IssueAddress } from "./WorkflowForge.ts";

export class WorkflowAgentError extends Schema.TaggedError<WorkflowAgentError>()(
  "WorkflowAgentError",
  { reason: Schema.String, final: Schema.optional(Schema.Boolean) },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Starts the id of every message an agent step sends, which tells its turns from a person's. */
export const AGENT_TURN_ID_PREFIX = "workflow:";

export interface AgentModel {
  readonly instanceId: string;
  readonly model: string;
  /** The model's own options, such as reasoning effort, as `{ id, value }` pairs. */
  readonly options?: ModelSelection["options"];
}

/** How a new thread starts, as `n9_thread_launch` takes it. Unset fields follow the project. */
export interface AgentLaunch {
  /** Where its files are: the project's checkout by default, or a worktree of its own. */
  readonly workspace?: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
}

export const AgentTurn = Schema.Struct({
  threadId: Schema.String,
  turnId: Schema.String,
  /** The linked environment the thread is in. Absent for this one. */
  environment: Schema.optional(Schema.String),
  /** When the step's first turn started, which its time limit counts from. */
  startedAt: Schema.optional(Schema.Number),
  /** Why no turn was started, for a step that takes that as an answer. The ids are then empty. */
  failed: Schema.optional(Schema.String),
});
export type AgentTurn = typeof AgentTurn.Type;

/** What a step's provider turns reported. Absent counts were not reported; they are never 0. */
export const AgentUsage = Schema.Struct({
  /** Provider turns that reported a usage record for the step. */
  turns: Schema.Number,
  inputTokens: Schema.optional(Schema.Number),
  cachedInputTokens: Schema.optional(Schema.Number),
  cacheCreationTokens: Schema.optional(Schema.Number),
  outputTokens: Schema.optional(Schema.Number),
  reasoningTokens: Schema.optional(Schema.Number),
});
export type AgentUsage = typeof AgentUsage.Type;

/** What an agent step knows besides what its agent said: where it worked and what it cost. */
export const AgentReport = Schema.Struct({
  /** The branch of the thread's checkout; absent for a linked environment or no branch. */
  branch: Schema.optional(Schema.String),
  /** Absent when no provider turn recorded usage. */
  usage: Schema.optional(AgentUsage),
});
export type AgentReport = typeof AgentReport.Type;

/** A provider turn as the usage reading sees it, so tests need no whole projection row. */
interface AgentUsageTurn {
  readonly turnTokenUsage?:
    | {
        readonly usageStatus: "complete" | "partial" | "unavailable";
        readonly inputTokens?: number | undefined;
        readonly cachedInputTokens?: number | undefined;
        readonly cacheCreationTokens?: number | undefined;
        readonly outputTokens?: number | undefined;
        readonly reasoningTokens?: number | undefined;
        readonly localCommand?: boolean | undefined;
      }
    | undefined;
  readonly tokenUsage?:
    | {
        readonly usedTokens?: number | undefined;
        readonly inputTokens?: number | undefined;
        readonly cachedInputTokens?: number | undefined;
        readonly outputTokens?: number | undefined;
        readonly reasoningOutputTokens?: number | undefined;
        readonly updatedAt?: string | undefined;
      }
    | undefined;
}

const usageFields = [
  "inputTokens",
  "cachedInputTokens",
  "cacheCreationTokens",
  "outputTokens",
  "reasoningTokens",
] as const;

/**
 * The usage `turns` reported, summed: a field absent from every report stays absent, so a turn
 * that did not say is not counted as zero. Turns with only the older `tokenUsage` are read too,
 * and a local command's counters are left out because they are not model work.
 */
export const agentUsageOf = (turns: ReadonlyArray<AgentUsageTurn>): AgentUsage | undefined => {
  const read = (turn: AgentUsageTurn): Partial<Record<(typeof usageFields)[number], number>> => {
    const usage = turn.turnTokenUsage;
    if (usage !== undefined) {
      if (usage.localCommand === true) return {};
      return {
        ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
        ...(usage.cachedInputTokens === undefined
          ? {}
          : { cachedInputTokens: usage.cachedInputTokens }),
        ...(usage.cacheCreationTokens === undefined
          ? {}
          : { cacheCreationTokens: usage.cacheCreationTokens }),
        ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
        ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
      };
    }
    const older = turn.tokenUsage;
    if (older === undefined) return {};
    return {
      ...(older.inputTokens === undefined ? {} : { inputTokens: older.inputTokens }),
      ...(older.cachedInputTokens === undefined
        ? {}
        : { cachedInputTokens: older.cachedInputTokens }),
      ...(older.outputTokens === undefined ? {} : { outputTokens: older.outputTokens }),
      ...(older.reasoningOutputTokens === undefined
        ? {}
        : { reasoningTokens: older.reasoningOutputTokens }),
    };
  };
  const counted = turns.flatMap((turn) => {
    if (turn.turnTokenUsage?.localCommand === true) return [];
    const fields = read(turn);
    return Object.keys(fields).length > 0 ||
      turn.turnTokenUsage !== undefined ||
      turn.tokenUsage !== undefined
      ? [fields]
      : [];
  });
  if (counted.length === 0) return undefined;
  const summed: Record<string, number> = {};
  for (const field of usageFields) {
    let total: number | undefined;
    for (const fields of counted) {
      const value = fields[field];
      if (value !== undefined) total = (total ?? 0) + value;
    }
    if (total !== undefined) summed[field] = total;
  }
  return { turns: counted.length, ...summed } as AgentUsage;
};

export const AgentResult = Schema.Struct({
  /**
   * How the turn ended. `stopped` is someone ending it on purpose, which is not a reason to try
   * again; `failed` is the turn dying underneath the agent.
   */
  ending: Schema.Literals(["completed", "failed", "stopped"]),
  detail: Schema.String,
  reply: Schema.String,
  /** What the agent submitted against the output schema, when it did. */
  output: Schema.optional(Schema.Json),
  /**
   * Why a `failed` turn died when the provider classified it. A terminal API failure (anything
   * but usage_limit) is a null outcome for the script, not an error (3.7 `agent()` row).
   */
  failureClass: Schema.optional(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
  ...AgentReport.fields,
});
export type AgentResult = typeof AgentResult.Type;

/** What a continued thread says to options that only shape a new one. */
export const launchOnContinue = new WorkflowAgentError({
  reason:
    "`workspace`, `runtimeMode` and `interactionMode` shape a new thread. A continued `thread` keeps how it started.",
});

/** A project named by its folder instead of its id. */
export const isProjectPath = (project: string) =>
  project.startsWith("/") || isWindowsDrivePath(project);

export interface AgentLink {
  readonly origin: OrchestrationV2LinkOrigin;
  readonly caller: DispatchCallerValue;
}

/** Where agent steps run. The server implements it with threads; tests stand in for it. */
export class WorkflowAgents extends Context.Service<
  WorkflowAgents,
  {
    /** Start a turn. The same `key` is the same turn, however often it is asked for. */
    readonly start: (input: {
      readonly key: string;
      /** The run and step this turn is for, which a new thread is marked with. */
      readonly origin: { readonly runId: string; readonly workflow: string; readonly step: string };
      readonly title: string;
      readonly prompt: string;
      /** What the person asked, when `prompt` was built around it: the thread shows it instead. */
      readonly originalTask?: string | undefined;
      readonly outputSchema: Readonly<Record<string, Schema.Json>> | undefined;
      readonly model: AgentModel | undefined;
      /** The project a new thread is made in: its id, or its folder. Not needed to continue `thread`. */
      readonly project: string | undefined;
      /** The linked environment to run in. Absent for this one. */
      readonly environment: string | undefined;
      /** Continue this thread instead of starting one. */
      readonly thread: string | undefined;
      /** An issue the thread is about, which it is linked to. */
      readonly issue?: IssueAddress | undefined;
      /** How a new thread starts. Refused with `thread`, which keeps how it started. */
      readonly launch?: AgentLaunch | undefined;
      /** The linked environment this turn works for. Nothing starts for one that was revoked. */
      readonly link?: AgentLink | undefined;
    }) => Effect.Effect<AgentTurn, WorkflowAgentError>;
    /**
     * Wait for the turn to end and return what it produced. With `quiet`, a turn that ended
     * without the output it owes is waited past: its agent may be waiting to be woken, and
     * submits from a later turn. Only once the thread has done nothing for `quiet` is the turn
     * returned without output.
     */
    readonly result: (
      turn: AgentTurn,
      options?: { readonly quiet?: Duration.Duration | undefined },
    ) => Effect.Effect<AgentResult, WorkflowAgentError>;
    /**
     * What the thread of a finished agent step worked on and spent: its branch, and the usage of
     * its provider turns since `since` (an ISO time, usually the step's start). Optional: a stand-in
     * for the service in tests may only know the three operations above.
     */
    readonly report?: (thread: {
      readonly threadId: string;
      readonly environment?: string | undefined;
      /** ISO times that bound the step's turns: its start, and its end. */
      readonly since?: string | undefined;
      readonly until?: string | undefined;
    }) => Effect.Effect<AgentReport, WorkflowAgentError>;
    /**
     * Stop whatever the thread is doing, when its run is cancelled. `ended` when there was nothing
     * to stop: the turn had already ended.
     */
    readonly interrupt: (
      thread: {
        readonly threadId: string;
        readonly environment?: string | undefined;
        /** The step's own turn. With it, a turn of someone else's on the same thread is left alone. */
        readonly turnId?: string | undefined;
      },
      options?: { readonly once?: boolean },
    ) => Effect.Effect<"stopped" | "ended", WorkflowAgentError>;
  }
>()("n9/workflows/WorkflowAgents") {}
