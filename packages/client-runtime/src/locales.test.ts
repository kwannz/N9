import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  nativeLanguageName,
  orderSupportedLocales,
  resolveLocale,
  resolveLocaleSelection,
} from "./locales.ts";

const SUPPORTED = ["en", "zh"];
const WITH_TRADITIONAL = ["en", "zh", "zh-Hant"];
const PINNED = ["zh", "zh-Hant", "en"];
const OTHERS = ["de", "es", "fr"];

const extension = fc.constantFrom("", "-u-nu-latn", "-u-ca-roc", "-x-private");
const separator = fc.constantFrom("-", "_");
const caseOf = (tag: string) => fc.constantFrom(tag, tag.toLowerCase(), tag.toUpperCase());
const tagFrom = (parts: ReadonlyArray<string>) =>
  fc
    .tuple(separator, extension)
    .chain(([sep, ext]) => caseOf(parts.join(sep)).map((tag) => `${tag}${ext}`));
const traditionalTag = fc
  .constantFrom(["zh", "TW"], ["zh", "HK"], ["zh", "MO"], ["zh", "Hant"], ["zh", "Hant", "TW"])
  .chain(tagFrom);
const simplifiedTag = fc
  .constantFrom(["zh"], ["zh", "CN"], ["zh", "Hans"], ["zh", "SG"], ["zh", "Hans", "CN"])
  .chain(tagFrom);

describe("resolveLocaleSelection", () => {
  it.each([
    [["zh-CN-u-nu-latn", "en-GB"], "zh", "zh-CN-u-nu-latn"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-US"],
    [["ja-JP"], "zh", "zh"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, SUPPORTED, "zh")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });
});

describe("resolveLocale", () => {
  it("resolves Traditional tags to zh-Hant when supported, and never to Simplified zh", () => {
    fc.assert(
      fc.property(traditionalTag, (tag) => {
        expect(resolveLocale("system", [tag], WITH_TRADITIONAL, "en")).toBe("zh-Hant");
        expect(resolveLocale("system", [tag], SUPPORTED, "en")).toBe("en");
      }),
    );
  });

  it("resolves Simplified tags to zh", () => {
    fc.assert(
      fc.property(simplifiedTag, fc.boolean(), (tag, traditional) => {
        const supported = traditional ? WITH_TRADITIONAL : SUPPORTED;
        expect(resolveLocale("system", [tag], supported, "en")).toBe("zh");
      }),
    );
  });
});

describe("orderSupportedLocales", () => {
  it("pins zh, zh-Hant, en first and keeps the rest in order", () => {
    fc.assert(
      fc.property(
        fc
          .shuffledSubarray([...PINNED, ...OTHERS])
          .chain((locales) => fc.shuffledSubarray(locales, { minLength: locales.length })),
        (locales) => {
          const ordered = orderSupportedLocales(locales);
          const pinned = PINNED.filter((locale) => locales.includes(locale));
          expect(ordered.slice(0, pinned.length)).toEqual(pinned);
          expect(ordered.slice(pinned.length)).toEqual(
            locales.filter((locale) => !PINNED.includes(locale)),
          );
          expect([...ordered].sort()).toEqual([...locales].sort());
        },
      ),
    );
  });

  it("names Traditional Chinese natively", () => {
    expect(nativeLanguageName("zh-Hant")).toBe("中文（繁體）");
  });
});
