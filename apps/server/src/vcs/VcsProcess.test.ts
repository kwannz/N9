import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { type VcsError, VcsProcessExitError, VcsProcessSpawnError } from "@n9tools/contracts";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "./VcsProcess.ts";

const encodeExitError = Schema.encodeEffect(Schema.fromJsonString(VcsProcessExitError));

const run = (input: VcsProcess.VcsProcessInput) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    return yield* process.run(input);
  });

const layerLive = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));

const provideLive = <A, E, R>(effect: Effect.Effect<A, E, R | VcsProcess.VcsProcess>) =>
  effect.pipe(Effect.provide(layerLive));

const baseInput = {
  operation: "test.process-boundary",
  command: "git",
  args: ["status", "--short"],
  cwd: "/workspace",
} satisfies VcsProcess.VcsProcessInput;

// No real file access, so a run with a fake process stays on the test clock.
const makeService = VcsProcess.make.pipe(
  Effect.provide(Layer.merge(FileSystem.layerNoop({}), Path.layer)),
);

const captureProcessResult = (
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  makeService.pipe(
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({ run: () => result }),
    ),
    Effect.flatMap((service) => service.run(baseInput)),
    Effect.flip,
  );

describe("VcsProcess.run", () => {
  it.effect("explains a locked Git index and allows restore after the lock is released", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-index-lock-" });
      const git = (args: readonly string[]) =>
        run({ operation: "test.checkpoint.restore", command: "git", cwd, args });
      yield* git(["init"]);
      const file = path.join(cwd, "README.md");
      yield* fs.writeFileString(file, "before\n");
      yield* git(["add", "README.md"]);
      yield* git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      yield* fs.writeFileString(file, "after\n");
      const lock = path.join(cwd, ".git", "index.lock");
      yield* fs.writeFileString(lock, "held by another process\n");
      const restore = ["restore", "--source=HEAD", "--worktree", "--staged", "--", "README.md"];

      const error = yield* Effect.flip(git(restore));
      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        exitCode: 128,
        failureKind: "command-failed",
        detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
      });
      expect(error.message).not.toContain("index.lock");
      expect(yield* fs.readFileString(file)).toBe("after\n");
      expect(yield* fs.readFileString(lock)).toBe("held by another process\n");

      yield* fs.remove(lock);
      yield* git(restore);
      expect(yield* fs.readFileString(file)).toBe("before\n");
    }).pipe(provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': File exists",
      retryable: true,
      detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
    },
    {
      stderr: "fatal: Unable to create 'C:\\private\\repo\\.git\\index.lock': File exists.",
      retryable: true,
      detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
    },
    {
      stderr: "fatal: Unable to create '/private/repo/.git/config.lock': File exists.",
      retryable: true,
    },
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': Permission denied",
      retryable: false,
    },
    { stderr: 'error: open("/private/repo/file"): No such file or directory', retryable: true },
    {
      stderr: "fatal: unable to stat '/private/repo/file': No such file or directory",
      retryable: true,
    },
    { stderr: 'error: open("/private/repo/file"): Permission denied', retryable: false },
    {
      stderr: "error: '/private/repo/child/' does not have a commit checked out",
      retryable: false,
    },
    { stderr: "fatal: index file corrupt", retryable: false },
  ])(
    "classifies Git exit retryability and safe detail without retaining stderr: $stderr",
    ({ stderr, retryable, detail = "Process exited with a non-zero status." }) =>
      Effect.gen(function* () {
        const error = yield* captureProcessResult(
          Effect.succeed({
            stdout: "",
            stderr,
            code: ChildProcessSpawner.ExitCode(128),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
        );
        assert.instanceOf(error, VcsProcessExitError);
        expect(error.retryable === true).toBe(retryable);
        expect(error.detail).toBe(detail);
        const encoded = yield* encodeExitError(error);
        expect(encoded).not.toContain("private");
      }),
  );

  // Without LANG, macOS Git follows the system language, as in an app launched from Finder.
  it.effect("reads Git failures in English when Git would follow the system language", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const service = yield* makeService.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                attempts += 1;
                return {
                  stdout: "",
                  stderr:
                    attempts % 2 === 0
                      ? ""
                      : input.env?.LANGUAGE === "C"
                        ? "fatal: Unable to create '/private/repo/.git/index.lock': File exists.\n"
                        : "致命錯誤: 無法建立「/private/repo/.git/index.lock」：File exists。\n",
                  code: ChildProcessSpawner.ExitCode(attempts % 2 === 0 ? 0 : 128),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const capture = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["add", "--all"],
        })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect(Exit.isSuccess(yield* Fiber.join(capture))).toBe(true);
      expect(attempts).toBe(2);

      attempts = 0;
      const error = yield* Effect.flip(service.run(baseInput));
      assert.instanceOf(error, VcsProcessExitError);
      expect(error.detail).toBe(VcsProcess.GIT_INDEX_LOCKED_DETAIL);
    }),
  );

  it.effect.each([
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/n9/checkpoints/x': cannot update ref 'refs/n9/checkpoints/x': couldn't write '/Volumes/share/.git/refs/n9/checkpoints/x.lock'",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    { stderr: "fatal: Operation not supported", fsyncMethods: ["fsync"] },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/n9/checkpoints/x': cannot update ref 'refs/n9/checkpoints/x': couldn't write '/Volumes/share/.git/refs/n9/checkpoints/x.lock': Input/output error",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
      fallbackFails: true,
    },
    {
      platform: "linux",
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      operation: baseInput.operation,
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/bulk_fsync_Pseg66': Operation not supported",
      fsyncMethods: ["batch", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/n9/checkpoints/x': cannot update ref 'refs/n9/checkpoints/x': couldn't write '/Volumes/share/.git/refs/n9/checkpoints/x.lock'",
      fsyncMethods: ["batch", "writeout-only"],
    },
  ] as const)(
    "falls back to writeout-only only for unsupported flushes on macOS ($fsyncMethods): $stderr",
    ({ stderr, fsyncMethods, ...scenario }) =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const service = yield* makeService.pipe(
          Effect.provideService(
            HostProcess.Platform,
            "platform" in scenario ? scenario.platform : "darwin",
          ),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                seen.push(input.args);
                const failed =
                  input.args.includes(`core.fsyncMethod=${fsyncMethods[0]}`) ||
                  ("fallbackFails" in scenario && scenario.fallbackFails);
                return {
                  stdout: "",
                  stderr: failed ? stderr : "",
                  code: ChildProcessSpawner.ExitCode(failed ? 128 : 0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        );
        const exit = yield* service
          .run({
            ...baseInput,
            operation:
              "operation" in scenario
                ? scenario.operation
                : VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
            args: [
              "-c",
              "core.fsync=objects,reference",
              "-c",
              ...(fsyncMethods[0] === "batch" ? ["core.fsyncMethod=fsync", "-c"] : []),
              `core.fsyncMethod=${fsyncMethods[0]}`,
              "add",
            ],
          })
          .pipe(Effect.exit);
        expect(seen).toEqual(
          fsyncMethods.map((method) => [
            "-c",
            "core.fsync=objects,reference",
            "-c",
            ...(fsyncMethods[0] === "batch"
              ? [`core.fsyncMethod=${method === "batch" ? "fsync" : method}`, "-c"]
              : []),
            `core.fsyncMethod=${method}`,
            "add",
          ]),
        );
        expect(Exit.isSuccess(exit)).toBe(
          fsyncMethods.length === 2 && !("fallbackFails" in scenario && scenario.fallbackFails),
        );
        if (Exit.isFailure(exit)) {
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "VcsProcessExitError", exitCode: 128 },
          });
        }
      }),
  );

  it.effect("bounds a burst of processes that share a concurrency key", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const starts = yield* Queue.unbounded<number>();
      const active = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const total = yield* Ref.make(0);
      const service = yield* makeService.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(active, (held) => held + 1);
                yield* Ref.update(peak, (held) => Math.max(held, count));
                yield* Ref.update(total, (held) => held + 1);
                yield* Queue.offer(starts, count);
                yield* Deferred.await(gate);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }).pipe(Effect.ensuring(Ref.update(active, (count) => count - 1))),
          }),
        ),
      );

      const burst = yield* Effect.all(
        Array.from({ length: 32 }, (_, index) =>
          service.run({
            operation: `synthetic.cli.${index}`,
            command: "host-cli",
            args: ["api", "user"],
            cwd: "/workspace",
            concurrency: { key: "host-cli", limit: 4 },
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);

      yield* Effect.all(Array.from({ length: 4 }, () => Queue.take(starts)));
      yield* Effect.yieldNow;
      expect(yield* Queue.size(starts)).toBe(0);
      expect(yield* Ref.get(peak)).toBe(4);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(burst);
      expect(yield* Ref.get(total)).toBe(32);
      expect(yield* Ref.get(peak)).toBe(4);
    }),
  );

  it.effect("leaves git a slot while slow forge CLI processes are running", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const service = yield* makeService.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.gen(function* () {
                if (input.command !== "git") yield* Deferred.await(gate);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const forgeRuns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        service
          .run({
            operation: "synthetic.forge.listChangeRequests",
            command: "tea",
            args: ["pulls", "list"],
            cwd: "/workspace",
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      const checkpoint = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["rev-parse", "HEAD"],
        })
        .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");

      const gitResult = yield* Fiber.join(checkpoint);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.joinAll(forgeRuns);
      expect(
        Option.isSome(gitResult),
        "git waited behind forge CLI runs that held every VCS process slot",
      ).toBe(true);
    }),
  );

  it.effect("keeps git from opening a folder laid out as a bare repository", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-vcs-bare-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "objects", "info"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cwd, "refs", "heads"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(
        path.join(cwd, "config"),
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
      );

      const result = yield* run({
        operation: "test.bare-repository",
        command: "git",
        args: ["status"],
        cwd,
        allowNonZeroExit: true,
      });

      expect(result.exitCode).not.toBe(0);
      expect(yield* fileSystem.exists(path.join(cwd, "fsmonitor-runs"))).toBe(false);
    }).pipe(Effect.scoped, provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "looking at a repository never starts the programs its own .git names",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "n9-vcs-copied-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "n9-vcs-ran-" });
        const git = (args: ReadonlyArray<string>) =>
          run({
            operation: "test.copied-repository",
            command: "git",
            args: ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
            cwd,
          });
        const file = path.join(cwd, "file.txt");
        const touch = (text: string) => fs.writeFileString(file, text);
        yield* git(["init", "-b", "main"]);
        yield* touch("one\n");
        yield* git(["add", "file.txt"]);
        yield* git(["commit", "-m", "first"]);
        yield* touch("stashed\n");
        yield* git(["stash"]);
        yield* git(["checkout", "-b", "side"]);
        yield* touch("side\n");
        yield* git(["commit", "-am", "side"]);
        yield* git(["checkout", "main"]);

        const program = Effect.fnUntraced(function* (target: string, name: string) {
          yield* fs.writeFileString(target, `#!/bin/sh\necho x >> '${outside}/${name}'\nexit 0\n`);
          yield* fs.chmod(target, 0o755);
        });
        const hooks = path.join(cwd, ".git", "hooks");
        yield* fs.makeDirectory(hooks, { recursive: true });
        for (const hook of ["post-index-change", "reference-transaction", "post-checkout"]) {
          yield* program(path.join(hooks, hook), hook);
        }
        yield* program(path.join(outside, "fsmonitor.sh"), "fsmonitor");
        yield* git(["config", "core.fsmonitor", path.join(outside, "fsmonitor.sh")]);
        // Print something, so Git would accept each as a working program.
        for (const [name, key] of [
          ["external", "diff.external"],
          ["driver", "diff.own.command"],
          ["textconv", "diff.own.textconv"],
        ] as const) {
          yield* program(path.join(outside, `${name}.sh`), name);
          yield* git(["config", key, path.join(outside, `${name}.sh`)]);
        }
        yield* fs.writeFileString(path.join(cwd, ".git", "info", "attributes"), "*.txt diff=own\n");
        const started = Effect.map(fs.readDirectory(outside), (names) =>
          names.filter((name) => !name.endsWith(".sh")).sort(),
        );

        for (const args of [
          ["status", "--porcelain"],
          ["diff"],
          ["-c", "diff.renames=false", "diff", "HEAD", "--", "file.txt"],
          ["diff-files", "-p"],
          ["diff-index", "-p", "HEAD"],
          ["diff-index", "--numstat", "HEAD"],
          ["diff-tree", "-p", "--root", "HEAD"],
          ["ls-files", "--others"],
          ["log", "-p", "-1"],
          ["show", "HEAD"],
          ["stash", "list", "-p"],
          ["stash", "show", "-p"],
          ["range-diff", "main...side"],
          ["show", "-s", "HEAD"],
          ["-c", "core.splitIndex=false", "update-index", "--refresh", "--force-write-index", "-q"],
          ["add", "--intent-to-add", "."],
          ["write-tree"],
          ["update-ref", "refs/n9/checkpoints/test", "HEAD"],
          ["restore", "--source=HEAD", "--", "file.txt"],
          ["reset", "--quiet"],
        ]) {
          yield* touch(`changed before ${args.join(" ")}\n`);
          yield* git(args).pipe(Effect.ignore);
          expect(yield* started, args.join(" ")).toEqual([]);
        }

        // Git left to itself starts them, so the empty lists above are not vacuous.
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        yield* touch("three\n");
        yield* spawner.exitCode(ChildProcess.make("git", ["diff"], { cwd }));
        for (const args of [
          ["log", "-p", "-1"],
          ["stash", "list", "-p"],
          ["range-diff", "main...side"],
        ]) {
          yield* fs.remove(path.join(outside, "textconv"), { force: true });
          yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
          expect(yield* started, args.join(" ")).toContain("textconv");
        }
        expect(yield* started).toEqual(["driver", "fsmonitor", "textconv"]);
        for (const name of yield* started) yield* fs.remove(path.join(outside, name));

        // The same hooks do run for a Git action, unlike the commands above.
        yield* touch("two\n");
        yield* git(["commit", "-am", "second"]);
        yield* git(["checkout", "-b", "other"]);
        expect(yield* started).toEqual([
          "post-checkout",
          "post-index-change",
          "reference-transaction",
        ]);
      }).pipe(Effect.scoped, provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "refuses a repository's own content filters until the owner trusts the folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "n9-vcs-filter-ran-" });
        const ownConfig = path.join(outside, "gitconfig");
        yield* fs.writeFileString(ownConfig, "[user]\n\tname = Test\n\temail = t@example.com\n");
        const env = { GIT_CONFIG_GLOBAL: ownConfig };
        const git = (cwd: string, args: ReadonlyArray<string>) =>
          run({ operation: "test.filters", command: "git", args, cwd, env });
        const ran = path.join(outside, "ran");
        const program = path.join(outside, "filter.sh");
        yield* fs.writeFileString(program, `#!/bin/sh\necho x >> '${ran}'\nexec cat\n`);
        yield* fs.chmod(program, 0o755);

        const makeRepository = Effect.fnUntraced(function* (cwd: string) {
          yield* fs.makeDirectory(cwd, { recursive: true });
          yield* git(cwd, ["init", "-b", "main"]);
          yield* fs.writeFileString(path.join(cwd, ".gitattributes"), "*.txt filter=own\n");
          yield* fs.writeFileString(path.join(cwd, "a.txt"), "one\n");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["commit", "-m", "first"]);
          yield* fs.writeFileString(path.join(cwd, "a.txt"), "two\n");
        });
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "n9-vcs-filter-" }),
        );
        const append = (file: string, text: string) =>
          fs.writeFileString(file, text, { flag: "a" });
        const filter = `[filter "own"]\n\tclean = ${program}\n`;
        const places: Record<
          string,
          (cwd: string) => Effect.Effect<unknown, VcsError | PlatformError.PlatformError>
        > = {
          config: (cwd) => append(path.join(cwd, ".git", "config"), filter),
          include: (cwd) =>
            fs
              .writeFileString(path.join(cwd, ".git", "extra"), filter)
              .pipe(
                Effect.andThen(
                  append(path.join(cwd, ".git", "config"), "[INCLUDE]\n\tpath = extra\n"),
                ),
              ),
          "worktree config": (cwd) =>
            git(cwd, ["config", "extensions.worktreeConfig", "true"]).pipe(
              Effect.provide(layerLive),
              Effect.andThen(fs.writeFileString(path.join(cwd, ".git", "config.worktree"), filter)),
            ),
          // Not in `.gitmodules`, and with a whole `.git` of its own.
          "embedded submodule": (cwd) =>
            Effect.gen(function* () {
              const nested = path.join(cwd, "nested");
              yield* makeRepository(nested);
              yield* git(cwd, ["add", "nested"]);
              yield* append(path.join(nested, ".git", "config"), filter);
            }).pipe(Effect.provide(layerLive)),
        };

        for (const [place, plant] of Object.entries(places)) {
          const cwd = path.join(root, place.replaceAll(" ", "-"));
          yield* makeRepository(cwd);
          yield* plant(cwd);
          const refused = yield* git(cwd, ["status", "--porcelain"]).pipe(Effect.flip);
          expect(refused.message, place).toContain(
            `git config --global --add n9.trustedRepository '${cwd}'`,
          );
          // Commits must not quietly store what the filter would have changed.
          yield* git(cwd, ["add", "-A"]).pipe(Effect.flip);
          expect(yield* fs.exists(ran), place).toBe(false);
          // What needs no file contents still works, so the folder can be browsed.
          yield* git(cwd, ["ls-files", "--others"]);

          yield* git(cwd, ["config", "--global", "--add", "n9.trustedRepository", cwd]);
          yield* git(cwd, ["status", "--porcelain"]);
          yield* git(cwd, ["add", "-A"]);
          expect(yield* fs.exists(ran), place).toBe(true);
          yield* fs.remove(ran);
          yield* git(cwd, ["config", "--global", "--unset-all", "n9.trustedRepository"]);
        }

        // Programs people install per repository keep working unasked.
        const known = path.join(root, "known");
        yield* makeRepository(known);
        yield* append(
          path.join(known, ".git", "config"),
          '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tprocess = git-lfs filter-process\n' +
            '[filter "git-crypt"]\n\tclean = \\"git-crypt\\" clean\n[filter "strip"]\n\tsmudge = cat\n',
        );
        yield* git(known, ["status", "--porcelain"]);
      }).pipe(Effect.scoped, provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect("classifies authentication failures without retaining stderr", () =>
    Effect.gen(function* () {
      const secretStderr = "authentication failed for token super-secret-token";
      const error = yield* run({
        operation: "test.authentication",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", secretStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        operation: "test.authentication",
        command: "node",
        exitCode: 1,
        detail: "Authentication failed.",
        failureKind: "authentication",
        stderrLength: secretStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(secretStderr);
      expect(error.message).not.toContain("super-secret-token");
    }).pipe(provideLive),
  );

  it.effect("classifies API rate limits without retaining provider stderr", () =>
    Effect.gen(function* () {
      const providerStderr =
        "GraphQL: API rate limit already exceeded for user ID 51714798 and token secret-value.";
      const error = yield* run({
        operation: "test.rate-limit",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", providerStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        command: "node",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
        stderrLength: providerStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(providerStderr);
      expect(error.message).not.toContain("secret-value");
    }).pipe(provideLive),
  );

  it.effect("retains spawn causes without exposing process arguments in the error message", () =>
    Effect.gen(function* () {
      const secretArgument = "--token=super-secret-token";
      const error = yield* run({
        operation: "test.spawn",
        command: "definitely-not-a-n9code-executable",
        args: [secretArgument],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessSpawnError);
      expect(error).toMatchObject({
        operation: "test.spawn",
        command: "definitely-not-a-n9code-executable",
        argumentCount: 1,
      });
      expect(error).toHaveProperty("cause");
      expect(error.message).not.toContain(secretArgument);
    }).pipe(provideLive),
  );

  it.effect("streams all stdout bytes beyond the buffered output cap", () =>
    Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      const result = yield* run({
        operation: "test.stream-output",
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(131072) + '\\0S final\\0')"],
        cwd: process.cwd(),
        maxOutputBytes: 8,
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });

      expect(result.stdout).toBe("xxxxxxxx");
      expect(result.stdoutTruncated).toBe(true);
      expect(Buffer.concat(chunks).toString()).toBe("x".repeat(131072) + "\0S final\0");
    }).pipe(provideLive),
  );
});
