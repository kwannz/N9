// 职责：N9 Harness 准入测试区间的纯逻辑：模型选项、按钮状态与结果摘要。
// 边界：不读运行时、不发请求；组件只按这里返回的布尔值与数据渲染。
// 不变量：无权限、无模型或运行中一律禁用；C11 单独运行时档位为 null，不伪装成 A/B/C。

import {
  N9_HARNESS_CONFORMANCE_PROBE_IDS,
  type ProviderInstanceConfig,
  type N9HarnessConformanceProbeId,
  type N9HarnessConformanceRunResult,
} from "@n9tools/contracts";
import { readCustomModelEntries } from "@n9tools/shared/model";

export type ConformanceActionKind = "all" | "c11";

/** 实例配置里可测试的模型 slug；保持用户配置顺序并去重。 */
export function n9HarnessConformanceModels(config: unknown): ReadonlyArray<string> {
  const customModels =
    typeof config === "object" && config !== null && !Array.isArray(config)
      ? (config as Record<string, unknown>).customModels
      : undefined;
  const seen = new Set<string>();
  return readCustomModelEntries(customModels).flatMap((model) => {
    if (seen.has(model.slug)) return [];
    seen.add(model.slug);
    return [model.slug];
  });
}

/** 选中的模型仍在列表里就保留，否则退回第一个；没有模型时为空串。 */
export function reconcileConformanceModel(models: ReadonlyArray<string>, selected: string): string {
  if (models.includes(selected)) return selected;
  return models[0] ?? "";
}

/** 分档只看 C1–C10；C11 由单独的小按钮运行。 */
const CONFORMANCE_TIER_PROBE_IDS: ReadonlyArray<N9HarnessConformanceProbeId> =
  N9_HARNESS_CONFORMANCE_PROBE_IDS.filter((probe) => probe !== "C11");

export function probesForConformanceAction(
  kind: ConformanceActionKind,
): ReadonlyArray<N9HarnessConformanceProbeId> {
  return kind === "c11" ? ["C11"] : CONFORMANCE_TIER_PROBE_IDS;
}

export const conformanceProbeCount = (kind: ConformanceActionKind): number =>
  kind === "c11" ? 1 : CONFORMANCE_TIER_PROBE_IDS.length;

export interface ConformanceActionView {
  readonly primaryDisabled: boolean;
  readonly c11Disabled: boolean;
  /** 运行中的进度文案所需的数据；不运行时为 null。 */
  readonly running: { readonly probeCount: number } | null;
  readonly canRun: boolean;
}

export function conformanceActionView(input: {
  readonly running: boolean;
  readonly canRun: boolean;
  readonly model: string;
  readonly probeCount: number;
}): ConformanceActionView {
  const canRun = input.canRun && input.model.trim().length > 0;
  return {
    primaryDisabled: !canRun || input.running,
    c11Disabled: !canRun || input.running,
    running: input.running ? { probeCount: input.probeCount } : null,
    canRun,
  };
}

export interface ConformanceResultSummary {
  readonly tier: "A" | "B" | "C" | null;
  readonly failedProbes: ReadonlyArray<{
    readonly probe: N9HarnessConformanceProbeId;
    readonly reason: string;
  }>;
  readonly c11: { readonly verdict: "pass" | "fail"; readonly reason: string } | null;
  readonly probeCount: number;
  readonly estimatedTokens: number;
  readonly tokens: number;
  readonly durationMs: number;
}

export function summarizeConformanceResult(
  result: N9HarnessConformanceRunResult,
): ConformanceResultSummary {
  return {
    tier: result.tier,
    failedProbes: result.failedProbes,
    c11: result.c11 === null ? null : { verdict: result.c11.verdict, reason: result.c11.reason },
    probeCount: result.probeCount,
    estimatedTokens: result.estimatedTokens,
    tokens: result.tokens,
    durationMs: result.durationMs,
  };
}

export function showsN9HarnessConformance(
  instance: Pick<ProviderInstanceConfig, "driver">,
): boolean {
  return instance.driver === "n9";
}
