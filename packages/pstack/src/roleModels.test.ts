// 职责：守住角色表的校验与重建：非法行单列、合法行按固定角色顺序重建。
// 边界：只验证文本层行为；模型可用性与回退顺序不在本单元。
// 不变量：重建结果可再次解析且零拒绝行，非法输入绝不进入重建结果。

import { describe, expect, it } from "vite-plus/test";

import { ROLE_LABELS, parseRoleModels, rebuildRoleModels } from "./roleModels.ts";

const DEFAULT_TABLE = `# pstack model configuration. One line per role. Delete a line to fall back to the skill default.
# defaults: 3
# budget: large (xhigh)
feature, refactoring: claude-opus-5-5-xhigh-fast
bug-fix: claude-opus-5-5-xhigh-fast
perf-issue: claude-opus-5-5-xhigh-fast
hillclimb: claude-opus-5-5-xhigh-fast
judgment and prose: claude-opus-5-5-xhigh-fast
arena runners: claude-fable-5-2-high, claude-opus-5-5-high-fast, gemini-4-neon-xhigh
arena cross-judge pool: claude-opus-5-5-high-fast, gemini-4-neon-xhigh
swarm workers: claude-opus-5-5-high-fast
interrogate reviewers: claude-fable-5-2-high, claude-opus-5-5-high-fast, gemini-4-neon-xhigh
`;

describe("pstack role model table", () => {
  it("parses the default table with every role and panel list", () => {
    const table = parseRoleModels(DEFAULT_TABLE);
    expect(table.rejected).toEqual([]);
    expect(table.defaults).toBe(3);
    expect(table.budget).toBe("large (xhigh)");
    expect(table.roles).toHaveLength(ROLE_LABELS.length);
    expect(table.roles.find((role) => role.role === "arena runners")?.models).toHaveLength(3);
  });

  it("lists invalid lines separately and keeps valid ones", () => {
    const table = parseRoleModels(`# defaults: 3
bug-fix: opus xhigh
hardest tasks: opus xhigh
bug-fix: second
not a role
perf-issue:
feature, refactoring: opus xhigh, opus low
judgment and prose: "opus xhigh"
arena runners: fable high, opus high, gemini-4-neon-xhigh
swarm workers: inherit-parent
interrogate reviewers: auto
`);
    expect(table.roles.map((role) => role.role)).toEqual([
      "bug-fix",
      "arena runners",
      "swarm workers",
      "interrogate reviewers",
    ]);
    expect(table.rejected.map((rejection) => [rejection.line, rejection.reason])).toEqual([
      [3, "unknown-role"],
      [4, "duplicate-role"],
      [5, "malformed-line"],
      [6, "empty-value"],
      [7, "single-role-list"],
      [8, "invalid-value"],
    ]);
  });

  it("rebuilds only valid lines in canonical role order", () => {
    const rebuilt = rebuildRoleModels(`# defaults: 3
# budget: large (xhigh)
bug-fix: opus xhigh
hardest tasks: opus xhigh
perf-issue:
feature, refactoring: opus xhigh, opus low
swarm workers: inherit-parent
arena runners: fable high, opus high, gemini-4-neon-xhigh
`);
    expect(rebuilt).toContain("# defaults: 3");
    expect(rebuilt).toContain("# budget: large (xhigh)");
    expect(rebuilt).toContain("bug-fix: opus xhigh");
    expect(rebuilt).not.toContain("hardest tasks");
    expect(rebuilt).not.toContain("opus low");
    expect(rebuilt).not.toContain("perf-issue:");
    const order = ROLE_LABELS.filter((label) => rebuilt.includes(`${label}:`));
    expect(order).toEqual(["bug-fix", "arena runners", "swarm workers"]);
    expect(rebuildRoleModels(rebuilt)).toBe(rebuilt);
    expect(parseRoleModels(rebuilt).rejected).toEqual([]);
  });

  it("tolerates frontmatter and retired comments", () => {
    const table = parseRoleModels(`---
description: pstack role models
alwaysApply: true
---
# defaults: 2
# budget: medium (high)
bug-fix: auto
`);
    expect(table.rejected).toEqual([]);
    expect(table.defaults).toBe(2);
    expect(table.roles).toEqual([{ role: "bug-fix", models: ["auto"] }]);
  });
});
