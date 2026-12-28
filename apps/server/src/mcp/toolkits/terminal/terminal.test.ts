/**
 * 职责：验证 `n9_terminal_run` 经真实 `/mcp` 转发在另一台机器上执行，以及两端各自的拒绝。
 * 边界：两台环境的认证、链接与转发都是真实实现；只有线程数据是夹具。
 * 不变量：被拒绝的调用不得在远端启动任何进程；取消后不得留下进程。
 */
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import {
  type AuthMcpClientAccess,
  ProviderInstanceId,
  type RuntimeMode,
  ThreadId,
} from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import { McpSchema, McpServer } from "effect/ai";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
} from "../../../peer/PeerLinks.testkit.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as ProcessRunner from "../../../processRunner.ts";
import * as LinkedCommands from "../../../terminal/LinkedCommands.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  liveThreadShell,
  liveThreadsLayer,
  makeLiveThreadsLayer,
} from "../../McpToolAccess.testkit.ts";
import { TerminalToolkit } from "./tools.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");

/** Counts what the box starts, and tells when a process and its whole group are gone. */
const makeSpawns = Effect.gen(function* () {
  const pids = yield* Ref.make<ReadonlyArray<number>>([]);
  const started = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  const layer = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (native) =>
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          // Added before the process, so it runs after the process is released.
          yield* Effect.addFinalizer(() => Deferred.succeed(released, undefined));
          const child = yield* native.spawn(command);
          yield* Ref.update(pids, (current) => [...current, child.pid]);
          yield* Deferred.succeed(started, undefined);
          return child;
        }),
      ),
    ),
  ).pipe(Layer.provide(NodeServices.layer));
  return { pids, started, released, layer };
});

const serveBox = (spawns: Effect.Success<typeof makeSpawns>) =>
  servePeer(
    box,
    McpHttpServer.layerTerminalToolkit.pipe(
      Layer.provide(liveThreadsLayer),
      Layer.provide(ProcessRunner.layer.pipe(Layer.provide(spawns.layer))),
      Layer.provide(NodeServices.layer),
      Layer.provide(Layer.succeed(HostProcess.HomeDirectory, process.cwd())),
    ),
  );

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "terminal-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "terminal-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const FULL = "thread:full";
const SHELLS: Record<string, Parameters<typeof liveThreadShell>[1]> = {
  [FULL]: { runtimeMode: "full-access" },
  "thread:plan": { runtimeMode: "full-access", interactionMode: "plan" },
  "thread:auto": { runtimeMode: "auto" },
};

const shellOf = (threadId: ThreadId) =>
  threadId === ThreadId.make("thread:from-desk")
    ? {
        ...liveThreadShell(threadId, SHELLS[FULL]!),
        linkOrigin: { sessionId: "session:desk", label: "N9 · Desk", access: "auto" as const },
      }
    : liveThreadShell(threadId, SHELLS[threadId]!);

