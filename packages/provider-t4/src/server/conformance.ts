// 职责：T4 Harness 准入探针的运行与缓存：按（实例，模型）把报告写进 provider 状态缓存目录。
// 边界：探针逻辑与分档在 harness-core；本文件只做传输注入、缓存编解码与端点失效判断。
// 不变量：缓存只在实例、端点与模型都匹配时复用；报告不含密钥；C 档由 tiering 统一拒绝。

import {
  type ConformanceReport,
  profileFromReport,
  tierFromResults,
} from "@t4tools/harness-core/conformance/tiering";
import type { ProbeId, ProbeResult } from "@t4tools/harness-core/conformance/probes";
import { evaluateProbe, PROBES, PROBE_IDS } from "@t4tools/harness-core/conformance/probes";
import { writeFileStringAtomically } from "@t4tools/shared/atomicWrite";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { normalizeT4HarnessBaseUrl } from "../settings.ts";

/** 状态缓存目录下的子目录名；每个实例一个文件，模型是文件里的键。 */
const CONFORMANCE_CACHE_DIRECTORY = "t4-harness-conformance";

const PROBE_RESULT_SCHEMA = Schema.Struct({
  probe: Schema.Literals(PROBE_IDS),
  verdict: Schema.Literals(["pass", "fail"]),
  reason: Schema.String,
  durationMs: Schema.Number,
  tokens: Schema.Number,
});

const CONFORMANCE_REPORT_SCHEMA = Schema.Struct({
  model: Schema.String,
  tier: Schema.Literals(["A", "B", "C"]),
  results: Schema.Array(PROBE_RESULT_SCHEMA),
  // 线路层看不到的探针（C3/C8）不写进 results；省略字段以保持无未观测项的报告形状不变。
  unobservedProbes: Schema.optional(Schema.Array(Schema.Literals(PROBE_IDS))),
  durationMs: Schema.Number,
  tokens: Schema.Number,
  checkedAt: Schema.String,
});

const CACHE_ENTRY_SCHEMA = Schema.Struct({
  endpoint: Schema.String,
  report: CONFORMANCE_REPORT_SCHEMA,
});

const CONFORMANCE_CACHE_SCHEMA = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: Schema.String,
  models: Schema.Record(Schema.String, CACHE_ENTRY_SCHEMA),
});

export interface ConformanceCacheEntry {
  /** 规范化后的端点身份（协议 + 地址 + 模型），不含密钥。 */
  readonly endpoint: string;
  readonly report: ConformanceReport;
}

export interface ConformanceCache {
  readonly version: 1;
  readonly instanceId: string;
  readonly models: Readonly<Record<string, ConformanceCacheEntry>>;
}

const decodeCache = Schema.decodeUnknownEffect(Schema.fromJsonString(CONFORMANCE_CACHE_SCHEMA));
const encodeCache = Schema.encodeEffect(Schema.fromJsonString(CONFORMANCE_CACHE_SCHEMA));

/**
 * 端点身份：协议、去凭据的完整地址（路径与查询串都算）、模型。换端点后旧档位必须失效，
 * 避免“缓存污染”把上一个端点的画像套到新端点上；查询串常用来区分网关路由，不能丢。
 * 地址先按协议归一化，写入方与 MCP 门禁才会为同一端点算出同一个键。
 */
export function t4HarnessEndpointIdentity(input: {
  readonly baseUrl: string;
  readonly protocol: string;
  readonly model: string;
}): string {
  const trimmed = normalizeT4HarnessBaseUrl(input.baseUrl, input.protocol);
  let address = trimmed;
  try {
    const url = new URL(trimmed);
    url.username = "";
    url.password = "";
    url.hash = "";
    // Keep the query for cache identity but never carry a value that looks like a credential.
    for (const key of url.searchParams.keys()) {
      if (/key|token|secret|auth|password/iu.test(key)) url.searchParams.set(key, "redacted");
    }
    address = url.toString();
  } catch {
    address = trimmed.replace(/\/\/[^/@\s]*@/u, "//");
  }
  return `${input.protocol.trim()} ${address} ${input.model.trim()}`;
}

/** 实例级的缓存文件路径；文件名只由实例 id 决定。 */
export const t4HarnessConformanceCachePath = Effect.fn("t4HarnessConformanceCachePath")(
  function* (input: {
    readonly providerStatusCacheDir: string;
    readonly instanceId: string;
  }): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    return path.join(
      input.providerStatusCacheDir,
      CONFORMANCE_CACHE_DIRECTORY,
      `${input.instanceId}.json`,
    );
  },
);

/** 读取缓存；缺失或损坏都当作没有画像，绝不让坏文件挡住准入。 */
const readT4HarnessConformanceCache = Effect.fn("readT4HarnessConformanceCache")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return undefined;
  const raw = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  if (raw.trim().length === 0) return undefined;
  return yield* decodeCache(raw).pipe(Effect.orElseSucceed(() => undefined));
});

