import { describe, expect, it } from "vite-plus/test";

import { SUPPORTED_LOCALES, resolveWebLocaleSelection } from "./locales";

describe("SUPPORTED_LOCALES", () => {
  it("lists Simplified Chinese, English and Traditional Chinese first", () => {
    expect(SUPPORTED_LOCALES.slice(0, 3)).toEqual(["zh", "en", "zh-Hant"]);
  });
});

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "zh-Hant", undefined],
    ["system", ["zh-CN", "en-GB"], "zh", undefined],
    ["zh", ["en-US"], "zh", "zh"],
    ["zh-Hant", ["zh-CN"], "zh-Hant", "zh-Hant"],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "fr",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
    });
  });
});
