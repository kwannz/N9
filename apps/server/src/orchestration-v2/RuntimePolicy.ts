import {
  isRuntimeModeAbove,
  managedRuntimeModeCeilingMessage,
  ModelSelection,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "@n9tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import { minRuntimeMode } from "../rooms/memberUpgrade.ts";
import {
  READ_ONLY_SANDBOX_POLICY,
  evaluateRoomThreadAccessPolicy,
  isRealPathWithinRoot,
  resolveThreadAccessOrUnmanaged,
  type ThreadAccessResolution,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FolderTrust from "../workspace/FolderTrust.ts";
import { FOLDER_TRUST_DRIVERS } from "../workspace/projectAgentFiles.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export class RuntimePolicyResolveError extends Schema.TaggedError<RuntimePolicyResolveError>()(
  "RuntimePolicyResolveError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to resolve runtime policy for provider instance ${this.providerInstanceId} in project ${this.projectId}.`;
  }
}

/**
 * A turn would start in a mode above the policy's ceiling. The orchestrator refuses those when
 * they are dispatched; this catches the ones it never saw, such as a run resumed after a restart
 * on a thread whose mode predates the policy.
 */
export class RuntimePolicyAboveCeilingError extends Schema.TaggedError<RuntimePolicyAboveCeilingError>()(
  "RuntimePolicyAboveCeilingError",
  {
    threadId: ThreadId,
    runtimeMode: RuntimeMode,
    maxRuntimeMode: RuntimeMode,
    organization: Schema.String,
  },
) {
  override get message(): string {
    return `${managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode)} Switch this thread's mode to continue.`;
  }
}

export const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

export const RuntimePolicyV2Error = Schema.Union([
  RuntimePolicyResolveError,
  RuntimePolicyAboveCeilingError,
]);
export type RuntimePolicyV2Error = typeof RuntimePolicyV2Error.Type;

export const RuntimePolicyV2Override = Schema.Struct({
  cwd: Schema.optional(Schema.String),
  approvalPolicy: Schema.optional(Schema.Unknown),
  sandboxPolicy: Schema.optional(Schema.Unknown),
  reasoningEffort: Schema.optional(Schema.String),
});
export type RuntimePolicyV2Override = typeof RuntimePolicyV2Override.Type;

