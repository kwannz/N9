/**
 * 职责：在代理启动前找出自相矛盾的 JSON Schema，并提供结果校验供替身代理使用。
 * 边界：只接受 JSON 数据；不支持 $ref 等远程引用，未知关键字按无约束处理。
 * 不变量：判定为矛盾的 schema 不存在任何可满足的值；校验器只返回结果，不抛异常。
 */

// oxlint-disable-next-line effecttsgo/extends-native-error -- 本包不进入 Effect 失败通道，错误由 runtime 显式转换。
export class SchemaContradictionError extends Error {
  readonly path: string;

  constructor(path: string, reason: string) {
    super(`schema at ${path} is contradictory: ${reason}`);
    this.name = "SchemaContradictionError";
    this.path = path;
  }
}

export interface SchemaValidation {
  readonly valid: boolean;
  readonly reason?: string;
}

type JsonType = "null" | "boolean" | "object" | "array" | "number" | "string" | "integer";
const JSON_TYPES: readonly JsonType[] = [
  "null",
  "boolean",
  "object",
  "array",
  "number",
  "string",
  "integer",
];

interface Analysis {
  readonly impossible: boolean;
  readonly reason?: string;
  readonly path?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonType(value: unknown): value is JsonType {
  return typeof value === "string" && (JSON_TYPES as readonly string[]).includes(value);
}

function valueMatchesType(value: unknown, type: JsonType): boolean {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isRecord(value);
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) || isRecord(right)) {
    if (!isRecord(left) || !isRecord(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => key in right && deepEqual(left[key], right[key]));
  }
  return false;
}

function declaredTypes(
  schema: Record<string, unknown>,
  path: string,
): readonly JsonType[] | Analysis {
  const type = schema.type;
  if (type === undefined) return [];
  if (typeof type === "string") {
    if (!isJsonType(type))
      return {
        impossible: true,
        path: `${path}.type`,
        reason: `unknown type ${JSON.stringify(type)}`,
      };
    return [type];
  }
  if (Array.isArray(type)) {
    if (type.length === 0)
      return { impossible: true, path: `${path}.type`, reason: "type list is empty" };
    const types: JsonType[] = [];
    for (const item of type) {
      if (!isJsonType(item)) {
        return {
          impossible: true,
          path: `${path}.type`,
          reason: `unknown type ${JSON.stringify(item)}`,
        };
      }
      types.push(item);
    }
    return types;
  }
  return {
    impossible: true,
    path: `${path}.type`,
    reason: "type must be a string or an array of strings",
  };
}

