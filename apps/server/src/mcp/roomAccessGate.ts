// oxlint-disable effecttsgo/node-builtin-import -- Absolute path checks for preview uploads.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  DISPATCH_INPUT_TOOL,
  type EnvironmentId,
  OrchestratorMcpFailure,
  type ProjectId,
  type RoomFolderAccessMode,
  type RoomId,
  type RoomMemberInstanceId,
  type ThreadId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { injectHtmlRenderBootstrap } from "@n9tools/shared/htmlRender";
import { isNetworkPath } from "@n9tools/shared/path";

import {
  isRealPathWithinRoot,
  ThreadAccessPolicyPort,
  type ThreadAccessPolicyPortShape,
  type ThreadAccessResolution,
  threadAccessTombstoneMessage,
} from "../rooms/access/ThreadAccessPolicyPort.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementServiceContext.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { filePathCandidatesFor, findLocalImages } from "../htmlRender/localImageReferences.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";

export type McpRoomFolderGrant = McpInvocationContext.McpRoomFolderGrant;
export type McpRoomAccess = McpInvocationContext.McpRoomAccess;

export type McpRoomPrincipal =
  | { readonly kind: "unmanaged" }
  | {
      readonly kind: "tombstoned";
      readonly roomId?: RoomId | undefined;
      readonly instanceId?: RoomMemberInstanceId | undefined;
      readonly reason?: "legacy_room" | undefined;
      readonly message?: string | undefined;
    }
  | { readonly kind: "active_room_member"; readonly roomAccess: McpRoomAccess };

const MAX_HTML_FILE_BYTES = 25 * 1024 * 1024;

const THREAD_ESCAPE_TOOLS = new Set([
  "n9_thread_launch",
  "n9_thread_import",
  "create_threads",
  "n9_worktree_handoff",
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
]);
const PROJECT_MUTATION_TOOLS = new Set([
  "n9_project_create",
  "n9_project_update",
  "n9_project_delete",
  "n9_project_clone",
]);
const WRITE_EXTERNAL_TOOLS = new Set([
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "watch_pull_request",
  "unwatch_pull_request",
  "pull_request_create",
  "pull_request_update",
  "pull_request_respond",
  "pull_request_review",
  "pull_request_merge",
  "ci_rerun",
]);
const PREVIEW_WRITE_TOOLS = new Set([
  "preview_act",
  "preview_evaluate",
  "preview_dialog",
  "preview_open",
  "preview_navigate",
  "preview_resize",
  "preview_set_appearance",
  "preview_recording_start",
  "preview_recording_stop",
  "n9_preview_close",
]);
const HOST_WRITE_TOOLS = new Set(["device_open", "device_close"]);
const THREAD_DRIVING_TOOLS = new Set([
  "n9_thread_send",
  "n9_thread_send_attachments",
  "n9_queue",
  "n9_thread_organize",
  "n9_thread_group",
  "n9_thread_configure",
  "n9_thread_interrupt",
  "n9_thread_force_stop",
  "n9_pending_request",
  "n9_workflow_stop",
  "watch_pull_request",
  "unwatch_pull_request",
  "link_pull_request",
  "link_pull_requests",
  "unlink_pull_request",
  "unlink_pull_requests",
  "link_issue",
  "unlink_issue",
  "n9_thread_update",
]);
const REQUIRES_READ_WRITE = new Set([
  ...WRITE_EXTERNAL_TOOLS,
  ...PREVIEW_WRITE_TOOLS,
  ...HOST_WRITE_TOOLS,
]);
const DISPATCH_TOOLS = new Set([
  DISPATCH_INPUT_TOOL,
  "dispatch_report",
  "dispatch_ask",
  "dispatch_progress",
  "dispatch_wait",
]);
const CONTEXT_HUB_TOOLS = new Set([
  "ctx_put",
  "ctx_get",
  "ctx_index",
  "ctx_search",
  "ctx_ssot_get",
  "ctx_ssot_patch",
  "skill_search",
  "skill_get",
]);
const ROOM_TASK_LEDGER_TOOLS = new Set([
  "n9_room_task_list",
  "n9_room_task_create",
  "n9_room_task_update",
  "n9_room_task_claim",
  "n9_room_decision_ask",
  "n9_room_decision_list",
]);

const failClosedTombstoned = () => Effect.succeed({ kind: "tombstoned" as const });

