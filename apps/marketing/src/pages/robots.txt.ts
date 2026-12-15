// 职责：生成 /robots.txt，放行全部爬虫（含 AI 答案引擎）并声明站点与文档的 sitemap。
// 边界：域名取自 lib/site.ts，替代原 public/robots.txt 中的硬编码域名。
// 不变量：不对任何 AI 爬虫单独设限；`User-agent: *` 已覆盖 GPTBot、ClaudeBot、PerplexityBot 等。
import type { APIRoute } from "astro";

import { absoluteUrl } from "../lib/seo";

export const GET: APIRoute = () =>
  new Response(
    [
      "User-agent: *",
      "Allow: /",
      "",
      `Sitemap: ${absoluteUrl("/sitemap.xml")}`,
      `Sitemap: ${absoluteUrl("/docs/sitemap.xml")}`,
      "",
    ].join("\n"),
    { headers: { "Content-Type": "text/plain; charset=utf-8" } },
  );
