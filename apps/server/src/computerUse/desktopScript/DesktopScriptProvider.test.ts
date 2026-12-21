// 职责：验证脚本 provider 的安全边界：文本不进 argv、不重放动作、超时必杀、元素序号不串用。
// 边界：Windows 用假的子进程句柄，Linux 用冒充 python3 的 Node 脚本；绝不启动真实桌面运行时。
// 不变量：不用真实时间等待；计时用 TestClock，真实进程以其退出或输出为信号。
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
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import type { ComputerProviderCapabilities } from "../protocol.ts";
import type { BridgeElement, BridgeRequest, BridgeSnapshot } from "./bridgeProtocol.ts";
import * as DesktopScriptProvider from "./DesktopScriptProvider.ts";
import { SnapshotStore } from "./snapshotStore.ts";
import * as WindowsServeBridge from "./windowsServeBridge.ts";

const SECRET = "s3cret text";
const LINUX_SESSION = {
  XDG_RUNTIME_DIR: "/run/user/1000",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
};

type Received = BridgeRequest & { readonly requestId: number };

interface FakeHelper {
  readonly args: ReadonlyArray<string>;
  readonly write: (value: unknown) => Effect.Effect<unknown>;
  readonly writeText: (text: string) => Effect.Effect<unknown>;
  readonly exit: (stderr: string) => Effect.Effect<unknown>;
}

/** Plays runtime.ps1 -Serve: `onStart` runs per launch, `onRequest` per line on stdin. */
const fakeHelpers = Effect.fnUntraced(function* (script: {
  readonly onStart?: (helper: FakeHelper, launch: number) => Effect.Effect<unknown>;
  readonly onRequest: (helper: FakeHelper, request: Received) => Effect.Effect<unknown>;
}) {
  const launches: FakeHelper[] = [];
  const requests: Received[] = [];
  const stopped = yield* Queue.unbounded<number>();
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die("unexpected pipeline");
      const stdout = yield* Queue.unbounded<Uint8Array, never>();
      const stdoutDone = yield* Deferred.make<void>();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      let stderr = "";
      let running = true;
      const writeText = (text: string) =>
        Effect.suspend(() =>
          running ? Queue.offer(stdout, new TextEncoder().encode(text)) : Effect.void,
        );
      const helper: FakeHelper = {
        args: command.args.map(String),
        writeText,
        write: (value) => writeText(`${JSON.stringify(value)}\r\n`),
        exit: (text) =>
          Effect.suspend(() => {
            running = false;
            stderr = text;
            return Effect.andThen(
              Deferred.succeed(stdoutDone, undefined),
              Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1)),
            );
          }),
      };
      const launch = launches.push(helper);
      yield* Effect.addFinalizer(() => Queue.offer(stopped, launch));
      yield* (script.onStart ?? ((started) => started.write({ ready: true })))(helper, launch);
      let input = "";
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(launch),
        exitCode: Deferred.await(exited),
        exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
        // A running helper is signalled by pid, and this one is not a real process.
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach((chunk: Uint8Array) =>
          Effect.suspend(() => {
            if (!running) return Effect.void;
            input += new TextDecoder().decode(chunk);
            if (!input.endsWith("\n")) return Effect.void;
            const request = JSON.parse(input) as Received;
            input = "";
            requests.push(request);
            return script.onRequest(helper, request);
          }),
        ),
        stdout: Stream.fromQueue(stdout).pipe(Stream.interruptWhen(Deferred.await(stdoutDone))),
        stderr: Stream.fromEffect(Deferred.await(stdoutDone)).pipe(
          Stream.map(() => new TextEncoder().encode(stderr)),
        ),
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { launches, requests, stopped, spawner };
});

