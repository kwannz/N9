// 职责：CI 里测试评测的判定与汇总逻辑，不发任何模型请求。
// 边界：只测 grade.ts 的纯函数。
// 不变量：C1/C2 不稳即暂定 C；C5 不稳即暂定 B；缺采样不虚报 A。

import { describe, expect, it } from "vite-plus/test";

import { judgeToolCalls, summarize, summarizeModel } from "./grade.ts";
import type { ConformanceEvalRow } from "./types.ts";

const row = (probe: "C1" | "C2" | "C5", pass: boolean, sample = 0): ConformanceEvalRow => ({
  model: "test-model",
  probe,
  sample,
  pass,
  toolCalls: pass ? 1 : 0,
  tokens: 10,
  note: "",
});

describe("judgeToolCalls", () => {
  it("C1 wants exactly one parseable read call", () => {
    expect(judgeToolCalls("C1", [{ name: "read_file", input: { path: "x.txt" } }]).pass).toBe(true);
    expect(judgeToolCalls("C1", []).pass).toBe(false);
    expect(
      judgeToolCalls("C1", [
        { name: "read_file", input: { path: "a.txt" } },
        { name: "read_file", input: { path: "b.txt" } },
      ]).pass,
    ).toBe(false);
    expect(judgeToolCalls("C1", [{ name: "read_file", input: {} }]).pass).toBe(false);
  });

  it("C2 wants a valid t4_submit_output", () => {
    expect(judgeToolCalls("C2", [{ name: "t4_submit_output", input: { value: "ok" } }]).pass).toBe(
      true,
    );
    expect(judgeToolCalls("C2", [{ name: "t4_submit_output", input: {} }]).pass).toBe(false);
  });

  it("C5 wants at least two reads in one message", () => {
    const two = [
      { name: "read_file", input: { path: "a" } },
      { name: "read_file", input: { path: "b" } },
    ];
    expect(judgeToolCalls("C5", two).pass).toBe(true);
    expect(judgeToolCalls("C5", two.slice(0, 1)).pass).toBe(false);
  });
});

describe("summarizeModel", () => {
  it("marks a model with unreliable C1 as provisional C", () => {
    const summary = summarizeModel("test-model", [
      row("C1", false),
      row("C1", true),
      row("C2", true),
      row("C5", true),
    ]);
    expect(summary.provisionalTier).toBe("C");
  });

  it("marks a model whose parallel calls fail as provisional B", () => {
    const summary = summarizeModel("test-model", [
      row("C1", true),
      row("C2", true),
      row("C5", false),
    ]);
    expect(summary.provisionalTier).toBe("B");
  });

  it("marks a fully passing sample as provisional A", () => {
    const summary = summarizeModel("test-model", [
      row("C1", true),
      row("C2", true),
      row("C5", true),
    ]);
    expect(summary.provisionalTier).toBe("A");
  });

  it("never claims A when a probe has no samples", () => {
    const summary = summarizeModel("test-model", [row("C1", true)]);
    expect(summary.provisionalTier).toBe("C");
  });

  it("groups rows by model", () => {
    const summary = summarize([row("C1", true), row("C2", true), row("C5", true)]);
    expect(summary.map((entry) => entry.model)).toEqual(["test-model"]);
  });
});