/** 读取一个（实例，模型）的报告；端点或实例不匹配时视为没有画像。 */
export const readT4HarnessConformanceReport = Effect.fn("readT4HarnessConformanceReport")(
  function* (input: {
    readonly filePath: string;
    readonly instanceId: string;
    readonly endpoint: string;
    readonly model: string;
  }) {
    const cache = yield* readT4HarnessConformanceCache(input.filePath);
    if (cache === undefined || cache.instanceId !== input.instanceId) return undefined;
    const entry = cache.models[input.model];
    if (entry === undefined || entry.endpoint !== input.endpoint) return undefined;
    return entry.report;
  },
);

/** 报告 → 能力画像；C 档的机制降级由 harness-core 完成。 */
export const readT4HarnessConformanceProfile = Effect.fn("readT4HarnessConformanceProfile")(
  function* (input: {
    readonly filePath: string;
    readonly instanceId: string;
    readonly endpoint: string;
    readonly model: string;
  }) {
    const report = yield* readT4HarnessConformanceReport(input);
    return report === undefined ? undefined : profileFromReport(report);
  },
);

/** 合并写入一份报告；同一实例的其它模型记录保留。 */
export const writeT4HarnessConformanceReport = Effect.fn("writeT4HarnessConformanceReport")(
  function* (input: {
    readonly filePath: string;
    readonly instanceId: string;
    readonly endpoint: string;
    readonly report: ConformanceReport;
  }) {
    const existing = yield* readT4HarnessConformanceCache(input.filePath);
    const source =
      existing !== undefined && existing.instanceId === input.instanceId ? existing.models : {};
    const cache: ConformanceCache = {
      version: 1,
      instanceId: input.instanceId,
      models: {
        ...source,
        [input.report.model]: { endpoint: input.endpoint, report: input.report },
      },
    };
    const contents = yield* encodeCache(cache);
    // 缓存写失败不该让准入测试本身失败；下次刷新会重试。
    yield* writeFileStringAtomically({ filePath: input.filePath, contents }).pipe(
      Effect.catch((error) => Effect.logWarning("failed to write conformance cache", error)),
    );
  },
);

export class ConformanceTransportError extends Schema.TaggedError<ConformanceTransportError>()(
  "ConformanceTransportError",
  {
    probe: Schema.String,
    message: Schema.String,
    /** 线路层根本看不到这个探针的行为，不代表模型失败。 */
    unobserved: Schema.optional(Schema.Boolean),
  },
) {}

export interface ConformanceProbeRequest {
  readonly probe: ProbeId;
  readonly title: string;
  readonly prompt: string;
  readonly model: string;
}

/**
 * 探针传输：真实实现调用端点；测试用录制响应或脚本化假模型。
 * 返回 unknown 是故意的——判定函数按探针类型收窄，传输层无法伪造别的探针结果。
 */
export interface ConformanceTransport {
  readonly observe: (
    request: ConformanceProbeRequest,
  ) => Effect.Effect<unknown, ConformanceTransportError>;
}

const transportFailure = (probe: ProbeId, error: ConformanceTransportError): ProbeResult => ({
  probe,
  verdict: "fail",
  reason: `Probe request failed: ${error.message}`,
  durationMs: 0,
  tokens: 0,
});

/** 一次运行的结果：未观测的探针不进 results，也不冒充失败。 */
type T4HarnessConformanceReport = ConformanceReport & {
  readonly unobservedProbes?: ReadonlyArray<ProbeId>;
};

/**
 * 顺序跑完选中的探针（默认十个）。单个探针的请求失败记为失败而不是中止整轮，
 * 这样界面仍能显示其余探针与档位。子集运行只把选中探针的结论交给调用方合并。
 * 线路层自报未观测（`unobserved: true`）的探针只记入 `unobservedProbes`：
 * 它既不是通过也不是失败，档位因此最高只能到 B。
 */
export const runT4HarnessConformance = Effect.fn("runT4HarnessConformance")(function* (input: {
  readonly model: string;
  readonly transport: ConformanceTransport;
  readonly probes?: ReadonlyArray<ProbeId> | undefined;
  readonly checkedAt?: string | undefined;
}): Effect.fn.Return<T4HarnessConformanceReport> {
  const results: Array<ProbeResult> = [];
  const unobservedProbes: Array<ProbeId> = [];
  let durationMs = 0;
  let tokens = 0;
  for (const probe of input.probes ?? PROBE_IDS) {
    const definition = PROBES[probe];
    const outcome = yield* input.transport
      .observe({
        probe,
        title: definition.title,
        prompt: definition.prompt,
        model: input.model,
      })
      .pipe(
        Effect.map((observation) => ({
          kind: "result" as const,
          result: evaluateProbe(probe, observation),
        })),
        Effect.catch((error) =>
          Effect.succeed(
            error.unobserved === true
              ? { kind: "unobserved" as const, probe }
              : { kind: "result" as const, result: transportFailure(probe, error) },
          ),
        ),
      );
    if (outcome.kind === "unobserved") {
      unobservedProbes.push(outcome.probe);
      continue;
    }
    results.push(outcome.result);
    durationMs += outcome.result.durationMs;
    tokens += outcome.result.tokens;
  }
  const checkedAt = input.checkedAt ?? DateTime.formatIso(yield* DateTime.now);
  return {
    model: input.model,
    tier: tierFromResults(results),
    results,
    ...(unobservedProbes.length === 0 ? {} : { unobservedProbes }),
    durationMs,
    tokens,
    checkedAt,
  };
});