export interface RuntimePolicyV2Shape {
  readonly resolve: (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<ProviderAdapter.ProviderAdapterV2RuntimePolicy, RuntimePolicyV2Error>;
}

export class RuntimePolicyV2 extends Context.Service<RuntimePolicyV2, RuntimePolicyV2Shape>()(
  "n9/orchestration-v2/RuntimePolicy/RuntimePolicyV2",
) {}

export function providerRuntimeMode(
  runtimeMode: RuntimeMode,
  supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined,
): RuntimeMode {
  return supportedRuntimeModes === undefined ||
    supportedRuntimeModes.length === 0 ||
    supportedRuntimeModes.includes(runtimeMode)
    ? runtimeMode
    : "approval-required";
}

const resolveAllowedProjectRoots = Effect.fn("RuntimePolicyV2.resolveAllowedProjectRoots")(
  function* (
    projects: ProjectStore.ProjectStoreV2["Service"],
    access: Extract<ThreadAccessResolution, { readonly kind: "active_room_member" }>,
  ) {
    const allowedReadPaths = new Set<string>();
    const allowedWritePaths = new Set<string>();
    for (const [allowedProjectId, mode] of access.allowedFolders) {
      const allowedProject = yield* projects
        .get(allowedProjectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(allowedProject)) {
        allowedReadPaths.add(allowedProject.value.workspaceRoot);
        if (mode === "read-write") {
          allowedWritePaths.add(allowedProject.value.workspaceRoot);
        }
      }
    }
    return { allowedReadPaths, allowedWritePaths };
  },
);

const filterWorkspaceForRoomMember = (input: {
  readonly access: ThreadAccessResolution;
  readonly isReadOnlyOrZeroFolder: boolean;
  readonly rawWorkspace: ProviderAdapter.ProviderAdapterV2RuntimeWorkspace | undefined;
  readonly allowedReadPaths: ReadonlySet<string>;
  readonly allowedWritePaths: ReadonlySet<string>;
}): ProviderAdapter.ProviderAdapterV2RuntimeWorkspace | undefined => {
  const { access, isReadOnlyOrZeroFolder, rawWorkspace, allowedReadPaths, allowedWritePaths } =
    input;
  if (access.kind !== "active_room_member" || rawWorkspace === undefined) {
    return rawWorkspace;
  }
  if (isReadOnlyOrZeroFolder || access.allowedFolders.size === 0) {
    return undefined;
  }
  const readRoots = Array.from(allowedReadPaths);
  const writeRoots = Array.from(allowedWritePaths);
  const filteredFolders = rawWorkspace.folders.filter((folder) =>
    readRoots.some((root) => isRealPathWithinRoot(folder.path, root)),
  );
  const filteredExtraRoots = rawWorkspace.extraRoots.filter((extra) =>
    writeRoots.some((root) => isRealPathWithinRoot(extra, root)),
  );
  return filteredFolders.length === 0 && filteredExtraRoots.length === 0
    ? undefined
    : { folders: filteredFolders, extraRoots: filteredExtraRoots };
};

const assertWorktreeContainedForRoomMember = (input: {
  readonly access: ThreadAccessResolution;
  readonly thread: OrchestrationV2AppThread;
  readonly providerInstanceId: ProviderInstanceId;
  readonly authorizedRoot: string | undefined;
}): Effect.Effect<string | undefined, RuntimePolicyResolveError> => {
  const { access, thread, providerInstanceId, authorizedRoot } = input;
  if (access.kind !== "active_room_member") {
    return Effect.undefined;
  }
  if (access.isScratchZeroFolder) {
    const scratchDir = access.scratchDir?.trim();
    if (scratchDir === undefined || scratchDir.length === 0) {
      return Effect.fail(
        new RuntimePolicyResolveError({
          projectId: thread.projectId,
          providerInstanceId,
          cause: `Thread ${thread.id} is a 0-folder room member without an isolated scratchDir.`,
        }),
      );
    }
    if (thread.worktreePath !== null && !isRealPathWithinRoot(thread.worktreePath, scratchDir)) {
      return Effect.fail(
        new RuntimePolicyResolveError({
          projectId: thread.projectId,
          providerInstanceId,
          cause: `Thread ${thread.id} worktreePath '${thread.worktreePath}' escapes authorized room root.`,
        }),
      );
    }
    return Effect.succeed(thread.worktreePath ?? scratchDir);
  }
  if (thread.worktreePath === null) {
    return Effect.undefined;
  }
  if (authorizedRoot === undefined || !isRealPathWithinRoot(thread.worktreePath, authorizedRoot)) {
    return Effect.fail(
      new RuntimePolicyResolveError({
        projectId: thread.projectId,
        providerInstanceId,
        cause: `Thread ${thread.id} worktreePath '${thread.worktreePath}' escapes authorized room root.`,
      }),
    );
  }
  return Effect.undefined;
};

/** Lays the policy's ceiling over another runtime policy, as `layerFromProjectStore` does. */
export const layerEnforcingCeiling: Layer.Layer<
  RuntimePolicyV2,
  never,
  RuntimePolicyV2 | ServerSettings.ServerSettingsService
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const base = yield* RuntimePolicyV2;
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    const maybeProjects = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolveWithinCeiling")(function* (input) {
        const access = yield* resolveThreadAccessOrUnmanaged(input.thread.id);
        const evaluated = evaluateRoomThreadAccessPolicy({
          access,
          threadId: input.thread.id,
          projectId: input.thread.projectId,
          managedMaxRuntimeMode: managedPolicy?.limits?.maxRuntimeMode,
          managedOrganization: managedPolicy?.organization,
        });
        if (evaluated.kind === "denied") {
          return yield* new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: evaluated.message,
          });
        }
        if (
          evaluated.maxRuntimeMode !== undefined &&
          evaluated.organization !== undefined &&
          isRuntimeModeAbove(input.thread.runtimeMode, evaluated.maxRuntimeMode)
        ) {
          return yield* new RuntimePolicyAboveCeilingError({
            threadId: input.thread.id,
            runtimeMode: input.thread.runtimeMode,
            maxRuntimeMode: evaluated.maxRuntimeMode,
            organization: evaluated.organization,
          });
        }

        let authorizedProjectRoot: string | undefined;
        let allowedReadPaths: ReadonlySet<string> = new Set();
        let allowedWritePaths: ReadonlySet<string> = new Set();
        if (access.kind === "active_room_member" && Option.isSome(maybeProjects)) {
          const projects = maybeProjects.value;
          if (!access.isScratchZeroFolder) {
            const project = yield* projects
              .get(input.thread.projectId)
              .pipe(Effect.orElseSucceed(() => Option.none()));
            authorizedProjectRoot = Option.isSome(project)
              ? project.value.workspaceRoot
              : undefined;
          }
          const roots = yield* resolveAllowedProjectRoots(projects, access);
          allowedReadPaths = roots.allowedReadPaths;
          allowedWritePaths = roots.allowedWritePaths;
        }

        const lockedScratchCwd = yield* assertWorktreeContainedForRoomMember({
          access,
          thread: input.thread,
          providerInstanceId: input.modelSelection.instanceId,
          authorizedRoot: authorizedProjectRoot,
        });

        const resolved = yield* base.resolve(input);
        if (evaluated.kind !== "allowed") return resolved;

        const filteredWorkspace = filterWorkspaceForRoomMember({
          access,
          isReadOnlyOrZeroFolder: evaluated.isReadOnlyOrZeroFolder,
          rawWorkspace: resolved.workspace,
          allowedReadPaths,
          allowedWritePaths,
        });
        const clampedRuntimeMode = minRuntimeMode(resolved.runtimeMode, evaluated.maxRuntimeMode);
        const clampedMaxRuntimeMode = minRuntimeMode(
          evaluated.maxRuntimeMode,
          resolved.maxRuntimeMode,
        );
        const {
          workspace: _omittedWorkspace,
          approvalPolicy: _omittedApprovalPolicy,
          ...restResolved
        } = resolved;
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...restResolved,
          ...(lockedScratchCwd === undefined ? {} : { cwd: lockedScratchCwd }),
          runtimeMode: clampedRuntimeMode,
          maxRuntimeMode: clampedMaxRuntimeMode,
          ...(evaluated.isReadOnlyOrZeroFolder
            ? { sandboxPolicy: READ_ONLY_SANDBOX_POLICY }
            : _omittedApprovalPolicy === undefined
              ? {}
              : { approvalPolicy: _omittedApprovalPolicy }),
          ...(filteredWorkspace === undefined || filteredWorkspace.folders.length === 0
            ? {}
            : { workspace: filteredWorkspace }),
        });
      }),
    });
  }),
);

