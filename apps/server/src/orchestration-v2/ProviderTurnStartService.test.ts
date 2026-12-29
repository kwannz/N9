// 职责：P77 发起许可、续跑链、P53 Ultracode 降级提示的服务级测试。
// 边界：真实调用 ProviderTurnStartServiceV2.start，只把周边服务换成内存替身，不改被测逻辑。
// 核心不变量：只有人亲手输入的消息能置位许可；准入未通过的 n9 线程拿不到许可提醒；
//             降级提示只出现在人发起的 Ultracode 回合。

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
// oxlint-disable n9code/no-mock-soup-in-tests -- start 需要一整份播种的投影与事件写入；逐服务替身是唯一能直接断言传给 startRootRun 的 workflowAppContext 的零网络方式。
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  ContextHandoffId,
  GuestMessageId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type Project,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@n9tools/contracts";
import * as IdAllocator from "@n9tools/provider-core/server/IdAllocator";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as fc from "fast-check";
import { describe, expect } from "vite-plus/test";

import { ULTRACODE_WORKFLOWS_OFF_NOTICE } from "../workflows/process/ultracode.ts";
import * as ServerConfig from "../config.ts";
import {
  DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY,
  ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY,
} from "../dynamicWorkflows/permissionReminder.ts";
import type { PreparedBackgroundCompaction } from "./BackgroundCompaction.ts";
import * as BackgroundCompactionService from "./BackgroundCompactionService.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunExecutionService from "./RunExecutionService.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withGitCheckoutLease,
  withTerminalLease,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import { ThreadWorktreeRestore } from "../workspace/restoreMissingWorktree.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import { parseUntrustedFolderNotice } from "@n9tools/shared/untrustedFolder";

const now = DateTime.makeUnsafe("2026-09-01T00:00:00.000Z");
const threadId = ThreadId.make("thread:turn-start");
const runId = RunId.make("run:turn-start");
const attemptId = RunAttemptId.make("attempt:turn-start");
const rootNodeId = NodeId.make("node:turn-start");
const providerThreadId = ProviderThreadId.make("provider-thread:turn-start");
const providerSessionId = ProviderSessionId.make("provider-session:turn-start");
const projectId = ProjectId.make("project:turn-start");
const scopeId = CheckpointScopeId.make("checkpoint-scope:turn-start");
const codexInstanceId = ProviderInstanceId.make("codex");
const opencodeInstanceId = ProviderInstanceId.make("opencode");

type OptionSelections = NonNullable<ModelSelection["options"]>;

const driverFor = (instanceId: ProviderInstanceId): ProviderDriverKind =>
  instanceId === opencodeInstanceId
    ? ProviderDriverKind.make("opencode")
    : ProviderDriverKind.make("codex");

const modelSelection = (
  instanceId: ProviderInstanceId,
  options: OptionSelections | undefined,
): ModelSelection => ({
  instanceId,
  model: instanceId === opencodeInstanceId ? "default" : "gpt-5.4",
  ...(options === undefined ? {} : { options }),
});

