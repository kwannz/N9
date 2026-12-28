import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RoomId,
  RoomMemberInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type RuntimeMode,
  type ServerProvider,
} from "@n9tools/contracts";
import * as ProviderAdapter from "@n9tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@n9tools/provider-core/server/driver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as CodexSchema from "effect-codex-app-server/schema";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import {
  READ_ONLY_SANDBOX_POLICY,
  ThreadAccessPolicyPort,
  evaluateRoomThreadAccessPolicy,
  isPathWithinRoot,
  type ThreadAccessPolicyPortShape,
  type ThreadAccessResolution,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as FolderTrust from "../workspace/FolderTrust.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ClaudeAdapterV2 from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const decodeCodexSandboxPolicy = Schema.decodeUnknownOption(
  CodexSchema.V2TurnStartParams__SandboxPolicy,
);

const projectAllowed = ProjectId.make("proj-allowed");
const projectReadOnly = ProjectId.make("proj-readonly");
const projectDisallowed = ProjectId.make("proj-disallowed");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.1-codex",
};

const makeAppThread = (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly worktreePath?: string | null;
  readonly now: DateTime.Utc;
}): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: input.id,
  projectId: input.projectId,
  title: "Policy test thread",
  providerInstanceId,
  modelSelection,
  runtimeMode: input.runtimeMode,
  interactionMode: "default",
  branch: null,
  worktreePath: input.worktreePath ?? null,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: input.id,
  },
  forkedFrom: null,
  createdAt: input.now,
  updatedAt: input.now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const makeProjectStoreLayer = () => {
  const roots = new Map<ProjectId, string>([
    [projectAllowed, "/workspace/allowed"],
    [projectReadOnly, "/workspace/readonly"],
    [projectDisallowed, "/workspace/disallowed"],
  ]);

  return Layer.succeed(ProjectStore.ProjectStoreV2, {
    apply: () => Effect.void,
    get: (id) => {
      const root = roots.get(id);
      return Effect.succeed(
        root === undefined
          ? Option.none()
          : Option.some({
              projectId: id,
              title: String(id),
              hasCustomTitle: false,
              workspaceRoot: root,
              defaultModelSelection: null,
              defaultThreadEnvMode: null,
              autoPull: false,
              faviconPath: null,
              projectIcon: null,
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
      );
    },
    list: () => Effect.succeed([]),
    findActiveByWorkspaceRoot: () => Effect.succeedNone,
    getShell: () => Effect.succeedNone,
    listShells: () => Effect.succeed([]),
  });
};

const makeRuntimePolicyLayer = () => {
  const workspaceFoldersLayer = Layer.succeed(WorkspaceFolders.WorkspaceFolders, {
    forThread: () =>
      Effect.succeed({
        folders: [
          { name: "allowed-repo", path: "/workspace/allowed/repoA", isGitRepository: true },
          { name: "readonly-docs", path: "/workspace/readonly/docs", isGitRepository: false },
          { name: "disallowed", path: "/workspace/disallowed/sub", isGitRepository: false },
        ],
        extraRoots: [
          "/workspace/allowed/repoA",
          "/workspace/readonly/docs",
          "/workspace/disallowed/sub",
        ],
      }),
    submodules: () => Effect.succeed([]),
    list: () => Effect.die("unused"),
    scan: () => Effect.die("unused"),
  });

  const providerSnapshot: Pick<ServerProvider, "supportedRuntimeModes"> = {
    supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
  };

  return RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(
      Layer.succeed(FolderTrust.FolderTrust, {
        read: (cwd) => Effect.succeed({ folder: cwd, state: "trusted", files: [] }),
        isTrusted: () => Effect.succeed(true),
        keepSeparate: () => Effect.void,
      }),
    ),
    Layer.provide(ServerSettings.layerTest({})),
    Layer.provide(workspaceFoldersLayer),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: () =>
          Effect.succeed({
            snapshot: {
              getSnapshot: Effect.succeed(providerSnapshot as unknown as ServerProvider),
            },
          } as ProviderInstance),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(makeProjectStoreLayer()),
  );
};

describe("ThreadAccessPolicyPort RuntimePolicyV2 enforcement", () => {
  it.effect(
    "decodes { type: 'readOnly' } in Codex/Claude, preserves nested tracked folders, and blocks revoked projects and escaping worktreePaths",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

        expect(isPathWithinRoot("/workspace/allowed/repoA", "/workspace/allowed")).toBe(true);
        expect(isPathWithinRoot("/workspace/allowed-other", "/workspace/allowed")).toBe(false);

        const tombstonedThread = makeAppThread({
          id: ThreadId.make("thread:tombstoned"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          now,
        });
        const rwMemberThread = makeAppThread({
          id: ThreadId.make("thread:rw-member"),
          projectId: projectAllowed,
          runtimeMode: "auto-accept-edits",
          worktreePath: "/workspace/allowed/worktrees/wt-1",
          now,
        });
        const escapingWorktreeThread = makeAppThread({
          id: ThreadId.make("thread:escaping-wt"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: "/workspace/disallowed/wt-escape",
          now,
        });
        const revokedProjectThread = makeAppThread({
          id: ThreadId.make("thread:revoked-project"),
          projectId: projectDisallowed,
          runtimeMode: "approval-required",
          now,
        });
        const roMemberThread = makeAppThread({
          id: ThreadId.make("thread:ro-member"),
          projectId: projectReadOnly,
          runtimeMode: "approval-required",
          now,
        });
        const zeroFolderThread = makeAppThread({
          id: ThreadId.make("thread:zero-folder"),
          projectId: projectDisallowed,
          runtimeMode: "approval-required",
          worktreePath: "/tmp/scratch/thread-zero/sub",
          now,
        });
        const zeroFolderEscapeThread = makeAppThread({
          id: ThreadId.make("thread:zero-escape"),
          projectId: projectDisallowed,
          runtimeMode: "approval-required",
          worktreePath: "/tmp/scratch/other-thread",
          now,
        });

        const resolutions = new Map<ThreadId, ThreadAccessResolution>([
          [
            tombstonedThread.id,
            {
              kind: "tombstoned",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:1"),
            },
          ],
          [
            rwMemberThread.id,
            {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:2"),
              effectiveRuntimeModeCeiling: "auto-accept-edits",
              hostThreadRuntimeMode: "auto-accept-edits",
              allowedFolders: new Map([
                [projectAllowed, "read-write"],
                [projectReadOnly, "read-only"],
              ]),
              isScratchZeroFolder: false,
              boundProjectId: projectAllowed,
              allowMcp: true,
            },
          ],
          [
            escapingWorktreeThread.id,
            {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:2"),
              effectiveRuntimeModeCeiling: "auto-accept-edits",
              hostThreadRuntimeMode: "auto-accept-edits",
              allowedFolders: new Map([[projectAllowed, "read-write"]]),
              isScratchZeroFolder: false,
              boundProjectId: projectAllowed,
              allowMcp: true,
            },
          ],
          [
            revokedProjectThread.id,
            {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:2"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "full-access",
              allowedFolders: new Map([[projectAllowed, "read-write"]]),
              isScratchZeroFolder: false,
              boundProjectId: projectDisallowed,
              allowMcp: true,
            },
          ],
          [
            roMemberThread.id,
            {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:3"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "full-access",
              allowedFolders: new Map([[projectReadOnly, "read-only"]]),
              isScratchZeroFolder: false,
              boundProjectId: projectReadOnly,
              allowMcp: true,
            },
          ],
          [
            zeroFolderThread.id,
            {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:4"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "full-access",
              allowedFolders: new Map(),
              isScratchZeroFolder: true,
              boundProjectId: projectDisallowed,
              scratchDir: "/tmp/scratch/thread-zero",
              allowMcp: false,
            },
          ],
          [
            zeroFolderEscapeThread.id,
            {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:4"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "full-access",
              allowedFolders: new Map(),
              isScratchZeroFolder: true,
              boundProjectId: projectDisallowed,
              scratchDir: "/tmp/scratch/thread-zero",
              allowMcp: false,
            },
          ],
        ]);

        const port: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) =>
            Effect.succeed(resolutions.get(threadId) ?? { kind: "unmanaged" }),
        };

        // Tombstoned, revoked project, and escaping worktreePaths all fail closed.
        const tombstonedError = yield* policy
          .resolve({ thread: tombstonedThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(tombstonedError._tag).toBe("RuntimePolicyResolveError");

        const revokedError = yield* policy
          .resolve({ thread: revokedProjectThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(revokedError._tag).toBe("RuntimePolicyResolveError");

        const escapeError = yield* policy
          .resolve({ thread: escapingWorktreeThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(escapeError._tag).toBe("RuntimePolicyResolveError");

        const zeroEscapeError = yield* policy
          .resolve({ thread: zeroFolderEscapeThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(zeroEscapeError._tag).toBe("RuntimePolicyResolveError");

        // Nested tracked folders inside allowed roots are preserved; read-only & disallowed write roots are stripped.
        const rwResolved = yield* policy
          .resolve({ thread: rwMemberThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port));
        expect(rwResolved.maxRuntimeMode).toBe("auto-accept-edits");
        expect(rwResolved.workspace?.extraRoots).toEqual(["/workspace/allowed/repoA"]);
        expect(rwResolved.workspace?.folders.map((f) => f.path)).toEqual([
          "/workspace/allowed/repoA",
          "/workspace/readonly/docs",
        ]);

        // Read-only mount emits { type: "readOnly" } with NO approvalPolicy: "on-request",
        // and decodes cleanly in both Codex and Claude adapters.
        const roResolved = yield* policy
          .resolve({ thread: roMemberThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port));
        expect(roResolved.maxRuntimeMode).toBe("approval-required");
        expect(roResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);
        expect(roResolved.approvalPolicy).toBeUndefined();
        expect(roResolved.workspace).toBeUndefined();

        const codexDecoded = decodeCodexSandboxPolicy(roResolved.sandboxPolicy);
        expect(Option.isSome(codexDecoded)).toBe(true);
        expect(Option.getOrUndefined(codexDecoded)).toEqual({ type: "readOnly" });

        const claudePolicy = ClaudeAdapterV2.claudeRuntimeQueryPolicyForRuntimePolicy(roResolved);
        expect(claudePolicy.permissionMode).toBe("dontAsk");
        expect(claudePolicy.tools).toEqual(["Read", "Glob", "Grep"]);

        // 0-folder scratch pins cwd inside scratchDir, uses { type: "readOnly" }, and decodes in Claude/Codex.
        const zeroResolved = yield* policy
          .resolve({ thread: zeroFolderThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port));
        expect(zeroResolved.cwd).toBe("/tmp/scratch/thread-zero/sub");
        expect(zeroResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);
        expect(zeroResolved.approvalPolicy).toBeUndefined();
        expect(zeroResolved.workspace).toBeUndefined();

        // 0-folder without scratchDir (undefined or whitespace) + worktreePath: null fails closed for both
        // authorized and unauthorized projectIds, never falling back to project.workspaceRoot.
        const zeroMissingScratchDisallowed = makeAppThread({
          id: ThreadId.make("thread:zero-missing-scratch-disallowed"),
          projectId: projectDisallowed,
          runtimeMode: "approval-required",
          worktreePath: null,
          now,
        });
        const zeroMissingScratchAllowed = makeAppThread({
          id: ThreadId.make("thread:zero-missing-scratch-allowed"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: null,
          now,
        });
        const zeroBlankScratch = makeAppThread({
          id: ThreadId.make("thread:zero-blank-scratch"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: null,
          now,
        });
        const zeroNullWorktreeWithScratch = makeAppThread({
          id: ThreadId.make("thread:zero-null-wt-with-scratch"),
          projectId: projectDisallowed,
          runtimeMode: "approval-required",
          worktreePath: null,
          now,
        });
        const zeroMissingScratchPort: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) => {
            if (
              threadId === zeroMissingScratchDisallowed.id ||
              threadId === zeroMissingScratchAllowed.id
            ) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:zero-missing"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map(),
                isScratchZeroFolder: true,
                boundProjectId:
                  threadId === zeroMissingScratchAllowed.id ? projectAllowed : projectDisallowed,
                allowMcp: false,
              });
            }
            if (threadId === zeroBlankScratch.id) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:zero-blank"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map(),
                isScratchZeroFolder: true,
                boundProjectId: projectAllowed,
                scratchDir: "   ",
                allowMcp: false,
              });
            }
            if (threadId === zeroNullWorktreeWithScratch.id) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:zero-ok"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map(),
                isScratchZeroFolder: true,
                boundProjectId: projectDisallowed,
                scratchDir: "/tmp/scratch/thread-zero-null",
                allowMcp: false,
              });
            }
            return port.resolveThreadAccess(threadId);
          },
        };
        for (const thread of [
          zeroMissingScratchDisallowed,
          zeroMissingScratchAllowed,
          zeroBlankScratch,
        ]) {
          const err = yield* policy
            .resolve({ thread, modelSelection })
            .pipe(
              Effect.provideService(ThreadAccessPolicyPort, zeroMissingScratchPort),
              Effect.flip,
            );
          expect(err._tag).toBe("RuntimePolicyResolveError");
        }
        const zeroNullWtResolved = yield* policy
          .resolve({ thread: zeroNullWorktreeWithScratch, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, zeroMissingScratchPort));
        expect(zeroNullWtResolved.cwd).toBe("/tmp/scratch/thread-zero-null");
        expect(zeroNullWtResolved.workspace).toBeUndefined();
        expect(zeroNullWtResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);
        expect(zeroNullWtResolved.approvalPolicy).toBeUndefined();

        // resolveThreadAccess defect fails closed rather than falling back to unmanaged.
        const throwingPort: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: () => Effect.die(new Error("policy store unavailable")),
        };
        const defectExit = yield* policy
          .resolve({ thread: rwMemberThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, throwingPort), Effect.exit);
        expect(Exit.isFailure(defectExit)).toBe(true);
      }).pipe(Effect.provide(makeRuntimePolicyLayer())),
  );

  it.effect(
    "enforces revoked projects, { type: 'readOnly' }, and workspace filtering in layerEnforcingCeiling",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

        const roThread = makeAppThread({
          id: ThreadId.make("thread:ceiling-ro"),
          projectId: projectReadOnly,
          runtimeMode: "approval-required",
          now,
        });
        const revokedThread = makeAppThread({
          id: ThreadId.make("thread:ceiling-revoked"),
          projectId: projectDisallowed,
          runtimeMode: "approval-required",
          now,
        });

        const port: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) =>
            Effect.succeed(
              threadId === roThread.id || threadId === revokedThread.id
                ? {
                    kind: "active_room_member",
                    roomId: RoomId.make("room-1"),
                    instanceId: RoomMemberInstanceId.make("rmi:ceiling"),
                    effectiveRuntimeModeCeiling: "full-access",
                    hostThreadRuntimeMode: "full-access",
                    allowedFolders: new Map([[projectReadOnly, "read-only"]]),
                    isScratchZeroFolder: false,
                    boundProjectId: threadId === roThread.id ? projectReadOnly : projectDisallowed,
                    allowMcp: true,
                  }
                : { kind: "unmanaged" },
            ),
        };

        const roResolved = yield* policy
          .resolve({ thread: roThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port));
        expect(roResolved.maxRuntimeMode).toBe("approval-required");
        expect(roResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);
        expect(roResolved.approvalPolicy).toBeUndefined();
        expect(roResolved.workspace).toBeUndefined();

        const revokedError = yield* policy
          .resolve({ thread: revokedThread, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(revokedError._tag).toBe("RuntimePolicyResolveError");

        // 0-folder in layerEnforcingCeiling: missing scratchDir fails closed, valid scratchDir locks cwd
        // (never passing through base's cwd), contained worktreePath succeeds, escaping worktreePath fails closed.
        const ceilingZeroMissing = makeAppThread({
          id: ThreadId.make("thread:ceiling-zero-missing"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: null,
          now,
        });
        const ceilingZeroNullWt = makeAppThread({
          id: ThreadId.make("thread:ceiling-zero-null-wt"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: null,
          now,
        });
        const ceilingZeroSubWt = makeAppThread({
          id: ThreadId.make("thread:ceiling-zero-sub-wt"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: "/tmp/scratch/ceiling-zero/sub",
          now,
        });
        const ceilingZeroEscapeWt = makeAppThread({
          id: ThreadId.make("thread:ceiling-zero-escape-wt"),
          projectId: projectAllowed,
          runtimeMode: "approval-required",
          worktreePath: "/tmp/scratch/other",
          now,
        });

        const ceilingZeroPort: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) => {
            if (threadId === ceilingZeroMissing.id) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:ceiling-zero-missing"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map(),
                isScratchZeroFolder: true,
                boundProjectId: projectAllowed,
                allowMcp: false,
              });
            }
            if (
              threadId === ceilingZeroNullWt.id ||
              threadId === ceilingZeroSubWt.id ||
              threadId === ceilingZeroEscapeWt.id
            ) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:ceiling-zero"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map(),
                isScratchZeroFolder: true,
                boundProjectId: projectAllowed,
                scratchDir: "/tmp/scratch/ceiling-zero",
                allowMcp: false,
              });
            }
            return port.resolveThreadAccess(threadId);
          },
        };

        const ceilingZeroMissingErr = yield* policy
          .resolve({ thread: ceilingZeroMissing, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, ceilingZeroPort), Effect.flip);
        expect(ceilingZeroMissingErr._tag).toBe("RuntimePolicyResolveError");

        const ceilingZeroNullResolved = yield* policy
          .resolve({ thread: ceilingZeroNullWt, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, ceilingZeroPort));
        expect(ceilingZeroNullResolved.cwd).toBe("/tmp/scratch/ceiling-zero");
        expect(ceilingZeroNullResolved.workspace).toBeUndefined();
        expect(ceilingZeroNullResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);
        expect(ceilingZeroNullResolved.approvalPolicy).toBeUndefined();

        const ceilingZeroSubResolved = yield* policy
          .resolve({ thread: ceilingZeroSubWt, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, ceilingZeroPort));
        expect(ceilingZeroSubResolved.cwd).toBe("/tmp/scratch/ceiling-zero/sub");
        expect(ceilingZeroSubResolved.workspace).toBeUndefined();
        expect(ceilingZeroSubResolved.sandboxPolicy).toEqual(READ_ONLY_SANDBOX_POLICY);
        expect(ceilingZeroSubResolved.approvalPolicy).toBeUndefined();

        const ceilingZeroEscapeErr = yield* policy
          .resolve({ thread: ceilingZeroEscapeWt, modelSelection })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, ceilingZeroPort), Effect.flip);
        expect(ceilingZeroEscapeErr._tag).toBe("RuntimePolicyResolveError");
      }).pipe(
        Effect.provide(
          RuntimePolicy.layerEnforcingCeiling.pipe(
            Layer.provide(
              Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
                resolve: (input) =>
                  Effect.succeed(
                    ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                      runtimeMode: input.thread.runtimeMode,
                      interactionMode: input.thread.interactionMode,
                      cwd: "/workspace/allowed",
                      approvalPolicy: "on-request",
                      workspace: {
                        folders: [
                          {
                            name: "disallowed",
                            path: "/workspace/disallowed",
                            isGitRepository: false,
                          },
                        ],
                        extraRoots: ["/workspace/disallowed"],
                      },
                    }),
                  ),
              }),
            ),
            Layer.provide(ServerSettings.layerTest({})),
            Layer.provide(makeProjectStoreLayer()),
          ),
        ),
      ),
  );
});

