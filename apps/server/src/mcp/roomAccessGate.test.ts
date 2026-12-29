// oxlint-disable effecttsgo/node-builtin-import -- Tests create real temporary directories on disk.
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  RoomId,
  RoomMemberInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  isRealPathWithinRoot,
  ThreadAccessPolicyPort,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  checkRoomToolCall,
  filterRoomToolResult,
  resolveRoomPrincipalForThreadWithPort,
  type McpRoomAccess,
  type McpRoomPrincipal,
} from "./roomAccessGate.ts";

const roomA = RoomId.make("room:a");
const roomB = RoomId.make("room:b");
const instanceA = RoomMemberInstanceId.make("rmi:a");
const instanceB = RoomMemberInstanceId.make("rmi:b");
const projectAllowed = ProjectId.make("project:allowed");
const projectOther = ProjectId.make("project:other");
const callerThread = ThreadId.make("thread:caller");
const otherRoomThread = ThreadId.make("thread:other-room");
const tombThread = ThreadId.make("thread:tombstoned");
const legacyThread = ThreadId.make("thread:legacy");

const makeAccess = (overrides: Partial<McpRoomAccess> = {}): McpRoomAccess => ({
  roomId: roomA,
  instanceId: instanceA,
  allowedFolders: [{ projectId: projectAllowed, access: "read-write" }],
  isScratchZeroFolder: false,
  boundProjectId: projectAllowed,
  allowMcp: true,
  allowedTools: null,
  ...overrides,
});

const active = (overrides: Partial<McpRoomAccess> = {}): McpRoomPrincipal => ({
  kind: "active_room_member",
  roomAccess: makeAccess(overrides),
});

const expectDenied = (value: OrchestratorMcpFailure | undefined) => {
  assert.instanceOf(value, OrchestratorMcpFailure);
  return value as OrchestratorMcpFailure;
};

const threadPort = {
  resolveThreadAccess: (threadId: ThreadId) =>
    Effect.succeed(
      threadId === otherRoomThread
        ? {
            kind: "active_room_member" as const,
            roomId: roomB,
            instanceId: instanceB,
            effectiveRuntimeModeCeiling: "approval-required" as const,
            hostThreadRuntimeMode: "approval-required" as const,
            allowedFolders: new Map(),
            isScratchZeroFolder: false,
            boundProjectId: projectOther,
            allowMcp: true,
          }
        : threadId === tombThread
          ? { kind: "tombstoned" as const, roomId: roomA, instanceId: instanceA }
          : threadId === legacyThread
            ? {
                kind: "tombstoned" as const,
                roomId: roomA,
                instanceId: instanceA,
                reason: "legacy_room" as const,
              }
            : { kind: "unmanaged" as const },
    ),
};