function isAnalysis(value: unknown): value is Analysis {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberKeyword(
  schema: Record<string, unknown>,
  key: string,
  path: string,
): number | Analysis | undefined {
  const value = schema[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { impossible: true, path: `${path}.${key}`, reason: `${key} must be a finite number` };
  }
  return value;
}

function analyze(schema: unknown, path: string): Analysis {
  if (schema === false) return { impossible: true, path, reason: "the schema rejects every value" };
  if (schema === true) return { impossible: false };
  if (!isRecord(schema))
    return { impossible: true, path, reason: "schema must be an object or boolean literal" };

  const types = declaredTypes(schema, path);
  if (isAnalysis(types)) return types;

  const hasConst = Object.prototype.hasOwnProperty.call(schema, "const");
  const constValue = schema.const;

  if (hasConst && types.length > 0 && !types.some((type) => valueMatchesType(constValue, type))) {
    return {
      impossible: true,
      path: `${path}.const`,
      reason: `const ${JSON.stringify(constValue)} does not match the declared type`,
    };
  }

  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum))
      return { impossible: true, path: `${path}.enum`, reason: "enum must be an array" };
    if (schema.enum.length === 0)
      return { impossible: true, path: `${path}.enum`, reason: "enum is empty" };
    if (hasConst && !schema.enum.some((item) => deepEqual(item, constValue))) {
      return {
        impossible: true,
        path: `${path}.enum`,
        reason: "const is not one of the enum values",
      };
    }
    if (types.length > 0) {
      const matching = schema.enum.filter((item) =>
        types.some((type) => valueMatchesType(item, type)),
      );
      if (matching.length === 0) {
        return {
          impossible: true,
          path: `${path}.enum`,
          reason: "no enum value matches the declared type",
        };
      }
    }
  }

  const minimum = numberKeyword(schema, "minimum", path);
  if (isAnalysis(minimum)) return minimum;
  const maximum = numberKeyword(schema, "maximum", path);
  if (isAnalysis(maximum)) return maximum;
  const exclusiveMinimum = numberKeyword(schema, "exclusiveMinimum", path);
  if (isAnalysis(exclusiveMinimum)) return exclusiveMinimum;
  const exclusiveMaximum = numberKeyword(schema, "exclusiveMaximum", path);
  if (isAnalysis(exclusiveMaximum)) return exclusiveMaximum;
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    return {
      impossible: true,
      path,
      reason: `minimum ${minimum} is greater than maximum ${maximum}`,
    };
  }
  if (
    exclusiveMinimum !== undefined &&
    exclusiveMaximum !== undefined &&
    exclusiveMinimum >= exclusiveMaximum
  ) {
    return {
      impossible: true,
      path,
      reason: `exclusiveMinimum ${exclusiveMinimum} is not less than exclusiveMaximum ${exclusiveMaximum}`,
    };
  }
  if (minimum !== undefined && exclusiveMaximum !== undefined && minimum >= exclusiveMaximum) {
    return {
      impossible: true,
      path,
      reason: `minimum ${minimum} is not less than exclusiveMaximum ${exclusiveMaximum}`,
    };
  }
  if (exclusiveMinimum !== undefined && maximum !== undefined && exclusiveMinimum >= maximum) {
    return {
      impossible: true,
      path,
      reason: `exclusiveMinimum ${exclusiveMinimum} is not less than maximum ${maximum}`,
    };
  }

  const minLength = numberKeyword(schema, "minLength", path);
  if (isAnalysis(minLength)) return minLength;
  const maxLength = numberKeyword(schema, "maxLength", path);
  if (isAnalysis(maxLength)) return maxLength;
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    return {
      impossible: true,
      path,
      reason: `minLength ${minLength} is greater than maxLength ${maxLength}`,
    };
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== "string") {
      return { impossible: true, path: `${path}.pattern`, reason: "pattern must be a string" };
    }
    try {
      RegExp(schema.pattern);
    } catch {
      return {
        impossible: true,
        path: `${path}.pattern`,
        reason: "pattern is not a valid regular expression",
      };
    }
  }

  const minItems = numberKeyword(schema, "minItems", path);
  if (isAnalysis(minItems)) return minItems;
  const maxItems = numberKeyword(schema, "maxItems", path);
  if (isAnalysis(maxItems)) return maxItems;
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
    return {
      impossible: true,
      path,
      reason: `minItems ${minItems} is greater than maxItems ${maxItems}`,
    };
  }
  if (schema.items !== undefined && !Array.isArray(schema.items)) {
    const items = analyze(schema.items, `${path}.items`);
    if (items.impossible && (minItems ?? 0) >= 1) {
      return {
        impossible: true,
        path: `${path}.items`,
        reason: "items are impossible but at least one item is required",
      };
    }
  }

  const minProperties = numberKeyword(schema, "minProperties", path);
  if (isAnalysis(minProperties)) return minProperties;
  const maxProperties = numberKeyword(schema, "maxProperties", path);
  if (isAnalysis(maxProperties)) return maxProperties;
  if (minProperties !== undefined && maxProperties !== undefined && minProperties > maxProperties) {
    return {
      impossible: true,
      path,
      reason: `minProperties ${minProperties} is greater than maxProperties ${maxProperties}`,
    };
  }

  const properties = schema.properties;
  const propertySchemas = isRecord(properties) ? properties : undefined;
  if (properties !== undefined && propertySchemas === undefined) {
    return { impossible: true, path: `${path}.properties`, reason: "properties must be an object" };
  }
  let required: readonly string[] = [];
  if (schema.required !== undefined) {
    if (
      !Array.isArray(schema.required) ||
      schema.required.some((item) => typeof item !== "string")
    ) {
      return {
        impossible: true,
        path: `${path}.required`,
        reason: "required must be an array of strings",
      };
    }
    required = schema.required;
  }
  if (schema.additionalProperties === false) {
    for (const key of required) {
      if (
        propertySchemas === undefined ||
        !Object.prototype.hasOwnProperty.call(propertySchemas, key)
      ) {
        return {
          impossible: true,
          path: `${path}.required`,
          reason: `required property ${JSON.stringify(key)} is ruled out by additionalProperties: false`,
        };
      }
    }
  }
  if (propertySchemas !== undefined) {
    for (const [key, propertySchema] of Object.entries(propertySchemas)) {
      const property = analyze(propertySchema, `${path}.properties[${JSON.stringify(key)}]`);
      if (property.impossible && required.includes(key)) {
        return {
          ...property,
          reason: `required property ${JSON.stringify(key)} is impossible: ${property.reason ?? "no value can satisfy it"}`,
        };
      }
    }
  }

  if (schema.allOf !== undefined) {
    if (!Array.isArray(schema.allOf))
      return { impossible: true, path: `${path}.allOf`, reason: "allOf must be an array" };
    if (schema.allOf.length === 0)
      return { impossible: true, path: `${path}.allOf`, reason: "allOf is empty" };
    const constants: unknown[] = [];
    for (const [index, branch] of schema.allOf.entries()) {
      const result = analyze(branch, `${path}.allOf[${index}]`);
      if (result.impossible) return result;
      if (isRecord(branch) && Object.prototype.hasOwnProperty.call(branch, "const")) {
        if (constants.length > 0 && !deepEqual(constants[0], branch.const)) {
          return {
            impossible: true,
            path: `${path}.allOf`,
            reason: "allOf requires two different constants",
          };
        }
        constants.push(branch.const);
      }
    }
  }

  for (const keyword of ["anyOf", "oneOf"] as const) {
    const branches = schema[keyword];
    if (branches === undefined) continue;
    if (!Array.isArray(branches))
      return {
        impossible: true,
        path: `${path}.${keyword}`,
        reason: `${keyword} must be an array`,
      };
    if (branches.length === 0)
      return { impossible: true, path: `${path}.${keyword}`, reason: `${keyword} is empty` };
    if (
      branches.every((branch, index) => analyze(branch, `${path}.${keyword}[${index}]`).impossible)
    ) {
      return { impossible: true, path: `${path}.${keyword}`, reason: "every branch is impossible" };
    }
  }

  if (schema.not === true)
    return { impossible: true, path: `${path}.not`, reason: "not: true forbids every value" };
  if (isRecord(schema.not) && Object.keys(schema.not).length === 0) {
    return { impossible: true, path: `${path}.not`, reason: "not: {} forbids every value" };
  }

  return { impossible: false };
}

