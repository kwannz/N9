import * as Schema from "effect/Schema";

import { NonBlankString, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** `git` folders are repositories with their own history; `plain` folders are only files. */
export const WorkspaceFolderState = Schema.Literals(["git", "plain", "missing"]);
export type WorkspaceFolderState = typeof WorkspaceFolderState.Type;

export const WorkspaceFolder = Schema.Struct({
  name: TrimmedNonEmptyString,
  path: NonBlankString,
  state: WorkspaceFolderState,
  /** Found inside the project folder by the server, not added by someone. */
  discovered: Schema.optional(Schema.Boolean),
  /** False for a `git` folder with no commit yet, which a worktree has nothing to check out of. */
  hasCommits: Schema.optional(Schema.Boolean),
});
export type WorkspaceFolder = typeof WorkspaceFolder.Type;

export const WorkspaceListFoldersInput = Schema.Struct({
  projectId: ProjectId,
});
export type WorkspaceListFoldersInput = typeof WorkspaceListFoldersInput.Type;

export const WorkspaceListFoldersResult = Schema.Struct({
  /** The repositories found inside the project folder now, then the folders someone added. */
  folders: Schema.Array(WorkspaceFolder),
});
export type WorkspaceListFoldersResult = typeof WorkspaceListFoldersResult.Type;

export const WorkspaceScanFoldersInput = Schema.Struct({
  workspaceRoot: TrimmedNonEmptyString,
});
export type WorkspaceScanFoldersInput = typeof WorkspaceScanFoldersInput.Type;

export const WorkspaceScannedFolder = Schema.Struct({
  /** Absolute path on the environment. */
  path: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  isGitRepository: Schema.Boolean,
  /** `child` sits one level under the scanned folder; `code-workspace` came from that file. */
  source: Schema.Literals(["child", "code-workspace"]),
});
export type WorkspaceScannedFolder = typeof WorkspaceScannedFolder.Type;

export const WorkspaceScanFoldersResult = Schema.Struct({
  /** Resolved path of the scanned folder. */
  workspaceRoot: TrimmedNonEmptyString,
  isGitRepository: Schema.Boolean,
  /** The `.code-workspace` file the listed folders came from, when one was read. */
  codeWorkspaceFile: Schema.NullOr(TrimmedNonEmptyString),
  folders: Schema.Array(WorkspaceScannedFolder),
});
export type WorkspaceScanFoldersResult = typeof WorkspaceScanFoldersResult.Type;

/** A new worktree thread isolates every tracked repository by default only up to this many. */
export const TASK_FOLDER_DEFAULT_REPOSITORIES_MAX = 8;

/** A tracked repository's own worktree inside a thread's task folder. */
export const TaskFolderRepository = Schema.Struct({
  /** The tracked folder's path, as the project stores it. */
  repositoryPath: NonBlankString,
  worktreePath: NonBlankString,
  name: TrimmedNonEmptyString,
});
export type TaskFolderRepository = typeof TaskFolderRepository.Type;

/**
 * The folder a worktree thread of a multi-repository project works in: the project folder and
 * each chosen repository at the same relative places, every repository on the thread's branch.
 */
export const TaskFolder = Schema.Struct({
  root: TrimmedNonEmptyString,
  projectId: ProjectId,
  /** The project folder this was laid out from. */
  projectRoot: TrimmedNonEmptyString,
  /** The folder `root` stands in for: a path below it sits at the same place below `root`. */
  anchor: TrimmedNonEmptyString,
  /** Where the project folder sits inside `root`: the thread's `worktreePath`. */
  projectPath: TrimmedNonEmptyString,
  /** False when the project folder is not a repository: `projectPath` then links to its files. */
  projectIsWorktree: Schema.Boolean,
  repositories: Schema.Array(TaskFolderRepository),
});
export type TaskFolder = typeof TaskFolder.Type;

export const WorkspaceTaskFolderInput = Schema.Struct({
  /** A thread's `worktreePath`, or any path inside its task folder. */
  worktreePath: TrimmedNonEmptyString,
});
export type WorkspaceTaskFolderInput = typeof WorkspaceTaskFolderInput.Type;

export const WorkspaceTaskFolderResult = Schema.Struct({
  /** Null for a thread whose worktree is a single checkout. */
  taskFolder: Schema.NullOr(TaskFolder),
});
export type WorkspaceTaskFolderResult = typeof WorkspaceTaskFolderResult.Type;

export const WorkspaceAddTaskFolderRepositoryInput = Schema.Struct({
  threadId: ThreadId,
  /** One of the project's tracked Git folders. */
  repositoryPath: NonBlankString,
});
export type WorkspaceAddTaskFolderRepositoryInput =
  typeof WorkspaceAddTaskFolderRepositoryInput.Type;

export const WorktreeLayoutCommandKind = Schema.Literals(["create", "remove"]);
export type WorktreeLayoutCommandKind = typeof WorktreeLayoutCommandKind.Type;

/** One of a project's `worktreeLayout` commands, as its `n9.json` holds it now. */
export const WorktreeLayoutCommand = Schema.Struct({
  kind: WorktreeLayoutCommandKind,
  command: Schema.String,
  /** A person approved this exact text for this project. */
  approved: Schema.Boolean,
});
export type WorktreeLayoutCommand = typeof WorktreeLayoutCommand.Type;

export const WorkspaceLayoutCommandsInput = Schema.Struct({
  projectId: ProjectId,
});
export type WorkspaceLayoutCommandsInput = typeof WorkspaceLayoutCommandsInput.Type;

export const WorkspaceLayoutCommandsResult = Schema.Struct({
  /** Empty for a project that declares no `worktreeLayout`. */
  commands: Schema.Array(WorktreeLayoutCommand),
});
export type WorkspaceLayoutCommandsResult = typeof WorkspaceLayoutCommandsResult.Type;

export const WorkspaceApproveLayoutCommandsInput = Schema.Struct({
  projectId: ProjectId,
  approvals: Schema.Array(
    Schema.Struct({
      kind: WorktreeLayoutCommandKind,
      /** The text the person was shown, so a file that changed since is not approved unseen. Null withdraws the approval. */
      command: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4096))),
    }),
  ),
});
export type WorkspaceApproveLayoutCommandsInput = typeof WorkspaceApproveLayoutCommandsInput.Type;

