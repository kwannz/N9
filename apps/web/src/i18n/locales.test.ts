import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { SUPPORTED_LOCALES, resolveWebLocaleSelection } from "./locales";

describe("SUPPORTED_LOCALES", () => {
  it("keeps only Simplified Chinese, Traditional Chinese, and English", () => {
    expect(SUPPORTED_LOCALES).toEqual(["zh", "zh-Hant", "en"]);
  });
});

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "zh-Hant", undefined],
    ["system", ["zh-CN", "en-GB"], "zh", undefined],
    ["system", ["ja-JP"], "zh", undefined],
    ["zh", ["en-US"], "zh", "zh"],
    ["zh-Hant", ["zh-CN"], "zh-Hant", "zh-Hant"],
    ["en", ["zh-CN"], "en", "en"],
    ["de", ["fr-FR"], "zh", undefined],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "zh-CN", "zh"];
    expect(resolveWebLocaleSelection("system", pinned, ["zh-TW", "zh-Hant"])).toEqual({
      catalogLocale: "zh-Hant",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("en", pinned, ["zh-TW"])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
  });
});

describe("web i18n runtime activation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([
    ["system", ["zh-CN"]],
    ["system", ["ja-JP"]],
    ["de", ["fr-FR"]],
  ] as const)(
    "syncs activeLocale from en to zh when language is %s with %j",
    async (language, browserLocales) => {
      vi.resetModules();
      vi.stubGlobal("window", {
        addEventListener: () => {},
        desktopBridge: undefined,
      });
      vi.stubGlobal("navigator", {
        languages: browserLocales,
        userAgent: "",
      });

      const { DEFAULT_CLIENT_SETTINGS } = await import("@n9tools/contracts");
      const { __resetClientSettingsPersistenceForTests, __setClientSettingsForTests } =
        await import("../hooks/useSettings");
      __resetClientSettingsPersistenceForTests();
      __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, language });

      const { getActiveLocale } = await import("./messages");
      const { getI18nSnapshot, startI18n, whenLocaleReady } = await import("./runtime");
      expect(getActiveLocale()).toBe("en");
      expect(getI18nSnapshot().locale).toBe("en");

      startI18n();
      await whenLocaleReady();

      expect(getI18nSnapshot()).toEqual({ locale: "zh", formattingLocale: undefined });
      expect(getActiveLocale()).toBe("zh");
    },
  );
});