export function assertSchemaContradictionFree(schema: unknown): void {
  const result = analyze(schema, "schema");
  if (result.impossible) {
    throw new SchemaContradictionError(
      result.path ?? "schema",
      result.reason ?? "no value can satisfy it",
    );
  }
}

export function assertAgentSchema(schema: unknown): void {
  if (schema !== false && !isRecord(schema)) {
    throw new SchemaContradictionError("schema", "agent schema must be an object literal");
  }
  if (isRecord(schema) && schema.type !== undefined) {
    const types = declaredTypes(schema, "schema");
    if (isAnalysis(types))
      throw new SchemaContradictionError(types.path ?? "schema", types.reason ?? "invalid type");
    if (!types.includes("object")) {
      throw new SchemaContradictionError(
        "schema.type",
        "agent schema must describe an object at the root",
      );
    }
  }
  assertSchemaContradictionFree(schema);
}

function fail(path: string, reason: string): SchemaValidation {
  return { valid: false, reason: `${path}: ${reason}` };
}

function validate(schema: unknown, value: unknown, path: string): SchemaValidation {
  if (schema === true) return { valid: true };
  if (schema === false) return fail(path, "the schema rejects every value");
  if (!isRecord(schema)) return fail(path, "schema is not an object");

  const types = declaredTypes(schema, path);
  if (isAnalysis(types)) return fail(path, types.reason ?? "invalid type");
  if (types.length > 0 && !types.some((type) => valueMatchesType(value, type))) {
    return fail(
      path,
      `expected ${types.join(" or ")}, received ${Array.isArray(value) ? "array" : value === null ? "null" : typeof value}`,
    );
  }
  if (Object.prototype.hasOwnProperty.call(schema, "const") && !deepEqual(schema.const, value)) {
    return fail(path, `expected const ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum !== undefined) {
    if (!Array.isArray(schema.enum)) return fail(path, "enum is not an array");
    if (!schema.enum.some((item) => deepEqual(item, value)))
      return fail(path, "value is not one of the enum values");
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum)
      return fail(path, `value is less than minimum ${schema.minimum}`);
    if (typeof schema.maximum === "number" && value > schema.maximum)
      return fail(path, `value is greater than maximum ${schema.maximum}`);
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      return fail(path, `value is not greater than exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      return fail(path, `value is not less than exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength)
      return fail(path, "string is shorter than minLength");
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength)
      return fail(path, "string is longer than maxLength");
    if (typeof schema.pattern === "string") {
      let pattern: RegExp;
      try {
        pattern = new RegExp(schema.pattern);
      } catch {
        // An optional property may carry one: the contradiction check rejects only required ones.
        return fail(`${path}.pattern`, "pattern is not a valid regular expression");
      }
      if (!pattern.test(value)) return fail(path, "string does not match pattern");
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems)
      return fail(path, "array is shorter than minItems");
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems)
      return fail(path, "array is longer than maxItems");
    if (schema.items !== undefined && !Array.isArray(schema.items)) {
      for (const [index, item] of value.entries()) {
        const result = validate(schema.items, item, `${path}[${index}]`);
        if (!result.valid) return result;
      }
    }
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === "number" && keys.length < schema.minProperties) {
      return fail(path, "object has fewer properties than minProperties");
    }
    if (typeof schema.maxProperties === "number" && keys.length > schema.maxProperties) {
      return fail(path, "object has more properties than maxProperties");
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.prototype.hasOwnProperty.call(value, key)) {
          return fail(path, `missing required property ${JSON.stringify(key)}`);
        }
      }
    }
    const properties = isRecord(schema.properties) ? schema.properties : undefined;
    for (const [key, item] of Object.entries(value)) {
      // `properties[key]` 会沿原型链查到 Object.prototype：own "__proto__" 会被误判为已声明。
      const propertySchema =
        properties !== undefined && Object.prototype.hasOwnProperty.call(properties, key)
          ? properties[key]
          : undefined;
      if (propertySchema !== undefined) {
        const result = validate(propertySchema, item, `${path}.${key}`);
        if (!result.valid) return result;
      } else if (schema.additionalProperties === false) {
        return fail(path, `unexpected property ${JSON.stringify(key)}`);
      } else if (isRecord(schema.additionalProperties)) {
        const result = validate(schema.additionalProperties, item, `${path}.${key}`);
        if (!result.valid) return result;
      }
    }
  }
  if (Array.isArray(schema.allOf)) {
    for (const [index, branch] of schema.allOf.entries()) {
      const result = validate(branch, value, `${path}.allOf[${index}]`);
      if (!result.valid) return result;
    }
  }
  if (Array.isArray(schema.anyOf)) {
    if (
      !schema.anyOf.some(
        (branch, index) => validate(branch, value, `${path}.anyOf[${index}]`).valid,
      )
    ) {
      return fail(path, "value matches none of the anyOf branches");
    }
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch, index) => validate(branch, value, `${path}.oneOf[${index}]`).valid,
    ).length;
    if (matches !== 1)
      return fail(path, `value matches ${matches} oneOf branches, expected exactly one`);
  }
  if (schema.not !== undefined && validate(schema.not, value, `${path}.not`).valid) {
    return fail(path, "value matches the forbidden not schema");
  }
  return { valid: true };
}

export function validateJsonSchema(schema: unknown, value: unknown): SchemaValidation {
  return validate(schema, value, "value");
}
