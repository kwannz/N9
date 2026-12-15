// 职责：验证集成原语按已验证提交号合并、拒绝移动的分支头、冲突以数据返回并保持工作树干净。
// 边界：只驱动真实 GitVcsDriver 与临时仓库，不经过 workflow 引擎，也不触碰主检出。
// 不变量：合并期间仓库 hooks 不执行；相同参数重放 N 次只留下一个合并提交。
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { GitCommandError } from "@n9tools/contracts";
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

const writeNested = (cwd: string, file: string, contents: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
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

it.effect("refuses a merge that would replace an ignored local directory with a file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* tempRepo();
    yield* write(cwd, ".gitignore", "logs/\n");
    yield* git(cwd, ["add", ".gitignore"]);
    yield* git(cwd, ["commit", "-q", "-m", "ignore logs/"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "logs"), { recursive: true });
    yield* write(cwd, "logs/local.log", "local output\n");

    // 合并把 `logs` 变成一个文件：本地的忽略目录必须先报冲突，而不是被静默清空。
    yield* fileSystem.remove(path.join(cwd, "logs"), { recursive: true });
    const feature = yield* commitOn(cwd, "feature", "logs", "now a file\n", true);
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "logs"), { recursive: true });
    yield* write(cwd, "logs/local.log", "local output\n");

    const refused = yield* mergeOf(cwd, "feature", feature, { target: "main" }).pipe(Effect.flip);
    assert.equal(refused._tag, "GitMergeRefusedError");
    if (refused._tag === "GitMergeRefusedError") assert.match(refused.reason, /ignored local/u);
    assert.equal(
      yield* fileSystem.readFileString(path.join(cwd, "logs/local.log")),
      "local output\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("refuses a merge that would write under an ignored local file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* tempRepo();
    yield* write(cwd, ".gitignore", "cache\n");
    yield* git(cwd, ["add", ".gitignore"]);
    yield* git(cwd, ["commit", "-q", "-m", "ignore cache"]);
    yield* write(cwd, "cache", "local cache file\n");

    // 本地的忽略文件 `cache` 正是合并要写的目录的祖先：D/F 前缀冲突。
    yield* fileSystem.remove(path.join(cwd, "cache"));
    yield* git(cwd, ["switch", "-q", "-c", "cache-feature"]);
    yield* writeNested(cwd, "cache/entry.bin", "agent output\n");
    yield* git(cwd, ["add", "-f", "."]);
    yield* git(cwd, ["commit", "-q", "-m", "feature work"]);
    const feature = (yield* git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    yield* git(cwd, ["switch", "-q", "main"]);
    yield* write(cwd, "cache", "local cache file\n");

    const refused = yield* mergeOf(cwd, "cache-feature", feature, { target: "main" }).pipe(
      Effect.flip,
    );
    assert.equal(refused._tag, "GitMergeRefusedError");
    if (refused._tag === "GitMergeRefusedError") assert.match(refused.reason, /ignored local/u);
    assert.equal(yield* fileSystem.readFileString(path.join(cwd, "cache")), "local cache file\n");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("merges around an ignored local file that the verified commit does not touch", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* tempRepo();
    yield* write(cwd, ".gitignore", "logs\n");
    yield* git(cwd, ["add", ".gitignore"]);
    yield* git(cwd, ["commit", "-q", "-m", "ignore logs"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "logs"), { recursive: true });
    yield* write(cwd, "logs/local.log", "local output\n");
    const feature = yield* commitOn(cwd, "feature", "feature.txt", "feature\n");
    yield* git(cwd, ["switch", "-q", "main"]);

    const merged = yield* mergeOf(cwd, "feature", feature, { target: "main" });
    assert.equal(merged.status, "merged");
    assert.equal(
      yield* fileSystem.readFileString(path.join(cwd, "logs/local.log")),
      "local output\n",
    );
    assert.equal(yield* fileSystem.readFileString(path.join(cwd, "feature.txt")), "feature\n");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

/**
 * A random but conflict-free merge: main and feature touch disjoint files, so the only thing the
 * properties measure is the merge primitive's own behavior (replay, verified content, parents).
 */
const mergeCase = fc.record({
  replays: fc.integer({ min: 1, max: 3 }),
  mainFiles: fc.uniqueArray(fc.constantFrom("main/a.txt", "main/b.txt", "main/c.txt"), {
    minLength: 1,
    maxLength: 2,
  }),
  featureFiles: fc.uniqueArray(
    fc.constantFrom("feature/a.txt", "feature/b.txt", "feature/deep/c.txt"),
    { minLength: 1, maxLength: 2 },
  ),
  body: fc.constantFrom("one", "two", "three"),
});

const writeFiles = (cwd: string, files: ReadonlyArray<string>, body: string) =>
  Effect.forEach(files, (file) => writeNested(cwd, file, `${file} ${body}\n`), { discard: true });

it.effect(
  "∀ random change set: replaying the merge is one merge, and it equals the verified commit",
  () => {
    const cases = fc.sample(mergeCase, { numRuns: 3, seed: 20260801 });
    return Effect.forEach(
      cases,
      (testCase) =>
        Effect.gen(function* () {
          const cwd = yield* tempRepo();
          yield* git(cwd, ["switch", "-q", "-c", "feature"]);
          yield* writeFiles(cwd, testCase.featureFiles, testCase.body);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-q", "-m", "feature work"]);
          const feature = (yield* git(cwd, ["rev-parse", "HEAD"])).stdout.trim();
          yield* git(cwd, ["switch", "-q", "main"]);
          // 合并前先把特性分支的路径写进 main 的历史之外：两个分支各自新增、互不重叠。
          yield* writeFiles(cwd, testCase.mainFiles, testCase.body);
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-q", "-m", "main work"]);
          const before = yield* headOf(cwd);
          // `git merge-tree --write-tree` 是独立算出的期望：合并结果必须与验证过的提交一致。
          const expectedTree = (yield* git(cwd, [
            "merge-tree",
            "--write-tree",
            before,
            feature,
          ])).stdout
            .split("\n")[0]!
            .trim();
          assert.match(expectedTree, /^[0-9a-f]{40,64}$/u);

          let mergedCommit: string | undefined;
          for (let attempt = 0; attempt < testCase.replays; attempt += 1) {
            const merged = yield* mergeOf(cwd, "feature", feature, { target: "main" });
            assert.equal(merged.status, "merged");
            if (merged.status !== "merged") return;
            mergedCommit ??= merged.commit;
            assert.equal(merged.commit, mergedCommit);
            assert.equal(yield* headOf(cwd), mergedCommit);
          }
          // MergeEqualsVerified: 合并提交的第二父就是验证过的提交，树与独立合并结果一致。
          assert.equal((yield* git(cwd, ["rev-parse", "HEAD^2"])).stdout.trim(), feature);
          assert.equal((yield* git(cwd, ["rev-parse", "HEAD^1"])).stdout.trim(), before);
          assert.equal((yield* git(cwd, ["rev-parse", "HEAD^{tree}"])).stdout.trim(), expectedTree);
          assert.equal(
            (yield* git(cwd, ["rev-list", "--min-parents=2", "--count", "HEAD"])).stdout.trim(),
            "1",
          );
        }).pipe(Effect.scoped),
      { discard: true },
    ).pipe(Effect.provide(layerTest), Effect.timeout("120 seconds"));
  },
);
