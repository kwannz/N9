// 职责：用假的 socket 对端验证 macOS provider 的请求配对、超时、断线、超长行与启动竞态。
// 边界：进程由假的 ChildProcessSpawner 提供，绝不启动真实助手，也不触发系统权限弹窗。
// 不变量：每个失败场景都要确认旧助手被终止，且下一次调用能用上新的一代。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ComputerUseError } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ProcessRunner from "../../processRunner.ts";
import * as MacosProvider from "./MacosProvider.ts";

interface FakeRequest {
  readonly id: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly token: string;
}

interface FakeHelper {
  readonly directory: string;
  readonly directoryMode: number;
  readonly token: string;
  readonly tokenMode: number;
  readonly requests: Queue.Queue<FakeRequest>;
  readonly write: (text: string) => void;
  readonly reply: (request: FakeRequest, result: unknown) => void;
  readonly disconnect: () => void;
  readonly exit: () => void;
  readonly stopped: Deferred.Deferred<void>;
}

const CAPABILITIES = {
  protocolVersion: 1,
  supports: {
    apps: { list: true, launch: true },
    windows: { list: true },
    actions: { click: true, performAction: true, typeText: true, hotkey: false },
  },
};

const SNAPSHOT = { screenshotStatus: { state: "skipped", reason: "no_screenshot_flag" } };

const handle = (exitCode: Deferred.Deferred<ChildProcessSpawner.ExitCode>, stdout = "") =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Deferred.await(exitCode),
    exitStatus: Effect.map(Deferred.await(exitCode), (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.encodeText(Stream.make(stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const startFakeHelper = Effect.fn("test.startFakeHelper")(function* (
  args: ReadonlyArray<string>,
  helpers: Queue.Queue<FakeHelper>,
  options: { readonly ports: Map<string, number>; readonly protocolVersion: number },
) {
  const socketPath = args[1] ?? "";
  const tokenPath = args[3] ?? "";
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.dirname(socketPath);
  const requests = yield* Queue.unbounded<FakeRequest>();
  const stopped = yield* Deferred.make<void>();
  const exitCode = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  let peer: NodeNet.Socket | undefined;
  const reply = (request: FakeRequest, result: unknown) =>
    peer?.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
  const server = NodeNet.createServer((socket) => {
    peer = socket;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      const lines = `${buffer}${chunk}`.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const request: FakeRequest = JSON.parse(line);
        if (request.method === "handshake") {
          reply(request, { ...CAPABILITIES, protocolVersion: options.protocolVersion });
        } else {
          Queue.offerUnsafe(requests, request);
        }
      }
    });
  });
  yield* Effect.callback<void>((resume) => {
    server.listen(0, "127.0.0.1", () => resume(Effect.void));
  });
  const address = server.address();
  if (typeof address === "object" && address !== null) options.ports.set(socketPath, address.port);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      peer?.destroy();
      server.close();
    }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined))),
  );
  yield* Queue.offer(helpers, {
    directory,
    directoryMode: (yield* fileSystem.stat(directory)).mode & 0o777,
    token: yield* fileSystem.readFileString(tokenPath),
    tokenMode: (yield* fileSystem.stat(tokenPath)).mode & 0o777,
    requests,
    write: (text) => peer?.write(text),
    reply,
    disconnect: () => peer?.destroy(),
    exit: () => Deferred.doneUnsafe(exitCode, Effect.succeed(ChildProcessSpawner.ExitCode(1))),
    stopped,
  });
  return handle(exitCode);
});

