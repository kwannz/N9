// 职责：守护自定义模型条目的上下文窗口与各驱动的默认模型、显示名契约。
// 边界：只解码纯 Schema 常量；不涉及设置存储、驱动启动或模型发现。
// 不变量：contextWindow 只接受正整数；有默认模型的驱动都有非空模型名与显示名。
import * as fc from "fast-check";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CustomModelEntry,
  CustomModelSetting,
  DEFAULT_MODEL_BY_PROVIDER,
  PROVIDER_DISPLAY_NAMES,
} from "./model.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

const decodeCustomModelEntry = Schema.decodeUnknownSync(CustomModelEntry);
const decodeCustomModelSetting = Schema.decodeUnknownSync(CustomModelSetting);
const encodeCustomModelEntry = Schema.encodeSync(CustomModelEntry);

const T4_DRIVER_KIND = ProviderDriverKind.make("t4");

describe("CustomModelEntry contextWindow", () => {
  it("accepts a positive integer window and keeps it through a round trip", () => {
    const entry = decodeCustomModelEntry({ slug: "deepseek-flash", contextWindow: 32_000 });
    expect(entry.contextWindow).toBe(32_000);
    expect(encodeCustomModelEntry(entry)).toEqual(entry);
    expect(decodeCustomModelEntry({ slug: "deepseek-flash" }).contextWindow).toBeUndefined();
  });

  it("rejects zero, negative and fractional windows", () => {
    for (const contextWindow of [0, -1, -32_000, 1.5, 32_000.5, Number.NaN, "32000", null]) {
      expect(() => decodeCustomModelEntry({ slug: "model", contextWindow })).toThrow();
    }
  });

  it("accepts a positive window through the legacy-or-entry union", () => {
    expect(decodeCustomModelSetting("bare-slug")).toBe("bare-slug");
    expect(decodeCustomModelSetting({ slug: "named", contextWindow: 8_192 })).toEqual({
      slug: "named",
      contextWindow: 8_192,
    });
  });

  it("accepts every positive integer and rejects every other number", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }), (contextWindow) => {
        const entry = decodeCustomModelEntry({ slug: "model", contextWindow });
        expect(entry.contextWindow).toBe(contextWindow);
        expect(encodeCustomModelEntry(entry).contextWindow).toBe(contextWindow);
      }),
    );
    fc.assert(
      fc.property(fc.integer({ max: 0 }), (contextWindow) => {
        expect(() => decodeCustomModelEntry({ slug: "model", contextWindow })).toThrow();
      }),
    );
    fc.assert(
      fc.property(
        fc
          .double({ min: -1e9, max: 1e9, noNaN: true, noDefaultInfinity: true })
          .filter((value) => !Number.isInteger(value)),
        (contextWindow) => {
          expect(() => decodeCustomModelEntry({ slug: "model", contextWindow })).toThrow();
        },
      ),
    );
  });
});

describe("t4 harness defaults", () => {
  it("gives T4 Harness a default model and a display name", () => {
    expect(DEFAULT_MODEL_BY_PROVIDER[T4_DRIVER_KIND]?.trim()).not.toBe("");
    expect(PROVIDER_DISPLAY_NAMES[T4_DRIVER_KIND]).toBe("N9 Harness");
  });

  it("keeps every registered default model non-blank and named", () => {
    const drivers = Object.keys(DEFAULT_MODEL_BY_PROVIDER) as Array<ProviderDriverKind>;
    fc.assert(
      fc.property(fc.constantFrom(...drivers), (driver) => {
        const model = DEFAULT_MODEL_BY_PROVIDER[driver];
        expect(model?.trim()).toBe(model);
        expect(model?.trim().length).toBeGreaterThan(0);
        expect(PROVIDER_DISPLAY_NAMES[driver]?.trim().length).toBeGreaterThan(0);
      }),
    );
  });
});
