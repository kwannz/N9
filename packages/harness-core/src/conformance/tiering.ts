// 职责：把探针结果合成 A/B/C 档、按失败项降级机制开关，并给出流程模式准入裁决。
// 边界：纯函数；读写的存储与传输在 provider-t4 的 conformance.ts，本文件不碰文件系统。
// 不变量：档位随“通过更多探针”单调不降；画像只改机制，不产生阶段或门禁字段。

import {
  CONSERVATIVE_MECHANISMS,
  type ConformanceTier,
  type ModelMechanisms,
  type ModelProfile,
  copyMechanisms,
  defaultProfileForModel,
} from "../modelProfile.ts";
import {
  type ProbeId,
  type ProbeResult,
  type ProbeVerdict,
  PROBE_IDS,
  PROCESS_BLOCKING_PROBES,
  PROBES,
} from "./probes.ts";

/** A 最好、C 最差；单调性测试用这个序。 */
export const TIER_RANK: Readonly<Record<ConformanceTier, number>> = { C: 0, B: 1, A: 2 };

export const tierAtLeast = (tier: ConformanceTier, minimum: ConformanceTier): boolean =>
  TIER_RANK[tier] >= TIER_RANK[minimum];

const verdictsByProbe = (
  results: ReadonlyArray<ProbeResult>,
): ReadonlyMap<ProbeId, ProbeVerdict> => {
  const verdicts = new Map<ProbeId, ProbeVerdict>();
  for (const result of results) {
    // 同一探针出现多次时，失败优先，避免后到的 pass 掩盖失败。
    if (verdicts.get(result.probe) === "fail" || result.verdict === "fail") {
      verdicts.set(result.probe, "fail");
    } else {
      verdicts.set(result.probe, "pass");
    }
  }
  return verdicts;
};

/**
 * 三档规则：C1/C2/C3 任一失败即 C；其余任一失败即 B；全部通过才是 A。
 * 没有跑过的探针不算通过，因此不完整的报告最高只能是 B。
 */
export function tierFromResults(results: ReadonlyArray<ProbeResult>): ConformanceTier {
  const verdicts = verdictsByProbe(results);
  if (PROCESS_BLOCKING_PROBES.some((probe) => verdicts.get(probe) === "fail")) return "C";
  for (const verdict of verdicts.values()) {
    if (verdict === "fail") return "B";
  }
  return PROBE_IDS.every((probe) => verdicts.get(probe) === "pass") ? "A" : "B";
}

/** 报告里未通过的探针，保持探针顺序，供界面与缓存展示。 */
export function failedProbes(
  results: ReadonlyArray<ProbeResult>,
): ReadonlyArray<{ readonly probe: ProbeId; readonly reason: string }> {
  const verdicts = verdictsByProbe(results);
  return PROBE_IDS.filter((probe) => verdicts.get(probe) === "fail").map((probe) => {
    const result = results.find(
      (candidate) => candidate.probe === probe && candidate.verdict === "fail",
    );
    return { probe, reason: result?.reason ?? "Probe failed." };
  });
}

/**
 * 按失败项降级机制开关。C 档只保留普通对话所需的最小机制；
 * B 档在默认机制上只关掉对应探针证明不可靠的那一项。
 */
export function mechanismsFromResults(
  base: ModelMechanisms,
  results: ReadonlyArray<ProbeResult>,
): ModelMechanisms {
  const tier = tierFromResults(results);
  if (tier === "C") {
    return { ...copyMechanisms(CONSERVATIVE_MECHANISMS) };
  }
  const failed = new Set(
    results.filter((result) => result.verdict === "fail").map((result) => result.probe),
  );
  return {
    ...copyMechanisms(base),
    ...(failed.has("C5") ? { parallelToolCalls: false } : {}),
    ...(failed.has("C6") ? { chunkedWrites: true } : {}),
    ...(failed.has("C7") ? { recordDeniedRetries: true } : {}),
    ...(failed.has("C8") ? { classifiedOverflowErrors: false } : {}),
    ...(failed.has("C9") ? { thinkingRoundTrip: "none" as const } : {}),
    ...(failed.has("C10") ? { cacheControl: false } : {}),
  };
}

/** 一次准入运行的完整记录；按（实例，模型）存进 provider 状态缓存目录。 */
export interface ConformanceReport {
  readonly model: string;
  readonly tier: ConformanceTier;
  readonly results: ReadonlyArray<ProbeResult>;
  readonly durationMs: number;
  readonly tokens: number;
  readonly checkedAt: string;
}

/** 从报告生成画像；未提供 base 时用模型族默认机制。 */
export function profileFromReport(
  report: ConformanceReport,
  base: ModelMechanisms = defaultProfileForModel(report.model).mechanisms,
): ModelProfile {
  return {
    model: report.model,
    tier: report.tier,
    mechanisms: mechanismsFromResults(base, report.results),
    checkedAt: report.checkedAt,
  };
}

export interface ProcessAdmission {
  readonly admitted: boolean;
  readonly reason: string;
}

/** C 档拒绝流程模式；没有画像（tier 缺失）的模型与其它 provider 不受拦截。 */
export function admitProcessMode(tier: ConformanceTier | undefined): ProcessAdmission {
  if (tier !== "C") return { admitted: true, reason: "" };
  return {
    admitted: false,
    reason:
      "Conformance tier C: this model is unreliable at tool calls, structured submission, or clean aborts. Process mode is unavailable; use a different model or re-run the admission test.",
  };
}

/** 报告摘要里的失败后果，用于界面解释“为什么降档”。 */
export function failureEffects(
  results: ReadonlyArray<ProbeResult>,
): ReadonlyArray<{ readonly probe: ProbeId; readonly effect: string }> {
  return failedProbes(results).map(({ probe }) => ({
    probe,
    effect: PROBES[probe].failureEffect,
  }));
}
