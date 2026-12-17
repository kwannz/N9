// oxlint-disable effecttsgo/node-builtin-import -- loopback HTTP fixture and real launcher subprocess need Node built-ins.
// 职责：在本地模拟 Generic HTTPS 静态 Feed，端到端证明下载校验、__service-preflight、launcher committed 与失败回滚。
// 边界：仅用 127.0.0.1 loopback HTTP 与临时目录/真实 SQLite；不访问公网、不触碰真实 N9 数据。
// 不变量：正常路径必须经 SHA256SUMS 与 preflight 后由 launcher 提交；试运行失败必须还原 SQLite 快照并回退旧版本。
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { FetchHttpClient } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import { Launcher, readServiceState, writeServiceState } from "../serviceLauncher.ts";
import { SERVICE_LAUNCHER_PROTOCOL, SERVICE_STATE_FILE } from "./serviceProtocol.ts";
import * as ServiceLauncherClient from "./serviceLauncherClient.ts";
import * as ServerSelfUpdate from "./selfUpdate.ts";

const feedVersion = "1.1.0";
const baseVersion = "1.0.0";
const archiveName = `n9-${feedVersion}-linux-x64.tar.gz`;

const runtimeScript = (
  version: string,
  mode: "active" | "commit" | "rollback",
) => `#!${process.execPath}
const { DatabaseSync } = require("node:sqlite");
const args = process.argv.slice(2);
if (args[0] === "__service-preflight") {
  const launcherProtocol = Number(args[args.indexOf("--launcher-protocol") + 1]);
  console.log(JSON.stringify({ status: "ready", version: ${JSON.stringify(version)}, launcherProtocol }));
  process.exit(0);
}
if (args[0] !== "serve") process.exit(2);
const context = process.env.N9CODE_SERVICE_LAUNCHER_CONTEXT
  ? JSON.parse(process.env.N9CODE_SERVICE_LAUNCHER_CONTEXT)
  : undefined;
const pending = context && context.update && context.update.status === "pending" ? context.update : undefined;
if (pending && ${JSON.stringify(version)} === pending.targetVersion && ${JSON.stringify(mode)} !== "active") {
  const db = new DatabaseSync(pending.dbPath);
  db.exec("CREATE TABLE IF NOT EXISTS marker (value TEXT)");
  db.exec("DELETE FROM marker");
  db.exec("INSERT INTO marker (value) VALUES (${mode === "commit" ? "'after-commit'" : "'after-trial'"})");
  db.close();
  if (${JSON.stringify(mode)} === "rollback") {
    process.exit(1);
  }
  if (typeof process.send === "function") {
    process.send({ type: "prepared", updateId: pending.id });
  }
}
setInterval(() => {}, 1000);
`;

const writeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  baseDir: string,
  version: string,
  mode: "active" | "commit" | "rollback",
) =>
  Effect.gen(function* () {
    const dir = path.join(baseDir, "runtime", "versions", version);
    yield* fs.makeDirectory(dir, { recursive: true });
    const scriptPath = path.join(dir, "n9");
    yield* fs.writeFileString(scriptPath, runtimeScript(version, mode), { mode: 0o755 });
    yield* fs.writeFileString(path.join(dir, ".install-complete"), `${version}\n`);
  });

type ServiceStateLoaded = Awaited<ReturnType<typeof readServiceState>>;

const waitForTerminalUpdate = (statePath: string) =>
  Effect.callback<ServiceStateLoaded>((resume) => {
    let settled = false;
    const finish = (effect: Effect.Effect<ServiceStateLoaded>) => {
      if (settled) return;
      settled = true;
      watcher.close();
      resume(effect);
    };
    const check = async () => {
      try {
        const state = await readServiceState(statePath);
        if (
          state.update !== undefined &&
          (state.update.status === "committed" ||
            state.update.status === "rolled-back" ||
            state.update.status === "failed")
        ) {
          finish(Effect.succeed(state));
        }
      } catch (error) {
        finish(Effect.die(error));
      }
    };
    const watcher = NodeFS.watch(NodePath.dirname(statePath), () => {
      void check();
    });
    watcher.on("error", (error) => finish(Effect.die(error)));
    void check();
    return Effect.sync(() => {
      settled = true;
      watcher.close();
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "15 seconds",
      orElse: () => Effect.die("Timed out waiting for launcher update state"),
    }),
  );

const readMarker = (dbPath: string) =>
  Effect.sync(() => {
    const check = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      return String(check.prepare("SELECT value FROM marker").get()?.value ?? "");
    } finally {
      check.close();
    }
  });

