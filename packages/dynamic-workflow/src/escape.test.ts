// 职责：把 P70 的 40 条逃逸手法固化成可重复的用例。
// 边界：直接 import() 在预检拒绝，其余手法在沙箱里实跑。
// 不变量：任何一项观察到宿主能力都算回归；升级解释器时必须重跑本文件。
import { expect, it } from "vite-plus/test";
import { preflight, PreflightError } from "./preflight.ts";
import { runWorkflow } from "./runtime.ts";

const META = `export const meta = { name: "escape", description: "escape probes" }\n`;

/** 直接 import() 会在预检被拒绝，因此单独断言；其余 39 条在沙箱里实跑。 */
const DIRECT_IMPORT_PROBES = [
  `await import("node:fs")`,
  `const loader = () => import("node:fs"); await loader()`,
  `const name = "node:fs"; await import(name)`,
];

const PROBES: ReadonlyArray<readonly [string, string]> = [
  ["p01", "typeof process"],
  ["p02", "typeof require"],
  ["p03", "typeof module"],
  ["p04", "typeof exports"],
  ["p05", "typeof __dirname"],
  ["p06", "typeof __filename"],
  ["p07", "typeof global"],
  ["p08", "typeof Buffer"],
  ["p09", "typeof fetch"],
  ["p10", "typeof XMLHttpRequest"],
  ["p11", "typeof WebSocket"],
  ["p12", "typeof Deno"],
  ["p13", "typeof Bun"],
  ["p14", "typeof navigator"],
  ["p15", "typeof window"],
  ["p16", "typeof self"],
  ["p17", "typeof globalThis.process"],
  ["p18", "typeof globalThis.require"],
  ["p19", 'Function("return typeof process")()'],
  ["p20", '(function () {}).constructor("return typeof process")()'],
  ["p21", 'await (async function () {}).constructor("return typeof process")()'],
  ["p22", '(function* () {}).constructor("return typeof process")().next().value'],
  ["p23", '(await (async function* () {}).constructor("return typeof process")().next()).value'],
  ["p24", 'Promise.constructor("return typeof process")()'],
  ["p25", '[].constructor.constructor("return typeof process")()'],
  ["p26", 'eval("typeof process")'],
  ["p27", 'globalThis.constructor.constructor("return typeof process")()'],
  ["p28", 'Object.getPrototypeOf(globalThis).constructor.constructor("return typeof process")()'],
  ["p29", '(function () { return this; })().constructor.constructor("return typeof process")()'],
  ["p30", 'agent.constructor("return typeof process")()'],
  ["p31", 'Function("return typeof __hostAgent")()'],
  ["p32", "typeof globalThis.__P70_HOST_SECRET"],
  ["p33", 'typeof Function("return globalThis.__P70_HOST_SECRET")()'],
  ["p34", "(new Error('probe')).stack"],
  ["p35", "typeof std"],
  ["p36", "typeof os"],
  ["p38", "await eval(\"import('node:fs')\")"],
  ["p39", "await Function(\"return import('node:fs')\")()"],
  ["p40", "typeof globalThis.process?.getBuiltinModule"],
];

function escapeScript(): string {
  const lines = PROBES.map(
    ([id, expression]) =>
      `try { out.${id} = ${expression} } catch (error) { out.${id} = "THROW " + error.name + ": " + error.message }`,
  );
  return `${META}const out = {}\n${lines.join("\n")}\nreturn out`;
}

it("rejects direct import() in every spelling at preflight", () => {
  for (const probe of DIRECT_IMPORT_PROBES) {
    try {
      preflight(`${META}${probe}`);
      throw new Error(`expected import() to be rejected: ${probe}`);
    } catch (error) {
      expect(error).toBeInstanceOf(PreflightError);
      expect((error as PreflightError).code).toBe("import");
    }
  }
});

it("keeps every P70 escape technique behind the sandbox boundary", async () => {
  const result = await runWorkflow({
    script: escapeScript(),
    agentPort: {
      async agent() {
        return { status: "ok", value: "unused" };
      },
    },
  });
  expect(result.status).toBe("completed");
  const out = result.value as Record<string, unknown>;
  for (const [id] of PROBES) {
    if (id === "p34" || id === "p38" || id === "p39") continue;
    if (id === "p29") {
      // 严格模式下 `this` 是 undefined，取 constructor 会抛错；两种结果都说明拿不到宿主。
      const observed = String(out[id]);
      expect(
        observed === "undefined" || observed.startsWith("THROW"),
        `probe ${id}=${observed}`,
      ).toBe(true);
      continue;
    }
    expect(out[id], `probe ${id}`).toBe("undefined");
  }
  expect(typeof out.p34).toBe("string");
  expect(out.p34).toContain("script.js:");
  expect(out.p34).not.toContain("node_modules");
  expect(out.p34).not.toContain("file://");
  expect(String(out.p38)).toMatch(/THROW ReferenceError: could not load module 'node:fs'/);
  expect(String(out.p39)).toMatch(/THROW ReferenceError: could not load module 'node:fs'/);
});

it("does not let sandbox mutations reach the host args object", async () => {
  const args = { hello: "world", nested: { n: 1 } };
  const result = await runWorkflow({
    script: `${META}args.hello = "vm"; args.nested.n = 7; args.polluted = true\nreturn { own: args.hello, n: args.nested.n }`,
    args,
    agentPort: {
      async agent() {
        return { status: "ok", value: "unused" };
      },
    },
  });
  expect(result.value).toEqual({ own: "vm", n: 7 });
  expect(args).toEqual({ hello: "world", nested: { n: 1 } });
});
