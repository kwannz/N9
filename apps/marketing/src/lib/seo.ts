import {
  ANDROID_PLAY_STORE_URL,
  DISCORD_URL,
  GITHUB_REPOSITORY_URL,
  HAS_MOBILE_APPS,
  IOS_APP_STORE_URL,
  NPM_PACKAGE_URL,
  SITE,
  X_URL,
} from "./site";

export const SITE_ORIGIN = SITE.origin;
export const SITE_NAME = SITE.name;
export const SITE_TAGLINE = "The open-source control plane for coding agents";

// The canonical set of official properties. Search engines and AI answer engines read `sameAs`
// to tie an entity to its real homes, which is the signal a look-alike domain cannot copy.
export const OFFICIAL_PROFILES: ReadonlyArray<string> = [
  GITHUB_REPOSITORY_URL,
  IOS_APP_STORE_URL,
  ANDROID_PLAY_STORE_URL,
  DISCORD_URL,
  X_URL,
  NPM_PACKAGE_URL,
].filter((url): url is string => Boolean(url));

export type JsonLd = Record<string, unknown>;

const ORGANIZATION_ID = `${SITE_ORIGIN}/#organization`;
const WEBSITE_ID = `${SITE_ORIGIN}/#website`;
const SOFTWARE_ID = `${SITE_ORIGIN}/#software`;

export const absoluteUrl = (pathname: string): string => new URL(pathname, SITE_ORIGIN).href;

export const organizationJsonLd = (): JsonLd => ({
  "@type": "Organization",
  "@id": ORGANIZATION_ID,
  name: SITE.publisher,
  url: SITE_ORIGIN,
  logo: absoluteUrl("/apple-touch-icon.png"),
  sameAs: [`https://github.com/${SITE.repository.split("/")[0]}`],
});

export const websiteJsonLd = (): JsonLd => ({
  "@type": "WebSite",
  "@id": WEBSITE_ID,
  name: SITE_NAME,
  url: SITE_ORIGIN,
  publisher: { "@id": ORGANIZATION_ID },
});

export const softwareJsonLd = (description: string): JsonLd => ({
  "@type": "SoftwareApplication",
  "@id": SOFTWARE_ID,
  name: SITE_NAME,
  description,
  url: SITE_ORIGIN,
  downloadUrl: absoluteUrl("/download"),
  applicationCategory: "DeveloperApplication",
  operatingSystem: HAS_MOBILE_APPS
    ? "macOS, Windows, Linux, iOS, Android"
    : "macOS, Windows, Linux",
  ...(SITE.license ? { license: SITE.license.url } : {}),
  isAccessibleForFree: true,
  offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
  publisher: { "@id": ORGANIZATION_ID },
  sameAs: [...OFFICIAL_PROFILES],
});

export const breadcrumbJsonLd = (items: ReadonlyArray<{ name: string; path: string }>): JsonLd => ({
  "@type": "BreadcrumbList",
  itemListElement: items.map((item, index) => ({
    "@type": "ListItem",
    position: index + 1,
    name: item.name,
    item: absoluteUrl(item.path),
  })),
});

interface PageMeta {
  /** Root-relative path of the localized page, e.g. `/zh/faq`. */
  path: string;
  name: string;
  description: string;
  /** BCP 47 tag, the same value as `<html lang>`. */
  inLanguage: string;
}

/** The page node answer engines read to tie a URL, its language, and its topic to the N9 entity. */
const pageNode = (type: string, page: PageMeta): JsonLd => ({
  "@type": type,
  "@id": `${absoluteUrl(page.path)}#webpage`,
  url: absoluteUrl(page.path),
  name: page.name,
  description: page.description,
  inLanguage: page.inLanguage,
  isPartOf: { "@id": WEBSITE_ID },
  about: { "@id": SOFTWARE_ID },
});

export const aboutPageJsonLd = (page: PageMeta): JsonLd => pageNode("AboutPage", page);

/** schema.org FAQPage. Answers are plain text; backticks used for inline code are stripped. */
export const faqJsonLd = (
  page: PageMeta,
  items: ReadonlyArray<{ q: string; a: string }>,
): JsonLd => ({
  ...pageNode("FAQPage", page),
  mainEntity: items.map((item) => ({
    "@type": "Question",
    name: item.q,
    acceptedAnswer: { "@type": "Answer", text: item.a.replaceAll("`", "") },
  })),
});

export const jsonLdGraph = (nodes: ReadonlyArray<JsonLd>): string =>
  // `<` is escaped so page text inside the graph can never close the script tag.
  JSON.stringify({ "@context": "https://schema.org", "@graph": nodes }).replace(/</g, "\\u003c");

// Indexable static pages. The 404 (noindex) and the /95 easter egg stay out of the sitemap.
export const STATIC_PAGES = [
  { path: "/", priority: "1.0" },
  { path: "/download", priority: "0.9" },
  { path: "/faq", priority: "0.7" },
  { path: "/about", priority: "0.5" },
  { path: "/legal", priority: "0.3" },
  { path: "/security-policy", priority: "0.3" },
  ...(SITE.legal
    ? [
        { path: "/privacy-policy", priority: "0.3" },
        { path: "/terms-of-service", priority: "0.3" },
      ]
    : []),
] as const;
