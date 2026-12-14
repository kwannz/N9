// 职责：T4 Harness 准入测试的生产写入方：校验实例、单飞、合并既有报告、写准入与 C11 缓存。
// 边界：只编排；探针执行由注入的 runner 完成，端点协议与 C11 判分在各自的模块。
// 不变量：同一实例同时只允许一轮；子集运行与已存结果合并后再定档；C11 写工具门禁读取的同一份缓存。

import {
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerSettings,
  T4HarnessConformanceError,
  type T4HarnessConformanceProbeId,
  type T4HarnessConformanceRunResult,
  resolveProviderInstanceEnabled,
} from "@t4tools/contracts";
import {
  C11_PROBE_ID,
  type DynamicWorkflowProbeVerdict,
} from "@t4tools/harness-core/conformance/dynamicWorkflow";
import {
  type ProbeId,
  type ProbeResult,
  PROBE_IDS,
} from "@t4tools/harness-core/conformance/probes";
import { failedProbes, tierFromResults } from "@t4tools/harness-core/conformance/tiering";
import {
  modelsConfigApiKey,
  readT4HarnessConformanceReport,
  t4HarnessAdmissionCachePath,
  t4HarnessConformanceCachePath,
  t4HarnessEndpointIdentity,
  writeT4HarnessAdmissionEntry,
  writeT4HarnessConformanceReport,
  type T4HarnessConformanceReport,
} from "@t4tools/provider-t4/server";
import { T4_HARNESS_DRIVER_KIND, T4HarnessSettings } from "@t4tools/provider-t4/settings";
import { readCustomModelEntries } from "@t4tools/shared/model";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeHarnessSettings = Schema.decodeUnknownOption(T4HarnessSettings);

const T4_HARNESS_CONFORMANCE_PROBE_IDS: ReadonlyArray<T4HarnessConformanceProbeId> = [
  ...PROBE_IDS,
  C11_PROBE_ID,
];

/** 只把 C1–C10 交给 provider-t4 的探针运行器；C11 单独执行。 */
export const isConformanceProbeId = (probe: T4HarnessConformanceProbeId): probe is ProbeId =>
  (PROBE_IDS as ReadonlyArray<string>).includes(probe);

function estimateT4HarnessProbeTokens(probes: ReadonlyArray<T4HarnessConformanceProbeId>): number {
  return probes.reduce((total, probe) => {
    if (probe === C11_PROBE_ID) return total + 6_000;
    if (probe === "C6") return total + 3_000;
    if (probe === "C8") return total;
    return total + 800;
  }, 0);
}

export interface T4HarnessProbeTarget {
  readonly instanceId: ProviderInstanceId;
  readonly baseUrl: string;
  readonly protocol: string;
  readonly model: string;
  readonly apiKey: string | undefined;
}

export interface T4HarnessProbeRunOutput {
  /** C1–C10 中实际运行的探针结果。 */
  readonly results: ReadonlyArray<ProbeResult>;
  /** 线路层看不到的探针（C3/C8）：既不是通过也不是失败，不填失败结果。 */
  readonly unobservedProbes?: ReadonlyArray<ProbeId> | undefined;
  readonly c11?:
    | {
        readonly verdict: DynamicWorkflowProbeVerdict;
        readonly reason: string;
        readonly durationMs: number;
        readonly tokens: number;
      }
    | undefined;
}

export type T4HarnessProbeRunner = (input: {
  readonly target: T4HarnessProbeTarget;
  readonly probes: ReadonlyArray<T4HarnessConformanceProbeId>;
}) => Effect.Effect<T4HarnessProbeRunOutput, T4HarnessConformanceError>;

const fail = (
  reason: T4HarnessConformanceError["reason"],
  message: string,
): T4HarnessConformanceError => new T4HarnessConformanceError({ reason, message });

const isT4HarnessConformanceError = Schema.is(T4HarnessConformanceError);

type T4HarnessTargetResolution =
  | {
      readonly ok: true;
      readonly target: T4HarnessProbeTarget;
      /** Same identity builder and decoded defaults the MCP gate uses. */
      readonly endpoint: string;
    }
  | { readonly ok: false; readonly error: T4HarnessConformanceError };

/**
 * 解析一个 T4 Harness 实例的端点身份。非 T4 Harness 驱动、Labs 关闭、实例停用、
 * 端点缺失或模型不在实例配置里都拒绝，避免把密钥发给未登记的端点。
 */
