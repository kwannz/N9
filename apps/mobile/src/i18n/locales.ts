import { orderSupportedLocales } from "@n9tools/client-runtime/locales";

import gtConfig from "../../gt.config.json";

/** The catalogs' source language; English text is every message's key. */
export const DEFAULT_LOCALE = gtConfig.defaultLocale;
/** The UI language when none is saved, matching the web and desktop settings default. */
export const DEFAULT_LANGUAGE = "zh";
export const SUPPORTED_LOCALES: ReadonlyArray<string> = orderSupportedLocales([
  DEFAULT_LOCALE,
  ...gtConfig.locales,
]);
