/**
 * 职责：校验脚本首条语句解析出的 meta 值，并给出 3.7 对齐表要求的形状。
 * 边界：只处理已经由 preflight 还原成 JSON 字面量的值，不解析源码、不依赖 acorn。
 * 不变量：name 与 description 必须是非空字符串；未知字段可以存在但不进入返回值。
 */

export interface WorkflowPhase {
  readonly title: string;
  readonly detail?: string;
  readonly model?: string;
}

export interface WorkflowMeta {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly phases?: readonly WorkflowPhase[];
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- 本包不进入 Effect 失败通道，错误由 runtime 显式转换。
export class MetaValidationError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`meta${path}: ${message}`);
    this.name = "MetaValidationError";
    this.path = path;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new MetaValidationError(path, "must be a string literal");
  if (value.trim().length === 0) throw new MetaValidationError(path, "must not be empty");
  return value;
}

function optionalString(value: unknown, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new MetaValidationError(path, "must be a string literal");
  return value;
}

function validatePhases(value: unknown): readonly WorkflowPhase[] {
  if (!Array.isArray(value)) throw new MetaValidationError(".phases", "must be an array literal");
  return value.map((entry, index) => {
    const path = `.phases[${index}]`;
    if (!isRecord(entry)) throw new MetaValidationError(path, "must be an object literal");
    const title = requireNonEmptyString(entry.title, `${path}.title`);
    const detail = optionalString(entry.detail, `${path}.detail`);
    const model = optionalString(entry.model, `${path}.model`);
    return {
      title,
      ...(detail === undefined ? {} : { detail }),
      ...(model === undefined ? {} : { model }),
    };
  });
}

export function validateMeta(raw: unknown): WorkflowMeta {
  if (!isRecord(raw)) throw new MetaValidationError("", "must be an object literal");
  const name = requireNonEmptyString(raw.name, ".name");
  const description = requireNonEmptyString(raw.description, ".description");
  const whenToUse = optionalString(raw.whenToUse, ".whenToUse");
  const phases = raw.phases === undefined ? undefined : validatePhases(raw.phases);
  return {
    name,
    description,
    ...(whenToUse === undefined ? {} : { whenToUse }),
    ...(phases === undefined ? {} : { phases }),
  };
}
