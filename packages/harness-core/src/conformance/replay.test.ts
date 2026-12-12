// 职责：三类录制响应分别回放出 A、B、C 档，锁住分档与探针判定的端到端结果。
// 边界：只读仓库内的规范化录制夹具，不发请求、不写文件。
// 不变量：全部合格是 A；缺并行工具调用是 B；结构化提交失败是 C。

import { describe, expect, it } from "vite-plus/test";

import allPass from "./fixtures/all-pass.json" with { type: "json" };
import missingParallel from "./fixtures/missing-parallel.json" with { type: "json" };
import submitFail from "./fixtures/submit-fail.json" with { type: "json" };
import { type ProbeObservations, evaluateAllProbes } from "./probes.ts";
import { failedProbes, tierFromResults } from "./tiering.ts";

const asObservations = (fixture: unknown): ProbeObservations => fixture as ProbeObservations;

describe("recorded conformance replays", () => {
  it("grades the all-pass recording as A", () => {
    const results = evaluateAllProbes(asObservations(allPass));
    expect(tierFromResults(results)).toBe("A");
    expect(failedProbes(results)).toEqual([]);
  });

  it("grades the missing-parallel recording as B and names C5", () => {
    const results = evaluateAllProbes(asObservations(missingParallel));
    expect(tierFromResults(results)).toBe("B");
    expect(failedProbes(results).map((entry) => entry.probe)).toEqual(["C5"]);
  });

  it("grades the structured-submit failure as C and names C2", () => {
    const results = evaluateAllProbes(asObservations(submitFail));
    expect(tierFromResults(results)).toBe("C");
    expect(failedProbes(results).map((entry) => entry.probe)).toEqual(["C2"]);
  });
});
