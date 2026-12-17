// 职责：N9 Harness 准入生产写入方的测试：校验、单飞、报告合并与 C11 工具门禁缓存。
// 边界：不触网络；runner 注入脚本化结果，缓存写进 Effect 临时目录。
// 不变量：非 N9 Harness 驱动被拒；子集运行不抬高既有档位；C11 结论写门禁读取的同一份文件。

import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedProviderLimits,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerSettings,
  type N9HarnessConformanceProbeId,
} from "@n9tools/contracts";
import { N9_HARNESS_DRIVER_KIND } from "@n9tools/provider-n9/settings";
import {
  readN9HarnessConformanceReport,
  n9HarnessConformanceCachePath,
  n9HarnessEndpointIdentity,
} from "@n9tools/provider-n9/server";
import {
  dynamicWorkflowAdmissionCachePath,
  dynamicWorkflowEndpointIdentityFromConfig,
  dynamicWorkflowGate,
  dynamicWorkflowModelKey,
  readDynamicWorkflowAdmission,
} from "../mcp/toolkits/dynamicWorkflow/admission.ts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as fc from "fast-check";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ProbeId,
  PROBE_IDS,
  type ProbeResult,
} from "@n9tools/harness-core/conformance/probes";

import { makeManagedProviders } from "../policy/managedProviders.ts";
import {
  type N9HarnessProbeRunOutput,
  type N9HarnessProbeRunner,
  resetN9HarnessConformanceActiveRunsForTest,
  resolveN9HarnessProbeTarget,
  runN9HarnessInstanceConformance,
} from "./n9HarnessConformance.ts";

const INSTANCE_ID = ProviderInstanceId.make("instance-harness");
const MODEL = "deepseek-flash";
const CHECKED_AT = "2026-12-13T00:00:00.000Z";

const harnessConfig = {
  enabled: true,
  baseUrl: "https://api.deepseek.com",
  protocol: "openai-chat",
  apiKey: "secret-key",
  customModels: [MODEL],
} as const;

const settingsFor = (input: {
  readonly driver?: ProviderDriverKind;
  readonly config?: unknown;
  readonly n9HarnessEnabled?: boolean;
}): Pick<ServerSettings, "n9HarnessEnabled" | "providerInstances"> => ({
  n9HarnessEnabled: input.n9HarnessEnabled ?? true,
  providerInstances: {
    [INSTANCE_ID]: {
      driver: input.driver ?? N9_HARNESS_DRIVER_KIND,
      enabled: true,
      config: input.config ?? harnessConfig,
    },
  },
});

const result = (probe: ProbeResult["probe"], verdict: ProbeResult["verdict"]): ProbeResult => ({
  probe,
  verdict,
  reason: verdict === "pass" ? "ok" : `${probe} failed`,
  durationMs: 10,
  tokens: 5,
});

const passing = (probes: ReadonlyArray<ProbeResult["probe"]>): N9HarnessProbeRunOutput => ({
  results: probes.map((probe) => result(probe, "pass")),
});

const runnerReturning =
  (output: N9HarnessProbeRunOutput): N9HarnessProbeRunner =>
  () =>
    Effect.succeed(output);

/** 线路层能诚实报告的三类结果；unobserved 既不是通过也不是失败。 */
const PROBE_OUTCOMES = ["pass", "fail", "unobserved"] as const;
type ProbeOutcome = (typeof PROBE_OUTCOMES)[number];

const outcomeArbitrary: fc.Arbitrary<
  Readonly<Partial<Record<N9HarnessConformanceProbeId, ProbeOutcome>>>
> = fc.record(
  Object.fromEntries(
    PROBE_IDS.map((probe) => [probe, fc.constantFrom(...PROBE_OUTCOMES)]),
  ) as Record<ProbeId, fc.Arbitrary<ProbeOutcome>>,
);

