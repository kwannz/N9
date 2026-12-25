// oxlint-disable effecttsgo/node-builtin-import -- port probes are Promise helpers over raw node:net sockets and a node:http request
// oxlint-disable effecttsgo/global-timers -- wait-ready polls in a plain async loop that sleeps between probes
// oxlint-disable effecttsgo/global-date-in-effect -- the wait-ready deadline is tracked inside a plain async loop wrapped in Effect.promise
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import { compareExactServiceVersions, isExactServiceVersion } from "../cloud/serviceProtocol.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { serviceLauncherIsServing, stateDirOwned } from "../serviceLauncher.ts";

const canBind = (port: number) =>
  new Promise<boolean>((resolve) => {
    const server = NodeNet.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });

// macOS permits this bind over a wildcard listener, so also check loopback connectivity.
const answersOnLoopback = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = NodeNet.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const pickPort = Command.make("pick-port", {
  portFile: Argument.String("port-file"),
  defaultPort: Argument.Int("default-port"),
  scanWindow: Argument.Int("scan-window"),
}).pipe(
  Command.withHandler(({ portFile, defaultPort, scanWindow }) =>
    Effect.promise(async () => {
      const raw = NodeFS.existsSync(portFile) ? NodeFS.readFileSync(portFile, "utf8").trim() : "";
      const preferred = Number.parseInt(raw, 10);
      const start = Number.isInteger(preferred) ? preferred : defaultPort;
      for (let port = start; port < start + scanWindow; port += 1) {
        if ((await canBind(port)) && !(await answersOnLoopback(port))) {
          process.stdout.write(String(port));
          return;
        }
      }
      process.exitCode = 1;
    }),
  ),
);

export const probe = (port: number, probeTimeoutMs: number, host = "127.0.0.1") =>
  new Promise<"ready" | "refused" | "not-ready">((resolve) => {
    const request = NodeHttp.get(
      { hostname: host, port, path: "/", timeout: probeTimeoutMs },
      (response) => {
        response.resume();
        response.once("end", () => {
          const status = response.statusCode ?? 0;
          resolve(status >= 200 && status < 300 ? "ready" : "not-ready");
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve("not-ready");
    });
    request.once("error", (error: NodeJS.ErrnoException) =>
      resolve(error.code === "ECONNREFUSED" ? "refused" : "not-ready"),
    );
  });

const waitReady = Command.make("wait-ready", {
  port: Argument.Int("port"),
  timeoutMs: Argument.Int("timeout-ms"),
  probeTimeoutMs: Argument.Int("probe-timeout-ms"),
  host: Argument.Literals("host", ["127.0.0.1", "::1"]).pipe(Argument.withDefault("127.0.0.1")),
}).pipe(
  Command.withHandler(({ port, timeoutMs, probeTimeoutMs, host }) =>
    Effect.promise(async () => {
      const deadline = Date.now() + timeoutMs;
      let refusedOnly = true;
      while (Date.now() < deadline) {
        const result = await probe(port, probeTimeoutMs, host);
        if (result === "ready") return;
        refusedOnly &&= result === "refused";
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      // The launcher reads 2 as "nothing listens on this port".
      process.exitCode = refusedOnly ? 2 : 1;
    }),
  ),
);

/** Prints `<pid> <port> <loopback host>` for a live default-home server, or exits 1. */
const runtimePort = Command.make("runtime-port", {
  runtimeFile: Argument.String("runtime-file"),
}).pipe(
  Command.withHandler(({ runtimeFile }) =>
    Effect.sync(() => {
      try {
        // oxlint-disable-next-line effecttsgo/global-json-in-effect -- mirrors the shell snippet's loose parse.
        const runtime = JSON.parse(NodeFS.readFileSync(runtimeFile, "utf8")) as {
          pid?: unknown;
          port?: unknown;
          origin?: unknown;
        };
        const pid = Number(runtime.pid);
        const port = Number(runtime.port);
        if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
          process.exitCode = 1;
          return;
        }
        const origin = new URL(String(runtime.origin ?? ""));
        const host =
          origin.hostname === "[::1]"
            ? "::1"
            : ["127.0.0.1", "localhost"].includes(origin.hostname)
              ? "127.0.0.1"
              : "";
        if (origin.protocol !== "http:" || !host) {
          process.exitCode = 1;
          return;
        }
        process.kill(pid, 0);
        process.stdout.write(`${pid} ${port} ${host}`);
      } catch {
        process.exitCode = 1;
      }
    }),
  ),
);

const decodeRunningServer = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ pid: Schema.Number, serverVersion: Schema.String })),
);

/** "same" or "newer" when the runtime file names `pid` and such a version, else null. */
export const keptServerVersion = (runtimeJson: string, pid: number, ownVersion: string) =>
  Option.match(decodeRunningServer(runtimeJson), {
    onNone: () => null,
    onSome: (runtime) => {
      if (runtime.pid !== pid || !isExactServiceVersion(runtime.serverVersion)) return null;
      const order = compareExactServiceVersions(runtime.serverVersion, ownVersion);
      return order < 0 ? null : order === 0 ? "same" : "newer";
    },
  });

