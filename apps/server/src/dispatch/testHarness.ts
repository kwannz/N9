// 职责：dispatch 测试用的内存 SQLite + 真实 Outbox/EventSink 桥 + 可控 ThreadLaunch/Thread/Git/Policy fake。
// 边界：仅测试导入；不进入生产层，不启动独立后台 worker。
import {
  DispatchError,
  ProjectId,
  ProviderInstanceId,
  RoomId,
  RoomMemberInstanceId,
  RunId,
  ThreadId,
  type ManagedPolicySummary,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as RoomWriteLock from "../rooms/RoomWriteLock.ts";
import {
  ThreadAccessPolicyPort,
  type ThreadAccessResolution,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DispatchService from "./DispatchService.ts";
import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchRecoveryService from "./DispatchRecoveryService.ts";

export const TEST_NOW = "2026-09-01T00:00:00.000Z";
const DEFAULT_WORKSPACE_ROOT = "/tmp";

const defaultAccess = (
  projectId: ProjectId = ProjectId.make("proj-1"),
): ThreadAccessResolution => ({
  kind: "active_room_member",
  roomId: RoomId.make("room-1"),
  instanceId: RoomMemberInstanceId.make("rmi:worker-1"),
  effectiveRuntimeModeCeiling: "full-access",
  hostThreadRuntimeMode: "full-access",
  allowedFolders: new Map([[projectId, "read-write"]]),
  isScratchZeroFolder: false,
  boundProjectId: projectId,
  allowMcp: true,
  allowedTools: null,
  capabilities: [],
});

export class HarnessError extends Schema.TaggedError<HarnessError>()("HarnessError", {
  message: Schema.String,
}) {}

export interface DispatchTestControl {
  readonly launchCalls: Array<ThreadLaunchService.ThreadLaunchInput>;
  launchFailuresRemaining: number;
  launchBehavior:
    | ((
        input: ThreadLaunchService.ThreadLaunchInput,
      ) => Effect.Effect<ThreadLaunchService.ThreadLaunchResult, DispatchError | HarnessError>)
    | undefined;
  threadProjection: (threadId: ThreadId) => OrchestrationV2ThreadProjection | undefined;
  threadProjectionFailure: ((threadId: ThreadId) => unknown) | undefined;
  threadShell: (threadId: ThreadId) => OrchestrationV2ThreadShell | null;
  threadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) => unknown;
  readonly sentMessages: Array<ThreadManagementService.ThreadManagementSendInput>;
  readonly threadCommands: Array<OrchestrationV2ServerCommand>;
  readonly gitHeads: Array<string>;
  gitResolveError: string | undefined;
  onResolveCommit: ((call: number) => void) | undefined;
  readonly resolveCommitCalls: Array<{ readonly cwd: string; readonly revision: string }>;
  readonly gitExecuteCalls: Array<{
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
  }>;
  gitAncestry: (ancestor: string, descendant: string) => boolean;
  readonly removedWorktrees: Array<{
    readonly cwd: string;
    readonly path: string;
    readonly force?: boolean;
  }>;
  readonly deletedBranches: Array<{
    readonly cwd: string;
    readonly refName: string;
    readonly force?: boolean;
  }>;
  removeWorktreeFailuresRemaining: number;
  deleteLocalBranchFailuresRemaining: number;
  listWorktreePathsError: unknown;
  listLocalBranchNamesError: unknown;
  threadDispatchFailure: unknown;
  removeWorktreeError: unknown;
  deleteLocalBranchError: unknown;
  trackGitResources: boolean;
  readonly worktreeRegistry: Set<string>;
  readonly branchRegistry: Set<string>;
  access: ThreadAccessResolution;
  onOutboxGet?: (effectId: string) => Effect.Effect<void>;
  onThreadCommand?: (command: OrchestrationV2ServerCommand) => Effect.Effect<void>;
}

const defaultProjection = (
  threadId: ThreadId,
  projectId: ProjectId,
  worktreePath: string | null,
): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: "Dispatch worker",
      deletedAt: null,
      archivedAt: null,
      worktreePath,
      branch: "dispatch/branch",
      runtimeMode: "approval-required",
      interactionMode: "default",
      providerInstanceId: ProviderInstanceId.make("n9"),
      modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
      activeRunId: RunId.make(`run:${threadId}`),
      createdAt: TEST_NOW,
      updatedAt: TEST_NOW,
    },
    runs: [
      {
        id: RunId.make(`run:${threadId}`),
        threadId,
        ordinal: 1,
        status: "running",
        providerInstanceId: ProviderInstanceId.make("n9"),
        modelSelection: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
        createdAt: TEST_NOW,
        updatedAt: TEST_NOW,
      },
    ],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: TEST_NOW,
  }) as unknown as OrchestrationV2ThreadProjection;

