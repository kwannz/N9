import * as NodeNet from "node:net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Metric from "effect/Metric";
import { assert, it } from "@effect/vitest";
import * as fc from "fast-check";

import {
  CheckpointRef,
  GitCommandError,
  type VcsError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
} from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as ServerConfig from "../config.ts";
import { gitCommandDuration, gitCommandsTotal } from "../observability/Metrics.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { runVcsDriverContractSuite } from "./testing/VcsDriverContractHarness.ts";
import { trustTestRepositories } from "./testing/trustRepositories.ts";

trustTestRepositories();

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "n9-git-vcs-contract-",
});
const layerGitContract = Layer.mergeAll(GitVcsDriver.layerVcs, GitVcsDriver.layer).pipe(
  Layer.provide(layerServerConfig),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    yield* driver.execute({
      operation: "GitVcsDriver.contract.git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
  });

type GitContractError = GitCommandError | PlatformError.PlatformError;

runVcsDriverContractSuite<GitVcsDriver.GitVcsDriver, GitContractError>({
  name: "Git",
  kind: "git",
  layer: layerGitContract,
  fixture: {
    createRepo: (cwd) =>
      Effect.gen(function* () {
        yield* runGit(cwd, ["init"]);
        yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
        yield* runGit(cwd, ["config", "user.name", "Test"]);
      }),
    writeFile: (cwd, relativePath, contents) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const absolutePath = path.join(cwd, relativePath);
        yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
        yield* fileSystem.writeFileString(absolutePath, contents);
      }),
    trackFile: (cwd, relativePath) => runGit(cwd, ["add", relativePath]),
    commit: (cwd, message) => runGit(cwd, ["commit", "-m", message]),
    ignorePath: (cwd, pattern) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fileSystem.writeFileString(path.join(cwd, ".gitignore"), `${pattern}\n`);
      }),
  },
});

it.effect.each([
  {
    fetchUrl: "https://github.com/pingdotgg/n9code.git",
    pushUrl: "git@github.com:octocat/n9code.git",
    lineEnding: "\n",
  },
])(
  "lists the fetch and push URLs of a partial clone remote (%j)",
  ({ fetchUrl, pushUrl, lineEnding }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "n9-partial-clone-remotes-",
      });
      const process = yield* VcsProcess.VcsProcess;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            process.run(input).pipe(
              Effect.map((result) => ({
                ...result,
                stdout: result.stdout.replace(/\r?\n/g, lineEnding),
              })),
            ),
        }),
      );
      yield* runGit(cwd, ["init"]);
      yield* runGit(cwd, ["remote", "add", "origin", fetchUrl]);
      yield* runGit(cwd, ["remote", "set-url", "--push", "origin", pushUrl]);
      yield* runGit(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* runGit(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);

      const result = yield* driver.listRemotes(cwd);
      assert.deepEqual(result.remotes, [
        {
          name: "origin",
          url: fetchUrl,
          pushUrl: Option.some(pushUrl),
          isPrimary: true,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Forking the server for every git call stalls its event loop in proportion to its RSS.
it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
  "runs git from the process launcher instead of forking the server",
  () =>
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const result = yield* driver.execute({
        operation: "GitVcsDriver.test.parentPid",
        cwd: process.cwd(),
        args: ["-c", "alias.parent-pid=!awk '{print $4}' /proc/$PPID/stat", "parent-pid"],
      });

      assert.match(result.stdout.trim(), /^[1-9]\d*$/);
      assert.notStrictEqual(Number(result.stdout.trim()), process.pid);
    }).pipe(
      Effect.provide(
        GitVcsDriver.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provideMerge(VcsProcess.layer),
          // The server's spawner stack, as server.ts builds it.
          Layer.provide(ProcessLauncher.layerServer),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
);

interface CaptureIndexChange {
  readonly git: Effect.Success<ReturnType<typeof makeCheckpointFixture>>["git"];
  readonly write: (
    relativePath: string,
    contents: string,
  ) => Effect.Effect<void, PlatformError.PlatformError>;
  readonly checkpointRef: CheckpointRef;
  readonly gitWithIndex: (
    indexFile: string,
    args: ReadonlyArray<string>,
  ) => ReturnType<Effect.Success<ReturnType<typeof makeCheckpointFixture>>["git"]>;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly cwd: string;
}

const makeCheckpointFixture = Effect.fn("makeCheckpointFixture")(function* (
  driver: Effect.Success<ReturnType<typeof GitVcsDriver.makeVcsDriverShape>>,
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = (args: ReadonlyArray<string>) =>
    driver.execute({ operation: "checkpoint-test", cwd, args });
  yield* git(["init"]);
  yield* git(["config", "user.name", "Test"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "initial\n");
  yield* git(["add", "."]);
  yield* git(["commit", "-m", "initial"]);
  const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/test");
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "staged\n");
  yield* git(["add", "."]);
  yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
  return { git, checkpointRef };
});

it.effect.each(["interrupt", "timeout", "success"] as const)(
  "checkpoint bulk staging cleans operation-owned packs after $0 and can retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "n9-bulk-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const originalCheckpoint = (yield* git(["rev-parse", checkpointRef])).stdout;
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      const originalHead = (yield* git(["rev-parse", "HEAD"])).stdout;
      yield* git(["config", "core.bigFileThreshold", "1m"]);
      const crypto = yield* SecureRandom.SecureRandom;
      const payload = yield* crypto.randomBytes(2 * 1024 * 1024);
      yield* fs.writeFile(path.join(cwd, "a-media.bin"), payload);

      // Git keeps bulk-checkin's pack open while the next path's clean filter runs.
      // The socket is a barrier, not a race against the speed of compression.
      const connected = Promise.withResolvers<NodeNet.Socket>();
      const sockets = new Set<NodeNet.Socket>();
      let released = false;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            connected.resolve(socket);
            // Git can run the filter again while refreshing the staged entry.
            if (released) socket.end();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      const filter = path.join(sandbox, "filter.cjs");
      yield* fs.writeFileString(
        filter,
        `const s = require('node:net').connect(${address.port}, '127.0.0.1'); s.resume(); process.stdin.resume(); s.on('end', () => process.exit(0));`,
      );
      yield* git(["config", "filter.barrier.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.barrier.required", "true"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "z-gate filter=barrier\n");
      yield* fs.writeFileString(path.join(cwd, "z-gate"), "gate\n");
      const sharedPack = path.join(cwd, ".git/objects/pack/tmp_pack_other_operation");
      yield* fs.writeFileString(sharedPack, "owned by another Git operation");
      let objectDirectory = path.join(cwd, ".git/objects");
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("add") && input.env?.GIT_OBJECT_DIRECTORY)
              objectDirectory = input.env.GIT_OBJECT_DIRECTORY;
            return liveProcess.run(input);
          },
        }),
      );
      const fiber = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      const socket = yield* Effect.promise(() => connected.promise).pipe(
        Effect.raceFirst(
          Fiber.join(fiber).pipe(
            Effect.flatMap((result) =>
              Exit.isFailure(result)
                ? Effect.failCause(result.cause)
                : Effect.die("capture ended before the filter connected"),
            ),
          ),
        ),
      );
      // Git stages bulk-checkin packs under its own `tmp_objdir-bulk-fsync-*/pack` when batching
      // fsync, so the pack is found by name rather than at a fixed depth.
      const tempPacks = (yield* fs.readDirectory(objectDirectory, { recursive: true })).filter(
        (entry) => entry.split("/").at(-1)!.startsWith("tmp_pack_"),
      );
      assert.strictEqual(tempPacks.length, 1);
      const tempPack = path.join(objectDirectory, tempPacks[0]!);
      assert.isAbove(Number((yield* fs.stat(tempPack)).size), 1024 * 1024);
      // An overlapping capture publishes the same large blob while the first
      // still owns an unfinished pack. Its objects/ref must survive either exit.
      const concurrentRef = CheckpointRef.make("refs/n9/checkpoints/concurrent");
      const concurrentDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            liveProcess.run({ ...input, args: ["-c", "filter.barrier.clean=cat", ...input.args] }),
        }),
      );
      yield* concurrentDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef: concurrentRef });
      const concurrentOid = (yield* git(["rev-parse", concurrentRef])).stdout;
      const sharedPackNames = (yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"))).sort();
      const packName = sharedPackNames.find((name) => name.endsWith(".pack"));
      assert.isDefined(packName);
      const sharedPackBytes = yield* fs.readFile(path.join(cwd, ".git/objects/pack", packName!));
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else if (stop === "timeout") yield* TestClock.adjust("30 seconds");
      released = true;
      socket.end();
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else if (stop === "timeout") {
        assert.isTrue(Exit.isSuccess(result));
        if (Exit.isSuccess(result)) {
          assert.isTrue(Exit.isFailure(result.value));
          if (Exit.isFailure(result.value)) {
            const error = Cause.findErrorOption(result.value.cause);
            assert.isTrue(Option.isSome(error) && error.value._tag === "VcsProcessTimeoutError");
          }
        }
      } else assert.isTrue(Exit.isSuccess(result) && Exit.isSuccess(result.value));
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(cwd, ".git/objects/pack"))).sort(),
        sharedPackNames,
      );
      assert.deepEqual(
        yield* fs.readFile(path.join(cwd, ".git/objects/pack", packName!)),
        sharedPackBytes,
      );
      assert.strictEqual((yield* git(["rev-parse", concurrentRef])).stdout, concurrentOid);
      assert.isFalse(yield* fs.exists(tempPack));
      assert.isFalse(yield* fs.exists(objectDirectory));
      assert.strictEqual(yield* fs.readFileString(sharedPack), "owned by another Git operation");
      if (stop !== "success")
        assert.strictEqual((yield* git(["rev-parse", checkpointRef])).stdout, originalCheckpoint);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      assert.strictEqual((yield* git(["rev-parse", "HEAD"])).stdout, originalHead);
      assert.deepEqual(yield* fs.readFile(path.join(cwd, "a-media.bin")), payload);

      yield* git(["config", "filter.barrier.clean", "cat"]);
      yield* captureDriver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.isFalse(yield* fs.exists(objectDirectory));
      const blob = (yield* git(["hash-object", "a-media.bin"])).stdout.trim();
      assert.strictEqual(
        (yield* git(["rev-parse", `${checkpointRef}:a-media.bin`])).stdout.trim(),
        blob,
      );
      yield* fs.remove(sharedPack);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const checkpointLfsStorageCases = [undefined, "lfs objects\u00a0"];

