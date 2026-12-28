// 职责：把内部使用事件换成白名单字段，攒批发给当前登录的 Berserk 网关（OTLP/HTTP JSON 日志，`<网关>/v1/logs`），用用户自己的 Key。
// 边界：字段只由 telemetryFields.ts 决定；不发给任何别的地址；桌面、命令行与网页共用这一个发送处和同一项设置。
// 不变量：只有“开关开着且已答复过当前版本的提示”才发送，两项每次发送前都从磁盘重读；任一不满足即清空队列；
// 失败的一批直接丢弃、不重试；队列有上限；关闭动作本身不触发发送，退出时的最后一次发送受同样条件约束。
import { TELEMETRY_NOTICE_VERSION, type ServerSettings } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { isRelayTracingEnabled } from "@n9tools/shared/otelEnvironment";
import { N9_PRODUCT_ANALYTICS_ENABLED } from "@n9tools/shared/personalBuild";
import * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerConfig from "../config.ts";
import { gatewayCredential } from "../gateway/gatewayCredential.ts";
import { gatewayGroupsOf } from "../gateway/gatewayInstances.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { telemetryBody, telemetryRecord, type TelemetryRecord } from "./telemetryFields.ts";

const FLUSH_INTERVAL = "2 minutes";
/** With no network the newest events are kept and nothing more is held. */
export const MAX_QUEUED = 200;
const SEND_TIMEOUT = "10 seconds";
// Quit and restart wait for this flush; events it cannot send in time are dropped.
const SHUTDOWN_FLUSH_TIMEOUT = "1 second";
/** A gateway without the route, or one that refuses the key, is left alone for a day. */
const REFUSED_PAUSE_MS = 24 * 60 * 60_000;

/** True unless the environment or CI switches telemetry off; those users are not asked either. */
export const environmentAllowsTelemetry = (env: Readonly<Record<string, string | undefined>>) =>
  N9_PRODUCT_ANALYTICS_ENABLED &&
  // The login shell may still set an opt-out, so wait until its environment is known.
  env.N9CODE_DESKTOP_SHELL_DISCOVERY_PENDING !== "1" &&
  isRelayTracingEnabled(env);

/** Whether the environment allows product analytics to be offered and sent. */
export function isProductAnalyticsConfigured(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return environmentAllowsTelemetry(env);
}

const consented = (settings: ServerSettings) =>
  settings.productAnalyticsEnabled && settings.telemetryNoticeSeen >= TELEMETRY_NOTICE_VERSION;

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** Whether the event was queued; false when telemetry is off or the event is not on the list. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      options?: { readonly anonymous?: boolean },
    ) => Effect.Effect<boolean>;
    readonly flush: Effect.Effect<void>;
  }
>()("n9/telemetry/AnalyticsService") {}

/** @public */
export const make = Effect.gen(function* () {
  const hostEnvironment = yield* HostProcess.Environment;
  const platform = yield* HostProcess.Platform;
  const settings = yield* ServerSettingsModule.ServerSettingsService;
  const secrets = yield* SecretResolver.SecretResolver;
  const httpClient = yield* HttpClient.HttpClient;
  const policyAllows =
    ManagedPolicy.deniedBy(yield* ManagedPolicy.ManagedPolicy, "telemetry") === undefined;
  const disk = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | ManagedPolicy.ManagedPolicy
  >();
  const allowed = () => policyAllows && environmentAllowsTelemetry(hostEnvironment);
  const source = { version: packageJson.version, channel: ServerConfig.telemetryChannel, platform };

  /** `instanceId` is the provider instance a chat ran on; it is never sent. */
  let queue: ReadonlyArray<{ readonly entry: TelemetryRecord; readonly instanceId: unknown }> = [];
  /** When an address may be tried again with a key it refused. Held in memory only. */
  const pausedUntil = new Map<string, number>();

  /**
   * What to send, by the enabled Berserk key it goes out with. A chat goes out with the key it ran
   * on, or the gateway could not match its request id; everything else with the first one.
   */
  const batches = Effect.fn("AnalyticsService.batches")(function* (waiting: typeof queue) {
    const { providerInstances } = yield* settings.getSettings;
    const groups = gatewayGroupsOf("berserk", providerInstances).filter((group) => group.enabled);
    const byGroup = Map.groupBy(
      waiting,
      ({ instanceId }) =>
        groups.find((group) => group.instances.some(([id]) => id === instanceId)) ?? groups[0],
    );
    return yield* Effect.forEach([...byGroup], ([group, items]) =>
      group === undefined
        ? Effect.succeed([])
        : Effect.map(gatewayCredential(secrets, group), (to) =>
            to === undefined ? [] : [{ to, entries: items.map((item) => item.entry) }],
          ),
    ).pipe(Effect.map((all) => all.flat()));
  });

  const lock = yield* Semaphore.make(1);
  const flush = Effect.gen(function* () {
    if (queue.length === 0) return;
    const waiting = queue;
    queue = [];
    // Another N9 process on this machine may have turned it off, so memory is not enough.
    const onDisk = yield* ServerSettingsModule.readServerSettingsFromDisk.pipe(
      Effect.provideContext(disk),
    );
    const now = yield* Clock.currentTimeMillis;
    if (!allowed() || !consented(onDisk)) return;
    for (const { to, entries } of yield* batches(waiting)) {
      const account = `${to.origin}\n${to.apiKey}`;
      if (now < (pausedUntil.get(account) ?? 0)) continue;
      const response = yield* HttpClientRequest.post(`${to.origin}/v1/logs`, {
        headers: { authorization: `Bearer ${to.apiKey}` },
      }).pipe(
        HttpClientRequest.bodyJson(telemetryBody(source, entries)),
        Effect.flatMap(httpClient.execute),
        Effect.timeout(SEND_TIMEOUT),
      );
      if (response.status === 401 || response.status === 404) {
        pausedUntil.set(account, now + REFUSED_PAUSE_MS);
      }
    }
  }).pipe(
    // The batch is already off the queue: a failure drops it, so an outage never builds up.
    Effect.catchCause(() => Effect.logDebug("Dropped a telemetry batch that could not be sent")),
    Effect.withTracerEnabled(false),
    lock.withPermit,
  );

  const record: AnalyticsService["Service"]["record"] = Effect.fn("AnalyticsService.record")(
    function* (event, properties) {
      const entry = telemetryRecord(event, properties);
      if (entry === null || !allowed()) return false;
      const on = yield* settings.getSettings.pipe(
        Effect.map(consented),
        Effect.orElseSucceed(() => false),
      );
      if (!on) return false;
      queue = [...queue, { entry, instanceId: properties?.instanceId }].slice(-MAX_QUEUED);
      return true;
    },
  );

  yield* (yield* settings.subscribeChanges).pipe(
    Stream.runForEach((current) =>
      Effect.sync(() => {
        if (!consented(current)) queue = [];
      }),
    ),
    Effect.forkScoped,
  );
  yield* Effect.forever(Effect.sleep(FLUSH_INTERVAL).pipe(Effect.andThen(flush)), {
    disableYield: true,
  }).pipe(Effect.forkScoped);
  yield* Effect.addFinalizer(() =>
    flush.pipe(Effect.timeout(SHUTDOWN_FLUSH_TIMEOUT), Effect.ignore),
  );

  return AnalyticsService.of({ record, flush });
});

export const layer = Layer.effect(AnalyticsService, make);
