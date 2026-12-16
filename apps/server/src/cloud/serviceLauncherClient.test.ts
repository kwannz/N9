// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "../processRunner.ts";
import { SERVICE_LOG_MAX_BYTES } from "../serviceLauncher.ts";
import { BOOT_SERVICE_PLIST_FILE } from "./bootService.ts";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_UNIT_ENV,
  type ServiceLauncherChildMessage,
  type ServiceLauncherParentMessage,
} from "./serviceProtocol.ts";
import {
  generatedWindowsShimTarget,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPosixLauncherTarget,
  WINDOWS_FORWARDING_SHIM,
} from "./pinnedRuntime.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";

class FakeLauncherProcess {
  readonly connected: boolean;
  readonly env: Record<string, string | undefined>;
  readonly sent: ServiceLauncherChildMessage[] = [];
  readonly #listeners = new Map<string, Set<(...args: ReadonlyArray<unknown>) => void>>();

  constructor(context: unknown, connected = true) {
    this.connected = connected;
    this.env = { [SERVICE_LAUNCHER_CONTEXT_ENV]: JSON.stringify(context) };
  }

  send = (message: ServiceLauncherChildMessage, callback?: (error: Error | null) => void) => {
    this.sent.push(message);
    callback?.(null);
    return true;
  };

  on = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    const listeners = this.#listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.#listeners.set(event, listeners);
  };

  off = (event: "message" | "disconnect", listener: (...args: ReadonlyArray<unknown>) => void) => {
    this.#listeners.get(event)?.delete(listener);
  };

  emit(message: ServiceLauncherParentMessage) {
    for (const listener of this.#listeners.get("message") ?? []) listener(message);
  }
}

const makeClient = (host: FakeLauncherProcess, currentVersion: string) =>
  ServiceLauncherClient.make({ currentVersion }).pipe(
    Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
    Effect.provideService(HostProcess.Environment, host.env),
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );

// regression: #34502 a remote update never replaces the launcher, so an installed one stays protocol 3
it.effect.each([
  { protocol: 3, launcherHome: "service spelling" },
  { protocol: 3, launcherHome: "symlink to the service home" },
])(
  "waits for a protocol-$protocol launcher to commit, then moves owned launchers using a $launcherHome",
  ({ protocol, launcherHome }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t4-trial-" });
      const baseDir = path.join(root, ".t4");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t4");
      const installed = path.join(root, ".local/bin/t4");
      const recordedLauncher = path.join(root, "custom/bin/t4");
      for (const version of ["1.0.0", "1.1.0"]) {
        const file = exe(version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, `#!/bin/sh\necho '${version}'\n`, { mode: 0o755 });
      }
      yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
      yield* fs.symlink(exe("1.0.0"), installed);
      yield* fs.makeDirectory(path.dirname(recordedLauncher), { recursive: true });
      const alias = path.join(root, "t4-home");
      yield* fs.symlink(baseDir, alias);
      const launcherTarget =
        launcherHome === "service spelling"
          ? exe("1.0.0")
          : path.join(alias, "runtime/versions/1.0.0/t4");
      yield* fs.writeFileString(recordedLauncher, posixLauncherScript(launcherTarget), {
        mode: 0o755,
      });
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${recordedLauncher}\n`);

      const pending = {
        id: "update-1",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: "/tmp/state.sqlite",
        status: "pending" as const,
      };
      const host = new FakeLauncherProcess({ protocol, childVersion: "1.1.0", update: pending });
      host.env["HOME"] = root;
      // The launcher reloads the user manager after commit, so oomd's watch must already be mirrored.
      const bin = path.join(root, "bin");
      const calls = path.join(root, "systemctl-calls");
      yield* fs.makeDirectory(bin);
      yield* fs.writeFileString(
        path.join(bin, "systemctl"),
        [
          "#!/bin/sh",
          `echo "$*" >>'${calls}'`,
          'case "$*" in',
          "  *ControlGroup*) echo /user.slice/user-1000.slice/user@1000.service ;;",
          "  *ManagedOOMMemoryPressureLimit*) echo 0 ;;",
          "  *ManagedOOMMemoryPressure\\ *) echo kill ;;",
          "esac",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
      host.env["PATH"] = `${bin}:/usr/bin:/bin`;
      const sentPrepared = yield* Deferred.make<void>();
      const send = host.send;
      host.send = (message, callback) => {
        Deferred.doneUnsafe(sentPrepared, Effect.void);
        return send(message, callback);
      };
      const client = yield* makeClient(host, "1.1.0").pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      const prepared = yield* Effect.forkChild(client.prepareTrial({ baseDir }), {
        startImmediately: true,
      });
      yield* Deferred.await(sentPrepared);
      // Nothing runs systemctl after "prepared", so the log is what ran before it.
      expect(yield* fs.readFileString(calls)).toContain(
        "--user set-property --runtime -- -.slice ManagedOOMMemoryPressure=kill",
      );
      expect(host.sent).toEqual([{ type: "prepared", updateId: "update-1" }]);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));

      const committed = {
        id: pending.id,
        fromVersion: pending.fromVersion,
        targetVersion: pending.targetVersion,
        status: "committed" as const,
      };
      host.emit({ type: "committed", updateId: committed.id });
      expect(yield* Fiber.join(prepared)).toEqual(committed);
      assert.equal(yield* fs.readFileString(installed), posixLauncherScript(exe("1.1.0")));
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const version = yield* spawner.string(ChildProcess.make(recordedLauncher, ["--version"]));
      expect(version.trim()).toBe("1.1.0");

      // A later start replays the stored outcome; user pins made since then stay put.
      yield* fs.remove(installed);
      yield* fs.symlink(exe("1.0.0"), installed);
      const restarted = new FakeLauncherProcess({
        protocol,
        childVersion: "1.1.0",
        update: committed,
      });
      restarted.env["HOME"] = root;
      const restartedClient = yield* makeClient(restarted, "1.1.0");
      expect(yield* restartedClient.prepareTrial({ baseDir })).toEqual(committed);
      assert.equal(yield* fs.readLink(installed), exe("1.0.0"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("returns the launcher-generated ID only after update acceptance", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({
      type: "update-accepted",
      updateId: "launcher-id",
    });
    expect(yield* Fiber.join(requested)).toBe("launcher-id");
  }),
);

it.effect("preserves a launcher rejection as a distinct error", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const client = yield* makeClient(host, "1.0.0");
    const requested = yield* Effect.forkChild(
      client.requestUpdate({ targetVersion: "1.1.0", dbPath: "/tmp/state.sqlite" }),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;
    host.emit({ type: "update-rejected", reason: "requires local update" });
    expect(yield* Fiber.join(requested).pipe(Effect.flip)).toMatchObject({
      _tag: "ServiceLauncherRejectedError",
      targetVersion: "1.1.0",
      reason: "requires local update",
    });
  }),
);

it.effect("stops the server when the launcher asks over IPC", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "1.0.0",
    });
    const stopped = yield* Effect.forkChild(
      ServiceLauncherClient.awaitServiceLauncherStop({ currentVersion: "1.0.0" }).pipe(
        Effect.provideService(ServiceLauncherClient.ServiceLauncherHostProcess, host),
        Effect.provideService(HostProcess.Environment, host.env),
      ),
      { startImmediately: true },
    );
    host.emit({ type: "stop" });
    yield* Fiber.join(stopped);
  }),
);

it.effect("ignores launcher context inherited without an IPC channel", () =>
  Effect.gen(function* () {
    const host = new FakeLauncherProcess(
      { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "1.0.0" },
      false,
    );
    const client = yield* makeClient(host, "1.1.0");
    const error = yield* client
      .requestUpdate({ targetVersion: "1.2.0", dbPath: "/tmp/state.sqlite" })
      .pipe(Effect.flip);
    expect(error).toMatchObject({ _tag: "ServiceLauncherClientError", operation: "unmanaged" });
    expect(host.sent).toEqual([]);
  }),
);

it.layer(NodeServices.layer)("self-update launchers", (it) => {
  it.effect(
    "updates custom install and PATH launchers, including versions older than fromVersion",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t4-update-" });
        const baseDir = path.join(root, ".t4");
        const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t4");
        const installed = path.join(root, "custom/bin/t4");
        const onPath = path.join(root, "bin/t4");
        for (const file of [exe("1.0.0"), exe("1.5.0"), exe("2.0.0")]) {
          yield* fs.makeDirectory(path.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "");
        }
        yield* fs.makeDirectory(path.dirname(installed), { recursive: true });
        yield* fs.writeFileString(installed, posixLauncherScript(exe("1.5.0")), { mode: 0o755 });
        yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
        yield* fs.symlink(exe("1.0.0"), onPath);

        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {
            HOME: root,
            T4CODE_INSTALL_BIN_DIR: path.dirname(installed),
            PATH: path.dirname(onPath),
          }),
        );

        // Each becomes an `n9` script with `t4` linking to it, the legacy symlink included.
        for (const launcher of [installed, onPath]) {
          assert.equal(
            yield* fs.readFileString(path.join(path.dirname(launcher), "n9")),
            posixLauncherScript(exe("2.0.0")),
          );
          assert.equal(yield* fs.readLink(launcher), "n9");
        }
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("moves a recorded Windows shim when the service home is a junction", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const home = path.join(root, "home");
      const alias = path.join(root, "alias");
      const exe = (dir: string, version: string) =>
        path.join(dir, "runtime", "versions", version, "t4.exe");
      for (const version of ["1.0.0", "2.0.0"]) {
        const file = exe(home, version);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* Effect.promise(() => NodeFSP.symlink(home, alias, "junction"));
      const shim = path.join(root, "t4.cmd");
      yield* fs.writeFileString(path.join(home, "runtime", "launchers"), `${shim}\r\n`);
      for (const baseDir of [home, alias]) {
        yield* fs.writeFileString(shim, `@echo off\r\n"${exe(home, "1.0.0")}" %*`);
        yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
        );
        // `n9.cmd` becomes the launcher and the recorded `t4.cmd` calls it.
        const target = generatedWindowsShimTarget(
          yield* fs.readFileString(path.join(root, "n9.cmd")),
        );
        assert.isDefined(target);
        assert.equal(path.basename(path.dirname(target)), "2.0.0");
        assert.equal(yield* fs.readFileString(shim), WINDOWS_FORWARDING_SHIM);
      }
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  // regression: #45698 an update from the app left the Windows t4.cmd shim on the old runtime
  it.effect("moves the Windows t4.cmd shim the installer wrote to the new runtime", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t4-update-" });
      const baseDir = path.join(root, ".t4");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t4.exe");
      const shim = path.join(root, ".local/bin/t4.cmd");
      for (const file of [exe("1.0.0"), exe("2.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, `@echo off\r\n"${exe("1.0.0")}" %*`);
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${shim}\n`);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          USERPROFILE: root,
          T4CODE_INSTALL_BIN_DIR: path.dirname(shim),
          PATH: path.dirname(shim),
        }),
      );

      assert.equal(
        yield* fs.readFileString(path.join(path.dirname(shim), "n9.cmd")),
        `@echo off\r\n"${exe("2.0.0")}" %*`,
      );
      assert.equal(yield* fs.readFileString(shim), WINDOWS_FORWARDING_SHIM);
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );

  // Only `t4` was recorded before the migration; after it, only the `n9` launcher names a version.
  const unrelatedProcesses = ProcessRunner.ProcessRunner.of({
    run: () =>
      Effect.succeed({
        stdout: "p1\nftxt\nn/usr/bin/true\nC:\\Windows\\explorer.exe\n",
        stderr: "",
        code: ChildProcessSpawner.ExitCode(0),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      }),
  });
  const installVersion = (versionsDir: string, version: string, executable: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = path.join(versionsDir, version);
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(path.join(directory, executable), "");
      yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
      yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
    });

  it.effect("keeps and moves n9.cmd over two self-updates when only t4.cmd was recorded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const baseDir = path.join(root, "home");
      const versionsDir = path.join(baseDir, "runtime", "versions");
      const exe = (version: string) => path.join(versionsDir, version, "t4.exe");
      // A custom bin dir the service cannot see, with the alias releases before the migration wrote.
      const t4 = path.join(root, "custom bin", "t4.cmd");
      const n9 = path.join(root, "custom bin", "n9.cmd");
      for (const version of ["1.0.0", "2.0.0"])
        yield* installVersion(versionsDir, version, "t4.exe");
      yield* fs.makeDirectory(path.dirname(t4), { recursive: true });
      yield* fs.writeFileString(t4, `@echo off\r\n"${exe("1.0.0")}" %*`);
      yield* fs.writeFileString(n9, '@echo off\r\n"%~dp0t4.cmd" %*');
      yield* fs.writeFileString(path.join(baseDir, "runtime", "launchers"), `${t4}\r\n`);
      const update = (targetVersion: string) =>
        ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion }).pipe(
          Effect.provideService(HostProcess.Environment, {}),
        );
      const n9Target = Effect.map(fs.readFileString(n9), generatedWindowsShimTarget);

      yield* update("2.0.0");
      assert.equal(yield* n9Target, exe("2.0.0"));
      assert.equal(yield* fs.readFileString(t4), WINDOWS_FORWARDING_SHIM);

      const removed = yield* prunePinnedRuntimes({ baseDir, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedProcesses),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );
      assert.deepStrictEqual(removed, ["1.0.0"]);

      yield* installVersion(versionsDir, "3.0.0", "t4.exe");
      yield* update("3.0.0");
      assert.equal(yield* n9Target, exe("3.0.0"));
      assert.equal(yield* fs.readFileString(t4), WINDOWS_FORWARDING_SHIM);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect("moves n9 again on a second self-update when only t4 was recorded", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t4-update-" }));
      const baseDir = path.join(root, ".t4");
      const exe = (version: string) => path.join(baseDir, "runtime/versions", version, "t4");
      const t4 = path.join(root, "custom/bin/t4");
      const n9 = path.join(root, "custom/bin/n9");
      for (const file of [exe("1.0.0"), exe("2.0.0"), exe("3.0.0")]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(t4), { recursive: true });
      yield* fs.writeFileString(t4, posixLauncherScript(exe("1.0.0")), { mode: 0o755 });
      yield* fs.writeFileString(path.join(baseDir, "runtime/launchers"), `${t4}\n`);
      const update = (targetVersion: string) =>
        ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion }).pipe(
          Effect.provideService(HostProcess.Environment, { HOME: root, PATH: "/usr/bin" }),
        );

      yield* update("2.0.0");
      assert.equal(yield* readPosixLauncherTarget(n9), exe("2.0.0"));
      assert.equal(yield* fs.readLink(t4), "n9");
      yield* update("3.0.0");
      assert.equal(yield* readPosixLauncherTarget(n9), exe("3.0.0"));
      assert.equal(yield* fs.readLink(t4), "n9");
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves unowned install files and PATH symlinks untouched after self-update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t4-update-" });
      const baseDir = path.join(root, ".t4");
      const installed = path.join(root, ".local/bin/t4");
      const onPath = path.join(root, "bin/t4");
      const foreign = path.join(root, "other-home/runtime/versions/1.0.0/t4");
      const target = path.join(baseDir, "runtime/versions/2.0.0/t4");
      for (const file of [installed, foreign, target]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "user-owned file");
      }
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.symlink(foreign, onPath);

      yield* ServiceLauncherClient.repointLaunchers({ baseDir, targetVersion: "2.0.0" }).pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: root,
          PATH: path.dirname(onPath),
        }),
      );

      assert.equal(yield* fs.readFileString(installed), "user-owned file");
      assert.equal(yield* fs.readLink(onPath), foreign);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );
});

