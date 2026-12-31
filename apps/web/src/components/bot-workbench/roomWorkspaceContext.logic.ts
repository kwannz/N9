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
  type RoomMember,
  type RoomMessageAuthor,
  type RoomSummary,
  type ScopedThreadRef,
} from "@n9tools/contracts";
import { isHostPath } from "@n9tools/shared/path";
import { msg, type Msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { RightPanelSurface } from "../../rightPanelStore";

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

/**
 * Surfaces tied to the previous active folder in a legacy multi-folder room:
 * relative workspace file tabs (which would 404 under the new workspaceRoot)
 * and the diff tab when the newly selected folder has no diff thread.
 */
export function surfacesToCloseOnFolderSwitch(
  surfaces: ReadonlyArray<RightPanelSurface>,
  nextDiffAvailable: boolean,
): ReadonlyArray<string> {
  const ids: string[] = [];
  for (const surface of surfaces) {
    if (
      surface.kind === "file" &&
      surface.attachment === undefined &&
      !isHostPath(surface.relativePath)
    ) {
      ids.push(surface.id);
    } else if (surface.kind === "diff" && !nextDiffAvailable) {
      ids.push(surface.id);
    }
  }
  return ids;
}

/**
 * Matches a room message author to an active bot member. Falls back to display
 * name only when exactly one active bot member has that name (ambiguous names return undefined).
 */
export function resolveAuthorMember(
  author: RoomMessageAuthor,
  members: readonly RoomMember[],
): RoomMember | undefined {
  if (author.kind !== "bot") return undefined;
  const activeBots = members.filter(
    (member) => member.kind === "bot" && member.status !== "removed",
  );
  if ("instanceId" in author && author.instanceId !== undefined) {
    const byInstance = activeBots.find((member) => member.instanceId === author.instanceId);
    if (byInstance !== undefined) return byInstance;
  }
  if (author.botId !== undefined) {
    const byBotId = activeBots.find(
      (member) => member.sourceBotId === author.botId || member.botId === author.botId,
    );
    if (byBotId !== undefined) return byBotId;
  }
  const byName = activeBots.filter((member) => member.name === author.name);
  return byName.length === 1 ? byName[0] : undefined;
}

/**
 * Collects unique workspace directories relevant to a Bot across its standalone
 * workspace and every active room it belongs to, for resolving relative file links.
 */
export function collectBotAgentDirectories(input: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly botCwd: string | undefined;
  readonly rooms: ReadonlyArray<RoomSummary>;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly snapshot: OrchestrationV2ShellSnapshot | null;
}): ReadonlyArray<string> {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addDir = (dir: string | null | undefined) => {
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    dirs.push(dir);
  };
  addDir(input.botCwd);
  for (const summary of input.rooms) {
    if (summary.room.archivedAt !== null) continue;
    const isMember = summary.members.some(
      (member) =>
        member.kind === "bot" &&
        member.status !== "removed" &&
        (member.sourceBotId === input.botId || member.botId === input.botId),
    );
    if (!isMember) continue;
    const ctx = resolveRoomWorkspaceContext({
      environmentId: input.environmentId,
      summary,
      projects: input.projects,
      snapshot: input.snapshot,
    });
    for (const root of ctx.allWorkspaceRoots) {
      addDir(root);
    }
  }
  return dirs;
}
