import { orderSupportedLocales, resolveLocaleSelection } from "@n9tools/client-runtime/locales";
import { initializeGT, m as gtM, setLocale, type M } from "gt-i18n";
import { useSyncExternalStore } from "react";

import gtConfig from "../../../mobile/gt.config.json" with { type: "json" };

export type MessageResolver = M;

export const DEFAULT_LOCALE = gtConfig.defaultLocale;
const DEFAULT_LANGUAGE = "zh";
export const SUPPORTED_LOCALES: ReadonlyArray<string> = orderSupportedLocales([
  DEFAULT_LOCALE,
  ...gtConfig.locales,
]);

// apps/mobile's committed catalogs: apps/mobile's gt.config.json scans this app too, so one
// `vp run i18n:generate` there keeps both apps' keys. English is the source and loads nothing.
const CATALOGS: Readonly<Record<string, () => Promise<{ readonly default: unknown }>>> = {
  zh: () => import("../../../mobile/src/i18n/translations/zh.json", { with: { type: "json" } }),
  "zh-Hant": () =>
    import("../../../mobile/src/i18n/translations/zh-Hant.json", { with: { type: "json" } }),
};

let gtInitPromise: Promise<void> | undefined;

// Defer GT setup until Intl.Locale / Intl.PluralRules polyfills are installed before
// initializeGT() canonicalizes locales.
export function ensureGTInitialized(): Promise<void> {
  if (gtInitPromise !== undefined) return gtInitPromise;
  gtInitPromise = initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations: async (locale) => {
      const load = CATALOGS[locale];
      return load ? (await load()).default : {};
    },
  }).catch((error) => {
    gtInitPromise = undefined;
    throw error;
  });
  return gtInitPromise;
}

const listeners = new Set<() => void>();
let activeLocale = DEFAULT_LOCALE;
let formattingLocale = DEFAULT_LOCALE;
let requestedGeneration = 0;

// Hermes is slow to re-hash plain `msg("...")` strings during 120fps scrolling. In English a plain
// string is already the output; in other locales cache each plain string per active locale.
function makeResolver(locale: string): MessageResolver {
  if (locale === DEFAULT_LOCALE) {
    return ((message, values) => {
      if (message == null || typeof message === "string") return message;
      void ensureGTInitialized();
      return gtM(message, values);
    }) as MessageResolver;
  }
  const plainCache = new Map<string, string>();
  return ((message, values) => {
    if (message == null) return message;
    void ensureGTInitialized();
    if (typeof message === "string") {
      const cached = plainCache.get(message);
      if (cached !== undefined) return cached;
      const resolved = gtM(message, values);
      plainCache.set(message, resolved);
      return resolved;
    }
    return gtM(message, values);
  }) as MessageResolver;
}

let activeResolver = makeResolver(DEFAULT_LOCALE);

/**
 * Resolves a `msg()` message in the current UI language, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 */
export const m: MessageResolver = ((message, values) =>
  activeResolver(message, values)) as MessageResolver;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** `m` for render: the component re-renders, with a new resolver, when the language changes. */
export function useMessages(): MessageResolver {
  return useSyncExternalStore(subscribe, () => activeResolver);
}

/** The catalog locale in use, such as "zh". */
export function useLocale(): string {
  useSyncExternalStore(subscribe, () => activeResolver);
  return activeLocale;
}

/** The device tag the chosen language matched (such as "zh-TW"), for dates and numbers. */
export function useFormattingLocale(): string {
  useSyncExternalStore(subscribe, () => activeResolver);
  return formattingLocale;
}

/** Non-hook snapshot of the active formatting locale for async helpers and stores. */
export function currentFormattingLocale(): string {
  return formattingLocale;
}

/** Activates the saved `language` setting; "system" follows `systemLocales`, the device's order. */
export async function applyLanguage(
  language: string,
  systemLocales: ReadonlyArray<string>,
): Promise<void> {
  const selection = resolveLocaleSelection(
    language,
    systemLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LANGUAGE,
  );
  const generation = ++requestedGeneration;
  await ensureGTInitialized();
  await setLocale(selection.catalogLocale);
  // A later call may have asked for another language while this catalog loaded.
  if (generation !== requestedGeneration) return;
  if (selection.catalogLocale === activeLocale && selection.formattingLocale === formattingLocale) {
    return;
  }
  activeLocale = selection.catalogLocale;
  formattingLocale = selection.formattingLocale;
  activeResolver = makeResolver(selection.catalogLocale);
  for (const listener of listeners) listener();
}
