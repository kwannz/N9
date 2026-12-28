import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  type ServerProvider,
  ThreadId,
  type FolderTrust as FolderTrustView,
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  ProviderDriverKind,
} from "@n9tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as fc from "fast-check";

import type { ProviderInstance } from "@n9tools/provider-core/server/driver";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as FolderTrust from "../workspace/FolderTrust.ts";
import { FOLDER_TRUST_DRIVERS } from "../workspace/projectAgentFiles.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    driverKind: ProviderDriverKind.make(String(instanceId)),
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = Layer.mock(WorkspaceFolders.WorkspaceFolders)({
  forThread: (input) =>
    Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace),
});

/** What a test says about a folder; every other one is trusted. */
const folderTrustByPath = new Map<string, FolderTrustView>();

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  layerWorkspaceFolders: Layer.Layer<WorkspaceFolders.WorkspaceFolders> = layerWorkspaceFoldersTest,
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(
      Layer.mock(FolderTrust.FolderTrust)({
        read: (cwd) =>
          Effect.sync(
            () => folderTrustByPath.get(cwd) ?? { folder: cwd, state: "trusted", files: [] },
          ),
      }),
    ),
    Layer.provide(ServerSettings.layerTest({}, policy)),
    Layer.provide(layerWorkspaceFolders),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectStore.ProjectStoreV2)({
        get: () =>
          Effect.succeedSome({
            projectId,
            title: "Project",
            workspaceRoot: "/project-root",
            defaultModelSelection: null,
            defaultThreadEnvMode: null,
            hasCustomTitle: false,
            autoPull: false,
            faviconPath: null,
            projectIcon: null,
            scripts: [],
            trackedFolders: [],
            pinnedAt: null,
            archivedAt: null,
            createdAt: "2026-06-21T00:00:00.000Z",
            updatedAt: "2026-06-21T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);
const layerTaskFolderPolicy = layerWithPolicy(
  undefined,
  WorkspaceFolders.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerTaskFolderStore,
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              projectId,
              workspaceRoot: "/project-root",
              trackedFolders: [{ name: "api", path: "/tracked/api" }],
            } as never),
        }),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
).pipe(Layer.provideMerge(layerTaskFolderStore));

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});

const folderState = fc.record({
  state: fc.constantFrom(
    "trusted" as const,
    "in-use" as const,
    "undecided" as const,
    "declined" as const,
  ),
  hasFiles: fc.boolean(),
});

it.layer(layerTest)("RuntimePolicyV2 in folders nobody trusted", (it) => {
  it.effect("withholds an untrusted folder's settings however the thread was started", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const reached = new Set<string>();
      const check = Effect.fnUntraced(function* ([entry, driver, own, extra]: readonly [
        {
          readonly createdBy: OrchestrationV2AppThread["createdBy"];
          readonly creationSource: OrchestrationV2AppThread["creationSource"];
          readonly relationshipToParent: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
          readonly runtimeMode: RuntimeMode;
          readonly linked: boolean;
          readonly worktreePath: string | null;
        },
        string,
        { readonly state: FolderTrustView["state"]; readonly hasFiles: boolean },
        { readonly state: FolderTrustView["state"]; readonly hasFiles: boolean },
      ]) {
        const { linked, relationshipToParent, ...fields } = entry;
        const base = makeThread({ now, ...entry });
        const cwd = entry.worktreePath ?? "/project-root";
        folderTrustByPath.clear();
        for (const [path, { state, hasFiles }] of [
          [cwd, own],
          ["/elsewhere/docs", extra],
        ] as const)
          folderTrustByPath.set(path, {
            folder: path,
            state,
            files: hasFiles ? [{ path: ".settings", drivers: [...FOLDER_TRUST_DRIVERS] }] : [],
          });
        const resolved = yield* policy.resolve({
          thread: {
            ...base,
            ...fields,
            lineage: { ...base.lineage, relationshipToParent },
            ...(linked
              ? { linkOrigin: { sessionId: "peer", label: "Peer", access: "full-access" as const } }
              : {}),
          } as OrchestrationV2AppThread,
          modelSelection: { instanceId: ProviderInstanceId.make(driver), model: "test-model" },
        });
        const isTrusted = ({ state }: { readonly state: FolderTrustView["state"] }) =>
          state === "trusted" || state === "in-use";
        // A worktree thread is not given the tracked folder the project root one is.
        const reachesExtra = entry.worktreePath === null;
        const present = [
          ...(own.hasFiles ? [{ path: ".settings", trusted: isTrusted(own) }] : []),
          ...(reachesExtra && extra.hasFiles
            ? [{ path: "/elsewhere/docs/.settings", trusted: isTrusted(extra) }]
            : []),
        ];
        const mustWithhold =
          FOLDER_TRUST_DRIVERS.has(driver) && present.some(({ trusted }) => !trusted);
        // Isolation covers every folder, so what a trusted one loses is named too.
        const withheld = present.map(({ path }) => path);
        reached.add(`${String(mustWithhold)}:${withheld.length}`);
        if (!own.hasFiles && !extra.hasFiles) reached.add(`plain:${String(mustWithhold)}`);
        assert.deepStrictEqual(
          resolved.untrustedFolder,
          mustWithhold ? { files: withheld } : undefined,
        );
      });
      const samples = fc.sample(
        fc.tuple(
          fc.record({
            createdBy: fc.constantFrom(...OrchestrationV2Actor.literals),
            creationSource: fc.constantFrom(...OrchestrationV2CreationSource.literals),
            relationshipToParent: fc.constantFrom(null, "fork" as const, "subagent" as const),
            runtimeMode: fc.constantFrom(...RuntimeMode.literals),
            linked: fc.boolean(),
            worktreePath: fc.constantFrom(null, "/worktrees/one"),
          }),
          fc.constantFrom(...FOLDER_TRUST_DRIVERS, "codex"),
          folderState,
          folderState,
        ),
        { numRuns: 400, seed: 20261227 },
      );
      yield* Effect.forEach(samples, check, { discard: true });
      folderTrustByPath.clear();
      for (const outcome of ["false:1", "true:1", "true:2", "plain:false"])
        assert.isTrue(reached.has(outcome), `never reached ${outcome}`);
    }),
  );
});
