// 职责：解析并“校验后重建”pstack 角色模型表（每角色一行，沿用 pstack 格式）。
// 边界：只处理文本与固定角色集合；非法值的模型探测、回退顺序与设置 UI 属于 P31/P32。
// 不变量：合法行按固定角色顺序重建，非法行只进入 rejected，绝不进入重建结果。

export const ROLE_LABELS = [
  "feature, refactoring",
  "bug-fix",
  "perf-issue",
  "hillclimb",
  "judgment and prose",
  "arena runners",
  "arena cross-judge pool",
  "swarm workers",
  "interrogate reviewers",
] as const;

export type RoleLabel = (typeof ROLE_LABELS)[number];

export type RoleModelRejectionReason =
  | "unknown-role"
  | "duplicate-role"
  | "malformed-line"
  | "empty-value"
  | "invalid-value"
  | "single-role-list";

export interface RoleModelRejection {
  /** 1-based line number in the input. */
  readonly line: number;
  readonly text: string;
  readonly reason: RoleModelRejectionReason;
}

export interface RoleModelEntry {
  readonly role: RoleLabel;
  readonly models: ReadonlyArray<string>;
}

export interface RoleModelTable {
  readonly defaults: number | undefined;
  readonly budget: string | undefined;
  readonly roles: ReadonlyArray<RoleModelEntry>;
  readonly rejected: ReadonlyArray<RoleModelRejection>;
}

const PANEL_ROLES: ReadonlySet<RoleLabel> = new Set([
  "arena runners",
  "arena cross-judge pool",
  "interrogate reviewers",
]);

const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);
const MODEL_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u;
const DEFAULTS_PATTERN = /^#\s*defaults:\s*(\d+)\s*$/u;
const BUDGET_PATTERN = /^#\s*budget:\s*(.+?)\s*$/u;

const normalizeRole = (role: string): string =>
  role
    .replace(/\s+/gu, " ")
    .replace(/\s*,\s*/gu, ", ")
    .trim();

const ROLE_BY_NORMALIZED = new Map<string, RoleLabel>(
  ROLE_LABELS.map((label): [string, RoleLabel] => [normalizeRole(label), label]),
);

const isModelValue = (value: string): boolean => {
  if (value === "inherit-parent" || value === "auto") return true;
  const tokens = value.split(/\s+/u);
  if (tokens.length === 1) return MODEL_TOKEN_PATTERN.test(tokens[0] ?? "");
  if (tokens.length === 2) {
    return MODEL_TOKEN_PATTERN.test(tokens[0] ?? "") && EFFORTS.has(tokens[1] ?? "");
  }
  return false;
};

export function parseRoleModels(text: string): RoleModelTable {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  let frontmatterEnd = -1;
  const firstNonEmpty = lines.findIndex((line) => line.trim() !== "");
  if (firstNonEmpty !== -1 && lines[firstNonEmpty]?.trim() === "---") {
    const closing = lines.findIndex(
      (line, index) => index > firstNonEmpty && line.trim() === "---",
    );
    if (closing !== -1) frontmatterEnd = closing;
  }

  const roles: Array<RoleModelEntry> = [];
  const rejected: Array<RoleModelRejection> = [];
  const seen = new Set<RoleLabel>();
  let defaults: number | undefined;
  let budget: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    if (index <= frontmatterEnd) continue;
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) {
      const defaultsMatch = DEFAULTS_PATTERN.exec(trimmed);
      if (defaultsMatch?.[1] !== undefined) defaults = Number.parseInt(defaultsMatch[1], 10);
      const budgetMatch = BUDGET_PATTERN.exec(trimmed);
      if (budgetMatch?.[1] !== undefined) budget = budgetMatch[1];
      continue;
    }

    const separator = line.indexOf(":");
    if (separator === -1) {
      rejected.push({ line: index + 1, text: line, reason: "malformed-line" });
      continue;
    }
    const role = ROLE_BY_NORMALIZED.get(normalizeRole(line.slice(0, separator)));
    if (role === undefined) {
      rejected.push({ line: index + 1, text: line, reason: "unknown-role" });
      continue;
    }
    if (seen.has(role)) {
      rejected.push({ line: index + 1, text: line, reason: "duplicate-role" });
      continue;
    }

    const models = line
      .slice(separator + 1)
      .split(",")
      .map((value) => value.trim());
    if (models.length === 0 || models.some((value) => value === "")) {
      rejected.push({ line: index + 1, text: line, reason: "empty-value" });
      continue;
    }
    if (!models.every(isModelValue) || new Set(models).size !== models.length) {
      rejected.push({ line: index + 1, text: line, reason: "invalid-value" });
      continue;
    }
    if (!PANEL_ROLES.has(role) && models.length !== 1) {
      rejected.push({ line: index + 1, text: line, reason: "single-role-list" });
      continue;
    }
    seen.add(role);
    roles.push({ role, models });
  }

  return { defaults, budget, roles, rejected };
}

export function rebuildRoleModels(text: string): string {
  const table = parseRoleModels(text);
  const lines: Array<string> = [];
  if (table.defaults !== undefined) lines.push(`# defaults: ${table.defaults}`);
  if (table.budget !== undefined) lines.push(`# budget: ${table.budget}`);
  for (const label of ROLE_LABELS) {
    const entry = table.roles.find((role) => role.role === label);
    if (entry !== undefined) lines.push(`${label}: ${entry.models.join(", ")}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}
