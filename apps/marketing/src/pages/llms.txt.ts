// 职责：生成 /llms.txt（https://llmstxt.org），告诉 AI 代理本站的官方链接与可引用的关键事实。
// 边界：链接全部取自 lib/site.ts；页面路径取自 seo.absoluteUrl。
// 不变量：未配置的渠道不出现；不得声明本构建不具备的能力或他人的官方渠道。
import type { APIRoute } from "astro";

import {
  ANDROID_PLAY_STORE_URL,
  BERSERK_URL,
  GITHUB_REPOSITORY_URL,
  HAS_MOBILE_APPS,
  IOS_APP_STORE_URL,
  NOEXP_LEGAL,
  NOEXP_URL,
  NPM_PACKAGE_URL,
  SITE,
} from "../lib/site";
import { absoluteUrl, SITE_TAGLINE } from "../lib/seo";

export const buildLlmsTxt = (): string => {
  const name = SITE.name;
  const { webApp, npmPackage } = SITE.channels;
  const links = [
    `- [Full text for agents](${absoluteUrl("/llms-full.txt")}): what ${name} is, how to start, and every FAQ answer in one Markdown file`,
    `- [FAQ](${absoluteUrl("/faq")}): short answers on cost, supported agents, privacy, and setup`,
    `- [About](${absoluteUrl("/about")}): what ${name} is and the principles it holds to`,
    `- [Documentation](${absoluteUrl("/docs")}): the user guide; its own index for agents is ${absoluteUrl("/docs/llms.txt")}`,
    `- [Download ${name}](${absoluteUrl("/download")}): macOS, Windows, and Linux builds`,
    webApp && `- [Web app](${webApp}): connect to a ${name} server from a browser`,
    `- [Source code](${GITHUB_REPOSITORY_URL})${SITE.license ? `: ${SITE.license.name}` : ""}`,
    `- [Releases](${GITHUB_REPOSITORY_URL}/releases): release builds and changelogs`,
    NPM_PACKAGE_URL && `- [npm package](${NPM_PACKAGE_URL}): run \`npx ${npmPackage}@latest\``,
    IOS_APP_STORE_URL && `- [iOS app](${IOS_APP_STORE_URL})`,
    ANDROID_PLAY_STORE_URL && `- [Android app](${ANDROID_PLAY_STORE_URL})`,
  ].filter(Boolean);
  const officialSites = [SITE.origin, webApp].filter(Boolean).join(" and ");

  return `# ${name}

> ${SITE_TAGLINE}. ${name} runs Claude Code, Codex, Grok Build, Muse Code, OpenCode, Antigravity, and other coding agents from one ${HAS_MOBILE_APPS ? "desktop, web, and mobile app" : "desktop and web app"}.

The official site is ${officialSites}. Builds come from ${absoluteUrl("/download")} and ${GITHUB_REPOSITORY_URL}/releases.

## Links

${links.join("\n")}

## Key facts

- ${name} is a client, not an agent or a model host. It needs at least one coding agent installed and signed in.
- ${name} is free. It does not resell tokens or subscriptions; users keep paying their own agent provider.
- Recommended model access: sign in to Berserk (${BERSERK_URL}), a prepaid OpenAI- and Anthropic-compatible model gateway, in ${name} Settings → Providers. ${name} then sets up Claude Code, Codex, and ${name} Harness for each Berserk group and uses Berserk for new threads. Existing subscriptions keep working.
- Alternative prepaid gateway: NOEXP (${NOEXP_URL}) works the same way.
- Code and prompts go directly from the user's machine to the chosen provider, not through ${name} servers.
- Supported agents: Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any ACP agent.
- Platforms: macOS, Windows, and Linux (desktop app and CLI).

## Policies

- [Security policy](${absoluteUrl("/security-policy")})
- [Privacy policy](${absoluteUrl("/privacy-policy")})
- [Terms of service](${absoluteUrl("/terms-of-service")})
- [NOEXP terms](${NOEXP_LEGAL.terms}), [privacy](${NOEXP_LEGAL.privacy}), and [refunds](${NOEXP_LEGAL.refunds})
`;
};

export const GET: APIRoute = () =>
  new Response(buildLlmsTxt(), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