const toRoomAccess = (
  access: Extract<ThreadAccessResolution, { readonly kind: "active_room_member" }>,
): McpRoomAccess => ({
  roomId: access.roomId,
  instanceId: access.instanceId,
  allowedFolders: [...access.allowedFolders]
    .map(([projectId, folderAccess]) => ({ projectId, access: folderAccess }))
    .sort((left, right) => left.projectId.localeCompare(right.projectId)),
  isScratchZeroFolder: access.isScratchZeroFolder,
  boundProjectId: access.boundProjectId,
  ...(access.scratchDir === undefined ? {} : { scratchDir: access.scratchDir }),
  allowMcp: access.allowMcp,
  ...(access.allowedTools === undefined ? {} : { allowedTools: access.allowedTools }),
  ...(access.capabilities === undefined ? {} : { capabilities: access.capabilities }),
  ...(access.orchestration === undefined ? {} : { orchestration: access.orchestration }),
});

export const resolveRoomPrincipalForThreadWithPort = Effect.fn(
  "mcp.roomAccessGate.resolveRoomPrincipalForThreadWithPort",
)(function* (threadId: ThreadId | undefined, port: ThreadAccessPolicyPortShape | undefined) {
  if (threadId === undefined || port === undefined) return { kind: "unmanaged" } as const;
  const resolution = yield* port
    .resolveThreadAccess(threadId)
    .pipe(Effect.catchCause(failClosedTombstoned));
  if (resolution.kind === "unmanaged") return { kind: "unmanaged" } as const;
  if (resolution.kind === "tombstoned") {
    const roomId = "roomId" in resolution ? resolution.roomId : undefined;
    const instanceId = "instanceId" in resolution ? resolution.instanceId : undefined;
    const legacy = (resolution as { readonly reason?: "legacy_room" }).reason === "legacy_room";
    return {
      kind: "tombstoned",
      ...(roomId === undefined ? {} : { roomId }),
      ...(instanceId === undefined ? {} : { instanceId }),
      ...(legacy ? { reason: "legacy_room" as const } : {}),
      message: legacy
        ? threadAccessTombstoneMessage(threadId, resolution)
        : "The calling room member has been removed.",
    } as const;
  }
  return { kind: "active_room_member", roomAccess: toRoomAccess(resolution) } as const;
});

export const resolveLiveRoomPrincipal = Effect.fn("mcp.roomAccessGate.resolveLiveRoomPrincipal")(
  function* (scope: McpInvocationContext.McpInvocationScope): Effect.fn.Return<McpRoomPrincipal> {
    if (scope.thread === undefined) return { kind: "unmanaged" };
    const port = yield* ThreadAccessPolicyPort;
    if (port === undefined) {
      return scope.roomAccess === undefined
        ? { kind: "unmanaged" }
        : { kind: "active_room_member", roomAccess: scope.roomAccess };
    }
    const resolution = yield* port
      .resolveThreadAccess(scope.thread.threadId)
      .pipe(Effect.catchCause(failClosedTombstoned));
    if (resolution.kind === "unmanaged") return { kind: "unmanaged" };
    if (resolution.kind === "tombstoned") {
      const roomId = "roomId" in resolution ? resolution.roomId : undefined;
      const instanceId = "instanceId" in resolution ? resolution.instanceId : undefined;
      const legacy = (resolution as { readonly reason?: "legacy_room" }).reason === "legacy_room";
      return {
        kind: "tombstoned",
        ...(roomId === undefined ? {} : { roomId }),
        ...(instanceId === undefined ? {} : { instanceId }),
        ...(legacy ? { reason: "legacy_room" as const } : {}),
        message: legacy
          ? threadAccessTombstoneMessage(scope.thread.threadId, resolution)
          : "The calling room member has been removed.",
      };
    }
    return { kind: "active_room_member", roomAccess: toRoomAccess(resolution) };
  },
);

const roomDenied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const tombstonedRoomMessage = (
  principal: Extract<McpRoomPrincipal, { readonly kind: "tombstoned" }>,
): string => principal.message ?? "The calling room member has been removed.";

const projectAllowedIds = (access: McpRoomAccess): ReadonlySet<ProjectId> =>
  new Set(access.allowedFolders.map((entry) => entry.projectId));

