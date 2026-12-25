// 职责：开启「自动更新提供方」后，在机器空闲时逐个安装已检测到的提供方新版本。
// 边界与依赖：只决定「现在该不该更新、更新哪个」；排队、安装、验证与进度全部走 ProviderMaintenanceRunner。
// 核心不变量：任何未结束的 run（含等待审批、排队）存在时绝不启动更新；同一版本 24 小时内最多尝试一次。
import type { ServerProvider } from "@n9tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@n9tools/shared/nodeSqliteClient";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const CHECK_INTERVAL = Duration.minutes(5);
const RETRY_AFTER_MS = Duration.toMillis(Duration.hours(24));

/** The version to install, or null when this provider has no safe one-click update. */
function pendingVersion(provider: ServerProvider): string | null {
  const advisory = provider.versionAdvisory;
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return provider.enabled &&
    provider.installed &&
    advisory?.status === "behind_latest" &&
    advisory.canUpdate &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "queued" &&
    provider.updateState?.status !== "running"
    ? advisory.latestVersion
    : null;
}

// Unlike keep-awake, a run waiting on a person counts: its CLI is still alive, and an installer
// replaces the files under it.
export const hasUnfinishedRun = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly unfinished: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs
      WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    ) AS unfinished
  `.pipe(NodeSqliteClient.readOnly);
  return rows[0]?.unfinished === 1;
});

/** Runs until interrupted. */
export const run = Effect.fn("AutomaticProviderUpdates.run")(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const runner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const attemptedAt = new Map<string, number>();

  const updateNext = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    for (const provider of yield* registry.getProviders) {
      const version = pendingVersion(provider);
      if (version === null) continue;
      const key = `${provider.instanceId}@${version}`;
      if (now - (attemptedAt.get(key) ?? -Infinity) < RETRY_AFTER_MS) continue;
      if (yield* hasUnfinishedRun) return false;
      attemptedAt.set(key, now);
      yield* Effect.logInfo("Updating a provider automatically.", {
        provider: provider.driver,
        instanceId: provider.instanceId,
        version,
      });
      yield* runner
        .updateProvider({ provider: provider.driver, instanceId: provider.instanceId })
        .pipe(
          // The attempt is recorded, so the next provider gets its turn now.
          Effect.catch((error) =>
            Effect.logWarning("Automatic provider update failed.", { error }),
          ),
        );
      return true;
    }
    return false;
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check for provider updates.", { cause }).pipe(Effect.as(false)),
    ),
  );
  // One at a time: each update can change what the next one finds, and a run may have started.
  const sweep = updateNext.pipe(Effect.repeat({ while: (updated) => updated }));

  const changes = yield* settings.subscribeChanges;
  const current = yield* settings.getSettings;
  yield* Stream.concat(Stream.succeed(current), changes).pipe(
    Stream.map((value) => value.automaticProviderUpdates),
    Stream.changes,
    // Turning it off stops further updates; one already installing outlives this fiber.
    Stream.switchMap((enabled) =>
      enabled
        ? Stream.fromEffect(sweep.pipe(Effect.repeat(Schedule.spaced(CHECK_INTERVAL))))
        : Stream.empty,
    ),
    Stream.runDrain,
  );
}, Effect.scoped);

export const layer = Layer.effectDiscard(
  run().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Automatic provider updates stopped.", { cause }),
    ),
    forkParked,
  ),
);