describe("ThreadAccessPolicyPort Orchestrator enforcement", () => {
  const seededAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const adapter = {
    instanceId: providerInstanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: (input) =>
      Effect.succeed({
        instanceId: providerInstanceId,
        driver: ProviderDriverKind.make("codex"),
        providerSessionId: input.providerSessionId,
        providerSession: {
          id: input.providerSessionId,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd,
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: seededAt,
          updatedAt: seededAt,
          lastError: null,
        },
        events: Stream.never,
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
  } as ProviderAdapter.ProviderAdapterV2["Service"];

  const makeOrchestratorLayer = () => {
    const dbLayer = SqlitePersistence.layerMemory;
    return Layer.mergeAll(
      dbLayer,
      ProjectStore.layer.pipe(Layer.provide(dbLayer)),
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(dbLayer)),
      EffectOutbox.layer.pipe(Layer.provide(dbLayer)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-access-policy" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: dbLayer, runEffectWorker: false },
      ),
    );
  };

  it.effect(
    "enforces unified policy across dispatch, workspace.move, metadata.update, fork, and read-only ceiling",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projects = yield* ProjectStore.ProjectStoreV2;
        const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

        // Verify unified pure evaluator semantics directly for read-only & revoked folders.
        const roEval = evaluateRoomThreadAccessPolicy({
          access: {
            kind: "active_room_member",
            roomId: RoomId.make("room-1"),
            instanceId: RoomMemberInstanceId.make("rmi:ro"),
            effectiveRuntimeModeCeiling: "full-access",
            hostThreadRuntimeMode: "full-access",
            allowedFolders: new Map([[projectReadOnly, "read-only"]]),
            isScratchZeroFolder: false,
            boundProjectId: projectReadOnly,
            allowMcp: true,
          },
          threadId: ThreadId.make("thread:eval"),
          projectId: projectReadOnly,
          managedMaxRuntimeMode: "full-access",
          managedOrganization: undefined,
        });
        expect(roEval).toMatchObject({
          kind: "allowed",
          maxRuntimeMode: "approval-required",
          isReadOnlyOrZeroFolder: true,
        });
        expect(
          evaluateRoomThreadAccessPolicy({
            access: {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:host-cap"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "approval-required",
              allowedFolders: new Map([[projectAllowed, "read-write"]]),
              boundProjectId: projectAllowed,
              isScratchZeroFolder: false,
              allowMcp: true,
            },
            threadId: ThreadId.make("thread:host-cap"),
            projectId: projectAllowed,
            managedMaxRuntimeMode: "full-access",
            managedOrganization: undefined,
          }),
        ).toMatchObject({ kind: "allowed", maxRuntimeMode: "approval-required" });
        expect(
          evaluateRoomThreadAccessPolicy({
            access: {
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:managed-cap"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "full-access",
              allowedFolders: new Map([[projectAllowed, "read-write"]]),
              boundProjectId: projectAllowed,
              isScratchZeroFolder: false,
              allowMcp: true,
            },
            threadId: ThreadId.make("thread:managed-cap"),
            projectId: projectAllowed,
            managedMaxRuntimeMode: "auto",
            managedOrganization: "Acme",
          }),
        ).toMatchObject({ kind: "allowed", maxRuntimeMode: "auto" });

        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("evt-p1"),
          aggregateKind: "project",
          aggregateId: projectAllowed,
          type: "project.created",
          occurredAt: "2026-01-01T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId: projectAllowed,
            title: "Allowed",
            workspaceRoot: "/workspace/allowed",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        });

        const memberThreadId = ThreadId.make("thread:member-1");
        const roThreadId = ThreadId.make("thread:member-ro");
        const tombstonedThreadId = ThreadId.make("thread:tombstoned-1");

        for (const [threadId, projectId] of [
          [memberThreadId, projectAllowed],
          [roThreadId, projectReadOnly],
          [tombstonedThreadId, projectAllowed],
        ] as const) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-create-${threadId}`),
            threadId,
            projectId,
            title: `Thread ${threadId}`,
            createdBy: "user",
            creationSource: "web",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        }

        const port: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) => {
            if (threadId === tombstonedThreadId) {
              return Effect.succeed({
                kind: "tombstoned",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:removed"),
              });
            }
            if (threadId === roThreadId) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:ro"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map([[projectReadOnly, "read-only"]]),
                isScratchZeroFolder: false,
                boundProjectId: projectReadOnly,
                allowMcp: true,
              });
            }
            if (threadId === memberThreadId) {
              return Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:active"),
                effectiveRuntimeModeCeiling: "auto-accept-edits",
                hostThreadRuntimeMode: "auto-accept-edits",
                allowedFolders: new Map([[projectAllowed, "read-write"]]),
                isScratchZeroFolder: false,
                boundProjectId: projectAllowed,
                allowMcp: true,
              });
            }
            return Effect.succeed({ kind: "unmanaged" });
          },
        };

        // Tombstoned thread cannot dispatch a run, move workspace, update worktreePath, or fork.
        const tombstonedRunError = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-tombstoned-msg"),
            threadId: tombstonedThreadId,
            messageId: MessageId.make("msg-1"),
            text: "Should be blocked",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            modelSelection,
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(tombstonedRunError._tag).toBe("OrchestratorDispatchError");

        const tombstonedMetadataError = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cmd-tombstoned-meta"),
            threadId: tombstonedThreadId,
            worktreePath: "/workspace/allowed/wt-1",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(tombstonedMetadataError._tag).toBe("OrchestratorDispatchError");

        // Read-only mounted member cannot raise mode above approval-required even if template ceiling is full-access.
        const roEscalationError = yield* orchestrator
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-ro-mode-up"),
            threadId: roThreadId,
            runtimeMode: "auto-accept-edits",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(roEscalationError._tag).toBe("OrchestratorRuntimeModeAboveCeilingError");

        // Active member cannot escape allowed project via thread.workspace.move worktreePath.
        const moveEscapeError = yield* orchestrator
          .dispatch({
            type: "thread.workspace.move",
            commandId: CommandId.make("cmd-member-move-escape"),
            threadId: memberThreadId,
            expectedProjectId: projectAllowed,
            expectedWorktreePath: null,
            projectId: projectAllowed,
            worktreePath: "/workspace/disallowed/escape",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(moveEscapeError._tag).toBe("OrchestratorDispatchError");

        // Active member cannot escape allowed project via thread.metadata.update worktreePath.
        const metadataEscapeError = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cmd-member-meta-escape"),
            threadId: memberThreadId,
            worktreePath: "/workspace/disallowed/escape",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port), Effect.flip);
        expect(metadataEscapeError._tag).toBe("OrchestratorDispatchError");

        // Active member CAN set worktreePath strictly inside authorized project root.
        yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cmd-member-meta-ok"),
            threadId: memberThreadId,
            worktreePath: "/workspace/allowed/wt-1",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port));

        // Active member can raise mode within ceiling, then fork fails when ceiling narrows.
        yield* orchestrator
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("cmd-member-mode-ok"),
            threadId: memberThreadId,
            runtimeMode: "auto-accept-edits",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, port));

        const narrowedPort: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) =>
            threadId === memberThreadId
              ? Effect.succeed({
                  kind: "active_room_member",
                  roomId: RoomId.make("room-1"),
                  instanceId: RoomMemberInstanceId.make("rmi:active"),
                  effectiveRuntimeModeCeiling: "approval-required",
                  hostThreadRuntimeMode: "approval-required",
                  allowedFolders: new Map([[projectAllowed, "read-write"]]),
                  isScratchZeroFolder: false,
                  boundProjectId: projectAllowed,
                  allowMcp: true,
                })
              : port.resolveThreadAccess(threadId),
        };
        const forkOverCeilingError = yield* orchestrator
          .dispatch({
            type: "thread.fork",
            commandId: CommandId.make("cmd-member-fork-over"),
            sourceThreadId: memberThreadId,
            targetThreadId: ThreadId.make("thread:fork-over"),
            sourcePoint: { type: "latest_stable" },
            title: "Forked",
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, narrowedPort), Effect.flip);
        expect(forkOverCeilingError._tag).toBe("OrchestratorRuntimeModeAboveCeilingError");

        // Revoked project on an existing member thread blocks new run dispatch.
        const revokedPort: ThreadAccessPolicyPortShape = {
          resolveThreadAccess: (threadId) =>
            threadId === memberThreadId
              ? Effect.succeed({
                  kind: "active_room_member",
                  roomId: RoomId.make("room-1"),
                  instanceId: RoomMemberInstanceId.make("rmi:active"),
                  effectiveRuntimeModeCeiling: "full-access",
                  hostThreadRuntimeMode: "full-access",
                  allowedFolders: new Map(),
                  isScratchZeroFolder: false,
                  boundProjectId: projectAllowed,
                  allowMcp: true,
                })
              : port.resolveThreadAccess(threadId),
        };
        const revokedRunError = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd-revoked-msg"),
            threadId: memberThreadId,
            messageId: MessageId.make("msg-revoked"),
            text: "Should be blocked after folder revoke",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            modelSelection,
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.provideService(ThreadAccessPolicyPort, revokedPort), Effect.flip);
        expect(revokedRunError._tag).toBe("OrchestratorDispatchError");
      }).pipe(Effect.provide(makeOrchestratorLayer())),
  );

  it.effect("enforces ThreadAccessPolicyPort on active_steering and startNextQueuedRun", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;

      const seedRunningTurn = Effect.fn("ThreadAccessPolicyPortTest.seedRunningTurn")(function* (
        scope: string,
        projectId: ProjectId,
        threadRuntimeMode: RuntimeMode,
        startedRuntimeMode: RuntimeMode,
      ) {
        const threadId = ThreadId.make(`thread:${scope}`);
        const sessionId = ProviderSessionId.make(`session:${scope}`);
        const providerThreadId = ProviderThreadId.make(`provider-thread:${scope}`);
        const runId = RunId.make(`run:${scope}`);
        const attemptId = RunAttemptId.make(`attempt:${scope}:1`);
        const rootId = NodeId.make(`node:${scope}`);
        const turnId = ProviderTurnId.make(`provider-turn:${scope}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${scope}`),
          threadId,
          projectId,
          title: `Thread ${scope}`,
          createdBy: "user",
          creationSource: "web",
          modelSelection,
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        if (threadRuntimeMode !== "approval-required") {
          const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:mode:${scope}`),
                type: "thread.runtime-mode-updated",
                threadId,
                occurredAt: now,
                payload: { ...thread, runtimeMode: threadRuntimeMode },
              },
            ],
          });
        }
        yield* providerSessions.open({
          threadId,
          providerSessionId: sessionId,
          modelSelection,
          runtimePolicy: {
            cwd: process.cwd(),
            runtimeMode: startedRuntimeMode,
            interactionMode: "default",
          },
        });
        yield* projections.apply({
          id: EventId.make(`${scope}:session`),
          type: "provider-session.attached",
          threadId,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver: adapter.driver,
            providerInstanceId,
            status: "ready",
            cwd: "/workspace/allowed",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`${scope}:provider-thread`),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver: adapter.driver,
            providerInstanceId,
            providerSessionId: sessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: adapter.driver,
              nativeId: `native:${scope}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projections.apply({
          id: EventId.make(`${scope}:run`),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:${scope}`),
            rootNodeId: rootId,
            activeAttemptId: attemptId,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`${scope}:node`),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: rootId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId: rootId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: turnId,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`${scope}:attempt`),
          type: "run-attempt.created",
          threadId,
          occurredAt: now,
          payload: {
            id: attemptId,
            runId,
            attemptOrdinal: 1,
            rootNodeId: rootId,
            providerInstanceId,
            providerThreadId,
            providerTurnId: turnId,
            reason: "initial",
            status: "running",
            startedAt: now,
            completedAt: null,
            startedModes: {
              runtimeMode: startedRuntimeMode,
              interactionMode: "default",
            },
          },
        });
        yield* projections.apply({
          id: EventId.make(`${scope}:turn`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: turnId,
            providerThreadId,
            nodeId: rootId,
            runAttemptId: attemptId,
            nativeTurnRef: {
              driver: adapter.driver,
              nativeId: `turn:${scope}`,
              strength: "strong",
            },
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });
        return { threadId, runId };
      });

      // 1. active_steering blocked for tombstoned and read-only over-ceiling threads, allowed within ceiling.
      const tombSteer = yield* seedRunningTurn(
        "steer-tomb",
        projectAllowed,
        "approval-required",
        "approval-required",
      );
      const roSteer = yield* seedRunningTurn(
        "steer-ro",
        projectReadOnly,
        "auto-accept-edits",
        "approval-required",
      );
      const okSteer = yield* seedRunningTurn(
        "steer-ok",
        projectAllowed,
        "approval-required",
        "approval-required",
      );

      const steerPort: ThreadAccessPolicyPortShape = {
        resolveThreadAccess: (threadId) => {
          if (threadId === tombSteer.threadId) {
            return Effect.succeed({
              kind: "tombstoned",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:tomb"),
            });
          }
          if (threadId === roSteer.threadId) {
            return Effect.succeed({
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:ro"),
              effectiveRuntimeModeCeiling: "full-access",
              hostThreadRuntimeMode: "full-access",
              allowedFolders: new Map([[projectReadOnly, "read-only"]]),
              isScratchZeroFolder: false,
              boundProjectId: projectReadOnly,
              allowMcp: true,
            });
          }
          if (threadId === okSteer.threadId) {
            return Effect.succeed({
              kind: "active_room_member",
              roomId: RoomId.make("room-1"),
              instanceId: RoomMemberInstanceId.make("rmi:ok"),
              effectiveRuntimeModeCeiling: "auto-accept-edits",
              hostThreadRuntimeMode: "auto-accept-edits",
              allowedFolders: new Map([[projectAllowed, "read-write"]]),
              isScratchZeroFolder: false,
              boundProjectId: projectAllowed,
              allowMcp: true,
            });
          }
          return Effect.succeed({ kind: "unmanaged" });
        },
      };

      const tombSteerCmd = CommandId.make("cmd-steer-tomb");
      const tombSteerErr = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: tombSteerCmd,
          threadId: tombSteer.threadId,
          messageId: MessageId.make("msg-steer-tomb"),
          text: "Blocked steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: tombSteer.runId },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(ThreadAccessPolicyPort, steerPort), Effect.flip);
      expect(tombSteerErr._tag).toBe("OrchestratorDispatchError");
      expect(yield* outbox.listByCommandId(tombSteerCmd)).toEqual([]);

      const roSteerCmd = CommandId.make("cmd-steer-ro");
      const roSteerErr = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: roSteerCmd,
          threadId: roSteer.threadId,
          messageId: MessageId.make("msg-steer-ro"),
          text: "Blocked read-only steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: roSteer.runId },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(ThreadAccessPolicyPort, steerPort), Effect.flip);
      expect(roSteerErr._tag).toBe("OrchestratorRuntimeModeAboveCeilingError");
      expect(yield* outbox.listByCommandId(roSteerCmd)).toEqual([]);

      const okSteerCmd = CommandId.make("cmd-steer-ok");
      yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: okSteerCmd,
          threadId: okSteer.threadId,
          messageId: MessageId.make("msg-steer-ok"),
          text: "Allowed steer",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: okSteer.runId },
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.provideService(ThreadAccessPolicyPort, steerPort));
      const okSteerEffects = yield* outbox.listByCommandId(okSteerCmd);
      expect(okSteerEffects).toHaveLength(1);
      expect(okSteerEffects[0]?.request.type).toBe("provider-turn.steer");

      // 2. startNextQueuedRun holds queued runs when tombstoned or above read-only ceiling.
      const queuedThreadId = ThreadId.make("thread:queued-policy");
      const queuedRunId = RunId.make("run:queued-policy");
      const queuedMsgId = MessageId.make("msg:queued-policy");
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:queued-policy"),
        threadId: queuedThreadId,
        projectId: projectReadOnly,
        title: "Queued policy thread",
        createdBy: "user",
        creationSource: "web",
        modelSelection,
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* projections.apply({
        id: EventId.make("queued-policy:msg"),
        type: "message.updated",
        threadId: queuedThreadId,
        runId: queuedRunId,
        occurredAt: now,
        payload: {
          id: queuedMsgId,
          threadId: queuedThreadId,
          runId: queuedRunId,
          nodeId: null,
          role: "user",
          text: "Queued message",
          attachments: [],
          createdAt: now,
          updatedAt: now,
          streaming: false,
          createdBy: "user",
          creationSource: "web",
        },
      });
      yield* projections.apply({
        id: EventId.make("queued-policy:run"),
        type: "run.created",
        threadId: queuedThreadId,
        runId: queuedRunId,
        occurredAt: now,
        payload: {
          id: queuedRunId,
          threadId: queuedThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: queuedMsgId,
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const tombQueuedPort: ThreadAccessPolicyPortShape = {
        resolveThreadAccess: (threadId) =>
          threadId === queuedThreadId
            ? Effect.succeed({
                kind: "tombstoned",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:queued-tomb"),
              })
            : Effect.succeed({ kind: "unmanaged" }),
      };
      yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make("cmd-resume-tomb"),
          threadId: queuedThreadId,
        })
        .pipe(Effect.provideService(ThreadAccessPolicyPort, tombQueuedPort));
      expect((yield* orchestrator.getThreadRecords(queuedThreadId, ["runs"])).runs[0]?.status).toBe(
        "queued",
      );

      const roQueuedPort: ThreadAccessPolicyPortShape = {
        resolveThreadAccess: (threadId) =>
          threadId === queuedThreadId
            ? Effect.succeed({
                kind: "active_room_member",
                roomId: RoomId.make("room-1"),
                instanceId: RoomMemberInstanceId.make("rmi:queued-ro"),
                effectiveRuntimeModeCeiling: "full-access",
                hostThreadRuntimeMode: "full-access",
                allowedFolders: new Map([[projectReadOnly, "read-only"]]),
                isScratchZeroFolder: false,
                boundProjectId: projectReadOnly,
                allowMcp: true,
              })
            : Effect.succeed({ kind: "unmanaged" }),
      };
      yield* orchestrator
        .dispatch({
          type: "queue.resume",
          commandId: CommandId.make("cmd-resume-ro"),
          threadId: queuedThreadId,
        })
        .pipe(Effect.provideService(ThreadAccessPolicyPort, roQueuedPort));
      expect((yield* orchestrator.getThreadRecords(queuedThreadId, ["runs"])).runs[0]?.status).toBe(
        "queued",
      );
    }).pipe(Effect.provide(makeOrchestratorLayer())),
  );
});