export function resolveT4HarnessProbeTarget(input: {
  readonly settings: Pick<ServerSettings, "t4HarnessEnabled" | "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}): T4HarnessTargetResolution {
  const instance: ProviderInstanceConfig | undefined = Object.hasOwn(
    input.settings.providerInstances,
    input.instanceId,
  )
    ? input.settings.providerInstances[input.instanceId]
    : undefined;
  if (instance === undefined) {
    return { ok: false, error: fail("unknown_instance", "This provider instance does not exist.") };
  }
  if (instance.driver !== T4_HARNESS_DRIVER_KIND) {
    return {
      ok: false,
      error: fail(
        "wrong_driver",
        "Admission probes only run for T4 Harness instances. This instance uses a different driver.",
      ),
    };
  }
  if (input.settings.t4HarnessEnabled !== true) {
    return {
      ok: false,
      error: fail("disabled", "T4 Harness is off in Settings → Labs."),
    };
  }
  if (!resolveProviderInstanceEnabled(instance)) {
    return { ok: false, error: fail("disabled", "This provider instance is disabled.") };
  }
  const decoded = decodeHarnessSettings(instance.config);
  if (Option.isNone(decoded)) {
    return {
      ok: false,
      error: fail("missing_endpoint", "This instance's endpoint settings are not readable."),
    };
  }
  const settings = decoded.value;
  const baseUrl = settings.baseUrl.trim();
  if (baseUrl.length === 0) {
    return {
      ok: false,
      error: fail("missing_endpoint", "Set the instance's Endpoint URL before running probes."),
    };
  }
  const models = readCustomModelEntries(settings.customModels);
  if (!models.some((model) => model.slug === input.model)) {
    return {
      ok: false,
      error: fail(
        "missing_model",
        "This model is not configured on the instance. Add it to the instance's models first.",
      ),
    };
  }
  const apiKey = modelsConfigApiKey(settings);
  return {
    ok: true,
    target: {
      instanceId: input.instanceId,
      baseUrl,
      protocol: settings.protocol,
      model: input.model,
      apiKey,
    },
    // Defaults from T4HarnessSettings (not the raw config) keep this equal to the gate's identity.
    endpoint: t4HarnessEndpointIdentity({
      baseUrl,
      protocol: settings.protocol,
      model: input.model,
    }),
  };
}

/** 一次运行的选择：省略或空数组表示全部探针。 */
function normalizeT4HarnessProbeSelection(
  probes: ReadonlyArray<T4HarnessConformanceProbeId> | undefined,
): ReadonlyArray<T4HarnessConformanceProbeId> {
  if (probes === undefined || probes.length === 0) return T4_HARNESS_CONFORMANCE_PROBE_IDS;
  return [...new Set(probes)];
}

const failedResult = (probe: ProbeId, reason: string): ProbeResult => ({
  probe,
  verdict: "fail",
  reason,
  durationMs: 0,
  tokens: 0,
});

/**
 * 合并已存报告与本次结果；子集运行不能把未观测的探针变成通过。
 * 本次未观测的探针（C3/C8）必须清掉历史结论：旧缓存里的 fail 会把档位永久锁在 C。
 */
function mergeConformanceResults(input: {
  readonly previous: ReadonlyArray<ProbeResult>;
  readonly current: ReadonlyArray<ProbeResult>;
  readonly unobservedProbes?: ReadonlyArray<ProbeId> | undefined;
}): ReadonlyArray<ProbeResult> {
  const byProbe = new Map<ProbeId, ProbeResult>();
  for (const result of input.previous) byProbe.set(result.probe, result);
  for (const result of input.current) byProbe.set(result.probe, result);
  for (const probe of input.unobservedProbes ?? []) byProbe.delete(probe);
  return PROBE_IDS.flatMap((probe) => {
    const result = byProbe.get(probe);
    return result === undefined ? [] : [result];
  });
}

/** 补上 runner 没返回的请求探针；未观测的探针不算缺项（否则会把 C3/C8 误判为失败）。 */
const ensureRequestedResults = (
  requested: ReadonlyArray<ProbeId>,
  results: ReadonlyArray<ProbeResult>,
  unobservedProbes: ReadonlyArray<ProbeId> = [],
): ReadonlyArray<ProbeResult> => {
  const byProbe = new Map<ProbeId, ProbeResult>();
  for (const result of results) byProbe.set(result.probe, result);
  const unobserved = new Set<ProbeId>(unobservedProbes);
  return requested.flatMap((probe) => {
    const result = byProbe.get(probe);
    if (result !== undefined) return [result];
    return unobserved.has(probe)
      ? []
      : [failedResult(probe, "The probe runner returned no result for this probe.")];
  });
};

// 进程级单飞：Effect 的运行时是单线程的，同步的检查与占位之间没有可插入的其它运行。
const activeInstances = new Set<string>();

/** 测试用：清空单飞状态，避免失败用例互相影响。 */
export function resetT4HarnessConformanceActiveRunsForTest(): void {
  activeInstances.clear();
}

export interface RunT4HarnessInstanceConformanceInput {
  readonly settings: Pick<ServerSettings, "t4HarnessEnabled" | "providerInstances">;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  readonly probes?: ReadonlyArray<T4HarnessConformanceProbeId>;
  readonly providerStatusCacheDir: string;
  readonly runner: T4HarnessProbeRunner;
  /** 任一缓存落盘后调用一次：准入档位、工具可见性与实例快照都要重读刚写的结论。 */
  readonly onCachesWritten?: Effect.Effect<void>;
  readonly checkedAt?: string;
}

/**
 * 对实例的一个模型运行选中的探针，合并既有报告后写回缓存；C11 另写工具门禁读取的缓存。
 * 返回本次运行的花费与合并后的档位，失败项保持探针顺序。
 */
export const runT4HarnessInstanceConformance = Effect.fn("runT4HarnessInstanceConformance")(
  function* (
    input: RunT4HarnessInstanceConformanceInput,
  ): Effect.fn.Return<T4HarnessConformanceRunResult, T4HarnessConformanceError> {
    const probes = normalizeT4HarnessProbeSelection(input.probes);
    const conformanceProbes = probes.filter(isConformanceProbeId);
    const c11Requested = probes.includes(C11_PROBE_ID);
    const resolved = resolveT4HarnessProbeTarget({
      settings: input.settings,
      instanceId: input.instanceId,
      model: input.model,
    });
    if (!resolved.ok) return yield* resolved.error;
    const target = resolved.target;

    const acquired = yield* Effect.sync(() => {
      if (activeInstances.has(input.instanceId)) return false;
      activeInstances.add(input.instanceId);
      return true;
    });
    if (!acquired) {
      return yield* fail(
        "busy",
        "An admission test is already running for this instance. Wait for it to finish and try again.",
      );
    }

    const run = Effect.gen(function* () {
      const checkedAt = input.checkedAt ?? DateTime.formatIso(yield* DateTime.now);
      // 报告与 C11 缓存用同一个端点身份；写方与读方不会各算一个键。
      const endpoint = resolved.endpoint;
      const filePath = yield* t4HarnessConformanceCachePath({
        providerStatusCacheDir: input.providerStatusCacheDir,
        instanceId: input.instanceId,
      });
      const previous =
        conformanceProbes.length === 0
          ? []
          : ((yield* readT4HarnessConformanceReport({
              filePath,
              instanceId: input.instanceId,
              endpoint,
              model: input.model,
            }))?.results ?? []);

      const output = yield* input.runner({ target, probes });
      const current = ensureRequestedResults(
        conformanceProbes,
        output.results.filter((result) =>
          (PROBE_IDS as ReadonlyArray<string>).includes(result.probe),
        ),
        output.unobservedProbes,
      );
      const unobservedProbes = output.unobservedProbes ?? [];
      const merged = mergeConformanceResults({
        previous,
        current,
        ...(unobservedProbes.length === 0 ? {} : { unobservedProbes }),
      });
      const report: T4HarnessConformanceReport | undefined =
        merged.length === 0
          ? undefined
          : {
              model: input.model,
              tier: tierFromResults(merged),
              results: merged,
              ...(unobservedProbes.length === 0 ? {} : { unobservedProbes: [...unobservedProbes] }),
              durationMs: merged.reduce((total, result) => total + result.durationMs, 0),
              tokens: merged.reduce((total, result) => total + result.tokens, 0),
              checkedAt,
            };
      if (report !== undefined) {
        yield* writeT4HarnessConformanceReport({
          filePath,
          instanceId: input.instanceId,
          endpoint,
          report,
        });
      }

      let c11: T4HarnessConformanceRunResult["c11"] = null;
      if (c11Requested) {
        const result = output.c11 ?? {
          verdict: "fail" as const,
          reason: "The probe runner returned no C11 result.",
          durationMs: 0,
          tokens: 0,
        };
        c11 = { ...result, checkedAt };
        const admissionPath = yield* t4HarnessAdmissionCachePath({
          providerStatusCacheDir: input.providerStatusCacheDir,
          instanceId: input.instanceId,
        });
        yield* writeT4HarnessAdmissionEntry({
          filePath: admissionPath,
          instanceId: input.instanceId,
          model: input.model,
          entry: {
            endpoint,
            verdict: result.verdict,
            reason: result.reason,
            checkedAt,
          },
        });
      }
      // 报告与 C11 结论分写两个文件，但读方是同一实例快照：两者都落盘后统一通知一次。
      if ((report !== undefined || c11 !== null) && input.onCachesWritten !== undefined) {
        yield* input.onCachesWritten;
      }

      const currentTokens = current.reduce((total, result) => total + result.tokens, 0);
      const currentDuration = current.reduce((total, result) => total + result.durationMs, 0);
      return {
        instanceId: input.instanceId,
        model: input.model,
        endpoint,
        tier: report?.tier ?? null,
        results: merged,
        failedProbes: failedProbes(merged),
        c11,
        durationMs: currentDuration + (output.c11?.durationMs ?? 0),
        tokens: currentTokens + (output.c11?.tokens ?? 0),
        probeCount: probes.length,
        estimatedTokens: estimateT4HarnessProbeTokens(probes),
        checkedAt,
      } satisfies T4HarnessConformanceRunResult;
    });

    return yield* run.pipe(
      Effect.ensuring(Effect.sync(() => activeInstances.delete(input.instanceId))),
      Effect.provide(NodeServices.layer),
      Effect.mapError((error) =>
        isT4HarnessConformanceError(error)
          ? error
          : fail("probe_failed", error instanceof Error ? error.message : String(error)),
      ),
    );
  },
);
