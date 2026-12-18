// 职责：N9 Harness 准入测试的线路契约：按实例与模型运行 C1–C11 探针，返回档位、失败项与花费。
// 边界：只描述输入、结果与可展示的失败原因；探针执行、缓存与端点访问在服务端。
// 不变量：C11 不进 A/B/C 分档；未运行 C1–C10 时 tier 为 null；结果按（实例，模型）归属。

import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const N9_HARNESS_CONFORMANCE_PROBE_IDS = [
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
export const N9HarnessConformanceProbeId = Schema.Literals(N9_HARNESS_CONFORMANCE_PROBE_IDS);
export type N9HarnessConformanceProbeId = typeof N9HarnessConformanceProbeId.Type;

export const N9HarnessConformanceRunInput = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  /** 省略或空数组表示全部探针；C11 可与 C1–C10 一起或单独运行。 */
  probes: Schema.optionalKey(Schema.Array(N9HarnessConformanceProbeId)),
});
export type N9HarnessConformanceRunInput = typeof N9HarnessConformanceRunInput.Type;

export const N9HarnessConformanceProbeResult = Schema.Struct({
  probe: N9HarnessConformanceProbeId,
  verdict: Schema.Literals(["pass", "fail"]),
  reason: Schema.String,
  durationMs: Schema.Number,
  tokens: Schema.Number,
});
export type N9HarnessConformanceProbeResult = typeof N9HarnessConformanceProbeResult.Type;

export const N9HarnessConformanceC11Result = Schema.Struct({
  verdict: Schema.Literals(["pass", "fail"]),
  reason: Schema.String,
  durationMs: Schema.Number,
  tokens: Schema.Number,
  checkedAt: Schema.String,
});
export type N9HarnessConformanceC11Result = typeof N9HarnessConformanceC11Result.Type;

export const N9HarnessConformanceRunResult = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  /** 规范化后的端点身份（协议 + 地址 + 模型），不含密钥。 */
  endpoint: Schema.String,
  /** 没有运行任何 C1–C10 探针时为 null。 */
  tier: Schema.NullOr(Schema.Literals(["A", "B", "C"])),
  results: Schema.Array(N9HarnessConformanceProbeResult),
  failedProbes: Schema.Array(
    Schema.Struct({ probe: N9HarnessConformanceProbeId, reason: Schema.String }),
  ),
  /** 本次是否运行了 C11；未运行时为 null。 */
  c11: Schema.NullOr(N9HarnessConformanceC11Result),
  durationMs: Schema.Number,
  tokens: Schema.Number,
  /** 本次运行的探针个数（C1–C10 与 C11 分别计数）。 */
  probeCount: Schema.Number,
  estimatedTokens: Schema.Number,
  checkedAt: Schema.String,
});
export type N9HarnessConformanceRunResult = typeof N9HarnessConformanceRunResult.Type;

export const N9HarnessConformanceFailureReason = Schema.Literals([
  "unknown_instance",
  "wrong_driver",
  "disabled",
  "missing_endpoint",
  "missing_model",
  "busy",
  "invalid_probes",
  "probe_failed",
]);
export type N9HarnessConformanceFailureReason = typeof N9HarnessConformanceFailureReason.Type;

export class N9HarnessConformanceError extends Schema.TaggedError<N9HarnessConformanceError>()(
  "N9HarnessConformanceError",
  {
    reason: N9HarnessConformanceFailureReason,
    message: Schema.String,
  },
) {}
