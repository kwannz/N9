export const SYSTEM_LANGUAGE = "system";

// Shown in their own language so a user can find theirs from any UI language.
const NATIVE_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English",
  de: "Deutsch",
  es: "Español",
  fr: "Français",
  ja: "日本語",
  ko: "한국어",
  pl: "Polski",
  "pt-BR": "Português (Brasil)",
  ru: "Русский",
  sv: "Svenska",
  zh: "中文（简体）",
  "zh-Hant": "中文（繁體）",
};

export function nativeLanguageName(locale: string): string {
  return NATIVE_LANGUAGE_NAMES[locale] ?? locale;
}

const PINNED_LOCALES = ["zh", "en", "zh-Hant"];

/** Picker order: Simplified Chinese, English, Traditional Chinese, then the rest as given. */
export function orderSupportedLocales(locales: ReadonlyArray<string>): string[] {
  return [
    ...PINNED_LOCALES.filter((locale) => locales.includes(locale)),
    ...locales.filter((locale) => !PINNED_LOCALES.includes(locale)),
  ];
}

// Our `zh` is Simplified, so Traditional tags never fall through to it.
const TRADITIONAL_CHINESE = /^zh-(hant|tw|hk|mo)\b/;

function matchSupportedLocale(tag: string, supported: ReadonlyArray<string>): string | undefined {
  const normalized = tag.trim().toLowerCase().replaceAll("_", "-");
  const language = normalized.split("-")[0];
  // BCP 47 extensions (`-u-nu-latn`, `-x-…`) start at a single-character subtag.
  const base = normalized.split(/-[0-9a-z](?=-|$)/)[0];
  const exact = supported.find((locale) => {
    const candidate = locale.toLowerCase();
    return candidate === normalized || candidate === base;
  });
  if (exact) return exact;
  if (TRADITIONAL_CHINESE.test(normalized)) {
    return supported.find((locale) => locale.toLowerCase() === "zh-hant");
  }
  return supported.find((locale) => locale.toLowerCase() === language);
}

/** Saved setting to active locale; "system" and unknown values follow the host's languages. */
export function resolveLocale(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
): string {
  return resolveLocaleSelection(language, systemLocales, supported, fallback).catalogLocale;
}

/** Keep the matching system tag for regional formats while loading a supported catalog. */
export function resolveLocaleSelection(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback: string,
): { readonly catalogLocale: string; readonly formattingLocale: string } {
  if (supported.includes(language)) return { catalogLocale: language, formattingLocale: language };
  for (const tag of systemLocales) {
    const match = matchSupportedLocale(tag, supported);
    if (match) return { catalogLocale: match, formattingLocale: tag.trim().replaceAll("_", "-") };
  }
  return { catalogLocale: fallback, formattingLocale: fallback };
}
