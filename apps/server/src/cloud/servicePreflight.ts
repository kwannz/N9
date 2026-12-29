// oxlint-disable effecttsgo/node-builtin-import -- read synchronously by the preflight subprocess.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { cliInstallVersionCommand } from "@n9tools/shared/cliRelease";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import packageJson from "../../package.json" with { type: "json" };
import { recordedMigrations } from "../persistence/databaseMigrationHead.ts";
import { FORK_MIGRATIONS_TABLE, forkMigrationManifest } from "../persistence/ForkMigrations.ts";
import {
  HARNESS_MIGRATIONS_TABLE,
  classifyLegacyHarnessForkRows,
  harnessMigrationManifest,
} from "../persistence/HarnessMigrations.ts";
import { checkMigrationHistory } from "../persistence/Migrations.ts";
import type * as ProcessRunner from "../processRunner.ts";
import {
  pinnedRuntimeCommand,
  PinnedRuntimeInstallError,
  type PinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
} from "./pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  isSupportedLauncherProtocol,
  SERVICE_LAUNCHER_PROTOCOL,
  type SupportedLauncherProtocol,
} from "./serviceProtocol.ts";

// A staged runtime's cold start can take over a minute on a loaded, swapping host.
const PREFLIGHT_TIMEOUT = Duration.minutes(3);
const decodePreflightJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export type ServicePreflightResult =
  | {
      readonly status: "ready";
      readonly version: string;
      /** The launcher protocol the server named; it accepts no other in reply. */
      readonly launcherProtocol: SupportedLauncherProtocol;
    }
  | {
      readonly status: "blocked";
      readonly version: string;
      readonly reason: string;
    };

function validateManifestLedger(
  rows: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  manifest: ReadonlyArray<readonly [id: number, name: string]>,
  label: "fork" | "harness",
): { readonly reason?: string } {
  if (rows.length === 0) return {};
  const maxManifestId = Math.max(...manifest.map(([id]) => id));
  const future = rows.findLast((row) => row.id > maxManifestId);
  if (future !== undefined) {
    return {
      reason: `This N9 build does not support database ${label} migration ${future.id}_${future.name}. Its latest ${label} migration is ${maxManifestId}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }
  const recorded = new Map(rows.map((row) => [row.id, row.name]));
  const maxRecorded = Math.max(0, ...recorded.keys());
  for (const [id, name] of manifest) {
    if (id > maxRecorded) continue;
    const actual = recorded.get(id);
    if (actual !== name) {
      return {
        reason: `This database's ${label} migration history would skip ${id}_${name} (recorded: ${actual ?? "nothing"}). Start the build that wrote it, or report this ${label} migration history so an upgrade path can be added.`,
      };
    }
  }
  return {};
}

function checkForkMigrationHistory(databasePath: string): { readonly reason?: string } {
  const ledgerPath = NodeFS.existsSync(databasePath)
    ? databasePath
    : NodePath.basename(databasePath) === "statev2.sqlite"
      ? NodePath.join(NodePath.dirname(databasePath), "state.sqlite")
      : undefined;
  if (ledgerPath === undefined || !NodeFS.existsSync(ledgerPath)) return {};
  let db: NodeSqlite.DatabaseSync;
  try {
    db = new NodeSqlite.DatabaseSync(ledgerPath, { readOnly: true });
  } catch {
    return {};
  }
  try {
    const forkTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(FORK_MIGRATIONS_TABLE);
    const harnessTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(HARNESS_MIGRATIONS_TABLE);

    const forkRows =
      forkTable === undefined
        ? []
        : db
            .prepare(
              `SELECT migration_id, name FROM ${FORK_MIGRATIONS_TABLE} ORDER BY migration_id`,
            )
            .all()
            .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));

    const harnessTableExists = harnessTable !== undefined;
    const legacy = classifyLegacyHarnessForkRows(forkRows, harnessTableExists);
    if (legacy.kind === "invalid") {
      return { reason: legacy.reason };
    }
    if (legacy.kind === "legacy_ready") {
      const forkResult = validateManifestLedger(
        legacy.forkRowsBeforeSplit,
        forkMigrationManifest,
        "fork",
      );
      if (forkResult.reason !== undefined) return forkResult;
      return validateManifestLedger(
        legacy.legacyHarnessRows.map((row) => ({ id: row.id, name: row.harnessName })),
        harnessMigrationManifest,
        "harness",
      );
    }

    const forkResult = validateManifestLedger(forkRows, forkMigrationManifest, "fork");
    if (forkResult.reason !== undefined) return forkResult;

    if (harnessTableExists) {
      const harnessRows = db
        .prepare(`SELECT migration_id, name FROM ${HARNESS_MIGRATIONS_TABLE} ORDER BY migration_id`)
        .all()
        .map((row) => ({ id: Number(row.migration_id), name: String(row.name) }));
      const harnessResult = validateManifestLedger(
        harnessRows,
        harnessMigrationManifest,
        "harness",
      );
      if (harnessResult.reason !== undefined) return harnessResult;
    }

    return {};
  } catch {
    return {
      reason:
        "Could not read this database's fork migration history to confirm this build supports it.",
    };
  } finally {
    try {
      db.close();
    } catch {
      // A read-only handle has nothing to flush; the result above already stands.
    }
  }
}