export const layerFromProjectStore: Layer.Layer<
  RuntimePolicyV2,
  never,
  | ProjectStore.ProjectStoreV2
  | FolderTrust.FolderTrust
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ServerSettings.ServerSettingsService
  | WorkspaceFolders.WorkspaceFolders
> = Layer.effect(
  RuntimePolicyV2,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const folderTrust = yield* FolderTrust.FolderTrust;
    const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
    const providerInstances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    /** Agents load the settings of every folder they are given, so one untrusted folder counts for all. */
    const readUntrustedFolder = Effect.fnUntraced(function* (input: {
      readonly driver: string | undefined;
      readonly cwd: string;
      readonly extraRoots: ReadonlyArray<string>;
    }) {
      const { driver, cwd, extraRoots } = input;
      // An instance nobody can name yet is opened by whatever driver it turns out to have.
      if (driver !== undefined && !FOLDER_TRUST_DRIVERS.has(driver)) return undefined;
      const folders = yield* Effect.forEach([cwd, ...extraRoots], (folder) =>
        folderTrust.read(folder).pipe(
          Effect.map(({ state, files }) => ({
            trusted: FolderTrust.isTrustedState(state),
            files: files
              .filter(({ drivers }) => driver === undefined || drivers.includes(driver))
              .map((file) => (folder === cwd ? file.path : `${folder}/${file.path}`)),
          })),
        ),
      );
      // A folder that brings nothing is worked in as ever: an agent kept from it would lose the
      // user's own hooks, instructions and servers there for no gain.
      if (!folders.some(({ trusted, files }) => !trusted && files.length > 0)) return undefined;
      // The agent then leaves out the settings of every folder, a trusted main one included.
      return { files: folders.flatMap(({ files }) => files) };
    });
    // The same ceiling the orchestrator enforces, fixed for the server's life.
    const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
    return RuntimePolicyV2.of({
      resolve: Effect.fn("RuntimePolicyV2.resolve")(function* (input) {
        const access = yield* resolveThreadAccessOrUnmanaged(input.thread.id);
        const evaluated = evaluateRoomThreadAccessPolicy({
          access,
          threadId: input.thread.id,
          projectId: input.thread.projectId,
          managedMaxRuntimeMode: managedPolicy?.limits?.maxRuntimeMode,
          managedOrganization: managedPolicy?.organization,
        });
        if (evaluated.kind === "denied") {
          return yield* new RuntimePolicyResolveError({
            projectId: input.thread.projectId,
            providerInstanceId: input.modelSelection.instanceId,
            cause: evaluated.message,
          });
        }
        if (
          evaluated.maxRuntimeMode !== undefined &&
          evaluated.organization !== undefined &&
          isRuntimeModeAbove(input.thread.runtimeMode, evaluated.maxRuntimeMode)
        ) {
          return yield* new RuntimePolicyAboveCeilingError({
            threadId: input.thread.id,
            runtimeMode: input.thread.runtimeMode,
            maxRuntimeMode: evaluated.maxRuntimeMode,
            organization: evaluated.organization,
          });
        }

        const maxRuntimeMode = evaluated.maxRuntimeMode;
        const isReadOnlyOrZeroFolder =
          evaluated.kind === "allowed" && evaluated.isReadOnlyOrZeroFolder;

        const instance = yield* providerInstances.getInstance(input.modelSelection.instanceId);
        const supportedRuntimeModes =
          instance === undefined
            ? undefined
            : (yield* instance.snapshot.getSnapshot).supportedRuntimeModes;

        let projectRoot: string | undefined;
        if (!(access.kind === "active_room_member" && access.isScratchZeroFolder)) {
          const resolvedProject = yield* projects.get(input.thread.projectId).pipe(
            Effect.mapError(
              (cause) =>
                new RuntimePolicyResolveError({
                  projectId: input.thread.projectId,
                  providerInstanceId: input.modelSelection.instanceId,
                  cause,
                }),
            ),
          );
          if (Option.isNone(resolvedProject)) {
            if (input.thread.worktreePath === null || access.kind === "active_room_member") {
              return yield* new RuntimePolicyResolveError({
                projectId: input.thread.projectId,
                providerInstanceId: input.modelSelection.instanceId,
                cause: "Project not found.",
              });
            }
          } else {
            projectRoot = resolvedProject.value.workspaceRoot;
          }
        }

        const lockedScratchCwd = yield* assertWorktreeContainedForRoomMember({
          access,
          thread: input.thread,
          providerInstanceId: input.modelSelection.instanceId,
          authorizedRoot: projectRoot,
        });

        const cwd = lockedScratchCwd ?? input.thread.worktreePath ?? projectRoot!;

        // The turn can still run in its own cwd, as a single-folder thread does.
        const rawWorkspace = yield* workspaceFolders
          .forThread({
            projectId: input.thread.projectId,
            worktreePath: input.thread.worktreePath,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not resolve the thread's tracked folders.", cause).pipe(
                Effect.as(undefined),
              ),
            ),
          );
        let workspace: ProviderAdapter.ProviderAdapterV2RuntimeWorkspace | undefined = rawWorkspace;
        if (access.kind === "active_room_member" && rawWorkspace !== undefined) {
          const { allowedReadPaths, allowedWritePaths } = yield* resolveAllowedProjectRoots(
            projects,
            access,
          );
          workspace = filterWorkspaceForRoomMember({
            access,
            isReadOnlyOrZeroFolder,
            rawWorkspace,
            allowedReadPaths,
            allowedWritePaths,
          });
        }

        const resolvedRuntimeMode = providerRuntimeMode(
          maxRuntimeMode === undefined
            ? input.thread.runtimeMode
            : minRuntimeMode(input.thread.runtimeMode, maxRuntimeMode),
          supportedRuntimeModes,
        );
        const untrustedFolder = yield* readUntrustedFolder({
          driver: instance?.driverKind,
          cwd,
          extraRoots: workspace?.extraRoots ?? [],
        });
        return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: resolvedRuntimeMode,
          interactionMode: input.thread.interactionMode,
          cwd,
          ...(maxRuntimeMode === undefined ? {} : { maxRuntimeMode }),
          ...(isReadOnlyOrZeroFolder ? { sandboxPolicy: READ_ONLY_SANDBOX_POLICY } : {}),
          ...(workspace === undefined || workspace.folders.length === 0 ? {} : { workspace }),
          ...(untrustedFolder === undefined ? {} : { untrustedFolder }),
        });
      }),
    });
  }),
);

