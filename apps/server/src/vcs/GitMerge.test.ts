// 职责：验证集成原语按已验证提交号合并、拒绝移动的分支头、冲突以数据返回并保持工作树干净。
// 边界：只驱动真实 GitVcsDriver 与临时仓库，不经过 workflow 引擎，也不触碰主检出。
// 不变量：合并期间仓库 hooks 不执行；相同参数重放 N 次只留下一个合并提交。
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { GitCommandError } from "@t4tools/contracts";
import * as ServerConfig from "../config.ts";
import { git as workflowGit, makeWorkflowGit, WorkflowGit } from "../workflows/gitApi.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t4-git-merge-test-",
});
const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
    driver.execute({ operation: "test.merge.git", cwd, args, timeoutMs: 20_000 }),
  );

const write = (cwd: string, file: string, contents: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.writeFileString(path.join(cwd, file), contents);
  });

const tempRepo = Effect.fn("test.merge.tempRepo")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const cwd = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "git-merge-test-" }),
  );
  yield* git(cwd, ["init", "-q", "-b", "main"]);
  yield* git(cwd, ["config", "user.email", "test@example.com"]);
  yield* git(cwd, ["config", "user.name", "Test"]);
  yield* write(cwd, "README.md", "base\n");
  yield* git(cwd, ["add", "."]);
  yield* git(cwd, ["commit", "-q", "-m", "base"]);
  return cwd;
});

