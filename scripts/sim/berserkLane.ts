#!/usr/bin/env node
// One isolated simulation lane: a scratch N9 home, its own server on its own port behind a fault
// proxy, signed in to Berserk with a pasted key, driving one matrix row and writing its verdict to
// runs/sim/<lane>/verdict.json. Run with `node --env-file=.env scripts/sim/berserkLane.ts`.
import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  GATEWAY_ACCOUNTS,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  type RoomId,
} from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as NetService from "@n9tools/shared/Net";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { Command, Flag } from "effect/cli";

import { run } from "../scenarios/shell.ts";
import { prepareHome, start } from "../scenarios/start-app.ts";
import { FaultKind, makeFaultProxy } from "./faultProxy.ts";
import {
  classify,
  isScenarioId,
  type LaneContext,
  LaneError,
  type Scenario,
  SCENARIO_IDS,
  SCENARIOS,
  type ScenarioId,
} from "./scenarios.ts";
import { connectRpc, describeFailure, issueToken, type WsClient } from "./simRpc.ts";
import { SIM_USER_MODEL } from "./simUser.ts";
import { type ErrorClass, type Verdict, VerdictJson } from "./verdict.ts";

const LANE_ID = /^[A-Za-z0-9_-]{1,48}$/u;
const SERVER_LOG_LINES = 4_000;

const encodeVerdict = Schema.encodeEffect(VerdictJson);

const decodeRuntime = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ origin: Schema.String })),
);

/** The server writes its origin beside its database once it listens; a cold start compiles first. */
const runtimeOrigin = Effect.fn("berserkLane.runtimeOrigin")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(home, "userdata", "server-runtime.json");
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeRuntime),
    Effect.map((runtime) => runtime.origin),
    Effect.retry({ schedule: Schedule.spaced("500 millis"), times: 600 }),
  );
});

interface RunningServer {
  readonly pid: number;
  readonly origin: string;
  readonly scope: Scope.Closeable;
}

/** Lane servers never see the developer's provider keys; they get the gateway key over RPC. */
const serverEnv = (input: {
  readonly host: NodeJS.ProcessEnv;
  readonly separator: string;
  readonly bin: string;
  readonly lane: string;
  readonly botsDir: string;
  readonly extra: Readonly<Record<string, string>>;
}): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(input.host)) {
    if (/_API_KEY$/iu.test(name) || name === "N9CODE_HOME" || name === "N9CODE_PORT") continue;
    env[name] = value;
  }
  const pathKey = Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = [input.bin, env[pathKey]]
    .filter((part) => part !== undefined && part !== "")
    .join(input.separator);
  return {
    ...env,
    N9_BOTS_DIR: input.botsDir,
    N9CODE_DEV_INSTANCE: input.lane,
    N9CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    N9CODE_TELEMETRY_ENABLED: "false",
    N9CODE_ENVIRONMENT_LABEL: `Sim ${input.lane}`,
    ...input.extra,
  };
};

