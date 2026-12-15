// 职责：纠正预算与升级阶梯：同模型纠正 2 次后按角色表换更强模型，用尽则转人工。
// 边界：纯逻辑；角色表文本的校验/重建由 pstack 的解析器负责，本文件只按角色取顺序与模型 id。
// 核心不变量：阶梯只上升不下降；只有一个模型时没有更强的可选，必须转人工；
// 同一份设置文本在委派（P30）与升级（P31）两条路径上的文法必须一致。

import { parseRoleModels as parseValidatedRoleModels } from "@n9tools/pstack/roleModels";

/** 与 workflowAgent 的 CORRECTIONS 保持一致：同模型最多纠正 2 次。 */
export const CORRECTION_LIMIT = 2;

const JUDGMENT_ROLE = "judgment and prose";

export type RoleModelTable = ReadonlyMap<string, ReadonlyArray<string>>;

const normalizeRole = (role: string): string =>
  role
    .replace(/\s+/gu, " ")
    .replace(/\s*,\s*/gu, ", ")
    .trim()
    .toLowerCase();

/**
 * 解析 pstack 角色表：每角色一行，`role: model[, model...]`。
 * 与 P30 的 `@n9tools/pstack/roleModels` 共用同一校验：未知、重复、空值与非法模型值的行
 * 整行不进入结果，因此流程路由不会采用委派路径判为非法的行。
 */
export function parseRoleModels(text: string): RoleModelTable {
  const table = new Map<string, ReadonlyArray<string>>();
  for (const entry of parseValidatedRoleModels(text).roles) {
    table.set(entry.role, entry.models);
  }
  return table;
}

/** 角色表里该角色的模型；找不到时按固定回退顺序找一个可用的角色。 */
const modelsFor = (table: RoleModelTable, role: string): ReadonlyArray<string> => {
  const own = table.get(normalizeRole(role));
  if (own !== undefined) return own;
  for (const fallback of ["judgment and prose", "feature, refactoring", "bug-fix"]) {
    const models = table.get(normalizeRole(fallback));
    if (models !== undefined) return models;
  }
  return [];
};

/** 路由与报告这类判断性工作只用 `judgment and prose` 角色，换工作模型不改变路由。 */
export const judgmentModel = (table: RoleModelTable): string | undefined =>
  modelsFor(table, JUDGMENT_ROLE)[0];

/** 角色表的值可以带推理档位（`model high`）；发请求时只取模型 id。 */
export const modelIdOf = (value: string): string => value.trim().split(/\s+/u)[0] ?? "";

/**
 * 下一个更强的模型：按角色表里该角色的顺序取下一条。
 * 比较的是模型 id（去掉 `model high` 这类档位后缀），所以首项带档位时不会把自己当成
 * 更强的模型；只有一个模型或当前已是最后一条时没有可换的模型，调用方必须转人工。
 */
export const strongerModelFor = (
  table: RoleModelTable,
  role: string,
  current: string | undefined,
): string | undefined => {
  const models = modelsFor(table, role);
  if (models.length === 0) return undefined;
  if (current === undefined) return models[0];
  const wanted = modelIdOf(current);
  const at = models.findIndex((model) => modelIdOf(model) === wanted);
  if (at === -1) return models.find((model) => modelIdOf(model) !== wanted);
  return models[at + 1];
};
