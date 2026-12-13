// 职责：覆盖 3.7 对齐表中 meta 的每条加载规则。
// 边界：只经由 preflight 的公开入口断言，不直接调用 acorn。
// 不变量：首条语句、纯字面量、name/description 必填三条规则任何一条被绕过都算回归。
import { expect, it } from "vite-plus/test";
import { preflight, PreflightError } from "./preflight.ts";

function expectMetaError(script: string, pattern: RegExp): void {
  try {
    preflight(script);
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).code).toBe("meta");
    expect((error as Error).message).toMatch(pattern);
    return;
  }
  throw new Error(`expected preflight to reject the script: ${script}`);
}

const VALID = `export const meta = { name: "audit", description: "Audit the routes" }`;

it("accepts the full meta shape and keeps optional fields", () => {
  const result = preflight(
    `export const meta = {
      name: "audit",
      description: "Audit the routes",
      whenToUse: "When the user asks for a review",
      phases: [{ title: "Scan", detail: "Find files", model: "fast" }, { title: "Verify" }],
    }
    return 1`,
  );
  expect(result.meta).toEqual({
    name: "audit",
    description: "Audit the routes",
    whenToUse: "When the user asks for a review",
    phases: [{ title: "Scan", detail: "Find files", model: "fast" }, { title: "Verify" }],
  });
});

it("accepts a plain const meta statement as well as the exported form", () => {
  expect(preflight(`const meta = { name: "a", description: "b" }; return 1`).meta.name).toBe("a");
  expect(preflight(VALID).meta.description).toBe("Audit the routes");
});

it("allows parenthesized object literals and negative number literals", () => {
  const result = preflight(
    `export const meta = ({ name: "a", description: "b", retries: -3, nested: { limit: -1 } })`,
  );
  expect(result.meta.name).toBe("a");
});

it("rejects meta that is not the first statement", () => {
  expectMetaError(`const before = 1;\n${VALID}`, /first statement/);
  expectMetaError(`"use strict";\n${VALID}`, /first statement/);
});

it("rejects non-literal meta values", () => {
  expectMetaError(
    `export const meta = { name: NAME, description: "b" }`,
    /must be literals|found Identifier/,
  );
  expectMetaError(
    `export const meta = { name: "a", description: "b", phases: makePhases() }`,
    /must be literals|found CallExpression/,
  );
  expectMetaError(
    'export const meta = { name: `a`, description: "b" }',
    /template literals are not allowed/,
  );
  expectMetaError(
    `export const meta = { ...BASE, name: "a", description: "b" }`,
    /spread is not allowed/,
  );
  expectMetaError(`export const meta = { name, description: "b" }`, /plain key: value|spread/);
});

it("rejects getters, methods and computed keys in meta", () => {
  expectMetaError(
    `export const meta = { name: "a", description: "b", get phases() { return [] } }`,
    /plain key: value/,
  );
  expectMetaError(
    `export const meta = { name: "a", description: "b", phases: function () {} }`,
    /must be literals/,
  );
  expectMetaError(`export const meta = { ["name"]: "a", description: "b" }`, /plain key: value/);
});

it("requires name and description as non-empty strings", () => {
  expectMetaError(`export const meta = { description: "b" }`, /meta\.name/);
  expectMetaError(`export const meta = { name: "a" }`, /meta\.description/);
  expectMetaError(`export const meta = { name: "", description: "b" }`, /must not be empty/);
  expectMetaError(`export const meta = { name: 1, description: "b" }`, /meta\.name/);
});

it("validates the phases shape", () => {
  expectMetaError(`export const meta = { name: "a", description: "b", phases: {} }`, /phases/);
  expectMetaError(
    `export const meta = { name: "a", description: "b", phases: [{ detail: "x" }] }`,
    /phases\[0\]\.title/,
  );
  expectMetaError(
    `export const meta = { name: "a", description: "b", phases: [{ title: "x", model: 2 }] }`,
    /phases\[0\]\.model/,
  );
});

it("allows unknown literal keys for forward compatibility", () => {
  expect(
    preflight(`export const meta = { name: "a", description: "b", extra: ["x", 1, true, null] }`)
      .meta,
  ).toEqual({ name: "a", description: "b" });
});