const threadAllowedIds = (access: McpRoomAccess): ReadonlySet<ProjectId> =>
  new Set(access.allowedFolders.map((entry) => entry.projectId));

const getShell = Effect.fn("mcp.roomAccessGate.getShell")(function* (threadId: ThreadId) {
  const threads = yield* Effect.serviceOption(ThreadManagementService);
  if (Option.isNone(threads)) return { available: false as const, shell: null };
  const shell = yield* threads.value
    .getThreadShell(threadId)
    .pipe(Effect.orElseSucceed(() => null));
  return { available: true as const, shell };
});

const folderAccessFor = (
  access: McpRoomAccess,
  projectId: ProjectId,
): RoomFolderAccessMode | undefined =>
  access.allowedFolders.find((entry) => entry.projectId === projectId)?.access;

const checkTargetThread = Effect.fn("mcp.roomAccessGate.checkTargetThread")(function* (
  targetThreadId: ThreadId,
  access: McpRoomAccess,
  callerThreadId: ThreadId | undefined,
  toolName: string,
) {
  if (targetThreadId === callerThreadId) return undefined;
  const driving = THREAD_DRIVING_TOOLS.has(toolName);
  const port = yield* ThreadAccessPolicyPort;
  let activeSameRoomMember = false;
  if (port !== undefined) {
    const resolution = yield* port
      .resolveThreadAccess(targetThreadId)
      .pipe(Effect.catchCause(failClosedTombstoned));
    if (resolution.kind === "tombstoned") {
      return roomDenied(
        (resolution as { readonly reason?: "legacy_room" }).reason === "legacy_room"
          ? threadAccessTombstoneMessage(targetThreadId, resolution)
          : "The target thread belongs to a removed room member.",
      );
    }
    if (resolution.kind === "active_room_member") {
      if (resolution.roomId !== access.roomId) {
        return roomDenied("Cross-room thread access is not allowed.");
      }
      activeSameRoomMember = true;
    }
  }
  if (access.isScratchZeroFolder && !activeSameRoomMember) {
    return roomDenied("Zero-folder room members can only access their own room's threads.");
  }
  if (driving && !activeSameRoomMember) {
    return roomDenied(
      "Room members can only drive their own thread or an active member of the same room.",
    );
  }
  const loaded = yield* getShell(targetThreadId);
  if (!loaded.available || loaded.shell === null) {
    return roomDenied("The target thread is not available to this room member.");
  }
  if (!access.isScratchZeroFolder && !threadAllowedIds(access).has(loaded.shell.projectId)) {
    return roomDenied("This room member is not authorized for the target thread's folder.");
  }
  if (driving && folderAccessFor(access, loaded.shell.projectId) !== "read-write") {
    return roomDenied("This room member cannot write to the target thread's read-only folder.");
  }
  return undefined;
});

export const checkRoomProjectAccess = (
  principal: McpRoomPrincipal,
  projectId: ProjectId,
  options?: { readonly write?: boolean },
): Effect.Effect<OrchestratorMcpFailure | undefined> => {
  if (principal.kind === "tombstoned") {
    return Effect.succeed(roomDenied(tombstonedRoomMessage(principal)));
  }
  if (principal.kind !== "active_room_member") return Effect.undefined;
  const access = principal.roomAccess;
  if (!access.allowMcp) {
    return Effect.succeed(roomDenied("This room member is not allowed to use N9 MCP tools."));
  }
  if (access.isScratchZeroFolder || access.allowedFolders.length === 0) {
    return Effect.succeed(
      roomDenied("Zero-folder room members cannot access project-scoped resources."),
    );
  }
  const folder = access.allowedFolders.find((entry) => entry.projectId === projectId);
  if (folder === undefined) {
    return Effect.succeed(roomDenied("This room member is not authorized for that project."));
  }
  if (options?.write === true && folder.access !== "read-write") {
    return Effect.succeed(roomDenied("This room member has read-only access to that project."));
  }
  return Effect.undefined;
};