/**
 * Whether a session's agent may load what its folder brings. One opened with that access must not
 * serve a turn without it: agents read these settings when they start, and some while they run.
 */
export type FolderAccess = "loads" | "withheld";
export const folderAccess = (
  policy: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "untrustedFolder">,
): FolderAccess => (policy.untrustedFolder === undefined ? "loads" : "withheld");

export function layerWithOverride(
  override: RuntimePolicyV2Override,
): Layer.Layer<RuntimePolicyV2, never, RuntimePolicyV2> {
  return Layer.effect(
    RuntimePolicyV2,
    Effect.gen(function* () {
      const base = yield* RuntimePolicyV2;
      return {
        resolve: (input) =>
          base.resolve(input).pipe(
            Effect.map((policy) =>
              ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                ...policy,
                ...(override.cwd === undefined ? {} : { cwd: override.cwd }),
                ...(override.approvalPolicy === undefined
                  ? {}
                  : { approvalPolicy: override.approvalPolicy }),
                ...(override.sandboxPolicy === undefined
                  ? {}
                  : { sandboxPolicy: override.sandboxPolicy }),
                ...(override.reasoningEffort === undefined
                  ? {}
                  : { reasoningEffort: override.reasoningEffort }),
              }),
            ),
          ),
      } satisfies RuntimePolicyV2Shape;
    }),
  );
}