const run = (input: {
  readonly settings: Pick<ServerSettings, "n9HarnessEnabled" | "providerInstances">;
  readonly cacheDir: string;
  readonly runner: N9HarnessProbeRunner;
  readonly probes?: ReadonlyArray<N9HarnessConformanceProbeId>;
  readonly onCachesWritten?: Effect.Effect<void>;
}) =>
  runN9HarnessInstanceConformance({
    settings: input.settings,
    instanceId: INSTANCE_ID,
    model: MODEL,
    providerStatusCacheDir: input.cacheDir,
    runner: input.runner,
    checkedAt: CHECKED_AT,
    ...(input.probes === undefined ? {} : { probes: input.probes }),
    ...(input.onCachesWritten === undefined ? {} : { onCachesWritten: input.onCachesWritten }),
  });

/** 属性测试每次跑都得有一个能删干净的真实目录：用非 scoped 版本自己收尾。 */
const withCacheDir = <A, E>(body: (cacheDir: string) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cacheDir = yield* fs.makeTempDirectory({ prefix: "n9-conformance-" });
    return yield* body(cacheDir).pipe(
      Effect.ensuring(fs.remove(cacheDir, { recursive: true }).pipe(Effect.ignore)),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("N9 Harness conformance writer", () => {
  it.effect("rejects a non-Harness driver before running any probe", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      let called = false;
      const error = yield* run({
        settings: settingsFor({ driver: ProviderDriverKind.make("claudeAgent") }),
        cacheDir,
        runner: () => {
          called = true;
          return Effect.succeed(passing(["C1"]));
        },
      }).pipe(Effect.flip);
      assert.equal(error._tag, "N9HarnessConformanceError");
      assert.equal(error.reason, "wrong_driver");
      assert.include(error.message, "N9 Harness instances");
      assert.isFalse(called);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects an instance whose driver a managed policy excludes", () =>
    Effect.gen(function* () {
      const made = makeManagedProviders(
        {
          allowedDrivers: [ProviderDriverKind.make("codex")],
        } as ManagedProviderLimits,
        undefined,
        "darwin",
      );
      assert.equal(made._tag, "Valid");
      if (made._tag !== "Valid") return yield* Effect.die(made.reason);
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        ...settingsFor({}),
      };
      const effective = made.providers.applyLimits(settings);

      const resolved = resolveN9HarnessProbeTarget({
        settings: effective,
        instanceId: INSTANCE_ID,
        model: MODEL,
      });
      assert.isFalse(resolved.ok);
      if (!resolved.ok) assert.equal(resolved.error.reason, "disabled");

      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      let called = false;
      const error = yield* run({
        settings: effective,
        cacheDir,
        runner: () => {
          called = true;
          return Effect.succeed(passing(["C1"]));
        },
      }).pipe(Effect.flip);
      assert.equal(error.reason, "disabled");
      assert.isFalse(called);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects an unknown model and a missing endpoint", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      const missingModel = yield* runN9HarnessInstanceConformance({
        settings: settingsFor({}),
        instanceId: INSTANCE_ID,
        model: "not-configured",
        providerStatusCacheDir: cacheDir,
        runner: runnerReturning(passing(["C1"])),
      }).pipe(Effect.flip);
      assert.equal(missingModel.reason, "missing_model");

      const missingEndpoint = yield* run({
        settings: settingsFor({ config: { ...harnessConfig, baseUrl: "" } }),
        cacheDir,
        runner: runnerReturning(passing(["C1"])),
      }).pipe(Effect.flip);
      assert.equal(missingEndpoint.reason, "missing_endpoint");

      const labsOff = yield* run({
        settings: settingsFor({ n9HarnessEnabled: false }),
        cacheDir,
        runner: runnerReturning(passing(["C1"])),
      }).pipe(Effect.flip);
      assert.equal(labsOff.reason, "disabled");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("persists the merged report in the shape the readers expect", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: runnerReturning(passing(["C1", "C2", "C3"])),
        probes: ["C1", "C2", "C3"],
      });
      // A later subset cannot erase the probes it did not run, nor raise the tier.
      const second = yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: runnerReturning({ results: [result("C5", "fail")] }),
        probes: ["C5"],
      });
      assert.equal(second.tier, "B");
      assert.deepEqual(
        second.results.map((entry) => entry.probe),
        ["C1", "C2", "C3", "C5"],
      );
      assert.deepEqual(
        second.failedProbes.map((entry) => entry.probe),
        ["C5"],
      );

      const filePath = yield* n9HarnessConformanceCachePath({
        providerStatusCacheDir: cacheDir,
        instanceId: INSTANCE_ID,
      });
      const raw = JSON.parse(yield* fs.readFileString(filePath)) as {
        readonly version: number;
        readonly instanceId: string;
        readonly models: Record<
          string,
          { readonly endpoint: string; readonly report: { readonly tier: string } }
        >;
      };
      assert.equal(raw.version, 1);
      assert.equal(raw.instanceId, INSTANCE_ID);
      assert.equal(raw.models[MODEL]?.report.tier, "B");

      const endpoint = n9HarnessEndpointIdentity({
        baseUrl: harnessConfig.baseUrl,
        protocol: harnessConfig.protocol,
        model: MODEL,
      });
      const stored = yield* readN9HarnessConformanceReport({
        filePath,
        instanceId: INSTANCE_ID,
        endpoint,
        model: MODEL,
      });
      assert.equal(stored?.tier, "B");
      assert.equal(stored?.results.length, 4);
      assert.equal(stored?.checkedAt, CHECKED_AT);
      assert.equal(stored?.tokens, 20);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  // P53-1：写盘之后必须主动通知，前端开关与服务端守卫才能立刻重读同一份结论。
  it.effect("notifies once after the caches land and never for a rejected run", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      const notices = yield* Ref.make(0);
      const onCachesWritten = Ref.update(notices, (value) => value + 1);

      yield* run({
        settings: settingsFor({}),
        cacheDir,
        probes: ["C1"],
        runner: runnerReturning(passing(["C1"])),
        onCachesWritten,
      });
      assert.equal(yield* Ref.get(notices), 1);

      // 被拒的运行什么都没写，通知会把一个未变化的快照当成新结论推给客户端。
      yield* run({
        settings: settingsFor({ driver: ProviderDriverKind.make("claudeAgent") }),
        cacheDir,
        probes: ["C1"],
        runner: runnerReturning(passing(["C1"])),
        onCachesWritten,
      }).pipe(Effect.flip);
      assert.equal(yield* Ref.get(notices), 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("runs C11 through the same admission cache the tool gate reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      const bumps = yield* Ref.make(0);
      const outcome = yield* run({
        settings: settingsFor({}),
        cacheDir,
        probes: ["C11"],
        runner: runnerReturning({
          results: [],
          c11: { verdict: "pass", reason: "Script ran.", durationMs: 12, tokens: 34 },
        }),
        onCachesWritten: Ref.update(bumps, (value) => value + 1),
      });
      assert.equal(outcome.tier, null);
      assert.deepEqual(outcome.c11?.verdict, "pass");
      assert.equal(outcome.probeCount, 1);
      assert.isAtLeast(outcome.estimatedTokens, 1);
      assert.equal(yield* Ref.get(bumps), 1);

      const filePath = yield* dynamicWorkflowAdmissionCachePath({
        providerStatusCacheDir: cacheDir,
        instanceId: INSTANCE_ID,
      });
      const endpoint = n9HarnessEndpointIdentity({
        baseUrl: harnessConfig.baseUrl,
        protocol: harnessConfig.protocol,
        model: MODEL,
      });
      const entry = yield* readDynamicWorkflowAdmission({
        filePath,
        instanceId: INSTANCE_ID,
        endpoint,
        model: MODEL,
      });
      assert.equal(entry?.verdict, "pass");
      assert.equal(
        dynamicWorkflowGate({
          workflowsEnabled: true,
          driver: N9_HARNESS_DRIVER_KIND,
          verdict: entry?.verdict,
        }).admitted,
        true,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads its own C11 result with the default protocol and the thread model key", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      // No explicit protocol: the writer and the gate must both decode the schema default.
      const config = {
        enabled: true,
        baseUrl: harnessConfig.baseUrl,
        apiKey: "secret-key",
        customModels: [MODEL],
      };
      yield* run({
        settings: settingsFor({ config }),
        cacheDir,
        probes: ["C11"],
        runner: runnerReturning({
          results: [],
          c11: { verdict: "pass", reason: "Script ran.", durationMs: 12, tokens: 34 },
        }),
      });
      const filePath = yield* dynamicWorkflowAdmissionCachePath({
        providerStatusCacheDir: cacheDir,
        instanceId: INSTANCE_ID,
      });
      const endpoint = dynamicWorkflowEndpointIdentityFromConfig({ config, model: MODEL });
      assert.isDefined(endpoint);
      const entry = yield* readDynamicWorkflowAdmission({
        filePath,
        instanceId: INSTANCE_ID,
        endpoint: endpoint ?? "",
        // The thread selects the provider-visible `n9-harness/<slug>`.
        model: dynamicWorkflowModelKey(`n9-harness/${MODEL}`),
      });
      assert.equal(entry?.verdict, "pass");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("writes a failed C11 verdict so the gate stays closed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      yield* run({
        settings: settingsFor({}),
        cacheDir,
        probes: ["C11"],
        runner: runnerReturning({
          results: [],
          c11: { verdict: "fail", reason: "Preflight rejected.", durationMs: 1, tokens: 2 },
        }),
      });
      const filePath = yield* dynamicWorkflowAdmissionCachePath({
        providerStatusCacheDir: cacheDir,
        instanceId: INSTANCE_ID,
      });
      const endpoint = n9HarnessEndpointIdentity({
        baseUrl: harnessConfig.baseUrl,
        protocol: harnessConfig.protocol,
        model: MODEL,
      });
      const entry = yield* readDynamicWorkflowAdmission({
        filePath,
        instanceId: INSTANCE_ID,
        endpoint,
        model: MODEL,
      });
      assert.equal(entry?.verdict, "fail");
      assert.isFalse(
        dynamicWorkflowGate({
          workflowsEnabled: true,
          driver: N9_HARNESS_DRIVER_KIND,
          verdict: entry?.verdict,
        }).admitted,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a concurrent run for the same instance and frees the lock afterwards", () =>
    Effect.gen(function* () {
      resetN9HarnessConformanceActiveRunsForTest();
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const slowRunner: N9HarnessProbeRunner = () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);
          return passing(["C1", "C2", "C3"]);
        });
      const first = yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: slowRunner,
        probes: ["C1", "C2", "C3"],
      }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const busy = yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: runnerReturning(passing(["C1"])),
      }).pipe(Effect.flip);
      assert.equal(busy.reason, "busy");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      const after = yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: runnerReturning(passing(["C1", "C2", "C3"])),
        probes: ["C1", "C2", "C3"],
      });
      assert.equal(after.tier, "B");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps wire-unobservable C3/C8 out of results and stops at tier B", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      const outcome = yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: runnerReturning({
          results: [result("C1", "pass"), result("C2", "pass")],
          unobservedProbes: ["C3", "C8"],
        }),
        probes: ["C1", "C2", "C3", "C8"],
      });
      assert.equal(outcome.tier, "B");
      assert.deepEqual(
        outcome.results.map((entry) => entry.probe),
        ["C1", "C2"],
      );
      assert.deepEqual(outcome.failedProbes, []);
      assert.isFalse(outcome.results.some((entry) => entry.probe === "C3" || entry.probe === "C8"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("∀ wire outcomes: unobserved probes never become failures, never award tier A", async () => {
    await fc.assert(
      fc.asyncProperty(outcomeArbitrary, async (outcomes) => {
        const unobservedProbes = PROBE_IDS.filter((probe) => outcomes[probe] === "unobserved");
        const results = PROBE_IDS.flatMap((probe) =>
          outcomes[probe] === "unobserved"
            ? []
            : [result(probe, outcomes[probe] === "fail" ? "fail" : "pass")],
        );
        // fast-check 拥有用例循环，每个用例自带临时目录与完整的 NodeServices。
        // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 属性测试的每个样本都需要独立缓存目录，没有可复用的测试 layer。
        const outcome = await Effect.runPromise(
          withCacheDir((cacheDir) =>
            run({
              settings: settingsFor({}),
              cacheDir,
              runner: runnerReturning({
                results,
                ...(unobservedProbes.length === 0 ? {} : { unobservedProbes }),
              }),
            }),
          ),
        );
        if (results.length === 0) {
          // 全都没观测到：没有可定档的证据。
          assert.isNull(outcome.tier);
          return;
        }
        // 全观测全 pass 才是 Tier A；C1/C2/C3 任一失败降到 C；其余未满十项最高 B。
        const blocking = outcomes.C1 === "fail" || outcomes.C2 === "fail" || outcomes.C3 === "fail";
        const allPass = PROBE_IDS.every((probe) => outcomes[probe] === "pass");
        assert.equal(outcome.tier, blocking ? "C" : allPass ? "A" : "B");
        assert.equal(outcome.results.length, results.length);
        for (const probe of unobservedProbes) {
          assert.isFalse(outcome.results.some((entry) => entry.probe === probe));
        }
        for (const entry of outcome.results) {
          assert.equal(
            entry.verdict,
            outcomes[entry.probe] === "fail" ? "fail" : "pass",
            entry.probe,
          );
        }
      }),
      { numRuns: 40, seed: 0x4c17_9d05 },
    );
  });

  // 缺陷回归：线路层根本看不到 C3/C8，旧缓存里的 C3/C8 fail 曾把档位永久锁在 C。
  it("∀ stale results: a rerun that cannot observe C3/C8 clears their cached failures", async () => {
    await fc.assert(
      fc.asyncProperty(fc.subarray([...PROBE_IDS], { minLength: 1 }), async (previouslyFailed) => {
        const failed = new Set(previouslyFailed);
        // oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- 同一原因：每个样本必须从干净缓存目录重新写入两轮报告。
        const rerun = await Effect.runPromise(
          withCacheDir((cacheDir) =>
            Effect.gen(function* () {
              yield* run({
                settings: settingsFor({}),
                cacheDir,
                runner: runnerReturning({
                  results: PROBE_IDS.map((probe) =>
                    result(probe, failed.has(probe) ? "fail" : "pass"),
                  ),
                }),
              });
              return yield* run({
                settings: settingsFor({}),
                cacheDir,
                runner: runnerReturning({
                  results: PROBE_IDS.filter((probe) => probe !== "C3" && probe !== "C8").map(
                    (probe) => result(probe, "pass"),
                  ),
                  unobservedProbes: ["C3", "C8"],
                }),
              });
            }),
          ),
        );
        // 历史失败被本次观测结果与清理覆盖：即使失败项包含 C3/C8，也收敛到 Tier B。
        assert.equal(rerun.tier, "B");
        assert.deepEqual(
          rerun.results.map((entry) => entry.probe),
          PROBE_IDS.filter((probe) => probe !== "C3" && probe !== "C8"),
        );
      }),
      { numRuns: 24, seed: 0x5d21_c4b8 },
    );
  });

  it.effect("fills a missing requested probe result as a failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cacheDir = yield* fs.makeTempDirectoryScoped({ prefix: "n9-conformance-" });
      const outcome = yield* run({
        settings: settingsFor({}),
        cacheDir,
        runner: runnerReturning({ results: [result("C1", "pass")] }),
        probes: ["C1", "C5"],
      });
      const missing = outcome.results.find((entry) => entry.probe === "C5");
      assert.equal(missing?.verdict, "fail");
      assert.include(missing?.reason ?? "", "no result");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