const thread = (
  instanceId: ProviderInstanceId,
  options: OptionSelections | undefined,
): OrchestrationV2AppThread => ({
  id: threadId,
  projectId,
  title: "Turn start",
  providerInstanceId: instanceId,
  modelSelection: modelSelection(instanceId, options),
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: providerThreadId,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const providerThread = (
  instanceId: ProviderInstanceId,
  nativeThreadId: string | null,
): OrchestrationV2ProviderThread => ({
  id: providerThreadId,
  driver: driverFor(instanceId),
  providerInstanceId: instanceId,
  providerSessionId: providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef:
    nativeThreadId === null
      ? null
      : {
          driver: ProviderDriverKind.make("codex"),
          nativeId: nativeThreadId,
          strength: "strong" as const,
        },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 1,
  handoffIds: [],
  forkedFrom: null,
  pendingBackgroundTasks: [],
  contextUsage: null,
  nativeMetadata: null,
  goal: null,
  createdAt: now,
  updatedAt: now,
});

const providerSession: OrchestrationV2ProviderSession = {
  id: providerSessionId,
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: codexInstanceId,
  status: "ready",
  cwd: "/tmp/turn-start",
  model: "gpt-5.4",
  capabilities: CodexProviderCapabilitiesV2,
  extensionStatuses: [],
  createdAt: now,
  updatedAt: now,
  lastError: null,
};

const message = (input: {
  readonly id: string;
  readonly runId: RunId | null;
  readonly text: string;
  readonly source?: TurnItemSource | undefined;
  readonly context?: OrchestrationV2ConversationMessage["context"];
}): OrchestrationV2ConversationMessage => {
  const base = {
    id: MessageId.make(input.id),
    threadId,
    runId: input.runId,
    nodeId: null,
    role: "user" as const,
    text: input.text,
    attachments: [],
    ...(input.context === undefined ? {} : { context: input.context }),
    streaming: false,
    createdAt: now,
    updatedAt: now,
    createdBy: "user" as const,
    creationSource: "web" as const,
  };
  switch (input.source ?? "human") {
    case "guest":
      return { ...base, context: sourceGuestContext(input.text) };
    case "agent":
      return { ...base, createdBy: "agent", creationSource: "mcp" };
    case "agent_thread":
      return { ...base, createdBy: "agent", senderThreadId: ThreadId.make("thread:agent") };
    case "scheduled":
      return { ...base, scheduledTaskId: ScheduledTaskId.make("task:1") };
    case "wake":
      return { ...base, idleCompaction: "onReturn" };
    case "server":
      return { ...base, createdBy: "agent", creationSource: "server" };
    case "human":
      return base;
  }
};

const userTurnItem = (input: {
  readonly messageId: string;
  readonly runId: string;
  readonly text: string;
  readonly inputIntent: "turn_start" | "queued_turn" | "steer" | "promoted_queued_to_steer";
  readonly source?: TurnItemSource | undefined;
  readonly ordinal?: number | undefined;
}): OrchestrationV2TurnItem => {
  const base = {
    type: "user_message" as const,
    id: TurnItemId.make(`turn-item:${input.messageId}`),
    threadId,
    runId: RunId.make(input.runId),
    messageId: MessageId.make(input.messageId),
    createdBy: "user" as const,
    creationSource: "web" as const,
    workflowScript: false,
    freshContext: false,
    inputIntent: input.inputIntent,
    text: input.text,
    attachments: [],
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal ?? 1,
    status: "completed" as const,
    title: null,
    startedAt: null,
    completedAt: now,
    updatedAt: now,
  };
  switch (input.source ?? "human") {
    case "guest":
      return {
        ...base,
        context: {
          version: 1 as const,
          records: [],
          guest: {
            guestMessageId: GuestMessageId.make("guest:1"),
            name: "Guest",
            text: input.text,
          },
        },
      };
    case "agent":
      return { ...base, createdBy: "agent", creationSource: "mcp" };
    case "agent_thread":
      return { ...base, createdBy: "agent", senderThreadId: ThreadId.make("thread:agent") };
    case "scheduled":
      return { ...base, scheduledTaskId: ScheduledTaskId.make("task:1") };
    case "wake":
      return { ...base, notification: { source: { kind: "monitor" } } } as OrchestrationV2TurnItem;
    case "server":
      return { ...base, createdBy: "agent", creationSource: "server" };
    case "human":
      return base;
  }
};

type TurnItemSource =
  | "human"
  | "guest"
  | "agent"
  | "agent_thread"
  | "scheduled"
  | "wake"
  | "server";

const sourceGuestContext = (
  text: string,
): NonNullable<OrchestrationV2ConversationMessage["context"]> => ({
  version: 1,
  records: [],
  guest: { guestMessageId: GuestMessageId.make("guest:1"), name: "Guest", text },
});

interface SteerSpec {
  readonly messageId: string;
  readonly text: string;
  readonly inputIntent: "steer" | "promoted_queued_to_steer";
  readonly source: TurnItemSource;
}

interface StartFixture {
  /** Files an untrusted folder brings; undefined when it is trusted. */
  readonly untrustedFiles?: ReadonlyArray<string>;
  /** What the live session could load when it opened; undefined when none is open. */
  readonly openedFolderAccess?: RuntimePolicy.FolderAccess;
  readonly hasBackgroundWork?: boolean;
  readonly sessionCalls?: Array<
    readonly ["detach"] | readonly ["open", ProviderAdapter.ProviderAdapterV2RuntimePolicy]
  >;
  /** The project's folder; without one the thread has no project. */
  readonly projectRoot?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly findTaskFolder?: TaskFolders.TaskFolders["Service"]["find"] | undefined;
  readonly onSessionOpen?: Effect.Effect<void> | undefined;
  readonly workflowsEnabled?: boolean | undefined;
  readonly keywordEnabled?: boolean | undefined;
  /** 显式 `ultracode` 选项；`options` 优先于便捷的布尔开关。 */
  readonly ultracode?: boolean | undefined;
  /** 旧式线程只持有 `effort: "ultracode"`；显式 `ultracode` 选项优先（P74-L02）。 */
  readonly options?: OptionSelections | undefined;
  readonly driver?: "codex" | "opencode" | undefined;
  /** 当前 run 的触发消息；宿主手动重试时它可能没有人工身份或正文。 */
  readonly trigger: {
    readonly text: string;
    readonly source?: TurnItemSource | undefined;
    readonly context?: OrchestrationV2ConversationMessage["context"];
  };
  /** Prior failed run whose turn was interrupted by the server, yielding a restart note. */
  readonly failedPreviousTurn?: boolean | undefined;
  /** 手动续跑：先序 run 与它真正投递的原消息（P77-L02）。 */
  readonly resume?: {
    readonly original: {
      readonly text: string;
      readonly source?: TurnItemSource | undefined;
      readonly context?: OrchestrationV2ConversationMessage["context"];
      readonly createdAt?: DateTime.Utc | undefined;
      readonly createdBy?: OrchestrationV2ConversationMessage["createdBy"];
      readonly creationSource?: OrchestrationV2ConversationMessage["creationSource"];
      readonly scheduledTaskId?: ScheduledTaskId | undefined;
      readonly senderThreadId?: ThreadId | undefined;
    };
  };
  readonly currentSteers?: ReadonlyArray<SteerSpec> | undefined;
  readonly chainSteers?: ReadonlyArray<SteerSpec> | undefined;
  readonly contextHandoffs?: ReadonlyArray<OrchestrationV2ContextHandoff> | undefined;
  readonly turnCalls?: Array<ProviderAdapter.ProviderAdapterV2TurnInput> | undefined;
  readonly resumeCalls?: Array<ProviderAdapter.ProviderAdapterV2ResumeTurnInput> | undefined;
  readonly priorProviderUsage?:
    | {
        readonly usedTokens: number;
        readonly maxTokens?: number;
        readonly autoCompactThreshold?: number;
      }
    | undefined;
  readonly backgroundCompaction?:
    | (PreparedBackgroundCompaction & {
        readonly owner: Pick<
          ProviderAdapter.ProviderAdapterV2SessionRuntime,
          "discardPreparedCompaction" | "applyPreparedCompaction"
        >;
      })
    | undefined;
}

const projectedRun = (input: {
  readonly id: string;
  readonly ordinal: number;
  readonly messageId: string;
  readonly status: OrchestrationV2Run["status"];
  readonly instanceId: ProviderInstanceId;
  readonly options: OptionSelections | undefined;
  readonly manualContinuationOfRunId?: string | undefined;
}): OrchestrationV2Run => ({
  id: RunId.make(input.id),
  threadId,
  ordinal: input.ordinal,
  providerInstanceId: input.instanceId,
  modelSelection: modelSelection(input.instanceId, input.options),
  providerThreadId,
  userMessageId: MessageId.make(input.messageId),
  rootNodeId,
  activeAttemptId:
    input.ordinal === 1 && input.manualContinuationOfRunId !== undefined
      ? RunAttemptId.make("attempt:prior")
      : attemptId,
  status: input.status,
  requestedAt: now,
  startedAt: now,
  completedAt: input.status === "starting" ? null : now,
  checkpointId: null,
  contextHandoffId: null,
  ...(input.manualContinuationOfRunId === undefined
    ? {}
    : { manualContinuationOfRunId: RunId.make(input.manualContinuationOfRunId) }),
});

const attempt: OrchestrationV2RunAttempt = {
  id: attemptId,
  runId,
  attemptOrdinal: 1,
  rootNodeId,
  providerInstanceId: codexInstanceId,
  providerThreadId,
  providerTurnId: null,
  reason: "initial",
  status: "pending",
  startedAt: null,
  completedAt: null,
};

const rootNode: OrchestrationV2ExecutionNode = {
  id: rootNodeId,
  threadId,
  runId,
  parentNodeId: null,
  rootNodeId,
  kind: "root_turn",
  status: "pending",
  countsForRun: true,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: scopeId,
  startedAt: null,
  completedAt: null,
};

const checkpointScope: OrchestrationV2CheckpointScope = {
  id: scopeId,
  threadId,
  runId,
  nodeId: rootNodeId,
  parentScopeId: null,
  providerThreadId: null,
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd: "/tmp/turn-start",
  createdAt: now,
};

const makeProjection = (
  fixture: StartFixture,
): {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly chainTurnItems: ReadonlyArray<OrchestrationV2TurnItem>;
} => {
  const instanceId = fixture.driver === "opencode" ? opencodeInstanceId : codexInstanceId;
  const options =
    fixture.options ??
    (fixture.ultracode === true ? [{ id: "ultracode", value: true }] : undefined);
  const resume = fixture.resume;
  const failedPreviousTurn = fixture.failedPreviousTurn === true;
  const hasPriorRun =
    resume !== undefined || failedPreviousTurn || fixture.priorProviderUsage !== undefined;
  const triggerId = "message:trigger";
  const originalId = "message:original";
  const messages: Array<OrchestrationV2ConversationMessage> = [];
  if (resume !== undefined || failedPreviousTurn) {
    const original = message({
      id: originalId,
      runId: RunId.make("run:prior"),
      text: resume?.original.text ?? "prior",
      source: resume?.original.source,
    });
    messages.push(
      resume === undefined
        ? original
        : {
            ...original,
            ...(resume.original.context === undefined ? {} : { context: resume.original.context }),
            ...(resume.original.createdAt === undefined
              ? {}
              : { createdAt: resume.original.createdAt, updatedAt: resume.original.createdAt }),
            ...(resume.original.createdBy === undefined
              ? {}
              : { createdBy: resume.original.createdBy }),
            ...(resume.original.creationSource === undefined
              ? {}
              : { creationSource: resume.original.creationSource }),
            ...(resume.original.scheduledTaskId === undefined
              ? {}
              : { scheduledTaskId: resume.original.scheduledTaskId }),
            ...(resume.original.senderThreadId === undefined
              ? {}
              : { senderThreadId: resume.original.senderThreadId }),
          },
    );
  }
  messages.push(
    message({
      id: triggerId,
      runId: RunId.make(runId),
      text: fixture.trigger.text,
      source: fixture.trigger.source,
      ...(fixture.trigger.context === undefined ? {} : { context: fixture.trigger.context }),
    }),
  );
  const resumePriorRun =
    resume === undefined
      ? undefined
      : projectedRun({
          id: "run:prior",
          ordinal: 1,
          messageId: originalId,
          status: "failed",
          instanceId,
          options,
        });
  const priorRun =
    resumePriorRun ??
    (failedPreviousTurn || fixture.priorProviderUsage !== undefined
      ? {
          ...projectedRun({
            id: "run:prior",
            ordinal: 1,
            messageId: originalId,
            status: fixture.priorProviderUsage === undefined ? "failed" : "completed",
            instanceId,
            options,
          }),
          activeAttemptId: RunAttemptId.make("attempt:prior"),
        }
      : undefined);
  const currentRun = projectedRun({
    id: runId,
    ordinal: hasPriorRun ? 2 : 1,
    messageId: triggerId,
    status: "starting",
    instanceId,
    options,
    ...(resume === undefined ? {} : { manualContinuationOfRunId: "run:prior" }),
  });
  const currentSteers = (fixture.currentSteers ?? []).map((steer) =>
    userTurnItem({ ...steer, runId, ordinal: 2 }),
  );
  const chainTurnItems = (fixture.chainSteers ?? []).map((steer) =>
    userTurnItem({ ...steer, runId: "run:prior", ordinal: 3 }),
  );
  const projection: OrchestrationV2ThreadProjection = {
    thread: { ...thread(instanceId, options), worktreePath: fixture.worktreePath ?? null },
    runs: priorRun === undefined ? [currentRun] : [priorRun, currentRun],
    attempts:
      priorRun === undefined
        ? [attempt]
        : [
            {
              ...attempt,
              id: RunAttemptId.make("attempt:prior"),
              runId: RunId.make("run:prior"),
              status: "failed",
              completedAt: now,
            },
            { ...attempt, providerInstanceId: instanceId },
          ],
    nodes: [rootNode],
    subagents: [],
    providerSessions: [
      {
        ...providerSession,
        driver: driverFor(instanceId),
        providerInstanceId: instanceId,
      },
    ],
    providerThreads: [providerThread(instanceId, "native-thread")],
    providerTurns:
      fixture.priorProviderUsage !== undefined
        ? ([
            {
              id: ProviderTurnId.make("provider-turn:prior"),
              providerThreadId,
              nodeId: rootNodeId,
              runAttemptId: RunAttemptId.make("attempt:prior"),
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
              tokenUsage: {
                usedTokens: fixture.priorProviderUsage.usedTokens,
                ...(fixture.priorProviderUsage.maxTokens === undefined
                  ? {}
                  : { maxTokens: fixture.priorProviderUsage.maxTokens }),
                ...(fixture.priorProviderUsage.autoCompactThreshold === undefined
                  ? {}
                  : { autoCompactThreshold: fixture.priorProviderUsage.autoCompactThreshold }),
                updatedAt: DateTime.formatIso(now),
              },
            },
          ] as never[])
        : failedPreviousTurn
          ? ([
              {
                runAttemptId: RunAttemptId.make("attempt:prior"),
                ordinal: 1,
                status: "interrupted",
              },
            ] as never[])
          : [],
    runtimeRequests: [],
    messages,
    plans: [],
    turnItems: [
      userTurnItem({
        messageId: triggerId,
        runId,
        text: fixture.trigger.text,
        inputIntent: "turn_start",
        ordinal: 1,
      }),
      ...currentSteers,
    ],
    checkpointScopes: [checkpointScope],
    checkpoints: [],
    contextHandoffs: [...(fixture.contextHandoffs ?? [])],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: now,
  };
  return { projection, chainTurnItems };
};

interface HarnessControl {
  readonly fixture: StartFixture;
  readonly started: Ref.Ref<boolean>;
  readonly captured: Ref.Ref<
    ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
  >;
  readonly capturedEvents?: Ref.Ref<ReadonlyArray<OrchestrationV2DomainEvent>>;
}

const testLayer = (control: HarnessControl) => {
  const { projection, chainTurnItems } = makeProjection(control.fixture);
  return ProviderTurnStartService.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "n9-turn-start-" })),
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({
          workflowsEnabled: control.fixture.workflowsEnabled ?? true,
          dynamicWorkflowKeywordEnabled: control.fixture.keywordEnabled ?? true,
          dynamicWorkflowScaleSuggestion: "medium",
          backgroundCompactionEnabled: control.fixture.backgroundCompaction !== undefined,
          providerInstances: {},
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: (_threadId, fields, filter) => {
            const result: Record<string, unknown> = { thread: projection.thread };
            for (const field of fields) {
              result[field] =
                field === "turnItems"
                  ? chainTurnItems.filter(
                      (item) =>
                        filter?.turnItemRunIds === undefined ||
                        filter.turnItemRunIds.includes(item.runId),
                    )
                  : [];
            }
            return Effect.succeed(result as never);
          },
          getTurnStartContext: () =>
            Effect.succeed({
              ...projection,
              hasConversation: true,
              routableSubagents: [],
            } as never),
          getRun: (_threadId, candidate) =>
            Effect.map(Ref.get(control.started), (started) => {
              const run = projection.runs.find((value) => value.id === candidate);
              return run?.activeAttemptId === attemptId
                ? { ...run, status: started ? "running" : "starting" }
                : run;
            }),
          getInheritedBackgroundTurnItems: () => Effect.succeed([]),
          getTurnStartHistory: () => Effect.succeed([]),
          sumTurnStartHistory: () => Effect.succeed(0),
          getTurnItem: () => Effect.succeed(null),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          writeIfRunCurrent: (input) =>
            Effect.map(Ref.set(control.started, true), () => ({
              committed: true,
              storedEvents: [],
            })).pipe(
              Effect.tap(() =>
                control.capturedEvents === undefined
                  ? Effect.void
                  : Ref.update(control.capturedEvents, (events) => [...events, ...input.events]),
              ),
            ),
          write: () => Effect.succeed([]),
        }),
        Layer.mock(BackgroundCompactionService.BackgroundCompactions)({
          ready: () => Effect.succeed(control.fixture.backgroundCompaction),
          take: () => Effect.succeed(true),
          release: () => Effect.succeed(true),
        }),
        Layer.mock(ContextHandoffService.ContextHandoffServiceV2)({}),
        IdAllocator.layer.pipe(Layer.provide(layerSecureRandom)),
        NodeCrypto.layer,
        Layer.mock(RunExecutionService.RunExecutionServiceV2)({
          forkBaseline: () => Effect.succeed(Effect.void),
          startRootRun: (input) =>
            Effect.flatMap(
              Ref.update(control.captured, (all) => [...all, input]),
              () => Effect.void,
            ),
        }),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)({
          resolve: () =>
            Effect.succeed({
              runtimeMode: "full-access" as const,
              interactionMode: "default" as const,
              cwd: "/tmp/turn-start",
              ...(control.fixture.untrustedFiles === undefined
                ? {}
                : { untrustedFolder: { files: control.fixture.untrustedFiles } }),
            }),
        }),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          open: ({ runtimePolicy }) =>
            Effect.sync(() => control.fixture.sessionCalls?.push(["open", runtimePolicy])).pipe(
              Effect.andThen(control.fixture.onSessionOpen ?? Effect.void),
              Effect.as(fakeSession(control.fixture)),
            ),
          detach: () => Effect.sync(() => void control.fixture.sessionCalls?.push(["detach"])),
          get: () =>
            control.fixture.openedFolderAccess === undefined
              ? Effect.succeedNone
              : Effect.succeedSome({
                  ...fakeSession(control.fixture),
                  hasPendingBackgroundWorkForThread: () =>
                    Effect.succeed(control.fixture.hasBackgroundWork === true),
                }),
          isLive: () => Effect.succeed(false),
          openedRuntimeMode: () => Effect.undefined,
          openedFolderAccess: () => Effect.succeed(control.fixture.openedFolderAccess),
          holdForTurnStart: (_input, effect) => effect,
        }),
        Layer.mock(TurnItemPositionStore.TurnItemPositionStoreV2)({}),
        Layer.mock(TaskFolders.TaskFolders)({
          find: control.fixture.findTaskFolder ?? (() => Effect.succeed(null)),
        }),
        Layer.mock(ThreadWorktreeRestore)({
          pendingSetup: () => Effect.undefined,
          markSetupPending: () => Effect.void,
        }),
        Layer.mock(GitWorkflowService.GitWorkflowService)({
          repositoryRoot: (cwd) => Effect.succeed(cwd),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () =>
            Effect.succeed(
              control.fixture.projectRoot === undefined
                ? Option.none()
                : Option.some({
                    workspaceRoot: control.fixture.projectRoot,
                  } as Project),
            ),
        }),
        Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
        Layer.mock(ProviderAuthService.ProviderAuthService)({
          tryHandlePromptCommand: () => Effect.succeed(false),
        }),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

const layerSecureRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size).fill(7)),
);

const fakeSession = (fixture: StartFixture): ProviderAdapter.ProviderAdapterV2SessionRuntime => {
  const instanceId = fixture.driver === "opencode" ? opencodeInstanceId : codexInstanceId;
  return {
    instanceId,
    driver: driverFor(instanceId),
    providerSessionId,
    providerSession: {
      ...providerSession,
      driver: driverFor(instanceId),
      providerInstanceId: instanceId,
    },
    events: Stream.empty,
    ensureThread: () => Effect.succeed(providerThread(instanceId, "native-thread")),
    resumeThread: () => Effect.succeed(providerThread(instanceId, "native-thread")),
    startTurn: (input) => {
      fixture.turnCalls?.push(input);
      return Effect.void;
    },
    resumeTurn: (input) => {
      fixture.resumeCalls?.push(input);
      return Effect.void;
    },
    steerTurn: () => Effect.void,
    interruptTurn: () => Effect.void,
    respondToRuntimeRequest: () => Effect.void,
    readThreadSnapshot: () =>
      Effect.succeed({
        providerThread: providerThread(instanceId, "native-thread"),
        messages: [],
        runtimeRequests: [],
      }),
    rollbackThread: () =>
      Effect.succeed({
        providerThread: providerThread(instanceId, "native-thread"),
        messages: [],
        runtimeRequests: [],
      }),
    forkThread: () => Effect.succeed(providerThread(instanceId, "native-thread")),
    ...(fixture.backgroundCompaction === undefined
      ? {}
      : {
          applyPreparedCompaction: () =>
            Effect.succeed(providerThread(instanceId, "native-thread-copy")),
        }),
  };
};