export const checkRoomTargetThreadWrite = Effect.fn(
  "mcp.roomAccessGate.checkRoomTargetThreadWrite",
)(function* (
  principal: McpRoomPrincipal,
  thread: { readonly id: ThreadId; readonly projectId: ProjectId },
  callerThreadId: ThreadId | undefined,
): Effect.fn.Return<OrchestratorMcpFailure | undefined> {
  if (principal.kind === "tombstoned") {
    return roomDenied(tombstonedRoomMessage(principal));
  }
  if (principal.kind !== "active_room_member") return undefined;
  const access = principal.roomAccess;
  if (!access.allowMcp) {
    return roomDenied("This room member is not allowed to use N9 MCP tools.");
  }
  const projectDenial = yield* checkRoomProjectAccess(principal, thread.projectId, {
    write: true,
  });
  if (projectDenial !== undefined) return projectDenial;
  if (callerThreadId !== undefined && thread.id === callerThreadId) return undefined;
  const port = yield* ThreadAccessPolicyPort;
  if (port === undefined) {
    return roomDenied(
      "Room members can only modify their own thread or an active member of the same room.",
    );
  }
  const resolution = yield* port
    .resolveThreadAccess(thread.id)
    .pipe(Effect.catchCause(failClosedTombstoned));
  if (
    resolution.kind === "tombstoned" &&
    (resolution as { readonly reason?: "legacy_room" }).reason === "legacy_room"
  ) {
    return roomDenied(threadAccessTombstoneMessage(thread.id, resolution));
  }
  if (resolution.kind !== "active_room_member" || resolution.roomId !== access.roomId) {
    return roomDenied(
      "Room members can only modify their own thread or an active member of the same room.",
    );
  }
  return undefined;
});

const checkWorktreePath = Effect.fn("mcp.roomAccessGate.checkWorktreePath")(function* (
  access: McpRoomAccess,
  shell: { readonly projectId: ProjectId; readonly worktreePath: string | null },
) {
  if (shell.worktreePath === null) return undefined;
  if (access.isScratchZeroFolder) {
    if (
      access.scratchDir === undefined ||
      !isRealPathWithinRoot(shell.worktreePath, access.scratchDir)
    ) {
      return roomDenied("The thread's worktree is outside this room member's scratch folder.");
    }
    return undefined;
  }
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projects)) return roomDenied("Project workspace root is unavailable.");
  const project = yield* projects.value
    .getById(shell.projectId)
    .pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(project)) return roomDenied("The thread's project was not found.");
  if (!isRealPathWithinRoot(shell.worktreePath, project.value.workspaceRoot)) {
    return roomDenied("The thread's worktree is outside the allowed project folder.");
  }
  return undefined;
});

const isRealPathWithinAnyRoot = (candidate: string, roots: ReadonlyArray<string>): boolean => {
  try {
    return roots.some((root) => isRealPathWithinRoot(candidate, root));
  } catch {
    return false;
  }
};

const hasReadWriteFolder = (access: McpRoomAccess): boolean =>
  !access.isScratchZeroFolder &&
  access.allowedFolders.some((entry) => entry.access === "read-write");

const checkPreviewUpload = Effect.fn("mcp.roomAccessGate.checkPreviewUpload")(function* (
  access: McpRoomAccess,
  params: Readonly<Record<string, unknown>>,
) {
  if (access.isScratchZeroFolder || access.allowedFolders.length === 0) {
    return roomDenied("Zero-folder room members cannot upload files through a browser preview.");
  }
  const paths = params.paths;
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !paths.every((entry): entry is string => typeof entry === "string" && entry.length > 0)
  ) {
    return roomDenied("preview_act upload requires a non-empty list of paths.");
  }
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projects)) return roomDenied("Project workspace root is unavailable.");
  const roots: Array<string> = [];
  for (const folder of access.allowedFolders) {
    const project = yield* projects.value
      .getById(folder.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(project) && typeof project.value.workspaceRoot === "string") {
      roots.push(project.value.workspaceRoot);
    }
  }
  if (roots.length === 0)
    return roomDenied("No authorized project folder is available for uploads.");
  for (const candidate of paths) {
    if (!NodePath.isAbsolute(candidate)) {
      return roomDenied("Upload paths must be absolute.");
    }
    const contained = isRealPathWithinAnyRoot(candidate, roots);
    if (!contained) {
      return roomDenied("Upload paths must stay inside this room member's allowed folders.");
    }
  }
  return undefined;
});

const hasParentPathSegment = (candidate: string): boolean =>
  candidate.split(/[/\\]+/).some((segment) => segment === "..");