/** Prints "same" or "newer" when the managed server `pid` runs such a version, or exits 1. */
const keepServer = Command.make("keep-server", {
  runtimeFile: Argument.String("runtime-file"),
  pid: Argument.Int("pid"),
}).pipe(
  Command.withHandler(({ runtimeFile, pid }) =>
    Effect.sync(() => {
      const runtimeJson = NodeFS.existsSync(runtimeFile)
        ? NodeFS.readFileSync(runtimeFile, "utf8")
        : "";
      const kept = keptServerVersion(runtimeJson, pid, packageJson.version);
      if (kept === null) process.exitCode = 1;
      else process.stdout.write(kept);
    }),
  ),
);

// Work a server's exit ends. Queued runs and pull request watches survive a restart. Only columns
// every V2 database has, because the server that owns this one can be older than this helper.
const RUNNING_WORK_SQL = `
  SELECT (
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE status IN ('preparing', 'starting', 'running', 'waiting')
    )
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads
      WHERE CASE WHEN json_valid(payload_json)
        THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
    )
  ) AS running`;

const hasRunningAgentWork = (databasePath: string) => {
  const db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(RUNNING_WORK_SQL).get()?.running !== 0;
  } finally {
    db.close();
  }
};

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/** Whether a terminal of server `pid` runs a command. An idle shell reopens with its history. */
const hasRunningTerminalWork = async (pid: number) => {
  const { stdout } = await execFile("ps", ["-eo", "pid=,ppid=,tpgid=,comm="], {
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const foregroundGroups = new Map<number, number>();
  const table = stdout.replace(
    /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+/gmu,
    (_match, childPid: string, parentPid: string, group: string) => {
      foregroundGroups.set(Number(childPid), Number(group));
      return `${childPid} ${parentPid} `;
    },
  );
  if (!foregroundGroups.has(pid)) throw new Error(`ps does not list the server ${pid}.`);
  // Loaded here because every other helper runs without the terminal stack.
  const { deriveSubprocessInspectResult, parsePosixProcessTable } =
    await import("../terminal/Manager.ts");
  const snapshot = parsePosixProcessTable(table);
  return (snapshot.childrenByParent.get(pid) ?? []).some((child) => {
    // Agents talk over pipes; only a terminal's process has a terminal of its own.
    const group = foregroundGroups.get(child) ?? 0;
    // `ps` means a POSIX host, and those are all read alike.
    return (
      group > 0 &&
      deriveSubprocessInspectResult(snapshot, child, "sh", "linux", group).hasRunningSubprocess
    );
  });
};

export const serverHasRunningWork = async (baseDir: string, pid: number) =>
  hasRunningAgentWork(NodePath.join(baseDir, "userdata", "statev2.sqlite")) ||
  (await hasRunningTerminalWork(pid));

/** Exits 0 when server `pid` runs nothing and 3 when it does; any other exit means unknown. */
const serverIdle = Command.make("server-idle", {
  baseDir: Argument.String("base-dir"),
  pid: Argument.Int("pid"),
}).pipe(
  Command.withHandler(({ baseDir, pid }) =>
    Effect.promise(async () => {
      try {
        if (await serverHasRunningWork(baseDir, pid)) process.exitCode = 3;
      } catch (error) {
        process.stderr.write(`${String(error)}\n`);
        process.exitCode = 1;
      }
    }),
  ),
);

const updateRemaining = Command.make("update-remaining", {
  markerFile: Argument.String("marker-file"),
}).pipe(
  Command.withHandler(({ markerFile }) =>
    DesktopUpdateMarker.DesktopUpdateMarker.use((marker) => marker.remainingWait(markerFile)).pipe(
      Effect.flatMap((remaining) =>
        Effect.sync(() => {
          process.stdout.write(Option.match(remaining, { onNone: () => "", onSome: String }));
        }),
      ),
    ),
  ),
  Command.provide(DesktopUpdateMarker.layer),
);

/** Exits 0 while a server holds this home or a boot service is about to start one. */
const homeOwned = Command.make("home-owned", {
  baseDir: Argument.String("base-dir"),
}).pipe(
  Command.withHandler(({ baseDir }) =>
    Effect.promise(async () => {
      if (!((await serviceLauncherIsServing(baseDir)) || (await stateDirOwned(baseDir)))) {
        process.exitCode = 1;
      }
    }),
  ),
);

export const sshHelperCommand = Command.make("__ssh-helper").pipe(
  Command.unlisted,
  Command.withSubcommands([
    pickPort,
    waitReady,
    runtimePort,
    updateRemaining,
    homeOwned,
    keepServer,
    serverIdle,
  ]),
);
