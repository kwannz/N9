// 职责：对 i18n 与本地化路由做穷举式全称校验（10 语种 × 全部本地化路径，定义域有限，穷举强于随机抽样）。
// 边界：只测纯函数与静态文案，不渲染页面。
// 不变量：每个语种的文案形状、占位符、反引号代码片段与 en 完全一致；每个本地化 URL 唯一且进 sitemap。
import { expect, it } from "vite-plus/test";

import { STATIC_PAGES } from "../lib/seo";
import { messagesFor } from "./index";
import { LOCALES, LOCALIZED_PATHS, localizedHref } from "./locales";

type Leaf = { path: string; value: string };

const leaves = (node: unknown, path = ""): Leaf[] => {
  if (typeof node === "string") return [{ path, value: node }];
  if (Array.isArray(node)) return node.flatMap((item, index) => leaves(item, `${path}[${index}]`));
  if (node && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) =>
      leaves(value, path ? `${path}.${key}` : key),
    );
  }
  throw new Error(`Unexpected value at ${path}`);
};

const tokens = (text: string, pattern: RegExp) =>
  [...text.matchAll(pattern)].map((m) => m[0]).sort();

const english = leaves(messagesFor("en"));

it.each(LOCALES.map((entry) => entry.code))("%s has the same message shape as en", (locale) => {
  const translated = leaves(messagesFor(locale));
  expect(translated.map((leaf) => leaf.path)).toEqual(english.map((leaf) => leaf.path));

  translated.forEach((leaf, index) => {
    const source = english[index]!.value;
    expect(leaf.value.trim(), leaf.path).not.toBe("");
    expect(tokens(leaf.value, /\{\w+\}/g), leaf.path).toEqual(tokens(source, /\{\w+\}/g));
    expect(tokens(leaf.value, /`[^`]+`/g), leaf.path).toEqual(tokens(source, /`[^`]+`/g));
  });
});

it("gives every locale and localized path a unique, canonical URL listed in the sitemap", () => {
  const hrefs = LOCALES.flatMap((entry) =>
    LOCALIZED_PATHS.map((path) => localizedHref(entry.code, path)),
  );

  expect(new Set(hrefs).size).toBe(LOCALES.length * LOCALIZED_PATHS.length);
  for (const href of hrefs) {
    expect(href.startsWith("/")).toBe(true);
    expect(href === "/" || !href.endsWith("/")).toBe(true);
    expect(href).toBe(href.toLowerCase());
  }

  const sitemapPaths = STATIC_PAGES.map((page) => page.path as string);
  for (const path of LOCALIZED_PATHS) expect(sitemapPaths).toContain(path);
});
