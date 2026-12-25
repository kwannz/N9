// 职责：验证自动更新只在机器空闲、开关打开、版本可安全安装时启动，并限制重试。
// 边界与依赖：真实内存 SQLite 与设置服务；执行器与提供方列表为替身，不会真的安装。
// 核心不变量：任一未结束状态的 run 都必须挡住更新，等待审批也不例外。
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  OrchestrationV2RunStatus,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerProviderUpdateError,
  type ServerSettings,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as AutomaticProviderUpdates from "./AutomaticProviderUpdates.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const at = "2026-12-24T00:00:00.000Z";

const outdated = (id: string, extra: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: at,
  models: [],
  slashCommands: [],
  skills: [],
  versionAdvisory: {
    status: "behind_latest",
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    updateCommand: null,
    canUpdate: true,
    checkedAt: at,
    message: null,
  },
  ...extra,
});

/** A machine whose updates always fail, so every provider stays outdated. */
const machine = (
  providers: ReadonlyArray<ServerProvider>,
  updated: Queue.Queue<string>,
  settings: Stream.Stream<ServerSettings>,
) =>
  Layer.mergeAll(
    Layer.effect(
      ServerSettingsService.ServerSettingsService,
      Effect.map(ServerSettingsService.ServerSettingsService, (service) => ({
        ...service,
        subscribeChanges: Effect.succeed(settings),
      })),
    ).pipe(Layer.provide(ServerSettingsService.layerTest())),
    Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
        ...registry,
        getProviders: Effect.succeed(providers),
      })),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty)),
    Layer.succeed(ProviderMaintenanceRunner.ProviderMaintenanceRunner, {
      updateProvider: (target) => {
        const provider = typeof target === "string" ? target : target.provider;
        return Queue.offer(updated, provider).pipe(
          Effect.andThen(new ServerProviderUpdateError({ provider, reason: "offline" })),
        );
      },
    }),
  );

const automatic = (automaticProviderUpdates: boolean): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  automaticProviderUpdates,
});

it.effect("installs each safe update once a day and skips the rest", () =>
  Effect.gen(function* () {
    const updated = yield* Queue.unbounded<string>();
    const advisory = outdated("x").versionAdvisory!;
    const providers = [
      outdated("codex"),
      outdated("off", { enabled: false }),
      outdated("manual", { versionAdvisory: { ...advisory, canUpdate: false } }),
      outdated("current", { versionAdvisory: { ...advisory, status: "current" } }),
      outdated("broken", {
        compatibilityAdvisory: {
          status: "supported",
          latestVersionStatus: "broken",
          message: null,
          recommendedVersion: null,
          recommendedRange: null,
        },
      }),
      outdated("opencode"),
    ];
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped(AutomaticProviderUpdates.run());
      expect([yield* Queue.take(updated), yield* Queue.take(updated)]).toEqual([
        "codex",
        "opencode",
      ]);
      yield* TestClock.adjust("23 hours");
      expect(yield* Queue.size(updated)).toBe(0);
      yield* TestClock.adjust("2 hours");
      expect([yield* Queue.take(updated), yield* Queue.take(updated)]).toEqual([
        "codex",
        "opencode",
      ]);
    }).pipe(Effect.provide(machine(providers, updated, Stream.succeed(automatic(true)))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("holds updates back for every run that has not ended", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ended = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];
    expect(yield* AutomaticProviderUpdates.hasUnfinishedRun).toBe(false);
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES ('run-1', 'thread-1', 1, 'codex', 'queued', ${at}, '{}')
    `;
    for (const status of OrchestrationV2RunStatus.literals) {
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status}`;
      expect([status, yield* AutomaticProviderUpdates.hasUnfinishedRun]).toEqual([
        status,
        !ended.includes(status),
      ]);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("is off by default and follows the setting without a restart", () =>
  Effect.gen(function* () {
    const updated = yield* Queue.unbounded<string>();
    const settings = yield* Queue.unbounded<ServerSettings>();
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped(AutomaticProviderUpdates.run());
      yield* TestClock.adjust("1 hour");
      expect(yield* Queue.size(updated)).toBe(0);
      yield* Queue.offer(settings, automatic(true));
      expect(yield* Queue.take(updated)).toBe("codex");
      yield* Queue.offer(settings, automatic(false));
      yield* TestClock.adjust("48 hours");
      expect(yield* Queue.size(updated)).toBe(0);
    }).pipe(Effect.provide(machine([outdated("codex")], updated, Stream.fromQueue(settings))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