const isAllowedHtmlCandidate = (candidate: string, roots: ReadonlyArray<string>): boolean =>
  NodePath.isAbsolute(candidate) &&
  !isNetworkPath(candidate) &&
  !hasParentPathSegment(candidate) &&
  isRealPathWithinAnyRoot(candidate, roots);

const isStrictlyMissingPath = (candidate: string): boolean => {
  try {
    NodeFS.lstatSync(candidate);
    return false;
  } catch (error) {
    return (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { readonly code?: unknown }).code === "ENOENT"
    );
  }
};

const isAllowedHtmlReference = (reference: string, roots: ReadonlyArray<string>): boolean => {
  const candidates = filePathCandidatesFor(reference);
  const literal = candidates[0]!;
  const decoded = candidates[1];
  if (decoded === undefined) return isAllowedHtmlCandidate(literal, roots);
  if (!isAllowedHtmlCandidate(decoded, roots)) return false;
  if (isAllowedHtmlCandidate(literal, roots)) return true;
  return isStrictlyMissingPath(literal);
};

// The renderer runs findLocalImages after injecting the bootstrap; validate both parsings, plus
// plain-text attribute values (e.g. title="<head><img src=...>") so hidden markup cannot escape.
const collectHtmlLocalImages = (html: string): ReadonlyArray<string> => {
  const bootstrapped = injectHtmlRenderBootstrap(html);
  const references = new Set<string>();
  for (const source of [html, bootstrapped]) {
    for (const reference of findLocalImages(source)) references.add(reference.path);
    for (const reference of findLocalImages(source, { includePlainTextAttributes: true })) {
      references.add(reference.path);
    }
  }
  return [...references];
};

const readHtmlFileReferences = (
  filePath: string,
): { readonly ok: true; readonly references: ReadonlyArray<string> } | { readonly ok: false } => {
  try {
    const info = NodeFS.statSync(filePath);
    if (!info.isFile() || info.size > MAX_HTML_FILE_BYTES) return { ok: false };
    return {
      ok: true,
      references: collectHtmlLocalImages(NodeFS.readFileSync(filePath, "utf8")),
    };
  } catch {
    return { ok: false };
  }
};

const checkHtmlLocalPaths = Effect.fn("mcp.roomAccessGate.checkHtmlLocalPaths")(function* (
  access: McpRoomAccess,
  params: Readonly<Record<string, unknown>>,
) {
  const htmlPath = typeof params.path === "string" ? params.path : undefined;
  const references: Array<string> = [];
  if (params.path !== undefined && params.path !== null) {
    if (typeof params.path !== "string" || params.path.length === 0) {
      return roomDenied("html path must be a non-empty string.");
    }
    references.push(params.path);
  }
  if (typeof params.html === "string") {
    references.push(...collectHtmlLocalImages(params.html));
  }
  if (references.length === 0) return undefined;
  if (access.isScratchZeroFolder || access.allowedFolders.length === 0) {
    return roomDenied("Zero-folder room members cannot read local HTML files or images.");
  }
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projects)) return roomDenied("Project workspace root is unavailable.");
  const roots: Array<string> = [];
  for (const folder of access.allowedFolders) {
    const project = yield* projects.value
      .getById(folder.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(project) && typeof project.value.workspaceRoot === "string") {
      roots.push(project.value.workspaceRoot);
    }
  }
  if (roots.length === 0) {
    return roomDenied("No authorized project folder is available for local HTML files.");
  }
  for (const reference of references) {
    if (!isAllowedHtmlReference(reference, roots)) {
      return roomDenied(
        "Local HTML file and image paths must stay inside this room member's allowed folders.",
      );
    }
  }
  if (htmlPath !== undefined && typeof params.html !== "string") {
    const read = readHtmlFileReferences(htmlPath);
    if (!read.ok) {
      return roomDenied("The local HTML file could not be read.");
    }
    for (const reference of read.references) {
      if (!isAllowedHtmlReference(reference, roots)) {
        return roomDenied(
          "Local HTML file and image paths must stay inside this room member's allowed folders.",
        );
      }
    }
  }
  return undefined;
});

/**
 * Authorizer passed to HtmlRender so it re-checks each resolved image path inside the room member's
 * allowed project roots immediately before opening it, independent of the gate's HTML parsing.
 */