const startServer = Effect.fn("berserkLane.startServer")(function* (input: {
  readonly repoRoot: string;
  readonly home: string;
  readonly port: number;
  readonly env: NodeJS.ProcessEnv;
  readonly log: Array<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.remove(path.join(input.home, "userdata", "server-runtime.json"), { force: true });
  const scope = yield* Scope.make();
  const child = yield* start({
    cwd: input.repoRoot,
    command: yield* HostProcess.ExecutablePath,
    args: [
      "scripts/dev-runner.ts",
      "dev:server",
      "--home-dir",
      input.home,
      "--no-seed",
      "--port",
      String(input.port),
    ],
    env: { ...input.env, N9_DEV_NO_RELOAD: "1" },
    onLine: (line) =>
      Effect.sync(() => {
        if (line.includes("pairingUrl:")) return;
        input.log.push(line);
        if (input.log.length > SERVER_LOG_LINES) input.log.shift();
      }),
  }).pipe(Scope.provide(scope));
  const exited = child.exitCode.pipe(
    Effect.flatMap((code) =>
      Effect.fail(
        new LaneError({
          stage: "setup",
          message: `The server exited with ${code} before listening.`,
        }),
      ),
    ),
  );
  const origin = yield* Effect.raceFirst(runtimeOrigin(input.home), exited).pipe(
    Effect.onError(() => Scope.close(scope, Exit.void)),
  );
  return { pid: Number(child.pid), origin, scope } satisfies RunningServer;
});

const createProject = Effect.fn("berserkLane.createProject")(function* (
  client: WsClient,
  home: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const workspace = path.join(home, "workspaces", "sim");
  yield* fs.makeDirectory(workspace, { recursive: true });
  yield* fs.writeFileString(path.join(workspace, "README.md"), "# Simulation workspace\n");
  const git = (args: ReadonlyArray<string>) => run("git", args, { cwd: workspace });
  const author = ["-c", "user.name=Sim", "-c", "user.email=sim@example.invalid"];
  yield* git(["init", "--quiet", "--initial-branch=main"]);
  yield* git(["add", "--all"]);
  yield* git([...author, "commit", "--quiet", "--message", "Initial commit"]);
  const project = yield* client["projects.mutate"]({
    type: "project.create",
    commandId: CommandId.make(yield* random.uuidV4()),
    projectId: ProjectId.make(yield* random.uuidV4()),
    title: "Sim",
    workspaceRoot: workspace,
  });
  return { id: project.id, workspace };
});

const signIn = Effect.fn("berserkLane.signIn")(function* (
  client: WsClient,
  origin: string,
  apiKey: Redacted.Redacted<string>,
) {
  const result = yield* client["server.gatewayKeyLogin"]({
    gateway: "berserk",
    origin,
    apiKey,
  }).pipe(
    Effect.mapError(
      (error) =>
        new LaneError({ stage: "login", message: `Sign-in failed: ${describeFailure(error)}` }),
    ),
  );
  if (result._tag !== "done") {
    return yield* new LaneError({ stage: "login", message: "Sign-in asked for a second factor." });
  }
  for (const group of result.configured) {
    const claude = group.instances.find((instance) => String(instance.driver) === "claudeAgent");
    if (claude === undefined) continue;
    const model =
      group.models.find((candidate) => candidate === SIM_USER_MODEL) ??
      group.models.find((candidate) => /flash/iu.test(candidate));
    if (model === undefined) continue;
    return {
      instanceId: ProviderInstanceId.make(claude.instanceId),
      model,
    } satisfies ModelSelection;
  }
  return yield* new LaneError({
    stage: "login",
    message: `No Claude Code instance with a flash model: ${result.configured.map((group) => `${group.groupName}[${group.models.length}]`).join(", ")}`,
  });
});

/** A row's own failures keep their class; anything else is charged to the lane step that failed. */
const failureOf = (
  cause: Cause.Cause<unknown>,
  stage: "setup" | "login" | "scenario",
): { readonly errorClass: ErrorClass; readonly reason: string } => {
  const error = Cause.findErrorOption(cause);
  if (Option.isNone(error)) {
    return { errorClass: "internal", reason: Cause.pretty(cause).split("\n")[0] ?? "defect" };
  }
  const classified = classify(error.value);
  return stage !== "scenario" && classified.errorClass === "rpc"
    ? { errorClass: stage, reason: classified.reason }
    : classified;
};

const asLaneError = (error: unknown) =>
  new LaneError({ stage: "setup", message: describeFailure(error) });

const excerpt = (client: WsClient, roomId: RoomId) =>
  client["rooms.timeline"]({ roomId, limit: 20 }).pipe(
    Effect.map((timeline) =>
      timeline.items.map((item) => {
        if (item.type === "notice") return `#${item.order} notice ${item.kind}: ${item.text}`;
        if (item.type === "proposal") {
          return `#${item.order} proposal ${item.delivery.kind} -> ${item.delivery.targetMemberId}`;
        }
        const text = item.text.replaceAll(/\s+/gu, " ");
        const role = item.type === "post" ? "post" : item.role;
        return `#${item.order} ${item.author.name} (${role}): ${text.slice(0, 200)}`;
      }),
    ),
    Effect.timeout("15 seconds"),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );

export interface LaneInput {
  readonly lane: string;
  readonly scenario: ScenarioId;
  readonly fault: Option.Option<FaultKind>;
  readonly keepHome: boolean;
}

export const runLane = Effect.fn("berserkLane.run")(function* (input: LaneInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const net = yield* NetService.NetService;
  const startedAt = yield* Clock.currentTimeMillis;
  const scenario: Scenario = SCENARIOS[input.scenario];
  const fault = Option.getOrElse(input.fault, () => scenario.fault);
  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const outDir = path.join(repoRoot, "runs", "sim", input.lane);
  yield* fs.makeDirectory(outDir, { recursive: true });

  const notes: Array<string> = [];
  const serverLog: Array<string> = [];
  let watched: RoomId | undefined;
  let client: WsClient | undefined;
  let clientScope: Scope.Closeable | undefined;
  let server: RunningServer | undefined;
  let stage: "setup" | "login" | "scenario" = "setup";
  const proxyScope = yield* Scope.make();
  const proxy = yield* makeFaultProxy(GATEWAY_ACCOUNTS.berserk.origin).pipe(
    Scope.provide(proxyScope),
  );
  const hostEnv = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const laneHome = path.join(NodeOS.tmpdir(), `n9lane-${input.lane}-${process.pid}`);
  const botsDir = path.join(laneHome, "n9-bots");

  const body = Effect.gen(function* () {
    const rawKey = hostEnv.DEEPSEEK_API_KEY?.trim();
    if (rawKey === undefined || rawKey === "") {
      return yield* new LaneError({ stage: "setup", message: "DEEPSEEK_API_KEY is not set." });
    }
    const apiKey = Redacted.make(rawKey);
    yield* prepareHome(laneHome);
    yield* fs.makeDirectory(botsDir, { recursive: true });
    const port = yield* net.reserveLoopbackPort();
    const env = serverEnv({
      host: hostEnv,
      separator: platform === "win32" ? ";" : ":",
      bin: path.join(laneHome, "bin"),
      lane: input.lane,
      botsDir,
      extra: scenario.serverEnv ?? {},
    });
    const boot = startServer({ repoRoot, home: laneHome, port, env, log: serverLog });
    const connect = Effect.fn("berserkLane.connect")(function* () {
      if (clientScope !== undefined) yield* Scope.close(clientScope, Exit.void);
      clientScope = yield* Scope.make();
      const token = yield* issueToken(laneHome);
      client = yield* connectRpc(server!.origin, token).pipe(Scope.provide(clientScope));
      return client;
    });
    server = yield* boot;
    notes.push(`server pid ${server.pid} at ${server.origin}`);
    const connected = yield* connect();

    stage = "login";
    const model = yield* signIn(connected, proxy.origin, apiKey);
    notes.push(`model ${model.instanceId}/${model.model}`);
    stage = "setup";
    // A room's host thread needs a default model, which a key sign-in does not choose.
    yield* connected["server.updateSettings"]({ patch: { defaultModelSelection: model } }).pipe(
      Effect.mapError(
        (error) =>
          new LaneError({ stage: "setup", message: `Default model: ${describeFailure(error)}` }),
      ),
    );
    const project = yield* createProject(connected, laneHome);

    stage = "scenario";
    const ctx: LaneContext = {
      lane: input.lane,
      home: laneHome,
      botsDir,
      repoRoot,
      rpc: () => client!,
      connectAs: (scopes) =>
        Effect.flatMap(issueToken(laneHome, scopes), (token) =>
          connectRpc(server!.origin, token),
        ).pipe(Effect.mapError(asLaneError)),
      restartServer: Effect.gen(function* () {
        notes.push(`restart: killing server pid ${server!.pid}`);
        yield* Scope.close(server!.scope, Exit.void);
        server = yield* boot;
        notes.push(`restart: server pid ${server.pid}`);
        yield* connect();
      }).pipe(Effect.mapError(asLaneError)),
      proxy,
      fault,
      model,
      project,
      apiKey,
      watchRoom: (roomId) => {
        watched = roomId;
      },
      note: (line) => {
        notes.push(line);
      },
    };
    yield* Effect.scoped(scenario.run(ctx));
  });

  const exit = yield* Effect.exit(body);
  const timelineExcerpt =
    client !== undefined && watched !== undefined ? yield* excerpt(client, watched) : [];
  if (clientScope !== undefined) yield* Scope.close(clientScope, Exit.void);
  if (server !== undefined) yield* Scope.close(server.scope, Exit.void);
  const proxyStats = yield* proxy.stats;
  yield* Scope.close(proxyScope, Exit.void);

  const failure = Exit.isFailure(exit) ? failureOf(exit.cause, stage) : undefined;
  const verdict: Verdict = {
    scenario: input.scenario,
    lane: input.lane,
    pass: failure === undefined,
    skipped: failure?.errorClass === "feature-missing",
    reason: failure?.reason ?? scenario.title,
    errorClass: failure?.errorClass ?? null,
    fault,
    timelineExcerpt,
    notes,
    proxy: proxyStats,
    durationMs: (yield* Clock.currentTimeMillis) - startedAt,
  };
  yield* fs.writeFileString(path.join(outDir, "server.log"), `${serverLog.join("\n")}\n`);
  yield* fs.writeFileString(path.join(outDir, "verdict.json"), yield* encodeVerdict(verdict));
  if (!input.keepHome) {
    yield* fs.remove(laneHome, { recursive: true, force: true }).pipe(Effect.ignore);
  }
  return verdict;
});

const command = Command.make(
  "berserk-lane",
  {
    lane: Flag.String("lane").pipe(
      Flag.withSchema(Schema.String.check(Schema.isPattern(LANE_ID))),
      Flag.withDescription("Lane id: names the output folder and the scratch home."),
    ),
    scenario: Flag.String("scenario").pipe(
      Flag.withDescription(`Matrix row: ${SCENARIO_IDS.join(", ")}.`),
    ),
    fault: Flag.Literals("fault", FaultKind.literals).pipe(
      Flag.withDescription("Fault the proxy injects instead of the row's own."),
      Flag.optional,
    ),
    keepHome: Flag.Boolean("keep-home").pipe(
      Flag.withDescription("Keep the scratch home for inspection."),
      Flag.withDefault(false),
    ),
  },
  (input) =>
    Effect.gen(function* () {
      if (!isScenarioId(input.scenario)) {
        return yield* new LaneError({
          stage: "setup",
          message: `Unknown scenario ${input.scenario}; known: ${SCENARIO_IDS.join(", ")}.`,
        });
      }
      const verdict = yield* runLane({ ...input, scenario: input.scenario });
      process.exitCode = verdict.pass || verdict.skipped ? 0 : 1;
    }),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide([NodeServices.layer, NodeCrypto.layer, NetService.layer]),
    NodeRuntime.runMain,
  );
}