export function runServicePreflight(input: {
  readonly databasePath: string;
  readonly launcherProtocol: number;
  readonly version?: string;
}): ServicePreflightResult {
  const version = input.version ?? packageJson.version;
  const { launcherProtocol } = input;
  if (!isSupportedLauncherProtocol(launcherProtocol)) {
    return {
      status: "blocked",
      version,
      // A stale `n9` earlier on PATH (an old npm/nvm global) makes `n9 service install`
      // reinstall itself and report success, so name the exact install and the path check.
      reason: [
        `The installed service launcher speaks protocol ${launcherProtocol}, but N9 ${version} requires protocol ${SERVICE_LAUNCHER_PROTOCOL}.`,
        `On the server machine, install this exact CLI: \`${cliInstallVersionCommand(version)}\`.`,
        `Check that \`n9 --version\` prints ${version} and that \`which -a n9\` lists no older n9 (such as an npm or nvm install) first, then run \`~/.local/bin/n9 service install\` (the installer's default path).`,
        "Updating the desktop app does not update this CLI, and `n9 service update` only repairs the service with whichever CLI runs it.",
      ].join(" "),
    };
  }

  const recorded = recordedMigrations(input.databasePath);
  if (recorded === null) {
    return {
      status: "blocked",
      version,
      reason: `Could not read this database to confirm N9 ${version} supports it.`,
    };
  }
  if ("message" in recorded) return { status: "blocked", version, reason: recorded.message };
  const { reason } = checkMigrationHistory(recorded);
  if (reason) return { status: "blocked", version, reason };
  const forkHistory = checkForkMigrationHistory(input.databasePath);
  if (forkHistory.reason !== undefined) {
    return { status: "blocked", version, reason: forkHistory.reason };
  }

  return { status: "ready", version, launcherProtocol };
}

function decodeServicePreflightResult(
  value: unknown,
  launcherProtocol: SupportedLauncherProtocol,
): ServicePreflightResult | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (
    record.status === "ready" &&
    record.launcherProtocol === launcherProtocol &&
    typeof record.version === "string"
  ) {
    return { status: "ready", version: record.version, launcherProtocol };
  }
  if (
    record.status === "blocked" &&
    typeof record.version === "string" &&
    typeof record.reason === "string"
  ) {
    return { status: "blocked", version: record.version, reason: record.reason };
  }
  return undefined;
}

/** Asks a staged runtime whether it can run on this database under this launcher protocol. */
export const runStagedServicePreflight = Effect.fn("cloud.service_preflight.run_staged")(
  function* (input: {
    readonly runner: ProcessRunner.ProcessRunner["Service"];
    readonly runtime: PinnedRuntimePaths;
    readonly targetVersion: string;
    readonly databasePath: string;
    readonly launcherProtocol?: SupportedLauncherProtocol;
  }) {
    // Local installs bring their own launcher. Older builds may predate protocol 4,
    // but every stable release since 0.0.43 accepts 3.
    const launcherProtocol =
      input.launcherProtocol ??
      (compareExactServiceVersions(input.targetVersion, packageJson.version) < 0
        ? 3
        : SERVICE_LAUNCHER_PROTOCOL);
    const step = "running the staged service preflight";
    const command = pinnedRuntimeCommand(input.runtime);
    const result = yield* input.runner
      .run({
        command: command.command,
        args: [
          ...command.args,
          "__service-preflight",
          "--database-path",
          input.databasePath,
          "--launcher-protocol",
          String(launcherProtocol),
        ],
        timeout: PREFLIGHT_TIMEOUT,
      })
      .pipe(Effect.mapError((cause) => new PinnedRuntimeInstallError({ step, cause })));
    if (result.code !== 0) {
      return yield* new PinnedRuntimeInstallError({
        step,
        exitCode: Number(result.code),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    }
    const parsed = yield* decodePreflightJson(result.stdout.trim()).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "decoding the staged service preflight", cause }),
      ),
    );
    const preflight = decodeServicePreflightResult(parsed, launcherProtocol);
    if (preflight === undefined || preflight.version !== input.targetVersion) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the staged service preflight",
      });
    }
    if (preflight.status === "blocked") {
      return yield* new PinnedRuntimePreflightBlockedError({
        version: input.targetVersion,
        reason: preflight.reason,
      });
    }
  },
);
