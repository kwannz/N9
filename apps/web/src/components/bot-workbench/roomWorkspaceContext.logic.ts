import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import {
  isPendingRoomThreadId,
  roomMemberThreadIds,
  roomMountedFolders,
} from "@n9tools/client-runtime/state/rooms";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/shell";
import {
  roomHasRealHostThread,
  roomProjectBinding,
  type EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  type ProjectId,
  type RoomSummary,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

export type RoomWorkspaceMode = "bound" | "legacy-multi-folder" | "legacy-zero-folder";

export interface RoomWorkspaceContext {
  readonly mode: RoomWorkspaceMode;
  readonly mountedProjects: ReadonlyArray<EnvironmentProject>;
  readonly activeProject: EnvironmentProject | null;
  readonly activeWorkspaceRoot: string | undefined;
  readonly allWorkspaceRoots: ReadonlyArray<string>;
  readonly diffThreadRef: ScopedThreadRef | null;
  readonly filesAvailable: boolean;
  readonly diffAvailable: boolean;
  readonly terminalAvailable: boolean;
  readonly filesDisabledReason: string | null;
  readonly diffDisabledReason: string | null;
  readonly terminalDisabledReason: string | null;
}

const DISABLED_FILES_ZERO_FOLDER: string | Msg = msg("Bind a project folder to browse files");
const DISABLED_DIFF_ZERO_FOLDER: string | Msg = msg("Requires a bound Git project");
const DISABLED_DIFF_LEGACY_MULTI: string | Msg = msg(
  "Bind this legacy room to a project to view Git diff",
);
const DISABLED_TERMINAL_ZERO_FOLDER: string | Msg = msg(
  "Bind this room to a project folder to open a terminal",
);

export function resolveRoomWorkspaceContext(input: {
  readonly environmentId: EnvironmentId;
  readonly summary: RoomSummary;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
  readonly selectedProjectId?: ProjectId | null | undefined;
  readonly resolve?: MessageResolver;
}): RoomWorkspaceContext {
  const resolve = input.resolve ?? m;
  const { room, members } = input.summary;
  const projectById = new Map(
    input.projects
      .filter((project) => project.environmentId === input.environmentId)
      .map((project) => [project.id, project]),
  );

  const mountedIds: ProjectId[] = [];
  const seenIds = new Set<string>();
  const addId = (projectId: ProjectId | null | undefined) => {
    if (!projectId || seenIds.has(projectId)) return;
    seenIds.add(projectId);
    mountedIds.push(projectId);
  };
  if (roomProjectBinding(room) === "project") {
    addId(room.projectId);
  }
  for (const folder of roomMountedFolders(room)) {
    addId(folder.projectId);
  }
  if (mountedIds.length === 0 && room.isZeroFolder !== true && room.projectId) {
    addId(room.projectId);
  }

  const mountedProjects = mountedIds
    .map((projectId) => projectById.get(projectId))
    .filter((project): project is EnvironmentProject => project !== undefined);

  const allWorkspaceRoots: string[] = [];
  const seenRoots = new Set<string>();
  const addRoot = (root: string | null | undefined) => {
    if (!root || seenRoots.has(root)) return;
    seenRoots.add(root);
    allWorkspaceRoots.push(root);
  };
  for (const project of mountedProjects) addRoot(project.workspaceRoot);
  const threadById = new Map((input.snapshot?.threads ?? []).map((thread) => [thread.id, thread]));
  for (const member of members) {
    if (member.kind !== "bot" || member.status === "removed") continue;
    for (const threadId of roomMemberThreadIds(member)) {
      const thread = threadById.get(threadId);
      if (thread === undefined) continue;
      addRoot(thread.worktreePath);
      addRoot(projectById.get(thread.projectId)?.workspaceRoot);
    }
  }

  if (roomProjectBinding(room) === "project") {
    const boundProject = projectById.get(room.projectId) ?? mountedProjects[0] ?? null;
    if (boundProject !== null) {
      const hasRealHost = roomHasRealHostThread(room);
      const diffThreadRef = hasRealHost
        ? scopeThreadRef(input.environmentId, room.hostThreadId)
        : null;
      return {
        mode: "bound",
        mountedProjects: [boundProject],
        activeProject: boundProject,
        activeWorkspaceRoot: boundProject.workspaceRoot,
        allWorkspaceRoots,
        diffThreadRef,
        filesAvailable: true,
        diffAvailable: diffThreadRef !== null,
        terminalAvailable: true,
        filesDisabledReason: null,
        diffDisabledReason: diffThreadRef !== null ? null : resolve(DISABLED_DIFF_ZERO_FOLDER),
        terminalDisabledReason: null,
      };
    }
  }

  if (room.isZeroFolder === true || mountedProjects.length === 0) {
    return {
      mode: "legacy-zero-folder",
      mountedProjects: [],
      activeProject: null,
      activeWorkspaceRoot: undefined,
      allWorkspaceRoots,
      diffThreadRef: null,
      filesAvailable: false,
      diffAvailable: false,
      terminalAvailable: false,
      filesDisabledReason: resolve(DISABLED_FILES_ZERO_FOLDER),
      diffDisabledReason: resolve(DISABLED_DIFF_ZERO_FOLDER),
      terminalDisabledReason: resolve(DISABLED_TERMINAL_ZERO_FOLDER),
    };
  }

  const activeProject =
    (input.selectedProjectId == null
      ? undefined
      : mountedProjects.find((project) => project.id === input.selectedProjectId)) ??
    mountedProjects[0]!;

  let memberDiffThreadRef: ScopedThreadRef | null = null;
  for (const member of members) {
    if (member.kind !== "bot" || member.status === "removed") continue;
    for (const threadId of roomMemberThreadIds(member)) {
      if (isPendingRoomThreadId(threadId)) continue;
      const thread = threadById.get(threadId);
      if (thread !== undefined && thread.projectId === activeProject.id) {
        memberDiffThreadRef = scopeThreadRef(input.environmentId, thread.id);
        break;
      }
    }
    if (memberDiffThreadRef !== null) break;
  }

  return {
    mode: "legacy-multi-folder",
    mountedProjects,
    activeProject,
    activeWorkspaceRoot: activeProject.workspaceRoot,
    allWorkspaceRoots,
    diffThreadRef: memberDiffThreadRef,
    filesAvailable: true,
    diffAvailable: memberDiffThreadRef !== null,
    terminalAvailable: true,
    filesDisabledReason: null,
    diffDisabledReason: memberDiffThreadRef !== null ? null : resolve(DISABLED_DIFF_LEGACY_MULTI),
    terminalDisabledReason: null,
  };
}
