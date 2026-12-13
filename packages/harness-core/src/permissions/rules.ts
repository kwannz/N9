// 职责：权限规则的形状、解析、匹配与项目层的收紧过滤。
// 边界：纯数据与纯函数；不读文件、不依赖 Pi 类型。
// 不变量：项目层只保留 ask/deny；任何非法规则都不得被解释为放行；匹配不区分大小写。

export type PermissionRuleEffect = "allow" | "ask" | "deny";

/**
 * 一条规则。`tool` 省略或为 `*` 表示所有工具；`match` 省略表示该工具的所有调用，
 * 否则是调用文本里的字面量片段（命令串、写入路径或参数 JSON）。
 */
export interface PermissionRule {
  readonly effect: PermissionRuleEffect;
  readonly tool?: string | undefined;
  readonly match?: string | undefined;
}

export interface PermissionRuleSet {
  readonly managed: ReadonlyArray<PermissionRule>;
  readonly user: ReadonlyArray<PermissionRule>;
  readonly project: ReadonlyArray<PermissionRule>;
}

function isPermissionRuleEffect(value: unknown): value is PermissionRuleEffect {
  return value === "allow" || value === "ask" || value === "deny";
}

function parseRule(value: unknown): PermissionRule | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!isPermissionRuleEffect(record["effect"])) return undefined;
  const tool = record["tool"];
  const match = record["match"];
  if (tool !== undefined && typeof tool !== "string") return undefined;
  if (match !== undefined && typeof match !== "string") return undefined;
  // 空工具名与空匹配都没有意义；按缺省处理，避免把非法输入当作通配。
  return {
    effect: record["effect"],
    ...(tool === undefined || tool.trim() === "" ? {} : { tool: tool.trim() }),
    ...(match === undefined || match === "" ? {} : { match }),
  };
}

/** 严格解析规则数组；任一元素非法时返回 undefined，由调用方按 fail-closed 处理。 */
export function parsePermissionRules(value: unknown): ReadonlyArray<PermissionRule> | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const rules: Array<PermissionRule> = [];
  for (const entry of value) {
    const rule = parseRule(entry);
    if (rule === undefined) return undefined;
    rules.push(rule);
  }
  return rules;
}

/** 项目层只能收紧：去掉 allow，保留 ask/deny。 */
export function tighteningRules(
  rules: ReadonlyArray<PermissionRule> | undefined,
): ReadonlyArray<PermissionRule> {
  return (rules ?? []).filter((rule) => rule.effect !== "allow");
}

const sameTool = (left: string, right: string): boolean =>
  left.toLowerCase() === right.toLowerCase();

function ruleMatches(rule: PermissionRule, toolName: string, callText: string): boolean {
  const tool = rule.tool ?? "*";
  if (tool !== "*" && !sameTool(tool, toolName)) return false;
  if (rule.match === undefined) return true;
  return callText.toLowerCase().includes(rule.match.toLowerCase());
}

export function matchingRuleEffects(
  rules: ReadonlyArray<PermissionRule>,
  toolName: string,
  callText: string,
): ReadonlySet<PermissionRuleEffect> {
  const effects = new Set<PermissionRuleEffect>();
  for (const rule of rules) {
    if (ruleMatches(rule, toolName, callText)) effects.add(rule.effect);
  }
  return effects;
}

/** 无 match 的 deny 规则表示整个工具被禁用，可从工具列表里隐藏。 */
export function deniedToolNames(
  rules: ReadonlyArray<PermissionRule>,
  availableToolNames: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const denied = new Set<string>();
  for (const rule of rules) {
    if (rule.effect !== "deny" || rule.match !== undefined) continue;
    const tool = rule.tool ?? "*";
    if (tool === "*") return [...availableToolNames];
    denied.add(tool.toLowerCase());
  }
  return availableToolNames.filter((name) => denied.has(name.toLowerCase()));
}