it.effect.each(checkpointLfsStorageCases)(
  "checkpoint staging moves Git LFS objects into configured storage %s",
  (configuredStorage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "n9-lfs-checkpoint-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      // Like git-lfs clean: hash through <lfs.storage>/tmp, then move the copy into objects.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "const content = fs.readFileSync(0);",
          "const oid = require('node:crypto').createHash('sha256').update(content).digest('hex');",
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          "const dir = storage + '/objects/' + oid.slice(0, 2) + '/' + oid.slice(2, 4);",
          "fs.mkdirSync(dir, { recursive: true });",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, content);",
          "fs.renameSync(storage + '/tmp/' + process.pid, dir + '/' + oid);",
          "process.stdout.write('oid sha256:' + oid + '\\n');",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      yield* git(["config", "filter.lfs-standin.required", "true"]);
      if (configuredStorage !== undefined) yield* git(["config", "lfs.storage", configuredStorage]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "large untracked data\n");

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      const pointer = yield* git(["show", `${checkpointRef}:weights.npz`]);
      const oid = pointer.stdout.trim().slice("oid sha256:".length);
      const storage = path.join(cwd, ".git", configuredStorage ?? "lfs");
      assert.strictEqual(
        yield* fs.readFileString(
          path.join(storage, "objects", oid.slice(0, 2), oid.slice(2, 4), oid),
        ),
        "large untracked data\n",
      );
      assert.isFalse(yield* fs.exists(path.join(storage, "tmp")));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  (["interrupt", "timeout"] as const).flatMap((stop) => [
    { stop, during: "working tree" as const },
    // The filter finds the merge-base diff through /proc.
    ...(HostProcess.Platform.defaultValue() === "linux"
      ? [{ stop, during: "branch totals" as const }]
      : []),
  ]),
)(
  "status scan $stop during $during removes the Git LFS temp files its clean filters wrote",
  ({ stop, during }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "n9-lfs-status-" });
      const cwd = path.join(sandbox, "repo");
      yield* fs.makeDirectory(cwd);
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "status-lfs-test", cwd, args });
      yield* git(["init", "--initial-branch=main"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.npz filter=lfs-standin\n");
      yield* fs.writeFileString(path.join(cwd, "weights.npz"), "committed data\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial"]);
      const mergeBase = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      if (during === "branch totals") {
        yield* git(["checkout", "-b", "topic"]);
        yield* fs.writeFileString(path.join(cwd, "topic.txt"), "topic\n");
        yield* git(["add", "topic.txt"]);
        yield* git(["commit", "-m", "topic"]);
        yield* git(["config", "branch.topic.gh-merge-base", "main"]);
      }
      const lfsTmp = path.join(cwd, ".git/lfs/tmp");
      yield* fs.makeDirectory(lfsTmp, { recursive: true });
      yield* fs.writeFileString(path.join(lfsTmp, "owned-by-another-git-lfs"), "in use");

      const connected = Promise.withResolvers<void>();
      const connectedAgain = Promise.withResolvers<void>();
      const sockets = new Set<NodeNet.Socket>();
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          NodeNet.createServer((socket) => {
            sockets.add(socket);
            connected.resolve();
            if (sockets.size > 1) connectedAgain.resolve();
          }),
        ),
        (server) =>
          Effect.sync(() => {
            for (const socket of sockets) socket.destroy();
            server.close();
          }),
      );
      yield* Effect.promise(
        () =>
          new Promise<void>((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", resolve);
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      if (address === null || typeof address === "string") return;
      // Like git-lfs clean: copy the content into <lfs.storage>/tmp while hashing. A killed filter strands it.
      const filter = path.join(sandbox, "lfs-clean.cjs");
      yield* fs.writeFileString(
        filter,
        [
          "const fs = require('node:fs');",
          `const storage = require('node:child_process').execSync('git config --default .git/lfs lfs.storage').toString().trim();`,
          "fs.mkdirSync(storage + '/tmp', { recursive: true });",
          // Pass through every other run, so only the merge-base diff blocks.
          `let pid = process.ppid, target = ${during === "working tree"};`,
          "for (let i = 0; i < 4 && !target && pid > 1; i++) {",
          "  try {",
          `    target = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes(${JSON.stringify(mergeBase)});`,
          "    pid = Number(fs.readFileSync('/proc/' + pid + '/stat', 'utf8').split(') ')[1].split(' ')[1]);",
          "  } catch { break; }",
          "}",
          "if (!target) { process.stdin.pipe(process.stdout); return; }",
          "fs.writeFileSync(storage + '/tmp/' + process.pid, Buffer.alloc(1024 * 1024));",
          `const s = require('node:net').connect(${address.port}, '127.0.0.1');`,
          "s.resume(); process.stdin.resume();",
          "s.on('close', () => process.exit(0));",
        ].join("\n"),
      );
      // Not "lfs": a machine-wide git-lfs install sets filter.lfs.process, which wins over clean.
      yield* git(["config", "filter.lfs-standin.clean", `"${process.execPath}" "${filter}"`]);
      // An unchanged file with a new mtime makes Git run the clean filter again to compare it,
      // but the index refresh then saves its stat data; a modified file is hashed by every diff.
      if (during === "working tree") yield* fs.utimes(path.join(cwd, "weights.npz"), 0, 0);
      else yield* fs.writeFileString(path.join(cwd, "weights.npz"), "modified data\n");

      const fiber = yield* driver
        .statusDetailsLocal(cwd, { includeBranchChanges: during === "branch totals" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => connected.promise);
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      else {
        yield* TestClock.adjust("30 seconds");
        if (during === "working tree") {
          // The index refresh timed out first; status and the numstat start after it.
          yield* Effect.promise(() => connectedAgain.promise);
          yield* TestClock.adjust("30 seconds");
        }
      }
      yield* Fiber.await(fiber);

      assert.sameMembers(yield* fs.readDirectory(lfsTmp), ["owned-by-another-git-lfs"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["interrupt"] as const)(
  "checkpoint publication $0 preserves existing refs and permits retry",
  (stop) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-publish-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      const previous = (yield* git(["show-ref"])).stdout;
      yield* fs.writeFileString(path.join(cwd, "new.txt"), "new checkpoint content\n");
      const published = yield* Deferred.make<void>();
      const captureDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (source, destination) =>
            fs.link(source, destination).pipe(
              Effect.andThen(Deferred.succeed(published, undefined)),
              Effect.andThen(
                stop === "interrupt"
                  ? Effect.never
                  : Effect.fail(
                      PlatformError.systemError({
                        _tag: "BadResource",
                        module: "FileSystem",
                        method: "link",
                      }),
                    ),
              ),
            ),
        }),
      );
      const fiber = yield* captureDriver.checkpoints
        .captureCheckpoint({ cwd, checkpointRef })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(published);
      if (stop === "interrupt") yield* Fiber.interrupt(fiber);
      const result = yield* Fiber.await(fiber);
      if (stop === "interrupt")
        assert.isTrue(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause));
      else {
        assert.isTrue(Exit.isSuccess(result) && Exit.isFailure(result.value));
        if (Exit.isSuccess(result) && Exit.isFailure(result.value)) {
          const error = Cause.findErrorOption(result.value.cause);
          assert.isTrue(
            Option.isSome(error) &&
              error.value._tag === "VcsCheckpointStorageError" &&
              error.value.stage === "publish",
          );
        }
      }
      assert.strictEqual((yield* git(["show-ref"])).stdout, previous);
      assert.deepEqual(
        (yield* fs.readDirectory(path.join(cwd, ".git/objects"))).filter((name) =>
          name.startsWith("tmp_objdir-n9-checkpoint-"),
        ),
        [],
      );
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:new.txt`])).stdout,
        "new checkpoint content\n",
      );
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A file no older than the index that recorded it is racy: Git must read it, not trust its stat.
// 2100-01-01, in seconds.
const racyFileTime = 4_102_444_800;
const makeRacy = ({ fs, path, cwd }: CaptureIndexChange) =>
  fs.utimes(path.join(cwd, "nested/large.txt"), racyFileTime, racyFileTime);
const racyEdit = (context: CaptureIndexChange) =>
  context
    .write("nested/large.txt", "LINE\r\n".repeat(3 * 1024 * 1024))
    .pipe(Effect.andThen(makeRacy(context)));

// 2000-01-01, in seconds.
const backdate = ({ fs, path, cwd }: CaptureIndexChange) =>
  fs.utimes(path.join(cwd, "nested/large.txt"), 946_684_800, 946_684_800);

const trackIgnoredFileOnBranch = ({ git, write }: CaptureIndexChange) =>
  Effect.gen(function* () {
    yield* git(["switch", "--quiet", "-c", "other"]);
    yield* write(".gitignore", "tracked-but-ignored.txt\n");
    yield* write("tracked-but-ignored.txt", "tracked by HEAD\n");
    yield* git(["add", "--force", ".gitignore", "tracked-but-ignored.txt"]);
    yield* git(["commit", "--quiet", "-m", "other"]);
  });

const makeNestedRepository = ({ git }: CaptureIndexChange) =>
  git(["init", "--quiet", "nested"]).pipe(
    Effect.andThen(
      git([
        "-C",
        "nested",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@test.com",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "nested",
      ]),
    ),
  );

it.effect.each([
  { name: "nothing changed", reuses: true, change: () => Effect.void },
  {
    name: "a new scope captures the same workspace after an edit",
    newScope: true,
    reuses: true,
    change: ({ write }: CaptureIndexChange) => write("nested/small.txt", "another thread\n"),
  },
  {
    name: "an untracked file was rewritten at the same size",
    reuses: true,
    change: ({ write }: CaptureIndexChange) =>
      write("nested/large.txt", "LINE\r\n".repeat(3 * 1024 * 1024)),
  },
  {
    name: "a racy untracked file was rewritten at the same size and mtime",
    reuses: true,
    // Only whole-second mtime and size count, so nothing but Git's racy check sees the edit.
    setup: (context: CaptureIndexChange) =>
      context
        .git(["config", "core.checkStat", "minimal"])
        .pipe(
          Effect.andThen(context.git(["config", "core.trustctime", "false"])),
          Effect.andThen(makeRacy(context)),
        ),
    change: racyEdit,
  },
  {
    name: "files were added, edited and deleted",
    reuses: true,
    change: ({ fs, path, cwd, write }: CaptureIndexChange) =>
      Effect.all([
        write("nested/new.txt", "new\n"),
        write("file.txt", "edited again\n"),
        fs.remove(path.join(cwd, "nested/small.txt")),
      ]),
  },
  {
    name: "a tracked file was deleted",
    reuses: true,
    change: ({ fs, path, cwd }: CaptureIndexChange) => fs.remove(path.join(cwd, "file.txt")),
  },
  {
    name: "an untracked file became ignored",
    reuses: true,
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "nested/\n"),
  },
  {
    name: "an ignored file stopped being ignored",
    reuses: true,
    setup: ({ write }: CaptureIndexChange) =>
      write(".gitignore", "*.log\n").pipe(Effect.andThen(write("nested/build.log", "log\n"))),
    change: ({ write }: CaptureIndexChange) => write(".gitignore", "other\n"),
  },
  {
    name: "HEAD now tracks an untracked file",
    reuses: true,
    change: ({ git }: CaptureIndexChange) =>
      git(["add", "nested/large.txt"]).pipe(Effect.andThen(git(["commit", "-m", "track"]))),
  },
  {
    name: "HEAD moved to a new branch whose commit tracks an ignored file",
    reuses: true,
    change: trackIgnoredFileOnBranch,
  },
  {
    name: "HEAD was reset past the commit tracking an ignored file",
    reuses: true,
    setup: trackIgnoredFileOnBranch,
    change: ({ git }: CaptureIndexChange) => git(["reset", "--soft", "HEAD~1"]),
  },
  {
    name: "HEAD moved to a commit that no longer tracks a captured file",
    reuses: true,
    change: ({ git }: CaptureIndexChange) =>
      git(["rm", "--quiet", "--cached", "-f", "file.txt"]).pipe(
        Effect.andThen(git(["commit", "--quiet", "-m", "drop"])),
      ),
  },
  {
    name: "the user's index flags tracked files and adds an intent-to-add entry",
    reuses: true,
    change: ({ git, write }: CaptureIndexChange) =>
      Effect.gen(function* () {
        yield* git(["update-index", "--assume-unchanged", "file.txt"]);
        yield* write("file.txt", "hidden from status\n");
        yield* write("nested/intent.txt", "intent\n");
        yield* git(["add", "--intent-to-add", "nested/intent.txt"]);
      }),
  },
  {
    name: "an untracked directory became a repository",
    reuses: true,
    change: makeNestedRepository,
  },
  {
    name: "an untracked repository lost its .git but kept its files",
    reuses: true,
    setup: makeNestedRepository,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      fs.remove(path.join(cwd, "nested/.git"), { recursive: true }),
  },
  {
    name: "an untracked repository switched to an unborn branch",
    reuses: false,
    setup: makeNestedRepository,
    change: ({ git }: CaptureIndexChange) =>
      git(["-C", "nested", "symbolic-ref", "HEAD", "refs/heads/unborn"]),
  },
  {
    name: "an untracked file was edited under core.ignorestat",
    reuses: true,
    setup: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
    change: ({ write }: CaptureIndexChange) => write("nested/small.txt", "edited\n"),
  },
  {
    name: "HEAD now tracks a file that differs from it, under core.ignorestat",
    reuses: true,
    // The kept index takes HEAD's entry for the new path; it must not be marked assume-unchanged.
    setup: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
    change: ({ git, write }: CaptureIndexChange) =>
      Effect.gen(function* () {
        yield* write("committed.txt", "committed\n");
        yield* git(["add", "committed.txt"]);
        yield* git(["commit", "--quiet", "-m", "commit"]);
        yield* write("committed.txt", "edited after the commit\n");
      }),
  },
  {
    name: "core.ignorestat was turned on",
    reuses: false,
    change: ({ git }: CaptureIndexChange) => git(["config", "core.ignorestat", "true"]),
  },
  {
    name: "the last of several core.attributesFile values changed its rules",
    reuses: false,
    // Git reads only the last value, as a local value overrides a global one.
    setup: ({ git, write, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        for (const name of ["attributes-first", "attributes-last"]) {
          yield* write(`.git/${name}`, "");
          yield* git(["config", "--add", "core.attributesFile", path.join(cwd, ".git", name)]);
        }
      }),
    change: ({ write }: CaptureIndexChange) => write(".git/attributes-last", "*.txt text eol=lf\n"),
  },
  {
    name: "a relative core.attributesFile changed its rules, captured from a subfolder",
    workspace: "nested",
    reuses: false,
    // Git reads a relative path from the working-tree root, not from the capture's folder.
    setup: (context: CaptureIndexChange) =>
      context.write(".git/capture-attributes", "").pipe(
        Effect.andThen(context.git(["config", "core.attributesFile", ".git/capture-attributes"])),
        // Older than the user's index, whose timestamp a rebuild keeps, so Git trusts its stat.
        Effect.andThen(backdate(context)),
      ),
    change: ({ write }: CaptureIndexChange) =>
      write(".git/capture-attributes", "*.txt text eol=lf\n"),
  },
  {
    name: "an ignored root .gitattributes changed its rules",
    reuses: false,
    setup: ({ write }: CaptureIndexChange) =>
      write(".gitignore", ".gitattributes\n").pipe(Effect.andThen(write(".gitattributes", ""))),
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "an ignored root .gitattributes changed its rules, captured from a subfolder",
    workspace: "nested",
    reuses: false,
    setup: (context: CaptureIndexChange) =>
      context
        .write(".gitignore", ".gitattributes\n")
        .pipe(
          Effect.andThen(context.write(".gitattributes", "")),
          Effect.andThen(backdate(context)),
        ),
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "its conversion attributes changed",
    reuses: false,
    change: ({ write }: CaptureIndexChange) => write(".gitattributes", "*.txt text eol=lf\n"),
  },
  {
    name: "a clean filter now applies through info/attributes",
    reuses: false,
    change: ({ git, write }: CaptureIndexChange) =>
      write(".git/info/attributes", "*.txt filter=upper\n").pipe(
        Effect.andThen(git(["config", "filter.upper.clean", "tr a-z A-Z"])),
      ),
  },
  {
    name: "its conversion config changed",
    reuses: false,
    change: ({ git }: CaptureIndexChange) => git(["config", "core.autocrlf", "true"]),
  },
  {
    name: "its conversion config changed while the previous capture ran",
    reuses: false,
    during: ({ git }: CaptureIndexChange) =>
      Effect.orDie(Effect.asVoid(git(["config", "core.autocrlf", "true"]))),
    change: () => Effect.void,
  },
  {
    name: "its blobs were pruned",
    reuses: false,
    change: ({ git, checkpointRef }: CaptureIndexChange) =>
      git(["update-ref", "-d", checkpointRef]).pipe(Effect.andThen(git(["prune", "--expire=now"]))),
  },
  {
    name: "git gc repacked the repository",
    reuses: true,
    change: ({ git }: CaptureIndexChange) => git(["gc", "--quiet", "--prune=now"]),
  },
  {
    name: "the kept index is corrupt",
    reuses: false,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(cwd, ".git", "n9-checkpoint-indexes");
        for (const scope of yield* fs.readDirectory(root)) {
          for (const entry of yield* fs.readDirectory(path.join(root, scope))) {
            if (entry.startsWith("index."))
              yield* fs.writeFileString(path.join(root, scope, entry), "DIRC garbage");
          }
        }
      }),
  },
  {
    name: "the kept index is missing",
    reuses: false,
    change: ({ fs, path, cwd }: CaptureIndexChange) =>
      fs.remove(path.join(cwd, ".git", "n9-checkpoint-indexes"), { recursive: true }),
  },
  {
    name: "the kept index uses another index version",
    reuses: true,
    change: ({ gitWithIndex, fs, path, cwd }: CaptureIndexChange) =>
      Effect.gen(function* () {
        const root = path.join(cwd, ".git", "n9-checkpoint-indexes");
        for (const scope of yield* fs.readDirectory(root)) {
          for (const entry of yield* fs.readDirectory(path.join(root, scope))) {
            if (!entry.startsWith("index.")) continue;
            const file = path.join(root, scope, entry);
            const { mtime } = yield* fs.stat(file);
            yield* gitWithIndex(file, ["update-index", "--index-version", "4"]);
            const at = Option.getOrThrow(mtime);
            yield* fs.utimes(file, at, at);
          }
        }
      }),
  },
  ...(HostProcess.Platform.defaultValue() === "win32"
    ? []
    : [
        {
          name: "an untracked file became ignored under a name that looks like a git pathspec",
          file: ":large.txt",
          reuses: true,
          change: ({ write }: CaptureIndexChange) => write(".gitignore", ":large.txt\n"),
        },
        {
          name: "an untracked file's name looks like git pathspec magic",
          file: ":(magic)",
          reuses: true,
          change: ({ write }: CaptureIndexChange) => write(":(magic)", "edited\n"),
        },
      ]),
])(
  "checkpoint capture through a kept index stages what a rebuilt index would: $name",
  ({
    file = "nested/large.txt",
    workspace = "",
    newScope = false,
    reuses,
    setup,
    change,
    during,
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      let rebuilt = 0;
      let afterPublish: Effect.Effect<void> = Effect.void;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (
              input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
              input.args.includes("read-tree")
            )
              rebuilt++;
            return input.args.includes("update-ref")
              ? liveProcess.run(input).pipe(Effect.tap(() => afterPublish))
              : liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-capture-index-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const write = (relativePath: string, contents: string) =>
        fs.writeFileString(path.join(cwd, relativePath), contents);
      const gitWithIndex = (indexFile: string, args: ReadonlyArray<string>) =>
        driver.execute({
          operation: "checkpoint-test",
          cwd,
          args,
          env: { GIT_INDEX_FILE: indexFile },
        });
      const context: CaptureIndexChange = {
        git,
        gitWithIndex,
        write,
        checkpointRef,
        fs,
        path,
        cwd,
      };
      yield* fs.makeDirectory(path.join(cwd, "nested"));
      yield* write(file, "line\r\n".repeat(3 * 1024 * 1024));
      yield* write("nested/small.txt", "small\n");
      if (setup !== undefined) yield* setup(context);
      const captureCwd = path.join(cwd, workspace);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      if (during !== undefined) afterPublish = during(context);
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
      afterPublish = Effect.void;
      rebuilt = 0;

      yield* change(context);
      const target = newScope ? CheckpointRef.make("refs/n9/other/0") : checkpointRef;
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: target });
      // A fresh driver and scope have no kept index to reuse.
      const freshRef = CheckpointRef.make("refs/n9/fresh/0");
      yield* (yield* GitVcsDriver.makeVcsDriverShape()).checkpoints.captureCheckpoint({
        cwd: captureCwd,
        checkpointRef: freshRef,
      });

      assert.strictEqual(
        (yield* git(["rev-parse", `${target}^{tree}`])).stdout,
        (yield* git(["rev-parse", `${freshRef}^{tree}`])).stdout,
      );
      assert.strictEqual(rebuilt === 0, reuses);
      yield* git(["fsck", "--connectivity-only"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const INDEX_FILES = ["a.txt", "dir/b.txt", "dir/c.txt", "new/d.txt"] as const;
type IndexStep = {
  readonly thread: number;
  readonly changes: ReadonlyArray<
    | { readonly type: "write"; readonly file: string; readonly contents: string }
    | { readonly type: "delete"; readonly file: string }
    | { readonly type: "touch"; readonly file: string }
    | { readonly type: "rename"; readonly file: string; readonly to: string }
    | { readonly type: "commit" }
  >;
};
const indexFile = fc.constantFrom(...INDEX_FILES);
const indexSteps: fc.Arbitrary<ReadonlyArray<IndexStep>> = fc.array(
  fc.record({
    thread: fc.nat({ max: 3 }),
    changes: fc.array(
      fc.oneof(
        {
          weight: 5,
          arbitrary: fc.record({
            type: fc.constant("write" as const),
            file: indexFile,
            // The first three have one size, so only their contents tell them apart.
            contents: fc.constantFrom("one\n", "two\n", "six\n", "longer\nlines\n"),
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({ type: fc.constant("delete" as const), file: indexFile }),
        },
        {
          weight: 1,
          arbitrary: fc.record({
            type: fc.constant("rename" as const),
            file: indexFile,
            to: indexFile,
          }),
        },
        {
          weight: 1,
          arbitrary: fc.record({ type: fc.constant("touch" as const), file: indexFile }),
        },
        { weight: 1, arbitrary: fc.record({ type: fc.constant("commit" as const) }) },
      ),
      { minLength: 1, maxLength: 3 },
    ),
  }),
  { minLength: 3, maxLength: 6 },
);
const writeStep = (thread: number, contents: string): IndexStep => ({
  thread,
  changes: INDEX_FILES.map((file) => ({ type: "write", file, contents })),
});

it.live(
  "checkpoints and status match a fresh index after any edits, deletes, renames and same-second writes",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      const status = yield* GitVcsDriver.GitVcsDriver;
      // The clock stands still: every file and saved index carries this second, 2000-01-01, so
      // Git can only find a same-size edit through its racy-entry check.
      const second = 946_684_800;

      const run = Effect.fnUntraced(function* (steps: ReadonlyArray<IndexStep>) {
        const seen = { reused: 0, reusedAcrossThreads: 0, sameSecondEdits: 0, savedRefreshes: 0 };
        let touches = 0;
        let rebuilt = false;
        const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
          Effect.provideService(VcsProcess.VcsProcess, {
            run: (input) => {
              if (
                input.operation === VcsProcess.CHECKPOINT_CAPTURE_OPERATION &&
                input.args.includes("read-tree")
              )
                rebuilt = true;
              return liveProcess.run(input);
            },
          }),
        );
        const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "n9-index-property-" });
        const cwd = path.join(sandbox, "repo");
        yield* fs.makeDirectory(cwd);
        const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
          driver
            .execute({ operation: "index-property", cwd, args, ...(env ? { env } : {}) })
            .pipe(Effect.map((result) => result.stdout));
        const stamp = (file: string) => fs.utimes(file, second, second);
        const contents = new Map<string, string>();
        const write = Effect.fnUntraced(function* (file: string, text: string) {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), text);
          yield* stamp(path.join(cwd, file));
          contents.set(file, text);
        });
        const stampIndexes = Effect.gen(function* () {
          yield* stamp(path.join(cwd, ".git/index"));
          const store = path.join(cwd, ".git/n9-checkpoint-indexes");
          if (!(yield* fs.exists(store))) return;
          for (const entry of yield* fs.readDirectory(store, { recursive: true }))
            if (path.basename(entry).startsWith("index.")) yield* stamp(path.join(store, entry));
        });
        const commit = git(["add", "-A"]).pipe(
          Effect.andThen(git(["commit", "--quiet", "--allow-empty", "-m", "commit"])),
          Effect.andThen(stampIndexes),
        );

        yield* git(["init", "--initial-branch=main"]);
        for (const [key, value] of [
          ["user.name", "Test"],
          ["user.email", "test@test.com"],
          // Only the whole-second mtime and the size count, as on filesystems with coarse stat data.
          ["core.checkStat", "minimal"],
          ["core.trustctime", "false"],
        ] as const)
          yield* git(["config", key, value]);
        yield* write("a.txt", "one\n");
        yield* write("dir/b.txt", "one\n");
        yield* commit;

        const captured = new Set<number>();
        for (const [index, step] of steps.entries()) {
          let sameSecond = false;
          for (const change of step.changes) {
            if (change.type === "commit") {
              yield* commit;
              continue;
            }
            const previous = contents.get(change.file);
            if (change.type === "write") {
              sameSecond ||=
                previous !== undefined &&
                previous !== change.contents &&
                previous.length === change.contents.length;
              yield* write(change.file, change.contents);
            } else if (previous !== undefined && change.type === "touch") {
              // Unchanged but stat-stale. No two touches share a time, since Git cannot tell files
              // of one size and one time before the index apart.
              const at = second - ++touches;
              yield* fs.utimes(path.join(cwd, change.file), at, at);
            } else if (previous !== undefined && change.type === "delete") {
              yield* fs.remove(path.join(cwd, change.file));
              contents.delete(change.file);
            } else if (
              previous !== undefined &&
              change.type === "rename" &&
              change.to !== change.file
            ) {
              yield* fs.makeDirectory(path.dirname(path.join(cwd, change.to)), { recursive: true });
              yield* fs.rename(path.join(cwd, change.file), path.join(cwd, change.to));
              contents.delete(change.file);
              contents.set(change.to, previous);
            }
          }

          const at = `after step ${index} of ${JSON.stringify(steps)}`;
          const fresh = { GIT_INDEX_FILE: path.join(sandbox, `fresh-${index}`) };
          yield* git(["read-tree", "HEAD"], fresh);
          const expected = new Map<string, readonly [number, number]>();
          for (const record of (yield* git(["status", "--porcelain", "-z", "--no-renames"], fresh))
            .split("\0")
            .filter(Boolean))
            expected.set(record.slice(3), [0, 0]);
          for (const record of (yield* git(["diff", "--numstat", "-z", "--no-renames"], fresh))
            .split("\0")
            .filter(Boolean)) {
            const [insertions, deletions, file] = record.split("\t");
            expected.set(file!, [Number(insertions), Number(deletions)]);
          }
          const userIndex = path.join(cwd, ".git/index");
          const { ino } = yield* fs.stat(userIndex);
          const { workingTree } = yield* status.statusDetailsLocal(cwd);
          if (sameSecond && !Equal.equals((yield* fs.stat(userIndex)).ino, ino))
            seen.savedRefreshes++;
          assert.deepStrictEqual(
            new Map(
              workingTree.files
                .map((file) => [file.path, [file.insertions, file.deletions]] as const)
                .toSorted(),
            ),
            new Map([...expected].toSorted()),
            `status ${at}`,
          );
          yield* stampIndexes;

          yield* git(["add", "-A"], fresh);
          const checkpointRef = CheckpointRef.make(`refs/n9/thread-${step.thread}/${index}`);
          rebuilt = false;
          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          assert.strictEqual(
            yield* git(["rev-parse", `${checkpointRef}^{tree}`]),
            yield* git(["write-tree"], fresh),
            `checkpoint ${at}`,
          );
          if (!rebuilt) {
            seen.reused++;
            if (sameSecond) seen.sameSecondEdits++;
            if (!captured.has(step.thread)) seen.reusedAcrossThreads++;
          }
          captured.add(step.thread);
          yield* stampIndexes;
        }
        return seen;
      }, Effect.scoped);

      const witnesses = yield* Effect.forEach(
        [
          // Another thread's first checkpoint, then its next one, right after a same-size edit.
          [writeStep(0, "one\n"), writeStep(1, "two\n"), writeStep(1, "six\n")],
          // A same-size edit while the refresh saves another file's new time.
          [
            {
              thread: 0,
              changes: [
                { type: "touch", file: "a.txt" },
                { type: "write", file: "dir/b.txt", contents: "two\n" },
              ],
            } satisfies IndexStep,
          ],
          ...fc.sample(indexSteps, 16),
        ],
        run,
        { concurrency: 4 },
      );
      const total = (count: keyof (typeof witnesses)[number]) =>
        witnesses.reduce((sum, witness) => sum + witness[count], 0);
      assert.isAtLeast(total("reused"), 2);
      assert.isAtLeast(total("reusedAcrossThreads"), 1);
      assert.isAtLeast(total("sameSecondEdits"), 2);
      assert.isAtLeast(total("savedRefreshes"), 1);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["sha1"] as const)(
  "checkpoint object isolation supports linked worktrees with $0 objects",
  (format) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-worktree-" });
      // A separator must remain part of the alternate's path, not split the list.
      const platform = yield* HostProcess.Platform;
      const cwd = path.join(sandbox, platform === "win32" ? "repo;space" : 'repo:space"\u0001');
      yield* fs.makeDirectory(cwd);
      yield* driver.execute({
        operation: "test.init",
        cwd,
        args: ["init", `--object-format=${format}`],
      });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const worktree = path.join(sandbox, "linked");
      yield* git(["worktree", "add", "-b", "linked", worktree]);
      yield* fs.writeFileString(path.join(worktree, "untracked.txt"), "linked worktree\n");
      const originalIndex = yield* fs.readFile(path.join(cwd, ".git/index"));
      yield* driver.checkpoints.captureCheckpoint({ cwd: worktree, checkpointRef });
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout,
        "linked worktree\n",
      );
      assert.deepEqual(yield* fs.readFile(path.join(cwd, ".git/index")), originalIndex);
      yield* git(["fsck", "--full"]);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips untracked nested repositories without a commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-unborn-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const nested = "scratch/empty [repo]";
    yield* git(["init", nested]);
    yield* git(["init", "another empty"]);
    yield* fileSystem.writeFileString(path.join(cwd, nested, "private.txt"), "nested\n");
    yield* git(["init", "committed"]);
    yield* git([
      "-C",
      "committed",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@test.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    const nestedHead = (yield* git(["-C", "committed", "rev-parse", "HEAD"])).stdout.trim();
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", checkpointRef, "--", nested])).stdout, "");
    assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "another empty"])).stdout, "");
    assert.strictEqual(
      (yield* git(["ls-tree", checkpointRef, "--", "committed"])).stdout,
      `160000 commit ${nestedHead}\tcommitted\n`,
    );
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, nested, "private.txt")),
      "nested\n",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Root reads mode-000 files, so the permission failure only exists for other users.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "checkpoints keep the indexed version of files they cannot read, and a restore leaves those files alone",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "n9-checkpoint-unreadable-",
      });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      yield* fileSystem.writeFileString(path.join(cwd, "locked.txt"), "committed\n");
      yield* git(["add", "locked.txt"]);
      yield* git(["commit", "-m", "locked"]);
      yield* fileSystem.writeFileString(path.join(cwd, "locked.txt"), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "secret.txt"), "untracked\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");
      const awkward = ["*[a] ?.txt", "back\\slash ", "\u5bc6\u94a5\u2028.txt", "#!x"].map((name) =>
        path.join("volume", name),
      );
      yield* fileSystem.makeDirectory(path.join(cwd, "volume"));
      for (const name of awkward)
        yield* fileSystem.writeFileString(path.join(cwd, name), "untracked\n");
      const unreadable = ["locked.txt", "secret.txt", ...awkward];
      const setMode = (mode: number) =>
        Effect.forEach(unreadable, (name) => fileSystem.chmod(path.join(cwd, name), mode));
      yield* Effect.acquireRelease(setMode(0), () => setMode(0o644).pipe(Effect.orDie));

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
      assert.strictEqual(
        (yield* git(["show", `${checkpointRef}:locked.txt`])).stdout,
        "committed\n",
      );
      assert.strictEqual((yield* git(["ls-tree", checkpointRef, "--", "secret.txt"])).stdout, "");

      yield* setMode(0o644);
      yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "agent\n");
      yield* fileSystem.writeFileString(path.join(cwd, "volume", "added.txt"), "agent\n");
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));

      const contents = (name: string) => fileSystem.readFileString(path.join(cwd, name));
      assert.strictEqual(yield* contents("untracked.txt"), "new\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "volume", "added.txt")));
      assert.strictEqual(yield* contents("locked.txt"), "changed\n");
      for (const name of ["secret.txt", ...awkward])
        assert.strictEqual(yield* contents(name), "untracked\n", name);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "checkpoint capture removes what a killed capture or commit left in the Git directory",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-abandoned-" });
      const { checkpointRef } = yield* makeCheckpointFixture(
        yield* GitVcsDriver.makeVcsDriverShape(),
        cwd,
      );
      const gitDir = path.join(cwd, ".git");
      const leftovers = [
        path.join(gitDir, "n9-checkpoint-index-1234.lock"),
        path.join(gitDir, "n9code-commit-index-abc"),
        path.join(gitDir, "objects", "tmp_objdir-n9-checkpoint-abc", "pack"),
      ];
      yield* fileSystem.makeDirectory(path.dirname(leftovers[2]!));
      for (const file of leftovers) yield* fileSystem.writeFileString(file, "left over");
      const created = Option.getOrThrow((yield* fileSystem.stat(leftovers[0]!)).mtime).getTime();
      // As a capture does to its scratch index; one in use must not look old for it.
      yield* fileSystem.utimes(leftovers[0]!, 1, 1);
      const captureAt = Effect.fnUntraced(function* (hoursLater: number) {
        yield* TestClock.setTime(created + hoursLater * 60 * 60 * 1_000);
        const driver = yield* GitVcsDriver.makeVcsDriverShape();
        yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
        return yield* Effect.forEach(leftovers, (file) => fileSystem.exists(file));
      });
      // Another server on this repository may still be capturing.
      assert.deepStrictEqual(yield* captureAt(1), [true, true, true]);
      assert.deepStrictEqual(yield* captureAt(25), [false, false, false]);
      assert.isTrue(yield* fileSystem.exists(path.join(gitDir, "index")));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture keeps the shared index a split index still uses", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-split-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["config", "core.splitIndex", "true"]);
    yield* git(["config", "splitIndex.sharedIndexExpire", "now"]);
    yield* git(["update-index", "--split-index"]);
    yield* fileSystem.writeFileString(path.join(cwd, "untracked.txt"), "new\n");

    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

    assert.strictEqual((yield* git(["show", `${checkpointRef}:untracked.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-files", "--cached"])).stdout, "file.txt\n");
    assert.strictEqual((yield* git(["diff", "--cached", "--name-only"])).stdout, "file.txt\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "checkpoint work never runs the repository's fsmonitor program",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-fsmonitor-" });
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "n9-fsmonitor-hook-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const runs = path.join(outside, "runs");
      const hook = path.join(outside, "hook.sh");
      yield* fs.writeFileString(hook, `#!/bin/sh\necho run >> '${runs}'\nexit 1\n`);
      yield* fs.chmod(hook, 0o755);
      yield* git(["config", "core.fsmonitor", hook]);
      const hookRuns = fs
        .readFileString(runs)
        .pipe(Effect.map((text) => text.split("\n").length - 1));

      yield* fs.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\n");
      yield* fs.writeFileString(path.join(cwd, "ignored.txt"), "forced\n");
      yield* git(["add", "-f", "ignored.txt"]);
      // The user's own Git runs it, so the hook works and N9's commands below are what avoid it.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      yield* spawner.exitCode(ChildProcess.make("git", ["status"], { cwd }));
      const own = yield* hookRuns;
      assert.isAbove(own, 0);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "again\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(yield* hookRuns, own);

      yield* git(["commit", "-am", "moves HEAD"]);
      yield* git(["checkout", "-b", "other"]);
      const ownAfterCommit = yield* hookRuns;
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      assert.strictEqual(yield* hookRuns, ownAfterCommit);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:ignored.txt`])).stdout, "forced\n");

      const nextRef = CheckpointRef.make("refs/n9/checkpoints/next");
      const copy = { cwd, fromCheckpointRef: checkpointRef, toCheckpointRef: nextRef };
      const expectNoHook = Effect.fnUntraced(function* <A, E, R>(
        name: string,
        expected: A,
        call: Effect.Effect<A, E, R>,
      ) {
        const before = yield* hookRuns;
        assert.deepEqual(yield* call, expected, name);
        assert.strictEqual(yield* hookRuns, before, name);
      });
      const { checkpoints } = driver;
      yield* expectNoHook("unchanged", true, checkpoints.copyCheckpointRefIfUnchanged(copy));
      yield* expectNoHook(
        "delete",
        undefined,
        checkpoints.deleteCheckpointRefs({ cwd, checkpointRefs: [nextRef] }),
      );
      yield* expectNoHook("copy", true, checkpoints.copyCheckpointRef(copy));
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "leaves the folder clean"]);
      const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      yield* expectNoHook("clean head", head, checkpoints.resolveCleanHead(cwd));
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "after\n");
      yield* fs.writeFileString(path.join(cwd, "extra.txt"), "after\n");
      yield* expectNoHook("dirty", null, checkpoints.resolveCleanHead(cwd));
      yield* expectNoHook("restore", true, checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "file.txt")), "again\n");
      assert.isFalse(yield* fs.exists(path.join(cwd, "extra.txt")));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture still fails when a clean filter rejects a file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "n9-checkpoint-filter-failure-",
    });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fileSystem.writeFileString(path.join(cwd, ".gitattributes"), "file.txt filter=reject\n");
    yield* git(["config", "filter.reject.clean", "false"]);
    yield* git(["config", "filter.reject.required", "true"]);
    const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));

    const result = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd, checkpointRef }),
    );

    assert.strictEqual(result._tag, "Failure");
    if (result._tag === "Failure") {
      assert.strictEqual(result.failure._tag, "VcsProcessExitError");
    }
    assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint capture skips an ignored project while keeping its allowed sibling", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-ignored-" });
    const { git } = yield* makeCheckpointFixture(driver, parent);
    yield* fs.writeFileString(
      path.join(parent, ".gitignore"),
      "*\n!.gitignore\n!file.txt\n!keep/\n!keep/**\n",
    );
    const ignoredCwd = path.join(parent, "ignored");
    const keepCwd = path.join(parent, "keep");
    yield* fs.makeDirectory(ignoredCwd);
    yield* fs.makeDirectory(keepCwd);
    yield* fs.writeFileString(path.join(ignoredCwd, "secret.txt"), "private\n");
    yield* fs.writeFileString(path.join(keepCwd, "new.txt"), "new\n");
    const originalIndex = yield* fs.readFile(path.join(parent, ".git", "index"));
    const ignoredRef = CheckpointRef.make("refs/n9/checkpoints/ignored");
    const keepRef = CheckpointRef.make("refs/n9/checkpoints/keep");

    const ignored = yield* Effect.result(
      driver.checkpoints.captureCheckpoint({ cwd: ignoredCwd, checkpointRef: ignoredRef }),
    );
    yield* driver.checkpoints.captureCheckpoint({ cwd: keepCwd, checkpointRef: keepRef });

    assert.strictEqual((yield* git(["show", `${keepRef}:keep/new.txt`])).stdout, "new\n");
    assert.strictEqual((yield* git(["ls-tree", "-r", keepRef, "--", "ignored"])).stdout, "");
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: parent, checkpointRef: ignoredRef }),
    );
    assert.deepEqual(yield* fs.readFile(path.join(parent, ".git", "index")), originalIndex);
    assert.strictEqual(ignored._tag, "Failure");
    if (ignored._tag === "Failure") {
      assert.strictEqual(ignored.failure._tag, "VcsUnsupportedOperationError");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([
  { workspace: "the repository root", subdirectory: "" },
  { workspace: "a subdirectory", subdirectory: "sub" },
])(
  "checkpoint capture keeps new files in $workspace when the root .gitignore has a blank CRLF line",
  ({ subdirectory }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-crlf-ignore-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, parent);
      yield* fs.writeFileString(path.join(parent, ".gitignore"), "a.txt\r\n\r\nb.txt\r\n");
      const cwd = path.join(parent, subdirectory);
      yield* fs.makeDirectory(cwd, { recursive: true });
      yield* fs.writeFileString(path.join(cwd, "notes.md"), "notes\n");
      const notesPath = subdirectory === "" ? "notes.md" : `${subdirectory}/notes.md`;

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.include(
        (yield* git(["ls-tree", "-r", "--name-only", checkpointRef])).stdout.split("\n"),
        notesPath,
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["sparse", "flags", "manual-skip", "missing", "non-cone-missing"] as const).map(
      (indexState) => ({ nested, indexState }),
    ),
  ),
)(
  "sparse checkpoint preserves two captures (nested=$nested, index=$indexState)",
  ({ nested, indexState }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const liveProcess = yield* VcsProcess.VcsProcess;
      let freshReadTrees = 0;
      const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (input.args.includes("read-tree") && input.args.includes("index.sparse=true"))
              freshReadTrees++;
            return liveProcess.run(input);
          },
        }),
      );
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-sparse-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const write = Effect.fn(function* (name: string, contents: string) {
        yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, name), contents);
      });
      for (const name of [
        "scope/in/edit",
        "scope/in/delete",
        "scope/out/deep/absent",
        "scope/out/present",
        "elsewhere/file",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "sparse fixture"]);
      yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "scope/in", "elsewhere"]);
      if (indexState === "non-cone-missing")
        yield* git(["sparse-checkout", "set", "--no-cone", "/scope/in/", "/elsewhere/"]);
      yield* write("scope/in/edit", "staged\n");
      yield* write("elsewhere/file", "staged outside\n");
      yield* git(["add", "."]);
      if (indexState === "flags")
        yield* git(["update-index", "--assume-unchanged", "scope/in/delete"]);
      if (indexState === "manual-skip")
        yield* git(["update-index", "--skip-worktree", "scope/in/delete"]);
      yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
      yield* write("scope/in/edit", "working\n");
      yield* write("scope/out/present", "modified skipped\n");
      yield* write("scope/out/new file", "new outside cone\n");
      yield* write("elsewhere/file", "working outside\n");
      yield* fs.remove(path.join(cwd, "scope/in/delete"));
      const indexPath = path.join(cwd, ".git/index");
      if (indexState.endsWith("missing")) yield* fs.remove(indexPath);
      const originalIndex = yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      for (const turn of [1, 2]) {
        const ref = CheckpointRef.make(`refs/n9/checkpoints/sparse/${turn}`);
        if (turn === 2) {
          yield* write("scope/in/edit", "second\n");
          yield* fs.remove(path.join(cwd, "scope/out/new file"));
          yield* write("scope/out/second", "second addition\n");
        }
        const capture = driver.checkpoints.captureCheckpoint({
          cwd: captureCwd,
          checkpointRef: ref,
        });
        if (indexState === "non-cone-missing") {
          assert.strictEqual((yield* capture.pipe(Effect.flip))._tag, "VcsProcessExitError");
          assert.isFalse(
            yield* driver.checkpoints.hasCheckpointRef({ cwd: captureCwd, checkpointRef: ref }),
          );
          assert.isFalse(yield* fs.exists(indexPath));
          break;
        }
        yield* capture;
        for (const [name, content] of [
          ["scope/out/deep/absent", "original\n"],
          ["scope/out/present", "modified skipped\n"],
          ["scope/in/edit", turn === 1 ? "working\n" : "second\n"],
          ["elsewhere/file", nested ? "original\n" : "working outside\n"],
          [
            turn === 1 ? "scope/out/new file" : "scope/out/second",
            turn === 1 ? "new outside cone\n" : "second addition\n",
          ],
        ]) {
          assert.strictEqual((yield* git(["show", `${ref}:${name}`])).stdout, content);
        }
        const files = (yield* git(["ls-tree", "-rz", "--name-only", ref])).stdout.split("\0");
        assert.notInclude(files, "scope/in/delete");
        if (turn === 2) assert.notInclude(files, "scope/out/new file");
        assert.deepEqual(
          yield* fs.readFile(indexPath).pipe(Effect.orElseSucceed(() => null)),
          originalIndex,
        );
        assert.isFalse(yield* fs.exists(path.join(cwd, "scope/out/deep/absent")));
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "elsewhere/file")),
          "working outside\n",
        );
      }
      assert.strictEqual(freshReadTrees, indexState === "missing" ? 2 : 0);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([1_700_000_000])(
  "checkpoint capture preserves same-size edits with racy index timestamps (%s)",
  (timestamp) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-racy-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const filePath = path.join(cwd, "file.txt");
      const indexPath = path.join(cwd, ".git", "index");
      yield* git(["config", "core.trustctime", "false"]);
      yield* fileSystem.writeFileString(filePath, "before\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);
      yield* git(["add", "file.txt"]);
      yield* git(["commit", "-m", "record racy file"]);
      yield* fileSystem.utimes(indexPath, timestamp, timestamp);
      const originalIndex = yield* fileSystem.readFile(indexPath);
      const originalIndexMtime = (yield* fileSystem.stat(indexPath)).mtime;
      yield* fileSystem.writeFileString(filePath, "after!\n");
      yield* fileSystem.utimes(filePath, timestamp, timestamp);

      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "after!\n");
      assert.deepEqual(yield* fileSystem.readFile(indexPath), originalIndex);
      assert.deepEqual((yield* fileSystem.stat(indexPath)).mtime, originalIndexMtime);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["local", "mixed", "exit", "non-UTF-8 refs", "pruned ref"] as const)(
  "checkpoint authorship uses local evidence or full fallback ($0)",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const liveProcess = yield* VcsProcess.VcsProcess;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-authorship-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      yield* git(["commit", "-am", "baseline"]);
      const fromCheckpointRef = CheckpointRef.make("refs/n9/checkpoints/authorship/from");
      const toCheckpointRef = CheckpointRef.make("refs/n9/checkpoints/authorship/to");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
      if (mode !== "local" && mode !== "exit") {
        yield* fs.writeFileString(path.join(cwd, "imported.txt"), "upstream\n");
        yield* git(["add", "."]);
        const tree = (yield* git(["write-tree"])).stdout.trim();
        const imported = (yield* git([
          "commit-tree",
          tree,
          "-p",
          "HEAD",
          "-m",
          "upstream",
        ])).stdout.trim();
        yield* git([
          "update-ref",
          "--create-reflog",
          "-m",
          "fetch origin: fast-forward",
          "refs/remotes/origin/main",
          imported,
        ]);
        yield* git(["reset", "--hard", imported]);
      }
      yield* fs.writeFileString(path.join(cwd, "local.txt"), "local\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "local"]);
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: toCheckpointRef,
        previousCheckpointRef: fromCheckpointRef,
      });

      const reflogScopes: string[] = [];
      const queryDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) => {
            if (mode === "non-UTF-8 refs" && input.args.includes("for-each-ref")) {
              return liveProcess
                .run(input)
                .pipe(Effect.map((result) => ({ ...result, stdoutInvalidUtf8: true })));
            }
            // Pruned between listing the refs and walking their reflogs.
            if (mode === "pruned ref" && input.args.includes("for-each-ref")) {
              return liveProcess.run(input).pipe(
                Effect.map((result) => ({
                  ...result,
                  stdout: `refs/remotes/origin/pruned\n${result.stdout}`,
                })),
              );
            }
            if (!input.args.includes("--walk-reflogs")) return liveProcess.run(input);
            const scope = input.args.includes("--all")
              ? `worktree HEADs${input.args.includes("--branches") ? " and --branches" : ""}`
              : input.args.includes("--remotes")
                ? "--remotes"
                : input.args.includes("--stdin")
                  ? "refs"
                  : "HEAD";
            reflogScopes.push(scope);
            if (scope !== "HEAD" || mode !== "exit") return liveProcess.run(input);
            return Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 1,
                detail: "HEAD reflog unavailable.",
              }),
            );
          },
        }),
      );
      assert.deepEqual(
        yield* queryDriver.checkpoints.listAuthoredPaths({
          cwd,
          fromCheckpointRef,
          toCheckpointRef,
        }),
        new Set(["local.txt"]),
      );
      assert.deepEqual(
        reflogScopes,
        {
          local: ["HEAD"],
          mixed: ["HEAD", "refs", "worktree HEADs"],
          // Without an import no remote-tracking ref holds the turn's commits, so none is read.
          exit: ["HEAD"],
          "non-UTF-8 refs": ["HEAD", "--remotes", "worktree HEADs and --branches"],
          "pruned ref": ["HEAD", "refs", "worktree HEADs"],
        }[mode],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("checkpoint authorship works with git that rejects --diff-merges=remerge", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const liveProcess = yield* VcsProcess.VcsProcess;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-checkpoint-old-git-" });
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* git(["commit", "-am", "baseline"]);
    const fromCheckpointRef = CheckpointRef.make("refs/n9/checkpoints/old-git/from");
    const toCheckpointRef = CheckpointRef.make("refs/n9/checkpoints/old-git/to");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    yield* fs.writeFileString(path.join(cwd, "local.txt"), "local\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "local"]);
    yield* driver.checkpoints.captureCheckpoint({
      cwd,
      checkpointRef: toCheckpointRef,
      previousCheckpointRef: fromCheckpointRef,
    });

    // Git before 2.36 (Ubuntu 22.04 ships 2.34.1) has no remerge diff mode.
    const oldGitDriver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          if (input.args.at(-1) === "version" && input.args.length <= 3) {
            return liveProcess
              .run(input)
              .pipe(Effect.map((result) => ({ ...result, stdout: "git version 2.34.1\n" })));
          }
          if (!input.args.includes("--diff-merges=remerge")) return liveProcess.run(input);
          return Effect.fail(
            new VcsProcessExitError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              exitCode: 128,
              detail: "fatal: unknown value for --diff-merges: remerge",
            }),
          );
        },
      }),
    );
    assert.deepEqual(
      yield* oldGitDriver.checkpoints.listAuthoredPaths({
        cwd,
        fromCheckpointRef,
        toCheckpointRef,
      }),
      new Set(["local.txt"]),
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each([{ snapshot: "before the switch" }, { snapshot: "after the switch" }])(
  "a turn that switched branches from a clean folder starts on the branch it landed on (snapshot $snapshot)",
  ({ snapshot }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "n9-checkpoint-clean-switch-",
      });
      const git = (args: ReadonlyArray<string>, at = 1_700_000_000) =>
        driver.execute({
          operation: "checkpoint-test",
          cwd,
          args,
          env: { ...process.env, GIT_COMMITTER_DATE: `@${at} +0000` },
        });
      yield* git(["init"]);
      yield* git(["config", "user.name", "Test"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* fileSystem.writeFileString(path.join(cwd, "f.txt"), "base\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "base"]);
      yield* git(["branch", "b"]);
      yield* git(["checkout", "-b", "a"]);
      yield* fileSystem.writeFileString(path.join(cwd, "a.txt"), "a\n");
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "a"]);
      const head = (yield* git(["rev-parse", "HEAD"])).stdout.trim();
      const [first, second] = ["1", "2"].map((turn) =>
        CheckpointRef.make(`refs/n9/checkpoints/clean-switch/${turn}`),
      ) as [CheckpointRef, CheckpointRef];
      const refs = { cwd, fromCheckpointRef: first, toCheckpointRef: second };

      if (snapshot === "before the switch") {
        yield* driver.checkpoints.captureHeadCheckpoint({ cwd, checkpointRef: first, head });
      }
      yield* git(["checkout", "b"], 1_700_002_000);
      if (snapshot === "after the switch") {
        yield* driver.checkpoints.captureHeadCheckpoint({
          cwd,
          checkpointRef: first,
          head,
          seenAtMs: 1_700_001_000_000,
        });
      }
      yield* fileSystem.writeFileString(path.join(cwd, "b.txt"), "b\n");
      yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: second,
        previousCheckpointRef: first,
      });

      const patch = yield* driver.checkpoints.diffCheckpoints({ ...refs, ignoreWhitespace: false });
      assert.notInclude(patch, "a.txt");
      assert.include(patch, "b/b.txt");
      assert.isNull(yield* driver.checkpoints.listAuthoredPaths(refs));
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(
  [false, true].flatMap((nested) =>
    (["normal", "flags", "split"] as const).map((indexMode) => ({ nested, indexMode })),
  ),
)(
  "checkpoint index reuse preserves two turns (nested=$nested, index=$indexMode)",
  ({ nested, indexMode }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-turns-" });
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      const write = (name: string, contents: string) =>
        fileSystem.writeFileString(path.join(cwd, name), contents);
      yield* fileSystem.makeDirectory(path.join(cwd, "scope"));
      for (const name of [
        "scope/staged",
        "scope/deleted",
        "scope/assumed",
        "scope/skipped",
        "outside",
      ]) {
        yield* write(name, "original\n");
      }
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial scoped files"]);
      yield* write("scope/staged", "staged\n");
      yield* write("scope/new-deleted", "staged then deleted\n");
      yield* write("outside", "staged outside\n");
      yield* git(["add", "."]);
      if (indexMode === "flags") {
        yield* git(["update-index", "--assume-unchanged", "scope/assumed"]);
        yield* git(["update-index", "--skip-worktree", "scope/skipped"]);
      }
      if (indexMode === "split") {
        yield* git(["update-index", "--split-index"]);
      }
      const originalIndex = yield* fileSystem.readFile(path.join(cwd, ".git", "index"));
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped", "outside"]) {
        yield* write(name, "working\n");
      }
      yield* write("scope/new", "first\n");
      yield* fileSystem.remove(path.join(cwd, "scope/deleted"));
      yield* fileSystem.remove(path.join(cwd, "scope/new-deleted"));
      const captureCwd = nested ? path.join(cwd, "scope") : cwd;
      const first = CheckpointRef.make("refs/n9/checkpoints/turns/1");
      const second = CheckpointRef.make("refs/n9/checkpoints/turns/2");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: first });
      for (const name of ["scope/staged", "scope/assumed", "scope/skipped"]) {
        assert.strictEqual((yield* git(["show", `${first}:${name}`])).stdout, "working\n");
      }
      assert.strictEqual(
        (yield* git(["show", `${first}:outside`])).stdout,
        nested ? "original\n" : "working\n",
      );
      const files = (yield* git(["ls-tree", "-r", "--name-only", first])).stdout.split("\n");
      assert.notInclude(files, "scope/deleted");
      assert.notInclude(files, "scope/new-deleted");
      assert.include(files, "scope/new");

      yield* write("scope/staged", "second\n");
      yield* fileSystem.remove(path.join(cwd, "scope/new"));
      yield* write("scope/second", "added in second turn\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef: second });
      assert.strictEqual(
        (yield* git(["diff", "--name-only", first, second])).stdout,
        "scope/new\nscope/second\nscope/staged\n",
      );
      assert.strictEqual((yield* git(["show", `${second}:scope/staged`])).stdout, "second\n");
      assert.strictEqual(
        (yield* git(["show", `${second}:scope/second`])).stdout,
        "added in second turn\n",
      );
      assert.deepEqual(yield* fileSystem.readFile(path.join(cwd, ".git", "index")), originalIndex);
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const captureRecordingGitCommands = Effect.fn("test.captureRecordingGitCommands")(function* (
  cwd: string,
  checkpointRef: CheckpointRef,
) {
  const liveProcess = yield* VcsProcess.VcsProcess;
  const commands: Array<string | undefined> = [];
  const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, {
      run: (input) => {
        let index = 0;
        while (input.args[index] === "-C" || input.args[index] === "-c") index += 2;
        commands.push(input.args[index]);
        return liveProcess.run(input);
      },
    }),
  );
  yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
  return commands;
});

it.effect.each(["committed", "unborn"] as const)(
  "checkpoint capture reads the repository with one rev-parse (HEAD=%s)",
  (head) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-processes-" });
      const git = (args: ReadonlyArray<string>) =>
        driver.execute({ operation: "checkpoint-test", cwd, args });
      const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/test");
      if (head === "committed") {
        yield* makeCheckpointFixture(driver, cwd);
      } else {
        yield* git(["init"]);
        yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "unstaged\n");
      }

      const commands = yield* captureRecordingGitCommands(cwd, checkpointRef);

      assert.deepStrictEqual(commands, [
        "rev-parse",
        ...(head === "committed" ? ["log"] : []),
        "config",
        "diff",
        ...(head === "committed" ? ["read-tree", "ls-files"] : []),
        "add",
        "write-tree",
        "commit-tree",
        "update-ref",
      ]);
      assert.strictEqual((yield* git(["show", `${checkpointRef}:file.txt`])).stdout, "unstaged\n");
      const [, ...parents] = (yield* git([
        "rev-list",
        "--parents",
        "-n",
        "1",
        checkpointRef,
      ])).stdout
        .trim()
        .split(" ");
      assert.deepStrictEqual(
        parents,
        head === "committed" ? [(yield* git(["rev-parse", "HEAD"])).stdout.trim()] : [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["ignored", "ordinary", "ignored beside a large import"])(
  "restores a staged %s addition present before the turn",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, root);
      yield* git(["worktree", "add", "-b", "task", cwd]);
      const file = path.join(cwd, "fixture.json");
      if (kind === "ignored beside a large import") {
        // Quoted as octal, each set of paths lists more than the 16 MiB output cap: one is
        // committed and later ignored, the other a staged import. Only the index holds them.
        const deep = Array.from({ length: 3 }, () => "記事資料集目録".repeat(12)).join("/");
        const oid = (yield* git(["rev-parse", "HEAD:file.txt"])).stdout.trim();
        for (const folder of ["committed", "imported"]) {
          yield* driver.execute({
            operation: "checkpoint-test",
            cwd,
            args: ["update-index", "--index-info"],
            stdin: Array.from(
              { length: 6000 },
              (_, index) => `100644 ${oid}\t${folder}/${deep}/${index}.txt\n`,
            ).join(""),
          });
          if (folder === "committed") yield* git(["-C", cwd, "commit", "-qm", "committed"]);
        }
      }
      if (kind !== "ordinary") {
        yield* fs.writeFileString(
          path.join(root, ".git", "info", "exclude"),
          "fixture.json\ncommitted/\n",
        );
      }
      yield* fs.writeFileString(file, "[]\n");
      yield* git(["-C", cwd, "add", "-f", "fixture.json"]);
      assert.equal((yield* git(["-C", cwd, "show", ":fixture.json"])).stdout, "[]\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fs.writeFileString(path.join(cwd, "file.txt"), "turn edit\n");
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));
      assert.isTrue(yield* fs.exists(file));
      assert.equal(yield* fs.readFileString(file), "[]\n");
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("captures files force-added or unstaged after the capture whose index it reuses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "*.local\n");
    const ref = (turn: number) => CheckpointRef.make(`refs/n9/checkpoints/force-add/turn/${turn}`);
    const capture = (turn: number) =>
      driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(turn) });
    const reuse = (from: number, to: number) =>
      driver.checkpoints.copyCheckpointRefIfUnchanged({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(to),
      });
    const captured = (turn: number) =>
      git(["ls-tree", "--name-only", ref(turn), "--", "a.local", "é.local", "skip.local"]).pipe(
        Effect.map((result) => result.stdout),
      );
    for (const name of ["a.local", "é.local", "skip.local"]) {
      yield* fs.writeFileString(path.join(cwd, name), `${name}\n`);
    }

    yield* capture(1);
    assert.isTrue(yield* reuse(1, 2));
    yield* git(["add", "-f", "a.local", "é.local"]);
    assert.isFalse(yield* reuse(2, 3));
    yield* capture(3);
    assert.equal(yield* captured(3), 'a.local\n"\\303\\251.local"\n');
    assert.isTrue(yield* reuse(3, 4));

    yield* git(["rm", "--cached", "-q", "a.local"]);
    assert.isFalse(yield* reuse(4, 5));
    yield* capture(5);
    assert.equal(yield* captured(5), '"\\303\\251.local"\n');

    // The user's own index is only read.
    assert.equal(
      (yield* git(["diff", "--cached", "--name-status", "--diff-filter=A"])).stdout,
      'A\t"\\303\\251.local"\n',
    );
    assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: ref(5) }));
    for (const name of ["a.local", "é.local", "skip.local"]) {
      assert.equal(yield* fs.readFileString(path.join(cwd, name)), `${name}\n`);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect(
  "captures every ignored staged file among ordinary ones, in and above the workspace",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "*.local\n");
      const files = ["top.local", "sub/é.local", "sub/new.txt"];
      yield* fs.makeDirectory(path.join(cwd, "sub"));
      for (const file of files) yield* fs.writeFileString(path.join(cwd, file), `${file}\n`);

      for (let staged = 0; staged < 2 ** files.length; staged++) {
        yield* git(["read-tree", "HEAD"]);
        const added = files.filter((_, index) => staged & (1 << index));
        if (added.length > 0) yield* git(["add", "-f", "--", ...added]);
        for (const folder of ["", "sub"]) {
          const checkpointRef = CheckpointRef.make(
            `refs/n9/checkpoints/mix-${staged}-${folder}/turn/1`,
          );
          yield* driver.checkpoints.captureCheckpoint({
            cwd: path.join(cwd, folder),
            checkpointRef,
          });
          const captured = (yield* git([
            "ls-tree",
            "-r",
            "-z",
            "--name-only",
            checkpointRef,
            "--",
            ...files,
          ])).stdout.split("\0");
          // A capture from a subfolder keeps HEAD's entries above it.
          const expected = files.filter(
            (file) => file.startsWith(folder) && (added.includes(file) || file === "sub/new.txt"),
          );
          assert.deepEqual(captured.filter((file) => file !== "").sort(), expected.sort());
        }
      }
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("captures force-added files when the configured diff order file is missing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    yield* fs.writeFileString(path.join(cwd, ".git", "info", "exclude"), "*.local\n");
    yield* git(["config", "diff.orderFile", "only-on-another-branch"]);
    yield* fs.writeFileString(path.join(cwd, "a.local"), "a\n");
    yield* git(["add", "-f", "a.local"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.equal((yield* git(["show", `${checkpointRef}:a.local`])).stdout, "a\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect.each(["renamed by case only", "deleted from disk"])(
  "reuses the checkpoint of an ordinary staged file %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const driver = yield* GitVcsDriver.makeVcsDriverShape();
      const { git } = yield* makeCheckpointFixture(driver, cwd);
      if (kind === "deleted from disk") {
        yield* fs.writeFileString(path.join(cwd, "new.txt"), "new\n");
        yield* git(["add", "new.txt"]);
        yield* fs.remove(path.join(cwd, "new.txt"));
      } else {
        yield* git(["mv", "file.txt", "File.txt"]);
      }
      const ref = (turn: number) => CheckpointRef.make(`refs/n9/checkpoints/staged/turn/${turn}`);
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(1) });
      assert.isTrue(
        yield* driver.checkpoints.copyCheckpointRefIfUnchanged({
          cwd,
          fromCheckpointRef: ref(1),
          toCheckpointRef: ref(2),
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores empty checkpoints without changing paths outside the workspace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-empty-checkpoint-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "original\n");
        yield* runGit(root, ["add", "."]);
      }
      yield* runGit(root, ["commit", "--allow-empty", "-m", "initial"]);
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/empty");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "changed\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      for (const staged of [false, true]) {
        const addedPath = path.join(cwd, "added.txt");
        yield* fileSystem.writeFileString(addedPath, "new\n");
        if (staged) yield* runGit(cwd, ["add", "added.txt"]);
        assert.isTrue(
          yield* driver.checkpoints.restoreCheckpoint({
            cwd,
            checkpointRef,
            fallbackToHead: false,
          }),
        );
        assert.isTrue(yield* fileSystem.exists(cwd));
        assert.isFalse(yield* fileSystem.exists(addedPath));
      }
      yield* fileSystem.writeFileString(
        path.join(root, ".git", "info", "exclude"),
        "ignored.txt\n",
      );
      yield* fileSystem.writeFileString(path.join(cwd, "ignored.txt"), "keep\n");
      yield* fileSystem.makeDirectory(path.join(cwd, "untracked"));
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "file.txt"), "remove\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", ".gitignore"), "hidden.txt\n");
      yield* fileSystem.writeFileString(path.join(cwd, "untracked", "hidden.txt"), "remove\n");
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );
      assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "ignored.txt")), "keep\n");
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "untracked")));
      if (nested) {
        assert.strictEqual(
          yield* fileSystem.readFileString(path.join(root, "outside.txt")),
          "changed\n",
        );
        const staged = yield* driver.execute({
          operation: "test",
          cwd: root,
          args: ["diff", "--cached", "--name-only"],
        });
        assert.strictEqual(staged.stdout.trim(), "outside.txt");
      }
      yield* fileSystem.writeFileString(path.join(cwd, "checkpoint.txt"), "checkpoint\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "checkpoint.txt"), "later\n");
      let deepest = cwd;
      for (let depth = 0; depth < 4; depth++) {
        yield* fileSystem.writeFileString(path.join(deepest, ".gitignore"), "d/.gitignore\n");
        deepest = path.join(deepest, "d");
        yield* fileSystem.makeDirectory(deepest);
      }
      yield* fileSystem.writeFileString(path.join(deepest, ".gitignore"), "hidden.txt\n");
      yield* fileSystem.writeFileString(path.join(deepest, "hidden.txt"), "remove\n");
      const incomplete = yield* driver.checkpoints
        .restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false })
        .pipe(Effect.flip);
      assert.strictEqual(incomplete._tag, "VcsProcessExitError");
      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "checkpoint.txt")),
        "checkpoint\n",
      );
      assert.strictEqual(
        (yield* driver.execute({
          operation: "test",
          cwd,
          args: ["diff", "--cached", "--name-only", "--", "."],
        })).stdout,
        "",
      );
      if (nested) {
        assert.strictEqual(
          (yield* driver.execute({
            operation: "test",
            cwd: root,
            args: ["diff", "--cached", "--name-only"],
          })).stdout.trim(),
          "outside.txt",
        );
      }
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a timed-out first checkpoint prepares blobs without publishing a stale snapshot", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* runGit(cwd, ["init"]);
    const file = path.join(cwd, "work.txt");
    yield* fs.writeFileString(file, "first");
    const live = yield* VcsProcess.VcsProcess;
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) =>
          input.args.includes("add") && (input.timeoutMs ?? 30_000) <= 30_000
            ? Effect.fail(
                new VcsProcessTimeoutError({
                  operation: input.operation,
                  command: "git",
                  cwd,
                  timeoutMs: 30_000,
                }),
              )
            : live.run(input),
      }),
    );
    const git = (args: string[]) =>
      driver
        .execute({ operation: "test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const oid = yield* git(["hash-object", "work.txt"]);
    const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/first");
    const jobs: Array<Effect.Effect<void, VcsError>> = [];
    const failed = yield* Effect.flip(
      driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef,
        onStagingTimeout: (job) => jobs.push(job),
      }),
    );
    assert.strictEqual(failed._tag, "VcsProcessTimeoutError");
    assert.lengthOf(jobs, 1);
    yield* jobs[0]!;
    assert.strictEqual(yield* git(["cat-file", "blob", oid]), "first");
    assert.strictEqual(yield* git(["for-each-ref"]), "");
    assert.strictEqual(yield* git(["ls-files"]), "");

    yield* fs.writeFileString(file, "edited since preparation");
    const next = yield* GitVcsDriver.makeVcsDriverShape();
    yield* next.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    assert.strictEqual(
      yield* git(["show", `${checkpointRef}:work.txt`]),
      "edited since preparation",
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores a checkpoint before the first commit without staging its files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const nested of [false, true]) {
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-unborn-restore-" });
      yield* runGit(root, ["init"]);
      yield* runGit(root, ["config", "user.email", "test@test.com"]);
      yield* runGit(root, ["config", "user.name", "Test"]);
      if (nested) {
        yield* fileSystem.writeFileString(path.join(root, "outside.txt"), "staged\n");
        yield* runGit(root, ["add", "outside.txt"]);
      }
      const cwd = nested ? path.join(root, "nested") : root;
      yield* fileSystem.makeDirectory(cwd, { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "original\n");
      const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/unborn");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "changed\n");
      yield* fileSystem.writeFileString(path.join(cwd, "added.txt"), "new\n");

      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
      );

      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, "file.txt")),
        "original\n",
      );
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added.txt")));
      const staged = yield* driver.execute({
        operation: "test",
        cwd: root,
        args: ["diff", "--cached", "--name-only"],
      });
      assert.strictEqual(staged.stdout.trim(), nested ? "outside.txt" : "");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("a restore keeps ignored files the turn started tracking", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const track of [
      [["add", "-f", ".env", "data/db.sqlite"]],
      [
        ["add", "-f", ".env", "data/db.sqlite"],
        ["commit", "-m", "agent"],
      ],
      // Unignored first, as an agent does before adding everything.
      [
        ["rm", "-f", ".gitignore"],
        ["add", "-A"],
        ["commit", "-m", "agent"],
      ],
    ]) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-ignored-restore-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const file = (name: string) => path.join(cwd, name);
      yield* fileSystem.writeFileString(file(".gitignore"), ".env\ndata/\n");
      yield* git(["add", ".gitignore"]);
      yield* git(["commit", "-m", "ignore"]);
      yield* fileSystem.writeFileString(file(".env"), "SECRET=1\n");
      yield* fileSystem.makeDirectory(file("data"));
      yield* fileSystem.writeFileString(file("data/db.sqlite"), "rows\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });

      yield* fileSystem.writeFileString(file("added.txt"), "agent\n");
      yield* git(["add", "added.txt"]);
      for (const args of track) yield* git(args);
      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));

      assert.strictEqual(yield* fileSystem.readFileString(file(".env")), "SECRET=1\n");
      assert.strictEqual(yield* fileSystem.readFileString(file("data/db.sqlite")), "rows\n");
      assert.isTrue(yield* fileSystem.exists(file(".gitignore")));
      assert.isFalse(yield* fileSystem.exists(file("added.txt")));
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// On the real clock: whether a file predates its checkpoint is read from the disk's own times.
it.live("a restore keeps older files the checkpoint never held, whatever rule hid them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const turns = fc.sample(
      fc.record({
        hide: fc.constantFrom(".gitignore", ".git/info/exclude"),
        track: fc.boolean(),
        // Checkpoints saved before the exact time was recorded have only the commit's second.
        exactTime: fc.boolean(),
        rule: fc.constantFrom("\n", "*.log\n"),
      }),
      { numRuns: 12, seed: 20261226 },
    );
    assert.isTrue(turns.some((turn) => turn.exactTime) && turns.some((turn) => !turn.exactTime));
    yield* Effect.forEach(
      turns,
      ({ hide, track, exactTime, rule }) =>
        Effect.gen(function* () {
          const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-uncaptured-" });
          const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
          const file = (name: string) => path.join(cwd, name);
          yield* fileSystem.makeDirectory(file("src"));
          yield* fileSystem.writeFileString(file("src/kept.txt"), "captured\n");
          // Hides itself too, so no checkpoint holds the rule.
          yield* fileSystem.writeFileString(file(hide), ".gitignore\n.env\nnotes/\nlink\n");
          yield* fileSystem.writeFileString(file(".env"), "SECRET=1\n");
          yield* fileSystem.makeDirectory(file("notes"));
          yield* fileSystem.writeFileString(file("notes/a [1].md"), "mine\n");
          yield* fileSystem.writeFileString(file("notes/.gitignore"), "*.tmp\n");
          yield* fileSystem.symlink("elsewhere", file("link"));
          yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
          if (!exactTime) {
            const { stdout } = yield* git(["log", "-1", "--format=%ct", checkpointRef]);
            const { stdout: commit } = yield* driver.execute({
              operation: "test",
              cwd,
              args: [
                "commit-tree",
                `${checkpointRef}^{tree}`,
                "-m",
                `n9 checkpoint ref=${checkpointRef}`,
              ],
              env: { GIT_COMMITTER_DATE: `@${stdout.trim()} +0000` },
            });
            yield* git(["update-ref", checkpointRef, commit.trim()]);
          }

          yield* fileSystem.writeFileString(file(hide), rule);
          yield* fileSystem.writeFileString(file("added.txt"), "the turn's\n");
          // A moved folder keeps its files' times, but the checkpoint has their contents.
          yield* fileSystem.rename(file("src"), file("lib"));
          if (track) {
            yield* git(["add", "-A"]);
            yield* git(["commit", "-m", "agent"]);
          }
          assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }));

          assert.strictEqual(yield* fileSystem.readFileString(file(".env")), "SECRET=1\n");
          assert.strictEqual(yield* fileSystem.readFileString(file("notes/a [1].md")), "mine\n");
          assert.strictEqual(yield* fileSystem.readFileString(file("notes/.gitignore")), "*.tmp\n");
          assert.strictEqual(yield* fileSystem.readLink(file("link")), "elsewhere");
          assert.strictEqual(yield* fileSystem.readFileString(file("src/kept.txt")), "captured\n");
          assert.isFalse(yield* fileSystem.exists(file("lib")));
          // A second alone cannot tell the turn's own file from an older one, so that may stay.
          if (exactTime) assert.isFalse(yield* fileSystem.exists(file("added.txt")));
        }),
      { concurrency: 3, discard: true },
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// The turn wrote to these files, so their times no longer tell them from ones it added.
it.live("a restore keeps files ignored at the checkpoint that the turn edited", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const turns = fc.sample(
      fc.record({
        hide: fc.constantFrom(".git/info/exclude", "global-ignore", ".gitignore"),
        rule: fc.constantFrom("\n", "!.env\n", "*.log\n"),
        track: fc.boolean(),
        unhide: fc.boolean(),
        snapshot: fc.constantFrom("capture", "clean HEAD", "copy", "unchanged copy", "legacy"),
      }),
      { numRuns: 24, seed: 20261227 },
    );
    assert.strictEqual(new Set(turns.map((turn) => turn.snapshot)).size, 5);
    assert.strictEqual(new Set(turns.map((turn) => turn.hide)).size, 3);
    yield* Effect.forEach(
      turns,
      (turn) =>
        Effect.gen(function* () {
          const { hide, rule, track, unhide, snapshot } = turn;
          const label = JSON.stringify(turn);
          const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-ignored-edit-" });
          const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
          const file = (name: string) => path.join(cwd, name);
          const write = (name: string, content: string) =>
            fileSystem.writeFileString(file(name), content);
          const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-global-" });
          const rules = hide === "global-ignore" ? path.join(outside, "ignore") : file(hide);
          yield* git(["config", "core.excludesFile", path.join(outside, "ignore")]);
          yield* fileSystem.writeFileString(
            rules,
            `# été\n${hide === ".gitignore" ? ".gitignore\n" : ""}.env\nnotes/\n*.bak\n!keep.bak\n`,
          );
          yield* fileSystem.makeDirectory(file("src"));
          yield* write("src/kept.txt", "captured\n");
          yield* write("keep.bak", "captured\n");
          yield* write(".env", "SECRET=1\n");
          yield* fileSystem.makeDirectory(file("notes"));
          yield* write("notes/a [1].md", "mine\n");
          if (snapshot === "clean HEAD") {
            yield* git(["add", "-A"]);
            yield* git(["commit", "-m", "all of it"]);
            const head = yield* driver.checkpoints.resolveCleanHead(cwd);
            assert.isNotNull(head, label);
            yield* driver.checkpoints.captureHeadCheckpoint({
              cwd,
              checkpointRef,
              head: head!,
              ignoreRules: yield* driver.checkpoints.readIgnoreRules(cwd),
            });
          } else {
            const first = CheckpointRef.make(`${checkpointRef}-first`);
            const copies = snapshot === "copy" || snapshot === "unchanged copy";
            yield* driver.checkpoints.captureCheckpoint({
              cwd,
              checkpointRef: copies ? first : checkpointRef,
            });
            if (copies) {
              const refs = { cwd, fromCheckpointRef: first, toCheckpointRef: checkpointRef };
              assert.isTrue(
                yield* snapshot === "copy"
                  ? driver.checkpoints.copyCheckpointRef(refs)
                  : driver.checkpoints.copyCheckpointRefIfUnchanged(refs),
                label,
              );
            }
          }
          if (snapshot === "legacy") {
            const { stdout: message } = yield* git(["log", "-1", "--format=%B", checkpointRef]);
            const { stdout: commit } = yield* git([
              "commit-tree",
              `${checkpointRef}^{tree}`,
              "-m",
              message.replace(/^N9-Ignore-Rules: .*$/m, "").trim(),
            ]);
            yield* git(["update-ref", checkpointRef, commit.trim()]);
          }

          yield* fileSystem.writeFileString(rules, rule);
          if (unhide && hide !== ".gitignore") yield* write(".gitignore", "!.env\n!notes/\n");
          yield* write(".env", "SECRET=2\n");
          yield* write("notes/a [1].md", "mine, edited\n");
          yield* write("src/kept.txt", "edited\n");
          yield* write("keep.bak", "edited\n");
          yield* write("added.txt", "the turn's\n");
          if (track) {
            yield* git(["add", "-A"]);
            yield* git(["commit", "-m", "agent"]);
          }
          assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef }), label);

          const read = (name: string) => fileSystem.readFileString(file(name));
          assert.strictEqual(yield* read("src/kept.txt"), "captured\n", label);
          assert.strictEqual(yield* read("keep.bak"), "captured\n", label);
          assert.isFalse(yield* fileSystem.exists(file("added.txt")), label);
          // Without the rules nothing says these were there before; the restore still works.
          if (snapshot === "legacy") return;
          assert.isTrue(yield* fileSystem.exists(file(".env")), label);
          assert.strictEqual(yield* read(".env"), "SECRET=2\n", label);
          assert.strictEqual(yield* read("notes/a [1].md"), "mine, edited\n", label);
          if (unhide && hide !== ".gitignore") {
            assert.isFalse(yield* fileSystem.exists(file(".gitignore")), label);
          }
        }),
      { concurrency: 3, discard: true },
    );
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Fails only on a case-insensitive volume (Windows, macOS), where Git sets core.ignorecase.
it.effect("restores files renamed afterwards to a lowercase spelling", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-case-rename-restore-" });
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.email", "test@test.com"]);
    yield* runGit(cwd, ["config", "user.name", "Test"]);
    yield* fileSystem.makeDirectory(path.join(cwd, "Components"));
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "button\n");
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Card.tsx"), "card\n");
    yield* fileSystem.writeFileString(path.join(cwd, "Utils.ts"), "utils\n");
    yield* runGit(cwd, ["add", "-A"]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);
    yield* fileSystem.writeFileString(path.join(cwd, "Components", "Button.tsx"), "edited\n");
    const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/case-rename");
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    // A one-step case-only `git mv` of a folder fails on a case-insensitive volume.
    yield* runGit(cwd, ["mv", "Components", "renaming"]);
    yield* runGit(cwd, ["mv", "renaming", "components"]);
    yield* runGit(cwd, ["mv", "Utils.ts", "renaming.ts"]);
    yield* runGit(cwd, ["mv", "renaming.ts", "utils.ts"]);
    yield* runGit(cwd, ["commit", "-m", "lowercase"]);

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );

    assert.deepStrictEqual((yield* fileSystem.readDirectory(cwd)).toSorted(), [
      ".git",
      "Components",
      "Utils.ts",
    ]);
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "Components", "Button.tsx")),
      "edited\n",
    );
    assert.strictEqual(
      yield* fileSystem.readFileString(path.join(cwd, "Components", "Card.tsx")),
      "card\n",
    );
    assert.strictEqual(yield* fileSystem.readFileString(path.join(cwd, "Utils.ts")), "utils\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores edits to skip-worktree files whose checkpoint content matches HEAD", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-skip-worktree-restore-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const skippedPath = path.join(cwd, "skipped.txt");
    yield* fileSystem.writeFileString(skippedPath, "original\n");
    yield* git(["add", "skipped.txt"]);
    yield* git(["commit", "-m", "add skipped file"]);
    yield* git(["update-index", "--skip-worktree", "skipped.txt"]);
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
    yield* fileSystem.writeFileString(skippedPath, "later\n");

    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef, fallbackToHead: false }),
    );

    assert.strictEqual(yield* fileSystem.readFileString(skippedPath), "original\n");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("sparse restore rewrites manual skip-worktree files and keeps exclusions absent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const liveProcess = yield* VcsProcess.VcsProcess;
    // One byte per chunk, so the index listing splits inside every record.
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provideService(VcsProcess.VcsProcess, {
        run: (input) => {
          const onStdoutChunk = input.onStdoutChunk;
          return liveProcess.run(
            onStdoutChunk === undefined
              ? input
              : {
                  ...input,
                  onStdoutChunk: (chunk) => {
                    for (let index = 0; index < chunk.length; index++)
                      onStdoutChunk(chunk.subarray(index, index + 1));
                  },
                },
          );
        },
      }),
    );
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-sparse-restore-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    for (const name of ["in/normal", "in/skipped", "in/s space", "out/deep/absent", "out/stray"]) {
      yield* fs.makeDirectory(path.dirname(path.join(cwd, name)), { recursive: true });
      yield* fs.writeFileString(path.join(cwd, name), "original\n");
    }
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "sparse fixture"]);
    yield* git(["sparse-checkout", "set", "--cone", "--sparse-index", "in"]);
    // Keeps Git from clearing the bit on files that are present.
    yield* git(["config", "sparse.expectFilesOutsideOfPatterns", "true"]);
    yield* git(["update-index", "--skip-worktree", "in/skipped", "in/s space"]);
    const captureCwd = path.join(cwd, "in");
    yield* driver.checkpoints.captureCheckpoint({ cwd: captureCwd, checkpointRef });
    yield* fs.writeFileString(path.join(cwd, "in/skipped"), "later\n");
    yield* fs.writeFileString(path.join(cwd, "in/s space"), "later\n");
    yield* fs.writeFileString(path.join(cwd, "in/normal"), "later\n");

    for (const restoreCwd of [captureCwd, cwd]) {
      assert.isTrue(
        yield* driver.checkpoints.restoreCheckpoint({
          cwd: restoreCwd,
          checkpointRef,
          fallbackToHead: false,
        }),
      );
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/skipped")), "original\n");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/s space")), "original\n");
      assert.strictEqual(yield* fs.readFileString(path.join(cwd, "in/normal")), "original\n");
      assert.isFalse(yield* fs.exists(path.join(cwd, "out")));
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("restores and deletes checkpoints inside populated submodules", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const git = (cwd: string, args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test", cwd, args });
    const makeRepository = Effect.fn("makeRepository")(function* (prefix: string) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix });
      yield* git(cwd, ["init"]);
      yield* git(cwd, ["config", "user.email", "test@test.com"]);
      yield* git(cwd, ["config", "user.name", "Test"]);
      yield* fileSystem.writeFileString(path.join(cwd, "file.txt"), "original\n");
      yield* git(cwd, ["add", "."]);
      yield* git(cwd, ["commit", "-m", "initial"]);
      return cwd;
    });
    const nested = yield* makeRepository("n9-submodule-nested-");
    const library = yield* makeRepository("n9-submodule-library-");
    const addSubmodule = (cwd: string, url: string, name: string) =>
      git(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", url, name]).pipe(
        Effect.andThen(git(cwd, ["commit", "-m", `add ${name}`])),
      );
    yield* addSubmodule(library, nested, "nested");
    const root = yield* makeRepository("n9-submodule-root-");
    yield* addSubmodule(root, library, "library");
    yield* git(root, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
      "--recursive",
    ]);
    const files = ["file.txt", "library/file.txt", "library/nested/file.txt"].map((file) =>
      path.join(root, file),
    );
    const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/submodules");
    yield* fileSystem.writeFileString(files[1]!, "captured\n");
    yield* driver.checkpoints.captureCheckpoint({ cwd: root, checkpointRef });
    // The root ref alone would not carry the submodules' own refs.
    const copyRef = CheckpointRef.make("refs/n9/checkpoints/submodules-copy");
    assert.isFalse(
      yield* driver.checkpoints.copyCheckpointRef({
        cwd: root,
        fromCheckpointRef: checkpointRef,
        toCheckpointRef: copyRef,
      }),
    );
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: copyRef }),
    );

    // Left alone, the submodules' refs are copied with the root's; an edit in one stops the copy.
    const copyIfUnchanged = driver.checkpoints.copyCheckpointRefIfUnchanged({
      cwd: root,
      fromCheckpointRef: checkpointRef,
      toCheckpointRef: copyRef,
    });
    assert.isTrue(yield* copyIfUnchanged);
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      assert.strictEqual(
        (yield* git(cwd, ["rev-parse", `${copyRef}^{tree}`, `${copyRef}^`])).stdout,
        (yield* git(cwd, ["rev-parse", `${checkpointRef}^{tree}`, `${checkpointRef}^`])).stdout,
      );
    }
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [copyRef] });
    yield* fileSystem.writeFileString(files[2]!, "edited\n");
    assert.isFalse(yield* copyIfUnchanged);
    assert.isFalse(
      yield* driver.checkpoints.hasCheckpointRef({ cwd: root, checkpointRef: copyRef }),
    );

    for (const file of files) {
      yield* fileSystem.writeFileString(file, "changed\n");
      yield* fileSystem.writeFileString(`${file}.added`, "new\n");
    }
    assert.isTrue(
      yield* driver.checkpoints.restoreCheckpoint({
        cwd: root,
        checkpointRef,
        fallbackToHead: false,
      }),
    );

    assert.deepStrictEqual(
      yield* Effect.forEach(files, (file) => fileSystem.readFileString(file)),
      ["original\n", "captured\n", "original\n"],
    );
    for (const file of files) assert.isFalse(yield* fileSystem.exists(`${file}.added`));

    yield* git(root, ["rm", "--", ".gitmodules"]);
    yield* driver.checkpoints.deleteCheckpointRefs({ cwd: root, checkpointRefs: [checkpointRef] });
    for (const cwd of [root, path.join(root, "library"), path.join(root, "library", "nested")]) {
      const ref = yield* git(cwd, ["for-each-ref", "refs/n9"]);
      assert.strictEqual(ref.stdout, "");
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// What a checkpoint records, apart from when: its files, HEAD and reflog mark.
const checkpointContent = (stdout: string) => stdout.replace(/^N9-Captured-At: .*$/m, "");

it.live("a restore to a copied checkpoint keeps files written before the copy", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    for (const copy of ["copyCheckpointRef", "copyCheckpointRefIfUnchanged"] as const) {
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-copied-restore-" });
      const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
      const write = (name: string, content: string) =>
        fileSystem.writeFileString(path.join(cwd, name), content);
      const copied = CheckpointRef.make(`${checkpointRef}-copy`);
      yield* write(".git/info/exclude", ".env\n");
      yield* write("file.txt", "uncommitted\n");
      yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef });
      // As if captured long ago: what comes next is newer than that, and older than the copy.
      const { stdout: message } = yield* git(["log", "-1", "--format=%B", checkpointRef]);
      const { stdout: commit } = yield* git([
        "commit-tree",
        `${checkpointRef}^{tree}`,
        "-p",
        `${checkpointRef}^`,
        "-m",
        message.trim().replace(/^N9-Captured-At: .*$/m, "N9-Captured-At: 1000"),
      ]);
      yield* git(["update-ref", checkpointRef, commit.trim()]);
      yield* write(".env", "SECRET=1\n");
      assert.isTrue(
        yield* driver.checkpoints[copy]({
          cwd,
          fromCheckpointRef: checkpointRef,
          toCheckpointRef: copied,
        }),
      );
      yield* write(".git/info/exclude", "\n");
      yield* write("added.txt", "the turn's\n");

      assert.isTrue(yield* driver.checkpoints.restoreCheckpoint({ cwd, checkpointRef: copied }));

      assert.strictEqual(
        yield* fileSystem.readFileString(path.join(cwd, ".env")),
        "SECRET=1\n",
        copy,
      );
      assert.isFalse(yield* fileSystem.exists(path.join(cwd, "added.txt")), copy);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

it.effect("copies a checkpoint under another name", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-copy-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const commitOf = (ordinal: number) =>
      git(["rev-parse", ref(ordinal)]).pipe(Effect.map((result) => result.stdout));
    const contentOf = (ordinal: number) =>
      git(["log", "-1", "--format=%T %P %ct %B", ref(ordinal)]).pipe(
        Effect.map((result) => checkpointContent(result.stdout)),
      );
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(2) });
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(5) });
    const existing = yield* commitOf(5);
    const copy = (from: number, to: number) =>
      driver.checkpoints.copyCheckpointRef({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(to),
      });

    assert.isTrue(yield* copy(2, 4));
    assert.strictEqual(yield* contentOf(4), yield* contentOf(2));
    // An existing checkpoint is kept, and a missing source copies nothing.
    assert.isTrue(yield* copy(2, 5));
    assert.strictEqual(yield* commitOf(5), existing);
    assert.isFalse(yield* copy(1, 6));
    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(6) }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// A turn leaves most of a project's repositories alone, uncommitted work included.
