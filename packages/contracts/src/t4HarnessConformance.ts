// 职责：N9 Harness 准入测试的线路契约：按实例与模型运行 C1–C11 探针，返回档位、失败项与花费。
// 边界：只描述输入、结果与可展示的失败原因；探针执行、缓存与端点访问在服务端。
// 不变量：C11 不进 A/B/C 分档；未运行 C1–C10 时 tier 为 null；结果按（实例，模型）归属。

import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const T4_HARNESS_CONFORMANCE_PROBE_IDS = [
  "C1",
  "C2",
  "C3",
  "C4",
  "C5",
  "C6",
  "C7",
  "C8",
  "C9",
  "C10",
  "C11",
] as const;
export const T4HarnessConformanceProbeId = Schema.Literals(T4_HARNESS_CONFORMANCE_PROBE_IDS);
export type T4HarnessConformanceProbeId = typeof T4HarnessConformanceProbeId.Type;

export const T4HarnessConformanceRunInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  /** 省略或空数组表示全部探针；C11 可与 C1–C10 一起或单独运行。 */
  probes: Schema.optionalKey(Schema.Array(T4HarnessConformanceProbeId)),
});
export type T4HarnessConformanceRunInput = typeof T4HarnessConformanceRunInput.Type;

export const T4HarnessConformanceProbeResult = Schema.Struct({
  probe: T4HarnessConformanceProbeId,
  verdict: Schema.Literals(["pass", "fail"]),
  reason: Schema.String,
  durationMs: Schema.Number,
  tokens: Schema.Number,
});
export type T4HarnessConformanceProbeResult = typeof T4HarnessConformanceProbeResult.Type;

export const T4HarnessConformanceC11Result = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail"]),
  reason: Schema.String,
  durationMs: Schema.Number,
  tokens: Schema.Number,
  checkedAt: Schema.String,
});
export type T4HarnessConformanceC11Result = typeof T4HarnessConformanceC11Result.Type;

export const T4HarnessConformanceRunResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  /** 规范化后的端点身份（协议 + 地址 + 模型），不含密钥。 */
  endpoint: Schema.String,
  /** 没有运行任何 C1–C10 探针时为 null。 */
  tier: Schema.NullOr(Schema.Literals(["A", "B", "C"])),
  results: Schema.Array(T4HarnessConformanceProbeResult),
  failedProbes: Schema.Array(
    Schema.Struct({ probe: T4HarnessConformanceProbeId, reason: Schema.String }),
  ),
  /** 本次是否运行了 C11；未运行时为 null。 */
  c11: Schema.NullOr(T4HarnessConformanceC11Result),
  durationMs: Schema.Number,
  tokens: Schema.Number,
  /** 本次运行的探针个数（C1–C10 与 C11 分别计数）。 */
  probeCount: Schema.Number,
  estimatedTokens: Schema.Number,
  checkedAt: Schema.String,
});
export type T4HarnessConformanceRunResult = typeof T4HarnessConformanceRunResult.Type;

export const T4HarnessConformanceFailureReason = Schema.Literals([
  "unknown_instance",
  "wrong_driver",
  "disabled",
  "missing_endpoint",
  "missing_model",
  "busy",
  "invalid_probes",
  "probe_failed",
]);
export type T4HarnessConformanceFailureReason = typeof T4HarnessConformanceFailureReason.Type;

export class T4HarnessConformanceError extends Schema.TaggedError<T4HarnessConformanceError>()(
  "T4HarnessConformanceError",
  {
    reason: T4HarnessConformanceFailureReason,
    message: Schema.String,
  },
) {}