const setup = Effect.fn("test.setup")(function* (
  options: {
    readonly listens?: (generation: number) => boolean;
    readonly protocolVersion?: number;
    readonly permissionStatus?: () => object;
  } = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const helpers = yield* Queue.unbounded<FakeHelper>();
  const commands: Array<ReadonlyArray<string>> = [];
  /** The arguments of each setup window that was opened. */
  const windows = yield* Queue.unbounded<ReadonlyArray<string>>();
  // The peer listens on loopback, so these tests also run where unix sockets cannot be bound.
  const ports = new Map<string, number>();
  let generation = 0;
  const spawner = ChildProcessSpawner.make((command) => {
    if (command._tag !== "StandardCommand") return Effect.die("unexpected pipeline");
    const args = command.args.map(String);
    if (args[0] === "--agent") {
      generation += 1;
      return startFakeHelper(args, helpers, {
        ports: (options.listens?.(generation) ?? true) ? ports : new Map(),
        protocolVersion: options.protocolVersion ?? 1,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orDie,
      );
    }
    commands.push([path.basename(command.command), ...args]);
    if (command.command === "/usr/bin/open") Queue.offerUnsafe(windows, args.slice(3));
    const exitCode = Deferred.makeUnsafe<ChildProcessSpawner.ExitCode>();
    Deferred.doneUnsafe(exitCode, Effect.succeed(ChildProcessSpawner.ExitCode(0)));
    return Effect.succeed(handle(exitCode, JSON.stringify(options.permissionStatus?.() ?? {})));
  });

  const appPath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "n9-helper-app-" });
  const executableDirectory = path.join(appPath, "Contents/MacOS");
  yield* fileSystem.makeDirectory(executableDirectory, { recursive: true });
  yield* fileSystem.writeFileString(path.join(executableDirectory, "n9-computer-use-macos"), "");

  const providerScope = yield* Scope.fork(yield* Effect.scope);
  const provider = yield* MacosProvider.make({
    runtimeDirectory: NodeOS.tmpdir(),
    connect: (socketPath) => {
      const port = ports.get(socketPath);
      return port === undefined
        ? NodeNet.createConnection(socketPath)
        : NodeNet.createConnection(port, "127.0.0.1");
    },
  }).pipe(
    Scope.provide(providerScope),
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HostProcess.KernelRelease, "23.0.0"),
    Effect.provideService(HostProcess.Environment, { N9CODE_COMPUTER_USE_HELPER_APP: appPath }),
  );
  return {
    provider,
    helpers,
    commands,
    windows,
    appPath,
    stopServer: Scope.close(providerScope, Exit.void),
  };
});

const expectNextCallToUseANewHelper = Effect.fn("test.expectNewHelper")(function* (
  harness: Effect.Success<ReturnType<typeof setup>>,
) {
  const call = yield* harness.provider.listApps.pipe(Effect.forkScoped);
  const helper = yield* Queue.take(harness.helpers);
  helper.reply(yield* Queue.take(helper.requests), { apps: [] });
  expect(yield* Fiber.join(call)).toEqual({ apps: [] });
});

const exists = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.exists(path));
const readDirectory = (path: string) =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) => fileSystem.readDirectory(path));

const layerTest = Layer.merge(NodeServices.layer, SecureRandom.layerWebCrypto);

