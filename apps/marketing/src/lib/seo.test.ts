// 职责：校验 SEO/AEO/GEO 输出（FAQPage 结构化数据、llms-full.txt）与页面文案同源且对每个语种成立。
// 边界：只测 lib/seo 与 llms-full 生成函数，不渲染 Astro 页面。
// 不变量：∀ 语种，FAQPage 问答数 = 页面问答数、答案无反引号、@id 唯一；llms-full 覆盖全部英文问答与每个语种 FAQ 链接。
import { expect, it } from "vite-plus/test";

import { messagesFor } from "../i18n";
import { LOCALES, localizedHref } from "../i18n/locales";
import { buildLlmsFull } from "../pages/llms-full.txt";
import { buildLlmsTxt } from "../pages/llms.txt";
import { absoluteUrl, faqJsonLd, OFFICIAL_PROFILES } from "./seo";
import { BERSERK_URL, GITHUB_REPOSITORY_URL, NOEXP_URL, SITE } from "./site";

const faqFor = (locale: (typeof LOCALES)[number]["code"]) => {
  const t = messagesFor(locale).faq;
  const items = t.groups.flatMap((group) => group.items);
  const node = faqJsonLd(
    {
      path: localizedHref(locale, "/faq"),
      name: t.heading,
      description: t.description,
      inLanguage: locale,
    },
    items,
  ) as {
    "@id": string;
    inLanguage: string;
    mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }>;
  };
  return { items, node };
};

it.each(LOCALES.map((entry) => entry.code))("%s FAQPage mirrors the visible FAQ", (locale) => {
  const { items, node } = faqFor(locale);
  expect(node.inLanguage).toBe(locale);
  expect(node.mainEntity.map((entry) => entry.name)).toEqual(items.map((item) => item.q));
  for (const entry of node.mainEntity) expect(entry.acceptedAnswer.text).not.toContain("`");
});

it("gives every locale's FAQ page its own @id", () => {
  const ids = LOCALES.map((entry) => faqFor(entry.code).node["@id"]);
  expect(new Set(ids).size).toBe(LOCALES.length);
});

it("puts every English answer and every localized FAQ link in llms-full.txt", () => {
  const text = buildLlmsFull();
  for (const item of messagesFor("en").faq.groups.flatMap((group) => group.items)) {
    expect(text).toContain(item.q);
    expect(text).toContain(item.a);
  }
  for (const entry of LOCALES)
    expect(text).toContain(absoluteUrl(localizedHref(entry.code, "/faq")));
});

// 全称约束：AI 可见的输出只能出现本站域名、配置过的渠道、源码仓库与 Berserk、NOEXP 网关，不得残留上游渠道或未定义值。
it("lists only configured channels in llms.txt, llms-full.txt, and sameAs", () => {
  const configured = Object.values(SITE.channels).filter(Boolean).join(" ");
  for (const text of [buildLlmsTxt(), buildLlmsFull()]) {
    expect(text).not.toMatch(/undefined|null/);
    for (const upstream of [
      "n9.codes",
      "pingdotgg",
      "discord.gg",
      "apps.apple.com",
      "play.google.com",
    ]) {
      if (!configured.includes(upstream)) expect(text).not.toContain(upstream);
    }
    for (const match of text.match(/https?:\/\/[^\s)`]+/g) ?? []) {
      const url = match.replace(/[.,;:]+$/, "");
      const host = new URL(url).host;
      const allowed =
        host === new URL(SITE.origin).host ||
        url.startsWith(GITHUB_REPOSITORY_URL) ||
        host === new URL(BERSERK_URL).host ||
        host === new URL(NOEXP_URL).host ||
        configured.includes(host);
      expect(allowed, url).toBe(true);
    }
  }
  expect(OFFICIAL_PROFILES).toContain(GITHUB_REPOSITORY_URL);
  expect(OFFICIAL_PROFILES.every(Boolean)).toBe(true);
});
