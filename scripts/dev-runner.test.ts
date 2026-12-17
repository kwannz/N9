// oxlint-disable effecttsgo/node-builtin-import -- builds real worktree layouts on disk.
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NetService from "@n9tools/shared/Net";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import { createDevRunnerEnv, resolveModePortOffsets, runDevRunnerWithInput } from "./dev-runner.ts";

const emptyConfigLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }));
const netServiceLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(false),
  reserveLoopbackPort: () => Effect.succeed(49_152),
  findAvailablePort: (port) => Effect.succeed(port),
});

function mockProcess(exit: number | PlatformError.PlatformError) {
  const exitCode =
    typeof exit === "number"
      ? Effect.succeed(ChildProcessSpawner.ExitCode(exit))
      : Effect.fail(exit);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

// The runner locks its home on disk, so tests never point it at a shared path.
const devServerHome = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9code-dev-runner-"));
afterAll(() => NodeFS.rmSync(devServerHome, { recursive: true, force: true }));

const devServerInput = {
  mode: "dev:server",
  n9Home: devServerHome,
  browser: undefined,
  autoBootstrapProjectFromCwd: undefined,
  logWebSocketEvents: undefined,
  host: undefined,
  port: 13_773,
  devUrl: undefined,
  dryRun: false,
  share: false,
  built: false,
  runArgs: ["--inspect", "secret-token-value"],
} as const;

it.layer(NodeServices.layer)("dev-runner", (it) => {
  describe("createDevRunnerEnv", () => {
    it.effect.each(["dev", "dev:web", "dev:desktop"] as const)(
      "pins Vite to the host of the URL it announces in %s mode",
      (mode) =>
        Effect.gen(function* () {
          // An inherited value, like one from .env, must not move Vite's bind.
          const env = yield* createDevRunnerEnv({
            mode,
            baseEnv: { N9CODE_DEV_WEB_HOST: "::1" },
            serverOffset: 0,
            webOffset: 0,
            n9Home: undefined,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          });
          assert.equal(env.N9CODE_DEV_WEB_HOST, "127.0.0.1");
          assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        }),
    );

    it.effect("turns product analytics off unless the developer opts in", () =>
      Effect.gen(function* () {
        const input = {
          mode: "dev",
          serverOffset: 0,
          webOffset: 0,
          n9Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        } as const;
        const byDefault = yield* createDevRunnerEnv({ ...input, baseEnv: {} });
        const optedIn = yield* createDevRunnerEnv({
          ...input,
          baseEnv: { N9CODE_TELEMETRY_ENABLED: "true" },
        });

        assert.equal(byDefault.N9CODE_TELEMETRY_ENABLED, "false");
        assert.equal(optedIn.N9CODE_TELEMETRY_ENABLED, "true");
      }),
    );

    it.effect.each(["dev"] as const)("leaves the client backend URLs unset in %s mode", (mode) =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode,
          baseEnv: {
            VITE_HTTP_URL: "http://localhost:1234",
            VITE_WS_URL: "ws://localhost:1234",
          },
          serverOffset: 0,
          webOffset: 0,
          n9Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.VITE_HTTP_URL, undefined);
        assert.equal(env.VITE_WS_URL, undefined);
        assert.equal(env.N9CODE_PORT, "13773");
        // Vite binds 127.0.0.1; a `localhost` pairing link could open another account's ::1.
        assert.equal(env.VITE_DEV_SERVER_URL, "http://127.0.0.1:5733");
        // Vite binds this even when a HOST from .env would point it elsewhere.
        assert.equal(env.N9CODE_DEV_WEB_HOST, "127.0.0.1");
        assert.equal(env.N9CODE_SINGLE_ORIGIN_DEV, "1");
      }),
    );

    it.effect("drops an inherited N9CODE_HOST and N9CODE_LAN from a parent N9 server", () =>
      Effect.gen(function* () {
        const env = yield* createDevRunnerEnv({
          mode: "dev",
          baseEnv: { N9CODE_PORT: "3773", N9CODE_HOST: "0.0.0.0", N9CODE_LAN: "true" },
          serverOffset: 0,
          webOffset: 0,
          n9Home: undefined,
          browser: undefined,
          autoBootstrapProjectFromCwd: undefined,
          logWebSocketEvents: undefined,
          host: undefined,
          port: undefined,
          devUrl: undefined,
        });

        assert.equal(env.N9CODE_PORT, "13773");
        assert.equal(env.N9CODE_HOST, undefined);
        assert.equal(env.N9CODE_LAN, undefined);
      }),
    );
  });

  describe("resolveModePortOffsets", () => {
    it.effect("uses a shared fallback offset for dev mode", () =>
      Effect.gen(function* () {
        const taken = new Set([13773, 5733]);
        const offsets = yield* resolveModePortOffsets({
          mode: "dev",
          startOffset: 0,
          hasExplicitServerPort: false,
          hasExplicitDevUrl: false,
          checkPortAvailability: (port) => Effect.succeed(!taken.has(port)),
        });

        assert.deepStrictEqual(offsets, { serverOffset: 1, webOffset: 1 });
      }),
    );
  });

  describe("runDevRunnerWithInput", () => {
    it.effect("expands a home-relative N9 home the way the server does", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homeFor = (n9Home: string) =>
          createDevRunnerEnv({
            mode: "dev",
            baseEnv: {},
            serverOffset: 0,
            webOffset: 0,
            n9Home,
            browser: undefined,
            autoBootstrapProjectFromCwd: undefined,
            logWebSocketEvents: undefined,
            host: undefined,
            port: undefined,
            devUrl: undefined,
          }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, "/home/dev"),
            Effect.map((env) => env.N9CODE_HOME),
          );

        assert.equal(yield* homeFor("~/n9-dev"), path.join("/home/dev", "n9-dev"));
        assert.equal(yield* homeFor("~"), "/home/dev");
        assert.equal(yield* homeFor("~\\n9-dev"), path.join("/home/dev", "n9-dev"));
        assert.equal(yield* homeFor("  ~/n9-dev  "), path.join("/home/dev", "n9-dev"));
        assert.equal(yield* homeFor("~someone/n9-dev"), path.resolve("~someone/n9-dev"));
        assert.equal(yield* homeFor("relative/n9-dev"), path.resolve("relative/n9-dev"));
        assert.equal(yield* homeFor("/tmp/n9-dev"), path.resolve("/tmp/n9-dev"));
        // An explicit ~/.n9 would put state in the live userdata; leaving it implicit selects ~/.n9/dev.
        assert.equal(yield* homeFor("~/.n9"), undefined);
        assert.equal(yield* homeFor("/home/dev/.n9/"), undefined);
      }),
    );

    // A shared origin means a remote browser, where unbundled dev's
    // per-module waterfall pays a tailnet round trip per import level. The
    // runner defaults bundled dev on for the spawned stack, but only
    // defaults: an explicit N9CODE_BUNDLED_DEV (even "0") must pass through.
    describe("--share spawn wiring", () => {
      const shareSpawned = (input: {
        readonly ambientBundledDev?: string | undefined;
        readonly built?: boolean;
        readonly host?: string;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          let vpArgs: ReadonlyArray<string> = [];
          const tailscaleCalls: Array<ReadonlyArray<string>> = [];
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              const spawned = command as unknown as {
                readonly command: string;
                readonly args: ReadonlyArray<string>;
                readonly options?: { readonly env?: Record<string, string | undefined> };
              };
              if (spawned.command === "vp") {
                captured = spawned.options?.env;
                vpArgs = spawned.args;
                return Effect.succeed(mockProcess(0));
              }
              tailscaleCalls.push(spawned.args);
              return Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(2),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(0),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  unref: Effect.succeed(Effect.void),
                  stdin: Sink.drain,
                  stdout: spawned.args.includes("status")
                    ? Stream.make(
                        new TextEncoder().encode(
                          JSON.stringify({ Self: { DNSName: "host.example.ts.net." } }),
                        ),
                      )
                    : Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                }),
              );
            }),
          );

          yield* runDevRunnerWithInput({
            ...devServerInput,
            mode: "dev",
            port: undefined,
            share: true,
            built: input.built ?? false,
            host: input.host,
          }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientBundledDev === undefined
                ? {}
                : { N9CODE_BUNDLED_DEV: input.ambientBundledDev },
            ),
          );

          return { env: captured, vpArgs, tailscaleCalls };
        });

      it.effect("--built --host :: targets the IPv6 loopback a v6-only wildcard answers on", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "::" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://[::1]:${env?.N9CODE_PORT}`);
        }),
      );

      // The server binds 127.0.0.1 for `localhost`; the name could reach another account's ::1.
      it.effect("--built --host localhost targets the backend's numeric loopback", () =>
        Effect.gen(function* () {
          const { env, tailscaleCalls } = yield* shareSpawned({ built: true, host: "localhost" });
          const serve = tailscaleCalls.find((args) => args.includes("--bg"));
          assert.equal(serve?.at(-1), `http://127.0.0.1:${env?.N9CODE_PORT}`);
        }),
      );
    });

    describe("n9 home precedence", () => {
      const makeWorktree = Effect.acquireRelease(
        Effect.sync(() => {
          const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-devrunner-"));
          NodeFS.writeFileSync(
            NodePath.join(root, ".git"),
            "gitdir: /elsewhere/.git/worktrees/x\n",
          );
          return root;
        }),
        (root) => Effect.sync(() => NodeFS.rmSync(root, { recursive: true, force: true })),
      );

      const spawnedHome = (input: {
        readonly n9Home: string | undefined;
        readonly cwd: string;
        readonly ambientHome: string | undefined;
      }) =>
        Effect.gen(function* () {
          let captured: Record<string, string | undefined> | undefined;
          const spawnerLayer = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              captured = (
                command as {
                  readonly options?: { readonly env?: Record<string, string | undefined> };
                }
              ).options?.env;
              return Effect.succeed(mockProcess(0));
            }),
          );

          yield* runDevRunnerWithInput({ ...devServerInput, n9Home: input.n9Home }).pipe(
            Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.WorkingDirectory, input.cwd),
            // No ~/.n9 here, so these runs never seed from this machine's install.
            Effect.provideService(HostProcess.HomeDirectory, NodePath.join(input.cwd, "home")),
            Effect.provideService(
              HostProcess.Environment,
              input.ambientHome === undefined ? {} : { N9CODE_HOME: input.ambientHome },
            ),
          );

          return captured?.N9CODE_HOME;
        });

      it.effect("prefers the worktree .n9 over an ambient N9CODE_HOME", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = yield* spawnedHome({
            n9Home: undefined,
            cwd: root,
            ambientHome: path.join(root, "ambient-home"),
          });
          assert.equal(home, path.join(path.resolve(root), ".n9"));
        }).pipe(Effect.scoped),
      );

      it.effect("seeds a worktree database from ~/.n9 only when it has none", () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeWorktree;
          const home = path.join(root, "home");
          NodeFS.mkdirSync(path.join(home, ".n9", "userdata"), { recursive: true });
          NodeFS.writeFileSync(path.join(home, ".n9", "userdata", "statev2.sqlite"), "");

          const spawnedArgs = (seed: boolean | undefined) =>
            Effect.gen(function* () {
              const spawned: Array<ReadonlyArray<string>> = [];
              const spawnerLayer = Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  spawned.push(
                    (command as unknown as { readonly args: ReadonlyArray<string> }).args,
                  );
                  return Effect.succeed(mockProcess(0));
                }),
              );
              yield* runDevRunnerWithInput({ ...devServerInput, n9Home: undefined, seed }).pipe(
                Effect.provide(Layer.mergeAll(emptyConfigLayer, netServiceLayer, spawnerLayer)),
                Effect.provideService(HostProcess.Platform, "linux"),
                Effect.provideService(HostProcess.WorkingDirectory, root),
                Effect.provideService(HostProcess.HomeDirectory, home),
                Effect.provideService(HostProcess.Environment, {}),
                // Each run is its own runner process, which releases the state directory lock.
                Effect.scoped,
              );
              return spawned.filter((args) =>
                args.some((arg) => arg.endsWith("migrate-dev-db.ts")),
              );
            });

          assert.deepStrictEqual(yield* spawnedArgs(false), []);
          const [seedArgs] = yield* spawnedArgs(undefined);
          assert.includeMembers([...(seedArgs ?? [])], ["--base-dir", path.join(root, ".n9")]);

          // Either database means the worktree already has data.
          for (const name of ["state.sqlite", "statev2.sqlite"]) {
            const file = path.join(root, ".n9", "userdata", name);
            NodeFS.mkdirSync(path.dirname(file), { recursive: true });
            NodeFS.writeFileSync(file, "");
            assert.deepStrictEqual(yield* spawnedArgs(undefined), []);
            NodeFS.rmSync(file);
          }
        }).pipe(Effect.scoped),
      );
    });
  });
});
