// 职责：输入框控制栏的信息气味纯推导：Git 分支/变更文件数、上下文水位色阶与高权限模式标识。
// 边界：只处理 VcsStatusResult、上下文百分比与 RuntimeMode；不读全局状态、不发请求。
// 不变量：上下文 >=75% 才进入温和提示色阶，>=90% 升为高强度；无仓库或未知状态不伪造分支/文件数。
import type { VcsStatusResult } from "@t4tools/contracts";
import type { RuntimeMode } from "@t4tools/contracts";

export type ComposerContextScent = "normal" | "elevated" | "critical";

export function composerContextScent(
  usedPercentage: number | null | undefined,
): ComposerContextScent {
  if (typeof usedPercentage !== "number" || !Number.isFinite(usedPercentage)) return "normal";
  if (usedPercentage >= 90) return "critical";
  if (usedPercentage >= 75) return "elevated";
  return "normal";
}

export function composerChangedFiles(
  status: Pick<
    VcsStatusResult,
    "isRepo" | "hasWorkingTreeChanges" | "workingTree" | "refName"
  > | null,
): number | null {
  if (status === null || !status.isRepo) return null;
  if (!status.hasWorkingTreeChanges) return 0;
  return status.workingTree.fileCount ?? status.workingTree.files.length;
}

export interface ComposerGitScent {
  readonly branch: string | null;
  readonly changedFiles: number | null;
}

export function composerGitScent(input: {
  readonly branch: string | null | undefined;
  readonly status: Pick<
    VcsStatusResult,
    "isRepo" | "hasWorkingTreeChanges" | "workingTree" | "refName"
  > | null;
}): ComposerGitScent {
  const branch = input.status?.isRepo
    ? (input.status.refName ?? input.branch ?? null)
    : (input.branch ?? null);
  return { branch, changedFiles: composerChangedFiles(input.status) };
}

export function isHighPrivilegeMode(mode: RuntimeMode): boolean {
  return mode === "full-access";
}
