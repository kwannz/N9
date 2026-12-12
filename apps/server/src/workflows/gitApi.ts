// 职责：workflow 定义可调用的集成原语：把一个已验证提交号合并进当前检出的分支，并报告结果。
// 边界：只在 step / onEnd 的上下文里可用；Git 命令由 GitVcsDriver 执行，定义文件不直接拼命令。
// 不变量：source 分支头必须等于传入的已验证提交；冲突以数据返回且工作树保持干净；仓库 hooks 不执行。
import type { GitCommandError } from "@t4tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type {
  GitMergeInput,
  GitMergeRefusedError,
  GitMergeResult,
  GitVcsDriver,
} from "../vcs/GitVcsDriver.ts";
import { checkOptions } from "./options.ts";

/** What `git.merge` takes: the branch, the commit someone verified, and the checkout to merge in. */
const WorkflowMergeInput = Schema.Struct({
  /** The checkout whose current branch receives the merge; an absolute folder path. */
  cwd: Schema.String,
  /** The branch that must still be at `commit`. */
  source: Schema.String,
  /** The verified commit: a source branch that moved past it is refused, nothing merged. */
  commit: Schema.String,
  /** The branch checked out at `cwd`. Another one there is refused. */
  target: Schema.optional(Schema.String),
  /** The merge commit's message. */
  message: Schema.optional(Schema.String),
});
export type WorkflowMergeInput = typeof WorkflowMergeInput.Type;

/** How a merge ended: a merged head, or the conflicted paths with the target head unchanged. */
const WorkflowMergeResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("merged"), commit: Schema.String }),
  Schema.Struct({
    status: Schema.Literal("conflict"),
    files: Schema.Array(Schema.String),
    head: Schema.String,
  }),
]);
export type WorkflowMergeResult = typeof WorkflowMergeResult.Type;

/** `git.merge` outside a step, or on a server whose checkout has no Git driver. */
export class WorkflowGitError extends Schema.TaggedError<WorkflowGitError>()("WorkflowGitError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** Where a step reaches Git. The engine provides it from the server's driver, when it has one. */
export class WorkflowGit extends Context.Service<
  WorkflowGit,
  {
    readonly merge: (
      input: GitMergeInput,
    ) => Effect.Effect<GitMergeResult, WorkflowGitError | GitMergeRefusedError | GitCommandError>;
  }
>()("t4/workflows/gitApi/WorkflowGit") {}

export const makeWorkflowGit = (
  driver: Pick<GitVcsDriver["Service"], "merge">,
): WorkflowGit["Service"] =>
  WorkflowGit.of({
    merge: Effect.fn("WorkflowGit.merge")(function* (input: GitMergeInput) {
      if (driver.merge === undefined) {
        return yield* new WorkflowGitError({
          reason: "This server's Git driver cannot merge commits.",
        });
      }
      return yield* driver.merge(input);
    }),
  });

/**
 * The integration primitive: merge the verified commit `commit` of branch `source` into the
 * branch checked out at `cwd`, with a merge commit and the repository's hooks off. A conflict
 * comes back as data with its files, after the merge is ended and the worktree is clean; the
 * same call replayed is one merge. Inside `step` or `onEnd`: it changes the checkout.
 */
export const git = {
  merge: (
    input: WorkflowMergeInput,
  ): Effect.Effect<
    WorkflowMergeResult,
    WorkflowGitError | GitMergeRefusedError | GitCommandError
  > => {
    checkOptions("git.merge", input, ["cwd", "source", "commit", "target", "message"]);
    for (const field of ["cwd", "source", "commit"] as const) {
      const value = input?.[field];
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`git.merge needs \`${field}\` as a non-empty path or ref name.`);
      }
    }
    return Effect.flatMap(Effect.serviceOption(WorkflowGit), (found) =>
      Option.isNone(found)
        ? Effect.fail(
            new WorkflowGitError({
              reason:
                "git.merge runs inside a step or onEnd, in a checkout this server can reach. Call it there.",
            }),
          )
        : found.value.merge(input),
    );
  },
};
