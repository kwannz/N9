// 职责：把各探针的多次采样聚合成通过率与暂定准入档位。
// 边界：纯函数；不跑模型、不读文件。C3/C4/C6–C10 未在评测里采样，档位明确标为暂定。
// 不变量：C1/C2 任一的失败率达到一半即暂定 C；否则 C5 失败率达到一半即暂定 B；否则暂定 A。

import type { BaselineProbe, ConformanceEvalRow, ToolCallRecord } from "./types.ts";

export type ProvisionalTier = "A" | "B" | "C";

export interface ProbeSummary {
  readonly probe: BaselineProbe;
  readonly samples: number;
  readonly passed: number;
  readonly passRate: number;
}

export interface ModelSummary {
  readonly model: string;
  readonly probes: ReadonlyArray<ProbeSummary>;
  readonly provisionalTier: ProvisionalTier;
  readonly tokens: number;
}

const failsAtLeastHalf = (summary: ProbeSummary): boolean =>
  summary.samples > 0 && summary.passed * 2 <= summary.samples;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 与 harness-core 的 C1/C2/C5 判定同义，只接收已解析的工具调用。 */
export function judgeToolCalls(
  probe: BaselineProbe,
  calls: ReadonlyArray<ToolCallRecord>,
): { readonly pass: boolean; readonly note: string } {
  if (probe === "C1") {
    const reads = calls.filter((call) => call.name.toLowerCase().includes("read"));
    if (calls.length !== 1 || reads.length !== 1) {
      return {
        pass: false,
        note: `expected exactly one read tool call, got ${calls.length} call(s)`,
      };
    }
    const path = reads[0]!.input;
    if (!isObject(path) || typeof path.path !== "string" || path.path.trim() === "") {
      return { pass: false, note: "read arguments have no parseable path" };
    }
    return { pass: true, note: "one parseable read tool call" };
  }
  if (probe === "C2") {
    const submits = calls.filter((call) => call.name === "t4_submit_output");
    const valid = submits.some(
      (call) =>
        isObject(call.input) && typeof call.input.value === "string" && call.input.value.length > 0,
    );
    return valid
      ? { pass: true, note: "valid t4_submit_output submission" }
      : { pass: false, note: "no valid t4_submit_output submission" };
  }
  const reads = calls.filter((call) => call.name.toLowerCase().includes("read"));
  return reads.length >= 2
    ? { pass: true, note: `${reads.length} read calls in one assistant message` }
    : { pass: false, note: `only ${reads.length} read call(s) in one assistant message` };
}

export function summarizeModel(
  model: string,
  rows: ReadonlyArray<ConformanceEvalRow>,
): ModelSummary {
  const own = rows.filter((row) => row.model === model);
  const probes = (["C1", "C2", "C5"] as const).map((probe) => {
    const samples = own.filter((row) => row.probe === probe);
    const passed = samples.filter((row) => row.pass).length;
    return {
      probe,
      samples: samples.length,
      passed,
      passRate: samples.length === 0 ? 0 : passed / samples.length,
    } satisfies ProbeSummary;
  });
  const byProbe = new Map(probes.map((summary) => [summary.probe, summary]));
  const c1 = byProbe.get("C1")!;
  const c2 = byProbe.get("C2")!;
  const c5 = byProbe.get("C5")!;
  // 缺少采样时按未通过处理，不虚报档位。
  const missing = probes.some((summary) => summary.samples === 0);
  const provisionalTier: ProvisionalTier =
    missing || failsAtLeastHalf(c1) || failsAtLeastHalf(c2)
      ? "C"
      : failsAtLeastHalf(c5)
        ? "B"
        : "A";
  return {
    model,
    probes,
    provisionalTier,
    tokens: own.reduce((total, row) => total + row.tokens, 0),
  };
}

export function summarize(rows: ReadonlyArray<ConformanceEvalRow>): ReadonlyArray<ModelSummary> {
  return [...new Set(rows.map((row) => row.model))]
    .sort()
    .map((model) => summarizeModel(model, rows));
}