it.effect("copies a checkpoint only while a capture would record the same files", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-checkpoint-unchanged-" });
    const { git, checkpointRef } = yield* makeCheckpointFixture(driver, cwd);
    const file = (name: string) => path.join(cwd, name);
    const write = (name: string, content: string) =>
      fileSystem.writeFileString(file(name), content);
    const ref = (ordinal: number) => CheckpointRef.make(`${checkpointRef}/${ordinal}`);
    const contentOf = (ordinal: number) =>
      git(["log", "-1", "--format=%T %P %ct %B", ref(ordinal)]).pipe(
        Effect.map((result) => checkpointContent(result.stdout)),
      );
    const excludePaths = ["nested"];
    const copy = (from: number, options: { readonly excludePaths?: ReadonlyArray<string> }) =>
      driver.checkpoints.copyCheckpointRefIfUnchanged({
        cwd,
        fromCheckpointRef: ref(from),
        toCheckpointRef: ref(from + 1),
        ...options,
      });
    // A file Git ignores but tracks, one it does not track, and a folder with its own checkpoints.
    yield* write(".git/info/exclude", "*.log\n");
    yield* write("tracked.log", "tracked\n");
    yield* git(["add", "--force", "tracked.log"]);
    yield* git(["commit", "-m", "track a log"]);
    yield* write("untracked.txt", "new\n");
    yield* fileSystem.makeDirectory(file("nested"));
    yield* write("nested/file.txt", "nested\n");

    let ordinal = 1;
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });
    // After `change` the copy is refused; captured and left alone, it is made, and a capture agrees.
    const refusesAfter = Effect.fnUntraced(function* <E>(
      label: string,
      change: Effect.Effect<unknown, E>,
    ) {
      assert.isTrue(yield* copy(ordinal, { excludePaths }), `before ${label}`);
      assert.strictEqual(yield* contentOf(ordinal + 1), yield* contentOf(ordinal));
      yield* change;
      assert.isFalse(yield* copy(ordinal + 1, { excludePaths }), label);
      assert.isFalse(
        yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef: ref(ordinal + 2) }),
      );
      const range = yield* driver.checkpoints.captureCheckpoint({
        cwd,
        checkpointRef: ref(ordinal + 2),
        previousCheckpointRef: ref(ordinal + 1),
        excludePaths,
      });
      assert.isFalse(range?.unchanged, label);
      ordinal += 2;
    });

    // The same size within the same second: only the content tells.
    yield* refusesAfter("an edit", write("file.txt", "unstageD\n"));
    yield* refusesAfter("a new file", write("added.txt", "added\n"));
    yield* refusesAfter("a deleted file", fileSystem.remove(file("tracked.log")));
    // Status lists neither: Git ignores the one, and the other is in the index it reads.
    yield* refusesAfter("an ignored file HEAD tracks coming back", write("tracked.log", "back\n"));
    yield* refusesAfter(
      "a captured file becoming ignored",
      write(".git/info/exclude", "*.log\nuntracked.txt\n"),
    );
    // Git hashes a file whose stat is unchanged by the rules it was first hashed under.
    yield* git(["config", "core.autocrlf", "input"]);
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });

    // The folder with its own checkpoints is another capture's to watch.
    yield* write("nested/file.txt", "edited\n");
    assert.isTrue(yield* copy(ordinal, { excludePaths }));
    assert.isFalse(yield* copy(ordinal, {}));
    // A commit of the same files still moves HEAD, which a checkpoint records.
    yield* git(["add", "--all", "--", ".", ":(exclude)nested"]);
    yield* git(["commit", "-m", "commit the work"]);
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
    // Nothing to compare with: a checkpoint that is absent, and one whose index is gone.
    assert.isFalse(yield* copy(ordinal + 10, { excludePaths }));
    yield* driver.checkpoints.captureCheckpoint({ cwd, checkpointRef: ref(ordinal), excludePaths });
    yield* fileSystem.remove(file(".git/n9-checkpoint-indexes"), { recursive: true });
    assert.isFalse(yield* copy(ordinal, { excludePaths }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// The real VCS process, spawning `command` wherever the driver runs git.
const vcsProcessSpawning = (command: string) =>
  Layer.effect(
    VcsProcess.VcsProcess,
    Effect.map(VcsProcess.make, (vcsProcess) =>
      VcsProcess.VcsProcess.of({ run: (input) => vcsProcess.run({ ...input, command }) }),
    ),
  ).pipe(
    Layer.provide(ProcessRunner.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect("GitVcsDriver treats a missing git executable as outside any repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-missing-git-" });
    const driver = yield* GitVcsDriver.makeVcsDriverShape().pipe(
      Effect.provide(vcsProcessSpawning(path.join(cwd, "git"))),
    );

    assert.strictEqual(yield* driver.isInsideWorkTree(cwd), false);
    assert.strictEqual(yield* driver.detectRepository(cwd), null);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("GitVcsDriver reports no repository for a deleted cwd or a bare repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-no-work-tree-" });
    const bare = path.join(root, "bare.git");
    yield* fileSystem.makeDirectory(bare);
    yield* runGit(bare, ["init", "--bare"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();

    for (const cwd of [path.join(root, "deleted"), bare]) {
      assert.equal(yield* driver.isInsideWorkTree(cwd), false, cwd);
      assert.equal(yield* driver.detectRepository(cwd), null, cwd);
    }
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

// Git outputs CI's Git version cannot produce with a real repository.
const makeStubbedDriver = Effect.fn("test.makeStubbedDriver")(function* (output: {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}) {
  const process = yield* VcsProcess.make.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () =>
        Effect.succeed({
          ...output,
          code: ChildProcessSpawner.ExitCode(output.code),
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
    }),
  );
  return yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, process),
  );
});

it.effect("GitVcsDriver fails a checkpoint ref lookup when git cannot read its object", () =>
  Effect.gen(function* () {
    const driver = yield* makeStubbedDriver({
      code: 1,
      stdout: "",
      stderr: "error: unable to open loose object 0733271782d6: Permission denied\n",
    });
    const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/unreadable/0");

    const exit = yield* Effect.exit(
      driver.checkpoints.hasCheckpointRef({ cwd: globalThis.process.cwd(), checkpointRef }),
    );
    assert.isTrue(Exit.isFailure(exit), "an unreadable checkpoint object is not an absent ref");
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("GitVcsDriver reads an absent checkpoint ref as absent despite a Git warning", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-git-warning-" });
    yield* runGit(cwd, ["init"]);
    // Valid legacy config that makes every Git command print a deprecation warning.
    yield* runGit(cwd, ["config", "core.fsyncObjectFiles", "true"]);
    const driver = yield* GitVcsDriver.makeVcsDriverShape();
    const checkpointRef = CheckpointRef.make("refs/n9/checkpoints/absent/0");

    assert.isFalse(yield* driver.checkpoints.hasCheckpointRef({ cwd, checkpointRef }));
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);

const gitCommandCount = (operation: string, outcome: string) =>
  Metric.value(
    Metric.withAttributes(gitCommandsTotal, [
      ["operation", operation],
      ["outcome", outcome],
    ]),
  ).pipe(Effect.map((state) => state.count));

const gitCommandTiming = (operation: string) =>
  Metric.value(Metric.withAttributes(gitCommandDuration, [["operation", operation]]));

// Keep VcsProcess's exit classification; replace only the subprocess and its clock.
const makeMeteredDriver = Effect.fn("test.makeMeteredDriver")(function* (exitCode: number) {
  const process = yield* VcsProcess.make.pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () =>
        TestClock.adjust("250 millis").pipe(
          Effect.as({
            code: ChildProcessSpawner.ExitCode(exitCode),
            stdout: "git output",
            stderr: exitCode === 0 ? "" : "fatal: test failure",
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
        ),
    }),
  );
  return yield* GitVcsDriver.makeVcsDriverShape().pipe(
    Effect.provideService(VcsProcess.VcsProcess, process),
  );
});

it.effect("GitVcsDriver meters each git command once under its operation", () =>
  Effect.gen(function* () {
    const operation = "GitVcsDriver.checkpoints.resolveHeadCommit";
    const driver = yield* makeMeteredDriver(0);

    const result = yield* driver.execute({ operation, cwd: "/repo", args: ["rev-parse", "HEAD"] });
    yield* driver.execute({ operation, cwd: "/another-repo", args: ["rev-parse", "other-ref"] });

    assert.strictEqual(result.stdout, "git output");
    assert.strictEqual(yield* gitCommandCount(operation, "success"), 2);
    assert.strictEqual(yield* gitCommandCount(operation, "failure"), 0);
    const timing = yield* gitCommandTiming(operation);
    assert.strictEqual(timing.count, 2);
    assert.strictEqual(timing.sum, 500);
  }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Effect.provideService(Metric.MetricRegistry, new Map()),
  ),
);

it.effect("a failed commit, switch, pull or push says what to do about it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-git-failures-" });
    const [remote, cwd, other] = ["remote.git", "mine", "other"].map((name) =>
      path.join(root, name),
    ) as [string, string, string];
    const write = (folder: string, name: string, contents: string) =>
      fileSystem.writeFileString(path.join(folder, name), contents);
    const failure = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
    yield* runGit(root, ["init", "--bare", "-b", "main", remote]);
    for (const folder of [cwd, other]) {
      yield* runGit(root, ["clone", remote, folder]);
      yield* runGit(folder, ["config", "user.email", "test@test.com"]);
      yield* runGit(folder, ["config", "user.name", "Test"]);
      yield* runGit(folder, ["checkout", "-B", "main"]);
      if (folder === cwd) {
        yield* write(cwd, "a.txt", "one\n");
        yield* runGit(cwd, ["add", "."]);
        yield* runGit(cwd, ["commit", "-m", "initial"]);
        yield* runGit(cwd, ["push", "-u", "origin", "main"]);
        yield* runGit(cwd, ["branch", "side"]);
      }
    }
    yield* write(cwd, "a.txt", "mine\n");
    yield* write(cwd, ".git/index.lock", "");
    assert.include(yield* failure(driver.commit(cwd, "x", "", { stage: {} })), "index is locked");
    assert.include(yield* failure(driver.switchRef({ cwd, refName: "side" })), "index is locked");
    yield* fileSystem.remove(path.join(cwd, ".git/index.lock"));

    yield* write(other, "a.txt", "theirs\n");
    yield* runGit(other, ["commit", "-am", "theirs"]);
    yield* runGit(other, ["push"]);
    assert.include(yield* failure(driver.pullCurrentBranch(cwd)), "overwritten by the pull");
    yield* runGit(cwd, ["commit", "-am", "mine"]);
    assert.include(yield* failure(driver.pullCurrentBranch(cwd)), "Merge or rebase");

    yield* runGit(cwd, ["init", "nested"]);
    assert.include(yield* failure(driver.commit(cwd, "x", "", { stage: {} })), "with no commits");
    yield* fileSystem.remove(path.join(cwd, "nested"), { recursive: true });

    yield* write(cwd, ".gitattributes", "*.bin filter=lfs\n");
    yield* write(cwd, "x.bin", "x");
    yield* runGit(cwd, ["config", "filter.lfs.clean", "n9-no-such-program"]);
    yield* runGit(cwd, ["config", "filter.lfs.process", ""]);
    yield* runGit(cwd, ["config", "filter.lfs.required", "true"]);
    assert.include(yield* failure(driver.commit(cwd, "x", "", { stage: {} })), "Git LFS");

    yield* runGit(cwd, ["remote", "set-url", "origin", "git://127.0.0.1:1/x"]);
    assert.include(yield* failure(driver.pushCurrentBranch(cwd, null)), "could not reach");
  }).pipe(Effect.scoped, Effect.provide(layerGitContract)),
);