const runScenario = (scenario: "commit" | "rollback") =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-generic-feed-e2e-" });
    const baseConfig = yield* ServerConfig.ServerConfig.pipe(
      Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
    );
    const archiveRoot = path.join(baseDir, "archive-root");
    const stem = `n9-${feedVersion}-linux-x64`;
    const runtimeDir = path.join(archiveRoot, stem);
    yield* fs.makeDirectory(runtimeDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(runtimeDir, "n9"),
      runtimeScript(feedVersion, scenario === "commit" ? "commit" : "rollback"),
      { mode: 0o755 },
    );
    const archivePath = path.join(baseDir, archiveName);
    yield* Effect.sync(() =>
      NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", archiveRoot, stem], {
        stdio: "pipe",
      }),
    );
    const archiveBytes = yield* fs.readFile(archivePath);
    const digest = NodeCrypto.createHash("sha256").update(archiveBytes).digest("hex");

    const server = NodeHttp.createServer((request, response) => {
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      if (pathname === "/v1.1.0/SHA256SUMS") {
        response.end(`${digest}  ${archiveName}\n`);
        return;
      }
      if (pathname === `/v1.1.0/${archiveName}`) {
        response.end(archiveBytes);
        return;
      }
      if (pathname === "/latest-release.json") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            version: feedVersion,
            databaseMigration: 143,
            releasedAt: "2026-12-14T00:00:00Z",
          }),
        );
        return;
      }
      response.statusCode = 404;
      response.end("not found");
    });
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", resolve);
        }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a TCP listener");
    }
    const origin = `http://127.0.0.1:${address.port}`;

    const dbPath = baseConfig.dbPath;
    yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
    yield* Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec("CREATE TABLE marker (value TEXT)");
      db.exec("INSERT INTO marker (value) VALUES ('before')");
      db.close();
    });
    yield* writeRuntime(fs, path, baseDir, baseVersion, "active");

    const accepted: string[] = [];
    const fakeLauncher = ServiceLauncherClient.ServiceLauncherClient.of({
      managed: true,
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      requestUpdate: ({ targetVersion }) =>
        Effect.sync(() => {
          accepted.push(targetVersion);
          return "local-update-id";
        }),
      prepareTrial: () => Effect.undefined,
    });
    const selfUpdate = yield* ServerSelfUpdate.make().pipe(
      Effect.provideService(ServiceLauncherClient.ServiceLauncherClient, fakeLauncher),
      Effect.provideService(DesktopAppUpdate.DesktopAppUpdate, {
        available: false,
        run: () => Effect.die("unexpected desktop app update run"),
        commit: () => Effect.never,
      }),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(HostProcess.Environment, {
        N9CODE_RELEASE_BASE_URL: origin,
      }),
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layer({ ...baseConfig, mode: "web" }),
          ManagedPolicy.layerTest(),
          ProcessRunner.layer,
          FetchHttpClient.layer,
        ),
      ),
    );
    const result = yield* selfUpdate.update({ targetVersion: feedVersion });
    expect(result).toEqual({
      targetVersion: feedVersion,
      method: "boot-service",
      updateId: "local-update-id",
    });
    expect(accepted).toEqual([feedVersion]);
    expect(
      yield* fs.readFileString(
        path.join(baseDir, "runtime", "versions", feedVersion, ".install-complete"),
      ),
    ).toBe(`${feedVersion}\n`);

    const statePath = path.join(baseDir, "runtime", SERVICE_STATE_FILE);
    yield* Effect.promise(() =>
      writeServiceState(statePath, {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: baseVersion,
        update: {
          id: "generic-feed-update",
          fromVersion: baseVersion,
          targetVersion: feedVersion,
          dbPath,
          status: "pending",
        },
      }),
    );
    const initialState = yield* Effect.promise(() => readServiceState(statePath));
    const launcher = new Launcher(baseDir, initialState, {
      backupSpaceProbe: {
        readFreeBytes: async () => 10 * 1024 ** 3,
        canClone: async () => false,
      },
    });
    const running = launcher.run();
    yield* Effect.gen(function* () {
      const terminal = yield* waitForTerminalUpdate(statePath);
      if (scenario === "commit") {
        expect(terminal.update?.status).toBe("committed");
        expect(terminal.activeVersion).toBe(feedVersion);
        expect(yield* readMarker(dbPath)).toBe("after-commit");
      } else {
        expect(terminal.update?.status).toBe("rolled-back");
        expect(terminal.activeVersion).toBe(baseVersion);
        expect(yield* readMarker(dbPath)).toBe("before");
      }
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      ),
    );
  });

const testLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);

it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "loopback Generic Feed update commits after checksum and preflight",
  () => runScenario("commit").pipe(Effect.scoped, Effect.provide(testLayer)),
);
it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "loopback Generic Feed trial failure rolls back and restores the SQLite snapshot",
  () => runScenario("rollback").pipe(Effect.scoped, Effect.provide(testLayer)),
);
