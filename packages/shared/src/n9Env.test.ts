// 职责：用属性测试固化 N9_* → N9CODE_* 的环境变量回退规约。
// 边界：只测纯函数，不读真实 process.env。
// 不变量：新名优先、旧名兜底、结果无 N9_ 键、幂等、与无关变量互不影响。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  applyN9EnvAliases,
  canonicalEnvName,
  publicEnvName,
  readN9Env,
  withN9EnvAliases,
} from "./n9Env.ts";

const suffix = fc.stringMatching(/^[A-Z][A-Z0-9_]{0,12}$/);
const value = fc.string({ maxLength: 8 });
const unrelatedName = fc
  .stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/)
  .filter((name) => !name.startsWith("N9_") && !name.startsWith("N9CODE_"));
const env = fc.dictionary(
  fc.oneof(
    suffix.map((s) => `N9_${s}`),
    suffix.map((s) => `N9CODE_${s}`),
    unrelatedName,
  ),
  fc.option(value, { nil: undefined }),
  { maxKeys: 12 },
);

describe("n9Env", () => {
  it("prefers N9_<X> and falls back to N9CODE_<X>", () => {
    fc.assert(
      fc.property(
        suffix,
        fc.option(value, { nil: undefined }),
        fc.option(value, { nil: undefined }),
        (s, next, canonical) => {
          const record = {
            ...(next === undefined ? {} : { [`N9_${s}`]: next }),
            ...(canonical === undefined ? {} : { [`N9CODE_${s}`]: canonical }),
          };
          const expected = next ?? canonical;
          expect(readN9Env(record, s)).toBe(expected);
          expect(withN9EnvAliases(record)[`N9CODE_${s}`]).toBe(expected);
        },
      ),
    );
  });

  it("leaves no N9_ names, keeps unrelated names, and is idempotent", () => {
    fc.assert(
      fc.property(env, (input) => {
        const once = withN9EnvAliases(input);
        expect(Object.keys(once).some((name) => name !== "N9_" && name.startsWith("N9_"))).toBe(
          false,
        );
        for (const [name, v] of Object.entries(input)) {
          if (!name.startsWith("N9_") && !name.startsWith("N9CODE_")) {
            expect(once[name]).toBe(v);
          }
        }
        expect(withN9EnvAliases(once)).toEqual(once);
        // Every documented spelling still resolves to what the copy now holds.
        for (const name of Object.keys(once)) {
          if (name.startsWith("N9CODE_")) {
            expect(readN9Env(input, name.slice("N9CODE_".length))).toBe(once[name]);
          }
        }
      }),
    );
  });

  it("mutates in place exactly like the copying form", () => {
    fc.assert(
      fc.property(env, (input) => {
        const target = { ...input };
        expect(applyN9EnvAliases(target)).toBe(target);
        expect(target).toEqual(withN9EnvAliases(input));
      }),
    );
  });

  it("round-trips names between spellings", () => {
    fc.assert(
      fc.property(suffix, (s) => {
        expect(canonicalEnvName(`N9_${s}`)).toBe(`N9CODE_${s}`);
        expect(publicEnvName(`N9CODE_${s}`)).toBe(`N9_${s}`);
        expect(canonicalEnvName(publicEnvName(`N9CODE_${s}`))).toBe(`N9CODE_${s}`);
      }),
    );
    fc.assert(
      fc.property(unrelatedName, (name) => {
        expect(canonicalEnvName(name)).toBe(name);
        expect(publicEnvName(name)).toBe(name);
      }),
    );
  });
});
