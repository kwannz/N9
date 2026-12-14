// 职责：验证输入框控制栏信息气味的阈值与纯映射。
// 边界：只调用纯函数与契约 fixture。
// 不变量：上下文 75% 起步温和提示、90% 升为警告；无工作区变更时文件数为 0。
import { describe, expect, it } from "vite-plus/test";

import {
  composerChangedFiles,
  composerContextScent,
  composerGitScent,
  isHighPrivilegeMode,
} from "./ComposerControlsBar.logic";

const status = (overrides: Record<string, unknown> = {}) =>
  ({
    isRepo: true,
    hasWorkingTreeChanges: true,
    refName: "feature/context",
    workingTree: {
      files: [{ path: "a.ts", insertions: 1, deletions: 0 }],
      insertions: 1,
      deletions: 0,
    },
    ...overrides,
  }) as never;

describe("composer context scent", () => {
  it.each([
    [null, "normal"],
    [74.9, "normal"],
    [75, "elevated"],
    [89.9, "elevated"],
    [90, "critical"],
    [100, "critical"],
  ] as const)("maps %s%% to %s", (used, expected) => {
    expect(composerContextScent(used)).toBe(expected);
  });

  it("keeps high privilege detection specific to full-access", () => {
    expect(isHighPrivilegeMode("full-access")).toBe(true);
    expect(isHighPrivilegeMode("auto")).toBe(false);
    expect(isHighPrivilegeMode("approval-required")).toBe(false);
  });
});

describe("composer git scent", () => {
  it("reads branch and changed files from status with thread branch fallback", () => {
    expect(composerChangedFiles(status())).toBe(1);
    expect(
      composerChangedFiles(
        status({ workingTree: { files: [], fileCount: 7, insertions: 0, deletions: 0 } }),
      ),
    ).toBe(7);
    expect(composerChangedFiles(status({ hasWorkingTreeChanges: false }))).toBe(0);
    expect(composerGitScent({ branch: "fallback", status: status({ refName: null }) })).toEqual({
      branch: "fallback",
      changedFiles: 1,
    });
  });

  it("reports null file count outside a repository", () => {
    expect(composerChangedFiles(status({ isRepo: false }))).toBeNull();
    expect(composerGitScent({ branch: "main", status: null })).toEqual({
      branch: "main",
      changedFiles: null,
    });
  });
});
