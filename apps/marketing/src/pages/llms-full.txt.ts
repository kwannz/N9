// 职责：生成 /llms-full.txt，把首页三步引导、关于页与全部 FAQ 拼成一份 Markdown，供 AI 答案引擎整段引用（GEO/AEO）。
// 边界：只读 i18n 英文源文案与 seo 工具函数；不得手写第二份事实，避免与页面内容漂移。
// 不变量：输出内容与 /faq、/about 页面可见文本同源；每个本地化 FAQ URL 都列出。
import type { APIRoute } from "astro";

import { messagesFor } from "../i18n";
import { LOCALES, localizedHref } from "../i18n/locales";
import { absoluteUrl, SITE_TAGLINE } from "../lib/seo";

export const buildLlmsFull = (): string => {
  const { home, faq, about } = messagesFor("en");
  const lines = [
    "# N9",
    "",
    `> ${SITE_TAGLINE}. ${about.lead}`,
    "",
    `Source pages: ${absoluteUrl("/about")}, ${absoluteUrl("/faq")}. Index: ${absoluteUrl("/llms.txt")}.`,
    "",
    `## ${about.heading}`,
    "",
    ...about.paragraphs.flatMap((paragraph) => [paragraph, ""]),
    `### ${about.principlesTitle}`,
    "",
    ...about.principles.map((item) => `- **${item.lead}** ${item.rest}`),
    "",
    `## ${home.stepsTitle}`,
    "",
    ...home.steps.map(
      (step, index) => `${index + 1}. **${step.title}** ${step.body} (\`${step.code}\`)`,
    ),
    "",
    `## ${faq.heading}`,
    "",
    ...faq.groups.flatMap((group) => [
      `### ${group.title}`,
      "",
      ...group.items.flatMap((item) => [`**Q: ${item.q}**`, "", `A: ${item.a}`, ""]),
    ]),
    "## FAQ in other languages",
    "",
    ...LOCALES.map(
      (entry) => `- [${entry.name}](${absoluteUrl(localizedHref(entry.code, "/faq"))})`,
    ),
    "",
  ];
  return lines.join("\n");
};

export const GET: APIRoute = () =>
  new Response(buildLlmsFull(), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
