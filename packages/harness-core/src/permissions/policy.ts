// 职责：解析用户层/托管层策略文件与项目层规则文件，产出可判定的规则集。
// 边界：只做 JSON 形状校验；文件读取由绑定层完成，本模块不访问文件系统。
// 不变量：策略文件任一规则非法时整份标记为不可读（fail closed）；项目层的 allow 永远被丢弃。

import { parsePermissionRules, tighteningRules, type PermissionRule } from "./rules.ts";

export interface PermissionPolicy {
  readonly managed: ReadonlyArray<PermissionRule>;
  readonly user: ReadonlyArray<PermissionRule>;
  /** 文件损坏或形状非法：调用方必须把每次调用降为询问。 */
  readonly unreadable: boolean;
}

export const EMPTY_PERMISSION_POLICY: PermissionPolicy = {
  managed: [],
  user: [],
  unreadable: false,
};

const MALFORMED_PERMISSION_POLICY: PermissionPolicy = {
  managed: [],
  user: [],
  unreadable: true,
};

/**
 * 策略文件形状：`{ "managed": [...], "user": [...] }`，未知键忽略。
 * 顶层不是对象、或任一规则数组非法，都按不可读处理：丢失一条 deny 会放宽权限。
 */
export function parsePermissionPolicy(value: unknown): PermissionPolicy {
  if (value === undefined) return EMPTY_PERMISSION_POLICY;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return MALFORMED_PERMISSION_POLICY;
  }
  const record = value as Record<string, unknown>;
  const managed = parsePermissionRules(record["managed"]);
  const user = parsePermissionRules(record["user"]);
  if (managed === undefined || user === undefined) return MALFORMED_PERMISSION_POLICY;
  return { managed, user, unreadable: false };
}

export function parsePermissionPolicyJson(raw: string | undefined): PermissionPolicy {
  if (raw === undefined || raw.trim().length === 0) return EMPTY_PERMISSION_POLICY;
  try {
    return parsePermissionPolicy(JSON.parse(raw));
  } catch {
    return MALFORMED_PERMISSION_POLICY;
  }
}

/**
 * 项目层文件形状：`{ "rules": [...] }` 或裸数组。只保留 ask/deny。
 * 解析失败返回空数组：项目层只能收紧，丢弃它不会放宽任何现有权限。
 */
export function parseProjectPermissionRules(value: unknown): ReadonlyArray<PermissionRule> {
  const raw =
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)["rules"]
      : value;
  const parsed = parsePermissionRules(raw);
  return tighteningRules(parsed ?? []);
}

export function parseProjectPermissionRulesJson(
  raw: string | undefined,
): ReadonlyArray<PermissionRule> {
  if (raw === undefined || raw.trim().length === 0) return [];
  try {
    return parseProjectPermissionRules(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * 模型可见：工具被规则整体拒绝时的原因。扩展绑定与模型可见面快照共用这一处文本。
 */
export const deniedByPolicyMessage = (toolName: string): string =>
  `${toolName} is denied by policy.`;