// The private directory is checked by its POSIX mode.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("MacosProvider", () => {
  it.effect("starts one private helper on first use and pairs replies with their requests", () =>
    Effect.gen(function* () {
      const { provider, helpers } = yield* setup();
      expect(yield* Queue.size(helpers)).toBe(0);

      const apps = yield* provider.listApps.pipe(Effect.forkScoped);
      const windows = yield* provider.listWindows({ app: "Notes" }).pipe(Effect.forkScoped);
      const helper = yield* Queue.take(helpers);
      const requests = [yield* Queue.take(helper.requests), yield* Queue.take(helper.requests)];

      expect(helper.directoryMode).toBe(0o700);
      expect(helper.tokenMode).toBe(0o600);
      expect(requests.map((request) => request.token)).toEqual([helper.token, helper.token]);
      expect(yield* readDirectory(helper.directory)).toEqual([]);
      for (const request of requests.toReversed()) helper.reply(request, request.method);
      expect(yield* Fiber.join(apps)).toBe("listApps");
      expect(yield* Fiber.join(windows)).toBe("listWindows");
      expect(yield* Queue.size(helpers)).toBe(0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails a request the helper never answers and replaces the wedged helper", () =>
    Effect.gen(function* () {
      const harness = yield* setup();
      const call = yield* harness.provider.listApps.pipe(Effect.flip, Effect.forkScoped);
      const helper = yield* Queue.take(harness.helpers);
      yield* Queue.take(helper.requests);

      yield* TestClock.adjust("60 seconds");
      expect(yield* Fiber.join(call)).toMatchObject({ code: "action_timeout" });
      yield* Deferred.await(helper.stopped);
      yield* expectNextCallToUseANewHelper(harness);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each<{ readonly failure: string; readonly breakHelper: (helper: FakeHelper) => void }>([
    { failure: "exits", breakHelper: (helper) => helper.exit() },
    { failure: "drops the connection", breakHelper: (helper) => helper.disconnect() },
    {
      failure: "sends an oversized line",
      breakHelper: (helper) => helper.write("x".repeat(33 * 1024 * 1024)),
    },
    { failure: "sends an unreadable line", breakHelper: (helper) => helper.write("not json\n") },
  ])("fails every open request when the helper $failure, then recovers", ({ breakHelper }) =>
    Effect.gen(function* () {
      const harness = yield* setup();
      const calls = yield* Effect.all(
        [
          Effect.flip(harness.provider.listApps),
          Effect.flip(harness.provider.snapshot({ app: "Notes" })),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      const helper = yield* Queue.take(harness.helpers);
      yield* Queue.take(helper.requests);
      yield* Queue.take(helper.requests);

      breakHelper(helper);
      expect((yield* Fiber.join(calls)).map((error) => error.code)).toEqual([
        "accessibility_error",
        "accessibility_error",
      ]);
      yield* Deferred.await(helper.stopped);
      yield* expectNextCallToUseANewHelper(harness);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops a helper whose startup was abandoned and starts a new one", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ listens: (generation) => generation > 1 });
      const abandoned = yield* harness.provider.listApps.pipe(Effect.forkScoped);
      const helper = yield* Queue.take(harness.helpers);

      yield* Fiber.interrupt(abandoned);
      yield* Deferred.await(helper.stopped);
      expect(yield* exists(helper.directory)).toBe(false);
      yield* expectNextCallToUseANewHelper(harness);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("checks an action again once it has its turn, and sends nothing if that fails", () =>
    Effect.gen(function* () {
      const { provider, helpers } = yield* setup();
      const read = yield* Effect.forkChild(provider.snapshot({ app: "Notes" }));
      const helper = yield* Queue.take(helpers);
      const slowRead = yield* Queue.take(helper.requests);
      let allowed = true;
      const beforeSend = Effect.suspend(() =>
        allowed
          ? Effect.void
          : Effect.fail(new ComputerUseError({ code: "permission_denied", reason: "Turned off." })),
      );
      const click = provider.action("click", { app: "Notes", elementIndex: 1 }, beforeSend);
      const queued = yield* Effect.forkChild(Effect.flip(click), { startImmediately: true });
      allowed = false;
      helper.reply(slowRead, SNAPSHOT);
      yield* Fiber.join(read);
      expect((yield* Fiber.join(queued)).message).toBe("Turned off.");
      const apps = yield* Effect.forkChild(provider.listApps);
      const next = yield* Queue.take(helper.requests);
      expect(next.method).toBe("listApps");
      helper.reply(next, { apps: [] });
      yield* Fiber.join(apps);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops an action its caller gave up behind a slow read, but finishes a sent one", () =>
    Effect.gen(function* () {
      const { provider, helpers } = yield* setup();
      const click = provider.action("click", { app: "Notes", elementIndex: 1 });
      const read = yield* Effect.forkChild(provider.snapshot({ app: "Notes" }));
      const helper = yield* Queue.take(helpers);
      const slowRead = yield* Queue.take(helper.requests);
      yield* Fiber.interrupt(read);

      const queued = yield* Effect.forkChild(
        provider.action("typeText", { app: "Notes", text: "hi" }),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(queued);
      const sent = yield* Effect.forkChild(click, { startImmediately: true });
      expect(yield* Queue.size(helper.requests)).toBe(0);
      helper.reply(slowRead, SNAPSHOT);
      const clicking = yield* Queue.take(helper.requests);
      expect(clicking.method).toBe("click");

      yield* Fiber.interrupt(sent);
      const apps = yield* Effect.forkChild(provider.listApps, { startImmediately: true });
      expect(yield* Queue.size(helper.requests)).toBe(0);
      expect(Deferred.isDoneUnsafe(helper.stopped)).toBe(false);
      helper.reply(clicking, SNAPSHOT);
      helper.reply(yield* Queue.take(helper.requests), { apps: [] });
      expect(yield* Fiber.join(apps)).toEqual({ apps: [] });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports a helper that exits before it opens its socket", () =>
    Effect.gen(function* () {
      const harness = yield* setup({ listens: (generation) => generation > 1 });
      const call = yield* harness.provider.listApps.pipe(Effect.flip, Effect.forkScoped);
      (yield* Queue.take(harness.helpers)).exit();
      expect(yield* Fiber.join(call)).toMatchObject({ code: "accessibility_error" });
      yield* expectNextCallToUseANewHelper(harness);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops the helper and fails open requests when the server stops", () =>
    Effect.gen(function* () {
      const { provider, helpers, stopServer } = yield* setup();
      const call = yield* provider.listApps.pipe(Effect.flip, Effect.forkScoped);
      const helper = yield* Queue.take(helpers);
      yield* Queue.take(helper.requests);

      yield* stopServer;
      expect(Deferred.isDoneUnsafe(helper.stopped)).toBe(true);
      expect(yield* exists(helper.directory)).toBe(false);
      expect(yield* Fiber.join(call)).toMatchObject({ code: "accessibility_error" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a helper that speaks another protocol version", () =>
    Effect.gen(function* () {
      const { provider, helpers } = yield* setup({
        protocolVersion: 2,
        permissionStatus: () => ({ accessibility: "granted", screenshots: "granted" }),
      });
      expect(yield* Effect.flip(provider.listApps)).toMatchObject({
        code: "provider_incompatible",
      });
      yield* Deferred.await((yield* Queue.take(helpers)).stopped);
      // Both grants are there, yet the status must not read as ready.
      expect(yield* Effect.flip(provider.permissions)).toMatchObject({
        code: "provider_incompatible",
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not send an action the helper does not support", () =>
    Effect.gen(function* () {
      const { provider, helpers } = yield* setup();
      expect(
        yield* Effect.flip(provider.action("hotkey", { app: "Notes", key: "cmd+a" })),
      ).toMatchObject({ code: "unsupported_capability" });
      expect(yield* Queue.size((yield* Queue.take(helpers)).requests)).toBe(0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("opens the setup window for a missing permission, but not behind the lock screen", () =>
    Effect.gen(function* () {
      const missing = yield* setup({
        permissionStatus: () => ({ accessibility: "granted", screenshots: "not-granted" }),
      });
      expect(yield* missing.provider.permissions).toEqual({
        permissions: [
          { id: "accessibility", granted: true },
          { id: "screenshots", granted: false },
        ],
      });
      expect(
        yield* missing.provider.openPermissions("accessibility", { skipGranted: true }),
      ).toMatchObject({ launchedHelper: false });
      expect(yield* missing.provider.openPermissions("screenshots")).toMatchObject({
        launchedHelper: true,
        nextStep: "Grant Screen Recording to N9 Computer Use.",
      });
      expect(missing.commands.map(([command]) => command)).toEqual([
        "n9-computer-use-macos",
        "pkill",
        "open",
      ]);
      expect(missing.commands.at(-1)).toEqual([
        "open",
        "-n",
        missing.appPath,
        "--args",
        "--permission",
        "screenshots",
      ]);

      let isLocked = true;
      const locked = yield* setup({
        permissionStatus: () => ({
          accessibility: "not-granted",
          screenshots: "not-granted",
          sessionLocked: isLocked,
        }),
      });
      expect(yield* Effect.flip(locked.provider.openPermissions(undefined))).toMatchObject({
        code: "screen_locked",
      });
      expect(locked.commands).toEqual([["n9-computer-use-macos", "--permission-status"]]);

      // The next try must see the unlocked screen, not the answer from before.
      isLocked = false;
      const retry = yield* Effect.forkChild(locked.provider.openPermissions(undefined));
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(retry)).toMatchObject({ launchedHelper: true });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("opens one setup window per 5 seconds, newest request last, none after a reset", () =>
    Effect.gen(function* () {
      const { provider, windows } = yield* setup({
        permissionStatus: () => ({ accessibility: "not-granted", screenshots: "not-granted" }),
      });
      expect(yield* provider.openPermissions("screenshots")).not.toHaveProperty("launchQueued");
      expect(yield* Queue.take(windows)).toEqual(["--permission", "screenshots"]);
      expect(yield* provider.openPermissions(undefined)).toMatchObject({ launchQueued: true });
      expect(yield* provider.openPermissions("accessibility", { locale: "zh-Hans" })).toMatchObject(
        { launchQueued: true, launchedHelper: true, openedSettings: false },
      );
      expect(yield* Queue.size(windows)).toBe(0);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Queue.take(windows)).toEqual([
        "--permission",
        "accessibility",
        "--locale",
        "zh-Hans",
      ]);

      // A reset cancels a queued window, and a request still waiting for a status read.
      expect(yield* provider.openPermissions(undefined)).toMatchObject({ launchQueued: true });
      yield* provider.resetPermissions;
      const waiting = yield* Effect.forkChild(
        Effect.flip(provider.openPermissions("screenshots")),
        { startImmediately: true },
      );
      yield* provider.resetPermissions;
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(waiting)).message).toContain("reset");
      const afterReset = yield* Effect.forkChild(provider.openPermissions("accessibility"));
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(afterReset);
      expect(yield* Queue.takeAll(windows)).toEqual([["--permission", "accessibility"]]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("shows a new grant on the next read and replaces the helper that was refused it", () =>
    Effect.gen(function* () {
      let screenshots = "not-granted";
      const harness = yield* setup({
        permissionStatus: () => ({ accessibility: "granted", screenshots }),
      });
      const { provider, helpers } = harness;
      yield* provider.permissions;
      const call = yield* Effect.forkScoped(provider.listApps);
      const helper = yield* Queue.take(helpers);
      const request = yield* Queue.take(helper.requests);

      screenshots = "granted";
      const read = yield* Effect.forkChild(provider.permissions);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(read)).permissions.every(({ granted }) => granted)).toBe(true);

      // The request that was already running still gets its answer.
      expect(Deferred.isDoneUnsafe(helper.stopped)).toBe(false);
      helper.reply(request, { apps: [] });
      yield* Fiber.join(call);
      yield* Deferred.await(helper.stopped);
      yield* expectNextCallToUseANewHelper(harness);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stops a helper that goes unused for 2 minutes, but not while a request runs", () =>
    Effect.gen(function* () {
      const harness = yield* setup();
      const first = yield* Effect.forkScoped(harness.provider.listApps);
      const helper = yield* Queue.take(harness.helpers);
      helper.reply(yield* Queue.take(helper.requests), { apps: [] });
      yield* Fiber.join(first);

      yield* TestClock.adjust("90 seconds");
      const second = yield* Effect.forkScoped(harness.provider.listApps);
      const request = yield* Queue.take(helper.requests);
      yield* TestClock.adjust("50 seconds");
      expect(Deferred.isDoneUnsafe(helper.stopped)).toBe(false);
      helper.reply(request, { apps: [] });
      yield* Fiber.join(second);

      yield* TestClock.adjust("2 minutes");
      yield* Deferred.await(helper.stopped);
      yield* expectNextCallToUseANewHelper(harness);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads permissions afresh after clearing both grants", () =>
    Effect.gen(function* () {
      const { provider, commands } = yield* setup({
        permissionStatus: () => ({ accessibility: "granted", screenshots: "granted" }),
      });
      yield* provider.permissions;
      yield* provider.resetPermissions;
      const afterReset = yield* Effect.forkChild(provider.permissions);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(afterReset);
      const bundleId = "com.n9tools.n9.computer-use";
      expect(commands.filter(([command]) => command !== "pkill")).toEqual([
        ["n9-computer-use-macos", "--permission-status"],
        ["tccutil", "reset", "Accessibility", bundleId],
        ["tccutil", "reset", "ScreenCapture", bundleId],
        ["n9-computer-use-macos", "--permission-status"],
      ]);
    }).pipe(Effect.provide(layerTest)),
  );
});
