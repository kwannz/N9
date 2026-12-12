// 职责：守住 worker 契约的 9 条规则与前言解析。
// 边界：只验证文本结构；委派注入行为由 P32 的测试覆盖。
// 不变量：规则数不等于 9 即失败，防止契约在同步后悄悄变化。

import { describe, expect, it } from "vite-plus/test";

import {
  WORKER_CONTRACT,
  WORKER_CONTRACT_RULE_COUNT,
  parseWorkerContract,
} from "./workerContract.ts";

describe("pstack worker contract parser", () => {
  it("extracts exactly nine rules from the vendored contract", () => {
    expect(WORKER_CONTRACT_RULE_COUNT).toBe(9);
    expect(WORKER_CONTRACT.rules).toHaveLength(9);
    expect(WORKER_CONTRACT.rules.map((rule) => rule.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(WORKER_CONTRACT.intro).toContain("You are working for the operator.");
    expect(WORKER_CONTRACT.rules[0]?.text).toContain("Read <path>/worker.md");
    expect(WORKER_CONTRACT.text).toContain("PR body: 40 lines at most");
  });

  it("rejects a contract with a different rule count", () => {
    expect(() => parseWorkerContract("Intro\n\n- one\n")).toThrow(
      "Cannot parse pstack worker contract",
    );
  });
});
