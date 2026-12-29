// 职责：实现 n9 的根命令、start 与 serve：解析配置、启动服务器，并把不兼容的数据库转成专用退出码。
// 边界：由 binCli.ts 按需加载；server.ts 与数据库维护模块只在真正启动时才 import。
// 不变量：本文件不能叫 server.ts，否则会多打出一个 dist/server-*.mjs，而 scripts/lib/server-compile-cache.ts 只接受一个。
import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, GlobalFlag } from "effect/cli";
import * as CliError from "effect/cli/CliError";
import * as HttpServerError from "effect/http/HttpServerError";
import * as Migrator from "effect/sql/Migrator";

import { awaitServiceLauncherStop } from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import { stopOnLauncherLoss } from "../launcherWatch.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as AutomaticPort from "./automaticPort.ts";
import {
  type CliServerFlags,
  normalizeServerCwdArgument,
  resolveServerConfig,
  sharedServerCommandFlags,
} from "./config.ts";

const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

class IncompatibleDatabaseError extends Schema.TaggedError<IncompatibleDatabaseError>()(
  "IncompatibleDatabaseError",
  { cause: Schema.Defect() },
) {
  override readonly [Runtime.errorExitCode] = SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE;
  override get message() {
    return "This build cannot use the database's migration history.";
  }
}

/** Turns a refused migration history into the exit code that stops the desktop's restart loop. */
export const refuseIncompatibleDatabase = <A, E, R>(run: Effect.Effect<A, E, R>) =>
  Effect.catchCause(run, (cause): Effect.Effect<never, E | IncompatibleDatabaseError> => {
    const error = Cause.squash(cause);
    const refused =
      error instanceof Migrator.MigrationError
        ? error.kind === "BadState"
        : // ForkMigrations.ts and HarnessMigrations.ts report mismatched ledgers as defects, known only by message.
          error instanceof Error &&
          (error.message.startsWith("分支迁移账本") ||
            error.message.startsWith("Harness 迁移账本"));
    return refused
      ? Effect.fail(new IncompatibleDatabaseError({ cause: error }))
      : Effect.failCause(cause);
  });

const isPortInUse = (error: unknown): error is HttpServerError.ServeError =>
  error instanceof HttpServerError.ServeError &&
  Predicate.hasProperty(error.cause, "code") &&
  error.cause.code === "EADDRINUSE";

// Untraced: a span that lasts the whole process would parent everything the server does.
const runServerCommand = Effect.fnUntraced(function* (
  flags: CliServerFlags,
  options?: {
    readonly startupPresentation?: ServerConfig.StartupPresentation;
    readonly forceAutoBootstrapProjectFromCwd?: boolean;
    readonly rejectRunningServer?: boolean;
  },
) {
  // Before config resolution, which claims a port and creates directories.
  const [{ runServer }, DatabaseMaintenance] = yield* Effect.promise(() =>
    Promise.all([import("../server.ts"), import("../persistence/DatabaseMaintenance.ts")]),
  );
  const logLevel = yield* GlobalFlag.LogLevel;
  const selectAutomaticPort = yield* AutomaticPort.make.pipe(Effect.provide(ProcessRunner.layer));
  const config = yield* resolveServerConfig(flags, logLevel, {
    ...options,
    selectAutomaticPort: (preferred, host) =>
      selectAutomaticPort(preferred, host).pipe(
        Effect.tap((port) =>
          port === preferred
            ? Effect.void
            : Effect.logWarning(
                `Another program uses port ${preferred}, so N9 listens on ${port}. Devices paired with this machine still look for it on ${preferred}: free that port and restart N9, or set N9_PORT to a fixed one.`,
              ),
        ),
      ),
  });
  const run = Effect.raceFirst(
    runServer.pipe(
      Effect.provideService(ServerConfig.ServerConfig, config),
      Effect.catchIf(isPortInUse, (cause) =>
        Effect.fail(
          new CliError.UserError({
            cause,
            userMessage: `Port ${config.port} is already in use. Stop the program that uses it, or pass another --port.`,
          }),
        ),
      ),
    ),
    awaitServiceLauncherStop().pipe(Effect.andThen(Effect.interrupt)),
  ).pipe(
    // Settings' Reclaim stops the server; repair once the database is closed, before the restart.
    Effect.ensuring(
      DatabaseMaintenance.runRequestedReclaim(config.dbPath).pipe(
        Effect.provide(DatabaseMaintenance.layer),
      ),
    ),
  );
  if (config.mode !== "desktop" || config.desktopBootstrapToken === undefined) return yield* run;
  return yield* refuseIncompatibleDatabase(stopOnLauncherLoss(run));
});

export const runDefaultServerCommand = Effect.fnUntraced(function* (flags: CliServerFlags) {
  if (Option.isSome(flags.cwd)) {
    const cwd = yield* normalizeServerCwdArgument(flags.cwd.value);
    const fs = yield* FileSystem.FileSystem;
    const platform = yield* HostProcess.Platform;
    const explicitPath =
      cwd === "." ||
      cwd === ".." ||
      cwd === "~" ||
      /[/\\]/.test(cwd) ||
      (platform === "win32" && /^[a-z]:/i.test(cwd));
    if (!explicitPath && (!(yield* fs.exists(cwd)) || (yield* fs.stat(cwd)).type !== "Directory")) {
      return yield* new CliError.UserError({
        cause: cwd,
        userMessage: `Unknown command ${yield* encodeCommand(cwd)}. Use "n9 --help" for commands or an explicit path such as "n9 ./my-project" for a new directory.`,
      });
    }
  }
  return yield* runServerCommand(flags, { rejectRunningServer: true });
});

export const startCommand = Command.make("start", { ...sharedServerCommandFlags }).pipe(
  Command.withDescription("Same as `n9`."),
  Command.unlisted,
  Command.withHandler((flags) => runServerCommand(flags, { rejectRunningServer: true })),
);

// Serve never bootstraps a project, so it does not offer the flag that asks for one.
const { autoBootstrapProjectFromCwd: _, ...serveCommandFlags } = sharedServerCommandFlags;

export const serveCommand = Command.make("serve", serveCommandFlags).pipe(
  Command.withShortDescription("Run N9 in this terminal, with no browser."),
  Command.withDescription(
    "Run N9 in this terminal without opening a browser, and print pairing details. The background service runs this too, without printing them: pair with `n9 pair`. To set up access from your other devices, run `n9 up`.",
  ),
  Command.withHandler((flags) =>
    runServerCommand(
      { ...flags, autoBootstrapProjectFromCwd: Option.none() },
      {
        startupPresentation: "headless",
        forceAutoBootstrapProjectFromCwd: false,
      },
    ),
  ),
);