const layerWindows = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  Layer.mergeAll(
    Layer.succeed(HostProcess.Platform, "win32"),
    Layer.succeed(HostProcess.Environment, {}),
    FileSystem.layerNoop({ exists: () => Effect.succeed(true) }),
    Path.layer,
    ProcessRunner.layer.pipe(
      Layer.provideMerge(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    ),
  );

const CAPABILITIES = {
  platform: "win32",
  provider: "fake",
  providerVersion: "1",
  protocolVersion: 1,
  supports: {
    apps: { list: true, bundleIds: false, pids: true, launch: true },
    windows: {
      list: true,
      targetById: true,
      targetByIndex: true,
      focus: false,
      moveResize: false,
    },
    observation: { screenshot: true, annotatedScreenshot: false, elementFrames: true, ocr: false },
    actions: {
      click: true,
      typeText: true,
      pressKey: true,
      hotkey: true,
      pasteText: true,
      scroll: true,
      drag: true,
      setValue: true,
      performAction: true,
    },
    surfaces: { menus: false, dialogs: false, dock: false, menubar: false },
  },
} satisfies ComputerProviderCapabilities;

const element = (index: number, name: string): BridgeElement => ({
  index,
  runtimeId: [name],
  name,
  controlType: "Edit",
});

const window = (elements: ReadonlyArray<BridgeElement>, windowId = 7): BridgeSnapshot => ({
  app: { name: "Notepad", pid: 42 },
  windowId,
  windowIndex: 0,
  windowBounds: { x: 1, y: 2, width: 300, height: 200 },
  elements,
  treeLines: elements.map((item) => `${item.index} edit ${item.name}`),
});

const answer =
  (snapshot: (request: Received) => BridgeSnapshot) => (helper: FakeHelper, request: Received) =>
    helper.write(
      request.tool === "handshake"
        ? { ok: true, requestId: request.requestId, capabilities: CAPABILITIES }
        : { ok: true, requestId: request.requestId, snapshot: snapshot(request) },
    );

it("resolves an element index only against what the same session last read", () => {
  const sessions = fc.constantFrom(undefined, "", "default", "a", "b");
  const targets = fc.constantFrom({}, { windowId: 7 }, { windowIndex: 0 });
  fc.assert(
    // The trailing reads are one session polling a window, as a wait does.
    fc.property(
      fc.array(fc.tuple(sessions, targets), { maxLength: 20 }),
      fc.tuple(sessions, targets),
      fc.nat({ max: 100 }),
      (first, poll, polls) => {
        const reads = [...first, ...Array.from({ length: polls }, () => poll)];
        const store = new SnapshotStore();
        const latest = new Map<string | undefined, string>();
        for (const [read, [session, target]] of reads.entries()) {
          const name = `read ${read}`;
          store.remember("Notepad", window([element(1, name)]), { ...target, session }, read);
          latest.set(session, name);
        }
        for (const session of [undefined, "", "default", "a", "b"]) {
          for (const target of [{}, { windowId: 7 }, { windowIndex: 0 }]) {
            const seen = store.current("pid:42", { ...target, session }, reads.length);
            expect(seen?.elements?.[0]?.name).toBe(latest.get(session));
          }
        }
      },
    ),
  );
});

describe("DesktopScriptProvider on Windows", () => {
  it.effect("types into the element of the window it last showed, over stdin only", () =>
    Effect.gen(function* () {
      const fake = yield* fakeHelpers({
        onRequest: answer(() => window([element(0, "Window"), element(1, "Field")])),
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        expect(fake.launches).toHaveLength(0);
        yield* provider.snapshot({ app: "Notepad" });
        const result = yield* provider.action("setValue", {
          app: "notepad",
          elementIndex: 1,
          value: SECRET,
        });
        expect(result.action?.verification).toEqual({
          state: "unverified",
          reason: "provider_unavailable",
        });

        // Nothing is sent for an index the window never showed, or once the snapshot is old.
        const unknown = yield* Effect.flip(
          provider.action("click", { app: "Notepad", elementIndex: 9 }),
        );
        yield* TestClock.adjust("3 minutes");
        const stale = yield* Effect.flip(
          provider.action("click", { app: "Notepad", elementIndex: 1 }),
        );
        expect([unknown.code, stale.code]).toEqual(["element_not_found", "element_not_found"]);
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));

      expect(fake.requests.map((request) => request.tool)).toEqual([
        "get_app_state",
        "handshake",
        "set_value",
      ]);
      expect(fake.requests[2]).toMatchObject({
        element: { index: 1, runtimeId: ["Field"] },
        windowId: 7,
        value: SECRET,
      });
      expect(fake.launches).toHaveLength(1);
      expect(fake.launches[0]?.args.join(" ")).not.toContain(SECRET);
    }),
  );

  it.effect("keeps element indexes stable across a subtree read", () =>
    Effect.gen(function* () {
      const fake = yield* fakeHelpers({
        onRequest: answer((request) =>
          request.root
            ? window([element(0, "List"), element(1, "New"), element(2, "Row")])
            : window([
                element(0, "Window"),
                element(1, "Field"),
                element(2, "List"),
                element(3, "Row"),
              ]),
        ),
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        yield* provider.snapshot({ app: "Notepad" });
        const { snapshot } = yield* provider.snapshot({ app: "Notepad", rootElementIndex: 2 });
        expect(snapshot.treeText.split("\n").slice(-3)).toEqual([
          "2 edit List",
          "4 edit New",
          "3 edit Row",
        ]);
        yield* provider.action("click", { app: "Notepad", elementIndex: 4 });
        yield* provider.snapshot({ app: "Notepad" });
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
      expect(fake.requests.find((request) => request.tool === "click")?.element?.name).toBe("New");
    }),
  );

  it.effect("retries a helper that never became ready, but never replays an action", () =>
    Effect.gen(function* () {
      const fake = yield* fakeHelpers({
        onStart: (helper, launch) =>
          launch === 1 ? helper.exit("crashed early") : helper.write({ ready: true }),
        onRequest: (helper, request) =>
          request.tool === "click"
            ? helper.exit("System.NotSupportedException: Specified method is not supported.")
            : answer(() => window([]))(helper, request),
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        yield* provider.capabilities;
        // The second click is the first request its helper gets.
        for (let click = 0; click < 2; click += 1) {
          const error = yield* Effect.flip(
            provider.action("click", { app: "Notepad", x: 1, y: 1 }),
          );
          expect(error.message).toContain("may already have taken effect");
          expect(error.code).toBe("accessibility_error");
        }
        yield* provider.snapshot({ app: "Notepad" });
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
      expect(fake.requests.filter((request) => request.tool === "click")).toHaveLength(2);
      expect(fake.launches).toHaveLength(4);
    }),
  );

  it.effect("falls back to Bypass only when the execution policy blocks the script", () =>
    Effect.gen(function* () {
      const policies: Array<string | undefined> = [];
      const fake = yield* fakeHelpers({
        onStart: (helper) =>
          Effect.suspend(() => {
            const policy = helper.args[helper.args.indexOf("-ExecutionPolicy") + 1];
            policies.push(policy);
            return policy === "Bypass"
              ? helper.write({ ready: true })
              : helper.exit("FullyQualifiedErrorId : UnauthorizedAccess");
          }),
        onRequest: answer(() => window([])),
      });
      yield* DesktopScriptProvider.make.pipe(
        Effect.flatMap((provider) => provider.capabilities),
        Effect.scoped,
        Effect.provide(layerWindows(fake.spawner)),
      );
      expect(policies).toEqual(["RemoteSigned", "Bypass"]);
    }),
  );

  it.effect(
    "stops a stuck or idle helper, and never sends a request that expired in the queue",
    () =>
      Effect.gen(function* () {
        const stuck = yield* Queue.unbounded<number>();
        const fake = yield* fakeHelpers({
          onRequest: (helper, request) =>
            request.tool === "list_apps"
              ? Queue.offer(stuck, request.requestId)
              : answer(() => window([]))(helper, request),
        });
        yield* Effect.gen(function* () {
          const provider = yield* DesktopScriptProvider.make;
          const start = <A, E>(effect: Effect.Effect<A, E>) =>
            Effect.forkChild(Effect.flip(effect), { startImmediately: true });
          const first = yield* start(provider.listApps);
          yield* Queue.take(stuck);
          const second = yield* start(provider.listApps);
          yield* TestClock.adjust("20 seconds");
          const third = yield* start(provider.listWindows({ app: "Notepad" }));

          yield* TestClock.adjust("10 seconds");
          expect((yield* Fiber.join(first)).code).toBe("action_timeout");
          expect(yield* Queue.take(fake.stopped)).toBe(1);
          yield* Queue.take(stuck);
          yield* TestClock.adjust("20 seconds");
          expect((yield* Fiber.join(third)).message).toContain("nothing was sent");
          yield* TestClock.adjust("10 seconds");
          expect((yield* Fiber.join(second)).code).toBe("action_timeout");
          expect(yield* Queue.take(fake.stopped)).toBe(2);

          // A helper that goes unused is stopped too, and the next request starts another.
          yield* provider.capabilities;
          yield* TestClock.adjust("2 minutes");
          expect(yield* Queue.take(fake.stopped)).toBe(3);
        }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
        expect(fake.requests.map((request) => request.tool)).toEqual([
          "list_apps",
          "list_apps",
          "handshake",
        ]);
      }),
  );

  it.effect(
    "finishes what the helper already runs when its caller leaves, and drops the rest",
    () =>
      Effect.gen(function* () {
        const received = yield* Queue.unbounded<{
          readonly tool: string;
          readonly answer: Effect.Effect<unknown>;
        }>();
        const fake = yield* fakeHelpers({
          onRequest: (helper, request) =>
            Queue.offer(received, {
              tool: request.tool,
              answer: answer(() => window([]))(helper, request),
            }),
        });
        yield* Effect.gen(function* () {
          const provider = yield* DesktopScriptProvider.make;
          const click = provider.action("click", { app: "Notepad", x: 1, y: 1 });
          const drag = provider.action("drag", {
            app: "Notepad",
            fromX: 1,
            fromY: 1,
            toX: 2,
            toY: 2,
          });
          const abandoned = yield* Effect.forkChild(provider.snapshot({ app: "Notepad" }));
          const read = yield* Queue.take(received);
          yield* Fiber.interrupt(abandoned);
          const next = yield* Effect.forkChild(provider.capabilities);
          yield* read.answer;
          yield* (yield* Queue.take(received)).answer;
          yield* Fiber.join(next);

          // Killing the helper here would leave the user's mouse button held down.
          const dragging = yield* Effect.forkChild(drag);
          const sent = yield* Queue.take(received);
          yield* Fiber.interrupt(dragging);
          const queued = yield* Effect.forkChild(click, { startImmediately: true });
          yield* Fiber.interrupt(queued);
          const last = yield* Effect.forkChild(provider.listApps, { startImmediately: true });
          expect(yield* Queue.size(received)).toBe(0);
          yield* sent.answer;
          yield* (yield* Queue.take(received)).answer;
          yield* Fiber.join(last);
          expect(fake.launches).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
        expect(fake.requests.map((request) => request.tool)).toEqual([
          "get_app_state",
          "handshake",
          "drag",
          "list_apps",
        ]);
      }),
  );

  it.effect("never runs an action whose caller left while the helper was starting", () =>
    Effect.gen(function* () {
      const starting = yield* Queue.unbounded<FakeHelper>();
      const fake = yield* fakeHelpers({
        onStart: (helper, launch) =>
          launch === 1 ? Queue.offer(starting, helper) : helper.write({ ready: true }),
        onRequest: answer(() => window([])),
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        const launch = yield* Effect.forkChild(
          provider.snapshot({ app: "Notepad", restoreWindow: true }),
        );
        const helper = yield* Queue.take(starting);
        yield* Fiber.interrupt(launch);
        yield* helper.write({ ready: true });
        yield* provider.capabilities;
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
      expect(fake.requests.map((request) => request.tool)).toEqual(["handshake"]);
    }),
  );

  it.effect("checks an action again once it has its turn, and sends nothing if that fails", () =>
    Effect.gen(function* () {
      const reading = yield* Queue.unbounded<Effect.Effect<unknown>>();
      const fake = yield* fakeHelpers({
        onRequest: (helper, request) => {
          const reply = answer(() => window([]))(helper, request);
          return request.tool === "get_app_state" ? Queue.offer(reading, reply) : reply;
        },
      });
      let allowed = true;
      const beforeSend = Effect.suspend(() =>
        allowed
          ? Effect.void
          : Effect.fail(new ComputerUseError({ code: "permission_denied", reason: "Turned off." })),
      );
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        const click = provider.action("click", { app: "Notepad", x: 1, y: 1 }, beforeSend);
        yield* click;
        const read = yield* Effect.forkChild(provider.snapshot({ app: "Notepad" }));
        const answerRead = yield* Queue.take(reading);
        const queued = yield* Effect.forkChild(Effect.flip(click), { startImmediately: true });
        allowed = false;
        yield* answerRead;
        yield* Fiber.join(read);
        expect((yield* Fiber.join(queued)).message).toBe("Turned off.");
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
      expect(fake.requests.map((request) => request.tool)).toEqual([
        "handshake",
        "click",
        "get_app_state",
      ]);
    }),
  );

  it.effect("asks the runtime again before refusing an action it once could not do", () =>
    Effect.gen(function* () {
      let installed = false;
      const fake = yield* fakeHelpers({
        onRequest: (helper, request) => {
          if (request.tool !== "handshake") return answer(() => window([]))(helper, request);
          const { supports } = CAPABILITIES;
          const actions = { ...supports.actions, hotkey: installed };
          const capabilities = { ...CAPABILITIES, supports: { ...supports, actions } };
          return helper.write({ ok: true, requestId: request.requestId, capabilities });
        },
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        const hotkey = provider.action("hotkey", { app: "Notepad", key: "ctrl+a" });
        expect((yield* Effect.flip(hotkey)).code).toBe("unsupported_capability");
        installed = true;
        yield* hotkey;
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
    }),
  );

  it.effect("stops a helper whose response outgrows the buffer", () =>
    Effect.gen(function* () {
      const fake = yield* fakeHelpers({
        onRequest: (helper) => helper.writeText("x".repeat(20 * 1024 * 1024 + 1)),
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        const error = yield* Effect.flip(provider.listApps);
        expect(error.message).toContain("too large");
        expect(yield* Queue.take(fake.stopped)).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(layerWindows(fake.spawner)));
    }),
  );
});

const writeExecutable = Effect.fnUntraced(function* (name: string, source: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "n9-desktop-script-test-",
  });
  const file = path.join(directory, name);
  yield* fileSystem.writeFileString(file, `#!${process.execPath}\n${source}`, { mode: 0o700 });
  return { directory, file };
});

describe("DesktopScriptProvider processes", () => {
  const layerProcesses = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

  it.live("gives the Linux runtime its operation on stdin, never in argv", () =>
    Effect.gen(function* () {
      const python = yield* writeExecutable(
        "python3",
        `let input = "";
         process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
           const { tool, text } = JSON.parse(input);
           const snapshot = {
             app: { name: JSON.stringify({ argv: process.argv.slice(2), text }), pid: 1 },
           };
           console.log(JSON.stringify(
             tool === "handshake"
               ? { ok: true, capabilities: ${JSON.stringify(CAPABILITIES)} }
               : { ok: true, snapshot },
           ));
         });`,
      );
      const result = yield* DesktopScriptProvider.make.pipe(
        Effect.flatMap((provider) => provider.action("typeText", { app: "gedit", text: SECRET })),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          ...LINUX_SESSION,
          PATH: python.directory,
          N9CODE_COMPUTER_USE_SCRIPT: python.file,
        }),
      );
      expect(JSON.parse(result.snapshot.app.name)).toEqual({ argv: [python.file], text: SECRET });
    }).pipe(Effect.scoped, Effect.provide(layerProcesses)),
  );

  it.live("never reports a Linux runtime that crashed while acting as a refusal", () =>
    Effect.gen(function* () {
      const python = yield* writeExecutable(
        "python3",
        `let input = "";
         process.stdin.on("data", (chunk) => (input += chunk)).on("end", () => {
           if (JSON.parse(input).tool === "handshake") {
             console.log(JSON.stringify({ ok: true, capabilities: ${JSON.stringify(CAPABILITIES)} }));
           } else {
             console.error("GLib-GIO-ERROR: action is not supported");
             process.exitCode = 133;
           }
         });`,
      );
      const error = yield* DesktopScriptProvider.make.pipe(
        Effect.flatMap((provider) => provider.action("click", { app: "gedit", x: 1, y: 1 })),
        Effect.flip,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          ...LINUX_SESSION,
          PATH: python.directory,
          N9CODE_COMPUTER_USE_SCRIPT: python.file,
        }),
      );
      expect(error.code).toBe("accessibility_error");
      expect(error.message).toContain("may already have taken effect");
    }).pipe(Effect.scoped, Effect.provide(layerProcesses)),
  );

  it.live("ends the persistent helper with its scope even when it ignores termination", () =>
    Effect.gen(function* () {
      const helper = yield* writeExecutable(
        "helper",
        `process.on("SIGTERM", () => {});
         console.log(JSON.stringify({ ready: true }));
         process.stdin.on("data", (line) => {
           const { requestId } = JSON.parse(line);
           console.log(JSON.stringify({ ok: true, requestId, launched: true, app: { name: "", pid: process.pid } }));
         });
         setInterval(() => {}, 1000);`,
      );
      const scope = yield* Scope.make();
      const bridge = yield* WindowsServeBridge.make({
        command: helper.file,
        scriptPath: "runtime.ps1",
      }).pipe(Scope.provide(scope));
      const pid = (yield* bridge({ tool: "handshake" })).app?.pid ?? 0;
      expect(process.kill(pid, 0)).toBe(true);
      yield* Scope.close(scope, Exit.void);
      expect(() => process.kill(pid, 0)).toThrow("ESRCH");
    }).pipe(Effect.scoped, Effect.provide(layerProcesses)),
  );

  it.effect("moves to the system Python when the one on PATH lacks PyGObject", () =>
    Effect.gen(function* () {
      const commands: string[] = [];
      const python = yield* writeExecutable("python3", "");
      const pathPython = `${python.directory}/python3`;
      const layerRunner = Layer.succeed(ProcessRunner.ProcessRunner, {
        run: ({ command }) =>
          Effect.sync(() => {
            commands.push(command);
            const missing = command === pathPython;
            return {
              stdout: missing ? "" : JSON.stringify({ ok: true, apps: [] }),
              stderr: missing ? `PyGObject unavailable in interpreter: ${command}\n` : "",
              code: ChildProcessSpawner.ExitCode(missing ? 1 : 0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }),
      });
      yield* Effect.gen(function* () {
        const provider = yield* DesktopScriptProvider.make;
        yield* provider.listApps;
        yield* provider.listApps;
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, {
          ...LINUX_SESSION,
          PATH: python.directory,
        }),
        Effect.provide(
          Layer.merge(
            layerRunner,
            Layer.succeed(FileSystem.FileSystem, {
              ...(yield* FileSystem.FileSystem),
              exists: () => Effect.succeed(true),
            }),
          ),
        ),
      );
      expect(commands).toEqual([pathPython, "/usr/bin/python3", "/usr/bin/python3"]);
    }).pipe(Effect.scoped, Effect.provide(layerProcesses)),
  );
});
