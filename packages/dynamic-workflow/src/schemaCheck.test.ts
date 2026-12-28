// 职责：覆盖 schema 矛盾检测与代理结果校验。
// 边界：只接受 JSON 数据；远程 $ref 与未知关键字不在本单元范围。
// 不变量：判定为矛盾的 schema 不存在可满足值，且必须在代理启动前报错。
import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";
import {
  assertAgentSchema,
  assertSchemaContradictionFree,
  SchemaContradictionError,
  validateJsonSchema,
} from "./schemaCheck.ts";

it("finds the required-key contradiction documented for additionalProperties: false", () => {
  expect(() =>
    assertSchemaContradictionFree({
      type: "object",
      properties: {},
      required: ["missing"],
      additionalProperties: false,
    }),
  ).toThrow(/required property "missing" is ruled out/);
});

it("finds const, enum, bound and allOf contradictions", () => {
  expect(() =>
    assertSchemaContradictionFree({
      type: "object",
      properties: { x: { type: "string", const: 1 } },
      required: ["x"],
    }),
  ).toThrow(SchemaContradictionError);
  expect(() => assertSchemaContradictionFree({ type: "string", enum: [] })).toThrow(
    /enum is empty/,
  );
  expect(() => assertSchemaContradictionFree({ type: "number", minimum: 10, maximum: 1 })).toThrow(
    /minimum 10/,
  );
  expect(() => assertSchemaContradictionFree({ allOf: [{ const: "a" }, { const: "b" }] })).toThrow(
    /two different constants/,
  );
  expect(() => assertSchemaContradictionFree({ not: {} })).toThrow(/forbids every value/);
  expect(() => assertSchemaContradictionFree({ type: [] })).toThrow(/type list is empty/);
});

it("accepts satisfiable schemas", () => {
  expect(() =>
    assertSchemaContradictionFree({
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" } },
        count: { type: "integer", minimum: 0, maximum: 10 },
      },
      required: ["files"],
      additionalProperties: false,
    }),
  ).not.toThrow();
});

it("does not accept an own __proto__ key through the prototype chain", () => {
  const schema = {
    type: "object",
    properties: { a: { type: "string" } },
    additionalProperties: false,
  };
  expect(validateJsonSchema(schema, JSON.parse('{"a":"x","__proto__":{"evil":1}}')).valid).toBe(
    false,
  );
  expect(validateJsonSchema(schema, { a: "x" })).toEqual({ valid: true });
  expect(() =>
    assertAgentSchema({
      type: "object",
      properties: {},
      required: ["__proto__"],
      additionalProperties: false,
    }),
  ).toThrow(/ruled out/);
});

it("requires an object root for agent schemas", () => {
  expect(() => assertAgentSchema({ type: "string" })).toThrow(/object at the root/);
  expect(() => assertAgentSchema(null)).toThrow(/object literal/);
  expect(() => assertAgentSchema({ type: "object", properties: {} })).not.toThrow();
});

it("validates agent results against the schema", () => {
  const schema = {
    type: "object",
    properties: {
      files: { type: "array", items: { type: "string" } },
      count: { type: "integer", minimum: 1 },
    },
    required: ["files"],
    additionalProperties: false,
  };
  expect(validateJsonSchema(schema, { files: ["a"], count: 2 })).toEqual({ valid: true });
  expect(validateJsonSchema(schema, { files: [1] }).valid).toBe(false);
  expect(validateJsonSchema(schema, {}).valid).toBe(false);
  expect(validateJsonSchema(schema, { files: [], extra: true }).valid).toBe(false);
  expect(validateJsonSchema({ type: "string", minLength: 3 }, "ab").valid).toBe(false);
  expect(validateJsonSchema({ anyOf: [{ type: "string" }, { type: "number" }] }, true).valid).toBe(
    false,
  );
  expect(validateJsonSchema({ oneOf: [{ type: "number" }, { type: "integer" }] }, 1).valid).toBe(
    false,
  );
  expect(validateJsonSchema({ not: { type: "string" } }, "x").valid).toBe(false);
  expect(validateJsonSchema({ not: { type: "string" } }, 1).valid).toBe(true);
});

it("returns a validation failure for an invalid pattern instead of throwing", () => {
  expect(() => validateJsonSchema({ type: "string", pattern: "(" }, "x")).not.toThrow();
  const direct = validateJsonSchema({ type: "string", pattern: "(" }, "x");
  expect(direct.valid).toBe(false);
  expect(direct.reason).toMatch(/pattern|regular expression/iu);
  const nested = validateJsonSchema(
    { type: "object", additionalProperties: { pattern: "(" } },
    { a: "x" },
  );
  expect(nested.valid).toBe(false);
  expect(nested.reason).toMatch(/pattern|regular expression/iu);
});

// A throw here leaves the agent call unsettled, so the run that waits for it never ends.
it("∀ schema and value, answers instead of throwing", () => {
  const text = fc.constantFrom("", "a", "(", "[", "a{2,1}", "\\\\", "^a$", "__proto__");
  const { schema } = fc.letrec<{ schema: unknown }>((tie) => ({
    schema: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      fc.jsonValue({ maxDepth: 1 }),
      fc.record(
        {
          type: fc.constantFrom("string", "object", "array", "number", "bogus", ["string", "null"]),
          pattern: text,
          minLength: fc.integer({ min: 0, max: 2 }),
          properties: fc.dictionary(text, tie("schema"), { maxKeys: 2 }),
          additionalProperties: tie("schema"),
          items: tie("schema"),
          anyOf: fc.array(tie("schema"), { maxLength: 2 }),
          oneOf: fc.array(tie("schema"), { maxLength: 2 }),
          not: tie("schema"),
        },
        { requiredKeys: [] },
      ),
    ),
  }));
  const value = fc.oneof(text, fc.dictionary(text, text), fc.jsonValue({ maxDepth: 2 }));
  fc.assert(
    fc.property(schema, value, (someSchema, someValue) => {
      expect(typeof validateJsonSchema(someSchema, someValue).valid).toBe("boolean");
    }),
    { numRuns: 1000 },
  );
  // Not vacuous: an unusable pattern is reached and refused.
  expect(validateJsonSchema({ pattern: "(" }, "a").valid).toBe(false);
});
