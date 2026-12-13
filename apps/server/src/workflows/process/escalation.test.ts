// 职责：守住角色模型表解析与升级选型：判断角色固定、更强模型按表顺序、无更强时返回空。
// 边界：纯文本与纯逻辑测试；不探测模型、不调用 provider。
// 核心不变量：非法行不进入结果；只有一个模型时绝不假装有更强模型。

import { describe, expect, it } from "vite-plus/test";

import {
  CORRECTION_LIMIT,
  judgmentModel,
  modelIdOf,
  parseRoleModels,
  strongerModelFor,
} from "./escalation.ts";

const table = parseRoleModels(
  [
    "# defaults: 3",
    "bug-fix: work-a, work-b high",
    "judgment and prose: judge-a high",
    "Bug-Fix: duplicate-model",
    "unknown role: nope",
    "feature, refactoring: work-a",
  ].join("\n"),
);

describe("role model table", () => {
  it("keeps the first valid line per role and ignores the rest", () => {
    expect(table.get("bug-fix")).toEqual(["work-a", "work-b high"]);
    expect(table.get("judgment and prose")).toEqual(["judge-a high"]);
    expect(table.get("feature, refactoring")).toEqual(["work-a"]);
  });

  it("routes through the judgment role, not the work model", () => {
    expect(judgmentModel(table)).toBe("judge-a high");
    expect(modelIdOf("judge-a high")).toBe("judge-a");
    expect(CORRECTION_LIMIT).toBe(2);
  });

  it("reads the same validated table the delegation path reads", () => {
    // An empty entry makes the whole row invalid for P30; the process path must not use it.
    const strict = parseRoleModels("judgment and prose: model-a,,model-b");
    expect(strict.has("judgment and prose")).toBe(false);
    expect(judgmentModel(strict)).toBeUndefined();
    // A non-panel ladder is legal for both parsers.
    expect(parseRoleModels("bug-fix: work-a, work-b high").get("bug-fix")).toEqual([
      "work-a",
      "work-b high",
    ]);
  });
});

describe("stronger model", () => {
  it("takes the next model in the role's order", () => {
    expect(strongerModelFor(table, "bug-fix", "work-a")).toBe("work-b high");
    expect(strongerModelFor(table, "bug-fix", "work-b high")).toBeUndefined();
  });

  it("never invents a stronger model from a single-model role", () => {
    expect(strongerModelFor(table, "feature, refactoring", "work-a")).toBeUndefined();
    expect(strongerModelFor(table, "missing role", "work-a")).toBe("judge-a high");
  });

  it("compares model ids, so an effort suffix on the first entry is not a stronger model", () => {
    const ladder = parseRoleModels("bug-fix: deepseek-flash high, deepseek-pro");
    expect(strongerModelFor(ladder, "bug-fix", "deepseek-flash")).toBe("deepseek-pro");
    expect(strongerModelFor(ladder, "bug-fix", "deepseek-pro")).toBeUndefined();
    // A later entry with its own suffix is still found by model id.
    const suffix = parseRoleModels("bug-fix: work-a, work-b high, work-c");
    expect(strongerModelFor(suffix, "bug-fix", "work-b")).toBe("work-c");
  });
});