export const makeControl = (): DispatchTestControl => ({
  launchCalls: [],
  launchFailuresRemaining: 0,
  launchBehavior: undefined,
  threadProjection: () => undefined,
  threadProjectionFailure: undefined,
  threadShell: () => null,
  threadRecords: () => ({
    thread: { id: "thread", projectId: "proj-1", deletedAt: null, archivedAt: null },
    runs: [],
    providerThreads: [],
    providerTurns: [],
  }),
  sentMessages: [],
  threadCommands: [],
  gitHeads: [],
  gitResolveError: undefined,
  onResolveCommit: undefined,
  resolveCommitCalls: [],
  gitExecuteCalls: [],
  gitAncestry: () => false,
  removedWorktrees: [],
  deletedBranches: [],
  removeWorktreeFailuresRemaining: 0,
  deleteLocalBranchFailuresRemaining: 0,
  listWorktreePathsError: undefined,
  listLocalBranchNamesError: undefined,
  threadDispatchFailure: undefined,
  removeWorktreeError: undefined,
  deleteLocalBranchError: undefined,
  trackGitResources: false,
  worktreeRegistry: new Set(),
  branchRegistry: new Set(),
  access: defaultAccess(),
});

export const makeDispatchTestLayer = (
  control: DispatchTestControl,
  options?: { readonly managedPolicy?: ManagedPolicySummary },
) => {
  const fakeThreads = {
    getThreadProjection: (threadId: ThreadId) => {
      const failure = control.threadProjectionFailure?.(threadId);
      if (failure !== undefined) return Effect.fail(failure as never);
      const projection = control.threadProjection(threadId);
      return projection === undefined
        ? Effect.fail({ _tag: "ProjectionStoreThreadNotFoundError", threadId } as never)
        : Effect.succeed(projection);
    },
    getThreadShell: (threadId: ThreadId) => Effect.succeed(control.threadShell(threadId)),
    getThreadRecords: (threadId: ThreadId, fields: ReadonlyArray<string>) =>
      Effect.succeed(control.threadRecords(threadId, fields)),
    sendToThread: (input: ThreadManagementService.ThreadManagementSendInput) =>
      Effect.sync(() => {
        control.sentMessages.push(input);
        return {
          delivery: "started",
          message: { id: input.messageId },
          run: { id: RunId.make("run-sent") },
          turnItem: null,
        };
      }),
    dispatch: Effect.fn("testHarness.dispatch")(function* (command: OrchestrationV2ServerCommand) {
      control.threadCommands.push(command);
      if (control.onThreadCommand !== undefined) yield* control.onThreadCommand(command);
      if (control.threadDispatchFailure !== undefined) {
        return yield* Effect.fail(control.threadDispatchFailure as never);
      }
      return { accepted: true, sequence: 1 };
    }),
  };
  const fakeLaunch = {
    launch: Effect.fn("testHarness.launch")(function* (
      input: ThreadLaunchService.ThreadLaunchInput,
    ) {
      control.launchCalls.push(input);
      if (control.launchFailuresRemaining > 0) {
        control.launchFailuresRemaining -= 1;
        return yield* new HarnessError({ message: "simulated thread launch failure" });
      }
      if (control.launchBehavior !== undefined) return yield* control.launchBehavior(input);
      const threadId = input.threadId ?? ThreadId.make(`thread:${control.launchCalls.length}`);
      const worktreePath = `${DEFAULT_WORKSPACE_ROOT}/n9-dispatch-worktrees/${threadId}`;
      const projection = defaultProjection(threadId, input.projectId, worktreePath);
      const previousProjection = control.threadProjection;
      const previousShell = control.threadShell;
      control.threadProjection = (id) => (id === threadId ? projection : previousProjection(id));
      control.threadShell = (id) =>
        id === threadId
          ? ({
              id: threadId,
              projectId: input.projectId,
              worktreePath,
              branch: "dispatch/branch",
              deletedAt: null,
              archivedAt: null,
              runtimeMode: input.runtimeMode,
              interactionMode: "default",
              providerInstanceId: input.modelSelection.instanceId,
              modelSelection: input.modelSelection,
              activeRunId: RunId.make(`run:${threadId}`),
            } as unknown as OrchestrationV2ThreadShell)
          : previousShell(id);
      return {
        threadId,
        projection,
        resumed: false,
      };
    }),
  };
  const fakeGitBase = {
    execute: (input: {
      readonly operation: string;
      readonly cwd: string;
      readonly args: ReadonlyArray<string>;
    }) => {
      control.gitExecuteCalls.push({
        operation: input.operation,
        cwd: input.cwd,
        args: [...input.args],
      });
      if (
        input.args[0] === "merge-base" &&
        input.args[1] === "--is-ancestor" &&
        input.args[2] !== undefined &&
        input.args[3] !== undefined
      ) {
        const ok = control.gitAncestry(input.args[2], input.args[3]);
        return Effect.succeed({
          exitCode: ok ? 0 : 1,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        } as never);
      }
      return Effect.fail(new HarnessError({ message: "unsupported git execute" }));
    },
    resolveCommit: (input: { readonly cwd: string; readonly revision: string }) => {
      control.resolveCommitCalls.push(input);
      control.onResolveCommit?.(control.resolveCommitCalls.length);
      if (control.gitResolveError !== undefined) {
        return Effect.fail(new HarnessError({ message: control.gitResolveError }));
      }
      const next = control.gitHeads.shift();
      return next === undefined
        ? Effect.fail(new HarnessError({ message: "no fixture HEAD" }))
        : Effect.succeed({ commitSha: next });
    },
    removeWorktree: Effect.fn("testHarness.removeWorktree")(function* (input: {
      readonly cwd: string;
      readonly path: string;
      readonly force?: boolean;
    }) {
      if (control.removeWorktreeError !== undefined) {
        return yield* Effect.fail(control.removeWorktreeError as never);
      }
      if (control.removeWorktreeFailuresRemaining > 0) {
        control.removeWorktreeFailuresRemaining -= 1;
        return yield* new HarnessError({ message: "simulated remove worktree failure" });
      }
      if (control.trackGitResources && !control.worktreeRegistry.has(input.path)) {
        control.worktreeRegistry.delete(input.path);
        return yield* new HarnessError({ message: "worktree is not a working tree" });
      }
      if (control.trackGitResources) control.worktreeRegistry.delete(input.path);
      control.removedWorktrees.push(input);
    }),
    deleteLocalBranch: Effect.fn("testHarness.deleteLocalBranch")(function* (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly force?: boolean;
    }) {
      if (control.deleteLocalBranchError !== undefined) {
        return yield* Effect.fail(control.deleteLocalBranchError as never);
      }
      if (control.deleteLocalBranchFailuresRemaining > 0) {
        control.deleteLocalBranchFailuresRemaining -= 1;
        return yield* new HarnessError({ message: "simulated delete branch failure" });
      }
      if (control.trackGitResources && !control.branchRegistry.has(input.refName)) {
        return yield* new HarnessError({
          message: `branch '${input.refName}' not found`,
        });
      }
      if (control.trackGitResources) control.branchRegistry.delete(input.refName);
      control.deletedBranches.push(input);
    }),
  };
  const fakeGit =
    control.trackGitResources ||
    control.listWorktreePathsError !== undefined ||
    control.listLocalBranchNamesError !== undefined
      ? {
          ...fakeGitBase,
          listWorktreePaths: (_cwd: string) =>
            control.listWorktreePathsError !== undefined
              ? Effect.fail(control.listWorktreePathsError as never)
              : Effect.succeed([...control.worktreeRegistry]),
          listLocalBranchNames: (_cwd: string) =>
            control.listLocalBranchNamesError !== undefined
              ? Effect.fail(control.listLocalBranchNamesError as never)
              : Effect.succeed([...control.branchRegistry]),
        }
      : fakeGitBase;

  const sqlite = SqlitePersistence.layerMemory;
  const settingsLayer = ServerSettings.layerTest({}, options?.managedPolicy);
  const realOutboxLayer = EffectOutbox.layer.pipe(Layer.provide(sqlite));
  const stores = Layer.effect(
    EffectOutbox.EffectOutboxV2,
    Effect.gen(function* () {
      const real = yield* EffectOutbox.EffectOutboxV2;
      return {
        ...real,
        get: Effect.fn("EffectOutbox.EffectOutboxV2.get")((effectId: string) =>
          Effect.suspend(() =>
            control.onOutboxGet === undefined ? Effect.void : control.onOutboxGet(effectId),
          ).pipe(Effect.andThen(real.get(effectId))),
        ),
      };
    }),
  ).pipe(Layer.provide(realOutboxLayer), Layer.provideMerge(sqlite));
  const sink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      return {
        writeWithEffects: (input: {
          readonly events: ReadonlyArray<unknown>;
          readonly effects: ReadonlyArray<EffectOutbox.PendingOrchestrationEffectV2>;
        }) => outbox.enqueue(input.effects).pipe(Effect.as([])),
      } as never;
    }),
  ).pipe(Layer.provideMerge(stores), Layer.orDie);
  const threadsLayer = Layer.succeed(
    ThreadManagementService.ThreadManagementService,
    fakeThreads as never,
  );
  const launchLayer = Layer.succeed(ThreadLaunchService.ThreadLaunchService, fakeLaunch as never);
  const gitLayer = Layer.succeed(GitVcsDriver.GitVcsDriver, fakeGit as never);
  const accessLayer = Layer.succeed(ThreadAccessPolicyPort, {
    resolveThreadAccess: Effect.fn("testHarness.resolveThreadAccess")(function* () {
      yield* Effect.void;
      return control.access;
    }),
  });
  const lockLayer = RoomWriteLock.layer;
  const setupTrackerLayer = WorktreeSetupTracker.layer;
  const infra = Layer.mergeAll(
    stores,
    sink,
    threadsLayer,
    launchLayer,
    gitLayer,
    accessLayer,
    lockLayer,
    setupTrackerLayer,
    settingsLayer,
  );
  const serviceLayer = DispatchService.layer.pipe(Layer.provideMerge(infra));
  const effectsLayer = DispatchEffects.layer.pipe(Layer.provideMerge(infra));
  const recoveryLayer = DispatchRecoveryService.layer.pipe(Layer.provideMerge(infra));
  const layer = Layer.mergeAll(infra, serviceLayer, effectsLayer, recoveryLayer);
  return { layer, sqlite };
};