const makeLaptop = Effect.gen(function* () {
  const spawns = yield* makeSpawns;
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  const here = yield* Layer.build(
    McpHttpServer.layerTerminalToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(ProcessRunner.layer.pipe(Layer.provide(spawns.layer))),
      Layer.provide(PeerForwarding.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
      Layer.provide(makeLiveThreadsLayer(shellOf)),
      Layer.fresh,
    ),
  );
  const run = (
    caller: string,
    args: Record<string, unknown>,
    scope: Partial<McpInvocationContext.McpInvocationScope> = {},
  ) =>
    Context.get(here, McpServer.McpServer)
      .callTool({ name: "n9_terminal_run", arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: laptop.environmentId,
          requestNamespace: `provider-session:${caller}`,
          thread: {
            threadId: ThreadId.make(caller),
            providerSessionId: `provider-session:${caller}`,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
          ...scope,
        }),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  return {
    run,
    /** What ran here, which is nothing: a command only runs on the machine that receives it. */
    pids: spawns.pids,
    links: Context.get(linking, PeerLinks.PeerLinks),
    peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
  };
});

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

const setUp = (access: AuthMcpClientAccess) =>
  Effect.gen(function* () {
    const spawns = yield* makeSpawns;
    const b: ServedPeer = yield* serveBox(spawns);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    const onBox = (command: string, args: Record<string, unknown> = {}, caller = FULL) =>
      a.run(caller, { environmentId: box.environmentId, command, ...args });
    return { a, b, spawns, onBox };
  });

it.live("runs a command on the linked machine and returns bounded output", () =>
  Effect.scoped(
    Effect.gen(function* () {
      vi.stubEnv("N9_BOX", "yes").stubEnv("N9CODE_DEV_AUTH_TOKEN", "hidden");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const { a, onBox } = yield* setUp("full-access");

      const ran = yield* onBox(
        'read line; echo "$N9_BOX:${N9CODE_DEV_AUTH_TOKEN-unset}:$line"; pwd; echo why >&2; exit 3',
        { cwd: "/" },
      );
      expect(ran.structuredContent).toEqual({
        exitCode: 3,
        stdout: "yes:unset:\n/\n",
        stderr: "why\n",
        truncated: false,
        timedOut: false,
      });

      expect(yield* Ref.get(a.pids)).toEqual([]);

      // One byte, then two-byte characters, so the cut lands inside one of them.
      const long = yield* onBox("printf a; yes é | tr -d '\\n' | head -c 40000; printf END");
      expect(long.structuredContent).toMatchObject({ exitCode: 0, truncated: true });
      const { stdout } = long.structuredContent as { readonly stdout: string };
      expect(Buffer.byteLength(stdout)).toBeLessThanOrEqual(LinkedCommands.MAX_OUTPUT_BYTES);
      expect(stdout).toMatch(/^é+END$/u);

      const nowhere = yield* onBox("pwd", { cwd: "missing-folder" });
      expect(failureOf(nowhere)).toMatchObject({ code: "invalid_request" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("a command ended by a signal ran: its output comes back with the shell's exit code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { onBox, spawns } = yield* setUp("full-access");
      const endings = [
        ["KILL", 137],
        ["SEGV", 139],
        ["TERM", 143],
      ] as const;
      for (const [signal, exitCode] of endings) {
        const ended = yield* onBox(`echo out; echo err >&2; kill -${signal} $$`);
        expect(ended.structuredContent, signal).toEqual({
          exitCode,
          stdout: "out\n",
          stderr: "err\n",
          truncated: false,
          timedOut: false,
        });
      }
      expect(yield* Ref.get(spawns.pids)).toHaveLength(endings.length);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("hands a Windows machine the command line unescaped", () =>
  Effect.gen(function* () {
    const spawned: Array<ChildProcess.StandardCommand> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      spawned.push(command as ChildProcess.StandardCommand);
      return Effect.fail(
        PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          pathOrDescriptor: spawned[0]!.command,
        }),
      );
    });
    const command = 'git commit -m "a b" && dir "C:\\Program Files"';
    const [error, multiLine] = yield* Effect.gen(function* () {
      const commands = yield* LinkedCommands.LinkedCommands;
      const refused = (line: string) =>
        commands.run({ command: line, timeoutMs: 1_000 }).pipe(Effect.flip);
      return [yield* refused(command), yield* refused("cd repo\r\nnpm test")] as const;
    }).pipe(
      Effect.provide(
        LinkedCommands.layer.pipe(
          Layer.provide(ProcessRunner.layer),
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
          Layer.provide(NodeServices.layer),
          Layer.provide(Layer.succeed(HostProcess.HomeDirectory, process.cwd())),
          Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    // Arguments would be quoted by Node as \", which cmd.exe does not understand.
    expect(spawned).toMatchObject([{ command, args: [], options: { shell: true } }]);
    expect(error._tag).toBe("ProcessSpawnError");
    // The failure is traced, and a command can hold a secret.
    expect(String((error as { cause?: unknown }).cause)).not.toContain("git commit");
    // cmd.exe would run the first line only and report success.
    expect(multiLine._tag).toBe("LinkedCommandLinesError");
  }),
);

const groupIsGone = (pid: number) => {
  try {
    process.kill(-pid, 0);
    return false;
  } catch {
    return true;
  }
};

// The background child ignores SIGTERM and holds the output open: only ending the group stops it.
const TREE = "echo before; (trap '' TERM; while :; do sleep 60; done) & wait";

it.live("a timeout ends the whole tree there and keeps the output so far", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { onBox, spawns } = yield* setUp("full-access");
      const slow = yield* onBox(TREE, { timeoutMs: 300 });
      expect(slow.structuredContent).toMatchObject({
        exitCode: null,
        stdout: "before\n",
        timedOut: true,
      });
      yield* Deferred.await(spawns.released);
      expect((yield* Ref.get(spawns.pids)).map(groupIsGone)).toEqual([true]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("cancelling the call here ends the whole tree there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { onBox, spawns } = yield* setUp("full-access");
      const call = yield* Effect.forkChild(onBox(TREE));
      yield* Deferred.await(spawns.started);
      yield* Fiber.interrupt(call);
      yield* Deferred.await(spawns.released);
      expect((yield* Ref.get(spawns.pids)).map(groupIsGone)).toEqual([true]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("revoking the link there ends the whole tree it is still running", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { b, onBox, spawns } = yield* setUp("full-access");
      const call = yield* Effect.forkChild(onBox(TREE, { timeoutMs: 10_000 }));
      yield* Deferred.await(spawns.started);
      const [session] = yield* b.linkedSessions;
      yield* b.auth.revokeSession(session!.sessionId);
      expect(failureOf(yield* Fiber.join(call))).toMatchObject({ code: "capability_denied" });
      yield* Deferred.await(spawns.released);
      expect((yield* Ref.get(spawns.pids)).map(groupIsGone)).toEqual([true]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("the calling side refuses a caller without full access before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, onBox, spawns } = yield* setUp("full-access");
      yield* Ref.set(b.bearers, []);
      const target = { environmentId: box.environmentId, command: "true" };

      for (const caller of ["thread:plan", "thread:auto"]) {
        const failure = failureOf(yield* onBox("true", {}, caller));
        expect(failure, caller).toMatchObject({ code: "capability_denied" });
        expect(failure.message, caller).toContain("delegate_task");
      }
      const fenced = failureOf(yield* onBox("true", {}, "thread:from-desk"));
      expect(fenced).toMatchObject({ code: "capability_denied" });
      expect(fenced.message).toContain("N9 · Desk");
      const policyOff = failureOf(yield* a.run(FULL, target, { linkedEnvironments: false }));
      expect(policyOff.message).toContain("policy");
      const ceiling = failureOf(yield* a.run(FULL, target, { runtimeModeCeiling: "auto" }));
      expect(ceiling.message).toContain("administrator");
      const outside = yield* a
        .run(FULL, target, {
          thread: undefined,
          client: { sessionId: "s", label: "claude.ai", access: "full-access" },
        })
        .pipe(Effect.flip);
      expect(outside.message).toContain("not found");
      // Naming no machine never falls back to running on this one.
      const local = yield* a.run(FULL, { command: "true" });
      expect(failureOf(local)).toMatchObject({ code: "target_required" });

      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect(yield* Ref.get(spawns.pids)).toEqual([]);
      expect(yield* Ref.get(a.pids)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live.each(["read-only", "approval-required", "auto-accept-edits", "auto"] as const)(
  "the receiving side refuses a link with %s access",
  (access) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { onBox, spawns } = yield* setUp(access);
        const failure = failureOf(yield* onBox("true"));
        expect(failure).toMatchObject({ code: "capability_denied" });
        expect(failure.message).toContain("link that machine again with full access");
        expect(failure.message.includes("delegate_task")).toBe(access !== "read-only");
        expect(yield* Ref.get(spawns.pids)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("the receiving side holds a call to its mode limit without trusting the sender", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, spawns } = yield* setUp("full-access");
      const limited = (runtimeMode: RuntimeMode, interactionMode: "default" | "plan") =>
        a.peers
          .call({
            environmentId: box.environmentId,
            tool: "n9_terminal_run",
            arguments: { command: "true" },
            limits: { runtimeMode, interactionMode },
            success: TerminalToolkit.tools.n9_terminal_run.successSchema,
          })
          .pipe(Effect.flip);
      for (const error of [
        yield* limited("full-access", "plan"),
        yield* limited("auto", "default"),
      ]) {
        expect(error).toMatchObject({ code: "capability_denied" });
        expect(error.message).toContain("delegate_task");
      }
      expect(yield* Ref.get(spawns.pids)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("an older machine without the tool asks for an update there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* servePeer(box, Layer.empty);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const failure = failureOf(
        yield* a.run(FULL, { environmentId: box.environmentId, command: "true" }),
      );
      expect(failure.message).toContain('N9 on "Box" has no n9_terminal_run');
      expect(failure.message).toContain("update N9 on that machine");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