const commitOn = (cwd: string, branch: string, file: string, contents: string, force = false) =>
  Effect.gen(function* () {
    yield* git(cwd, ["switch", "-q", "-c", branch]);
    yield* write(cwd, file, contents);
    yield* git(cwd, force ? ["add", "-f", "."] : ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", `${branch} work`]);
    return (yield* git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
  });

const headOf = (cwd: string) =>
  Effect.map(git(cwd, ["rev-parse", "HEAD"]), (result) => result.stdout.trim());

const headParents = (cwd: string) =>
  Effect.map(git(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"]), (result) =>
    result.stdout.trim().split(" "),
  );

const mergeOf = (
  cwd: string,
  source: string,
  commit: string,
  extra: Partial<Omit<GitVcsDriver.GitMergeInput, "cwd" | "source" | "commit">> = {},
) =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
    driver.merge === undefined
      ? Effect.die(new Error("GitVcsDriver.merge is missing"))
      : driver.merge({ cwd, source, commit, ...extra }),
  );

const statusClean = (cwd: string) =>
  Effect.map(git(cwd, ["status", "--porcelain"]), (result) => result.stdout === "");

const noMergeHead = (cwd: string) =>
  Effect.map(
    Effect.flatMap(GitVcsDriver.GitVcsDriver, (driver) =>
      driver.execute({
        operation: "test.merge.mergeHead",
        cwd,
        args: ["rev-parse", "-q", "--verify", "MERGE_HEAD"],
        allowNonZeroExit: true,
      }),
    ),
    (result) => result.exitCode !== 0,
  );

it.effect("merges the verified commit, and refuses a branch head that is not it", () =>
  Effect.gen(function* () {
    const cwd = yield* tempRepo();
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* write(cwd, "main.txt", "main\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "main work"]);
    const before = yield* headOf(cwd);

    const merged = yield* mergeOf(cwd, "feature", feature, { target: "main" });
    assert.equal(merged.status, "merged");
    if (merged.status !== "merged") return;
    const parents = yield* headParents(cwd);
    assert.deepEqual(parents.slice(1), [before, feature]);
    assert.equal(merged.commit, parents[0]);

    // The verified commit is already in the target's history: moving the source branch does not
    // make a replay of that merge a different merge.
    yield* git(cwd, ["switch", "-q", "feature"]);
    yield* write(cwd, "feature.txt", "feature moved\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "more work"]);
    const moved = yield* headOf(cwd);
    yield* git(cwd, ["switch", "-q", "main"]);
    const mainHead = yield* headOf(cwd);
    const replayed = yield* mergeOf(cwd, "feature", feature, { target: "main" });
    assert.equal(replayed.status, "merged");
    if (replayed.status === "merged") assert.equal(replayed.commit, mainHead);
    assert.equal(yield* headOf(cwd), mainHead);

    // A commit that is not in the target's history still refuses a source that moved past it.
    yield* git(cwd, ["switch", "-q", "feature"]);
    yield* write(cwd, "feature.txt", "feature moved again\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "yet more work"]);
    const movedAgain = yield* headOf(cwd);
    yield* git(cwd, ["switch", "-q", "main"]);
    const refused = yield* mergeOf(cwd, "feature", moved, { target: "main" }).pipe(Effect.flip);
    assert.equal(refused._tag, "GitMergeRefusedError");
    assert.equal(yield* headOf(cwd), mainHead);
    // The refusal names both the expected commit and the head it found.
    if (refused._tag === "GitMergeRefusedError") {
      assert.equal(refused.expected, moved);
      assert.equal(refused.head, movedAgain);
    }
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("refuses a merge that would overwrite an ignored local file", () =>
  Effect.gen(function* () {
    const cwd = yield* tempRepo();
    yield* write(cwd, ".gitignore", ".env\n");
    yield* git(cwd, ["add", ".gitignore"]);
    yield* git(cwd, ["commit", "-q", "-m", "ignore .env"]);
    yield* write(cwd, ".env", "SECRET=local\n");

    const feature = yield* commitOn(cwd, "feature", ".env", "SECRET=agent\n", true);
    yield* git(cwd, ["switch", "-q", "main"]);
    // The target checkout keeps its own ignored local file; switching back dropped feature's copy.
    yield* write(cwd, ".env", "SECRET=local\n");

    const refused = yield* mergeOf(cwd, "feature", feature, { target: "main" }).pipe(Effect.flip);
    assert.equal(refused._tag, "GitMergeRefusedError");
    if (refused._tag === "GitMergeRefusedError") assert.match(refused.reason, /ignored local/u);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    assert.equal(yield* fileSystem.readFileString(path.join(cwd, ".env")), "SECRET=local\n");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("accepts SHA-256 and uppercase commit ids", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "git-merge-sha256-test-" }),
    );
    yield* git(cwd, ["init", "-q", "-b", "main", "--object-format=sha256"]);
    yield* git(cwd, ["config", "user.email", "test@example.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* write(cwd, "README.md", "base\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "base"]);
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
    assert.equal(feature.length, 64);
    yield* git(cwd, ["switch", "-q", "main"]);

    const merged = yield* mergeOf(cwd, "feature", feature.toUpperCase(), { target: "main" });
    assert.equal(merged.status, "merged");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("reports a conflict, ends the merge, and leaves the worktree clean", () =>
  Effect.gen(function* () {
    const cwd = yield* tempRepo();
    const feature = yield* commitOn(cwd, "feature", "README.md", "feature\n");
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* write(cwd, "README.md", "main\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "main work"]);
    const before = yield* headOf(cwd);

    const first = yield* mergeOf(cwd, "feature", feature);
    assert.equal(first.status, "conflict");
    if (first.status !== "conflict") return;
    assert.deepEqual(first.files, ["README.md"]);
    assert.equal(first.head, before);
    assert.isTrue(yield* statusClean(cwd));
    assert.isTrue(yield* noMergeHead(cwd));

    // A replay reports the same conflict without leaving a new merge state.
    const again = yield* mergeOf(cwd, "feature", feature);
    assert.deepEqual(again, first);
    assert.isTrue(yield* statusClean(cwd));
    assert.isTrue(yield* noMergeHead(cwd));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("runs no repository hook while merging", () =>
  Effect.gen(function* () {
    const cwd = yield* tempRepo();
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* write(cwd, "main.txt", "main\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "main work"]);

    const path = yield* Path.Path;
    const fileSystem = yield* FileSystem.FileSystem;
    const marker = path.join(cwd, "hook-ran");
    for (const hook of ["pre-merge-commit", "commit-msg", "post-merge"]) {
      const file = path.join(cwd, ".git", "hooks", hook);
      yield* fileSystem.writeFileString(
        file,
        `#!/bin/sh\necho ${hook} >> ${JSON.stringify(marker)}\n`,
      );
      yield* fileSystem.chmod(file, 0o755);
    }

    const merged = yield* mergeOf(cwd, "feature", feature, { target: "main" });
    assert.equal(merged.status, "merged");
    assert.isFalse(yield* fileSystem.exists(marker));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("refuses to merge over uncommitted changes", () =>
  Effect.gen(function* () {
    const cwd = yield* tempRepo();
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* write(cwd, "main.txt", "main\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "main work"]);
    yield* write(cwd, "README.md", "dirty\n");
    const before = yield* headOf(cwd);

    const refused = yield* mergeOf(cwd, "feature", feature).pipe(Effect.flip);
    assert.equal(refused._tag, "GitMergeRefusedError");
    assert.equal(yield* headOf(cwd), before);
    assert.isTrue(yield* noMergeHead(cwd));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("the workflow primitive merges through the driver, and refuses without it", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* tempRepo();
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* write(cwd, "main.txt", "main\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "main work"]);

    const merged = yield* workflowGit
      .merge({ cwd, source: "feature", commit: feature, target: "main" })
      .pipe(Effect.provideService(WorkflowGit, makeWorkflowGit(driver)));
    assert.equal(merged.status, "merged");

    // Outside a step's context there is no service, so the call says so and runs no Git command.
    const refused = yield* workflowGit
      .merge({ cwd, source: "feature", commit: feature, target: "main" })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "WorkflowGitError");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("replaying the same merge N times is one merge", () =>
  Effect.forEach(
    [1, 2, 3, 5],
    (count) =>
      Effect.gen(function* () {
        const cwd = yield* tempRepo();
        const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
        yield* git(cwd, ["switch", "-q", "main"]);
        yield* write(cwd, "main.txt", "main\n");
        yield* git(cwd, ["add", "."]);
        yield* git(cwd, ["commit", "-q", "-m", "main work"]);

        let head: string | undefined;
        for (let attempt = 0; attempt < count; attempt++) {
          const merged = yield* mergeOf(cwd, "feature", feature);
          assert.equal(merged.status, "merged");
          if (merged.status !== "merged") return;
          if (head === undefined) head = merged.commit;
          assert.equal(merged.commit, head);
          assert.equal(yield* headOf(cwd), head);
        }
        const merges = yield* git(cwd, ["rev-list", "--min-parents=2", "--count", "HEAD"]);
        assert.equal(merges.stdout.trim(), "1");
        const contains = yield* git(cwd, ["merge-base", "--is-ancestor", feature, "HEAD"]).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        assert.isDefined(contains);
      }).pipe(Effect.scoped),
    { discard: true },
  ).pipe(Effect.provide(layerTest)),
);

it.effect("refuses a moving ref as the verified commit or as the source", () =>
  Effect.gen(function* () {
    const cwd = yield* tempRepo();
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "work\n");
    yield* git(cwd, ["switch", "-q", "main"]);

    const commitIsBranch = yield* mergeOf(cwd, "feature", "feature").pipe(Effect.flip);
    assert.equal(commitIsBranch._tag, "GitMergeRefusedError");

    const sourceIsSha = yield* mergeOf(cwd, feature, feature).pipe(Effect.flip);
    assert.equal(sourceIsSha._tag, "GitMergeRefusedError");
    assert.isTrue(yield* statusClean(cwd));
    assert.isTrue(yield* noMergeHead(cwd));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
