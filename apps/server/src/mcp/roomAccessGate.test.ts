import { assert, describe, it } from "@effect/vitest";
import {
  OrchestratorMcpFailure,
  ProjectId,
  RoomId,
  RoomMemberInstanceId,
  ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ThreadAccessPolicyPort } from "../rooms/access/ThreadAccessPolicyPort.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  checkRoomToolCall,
  filterRoomToolResult,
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
            allowedFolders: new Map(),
            isScratchZeroFolder: false,
            boundProjectId: projectOther,
            allowMcp: true,
          }
        : threadId === tombThread
          ? { kind: "tombstoned" as const, roomId: roomA, instanceId: instanceA }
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
      expectDenied(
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
        "n9_dynamic_workflow",
        "n9_thread_handoff",
        "n9_mcp_servers_read",
        "n9_mcp_servers_update",
        "n9_mcp_server_update",
      ]) {
        expectDenied(
          yield* checkRoomToolCall(tool, { thread: otherRoomThread }, active(), callerThread),
        );
      }
      for (const tool of [
        "delegate_task",
        "schedule_task",
        "list_scheduled_tasks",
        "delete_scheduled_task",
        "n9_dynamic_workflow",
        "n9_thread_handoff",
        "n9_mcp_servers_read",
        "n9_mcp_servers_update",
      ]) {
        assert.isUndefined(yield* checkRoomToolCall(tool, {}, { kind: "unmanaged" }, callerThread));
      }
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
});