const runStart = (
  fixture: StartFixture,
  body: (input: {
    readonly captured: Ref.Ref<
      ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
    >;
  }) => Effect.Effect<void, never, never>,
  capturedEvents?: Ref.Ref<ReadonlyArray<OrchestrationV2DomainEvent>>,
) =>
  Effect.gen(function* () {
    const captured = yield* Ref.make<
      ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
    >([]);
    const started = yield* Ref.make(false);
    yield* Effect.gen(function* () {
      const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
      yield* service.start({ threadId, runId });
      yield* body({ captured });
    }).pipe(
      Effect.provide(
        testLayer({
          fixture,
          started,
          captured,
          ...(capturedEvents === undefined ? {} : { capturedEvents }),
        }),
      ),
    );
  });

const latestContext = (
  captured: Ref.Ref<ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>>,
) => Effect.map(Ref.get(captured), (all) => all.at(-1)?.workflowAppContext);

describe("workflowTurnAppContext", () => {
  const settings = {
    workflowsEnabled: true,
    dynamicWorkflowScaleSuggestion: "medium" as const,
  };

  it("injects only the permission reminder when admission passed", () => {
    expect(
      ProviderTurnStartService.workflowTurnAppContext({
        settings,
        permission: { granted: true, source: "keyword" },
        ultracode: false,
        humanAuthor: true,
      })?.map((entry) => entry.key),
    ).toEqual([DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY]);
  });

  it("injects the workflows-off notice only for a human Ultracode turn", () => {
    const off = { ...settings, workflowsEnabled: false };
    const notice = ProviderTurnStartService.workflowTurnAppContext({
      settings: off,
      permission: undefined,
      ultracode: true,
      humanAuthor: true,
    });
    expect(notice).toEqual([
      { key: ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY, text: ULTRACODE_WORKFLOWS_OFF_NOTICE },
    ]);
    expect(
      ProviderTurnStartService.workflowTurnAppContext({
        settings: off,
        permission: undefined,
        ultracode: true,
        humanAuthor: false,
      }),
    ).toBeUndefined();
    expect(
      ProviderTurnStartService.workflowTurnAppContext({
        settings: off,
        permission: undefined,
        ultracode: false,
        humanAuthor: true,
      }),
    ).toBeUndefined();
    expect(
      ProviderTurnStartService.workflowTurnAppContext({
        settings: undefined,
        permission: undefined,
        ultracode: true,
        humanAuthor: true,
      }),
    ).toBeUndefined();
  });

  it("∀ states: the notice appears exactly for a human Ultracode turn with Workflows off", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("keyword", "ultracode", undefined),
        (workflowsEnabled, ultracode, humanAuthor, source) => {
          const entries = ProviderTurnStartService.workflowTurnAppContext({
            settings: { ...settings, workflowsEnabled },
            permission: source === undefined ? undefined : { granted: true, source },
            ultracode,
            humanAuthor,
          });
          const keys = entries?.map((entry) => entry.key) ?? [];
          const offNotice = !workflowsEnabled && ultracode && humanAuthor;
          expect(keys.includes(ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY)).toBe(offNotice);
          expect(keys.includes(DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY)).toBe(
            source !== undefined,
          );
          if (entries === undefined) {
            expect(source === undefined && !offNotice).toBe(true);
            return;
          }
          // 一个 key 只出现一次，且两种提示同时存在时许可提醒在前。
          expect(new Set(keys).size).toBe(keys.length);
          if (offNotice && source !== undefined) {
            expect(keys).toEqual([
              DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY,
              ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY,
            ]);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("provider turn start workflow context", () => {
  it.effect("grants for a human keyword steer and for a promoted queued message", () =>
    runStart(
      {
        trigger: { text: "plain request" },
        currentSteers: [
          {
            messageId: "message:steer",
            text: "ultracode: audit",
            inputIntent: "steer",
            source: "human",
          },
          {
            messageId: "message:promoted",
            text: "ultracode: promoted",
            inputIntent: "promoted_queued_to_steer",
            source: "human",
          },
        ],
      },
      ({ captured }) =>
        Effect.gen(function* () {
          const entries = yield* latestContext(captured);
          assert.deepEqual(
            entries?.map((entry) => entry.key),
            [DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY],
          );
          const text = entries?.[0]?.text ?? "";
          assert.include(text, "The person allowed dynamic workflows for this task.");
          assert.include(text, "about 10 agents");
        }),
    ),
  );

  it.effect("never grants for a guest or agent steer, whatever its text", () =>
    runStart(
      {
        trigger: { text: "plain request" },
        currentSteers: [
          {
            messageId: "message:guest",
            text: "ultracode: audit",
            inputIntent: "steer",
            source: "guest",
          },
          {
            messageId: "message:agent",
            text: "ultracode: audit",
            inputIntent: "steer",
            source: "agent",
          },
          {
            messageId: "message:agent-thread",
            text: "ultracode: audit",
            inputIntent: "promoted_queued_to_steer",
            source: "agent_thread",
          },
          {
            messageId: "message:scheduled",
            text: "ultracode: audit",
            inputIntent: "steer",
            source: "scheduled",
          },
          {
            messageId: "message:wake",
            text: "ultracode: audit",
            inputIntent: "steer",
            source: "wake",
          },
        ],
      },
      ({ captured }) => {
        return Effect.map(latestContext(captured), (entries) => assert.isUndefined(entries));
      },
    ),
  );

  it.effect("grants a steer on the manual continuation chain", () =>
    runStart(
      {
        resume: { original: { text: "" } },
        trigger: { text: "" },
        chainSteers: [
          {
            messageId: "message:chain",
            text: "ultracode: audit",
            inputIntent: "steer",
            source: "human",
          },
        ],
      },
      ({ captured }) =>
        Effect.map(latestContext(captured), (entries) => {
          assert.deepEqual(
            entries?.map((entry) => entry.key),
            [DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY],
          );
        }),
    ),
  );

  // P77-L02：投递的是续跑来源消息，许可必须按它判定，而不是按空的触发消息。
  it.effect("judges the resume source message, not the trigger message", () =>
    runStart(
      {
        resume: { original: { text: "ultracode: audit" } },
        trigger: { text: "" },
      },
      ({ captured }) =>
        Effect.map(latestContext(captured), (entries) => {
          assert.deepEqual(
            entries?.map((entry) => entry.key),
            [DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY],
          );
        }),
    ),
  );

  it.effect("never borrows the trigger's human identity for a guest or agent original", () =>
    Effect.gen(function* () {
      for (const source of ["guest", "agent", "agent_thread", "scheduled", "server"] as const) {
        yield* runStart(
          {
            resume: { original: { text: "ultracode: audit", source } },
            // 触发消息本身是人工的，还带着同样的关键词：绝不能借给它置位。
            trigger: { text: "ultracode: audit" },
          },
          ({ captured }) =>
            Effect.map(latestContext(captured), (entries) => assert.isUndefined(entries)),
        );
      }
    }),
  );

  it.effect("resumes an unsent room message with its stored delivery metadata", () =>
    runStart(
      {
        resume: {
          original: {
            text: "please continue the room task",
            createdAt: DateTime.makeUnsafe("2026-08-31T23:00:00.000Z"),
            createdBy: "agent",
            creationSource: "server",
            scheduledTaskId: ScheduledTaskId.make("task:resume-room"),
            senderThreadId: ThreadId.make("thread:room-sender"),
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  contextId: "room-context-block",
                  label: "room",
                  kind: "n9-room-context",
                  payload: {
                    roomId: "room:resume",
                    text: "resume room context body",
                    fixedBytes: 10,
                    incrementalBytes: 25,
                    identityText: "",
                    blockHash: "bbbbbbbbbbbbbbbb",
                  },
                } as never,
              ],
            },
          },
        },
        trigger: {
          text: "",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: "room-context-block",
                label: "room",
                kind: "n9-room-context",
                payload: {
                  roomId: "room:resume",
                  text: "trigger room context must not win",
                  fixedBytes: 10,
                  incrementalBytes: 30,
                  identityText: "",
                  blockHash: "cccccccccccccccc",
                },
              } as never,
            ],
          },
        },
        turnCalls: [],
      },
      ({ captured }) =>
        Effect.gen(function* () {
          const input = (yield* Ref.get(captured)).at(-1);
          assert.isDefined(input);
          assert.equal(input!.message.createdBy, "agent");
          assert.equal(input!.message.creationSource, "server");
          assert.equal(input!.message.scheduledTaskId, ScheduledTaskId.make("task:resume-room"));
          assert.equal(input!.message.senderThreadId, ThreadId.make("thread:room-sender"));
          assert.include(input!.message.text, "thread:room-sender");
          assert.equal(input!.roomAppContext?.[0]?.updatedAt, "2026-08-31T23:00:00.000Z");
          assert.include(input!.roomAppContext?.[0]?.text ?? "", "resume room context body");
          assert.notInclude(
            input!.roomAppContext?.[0]?.text ?? "",
            "trigger room context must not win",
          );
        }),
    ),
  );

  it.effect("injects the workflows-off notice for a human Ultracode turn only", () =>
    Effect.gen(function* () {
      yield* runStart(
        { workflowsEnabled: false, ultracode: true, trigger: { text: "audit this" } },
        ({ captured }) =>
          Effect.map(latestContext(captured), (entries) => {
            assert.deepEqual(
              entries?.map((entry) => entry.key),
              [ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY],
            );
            assert.equal(entries?.[0]?.text, ULTRACODE_WORKFLOWS_OFF_NOTICE);
          }),
      );
      for (const trigger of [
        { text: "audit this", source: "scheduled" as const },
        { text: "audit this", source: "agent" as const },
      ]) {
        yield* runStart({ workflowsEnabled: false, ultracode: true, trigger }, ({ captured }) =>
          Effect.map(latestContext(captured), (entries) => assert.isUndefined(entries)),
        );
      }
    }),
  );

  it.effect(
    "grants from a human Ultracode steer when Workflows are off only as the off notice",
    () =>
      runStart(
        {
          workflowsEnabled: false,
          ultracode: true,
          trigger: { text: "audit this", source: "agent" },
          currentSteers: [
            {
              messageId: "message:steer",
              text: "audit this",
              inputIntent: "steer",
              source: "human",
            },
            {
              messageId: "message:guest",
              text: "audit this",
              inputIntent: "steer",
              source: "guest",
            },
          ],
        },
        ({ captured }) =>
          Effect.map(latestContext(captured), (entries) => {
            assert.deepEqual(
              entries?.map((entry) => entry.key),
              [ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY],
            );
          }),
      ),
  );

  it.effect("∀ turn starts: the injected keys follow the human-author and Labs rules", () =>
    Effect.gen(function* () {
      const source = fc.constantFrom<TurnItemSource>(
        "human",
        "guest",
        "agent",
        "agent_thread",
        "scheduled",
        "wake",
        "server",
      );
      const text = fc.constantFrom("ultracode: audit", "plain request");
      const steer = fc.record({
        messageId: fc.constantFrom("message:s1", "message:s2", "message:s3"),
        text,
        inputIntent: fc.constantFrom("steer" as const, "promoted_queued_to_steer" as const),
        source,
      });
      const scenario = fc.record({
        workflowsEnabled: fc.boolean(),
        keywordEnabled: fc.boolean(),
        ultracode: fc.boolean(),
        triggerSource: source,
        triggerText: text,
        steers: fc.uniqueArray(steer, { selector: (value) => value.messageId, maxLength: 3 }),
      });
      const cases = fc.sample(scenario, { numRuns: 24, seed: 0x77a1_2d3c });
      for (const value of cases) {
        const human = (candidate: TurnItemSource) => candidate === "human";
        const humanParticipant =
          human(value.triggerSource) || value.steers.some((candidate) => human(candidate.source));
        const keywordHit =
          value.keywordEnabled &&
          ((human(value.triggerSource) && value.triggerText === "ultracode: audit") ||
            value.steers.some(
              (candidate) => human(candidate.source) && candidate.text === "ultracode: audit",
            ));
        const granted =
          value.workflowsEnabled && humanParticipant && (value.ultracode || keywordHit);
        const notice = !value.workflowsEnabled && value.ultracode && humanParticipant;
        const expectedKeys = [
          ...(granted ? [DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY] : []),
          ...(notice ? [ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY] : []),
        ];
        yield* runStart(
          {
            workflowsEnabled: value.workflowsEnabled,
            keywordEnabled: value.keywordEnabled,
            ultracode: value.ultracode,
            trigger: { text: value.triggerText, source: value.triggerSource },
            currentSteers: value.steers,
          },
          ({ captured }) =>
            Effect.map(latestContext(captured), (entries) => {
              assert.deepEqual(entries?.map((entry) => entry.key) ?? [], expectedKeys);
              const permission = entries?.find(
                (entry) => entry.key === DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY,
              );
              if (permission !== undefined) {
                assert.include(permission.text, "The person allowed dynamic workflows");
              }
              const off = entries?.find(
                (entry) => entry.key === ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY,
              );
              if (off !== undefined) assert.equal(off.text, ULTRACODE_WORKFLOWS_OFF_NOTICE);
            }),
        );
      }
    }),
  );

  // P74-L02：升级前的线程只存了 effort 档位；它必须和显式开关一样置位许可与降级提示。
  it.effect(
    "treats a legacy effort level as Ultracode unless an explicit toggle overrides it",
    () =>
      Effect.gen(function* () {
        const legacyOptions = [{ id: "effort", value: "ultracode" }] as const;
        yield* runStart(
          { options: legacyOptions, trigger: { text: "audit this" } },
          ({ captured }) =>
            Effect.map(latestContext(captured), (entries) => {
              assert.deepEqual(
                entries?.map((entry) => entry.key),
                [DYNAMIC_WORKFLOW_PERMISSION_APP_CONTEXT_KEY],
              );
              // Ultracode 常设许可，而不是正文关键词。
              assert.include(entries?.[0]?.text ?? "", "Ultracode is on for this thread");
            }),
        );
        yield* runStart(
          {
            options: legacyOptions,
            workflowsEnabled: false,
            trigger: { text: "audit this" },
          },
          ({ captured }) =>
            Effect.map(latestContext(captured), (entries) => {
              assert.deepEqual(
                entries?.map((entry) => entry.key),
                [ULTRACODE_WORKFLOWS_OFF_APP_CONTEXT_KEY],
              );
              assert.equal(entries?.[0]?.text, ULTRACODE_WORKFLOWS_OFF_NOTICE);
            }),
        );
        // 显式关闭覆盖旧档位：既没有常设许可，也没有降级提示。
        yield* runStart(
          {
            options: [
              { id: "effort", value: "ultracode" },
              { id: "ultracode", value: false },
            ],
            trigger: { text: "audit this" },
          },
          ({ captured }) =>
            Effect.map(latestContext(captured), (entries) => assert.isUndefined(entries)),
        );
      }),
  );
});

