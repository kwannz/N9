// oxlint-disable effecttsgo/node-builtin-import -- npm integrity is a base64 SHA-512.
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderInstallState } from "@n9tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@n9tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@n9tools/shared/HostProcess";
import {
  CommandResolutionCache,
  npmShimExecutable,
  resolveCommandPath,
} from "@n9tools/shared/shell";
import {
  BUNDLED_CLAUDE_ARCHIVE,
  BUNDLED_CLAUDE_MANIFEST,
  BUNDLED_PI_ENTRY,
  BUNDLED_PI_ENTRY_ENV,
  BUNDLED_PI_STANDALONE_ENTRY,
  type VendorCliInstallDriver,
} from "@n9tools/shared/vendorCliInstall";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import * as ManagedCliDirectory from "./ManagedCliDirectory.ts";
import * as NpmCliInstall from "./npmCliInstall.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer);

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

const claudeCli = `#!/bin/sh\nprintf '%s\\n' '2.1.400 (Claude Code)'\n`;

/** A temp HOME and a fake vendor script; the service runs `sh <script>` in place of the vendor's. */
const makeHarness = Effect.fn("VendorCliInstallation.test.makeHarness")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "n9-vendor-install-" });
  const scriptPath = `${home}/install.sh`;
  yield* fs.writeFileString(scriptPath, script.replaceAll("$N9_TEST_HOME", home));
  const service = yield* VendorCliInstallation.make({
    scriptCommand: () => ({ command: "/bin/sh", args: [scriptPath] }),
  }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
  // Only the tools the fixtures use, so a real CLI on this machine never answers the verify.
  const tools = `${home}/tools`;
  yield* fs.makeDirectory(tools);
  for (const tool of ["cat", "chmod", "mkdir", "sleep", "touch"]) {
    const target = (yield* fs.exists(`/bin/${tool}`)) ? `/bin/${tool}` : `/usr/bin/${tool}`;
    yield* fs.symlink(target, `${tools}/${tool}`);
  }
  const env = yield* withVendorCliInstallPath({ HOME: home, PATH: tools }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
  );
  const finished = (driver: VendorCliInstallDriver, operationId: string | null) =>
    service.changes(driver).pipe(
      Stream.filter((state) => state.operationId === operationId && isTerminal(state)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { fs, home, service, env, finished };
});

// Every case runs a POSIX shell script.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("VendorCliInstallation", () => {
  it.live("runs the vendor script and finds the CLI it put in ~/.local/bin", () =>
    Effect.gen(function* () {
      const { home, service, env } = yield* makeHarness(
        `mkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`,
      );
      const phases: Array<ProviderInstallState["phase"]> = [];
      const subscribed = yield* Deferred.make<void>();
      const watching = yield* service.changes("claudeAgent").pipe(
        Stream.tap((state) =>
          Effect.sync(() => phases.push(state.phase)).pipe(
            Effect.andThen(Deferred.succeed(subscribed, undefined)),
          ),
        ),
        Stream.filter((state) => isTerminal(state)),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* service.start({ driver: "claudeAgent", env });
      const done = yield* Fiber.join(watching);
      assert.strictEqual(done.operationId, started.operationId);
      assert.deepInclude(done, {
        driver: ProviderDriverKind.make("claudeAgent"),
        phase: "succeeded",
        source: "local",
        executablePath: `${home}/.local/bin/claude`,
        installedVersion: "2.1.400",
      });
      assert.includeMembers(phases, ["downloading", "verifying", "succeeded"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("never reruns the script while a usable CLI is on PATH", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness(
        `touch "$N9_TEST_HOME/script-ran"\n`,
      );
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, claudeCli, { mode: 0o755 });
      const started = yield* service.start({ driver: "claudeAgent", env });
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
      assert.isFalse(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails with the exit code and none of the script's output", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness(
        `echo "Downloading https://downloads.example/cli?token=hunter2"\necho "Proxy http://alice:hunter3@proxy.example:8080 refused"\necho "Unsupported platform" >&2\nexit 3\n`,
      );
      const started = yield* service.start({ driver: "codex", env });
      const done = yield* finished("codex", started.operationId);
      assert.strictEqual(done.phase, "failed");
      // Every subscriber sees this message, so it names the CLI and the exit code only.
      assert.strictEqual(done.message, "The Codex installer failed (exit code 3).");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "runs Pi's real command with npm and finds the CLI, or names npm when it is missing",
    () =>
      Effect.gen(function* () {
        const { fs, home, env } = yield* makeHarness("");
        const service = yield* VendorCliInstallation.make().pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
        const install = Effect.gen(function* () {
          const started = yield* service.start({ driver: "pi", env });
          return yield* service.changes("pi").pipe(
            Stream.filter(
              (state) => state.operationId === started.operationId && isTerminal(state),
            ),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        });
        const withoutNpm = yield* install;
        assert.strictEqual(withoutNpm.phase, "failed");
        assert.include(withoutNpm.message ?? "", "npm");

        // Like npm, puts the package's bin in `<prefix>/bin`.
        const npm = `#!/bin/sh
while [ "$1" != "--prefix" ]; do shift; done
mkdir -p "$2/bin"
printf '#!/bin/sh\\necho 1.11.0\\n' > "$2/bin/pi"
chmod +x "$2/bin/pi"
`;
        yield* fs.writeFileString(`${home}/tools/npm`, npm, { mode: 0o755 });
        assert.deepInclude(yield* install, {
          phase: "succeeded",
          executablePath: `${home}/.local/bin/pi`,
          installedVersion: "1.11.0",
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the script and the processes it started", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, home, service, env, finished } = yield* makeHarness(
        `sleep 600 &\necho $! > "$N9_TEST_HOME/ready"\nwait\n`,
      );
      // A FIFO, so the test reads the pid once the script wrote it, without polling.
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${home}/ready`]));
      const started = yield* service.start({ driver: "antigravity", env });
      const pid = Number((yield* fs.readFileString(`${home}/ready`)).trim());
      const cancelled = yield* service.cancel("antigravity", started.operationId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.strictEqual((yield* finished("antigravity", started.operationId)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("hands a failed script to the fallback under the same operation", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness("exit 1\n");
      const fallbackState = yield* SubscriptionRef.make<ProviderInstallState>({
        driver: ProviderDriverKind.make("antigravity"),
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      });
      const fallback: VendorCliInstallation.VendorCliFallback = {
        start: SubscriptionRef.updateAndGet(fallbackState, (state) => ({
          ...state,
          operationId: "managed-1",
          phase: "downloading" as const,
        })).pipe(
          Effect.tap(() =>
            SubscriptionRef.update(fallbackState, (state) => ({
              ...state,
              phase: "succeeded" as const,
              source: "managed" as const,
              installedVersion: "1.5.8",
              executablePath: "/managed/agy",
              canRemove: true,
            })).pipe(Effect.forkDetach),
          ),
        ),
        state: SubscriptionRef.get(fallbackState),
        changes: SubscriptionRef.changes(fallbackState),
        cancel: () => Effect.void,
      };
      const started = yield* service.start({
        driver: "antigravity",
        env,
        verify: Effect.fail(
          new VendorCliInstallation.VendorCliInstallationError({
            driver: "antigravity",
            operation: "verify",
            detail: "No compatible CLI.",
          }),
        ),
        fallback,
      });
      const done = yield* finished("antigravity", started.operationId);
      assert.deepInclude(done, {
        phase: "succeeded",
        source: "managed",
        installedVersion: "1.5.8",
        executablePath: "/managed/agy",
        canRemove: true,
      });
      const supersededBy = Effect.fnUntraced(function* (
        operationId: string | null,
        change: (state: ProviderInstallState) => ProviderInstallState,
      ) {
        yield* finished("antigravity", operationId);
        const idle = yield* service.changes("antigravity").pipe(
          Stream.filter((state) => state.phase === "idle"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* SubscriptionRef.update(fallbackState, change);
        yield* Fiber.join(idle);
      });
      // A later managed remove supersedes the result, so Settings stops offering Remove.
      yield* supersededBy(started.operationId, (state) => ({
        ...state,
        operationId: null,
        phase: "idle" as const,
        canRemove: false,
      }));
      // The same holds for a script install next to an older managed runtime, whose remove and
      // update checks leave its operation id unchanged.
      yield* SubscriptionRef.update(fallbackState, (state) => ({
        ...state,
        canRemove: true,
        installedVersion: "1.5.7",
      }));
      const verify = Effect.succeed({ executablePath: "/usr/local/bin/agy", version: "1.6.0" });
      const local = yield* service.start({
        driver: "antigravity",
        env: { ...env, RUN: "local" },
        verify,
        fallback,
      });
      yield* supersededBy(local.operationId, (state) => ({
        ...state,
        canRemove: false,
        installedVersion: null,
      }));
      const checked = yield* service.start({
        driver: "antigravity",
        env: { ...env, RUN: "checked" },
        verify,
        fallback,
      });
      yield* supersededBy(checked.operationId, (state) => ({ ...state, version: "1.6.1" }));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("joins a running install and refuses one with another environment", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, home, service, env, finished } = yield* makeHarness(
        `[ -e "$N9_TEST_HOME/ran" ] && exit 0\ntouch "$N9_TEST_HOME/ran"\necho ready > "$N9_TEST_HOME/ready"\nread _ < "$N9_TEST_HOME/gate"\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`,
      );
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${home}/gate`, `${home}/ready`]));
      const first = yield* service.start({ driver: "claudeAgent", env });
      yield* fs.readFileString(`${home}/ready`);
      const joined = yield* service.start({ driver: "claudeAgent", env });
      assert.strictEqual(joined.operationId, first.operationId);
      // Without the vendor folder on PATH, the CLI the script installs stays out of reach.
      const other = { HOME: home, PATH: `${home}/empty` };
      const refused = yield* Effect.flip(service.start({ driver: "claudeAgent", env: other }));
      assert.strictEqual(
        refused.message,
        "Another Claude Code install is running on this computer. Try again when it finishes.",
      );
      yield* Effect.flip(service.cancel("codex", first.operationId!));
      const firstDone = yield* finished("claudeAgent", first.operationId).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* fs.writeFileString(`${home}/gate`, "go\n");
      assert.strictEqual((yield* Fiber.join(firstDone)).phase, "succeeded");
      // Afterwards it verifies on its own PATH; the first install's success never covers it.
      const later = yield* service.start({ driver: "claudeAgent", env: other });
      assert.strictEqual((yield* finished("claudeAgent", later.operationId)).phase, "failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  /** A registry serving one platform package built from `files`, with its real integrity. */
  const makeRegistry = Effect.fn("VendorCliInstallation.test.makeRegistry")(function* (input: {
    readonly packageName: string;
    readonly alias: boolean;
    readonly files: Readonly<Record<string, string>>;
    readonly tamper?: boolean;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const work = yield* fs.makeTempDirectoryScoped({ prefix: "n9-npm-registry-" });
    for (const [name, content] of Object.entries(input.files)) {
      const file = `${work}/package/${name}`;
      yield* fs.makeDirectory(file.slice(0, file.lastIndexOf("/")), { recursive: true });
      yield* fs.writeFileString(file, content, { mode: 0o755 });
    }
    yield* spawner.exitCode(
      ChildProcess.make("tar", ["-czf", `${work}/package.tgz`, "-C", work, "package"]),
    );
    const archive = yield* fs.readFile(`${work}/package.tgz`);
    const digest = NodeCrypto.createHash("sha512").update(archive).digest("base64");
    const registry = "https://registry.npmjs.org";
    const key = `${input.packageName}-linux-x64`;
    const [name, version] = input.alias ? [input.packageName, "2.0.0-linux-x64"] : [key, "2.0.0"];
    const tarball = `${registry}/${name}/-/cli.tgz`;
    const bodies: Record<string, string | Uint8Array<ArrayBuffer>> = {
      [`${registry}/${input.packageName}/latest`]: JSON.stringify({
        version: "2.0.0",
        optionalDependencies: { [key]: input.alias ? `npm:${name}@${version}` : version },
      }),
      [`${registry}/${name}/${version}`]: JSON.stringify({
        dist: { tarball, integrity: `sha512-${digest}` },
      }),
      [tarball]: new Uint8Array(input.tamper ? [...archive, 0] : archive),
    };
    return HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          bodies[request.url] === undefined
            ? new Response(null, { status: 404 })
            : new Response(bodies[request.url]),
        ),
      ),
    );
  });

  const makeNpmHarness = Effect.fn("VendorCliInstallation.test.makeNpmHarness")(function* (
    http: HttpClient.HttpClient,
    script = "exit 7",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "n9-npm-fallback-" });
    const baseDir = `${home}/n9 home`;
    const host: NodeJS.ProcessEnv = { HOME: home, PATH: "/usr/bin:/bin" };
    yield* ManagedCliDirectory.prepare({ baseDir, resourcesPath: undefined }).pipe(
      Effect.provideService(HostProcess.Environment, host),
    );
    const env = yield* withVendorCliInstallPath(host).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );
    const { install: npmInstall } = yield* NpmCliInstall.make({ baseDir }).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.LinuxLibc, "gnu"),
    );
    const service = yield* VendorCliInstallation.make({
      npmInstall,
      scriptCommand: () => ({ command: "/bin/sh", args: ["-c", script] }),
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
    const install = Effect.fnUntraced(function* (driver: "claudeAgent" | "codex") {
      const started = yield* service.start({ driver, env });
      return yield* service.changes(driver).pipe(
        Stream.filter((state) => state.operationId === started.operationId && isTerminal(state)),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
    });
    return { fs, baseDir, install };
  });

  it.live.each([
    {
      driver: "claudeAgent",
      packageName: "@anthropic-ai/claude-code",
      alias: false,
      binary: "claude",
      file: "claude",
      // `curl | bash` with an unreachable host runs an empty script, which succeeds.
      script: "exit 0",
    },
    {
      driver: "codex",
      packageName: "@openai/codex",
      alias: true,
      binary: "codex",
      file: "vendor/x86_64-unknown-linux-musl/bin/codex",
      script: "exit 7",
    },
  ] as const)(
    "installs $driver from npm when the vendor script leaves no CLI",
    ({ driver, packageName, alias, binary, file, script }) =>
      Effect.gen(function* () {
        const http = yield* makeRegistry({
          packageName,
          alias,
          files: { [file]: "#!/bin/sh\necho 2.0.0\n" },
        });
        const { baseDir, install } = yield* makeNpmHarness(http, script);
        assert.deepInclude(yield* install(driver), {
          phase: "succeeded",
          installedVersion: "2.0.0",
          executablePath: `${baseDir}/tools/bin/${binary}`,
        });
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("installs nothing from npm when the download does not match its integrity", () =>
    Effect.gen(function* () {
      const http = yield* makeRegistry({
        packageName: "@anthropic-ai/claude-code",
        alias: false,
        files: { claude: "#!/bin/sh\necho 2.0.0\n" },
        tamper: true,
      });
      const { fs, baseDir, install } = yield* makeNpmHarness(http);
      const failed = yield* install("claudeAgent");
      assert.strictEqual(failed.phase, "failed");
      // Both reasons show: why the vendor's installer failed and why npm did.
      assert.include(failed.message, "exit code 7");
      assert.include(failed.message, "integrity check");
      assert.isFalse(yield* fs.exists(`${baseDir}/tools/bin/claude`));
      assert.deepEqual(yield* fs.readDirectory(`${baseDir}/tools/npm/claudeAgent`), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "replaces an older Claude Code with the packaged one, never a newer or tampered one",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-bundled-claude-" });
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { installBundled } = yield* NpmCliInstall.make({ baseDir: `${root}/base` }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("the packaged copy needs no network")),
          ),
        );
        const ship = Effect.fnUntraced(function* (version: string, tampered = false) {
          const resources = `${root}/N9 ${version}${tampered ? " tampered" : ""}`;
          yield* fs.makeDirectory(`${resources}/package`, { recursive: true });
          yield* fs.writeFileString(`${resources}/package/claude`, `#!/bin/sh\necho ${version}\n`, {
            mode: 0o755,
          });
          const archive = `${resources}/${BUNDLED_CLAUDE_ARCHIVE}`;
          yield* spawner.exitCode(
            ChildProcess.make("tar", ["-czf", archive, "-C", resources, "package"]),
          );
          const digest = NodeCrypto.createHash("sha512")
            .update(yield* fs.readFile(archive))
            .digest("base64");
          yield* fs.writeFileString(
            `${resources}/${BUNDLED_CLAUDE_MANIFEST}`,
            JSON.stringify({ version, integrity: `sha512-${digest}` }),
          );
          if (tampered) yield* fs.writeFileString(archive, "changed");
          return resources;
        });
        const running = spawner
          .string(ChildProcess.make(`${root}/base/tools/bin/claude`, []))
          .pipe(Effect.map((output) => output.trim()));

        assert.isTrue(yield* installBundled(yield* ship("2.0.9")));
        assert.strictEqual(yield* running, "2.0.9");
        assert.isTrue(yield* installBundled(yield* ship("2.0.10")));
        assert.strictEqual(yield* running, "2.0.10");
        assert.deepEqual(yield* fs.readDirectory(`${root}/base/tools/npm/claudeAgent`), ["2.0.10"]);
        assert.isFalse(yield* installBundled(yield* ship("2.0.9")));
        const refused = yield* Effect.flip(installBundled(yield* ship("2.1.0", true)));
        assert.include(refused.message, "integrity check");
        assert.strictEqual(yield* running, "2.0.10");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live(
    "runs the user's own Pi before the bundled one, which a server without the app drops",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "n9-bundled-pi-" });
        const resourcesPath = `${root}/it's N9`;
        yield* fs.makeDirectory(resourcesPath);
        yield* fs.makeDirectory(`${resourcesPath}/pi.asar`);
        yield* fs.writeFileString(`${resourcesPath}/pi.asar/${BUNDLED_PI_ENTRY}`, "");
        yield* fs.makeDirectory(`${root}/user`);
        const host: NodeJS.ProcessEnv = { HOME: root, PATH: `${root}/user` };
        const prepare = (resources: string | undefined) =>
          ManagedCliDirectory.prepare({ baseDir: `${root}/base`, resourcesPath: resources }).pipe(
            Effect.provideService(HostProcess.Environment, host),
            Effect.provideService(HostProcess.ExecutablePath, "/bin/echo"),
          );
        const resolvePi = Effect.gen(function* () {
          (yield* CommandResolutionCache).clear();
          const env = yield* withVendorCliInstallPath(
            yield* mergeProviderInstanceEnvironment(undefined, host),
          );
          return yield* resolveCommandPath("pi", { env });
        });

        yield* prepare(resourcesPath);
        const bundled = `${root}/base/tools/bin/pi`;
        assert.strictEqual(yield* resolvePi, bundled);
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const output = yield* spawner.string(ChildProcess.make(bundled, ["--mode", "a b"]));
        assert.strictEqual(output.trim(), `${resourcesPath}/pi.asar/n9-pi.mjs --mode a b`);

        // The desktop replaces the server's PATH once the login shell answers.
        host.PATH = `/usr/bin:${root}/user`;
        yield* fs.writeFileString(`${root}/user/pi`, "#!/bin/sh\n", { mode: 0o755 });
        assert.strictEqual(yield* resolvePi, `${root}/user/pi`);

        yield* fs.remove(`${root}/user/pi`);
        // Beside the standalone `n9`, which runs Pi through a subcommand of its own.
        yield* fs.makeDirectory(`${root}/cli/pi`, { recursive: true });
        yield* fs.writeFileString(`${root}/cli/pi/${BUNDLED_PI_STANDALONE_ENTRY}`, "");
        yield* prepare(`${root}/cli`);
        assert.strictEqual(
          (yield* spawner.string(ChildProcess.make(bundled, ["-p"]))).trim(),
          `__bundled-pi ${root}/cli/pi/n9-pi.cjs -p`,
        );

        yield* prepare(undefined);
        assert.isNull(yield* resolvePi);
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});

describe("npm platform packages", () => {
  it("writes a Windows launcher that spawning code replaces with the executable", () => {
    const shim = "C:\\n9\\tools\\bin\\codex.cmd";
    const executable = "C:\\n9\\tools\\npm\\codex\\1.0.0\\codex.exe";
    assert.strictEqual(
      npmShimExecutable(
        shim,
        () => NpmCliInstall.windowsLauncher("..\\npm\\codex\\1.0.0\\codex.exe"),
        (file) => file === executable,
      ),
      executable,
    );
  });

  it("prefers a musl build where there is one", () => {
    const host = { platform: "linux", arch: "x64", musl: true };
    const names = (dependencies: Record<string, string>) =>
      NpmCliInstall.platformPackage("@a/cli", dependencies, host);
    assert.deepEqual(names({ "@a/cli-linux-x64": "1.0.0", "@a/cli-linux-x64-musl": "1.0.0" }), {
      name: "@a/cli-linux-x64-musl",
      version: "1.0.0",
    });
    assert.deepEqual(names({ "@a/cli-linux-x64": "npm:@a/cli@1.0.0-linux-x64" }), {
      name: "@a/cli",
      version: "1.0.0-linux-x64",
    });
    assert.isNull(names({ "@a/cli-darwin-arm64": "1.0.0" }));
    assert.isNull(names({ "@a/cli-linux-x64": "https://example.com/x.tgz" }));
  });
});

describe("Windows bundled Pi launcher", () => {
  const win32Path = Path.make({
    sep: NodePath.win32.sep,
    basename: NodePath.win32.basename,
    dirname: NodePath.win32.dirname,
    extname: NodePath.win32.extname,
    format: NodePath.win32.format,
    fromFileUrl: () => Effect.die("unused"),
    isAbsolute: NodePath.win32.isAbsolute,
    join: NodePath.win32.join,
    normalize: NodePath.win32.normalize,
    parse: NodePath.win32.parse,
    relative: NodePath.win32.relative,
    resolve: NodePath.win32.resolve,
    toFileUrl: () => Effect.die("unused"),
    toNamespacedPath: NodePath.win32.toNamespacedPath,
  });

  // Electron's fs.access finds the files inside an asar but not the archive itself.
  const makeMemoryFs = (existingPaths: Iterable<string>) => {
    const files = new Map<string, string>();
    const existing = new Set<string>(existingPaths);
    let tempIndex = 0;
    const fs = FileSystem.makeNoop({
      exists: (filePath) => Effect.succeed(files.has(filePath) || existing.has(filePath)),
      readFileString: (filePath) =>
        files.has(filePath)
          ? Effect.succeed(files.get(filePath)!)
          : Effect.fail(new Error(`ENOENT: ${filePath}`) as never),
      makeDirectory: () => Effect.void,
      makeTempDirectoryScoped: (options) =>
        Effect.succeed(
          NodePath.win32.join(
            options?.directory ?? "C:\\temp",
            `${options?.prefix ?? "tmp"}${tempIndex++}`,
          ),
        ),
      writeFileString: (filePath, data) =>
        Effect.sync(() => {
          files.set(filePath, data);
        }),
      rename: (from, to) =>
        Effect.sync(() => {
          const data = files.get(from);
          if (data !== undefined) {
            files.delete(from);
            files.set(to, data);
          }
        }),
      remove: (filePath) =>
        Effect.sync(() => {
          files.delete(filePath);
          existing.delete(filePath);
        }),
    });
    return { files, existing, fs };
  };

  const runPrepare = (input: {
    readonly baseDir: string;
    readonly resourcesPath: string | undefined;
    readonly executable: string;
    readonly host: NodeJS.ProcessEnv;
    readonly memory: ReturnType<typeof makeMemoryFs>;
  }) =>
    ManagedCliDirectory.prepare({
      baseDir: input.baseDir,
      resourcesPath: input.resourcesPath,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, input.memory.fs),
      Effect.provideService(Path.Path, win32Path),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.ExecutablePath, input.executable),
      Effect.provideService(HostProcess.Environment, input.host),
    );

  it.effect("writes an ASCII %~dp0 launcher with env fast path for same-drive Chinese paths", () =>
    Effect.gen(function* () {
      const baseDir = "C:\\Users\\张三\\.n9";
      const resourcesPath = "C:\\Users\\张三\\AppData\\Local\\Programs\\N9\\resources";
      const executable = "C:\\Users\\张三\\AppData\\Local\\Programs\\N9\\N9.exe";
      const archive = `${resourcesPath}\\pi.asar`;
      const entry = `${archive}\\${BUNDLED_PI_ENTRY}`;
      const launcher = `${baseDir}\\tools\\bin\\pi.cmd`;
      const host: NodeJS.ProcessEnv = {};
      const memory = makeMemoryFs([entry]);

      yield* runPrepare({ baseDir, resourcesPath, executable, host, memory });

      assert.strictEqual(
        ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV,
        "N9CODE_BUNDLED_PI_EXECUTABLE",
      );
      assert.strictEqual(BUNDLED_PI_ENTRY_ENV, "N9CODE_BUNDLED_PI_ENTRY");
      assert.strictEqual(host[ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV], executable);
      assert.strictEqual(host[BUNDLED_PI_ENTRY_ENV], entry);

      const script = memory.files.get(launcher);
      assert.isDefined(script);
      assert.match(script!, /^[\x20-\x7e\r\n]+$/u);
      assert.notMatch(script!, /\bchcp\b/iu);
      assert.include(
        script!,
        `if not exist "%${ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV}%" goto :fallback`,
      );
      assert.include(script!, `if not exist "%${BUNDLED_PI_ENTRY_ENV}%" goto :fallback`);
      assert.include(
        script!,
        `"%${ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV}%" "%${BUNDLED_PI_ENTRY_ENV}%" %*`,
      );
      assert.include(
        script!,
        '"%~dp0..\\..\\..\\AppData\\Local\\Programs\\N9\\N9.exe" "%~dp0..\\..\\..\\AppData\\Local\\Programs\\N9\\resources\\pi.asar\\n9-pi.mjs" %*',
      );
      assert.include(script!, BUNDLED_PI_ENTRY);
    }),
  );

  it.effect(
    "uses env vars for cross-drive Chinese paths and clears them when pi.asar is absent",
    () =>
      Effect.gen(function* () {
        const baseDir = "C:\\Users\\张三\\.n9";
        const resourcesPath = "D:\\软件\\N9\\resources";
        const executable = "D:\\软件\\N9\\N9.exe";
        const archive = `${resourcesPath}\\pi.asar`;
        const entry = `${archive}\\${BUNDLED_PI_ENTRY}`;
        const launcher = `${baseDir}\\tools\\bin\\pi.cmd`;
        const host: NodeJS.ProcessEnv = {};
        const memory = makeMemoryFs([entry]);

        yield* runPrepare({ baseDir, resourcesPath, executable, host, memory });

        assert.strictEqual(host[ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV], executable);
        assert.strictEqual(host[BUNDLED_PI_ENTRY_ENV], entry);
        const script = memory.files.get(launcher)!;
        const fallbackIndex = script.indexOf("\r\n:fallback\r\n");
        const envRunIndex = script.indexOf(
          `"%${ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV}%" "%${BUNDLED_PI_ENTRY_ENV}%" %*`,
        );
        const saveCpIndex = script.indexOf(
          'for /f "tokens=2 delims=:." %%c in (\'chcp 2^>nul\') do set "n9_cp=%%c"',
        );
        const chcpIndex = script.indexOf("if defined n9_cp chcp 65001 >nul 2>nul");
        const restoreCpIndex = script.indexOf("if defined n9_cp chcp %n9_cp% >nul 2>nul");
        assert.isAbove(envRunIndex, -1);
        assert.isAbove(fallbackIndex, envRunIndex);
        assert.isAbove(saveCpIndex, fallbackIndex);
        assert.isAbove(chcpIndex, saveCpIndex);
        assert.isAbove(restoreCpIndex, chcpIndex);
        assert.include(
          script,
          `if not exist "%${ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV}%" goto :fallback`,
        );
        assert.include(script, `if not exist "%${BUNDLED_PI_ENTRY_ENV}%" goto :fallback`);
        assert.include(script, `"${executable}" "${entry}" %*`);

        memory.existing.delete(entry);
        yield* runPrepare({ baseDir, resourcesPath, executable, host, memory });

        assert.isFalse(ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV in host);
        assert.isFalse(BUNDLED_PI_ENTRY_ENV in host);
        assert.isFalse(memory.files.has(launcher));

        host[ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV] = executable;
        host[BUNDLED_PI_ENTRY_ENV] = entry;
        yield* runPrepare({ baseDir, resourcesPath: undefined, executable, host, memory });
        assert.isFalse(ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV in host);
        assert.isFalse(BUNDLED_PI_ENTRY_ENV in host);
        assert.isFalse(memory.files.has(launcher));
      }),
  );

  it("∀ Windows base/install paths: keeps env fast path headless-safe, avoids unnecessary chcp, and clears on missing archive", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          baseDrive: fc.constantFrom("C", "D"),
          appDrive: fc.constantFrom("C", "D"),
          userDir: fc.constantFrom("张三", "李四 100%", "user!name", "alice", "a&b"),
          appDir: fc.constantFrom("Programs\\N9", "软件\\N9 (x64)", "App 50%\\N9"),
          hasArchive: fc.boolean(),
        }),
        async (sample) => {
          const baseDir = `${sample.baseDrive}:\\Users\\${sample.userDir}\\.n9`;
          const installDir = `${sample.appDrive}:\\Users\\${sample.userDir}\\${sample.appDir}`;
          const resourcesPath = `${installDir}\\resources`;
          const executable = `${installDir}\\N9.exe`;
          const archive = `${resourcesPath}\\pi.asar`;
          const entry = `${archive}\\${BUNDLED_PI_ENTRY}`;
          const launcher = `${baseDir}\\tools\\bin\\pi.cmd`;
          const host: NodeJS.ProcessEnv = {
            [ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV]: "stale-exe",
            [BUNDLED_PI_ENTRY_ENV]: "stale-entry",
          };
          const memory = makeMemoryFs(sample.hasArchive ? [entry] : []);

          // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each sample runs against an in-memory FileSystem and win32 Path.
          await Effect.runPromise(
            runPrepare({
              baseDir,
              resourcesPath: sample.hasArchive ? resourcesPath : undefined,
              executable,
              host,
              memory,
            }),
          );

          if (!sample.hasArchive) {
            assert.isFalse(ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV in host);
            assert.isFalse(BUNDLED_PI_ENTRY_ENV in host);
            assert.isFalse(memory.files.has(launcher));
            return;
          }

          assert.strictEqual(host[ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV], executable);
          assert.strictEqual(host[BUNDLED_PI_ENTRY_ENV], entry);
          const script = memory.files.get(launcher)!;
          assert.include(script, "DisableDelayedExpansion");
          assert.include(script, 'set "ELECTRON_RUN_AS_NODE=1"');
          assert.include(script, BUNDLED_PI_ENTRY);
          assert.include(
            script,
            `if not exist "%${ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV}%" goto :fallback`,
          );
          assert.include(script, `if not exist "%${BUNDLED_PI_ENTRY_ENV}%" goto :fallback`);

          const directory = `${baseDir}\\tools\\bin`;
          const relExe = NodePath.win32.relative(directory, executable);
          const relEntry = NodePath.win32.relative(directory, entry);
          const useRelative =
            relExe.length > 0 &&
            relEntry.length > 0 &&
            !NodePath.win32.isAbsolute(relExe) &&
            !NodePath.win32.isAbsolute(relEntry);
          const fallbackRaw = useRelative ? `${relExe}\n${relEntry}` : `${executable}\n${entry}`;
          const fallbackNeedsUtf8 = /[^\x20-\x7e\r\n]/u.test(fallbackRaw);

          const fallbackIndex = script.indexOf("\r\n:fallback\r\n");
          const envRunIndex = script.indexOf(
            `"%${ManagedCliDirectory.BUNDLED_PI_EXECUTABLE_ENV}%" "%${BUNDLED_PI_ENTRY_ENV}%" %*`,
          );
          assert.isAbove(envRunIndex, -1);
          assert.isAbove(fallbackIndex, envRunIndex);

          if (useRelative) {
            assert.include(script, `"%~dp0${relExe.replaceAll("%", "%%")}"`);
            assert.include(script, `"%~dp0${relEntry.replaceAll("%", "%%")}"`);
          } else {
            assert.include(script, `"${executable.replaceAll("%", "%%")}"`);
            assert.include(script, `"${entry.replaceAll("%", "%%")}"`);
          }

          if (fallbackNeedsUtf8) {
            const saveCpIndex = script.indexOf(
              'for /f "tokens=2 delims=:." %%c in (\'chcp 2^>nul\') do set "n9_cp=%%c"',
            );
            const chcpIndex = script.indexOf("if defined n9_cp chcp 65001 >nul 2>nul");
            const restoreCpIndex = script.indexOf("if defined n9_cp chcp %n9_cp% >nul 2>nul");
            assert.isAbove(saveCpIndex, fallbackIndex);
            assert.isAbove(chcpIndex, saveCpIndex);
            assert.isAbove(restoreCpIndex, chcpIndex);
          } else {
            assert.match(script, /^[\x20-\x7e\r\n]+$/u);
            assert.notMatch(script, /\bchcp\b/iu);
          }
        },
      ),
      { numRuns: 100, seed: 0x91c3_7a12 },
    );
  });
});