export const seedDispatchRoom = Effect.fn("testHarness.seedDispatchRoom")(function* (
  input: {
    readonly roomId?: string;
    readonly projectId?: string;
    readonly workspaceRoot?: string;
    readonly routeGeneration?: number;
    readonly workspaceRoots?: ReadonlyArray<string>;
    readonly projectBinding?: "project" | "legacy";
  } = {},
) {
  const sql = yield* SqlClient.SqlClient;
  const roomId = input.roomId ?? "room-1";
  const projectId = input.projectId ?? "proj-1";
  const workspaceRoot = input.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT;
  const routeGeneration = input.routeGeneration ?? 1;
  const now = TEST_NOW;
  const roomColumns = yield* sql<{ readonly name: string }>`
    SELECT name FROM pragma_table_info('rooms')
  `;
  if (roomColumns.some((column) => column.name === "project_binding")) {
    yield* sql`
      INSERT OR REPLACE INTO rooms (
        room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
        paused, archived_at, project_binding, created_at, updated_at
      ) VALUES (
        ${roomId}, 'Room', NULL, 'User', 'mentions', 8,
        'full-access', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
        0, ${routeGeneration}, 0, 0, NULL, ${input.projectBinding ?? "project"}, ${now}, ${now}
      )
    `;
  } else {
    yield* sql`
      INSERT OR REPLACE INTO rooms (
        room_id, name, host_thread_id, human_name, reply_policy, handoff_limit,
        runtime_mode_ceiling, orchestration_json, epoch, route_generation, metadata_version,
        paused, archived_at, created_at, updated_at
      ) VALUES (
        ${roomId}, 'Room', NULL, 'User', 'mentions', 8,
        'full-access', '{"mode":"router","replyPolicy":"mentions","handoffLimit":8}',
        0, ${routeGeneration}, 0, 0, NULL, ${now}, ${now}
      )
    `;
  }
  yield* sql`
      INSERT OR REPLACE INTO projection_projects (
        project_id, title, has_custom_title, workspace_root, default_model_selection_json,
        default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json,
        tracked_folders_json, pinned_at, archived_at, created_at, updated_at, deleted_at
      ) VALUES (
        ${projectId}, 'Project', 1, ${workspaceRoot},
        '{"instanceId":"n9","model":"deepseek-chat"}',
        NULL, 0, NULL, NULL, '[]', '[]', NULL, NULL, ${now}, ${now}, NULL
      )
    `;
  yield* sql`
      INSERT OR REPLACE INTO room_folders (room_id, project_id, access, mounted_at, sort_order)
      VALUES (${roomId}, ${projectId}, 'read-write', ${now}, 0)
    `;
  for (const extraRoot of [workspaceRoot, ...(input.workspaceRoots ?? [])]) {
    void extraRoot;
  }
});

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@n9tools/contracts";
import { CurrentCaller } from "../rooms/access/RoomManagementGuard.ts";

const testCaller = {
  kind: "ws_session" as const,
  sessionId: AuthSessionId.make("ws-test-session"),
  scopes: [
    AuthOrchestrationOperateScope,
    AuthOrchestrationReadScope,
    AuthProvidersManageScope,
  ] as ReadonlyArray<AuthEnvironmentScope>,
};

export const provideTestCaller = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(CurrentCaller, testCaller));