export const resolveRoomLocalImageAuthorizer = Effect.fn(
  "mcp.roomAccessGate.resolveRoomLocalImageAuthorizer",
)(function* (scope: McpInvocationContext.McpInvocationScope) {
  if (scope.thread === undefined) return undefined;
  const principal = yield* resolveLiveRoomPrincipal(scope);
  if (principal.kind === "unmanaged") return undefined;
  if (principal.kind === "tombstoned") return () => false;
  const access = principal.roomAccess;
  if (!access.allowMcp || access.isScratchZeroFolder || access.allowedFolders.length === 0) {
    return () => false;
  }
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  if (Option.isNone(projects)) return () => false;
  const roots: Array<string> = [];
  for (const folder of access.allowedFolders) {
    const project = yield* projects.value
      .getById(folder.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(project) && typeof project.value.workspaceRoot === "string") {
      roots.push(project.value.workspaceRoot);
    }
  }
  if (roots.length === 0) return () => false;
  return (realPath: string) => {
    try {
      return roots.some((root) => isRealPathWithinRoot(realPath, root));
    } catch {
      return false;
    }
  };
});

export const checkRoomToolCall = Effect.fn("mcp.roomAccessGate.checkRoomToolCall")(function* (
  name: string,
  params: Readonly<Record<string, unknown>>,
  principal: McpRoomPrincipal,
  callerThreadId: ThreadId | undefined,
  callerEnvironmentId?: EnvironmentId | undefined,
): Effect.fn.Return<OrchestratorMcpFailure | undefined> {
  if (principal.kind === "tombstoned") {
    return roomDenied(tombstonedRoomMessage(principal));
  }
  if (principal.kind !== "active_room_member") return undefined;
  const access = principal.roomAccess;
  if (!access.allowMcp) return roomDenied("This room member is not allowed to use N9 MCP tools.");
  if (access.allowedTools !== undefined && access.allowedTools !== null) {
    if (access.allowedTools.length === 0 || !access.allowedTools.includes(name)) {
      return roomDenied(`Tool '${name}' is not in this room member's allowedTools.`);
    }
  }
  const environmentTarget = params.environmentId;
  if (environmentTarget !== undefined && environmentTarget !== null) {
    const localEnvironmentId =
      callerEnvironmentId ??
      Option.getOrUndefined(yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext))
        ?.environmentId;
    if (
      typeof environmentTarget !== "string" ||
      localEnvironmentId === undefined ||
      environmentTarget !== localEnvironmentId
    ) {
      return roomDenied("Room members cannot target another environment.");
    }
  }
  if (CONTEXT_HUB_TOOLS.has(name)) {
    // Context Hub tools bind to the caller's live room principal, not a tool argument.
    return undefined;
  }
  if (ROOM_TASK_LEDGER_TOOLS.has(name)) {
    // Room task ledger tools bind to the caller's live room principal in all orchestration modes.
    return undefined;
  }
  if (DISPATCH_TOOLS.has(name)) {
    // Dispatch worker tools bind to the calling worker thread, not a tool argument.
    return undefined;
  }
  if (THREAD_ESCAPE_TOOLS.has(name)) {
    return roomDenied(`Tool '${name}' is not available to room members.`);
  }
  if (name === "n9_thread_transfer" && params.action !== "status") {
    return roomDenied("Room members cannot fork or transfer threads.");
  }
  if (PROJECT_MUTATION_TOOLS.has(name)) {
    return roomDenied(`Tool '${name}' is not available to room members.`);
  }
  if (
    Object.prototype.hasOwnProperty.call(params, "projectId") &&
    params.projectId !== undefined &&
    params.projectId !== null
  ) {
    if (
      typeof params.projectId !== "string" ||
      !projectAllowedIds(access).has(params.projectId as ProjectId)
    ) {
      return roomDenied("This room member is not authorized for that project.");
    }
  }
  if (name === "n9_project_read") {
    const projectId = typeof params.projectId === "string" ? params.projectId : undefined;
    if (projectId === undefined || !projectAllowedIds(access).has(projectId as ProjectId)) {
      return roomDenied("This room member is not authorized for that project.");
    }
  }
  if (name === "preview_act" && params.action === "upload") {
    const denial = yield* checkPreviewUpload(access, params);
    if (denial !== undefined) return denial;
  }
  if (name === "html_preview" || name === "html_render") {
    const denial = yield* checkHtmlLocalPaths(access, params);
    if (denial !== undefined) return denial;
  }
  const requiresReadWrite =
    REQUIRES_READ_WRITE.has(name) || (name === "preview_snapshot" && params.save === true);
  if (!hasReadWriteFolder(access) && requiresReadWrite) {
    return roomDenied(`Tool '${name}' requires a read-write room folder.`);
  }
  if (
    requiresReadWrite &&
    typeof params.projectId === "string" &&
    !access.allowedFolders.some(
      (entry) => entry.projectId === params.projectId && entry.access === "read-write",
    )
  ) {
    return roomDenied("This room member has read-only access to that project.");
  }
  const targets = new Set<ThreadId>();
  if (typeof params.threadId === "string") targets.add(params.threadId as ThreadId);
  if (typeof params.targetThreadId === "string") {
    targets.add(params.targetThreadId as ThreadId);
  }
  if (typeof params.thread === "string") targets.add(params.thread as ThreadId);
  for (const target of targets) {
    const denial = yield* checkTargetThread(target, access, callerThreadId, name);
    if (denial !== undefined) return denial;
  }
  if (name.startsWith("n9_worktree_")) {
    const wtTargets =
      targets.size > 0 ? [...targets] : callerThreadId !== undefined ? [callerThreadId] : [];
    for (const target of wtTargets) {
      const loaded = yield* getShell(target);
      if (!loaded.available || loaded.shell === null) {
        return roomDenied("The thread's worktree is not available to this room member.");
      }
      const worktreeDenial = yield* checkWorktreePath(access, loaded.shell);
      if (worktreeDenial !== undefined) return worktreeDenial;
    }
  }
  return undefined;
});