// regression: #37705 a protocol-3 launcher predates the 10 MiB cap on the log launchd appends to
it.layer(NodeServices.layer)("legacy launcher log", (it) => {
  it.effect("caps the log a launchd unit appends to, and only for a server the unit started", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t4-legacy-log-" });
      const log = path.join(root, "logs/boot-service.log");
      const plist = path.join(root, "Library/LaunchAgents", BOOT_SERVICE_PLIST_FILE);
      yield* fs.makeDirectory(path.dirname(log), { recursive: true });
      yield* fs.makeDirectory(path.dirname(plist), { recursive: true });
      yield* fs.writeFileString(
        plist,
        `<plist><dict>\n<key>StandardOutPath</key>\n<string>${log}</string>\n</dict></plist>\n`,
      );
      const oversized = "x".repeat(SERVICE_LOG_MAX_BYTES + 1);
      yield* fs.writeFileString(log, oversized);
      const cap = (environment: Record<string, string>) =>
        ServiceLauncherClient.capLegacyLauncherLog().pipe(
          Effect.provideService(HostProcess.Environment, environment),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(ProcessRunner.layer),
        );

      yield* cap({});
      assert.equal((yield* fs.stat(log)).size, BigInt(oversized.length));

      yield* cap({ [SERVICE_UNIT_ENV]: BOOT_SERVICE_PLIST_FILE });
      assert.equal((yield* fs.stat(log)).size, 0n);
      assert.equal(yield* fs.readFileString(`${log}.1`), oversized);
    }),
  );
});
