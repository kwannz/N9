import { msg, part, plural, select } from "gt-i18n";
import { afterEach, describe, expect, it } from "@effect/vitest";

import "../platform/intlPolyfills.ts";
import { applyLanguage, m } from "./messages.ts";

describe("mobile-nitro i18n (GT v12)", () => {
  afterEach(async () => {
    await applyLanguage("en", []);
  });

  it("renders plain strings, variables, plurals, and selects in English by default", () => {
    expect(m(msg("Cancel"))).toBe("Cancel");
    expect(m(msg`Stop ${{ position: 2 }}`)).toBe("Stop 2");
    expect(
      m(
        msg`${plural({ count: 1 }, { one: part`${{ count: 1 }} item`, other: part`${{ count: 1 }} items` })}`,
      ),
    ).toBe("1 item");
    expect(
      m(
        msg`${plural({ count: 3 }, { one: part`${{ count: 3 }} item`, other: part`${{ count: 3 }} items` })}`,
      ),
    ).toBe("3 items");
    expect(
      m(
        msg`Open ${select({ term: "mr" as "mr" | "cr" | "pr" }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
    ).toBe("Open merge request");
  });

  it("switches to a non-English catalog and resolves both plain and templated messages", async () => {
    await applyLanguage("de", []);
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    // Second call exercises the plain-string cache path.
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    expect(m(msg`#${{ number: 42 }} changes`)).not.toBe("#42 changes");
    await applyLanguage("en", []);
    expect(m(msg("Cancel"))).toBe("Cancel");
  });

  it("loads Traditional Chinese for a zh-TW device and keeps Simplified for zh", async () => {
    await applyLanguage("system", ["zh-TW"]);
    expect(m(msg("Settings"))).toBe("設置");
    expect(
      m(
        msg`${plural({ count: 3 }, { one: part`${{ count: 3 }} language`, other: part`${{ count: 3 }} languages` })}`,
      ),
    ).toBe("3 種語言");
    await applyLanguage("zh", []);
    expect(m(msg("Settings"))).toBe("设置");
  });

  it("keeps cached plural answers apart for rules that differ", () => {
    const ask = (rules: Intl.PluralRules) => [1, 2].map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["one", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual(["one", "two"]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["one", "few"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
  });
});