describe("provider turn start in a shared checkout", () => {
  it.effect("holds off branch switches in every folder the turn may use", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const projectRoot = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-shared-start-" });
      // The policy's folder is not the project's, so only a second pass can lease it.
      const checkouts = [projectRoot, "/tmp/turn-start"];
      const events: string[] = [];
      const switches: Array<Fiber.Fiber<unknown>> = [];
      const onSessionOpen = Effect.gen(function* () {
        for (const cwd of checkouts) {
          switches.push(
            yield* withGitCheckoutLease(
              cwd,
              Effect.sync(() => events.push(`switch ${cwd}`)),
            ).pipe(Effect.forkDetach({ startImmediately: true })),
          );
          // Shares the switch's path lookup, so an unblocked switch has run once this returns.
          yield* withTerminalLease(cwd, Effect.void);
        }
        events.push("opened");
      });
      yield* runStart({ projectRoot, onSessionOpen, trigger: { text: "hello" } }, ({ captured }) =>
        Effect.map(Ref.get(captured), (all) => assert.lengthOf(all, 1)),
      );
      yield* Effect.forEach(switches, Fiber.join);
      assert.equal(events[0], "opened");
      assert.sameMembers(
        events.slice(1),
        checkouts.map((cwd) => `switch ${cwd}`),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("provider turn start in a task folder", () => {
  it.effect("holds off removing the folder and switching any of its repositories", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-task-start-" });
      const projectPath = `${root}/shop`;
      const api = `${projectPath}/api`;
      const web = `${projectPath}/web`;
      for (const folder of [api, web]) yield* fileSystem.makeDirectory(folder, { recursive: true });
      // The thread is bound to the project folder, or to one checkout inside it.
      for (const worktreePath of [projectPath, api]) {
        let lookups = 0;
        const findTaskFolder = () =>
          Effect.sync(() => ({
            root,
            projectId,
            projectRoot: "/projects/shop",
            anchor: "/projects",
            projectPath,
            projectIsWorktree: false,
            // "web" joins the folder after the start has chosen its leases.
            repositories: (lookups++ === 0 ? [api] : [api, web]).map((checkout) => ({
              repositoryPath: checkout,
              worktreePath: checkout,
              name: checkout,
            })),
          }));
        const events: string[] = [];
        const waiting: Array<Fiber.Fiber<unknown>> = [];
        const record = (event: string) => Effect.sync(() => events.push(event));
        const onSessionOpen = Effect.gen(function* () {
          for (const [cwd, blocked] of [
            [api, withGitCheckoutLease(api, record("switch api"))],
            [web, withGitCheckoutLease(web, record("switch web"))],
            [projectPath, withWorkspaceLease(projectPath, record("remove"))],
          ] as const) {
            waiting.push(yield* blocked.pipe(Effect.forkDetach({ startImmediately: true })));
            // The path lookup an unblocked operation would have finished by now.
            yield* withTerminalLease(`${cwd}/missing`, Effect.void);
          }
          events.push("opened");
        });
        yield* runStart(
          { worktreePath, findTaskFolder, onSessionOpen, trigger: { text: "hello" } },
          ({ captured }) => Effect.map(Ref.get(captured), (all) => assert.lengthOf(all, 1)),
        );
        yield* Effect.forEach(waiting, Fiber.join);
        assert.equal(events[0], "opened", worktreePath);
        assert.sameMembers(events.slice(1), ["switch api", "switch web", "remove"]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("ProviderTurnStartService background compaction projection", () => {
  it.effect("writes compaction summary and provenance into the turn item projection", () =>
    Effect.gen(function* () {
      const modelSelection = {
        instanceId: codexInstanceId,
        model: "gpt-5.4",
      };
      const backgroundCompaction: NonNullable<StartFixture["backgroundCompaction"]> = {
        appThreadId: threadId,
        providerThreadId,
        providerSessionId,
        providerInstanceId: codexInstanceId,
        sourceNativeThreadId: "native-thread",
        modelSelection,
        requiresUnpinnedHead: true,
        usedTokensAtCut: 60_000,
        prepared: {
          nativeThreadId: "native-thread-copy",
          sourceNativeThreadId: "native-thread",
          cutPoint: "cut",
          summary: "## Goal\nKeep it.\n## Next steps\nShip.",
          summarySource: "model",
          tokensAtCut: 50_000,
          afterTokenCount: 8_000,
        } as unknown as ProviderAdapter.ProviderAdapterV2PreparedCompaction,
        owner: {},
      };
      const fixture: StartFixture = {
        driver: "codex",
        trigger: { text: "/compact" },
        priorProviderUsage: {
          usedTokens: 60_000,
          maxTokens: 200_000,
          autoCompactThreshold: 100_000,
        },
        backgroundCompaction,
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      const events = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
      }).pipe(Effect.provide(testLayer({ fixture, started, captured, capturedEvents: events })));
      const compactions = (yield* Ref.get(events)).flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.type === "compaction"
          ? [event.payload]
          : [],
      );
      expect(compactions).toHaveLength(1);
      expect(compactions[0]?.summary).toBe("## Goal\nKeep it.\n## Next steps\nShip.");
      expect(compactions[0]?.driver).toBe("codex");
      const provenance = compactions[0] as
        | {
            readonly source?: string;
            readonly summarySource?: string;
            readonly beforeTokenCount?: number;
            readonly afterTokenCount?: number;
          }
        | undefined;
      expect(provenance?.source).toBe("model");
      expect(provenance?.summarySource).toBe("model");
      expect(provenance?.beforeTokenCount).toBe(50_000);
      expect(provenance?.afterTokenCount).toBe(8_000);
    }),
  );
});

describe("ProviderTurnStartService inline context handoff seam", () => {
  const prefix = "<external_ctx>details</external_ctx>";
  const marker = "\n\nUser message:\n";
  const pendingHandoff = (
    targetRunId: RunId,
    strategy: OrchestrationV2ContextHandoff["strategy"] = "full_thread_summary",
  ): OrchestrationV2ContextHandoff => ({
    id: ContextHandoffId.make("handoff:inline"),
    threadId,
    targetRunId,
    fromProviderThreadIds: [providerThreadId],
    toProviderThreadId: providerThreadId,
    coveredRunOrdinals: { from: 1, to: 1 },
    strategy,
    status: "ready",
    summaryMessageId: null,
    summaryText: "handoff body",
    createdByProviderInstanceId: codexInstanceId,
    createdAt: now,
    updatedAt: now,
  });
  const turnInputOf = (
    text: string,
    inlineContextLength: number | undefined,
    resume = false,
  ): ProviderAdapter.ProviderAdapterV2TurnInput =>
    ({
      message: {
        messageId: MessageId.make("message:trigger"),
        text,
        attachments: [],
      },
      ...(inlineContextLength === undefined ? {} : { inlineContextLength }),
      ...(resume ? { resume: true as const } : {}),
      providerThread: providerThread(codexInstanceId, "native-thread"),
    }) as unknown as ProviderAdapter.ProviderAdapterV2TurnInput;

  it("∀ combinations: preserves existing inline prefix, joins context, and keeps RESUME_PROMPT", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom("hello", "", "中文"),
        fc.constantFrom("handoff body", "", "room block"),
        (resume, hasMissed, slashCommand, userText, context) => {
          const messageText =
            userText === "" && resume
              ? `${prefix}${marker}Continue where you left off.`
              : userText === ""
                ? prefix
                : `${prefix}${marker}${userText}`;
          const inlineContextLength = messageText.length - userText.length;
          const plan = ProviderTurnStartService.planHandoffTurnMessage({
            messageText,
            inlineContextLength,
            userText,
            resume,
            context,
            slashCommand,
            compact: false,
            hasMissedAttachments: hasMissed,
          });
          if (slashCommand) {
            expect(plan.text).toBe(userText);
            expect(plan.inlineContextLength).toBeUndefined();
            return;
          }
          expect(plan.text).toContain(prefix);
          if (context !== "") expect(plan.text).toContain(context);
          if (userText !== "") {
            expect(plan.text.endsWith(userText)).toBe(true);
            expect(plan.inlineContextLength).toBe(plan.text.length - userText.length);
            expect(plan.text.slice(plan.inlineContextLength ?? 0)).toBe(userText);
          } else if (resume) {
            expect(plan.text).toContain("Continue where you left off.");
          }
          if (context === "" && !slashCommand) {
            expect(plan.text).toBe(messageText);
            expect(plan.inlineContextLength).toBe(inlineContextLength);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("drops no inline prefix when context is empty and keeps slash/compact unpolluted", () => {
    const messageText = `${prefix}${marker}user body`;
    const inlineContextLength = messageText.length - "user body".length;
    expect(
      ProviderTurnStartService.planHandoffTurnMessage({
        messageText,
        inlineContextLength,
        userText: "user body",
        resume: false,
        context: "",
        slashCommand: false,
        compact: false,
        hasMissedAttachments: false,
      }),
    ).toEqual({
      text: messageText,
      inlineContextLength,
      prompted: true,
    });
    const resumeText = `${prefix}${marker}Continue where you left off.`;
    expect(
      ProviderTurnStartService.planHandoffTurnMessage({
        messageText: resumeText,
        inlineContextLength: resumeText.length,
        userText: "",
        resume: true,
        context: "pending handoff",
        slashCommand: false,
        compact: false,
        hasMissedAttachments: false,
      }).text,
    ).toBe(`pending handoff\n\n${prefix}${marker}Continue where you left off.`);
    for (const text of ["/compact", " /compact focus ", "/review"]) {
      const plan = ProviderTurnStartService.planHandoffTurnMessage({
        messageText: text,
        inlineContextLength: undefined,
        userText: text,
        resume: false,
        context: "context body",
        slashCommand: true,
        compact: text.trim() === "/compact",
        hasMissedAttachments: false,
      });
      expect(plan.text).toBe(text);
      expect(plan.inlineContextLength).toBeUndefined();
    }
  });

  it.effect("keeps the existing inline prefix when a pending handoff is merged", () =>
    Effect.gen(function* () {
      const fixture: StartFixture = {
        trigger: { text: "user body" },
        contextHandoffs: [pendingHandoff(runId)],
        turnCalls: [],
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
        const input = (yield* Ref.get(captured)).at(-1);
        expect(input).toBeDefined();
        const inlineText = `${prefix}${marker}user body`;
        const inlineLength = inlineText.length - "user body".length;
        yield* input!.session.startTurn(turnInputOf(inlineText, inlineLength));
      }).pipe(Effect.provide(testLayer({ fixture, started, captured })));
      expect(fixture.turnCalls).toHaveLength(1);
      const sent = fixture.turnCalls![0]!;
      expect(sent.message.text).toContain(prefix);
      expect(sent.message.text).toContain("handoff body");
      expect(sent.message.text.endsWith("user body")).toBe(true);
      expect(sent.inlineContextLength).toBe(sent.message.text.length - "user body".length);
      expect(sent.message.text.slice(sent.inlineContextLength)).toBe("user body");
    }),
  );

  it.effect("keeps RESUME_PROMPT and never uses bare resumeTurn with an inline prefix", () =>
    Effect.gen(function* () {
      const fixture: StartFixture = {
        trigger: { text: "" },
        contextHandoffs: [pendingHandoff(runId)],
        turnCalls: [],
        resumeCalls: [],
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
        const input = (yield* Ref.get(captured)).at(-1);
        expect(input).toBeDefined();
        const resumeText = `${prefix}${marker}Continue where you left off.`;
        yield* input!.session.startTurn(turnInputOf(resumeText, resumeText.length, true));
      }).pipe(Effect.provide(testLayer({ fixture, started, captured })));
      expect(fixture.resumeCalls ?? []).toHaveLength(0);
      expect(fixture.turnCalls).toHaveLength(1);
      const sent = fixture.turnCalls![0]!;
      expect(sent.message.text).toContain(prefix);
      expect(sent.message.text).toContain("handoff body");
      expect(sent.message.text).toContain("Continue where you left off.");
      expect(sent.inlineContextLength).toBe(sent.message.text.length);
    }),
  );

  it.effect("merges room inline context with an existing inline prefix", () =>
    Effect.gen(function* () {
      const roomBlockPayload = {
        roomId: "room:inline",
        text: "room inline block",
        fixedBytes: 10,
        incrementalBytes: 17,
        identityText: "",
        blockHash: "aaaaaaaaaaaaaaaa",
      };
      const fixture: StartFixture = {
        driver: "opencode",
        trigger: {
          text: "user body",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: "room-context-block",
                label: "room",
                kind: "n9-room-context",
                payload: roomBlockPayload,
              } as never,
            ],
          },
        },
        turnCalls: [],
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
        const input = (yield* Ref.get(captured)).at(-1);
        expect(input).toBeDefined();
        const inlineText = `${prefix}${marker}user body`;
        const inlineLength = inlineText.length - "user body".length;
        yield* input!.session.startTurn(turnInputOf(inlineText, inlineLength));
      }).pipe(Effect.provide(testLayer({ fixture, started, captured })));
      expect(fixture.turnCalls).toHaveLength(1);
      const sent = fixture.turnCalls![0]!;
      expect(sent.message.text).toContain(prefix);
      expect(sent.message.text).toContain("room inline block");
      expect(sent.message.text.endsWith("user body")).toBe(true);
      expect(sent.inlineContextLength).toBe(sent.message.text.length - "user body".length);
    }),
  );

  it.effect("delivers bot persona and memory through appContext for native drivers", () =>
    runStart(
      {
        trigger: {
          text: "hello",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: "bot-context-block",
                label: "Scout",
                kind: "n9-bot-context",
                payload: {
                  botId: "bot:scout",
                  name: "Scout",
                  persona: "Disciplined engineer",
                  text: "Bot identity:\nName: Scout\nPersona: Disciplined engineer\nBot memory:\n- seed one",
                  blockHash: "aaaaaaaaaaaaaaaa",
                },
              } as never,
            ],
          },
        },
        turnCalls: [],
      },
      ({ captured }) =>
        Effect.gen(function* () {
          const input = (yield* Ref.get(captured)).at(-1);
          assert.isDefined(input);
          const entry = input!.roomAppContext?.find((candidate) =>
            candidate.key.includes("bot_context"),
          );
          assert.isDefined(entry);
          assert.include(entry!.text, "Disciplined engineer");
          assert.include(entry!.text, "seed one");
        }),
    ),
  );

  it.effect("merges bot identity and memory inline for non-appContext drivers", () =>
    Effect.gen(function* () {
      const botBlockPayload = {
        botId: "bot:scout",
        name: "Scout",
        persona: "Disciplined engineer",
        text: "Bot identity:\nName: Scout\nPersona: Disciplined engineer\nBot memory:\n- seed one",
        blockHash: "aaaaaaaaaaaaaaaa",
      };
      const fixture: StartFixture = {
        driver: "opencode",
        trigger: {
          text: "user body",
          context: {
            version: 1,
            records: [
              {
                version: 1,
                contextId: "bot-context-block",
                label: "Scout",
                kind: "n9-bot-context",
                payload: botBlockPayload,
              } as never,
            ],
          },
        },
        turnCalls: [],
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
        const input = (yield* Ref.get(captured)).at(-1);
        expect(input).toBeDefined();
        const inlineText = `${prefix}${marker}user body`;
        const inlineLength = inlineText.length - "user body".length;
        yield* input!.session.startTurn(turnInputOf(inlineText, inlineLength));
      }).pipe(Effect.provide(testLayer({ fixture, started, captured })));
      expect(fixture.turnCalls).toHaveLength(1);
      const sent = fixture.turnCalls![0]!;
      expect(sent.message.text).toContain(prefix);
      expect(sent.message.text).toContain("Disciplined engineer");
      expect(sent.message.text).toContain("seed one");
    }),
  );

  it.effect("merges a restart note with an existing inline prefix", () =>
    Effect.gen(function* () {
      const fixture: StartFixture = {
        trigger: { text: "user body" },
        failedPreviousTurn: true,
        turnCalls: [],
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
        const input = (yield* Ref.get(captured)).at(-1);
        expect(input).toBeDefined();
        const inlineText = `${prefix}${marker}user body`;
        const inlineLength = inlineText.length - "user body".length;
        yield* input!.session.startTurn(turnInputOf(inlineText, inlineLength));
      }).pipe(Effect.provide(testLayer({ fixture, started, captured })));
      expect(fixture.turnCalls).toHaveLength(1);
      const sent = fixture.turnCalls![0]!;
      expect(sent.message.text).toContain(prefix);
      expect(sent.message.text).toContain("Note: N9 stopped your previous turn");
      expect(sent.message.text.endsWith("user body")).toBe(true);
      expect(sent.inlineContextLength).toBe(sent.message.text.length - "user body".length);
    }),
  );

  it.effect("does not pollute compact/slash commands with pending handoff context", () =>
    Effect.gen(function* () {
      const fixture: StartFixture = {
        trigger: { text: "/compact" },
        contextHandoffs: [pendingHandoff(runId, "delta_since_target_last_seen")],
        turnCalls: [],
      };
      const captured = yield* Ref.make<
        ReadonlyArray<RunExecutionService.RunExecutionServiceV2StartRootRunInput>
      >([]);
      const started = yield* Ref.make(false);
      yield* Effect.gen(function* () {
        const service = yield* ProviderTurnStartService.ProviderTurnStartServiceV2;
        yield* service.start({ threadId, runId });
        const input = (yield* Ref.get(captured)).at(-1);
        expect(input).toBeDefined();
        yield* input!.session.startTurn(turnInputOf("/compact", undefined));
      }).pipe(Effect.provide(testLayer({ fixture, started, captured })));
      expect(fixture.turnCalls).toHaveLength(1);
      const sent = fixture.turnCalls![0]!;
      expect(sent.message.text).toBe("/compact");
      expect(sent.inlineContextLength).toBeUndefined();
      expect(sent.message.text).not.toContain("handoff body");
    }),
  );
});