export const filterRoomToolResult = Effect.fn("mcp.roomAccessGate.filterRoomToolResult")(function* (
  name: string,
  result: unknown,
  principal: McpRoomPrincipal,
): Effect.fn.Return<unknown> {
  if (principal.kind !== "active_room_member") return result;
  if (result === null || typeof result !== "object") return result;
  const access = principal.roomAccess;
  if (name === "n9_project_list") {
    const page = result as { readonly projects?: ReadonlyArray<{ readonly id: ProjectId }> };
    if (!Array.isArray(page.projects)) return result;
    const allowed = projectAllowedIds(access);
    return {
      ...page,
      projects: page.projects.filter((project) => allowed.has(project.id)),
    };
  }
  if (name === "n9_thread_list" || name === "n9_thread_search") {
    const items =
      name === "n9_thread_list"
        ? ((
            result as {
              readonly threads?: ReadonlyArray<{
                readonly threadId: ThreadId;
                readonly projectId: ProjectId;
              }>;
            }
          ).threads ?? [])
        : ((
            result as {
              readonly matches?: ReadonlyArray<{
                readonly threadId: ThreadId;
                readonly projectId: ProjectId;
              }>;
            }
          ).matches ?? []);
    const kept = yield* Effect.forEach(items, (item) =>
      threadVisible(item.threadId, item.projectId, access).pipe(
        Effect.map((visible) => (visible ? item : undefined)),
      ),
    );
    const visible = kept.filter((item): item is (typeof items)[number] => item !== undefined);
    return name === "n9_thread_list"
      ? { ...(result as object), threads: visible, total: visible.length }
      : { ...(result as object), matches: visible };
  }
  return result;
});

const threadVisible = Effect.fn("mcp.roomAccessGate.threadVisible")(function* (
  threadId: ThreadId,
  projectId: ProjectId | undefined,
  access: McpRoomAccess,
) {
  const port = yield* ThreadAccessPolicyPort;
  if (access.isScratchZeroFolder) {
    if (port === undefined) return false;
    const resolution = yield* port
      .resolveThreadAccess(threadId)
      .pipe(Effect.catchCause(failClosedTombstoned));
    return resolution.kind === "active_room_member" && resolution.roomId === access.roomId;
  }
  if (projectId !== undefined && !threadAllowedIds(access).has(projectId)) return false;
  if (port === undefined) return true;
  const resolution = yield* port
    .resolveThreadAccess(threadId)
    .pipe(Effect.catchCause(failClosedTombstoned));
  if (resolution.kind === "tombstoned") return false;
  if (resolution.kind === "active_room_member" && resolution.roomId !== access.roomId) {
    return false;
  }
  return true;
});