/** Settings a folder brings for agents to load, such as `.mcp.json`. */
export const FolderTrustFile = Schema.Struct({
  /** Relative to the folder asked about. */
  path: Schema.String,
  /** Provider drivers that would load it. */
  drivers: Schema.Array(Schema.String),
});
export type FolderTrustFile = typeof FolderTrustFile.Type;

const FolderTrustFields = {
  /** What an answer covers: the main checkout of the folder's repository, or the folder itself. */
  folder: Schema.String,
  /**
   * `in-use` folders ran agents before N9 asked, and still hold only the settings they held then.
   * Agents load a folder's settings in `trusted` and `in-use` alone.
   */
  state: Schema.Literals(["trusted", "in-use", "undecided", "declined"]),
  files: Schema.Array(FolderTrustFile),
};

export const FolderTrust = Schema.Struct({
  ...FolderTrustFields,
  /**
   * Worktrees of this repository that hold someone else's commits, such as a pull request from a
   * fork. Each has an answer of its own.
   */
  separateCheckouts: Schema.optionalKey(Schema.Array(Schema.Struct(FolderTrustFields))),
});
export type FolderTrust = typeof FolderTrust.Type;

export const WorkspaceFolderTrustInput = Schema.Struct({ cwd: TrimmedNonEmptyString });
export type WorkspaceFolderTrustInput = typeof WorkspaceFolderTrustInput.Type;

export const WorkspaceSetFolderTrustInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  trusted: Schema.Boolean,
});
export type WorkspaceSetFolderTrustInput = typeof WorkspaceSetFolderTrustInput.Type;

export class FolderTrustError extends Schema.TaggedError<FolderTrustError>()("FolderTrustError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class TaskFolderError extends Schema.TaggedError<TaskFolderError>()("TaskFolderError", {
  operation: Schema.Literals(["plan", "create", "add-repository", "remove", "read", "approve"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export class WorkspaceFoldersError extends Schema.TaggedError<WorkspaceFoldersError>()(
  "WorkspaceFoldersError",
  {
    operation: Schema.Literals(["list", "scan"]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}