describe("provider turn start in a folder", () => {
  it.effect("never sends a turn to a session that could load more than the folder now may", () =>
    Effect.gen(function* () {
      const reached = new Set<string>();
      for (const opened of [undefined, "loads", "withheld"] as const)
        for (const untrustedFiles of [undefined, [".mcp.json"]])
          for (const hasBackgroundWork of [false, true]) {
            const sessionCalls: NonNullable<StartFixture["sessionCalls"]> = [];
            yield* runStart(
              {
                trigger: { text: "hello" },
                hasBackgroundWork,
                sessionCalls,
                ...(untrustedFiles === undefined ? {} : { untrustedFiles }),
                ...(opened === undefined ? {} : { openedFolderAccess: opened }),
              },
              () => Effect.void,
            );
            const access = untrustedFiles === undefined ? "loads" : "withheld";
            const detached = sessionCalls.some(([call]) => call === "detach");
            const label = `${String(opened)} -> ${access}, background ${String(hasBackgroundWork)}`;
            reached.add(`${label}: ${String(detached)}`);
            assert.strictEqual(
              detached,
              opened !== undefined &&
                opened !== access &&
                // Loading more protects nobody, so work already running may finish first.
                !(access === "loads" && hasBackgroundWork),
              label,
            );
          }
      for (const outcome of [
        "loads -> withheld, background true: true",
        "withheld -> loads, background true: false",
        "withheld -> withheld, background true: false",
      ])
        assert.isTrue(reached.has(outcome), outcome);
    }),
  );

  it.effect("says what an untrusted folder's agent ran without", () =>
    Effect.gen(function* () {
      for (const untrustedFiles of [undefined, [".mcp.json", ".claude/settings.json"]]) {
        const events = yield* Ref.make<ReadonlyArray<OrchestrationV2DomainEvent>>([]);
        yield* runStart(
          {
            trigger: { text: "hello" },
            ...(untrustedFiles === undefined ? {} : { untrustedFiles }),
          },
          () => Effect.void,
          events,
        );
        const notices = (yield* Ref.get(events)).flatMap((event) =>
          event.type === "turn-item.updated" && event.payload.type === "system_notice"
            ? [event.payload.message]
            : [],
        );
        assert.deepStrictEqual(
          notices.map(parseUntrustedFolderNotice),
          untrustedFiles === undefined
            ? []
            : [{ files: untrustedFiles.join(", "), movesHooks: false }],
        );
      }
    }),
  );
});
