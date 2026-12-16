import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const environmentFor = (
  path: Path.Path,
  input: { home: string; baseDir: string; platform?: NodeJS.Platform; isPackaged?: boolean },
) =>
  DesktopEnvironment.DesktopEnvironment.of({
    path,
    platform: input.platform ?? "linux",
    isPackaged: input.isPackaged ?? true,
    homeDirectory: input.home,
    baseDir: input.baseDir,
    stateDir: path.join(input.baseDir, "userdata"),
    desktopSettingsPath: path.join(input.baseDir, "userdata", "desktop-settings.json"),
    serverRoot: "/opt/T4/resources/app.asar",
    appImagePath: Option.none(),
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const commandIn = (
  input: {
    home: string;
    baseDir?: string;
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = input.baseDir ?? path.join(input.home, ".t4");
    yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
    const make = DesktopCliCommand.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environmentFor(path, { ...input, baseDir }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? { PATH: "", SHELL: "/bin/zsh" }),
    );
    return yield* spawner
      ? make.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      : make;
  });

/** `inherited` stands in for the app's own environment, which `extendEnv` passes on. */
const fakePowerShell = (initial: string, inherited: Record<string, string> = {}) => {
  const registry = {
    path: initial,
    failReads: false,
    failAfterWrite: false,
    failWrites: false,
    writes: 0,
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { options } = command as unknown as {
        readonly options: { readonly env?: Record<string, string>; readonly extendEnv?: boolean };
      };
      const env = { ...(options.extendEnv ? inherited : {}), ...options.env };
      let exitCode = 0;
      let stdout = "";
      if (env.T4_SET === "1" && registry.failWrites) {
        exitCode = 1;
        registry.failReads = true;
      } else if (env.T4_SET === "1") {
        registry.path = env.T4_PATH ?? "";
        registry.writes += 1;
        if (registry.failAfterWrite) exitCode = 1;
      } else if (registry.failReads) {
        exitCode = 1;
      } else {
        stdout = Buffer.from(registry.path, "utf8").toString("base64");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { registry, spawner };
};

it.layer(NodeServices.layer)("DesktopCliCommand", (it) => {
  it.effect("links n9 and t4 onto PATH and removes only those links", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const link = path.join(home, ".local", "bin", "n9");
      const legacyLink = path.join(home, ".local", "bin", "t4");
      const launcher = path.join(home, ".t4", "bin", "n9");
      const legacyLauncher = path.join(home, ".t4", "bin", "t4");

      expect(yield* command.state).toEqual({
        supported: true,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      });
      yield* command.installOnFirstLaunch;
      expect((yield* command.state).installedPath).toBe(link);
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(link);
      expect(installed.launcherPath).toBe(launcher);
      expect(installed.pathSetup).toEqual({ file: "~/.zshrc", added: false });
      expect(yield* fs.readLink(link)).toBe(launcher);
      expect(yield* fs.readLink(legacyLink)).toBe(launcher);
      // Links made by older builds lead to the launcher's old name, which forwards to it.
      expect(yield* fs.readLink(legacyLauncher)).toBe("n9");
      expect((yield* command.install).installedPath).toBe(link);

      // Add to PATH appends one line, once, and keeps a final line with no newline intact.
      const zshrc = path.join(home, ".zshrc");
      yield* fs.writeFileString(zshrc, "# mine");
      // A folder already on PATH needs nothing.
      env.PATH = path.join(home, ".local", "bin");
      yield* command.addToPath;
      expect(yield* fs.readFileString(zshrc)).toBe("# mine");
      env.PATH = "";
      yield* Effect.all([command.addToPath, command.addToPath], { concurrency: "unbounded" });
      expect((yield* command.addToPath).pathSetup).toEqual({ file: "~/.zshrc", added: true });
      expect(yield* fs.readFileString(zshrc)).toBe(
        '# mine\n# Added by N9\nexport PATH="$PATH:$HOME/.local/bin"\n',
      );

      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.exists(legacyLink)).toBe(false);
      expect(yield* fs.exists(launcher)).toBe(true);
      // Removed stays removed: first launch never installs again.
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(link)).toBe(false);

      // Also when first launch was put off (no shell PATH yet) and the user removed it meanwhile.
      const laterHome = yield* fs.makeTempDirectoryScoped();
      const later = yield* commandIn({ home: laterHome, env });
      yield* later.install;
      yield* later.uninstall;
      yield* later.installOnFirstLaunch;
      expect(yield* fs.exists(path.join(laterHome, ".local", "bin", "n9"))).toBe(false);

      // An app that ran before left its settings or launcher. Its user may have removed the command
      // or chosen another, so first launch leaves it to Settings, where Install still works.
      for (const left of ["userdata/desktop-settings.json", "bin/t4"]) {
        const upgradedHome = yield* fs.makeTempDirectoryScoped();
        const leftFile = path.join(upgradedHome, ".t4", left);
        yield* fs.makeDirectory(path.dirname(leftFile), { recursive: true });
        yield* fs.writeFileString(leftFile, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`);
        const upgraded = yield* commandIn({ home: upgradedHome, env });
        yield* upgraded.installOnFirstLaunch;
        const upgradedLink = path.join(upgradedHome, ".local", "bin", "n9");
        expect(yield* fs.exists(upgradedLink)).toBe(false);
        expect((yield* upgraded.install).installedPath).toBe(upgradedLink);
      }

      // An install by a build from before `n9`: its `t4` launcher and a `t4` link to it. The next
      // launch makes `n9` the launcher and links both names to it.
      const migratedHome = yield* fs.makeTempDirectoryScoped();
      const oldLauncher = path.join(migratedHome, ".t4", "bin", "t4");
      const oldLink = path.join(migratedHome, ".local", "bin", "t4");
      const newLauncher = path.join(migratedHome, ".t4", "bin", "n9");
      const newLink = path.join(migratedHome, ".local", "bin", "n9");
      const writeOldBuild = Effect.gen(function* () {
        yield* fs.remove(oldLauncher, { force: true });
        yield* fs.writeFileString(oldLauncher, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`);
        yield* fs.remove(oldLink, { force: true });
        yield* fs.symlink(oldLauncher, oldLink);
      });
      yield* fs.makeDirectory(path.dirname(oldLauncher), { recursive: true });
      yield* fs.makeDirectory(path.dirname(oldLink), { recursive: true });
      yield* fs.makeDirectory(path.join(migratedHome, ".t4", "userdata"), { recursive: true });
      yield* fs.writeFileString(
        path.join(migratedHome, ".t4", "userdata", "cli-command-first-launch"),
        "",
      );
      yield* writeOldBuild;
      const migrated = yield* commandIn({ home: migratedHome, env });
      expect((yield* migrated.state).installedPath).toBe(oldLink);
      const expectMigrated = Effect.gen(function* () {
        expect(yield* fs.readLink(newLink)).toBe(newLauncher);
        expect(yield* fs.readLink(oldLink)).toBe(newLauncher);
        expect(yield* fs.readLink(oldLauncher)).toBe("n9");
        expect(yield* fs.readFileString(newLauncher)).toContain(DesktopCliShim.MARKER);
        expect((yield* migrated.state).installedPath).toBe(newLink);
      });
      yield* migrated.installOnFirstLaunch;
      yield* expectMigrated;
      // An older build run again rewrites its `t4` launcher and link; `n9` keeps working, and
      // the next launch of this build puts both back.
      yield* writeOldBuild;
      expect(yield* fs.readLink(newLink)).toBe(newLauncher);
      yield* migrated.installOnFirstLaunch;
      yield* expectMigrated;
      yield* migrated.uninstall;
      expect(yield* fs.exists(newLink)).toBe(false);
      expect(yield* fs.readLink(oldLink).pipe(Effect.isSuccess)).toBe(false);
    }),
  );

  it.effect("never replaces or removes an n9 or t4 it did not create", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const theirs = path.join(home, ".local", "bin", "n9");
      const theirT4 = path.join(home, ".local", "bin", "t4");
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.writeFileString(theirs, "their n9\n");
      yield* fs.writeFileString(theirT4, "npm's t4\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "n9"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("Another n9 command is already in");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("their n9\n");
      expect(yield* fs.readFileString(theirT4)).toBe("npm's t4\n");
      expect(yield* fs.readLink(path.join(home, "bin", "n9"))).toBe(path.join(home, "gone"));

      // Someone else's t4 alone is left alone, and n9 is installed beside it.
      yield* fs.remove(theirs);
      expect((yield* command.install).installedPath).toBe(theirs);
      expect(yield* fs.readFileString(theirT4)).toBe("npm's t4\n");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirT4)).toBe("npm's t4\n");

      // A fresh install beside someone else's n9 (even off PATH or a dangling link) adds no second
      // n9 in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "n9");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "their n9\n");
        yield* (yield* commandIn({ home: besideHome })).installOnFirstLaunch;
        expect(yield* fs.exists(path.join(besideHome, "bin", "n9"))).toBe(false);
      }

      const launcher = path.join(home, ".t4", "bin", "n9");
      yield* fs.writeFileString(launcher, "their n9\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("Could not set up");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("their n9\n");
    }),
  );

  it.effect("never takes over another N9 home's link on launch", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const appA = yield* commandIn({ home, baseDir: path.join(home, ".a"), env });
      const appB = yield* commandIn({ home, baseDir: path.join(home, ".b"), env });
      const n9 = path.join(home, ".local", "bin", "n9");
      const t4 = path.join(home, ".local", "bin", "t4");
      // Both apps installed, app B last, so it owns both links; then n9 is pointed back at app A.
      yield* appA.install;
      yield* appB.install;
      expect(yield* fs.readLink(t4)).toBe(path.join(home, ".b", "bin", "n9"));
      yield* fs.remove(n9);
      yield* fs.symlink(path.join(home, ".a", "bin", "n9"), n9);
      // App A ran before, so its launches only migrate links.
      yield* fs.writeFileString(path.join(home, ".a", "userdata", "cli-command-first-launch"), "");

      yield* appA.installOnFirstLaunch;
      expect(yield* fs.readLink(t4)).toBe(path.join(home, ".b", "bin", "n9"));
      // A link into app B's home alone is not app A's to move either.
      yield* fs.remove(n9);
      yield* appA.installOnFirstLaunch;
      expect(yield* fs.exists(n9)).toBe(false);
      expect(yield* fs.readLink(t4)).toBe(path.join(home, ".b", "bin", "n9"));
      // An explicit Install in app A may take it over.
      yield* appA.install;
      expect(yield* fs.readLink(t4)).toBe(path.join(home, ".a", "bin", "n9"));
    }),
  );

  it.effect("keeps links from before n9 when the n9 launcher cannot be set up", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const oldLauncher = path.join(home, ".t4", "bin", "t4");
      const oldLink = path.join(home, ".local", "bin", "t4");
      const newLauncher = path.join(home, ".t4", "bin", "n9");
      yield* fs.makeDirectory(path.dirname(oldLauncher), { recursive: true });
      yield* fs.makeDirectory(path.dirname(oldLink), { recursive: true });
      yield* fs.writeFileString(oldLauncher, `#!/bin/sh\n# ${DesktopCliShim.MARKER}\n`);
      yield* fs.symlink(oldLauncher, oldLink);
      // Something else is at the new launcher's path, so the app never writes it.
      yield* fs.writeFileString(newLauncher, "#!/bin/sh\necho theirs\n");
      const command = yield* commandIn({ home, env });
      yield* fs.writeFileString(path.join(home, ".t4", "userdata", "cli-command-first-launch"), "");

      yield* command.installOnFirstLaunch;
      expect(yield* fs.readLink(oldLink)).toBe(oldLauncher);
      expect(yield* fs.exists(path.join(home, ".local", "bin", "n9"))).toBe(false);
      expect(yield* fs.readFileString(newLauncher)).toBe("#!/bin/sh\necho theirs\n");
    }),
  );

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const userPath = "C:\\Users\\Me\\npm;%USERPROFILE%\\tools";
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      registry.failReads = true;
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("left unchanged");
      expect(registry).toMatchObject({ path: userPath, writes: 0 });

      registry.failReads = false;
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(yield* Path.Path, { home, baseDir: `${home}/.t4`, platform: "win32" }),
      ).replace(/[\\/]n9\.cmd$/, "");
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      // t4.cmd beside it calls n9.cmd, for scripts from before the rename.
      const legacyShim = yield* fs.readFileString(`${launcherDir}/t4.cmd`);
      expect(legacyShim).toContain('"%~dp0n9.cmd" %*');
      expect(legacyShim).toContain(DesktopCliShim.MARKER);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: `${home}\\T4;Home`, platform: "win32" },
        split.spawner,
      );
      expect((yield* Effect.flip(semicolon.install)).message).toContain('has a ";"');
      expect(split.registry).toMatchObject({ path: userPath, writes: 0 });

      // An inherited T4_SET=1 never turns a read into a write of the whole PATH.
      const inherited = fakePowerShell(userPath, { T4_SET: "1", T4_PATH: "C:\\other" });
      const reader = yield* commandIn({ home, platform: "win32" }, inherited.spawner);
      yield* reader.install;
      expect(inherited.registry).toMatchObject({ path: `${userPath};${launcherDir}`, writes: 1 });
    }),
  );
});