describe("MCP room access gate", () => {
  it.effect("rejects tombstoned principals and allowMcp=false", () =>
    Effect.gen(function* () {
      expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_read",
          { threadId: callerThread },
          { kind: "tombstoned" },
          callerThread,
        ),
      );
      expectDenied(
        yield* checkRoomToolCall("n9_project_list", {}, active({ allowMcp: false }), callerThread),
      );
    }),
  );

  it.effect("enforces fail-closed allowedTools whitelist", () =>
    Effect.gen(function* () {
      expectDenied(
        yield* checkRoomToolCall("n9_project_list", {}, active({ allowedTools: [] }), callerThread),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_project_list",
          {},
          active({ allowedTools: ["n9_project_list"] }),
          callerThread,
        ),
      );
    }),
  );

  it.effect("blocks launch/transfer escapes but leaves unmanaged principals alone", () =>
    Effect.gen(function* () {
      expectDenied(
        yield* checkRoomToolCall("n9_thread_launch", { message: "escape" }, active(), callerThread),
      );
      expectDenied(
        yield* checkRoomToolCall("n9_thread_transfer", { action: "fork" }, active(), callerThread),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_thread_transfer",
          { action: "status" },
          active(),
          callerThread,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_project_read",
          { projectId: projectAllowed },
          active(),
          callerThread,
        ),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "n9_project_read",
          { projectId: projectOther },
          active(),
          callerThread,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall("n9_thread_launch", {}, { kind: "unmanaged" }, callerThread),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_thread_list",
          { threadId: callerThread },
          active(),
          callerThread,
        ),
      );
    }),
  );

  it.effect("filters project list and thread list/search to allowed room folders", () =>
    Effect.gen(function* () {
      const otherRoomThread = ThreadId.make("thread:other-room");
      const tombThread = ThreadId.make("thread:tombstoned");
      const disallowedThread = ThreadId.make("thread:disallowed");
      const listResult = yield* filterRoomToolResult(
        "n9_thread_list",
        {
          projectId: null,
          currentThreadId: callerThread,
          threads: [
            { threadId: callerThread, projectId: projectAllowed },
            { threadId: otherRoomThread, projectId: projectAllowed },
            { threadId: tombThread, projectId: projectAllowed },
            { threadId: disallowedThread, projectId: projectOther },
          ],
          nextCursor: null,
          total: 4,
        },
        active(),
      ).pipe(Effect.provideService(ThreadAccessPolicyPort, threadPort));
      assert.deepEqual(
        (
          listResult as { readonly threads: ReadonlyArray<{ readonly threadId: string }> }
        ).threads.map((thread) => thread.threadId),
        [callerThread],
      );
    }),
  );

  it.effect("blocks launch and fork/transfer escapes", () =>
    Effect.gen(function* () {
      for (const tool of [
        "n9_thread_launch",
        "n9_thread_import",
        "create_threads",
        "n9_worktree_handoff",
      ]) {
        expectDenied(yield* checkRoomToolCall(tool, {}, active(), callerThread));
      }
      expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_transfer",
          { action: "merge_back" },
          active(),
          callerThread,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_thread_transfer",
          { action: "status" },
          active(),
          callerThread,
        ),
      );
    }),
  );

  it.effect("filters project list and thread search to allowed room folders", () =>
    Effect.gen(function* () {
      const projectResult = yield* filterRoomToolResult(
        "n9_project_list",
        {
          projects: [{ id: projectAllowed }, { id: projectOther }],
        },
        active(),
      );
      assert.deepEqual(
        (
          projectResult as { readonly projects: ReadonlyArray<{ readonly id: string }> }
        ).projects.map((project) => project.id),
        [projectAllowed],
      );

      const searchResult = yield* filterRoomToolResult(
        "n9_thread_search",
        {
          matches: [
            { threadId: callerThread, projectId: projectAllowed },
            { threadId: otherRoomThread, projectId: projectAllowed },
            { threadId: tombThread, projectId: projectAllowed },
            { threadId: ThreadId.make("thread:disallowed"), projectId: projectOther },
          ],
        },
        active(),
      ).pipe(Effect.provideService(ThreadAccessPolicyPort, threadPort));
      assert.deepEqual(
        (
          searchResult as { readonly matches: ReadonlyArray<{ readonly threadId: string }> }
        ).matches.map((match) => match.threadId),
        [callerThread],
      );

      const allProjects = yield* filterRoomToolResult(
        "n9_project_list",
        { projects: [{ id: projectAllowed }, { id: projectOther }] },
        { kind: "unmanaged" },
      );
      assert.deepEqual(allProjects, { projects: [{ id: projectAllowed }, { id: projectOther }] });
    }),
  );

  it.effect("rejects cross-room thread reads and unauthorized worktrees", () =>
    Effect.gen(function* () {
      const allowedThread = ThreadId.make("thread:allowed");
      const shells = new Map<
        ThreadId,
        {
          readonly id: ThreadId;
          readonly projectId: ProjectId;
          readonly worktreePath: string | null;
        }
      >([
        [
          callerThread,
          { id: callerThread, projectId: projectAllowed, worktreePath: "/workspace/allowed/wt" },
        ],
        [
          allowedThread,
          { id: allowedThread, projectId: projectAllowed, worktreePath: "/workspace/allowed/wt" },
        ],
        [
          otherRoomThread,
          { id: otherRoomThread, projectId: projectAllowed, worktreePath: "/workspace/allowed/wt" },
        ],
      ]);
      const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
      } as never);
      const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
        getById: (pid: ProjectId) =>
          Effect.sync(() =>
            pid === projectAllowed
              ? Option.some({ id: projectAllowed, workspaceRoot: "/workspace/allowed" } as never)
              : Option.none(),
          ),
      } as never);

      expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_read",
          { threadId: otherRoomThread },
          active(),
          callerThread,
        ).pipe(
          Effect.provide(Layer.merge(threadsLayer, projectsLayer)),
          Effect.provideService(ThreadAccessPolicyPort, threadPort),
        ),
      );
      const tombDenied = expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_read",
          { threadId: tombThread },
          active(),
          callerThread,
        ).pipe(
          Effect.provide(Layer.merge(threadsLayer, projectsLayer)),
          Effect.provideService(ThreadAccessPolicyPort, threadPort),
        ),
      );
      assert.include(tombDenied.message, "removed room member");
      const legacyDenied = expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_read",
          { threadId: legacyThread },
          active(),
          callerThread,
        ).pipe(
          Effect.provide(Layer.merge(threadsLayer, projectsLayer)),
          Effect.provideService(ThreadAccessPolicyPort, threadPort),
        ),
      );
      assert.include(legacyDenied.message, "not bound to a project yet");
      const legacyPrincipal = yield* resolveRoomPrincipalForThreadWithPort(
        legacyThread,
        threadPort,
      );
      assert.strictEqual(legacyPrincipal.kind, "tombstoned");
      const legacyPrincipalDenied = expectDenied(
        yield* checkRoomToolCall("n9_project_list", {}, legacyPrincipal, callerThread),
      );
      assert.include(legacyPrincipalDenied.message, "not bound to a project yet");
      expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_list",
          { projectId: projectOther },
          active(),
          callerThread,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_thread_read",
          { threadId: allowedThread },
          active(),
          callerThread,
        ).pipe(
          Effect.provide(Layer.merge(threadsLayer, projectsLayer)),
          Effect.provideService(ThreadAccessPolicyPort, threadPort),
        ),
      );
    }),
  );

  it.effect("rejects unauthorized worktree paths", () =>
    Effect.gen(function* () {
      const shells = new Map<
        ThreadId,
        { readonly projectId: ProjectId; readonly worktreePath: string | null }
      >([[callerThread, { projectId: projectAllowed, worktreePath: "/tmp/outside" }]]);
      const services = Layer.merge(
        Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
        } as never),
        Layer.succeed(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome({ workspaceRoot: "/workspace/allowed" } as never),
        } as never),
      );
      expectDenied(
        yield* checkRoomToolCall("n9_worktree_status", {}, active(), callerThread).pipe(
          Effect.provide(services),
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall("n9_worktree_status", {}, active(), callerThread).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                getThreadShell: () =>
                  Effect.succeed({
                    projectId: projectAllowed,
                    worktreePath: "/workspace/allowed/wt",
                  }),
              } as never),
              Layer.succeed(ProjectService.ProjectService, {
                getById: () => Effect.succeedSome({ workspaceRoot: "/workspace/allowed" } as never),
              } as never),
            ),
          ),
        ),
      );
    }),
  );

  it.effect("rejects task and thread escape tools for room members", () =>
    Effect.gen(function* () {
      for (const tool of [
        "delegate_task",
        "schedule_task",
        "list_scheduled_tasks",
        "delete_scheduled_task",
        "run_scheduled_task_now",
        "n9_workflow",
        "n9_dynamic_workflow",
        "n9_thread_handoff",
        "write_pull_request_guides",
        "n9_environment_links",
        "n9_environment_link",
        "n9_environment_unlink",
        "n9_theme_set",
        "n9_environment_preferences_update",
        "n9_mcp_servers_read",
        "n9_mcp_server_update",
      ]) {
        expectDenied(yield* checkRoomToolCall(tool, {}, active(), callerThread));
        assert.isUndefined(yield* checkRoomToolCall(tool, {}, { kind: "unmanaged" }, callerThread));
      }
    }),
  );

  it.effect("rejects non-local environmentId for room members", () =>
    Effect.gen(function* () {
      const local = EnvironmentId.make("env:local");
      const remote = EnvironmentId.make("env:remote");
      assert.isUndefined(
        yield* checkRoomToolCall("n9_project_list", {}, active(), callerThread, local),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_project_list",
          { environmentId: local },
          active(),
          callerThread,
          local,
        ),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "n9_project_list",
          { environmentId: remote },
          active(),
          callerThread,
          local,
        ),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "n9_project_list",
          { environmentId: "" },
          active(),
          callerThread,
          local,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall("n9_workflow", {}, { kind: "unmanaged" }, callerThread, local),
      );
    }),
  );

  it.effect(
    "rejects writes to read-only projects and host write tools without a read-write folder",
    () =>
      Effect.gen(function* () {
        const mixed = active({
          allowedFolders: [
            { projectId: projectAllowed, access: "read-write" },
            { projectId: projectOther, access: "read-only" },
          ],
        });
        expectDenied(
          yield* checkRoomToolCall(
            "create_issue",
            { projectId: projectOther },
            mixed,
            callerThread,
          ),
        );
        assert.isUndefined(
          yield* checkRoomToolCall(
            "create_issue",
            { projectId: projectAllowed },
            mixed,
            callerThread,
          ),
        );
        const readOnly = active({
          allowedFolders: [{ projectId: projectAllowed, access: "read-only" }],
        });
        expectDenied(yield* checkRoomToolCall("device_open", {}, readOnly, callerThread));
        assert.isUndefined(yield* checkRoomToolCall("device_open", {}, active(), callerThread));
        expectDenied(
          yield* checkRoomToolCall("preview_snapshot", { save: true }, readOnly, callerThread),
        );
        assert.isUndefined(
          yield* checkRoomToolCall("preview_snapshot", { save: true }, active(), callerThread),
        );
      }),
  );

  it.effect("rejects driving unmanaged threads and targets in read-only folders", () =>
    Effect.gen(function* () {
      const unmanagedTarget = ThreadId.make("thread:target");
      const sameRoomTarget = ThreadId.make("thread:same-room");
      const shells = new Map<
        ThreadId,
        { readonly projectId: ProjectId; readonly worktreePath: string | null }
      >([
        [unmanagedTarget, { projectId: projectAllowed, worktreePath: "/workspace/allowed/wt" }],
        [sameRoomTarget, { projectId: projectAllowed, worktreePath: "/workspace/allowed/wt" }],
      ]);
      const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
      } as never);
      const sameRoomPort = {
        resolveThreadAccess: (threadId: ThreadId) =>
          Effect.succeed(
            threadId === sameRoomTarget
              ? {
                  kind: "active_room_member" as const,
                  roomId: roomA,
                  instanceId: instanceB,
                  effectiveRuntimeModeCeiling: "approval-required" as const,
                  hostThreadRuntimeMode: "approval-required" as const,
                  allowedFolders: new Map([[projectAllowed, "read-only" as const]]),
                  isScratchZeroFolder: false,
                  boundProjectId: projectAllowed,
                  allowMcp: true,
                }
              : { kind: "unmanaged" as const },
          ),
      };
      expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_send",
          { threadId: unmanagedTarget },
          active(),
          callerThread,
        ).pipe(
          Effect.provide(threadsLayer),
          Effect.provideService(ThreadAccessPolicyPort, sameRoomPort),
        ),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "n9_thread_send",
          { threadId: sameRoomTarget },
          active({
            allowedFolders: [{ projectId: projectAllowed, access: "read-only" }],
          }),
          callerThread,
        ).pipe(
          Effect.provide(threadsLayer),
          Effect.provideService(ThreadAccessPolicyPort, sameRoomPort),
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "n9_thread_read",
          { threadId: sameRoomTarget },
          active(),
          callerThread,
        ).pipe(
          Effect.provide(threadsLayer),
          Effect.provideService(ThreadAccessPolicyPort, sameRoomPort),
        ),
      );
    }),
  );

  it.effect("restricts preview uploads to absolute paths inside allowed folders", () =>
    Effect.gen(function* () {
      const projects = Layer.succeed(ProjectService.ProjectService, {
        getById: (pid: ProjectId) =>
          Effect.succeed(
            pid === projectAllowed
              ? Option.some({ workspaceRoot: "/workspace/allowed" } as never)
              : Option.none(),
          ),
      } as never);
      const zeroFolder = active({ allowedFolders: [], isScratchZeroFolder: true });
      expectDenied(
        yield* checkRoomToolCall(
          "preview_act",
          { action: "upload", paths: ["/etc/passwd"] },
          zeroFolder,
          callerThread,
        ),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "preview_act",
          { action: "upload", paths: ["/etc/passwd"] },
          active(),
          callerThread,
        ).pipe(Effect.provide(projects)),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "preview_act",
          { action: "upload", paths: ["relative/file.txt"] },
          active(),
          callerThread,
        ).pipe(Effect.provide(projects)),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "preview_act",
          { action: "upload", paths: [] },
          active(),
          callerThread,
        ).pipe(Effect.provide(projects)),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "preview_act",
          { action: "upload", paths: ["/workspace/allowed/wt/file.txt"] },
          active(),
          callerThread,
        ).pipe(Effect.provide(projects)),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "preview_act",
          { action: "upload", paths: ["/etc/passwd"] },
          { kind: "unmanaged" },
          callerThread,
        ),
      );
    }),
  );

  it.effect("validates projectId and write access across toolkits", () =>
    Effect.gen(function* () {
      const readOnly = active({
        allowedFolders: [{ projectId: projectAllowed, access: "read-only" }],
      });
      for (const tool of [
        "create_issue",
        "comment_on_issue",
        "set_issue_state",
        "pull_request_update",
        "pull_request_respond",
        "pull_request_review",
        "pull_request_merge",
        "ci_rerun",
      ]) {
        expectDenied(
          yield* checkRoomToolCall(tool, { projectId: projectAllowed }, readOnly, callerThread),
        );
      }
      expectDenied(
        yield* checkRoomToolCall("preview_act", { action: "click" }, readOnly, callerThread),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "list_issues",
          { projectId: projectOther },
          active(),
          callerThread,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "list_issues",
          { projectId: projectAllowed },
          active(),
          callerThread,
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "create_issue",
          { projectId: projectAllowed },
          active(),
          callerThread,
        ),
      );
    }),
  );

  it.effect(
    "restricts link, watch, and thread-update tools to active same-room read-write targets",
    () =>
      Effect.gen(function* () {
        const unmanagedTarget = ThreadId.make("thread:link-unmanaged");
        const sameRoomTarget = ThreadId.make("thread:link-same-room");
        const shells = new Map<
          ThreadId,
          { readonly projectId: ProjectId; readonly worktreePath: string | null }
        >([
          [sameRoomTarget, { projectId: projectOther, worktreePath: "/workspace/other/wt" }],
          [unmanagedTarget, { projectId: projectOther, worktreePath: "/workspace/other/wt" }],
        ]);
        const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
        } as never);
        const port = {
          resolveThreadAccess: (threadId: ThreadId) =>
            Effect.succeed(
              threadId === sameRoomTarget
                ? {
                    kind: "active_room_member" as const,
                    roomId: roomA,
                    instanceId: instanceB,
                    effectiveRuntimeModeCeiling: "approval-required" as const,
                    hostThreadRuntimeMode: "approval-required" as const,
                    allowedFolders: new Map([[projectOther, "read-only" as const]]),
                    isScratchZeroFolder: false,
                    boundProjectId: projectOther,
                    allowMcp: true,
                  }
                : { kind: "unmanaged" as const },
            ),
        };
        const mixed = active({
          allowedFolders: [
            { projectId: projectAllowed, access: "read-write" },
            { projectId: projectOther, access: "read-only" },
          ],
        });
        for (const tool of [
          "watch_pull_request",
          "unwatch_pull_request",
          "link_pull_request",
          "link_pull_requests",
          "unlink_pull_request",
          "unlink_pull_requests",
          "link_issue",
          "unlink_issue",
          "n9_thread_update",
        ]) {
          expectDenied(
            yield* checkRoomToolCall(tool, { threadId: unmanagedTarget }, mixed, callerThread).pipe(
              Effect.provide(threadsLayer),
              Effect.provideService(ThreadAccessPolicyPort, port),
            ),
          );
          expectDenied(
            yield* checkRoomToolCall(tool, { threadId: sameRoomTarget }, mixed, callerThread).pipe(
              Effect.provide(threadsLayer),
              Effect.provideService(ThreadAccessPolicyPort, port),
            ),
          );
        }
      }),
  );

  it.effect(
    "keeps zero-folder members from seeing unmanaged threads in the shared scratch project",
    () =>
      Effect.gen(function* () {
        const sameRoomZero = ThreadId.make("thread:zero-same-room");
        const unmanagedZero = ThreadId.make("thread:zero-unmanaged");
        const zeroFolder = active({
          allowedFolders: [],
          isScratchZeroFolder: true,
          boundProjectId: projectAllowed,
        });
        const port = {
          resolveThreadAccess: (threadId: ThreadId) =>
            Effect.succeed(
              threadId === callerThread || threadId === sameRoomZero
                ? {
                    kind: "active_room_member" as const,
                    roomId: roomA,
                    instanceId: threadId === callerThread ? instanceA : instanceB,
                    effectiveRuntimeModeCeiling: "approval-required" as const,
                    hostThreadRuntimeMode: "approval-required" as const,
                    allowedFolders: new Map(),
                    isScratchZeroFolder: true,
                    boundProjectId: projectAllowed,
                    allowMcp: true,
                  }
                : { kind: "unmanaged" as const },
            ),
        };
        const filtered = yield* filterRoomToolResult(
          "n9_thread_search",
          {
            matches: [
              { threadId: callerThread, projectId: projectAllowed },
              { threadId: sameRoomZero, projectId: projectAllowed },
              { threadId: unmanagedZero, projectId: projectAllowed },
            ],
          },
          zeroFolder,
        ).pipe(Effect.provideService(ThreadAccessPolicyPort, port));
        assert.deepEqual(
          (
            filtered as { readonly matches: ReadonlyArray<{ readonly threadId: string }> }
          ).matches.map((match) => match.threadId),
          [callerThread, sameRoomZero],
        );
        const shells = new Map<
          ThreadId,
          { readonly projectId: ProjectId; readonly worktreePath: string | null }
        >([
          [sameRoomZero, { projectId: projectAllowed, worktreePath: null }],
          [unmanagedZero, { projectId: projectAllowed, worktreePath: null }],
        ]);
        const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
          getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
        } as never);
        expectDenied(
          yield* checkRoomToolCall(
            "n9_thread_read",
            { threadId: unmanagedZero },
            zeroFolder,
            callerThread,
          ).pipe(Effect.provide(threadsLayer), Effect.provideService(ThreadAccessPolicyPort, port)),
        );
        assert.isUndefined(
          yield* checkRoomToolCall(
            "n9_thread_read",
            { threadId: sameRoomZero },
            zeroFolder,
            callerThread,
          ).pipe(Effect.provide(threadsLayer), Effect.provideService(ThreadAccessPolicyPort, port)),
        );
      }),
  );

  it.effect("validates local HTML file and image paths within allowed room folders", () =>
    Effect.gen(function* () {
      const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r5-html-"));
      const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r5-outside-"));
      const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome({ id: projectAllowed, workspaceRoot: root } as never),
      } as never);
      const pageFile = NodePath.join(root, "page.html");
      const imageFile = NodePath.join(root, "a.png");
      NodeFS.writeFileSync(pageFile, "<html><body><p>ok</p></body></html>");
      NodeFS.writeFileSync(imageFile, "png");
      NodeFS.writeFileSync(NodePath.join(outside, "secret.png"), "png");

      const zeroFolder = active({ allowedFolders: [], isScratchZeroFolder: true });
      expectDenied(
        yield* checkRoomToolCall("html_preview", { path: pageFile }, zeroFolder, callerThread),
      );
      assert.isUndefined(
        yield* checkRoomToolCall("html_preview", { path: pageFile }, active(), callerThread).pipe(
          Effect.provide(projectsLayer),
        ),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "html_render",
          { html: `<img src="${imageFile}">`, title: "t", height: 200 },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );
      const spaceDir = NodePath.join(root, "space dir");
      NodeFS.mkdirSync(spaceDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(spaceDir, "a.png"), "png");
      const outsideLink = NodePath.join(root, "outside-link");
      NodeFS.symlinkSync(outside, outsideLink, "dir");
      const aliasLink = NodePath.join(root, "alias");
      NodeFS.symlinkSync(spaceDir, aliasLink, "dir");

      // Encoded path traversal (%2e%2e, ..%2f) is rejected at the gate.
      expectDenied(
        yield* checkRoomToolCall(
          "html_preview",
          { html: `<img src="${root}/%2e%2e/${NodePath.basename(outside)}/secret.png">` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "html_preview",
          { html: `<img src="${root}/..%2foutside/secret.png">` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "html_preview",
          { path: `${root}/%2e%2e/secret.html` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );

      // Real symlink pointing outside the root is rejected, encoded or raw.
      expectDenied(
        yield* checkRoomToolCall(
          "html_preview",
          { html: `<img src="${root}/outside-link/secret.png">` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "html_preview",
          { html: `<img src="${root}/outside-%6cink/secret.png">` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );

      // A valid %20 space directory and a symlink alias that stays inside the root pass.
      assert.isUndefined(
        yield* checkRoomToolCall(
          "html_preview",
          { html: `<img src="${root}/space%20dir/a.png">` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );
      assert.isUndefined(
        yield* checkRoomToolCall(
          "html_preview",
          { html: `<img src="${aliasLink}/a.png">` },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );

      // A reference extracted from a local HTML file is decoded and validated too.
      const evilHtml = NodePath.join(root, "evil.html");
      NodeFS.writeFileSync(evilHtml, `<img src="${root}/%2e%2e/secret.png">`);
      expectDenied(
        yield* checkRoomToolCall(
          "html_render",
          { path: evilHtml, title: "t", height: 200 },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );

      // Over-limit and unreadable local HTML files fail closed.
      const bigFile = NodePath.join(root, "big.html");
      const fd = NodeFS.openSync(bigFile, "w");
      NodeFS.ftruncateSync(fd, 26 * 1024 * 1024);
      NodeFS.closeSync(fd);
      expectDenied(
        yield* checkRoomToolCall("html_preview", { path: bigFile }, active(), callerThread).pipe(
          Effect.provide(projectsLayer),
        ),
      );
      expectDenied(
        yield* checkRoomToolCall(
          "html_preview",
          { path: NodePath.join(root, "missing.html") },
          active(),
          callerThread,
        ).pipe(Effect.provide(projectsLayer)),
      );
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }),
  );

  it.effect(
    "rejects attribute-injected bootstrap HTML and symlinked parent traversal for html and path",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r6-html-"));
        const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r6-outside-"));
        const aliases = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-r6-alias-"));
        try {
          const rootAlias = NodePath.join(aliases, "root-alias");
          NodeFS.symlinkSync(root, rootAlias, "dir");
          const projectsLayer = Layer.succeed(ProjectService.ProjectService, {
            getById: () =>
              Effect.succeedSome({ id: projectAllowed, workspaceRoot: rootAlias } as never),
          } as never);
          const secret = NodePath.join(outside, "secret.png");
          NodeFS.writeFileSync(secret, "png");
          const spaceDir = NodePath.join(root, "space dir");
          NodeFS.mkdirSync(spaceDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(spaceDir, "a.png"), "png");
          const outsideLink = NodePath.join(root, "outside-link");
          NodeFS.symlinkSync(outside, outsideLink, "dir");
          const evilHtml = `<!doctype html><div title="<head><img src='${secret}'>">`;

          expectDenied(
            yield* checkRoomToolCall(
              "html_preview",
              { html: evilHtml },
              active(),
              callerThread,
            ).pipe(Effect.provide(projectsLayer)),
          );
          const evilPage = NodePath.join(root, "attr-injected.html");
          NodeFS.writeFileSync(evilPage, evilHtml);
          expectDenied(
            yield* checkRoomToolCall(
              "html_render",
              { path: evilPage, title: "t", height: 200 },
              active(),
              callerThread,
            ).pipe(Effect.provide(projectsLayer)),
          );
          expectDenied(
            yield* checkRoomToolCall(
              "html_preview",
              { html: `<img src="${outsideLink}/../${NodePath.basename(outside)}/secret.png">` },
              active(),
              callerThread,
            ).pipe(Effect.provide(projectsLayer)),
          );
          expectDenied(
            yield* checkRoomToolCall(
              "html_preview",
              {
                html: `<img src="${root}/outside-link/%2e%2e/${NodePath.basename(outside)}/secret.png">`,
              },
              active(),
              callerThread,
            ).pipe(Effect.provide(projectsLayer)),
          );
          assert.isFalse(
            isRealPathWithinRoot(
              `${outsideLink}/../${NodePath.basename(outside)}/secret.png`,
              root,
            ),
          );
          assert.isFalse(
            isRealPathWithinRoot(
              `${outsideLink}/../${NodePath.basename(outside)}/missing.png`,
              root,
            ),
          );
          // A valid %20 directory and a symlinked root alias still pass.
          for (const candidate of [`${root}/space%20dir/a.png`, `${rootAlias}/space%20dir/a.png`]) {
            assert.isUndefined(
              yield* checkRoomToolCall(
                "html_preview",
                { html: `<img src="${candidate}">` },
                active(),
                callerThread,
              ).pipe(Effect.provide(projectsLayer)),
            );
          }
        } finally {
          NodeFS.rmSync(root, { recursive: true, force: true });
          NodeFS.rmSync(outside, { recursive: true, force: true });
          NodeFS.rmSync(aliases, { recursive: true, force: true });
        }
      }),
  );
});
