// 职责：覆盖预检的导入、导出、顶层 await/return、TypeScript 语法与嵌套 workflow() 规则。
// 边界：预检是静态分析，不执行脚本；运行期逃逸由 escape.test.ts 覆盖。
// 不变量：静态 import 与直接 import() 永远在脚本启动前失败。
import { expect, it } from "vite-plus/test";
import { preflight, PreflightError } from "./preflight.ts";

const META = `export const meta = { name: "probe", description: "probe" };`;

function expectCode(script: string, code: PreflightError["code"]): PreflightError {
  try {
    preflight(`${META}\n${script}`);
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).code).toBe(code);
    return error as PreflightError;
  }
  throw new Error(`expected preflight to reject:\n${script}`);
}

it("rejects static imports", () => {
  expectCode(`import { readFile } from "node:fs";`, "import");
  expectCode(`import * as fs from "node:fs";`, "import");
  expectCode(`import "node:fs";`, "import");
});

it("rejects every direct import() spelling", () => {
  expectCode(`const fs = await import("node:fs");`, "import");
  expectCode(`const load = () => import("node:fs");`, "import");
  expectCode(`const name = "node:fs"; const fs = await import(name);`, "import");
  expectCode(`function f() { return import("node:fs"); }`, "import");
});

it("rejects re-exports and non-meta exports", () => {
  expectCode(`export { readFile } from "node:fs";`, "export");
  expectCode(`export * from "node:fs";`, "export");
  expectCode(`export default 1;`, "export");
  expectCode(`const x = 1; export { x };`, "export");
});

it("accepts top-level await and top-level return", () => {
  const result = preflight(`${META}\nconst value = await Promise.resolve(1);\nreturn value;`);
  expect(result.meta.name).toBe("probe");
});

it("rejects TypeScript syntax with a syntax error", () => {
  const error = expectCode(`const value: number = 1;`, "syntax");
  expect(error.line).toBeGreaterThan(0);
});

it("reports syntax error positions", () => {
  try {
    preflight(`export const meta = { name: "a", description: "b" };\nconst = 2;`, {
      filename: "broken.js",
    });
    throw new Error("expected a syntax error");
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).filename).toBe("broken.js");
    expect((error as PreflightError).line).toBe(2);
    expect((error as Error).message).toContain("broken.js:2:");
  }
});

it("allows indirect import() through eval or Function at preflight time", () => {
  const result = preflight(
    `${META}\nconst loader = new Function("return import('node:fs')");\nreturn typeof loader;`,
  );
  expect(result.meta.name).toBe("probe");
});

it("rejects workflow() inside a nested workflow but allows it in a top-level script", () => {
  const topLevel = preflight(`${META}\nreturn await workflow("inner", {});`);
  expect(topLevel.meta.name).toBe("probe");
  try {
    preflight(`${META}\nreturn await workflow("inner", {});`, { nestingDepth: 1 });
    throw new Error("expected a nested-workflow rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).code).toBe("nested-workflow");
  }
  try {
    preflight(`${META}\nreturn await workflow?.("inner", {});`, { nestingDepth: 1 });
    throw new Error("expected a nested-workflow rejection");
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError);
    expect((error as PreflightError).code).toBe("nested-workflow");
  }
});

it("keeps the body the same length and line count, only blanking the export keyword", () => {
  const source = `${META}\nconst value = 1;\nreturn value;`;
  const result = preflight(source);
  expect(result.body.length).toBe(source.length);
  expect(result.body.split("\n").length).toBe(source.split("\n").length);
  expect(result.body.startsWith(`${" ".repeat("export ".length)}const meta`)).toBe(true);
  expect(result.body).not.toContain("export");
});

it("preserves line breaks when blanking a meta export that spans lines", () => {
  const source = `export
const meta = { name: "probe", description: "probe" }
const value = 1;
throw new Error("boom")`;
  const result = preflight(source);
  expect(result.body.length).toBe(source.length);
  expect(result.body.split("\n")).toHaveLength(source.split("\n").length);

  const commented = `export/*
a
b */const meta = { name: "probe", description: "probe" }
return 1`;
  const commentedResult = preflight(commented);
  expect(commentedResult.body).toHaveLength(commented.length);
  expect(commentedResult.body.split("\n")).toHaveLength(commented.split("\n").length);
});

it("requires a meta declaration even when the body is valid JavaScript", () => {
  try {
    preflight(`const meta = 1;`);
    throw new Error("expected a meta rejection");
  } catch (error) {
    expect((error as PreflightError).code).toBe("meta");
  }
  try {
    preflight(`const other = { name: "a", description: "b" };`);
    throw new Error("expected a meta rejection");
  } catch (error) {
    expect((error as PreflightError).code).toBe("meta");
  }
});
