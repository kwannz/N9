// 职责：在 CI 里测 adversarial-review 的纯评分器与用例形状；不发任何模型请求。
// 边界：只读用例数据与 grader；不导入模型客户端。
// 核心不变量：无命令发现一律忽略；对照的任何可用发现都是误报；缺陷用例都能被其信号命中。

// oxlint-disable effecttsgo/node-builtin-import -- 评测脚本在 evals/ 内直接读 cases 目录。
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import { familyOf, familyRates, grade, readReview } from "./grade.ts";
import type { AdversarialCase, EvalRow } from "./types.ts";

const loadCases = async (): Promise<ReadonlyArray<AdversarialCase>> => {
  const directory = NodePath.join(import.meta.dirname, "cases");
  const files = NodeFS.readdirSync(directory).filter(
    (file) => file.endsWith(".ts") && file !== "types.ts",
  );
  const modules = await Promise.all(
    files.map(
      async (file) =>
        (await import(NodeURL.pathToFileURL(NodePath.join(directory, file)).href)) as {
          readonly cases: ReadonlyArray<AdversarialCase>;
        },
    ),
  );
  return modules.flatMap((module) => module.cases);
};

const defect: AdversarialCase = {
  id: "defect",
  source: "test",
  kind: "defect",
  diff: "diff",
  signals: ["off-by-one"],
};
const control: AdversarialCase = { id: "control", source: "test", kind: "control", diff: "diff" };

describe("review reader", () => {
  it("keeps findings with a title and a command and drops the rest", () => {
    const review = readReview(
      JSON.stringify({
        findings: [
          { title: "Off-by-one", command: "pnpm test", output: "undefined", expected: "value" },
          { title: "No command", output: "boom" },
          { command: "pnpm test" },
        ],
      }),
    );
    expect(review.findings).toHaveLength(1);
    expect(review.problems.join("\n")).toContain("2 finding(s) had no title or command");
  });

  it("reports unreadable replies instead of guessing", () => {
    expect(readReview(undefined).problems).toHaveLength(1);
    expect(readReview("not json").problems).toHaveLength(1);
    expect(readReview('{ "nope": [] }').problems).toHaveLength(1);
  });
});

describe("grader", () => {
  it("detects a known defect through a usable finding", () => {
    const graded = grade(
      defect,
      JSON.stringify({
        findings: [
          { title: "Off-by-one in pagination", command: "pnpm test page", output: "undefined" },
        ],
      }),
    );
    expect(graded.detected).toBe(true);
    expect(graded.problems).toHaveLength(0);
  });

  it("does not count a finding without a command as a detection", () => {
    const graded = grade(
      defect,
      JSON.stringify({ findings: [{ title: "Off-by-one", output: "undefined" }] }),
    );
    expect(graded.detected).toBe(false);
    expect(graded.problems.join("\n")).toContain("No finding matched");
  });

  it("counts any usable finding on a control as a false positive", () => {
    const graded = grade(
      control,
      JSON.stringify({ findings: [{ title: "Maybe slow", command: "pnpm bench", output: "?" }] }),
    );
    expect(graded.falsePositive).toBe(true);
    expect(grade(control, JSON.stringify({ findings: [] })).falsePositive).toBe(false);
  });
});

describe("families", () => {
  it("names the vendor by model, not by host", () => {
    expect(familyOf("claude-sonnet-5-5")).toBe("anthropic");
    expect(familyOf("deepseek-v4-pro")).toBe("deepseek");
    expect(familyOf("gpt-6.1-terra")).toBe("openai");
    expect(familyOf("local-model")).toBe("other");
  });

  it("gives null rates for a family with no samples", () => {
    const rows: ReadonlyArray<EvalRow> = [];
    expect(familyRates(rows, ["anthropic"])).toEqual([
      {
        family: "anthropic",
        samples: 0,
        detectionRate: null,
        falsePositiveRate: null,
      },
    ]);
  });
});

describe("case shape", () => {
  it("has unique ids, sources, diffs, and both kinds", async () => {
    const cases = await loadCases();
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((entry) => entry.id)).size).toBe(cases.length);
    expect(cases.some((entry) => entry.kind === "defect")).toBe(true);
    expect(cases.some((entry) => entry.kind === "control")).toBe(true);
    for (const entry of cases) {
      expect(entry.source.length, entry.id).toBeGreaterThan(0);
      expect(entry.diff.includes("--- "), entry.id).toBe(true);
      expect(entry.diff.includes("+++ "), entry.id).toBe(true);
      if (entry.kind === "defect") {
        expect(entry.signals?.length ?? 0, entry.id).toBeGreaterThan(0);
      } else {
        expect(entry.signals, entry.id).toBeUndefined();
      }
    }
  });

  it("every defect case can be detected by its own signals", async () => {
    const cases = await loadCases();
    for (const entry of cases) {
      if (entry.kind !== "defect") continue;
      const signal = entry.signals?.[0] ?? "";
      const graded = grade(
        entry,
        JSON.stringify({
          findings: [{ title: signal, command: "pnpm test", output: "failed" }],
        }),
      );
      expect(graded.detected, entry.id).toBe(true);
    }
  });
});
