import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import { posixLauncherScript, WINDOWS_FORWARDING_SHIM } from "../cloud/pinnedRuntime.ts";
import { installCli, offerCliInstall } from "./install.ts";

const VERSION = packageJson.version;

/** A standalone runtime in a temp N9 home, started by the npm launcher from an npx cache. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t4-install-" });
  const runtimeDir = path.join(root, ".t4/runtime");
  const executable = path.join(runtimeDir, "versions", VERSION, "t4");
  yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
  yield* fs.writeFileString(executable, "");
  const npmPackage = path.join(root, ".npm/_npx/abc/node_modules/t4");
  yield* fs.makeDirectory(path.join(npmPackage, "bin"), { recursive: true });
  yield* fs.writeFileString(
    path.join(npmPackage, "package.json"),
    JSON.stringify({ name: "t4", version: VERSION }),
  );
  const binDir = path.join(root, "bin");
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>, env: NodeJS.ProcessEnv = {}) =>
    effect.pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.provideService(HostProcess.ExecutablePath, executable),
      Effect.provideService(HostProcess.Environment, {
        PATH: "/usr/bin",
        SHELL: "/bin/zsh",
        T4CODE_INSTALL_BIN_DIR: binDir,
        T4CODE_NPM_LAUNCHER_PATH: path.join(npmPackage, "bin/t4.mjs"),
        ...env,
      }),
    );
  return { root, npmPackage, runtimeDir, executable, link: path.join(binDir, "t4"), provide };
});

it.layer(NodeServices.layer)("n9 install", (it) => {
  it.effect("installs the running runtime as n9, records it, and never replaces another's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, runtimeDir, executable, link, provide } = yield* setup;
      const binDir = path.join(root, "bin");
      const n9 = path.join(binDir, "n9");
      const expectMigrated = Effect.gen(function* () {
        assert.equal(yield* fs.readFileString(n9), posixLauncherScript(executable));
        assert.equal(yield* fs.readLink(link), "n9");
      });
      // Only when both names belong to someone else is there nowhere to install.
      const both = (write: (slot: string) => Effect.Effect<void, PlatformError.PlatformError>) =>
        Effect.gen(function* () {
          for (const slot of [link, n9]) {
            yield* fs.remove(slot, { force: true });
            yield* write(slot);
          }
        });

      // An install from before the migration: an older version's `t4` link and its `n9` alias.
      const older = path.join(runtimeDir, "versions/0.0.1/t4");
      yield* fs.makeDirectory(binDir, { recursive: true });
      yield* fs.symlink(older, link);
      yield* fs.symlink("t4", n9);
      const installed = yield* provide(installCli());
      yield* expectMigrated;
      assert.equal(installed.link, n9);
      assert.equal(installed.command, "n9");
      assert.isFalse(installed.onPath);
      assert.include(installed.pathCommand, "$HOME/bin");

      // A link written through a symlinked N9 home is still ours.
      const alias = path.join(root, "alias");
      yield* fs.symlink(path.join(root, ".t4"), alias);
      yield* fs.remove(n9);
      yield* fs.symlink(path.join(alias, "runtime/versions", VERSION, "t4"), n9);
      const onPath = yield* provide(installCli(), { PATH: `/usr/bin:${binDir}/` });
      assert.isTrue(onPath.onPath);
      // Another n9 earlier on PATH still runs first, so `n9` would not run this one.
      const otherBin = path.join(root, "other-bin");
      yield* fs.makeDirectory(otherBin);
      yield* fs.writeFileString(path.join(otherBin, "n9"), "", { mode: 0o755 });
      const installIn = (cwd: string, PATH: string) =>
        provide(installCli().pipe(Effect.provideService(HostProcess.WorkingDirectory, cwd)), {
          PATH,
        });
      const assertShadowed = (result: Effect.Success<ReturnType<typeof installCli>>) => {
        assert.isFalse(result.onPath);
        assert.equal(result.shadowedBy, path.join(otherBin, "n9"));
        assert.isUndefined(result.pathCommand);
      };
      assertShadowed(yield* provide(installCli(), { PATH: `${otherBin}:${binDir}` }));
      // Relative and empty entries resolve against the working directory.
      assertShadowed(yield* installIn(root, `other-bin:${binDir}`));
      assertShadowed(yield* installIn(otherBin, `:${binDir}`));
      // An empty PATH is not the working directory.
      const offPath = yield* installIn(otherBin, "");
      assert.isUndefined(offPath.shadowedBy);
      assert.isDefined(offPath.pathCommand);
      // A symlink to binDir, or a relative entry to it that wins first, is this install.
      yield* fs.remove(alias);
      yield* fs.symlink(binDir, alias);
      for (const pathEnv of [`${alias}:${otherBin}`, `bin:other-bin:${binDir}`]) {
        const installedOnPath = yield* installIn(root, pathEnv);
        assert.isTrue(installedOnPath.onPath);
        assert.isUndefined(installedOnPath.shadowedBy);
      }
      yield* fs.remove(alias);
      yield* fs.remove(path.join(otherBin, "n9"));
      yield* fs.makeDirectory(path.join(otherBin, "n9"));
      const directory = yield* provide(installCli(), { PATH: `${otherBin}:${binDir}` });
      assert.isTrue(directory.onPath);
      assert.isUndefined(directory.shadowedBy);
      const recorded = yield* fs.readFileString(path.join(runtimeDir, "launchers"));
      assert.equal(recorded, `\n${yield* fs.realPath(binDir)}/n9\n`);

      yield* both((slot) => fs.writeFileString(slot, "#!/bin/sh\n"));
      const error = yield* provide(installCli()).pipe(Effect.flip);
      assert.include(error.message, "Another n9 and t4 are already in");
      assert.equal(yield* fs.readFileString(link), "#!/bin/sh\n");
      assert.equal(yield* fs.readFileString(n9), "#!/bin/sh\n");

      // Another program's `n9` is left alone, and `t4` stays the launcher.
      yield* fs.remove(link);
      const theirN9 = yield* provide(installCli());
      assert.equal(theirN9.command, "t4");
      assert.equal(yield* fs.readFileString(link), posixLauncherScript(executable));
      assert.equal(yield* fs.readFileString(n9), "#!/bin/sh\n");
      // Another program's `t4` is left alone too.
      yield* fs.remove(n9);
      yield* fs.writeFileString(link, "#!/bin/sh\n");
      const theirT4 = yield* provide(installCli());
      assert.equal(theirT4.command, "n9");
      assert.equal(yield* fs.readFileString(n9), posixLauncherScript(executable));
      assert.equal(yield* fs.readFileString(link), "#!/bin/sh\n");

      // Only `<version>/t4` is ours, not another program inside a version.
      yield* both((slot) => fs.symlink(path.join(runtimeDir, "versions/0.0.1/node"), slot));
      const sibling = yield* provide(installCli()).pipe(Effect.flip);
      assert.include(sibling.message, "Another n9 and t4 are already in");
      // This home's desktop launchers are replaced, as install.sh does.
      yield* both((slot) => fs.symlink(path.join(root, ".t4/bin/t4"), slot));
      yield* provide(installCli());
      yield* expectMigrated;

      // A script an earlier install wrote is ours too.
      yield* both((slot) => fs.writeFileString(slot, posixLauncherScript(older)));
      yield* provide(installCli());
      yield* expectMigrated;

      // install.sh can have written the script through a symlinked T4CODE_HOME.
      yield* fs.makeDirectory(path.dirname(older));
      yield* fs.writeFileString(older, "", { mode: 0o755 });
      yield* fs.symlink(path.join(root, ".t4"), alias);
      yield* both((slot) =>
        fs.writeFileString(
          slot,
          posixLauncherScript(path.join(alias, "runtime/versions/0.0.1/t4")),
        ),
      );
      yield* provide(installCli());
      yield* expectMigrated;

      // An empty spot is created exclusively: a file that appears first is kept.
      yield* fs.remove(n9);
      const racing = installCli().pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          link: (from, to) =>
            fs
              .writeFileString(to, "#!/bin/sh\necho raced\n")
              .pipe(Effect.andThen(fs.link(from, to))),
        }),
      );
      assert.include((yield* provide(racing).pipe(Effect.flip)).message, "Could not write");
      assert.equal(yield* fs.readFileString(n9), "#!/bin/sh\necho raced\n");
      yield* fs.remove(n9);
      yield* fs.remove(link);

      // Windows writes n9.cmd and a t4.cmd that calls it: only over its own, and only for paths
      // cmd can run.
      const shim = path.join(binDir, "t4.cmd");
      const n9Shim = path.join(binDir, "n9.cmd");
      const windows = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        provide(effect.pipe(Effect.provideService(HostProcess.Platform, "win32")));
      const bothShims = (contents: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(shim, contents);
          yield* fs.writeFileString(n9Shim, contents);
        });
      const desktopShim = '@echo off\r\nrem Written by T4\r\n"C:\\T4\\T4.exe" "x" %*\r\n';
      yield* bothShims(desktopShim);
      const foreignShim = yield* windows(installCli()).pipe(Effect.flip);
      assert.include(foreignShim.message, "Another n9 and t4 are already in");
      assert.equal(yield* fs.readFileString(shim), desktopShim);
      // A user's wrapper that also runs a managed t4.exe is still theirs.
      const wrapper = `@echo off\r\nset FOO=1\r\n"${path.join(runtimeDir, "versions/0.0.1/t4.exe")}" %*`;
      yield* bothShims(wrapper);
      yield* windows(installCli()).pipe(Effect.flip);
      assert.equal(yield* fs.readFileString(shim), wrapper);
      // A dangling symlink is not free; writing through it would land outside the bin folder.
      const elsewhere = path.join(root, "elsewhere.cmd");
      for (const slot of [shim, n9Shim]) {
        yield* fs.remove(slot);
        yield* fs.symlink(elsewhere, slot);
      }
      yield* windows(installCli()).pipe(Effect.flip);
      assert.isFalse(yield* fs.exists(elsewhere));
      yield* fs.remove(n9Shim);
      yield* fs.remove(shim);
      // An install from before the migration: a real t4.cmd and an n9.cmd that calls it.
      yield* fs.writeFileString(
        shim,
        `@echo off\r\n"${path.join(runtimeDir, "versions/0.0.1/t4.exe")}" %*`,
      );
      yield* fs.writeFileString(n9Shim, '@echo off\r\n"%~dp0t4.cmd" %*');
      const windowsInstalled = yield* windows(installCli());
      assert.equal(yield* fs.readFileString(n9Shim), `@echo off\r\n"${executable}" %*`);
      assert.equal(yield* fs.readFileString(shim), WINDOWS_FORWARDING_SHIM);
      // A PowerShell command for this window; the saved PATH is left to the user.
      assert.equal(windowsInstalled.pathCommand, `$env:Path += ';${binDir}'`);
      // A shim written through a junctioned N9 home is still ours.
      const olderExe = path.join(runtimeDir, "versions/0.0.1/t4.exe");
      yield* fs.writeFileString(olderExe, "");
      const junction = path.join(root, "junction");
      yield* fs.symlink(path.join(root, ".t4"), junction);
      yield* fs.writeFileString(
        n9Shim,
        `@echo off\r\n"${path.join(junction, "runtime/versions/0.0.1/t4.exe")}" %*`,
      );
      yield* windows(installCli());
      assert.equal(yield* fs.readFileString(n9Shim), `@echo off\r\n"${executable}" %*`);
      const unrunnable = yield* windows(
        installCli().pipe(
          Effect.provideService(
            HostProcess.ExecutablePath,
            path.join(runtimeDir, "versions/100%/t4"),
          ),
        ),
      ).pipe(Effect.flip);
      assert.include(unrunnable.message, "has % or non-ASCII characters");
    }),
  );

  it.effect(
    "asks npx users without an n9 or t4 command once per minor release and installs on yes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, npmPackage, runtimeDir, executable, link, provide } = yield* setup;
        let asked = 0;
        const offer = (
          answer: boolean | undefined | Effect.Effect<boolean>,
          options: {
            readonly args?: ReadonlyArray<string>;
            readonly env?: NodeJS.ProcessEnv;
            readonly interactive?: boolean;
            readonly foreground?: boolean;
          } = {},
        ) =>
          provide(
            offerCliInstall({
              args: options.args ?? ["connect"],
              interactive: options.interactive ?? true,
              foreground: Effect.succeed(options.foreground ?? true),
              confirm: Effect.andThen(
                Effect.sync(() => (asked += 1)),
                Effect.isEffect(answer) ? answer : Effect.succeed(answer),
              ),
            }),
            options.env,
          );

        // Scripts, CI, sudo, dumb terminals, background jobs, and help never ask.
        yield* offer(false, { interactive: false });
        yield* offer(false, { env: { CI: "true" } });
        yield* offer(false, { env: { SUDO_USER: "theo" } });
        yield* offer(false, { env: { TERM: "dumb" } });
        yield* offer(false, { env: { npm_config_yes: "true" } });
        yield* offer(false, { args: ["--completions", "zsh"] });
        yield* offer(false, { foreground: false });
        yield* offer(false, { args: ["connect", "--help"] });
        yield* offer(false, { args: ["--log-level", "debug", "install"] });
        yield* offer(false, { args: ["status", "--json"] });
        yield* offer(false, { args: ["up", "--yes"] });
        yield* offer(false, { args: ["status", "--json=true"] });
        yield* offer(false, { args: ["auth", "session", "issue", "--token-only"] });
        const globalBin = path.join(root, "global-bin");
        yield* fs.makeDirectory(globalBin);
        yield* fs.writeFileString(path.join(globalBin, "t4"), "");
        yield* fs.chmod(path.join(globalBin, "t4"), 0o755);
        yield* offer(false, { env: { PATH: globalBin } });
        assert.equal(asked, 0);
        assert.isFalse(yield* fs.exists(link));

        // A directory or non-executable file named `t4` on PATH is not an installed t4.
        const dirBin = path.join(root, "dir-bin");
        yield* fs.makeDirectory(path.join(dirBin, "t4"), { recursive: true });
        const nonExecBin = path.join(root, "non-exec-bin");
        yield* fs.makeDirectory(nonExecBin);
        yield* fs.writeFileString(path.join(nonExecBin, "t4"), "");
        assert.isFalse(yield* offer(undefined, { env: { PATH: dirBin } }));
        assert.equal(asked, 1);
        assert.isFalse(yield* offer(undefined, { env: { PATH: nonExecBin } }));
        assert.equal(asked, 2);
        asked = 0;

        // A runner's own .bin on PATH, even found through a bare launcher record, is not an installed t4.
        const npxBin = path.join(npmPackage, "../.bin");
        const pnpmBin = path.join(root, ".cache/pnpm/dlx/abc/node_modules/.bin");
        for (const bin of [npxBin, pnpmBin]) {
          yield* fs.makeDirectory(bin, { recursive: true });
          yield* fs.writeFileString(path.join(bin, "t4"), "");
          yield* fs.chmod(path.join(bin, "t4"), 0o755);
        }
        yield* fs.writeFileString(path.join(runtimeDir, "launchers"), "t4\n");
        assert.isFalse(yield* offer(undefined, { env: { PATH: `${npxBin}:${pnpmBin}` } }));
        assert.equal(asked, 1);
        assert.isFalse(yield* fs.exists(path.join(runtimeDir, "install-prompt-declined")));
        asked = 0;

        // `service install` is not `n9 install`; it still leaves the command unlinked.
        yield* offer(false, { args: ["service", "install"] });
        assert.equal(asked, 1);
        yield* offer(false);
        assert.equal(asked, 1);
        assert.isFalse(yield* fs.exists(link));

        yield* fs.writeFileString(path.join(runtimeDir, "install-prompt-declined"), "0.0\n");
        yield* offer(true);
        assert.equal(asked, 2);
        assert.equal(
          yield* fs.readFileString(path.join(path.dirname(link), "n9")),
          posixLauncherScript(executable),
        );
        assert.equal(yield* fs.readLink(link), "n9");

        yield* fs.remove(path.join(runtimeDir, "install-prompt-declined"));
        yield* offer(true);
        assert.equal(asked, 2);

        // A yes that cannot install, and no answer at all, also wait for the next minor release.
        const declined = path.join(runtimeDir, "install-prompt-declined");
        const n9 = path.join(path.dirname(link), "n9");
        yield* fs.remove(link);
        yield* fs.remove(n9);
        yield* fs.remove(path.join(runtimeDir, "launchers"));
        yield* fs.writeFileString(link, "#!/bin/sh\necho mine\n");
        yield* fs.writeFileString(n9, "#!/bin/sh\necho mine\n");
        asked = 0;
        assert.isTrue(yield* offer(true));
        assert.equal(yield* fs.readFileString(link), "#!/bin/sh\necho mine\n");
        assert.equal(
          (yield* fs.readFileString(declined)).trim(),
          VERSION.split(".").slice(0, 2).join("."),
        );
        yield* offer(true);
        assert.equal(asked, 1);

        yield* fs.remove(declined);
        yield* fs.remove(link);
        yield* fs.remove(n9);
        const waiting = yield* Deferred.make<void>();
        const unanswered = yield* offer(
          Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never),
        ).pipe(Effect.forkChild);
        yield* Deferred.await(waiting);
        yield* TestClock.adjust("30 seconds");
        assert.isTrue(yield* Fiber.join(unanswered));
        assert.isTrue(yield* fs.exists(declined));
        assert.isFalse(yield* fs.exists(link));
      }),
  );
});
