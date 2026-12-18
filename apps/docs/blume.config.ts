import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { defineConfig } from "blume";

const DOCS_ROOT = NodePath.resolve(import.meta.dirname, "../../docs/user");

// The sidebar follows the "Documentation index" section of README.md.
function sidebarFromReadme() {
  const readme = NodeFS.readFileSync(NodePath.join(DOCS_ROOT, "README.md"), "utf8");
  const groups: { label: string; items: string[] }[] = [];
  let inIndex = false;
  for (const rawLine of readme.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^##\s+Documentation index$/i.test(line)) {
      inIndex = true;
      continue;
    }
    if (!inIndex) continue;
    if (/^##\s/.test(line)) break;
    const heading = /^###\s+(.+)$/.exec(line);
    if (heading?.[1]) {
      groups.push({ label: heading[1], items: [] });
      continue;
    }
    const slug = /^-\s+\[[^\]]+\]\(\.\/([^)#]+)\.md/.exec(line)?.[1];
    if (slug) groups.at(-1)?.items.push(`/${slug}`);
  }
  return ["/", ...groups];
}

export default defineConfig({
  title: "N9 Docs",
  description: "How to install, use, and run N9, the open-source control plane for coding agents.",
  logo: { image: "/logo.svg", text: "N9", href: "https://n9.codes" },
  github: { owner: "pingdotgg", repo: "n9code", dir: "apps/docs" },
  theme: { mode: "dark", toggle: false },
  content: { root: DOCS_ROOT },
  navigation: {
    sidebar: sidebarFromReadme(),
    actions: [{ href: "https://n9.codes/download", label: "Download" }],
    // The footer lists GitHub as a text link, like n9.codes.
    repo: false,
  },
  // Mirrors the n9.codes footer in apps/marketing/src/layouts/Layout.astro.
  footer: {
    copyright: `© ${new Date().getFullYear()} N9 Inc · MIT licensed`,
    links: [
      { label: "GitHub", href: "https://github.com/pingdotgg/n9code" },
      { label: "Discord", href: "https://discord.gg/jn4EGJjrvv" },
      { label: "Download", href: "https://n9.codes/download" },
      {
        label: "iOS app",
        href: "https://apps.apple.com/us/app/n9-code-remote-claude-more/id6787819824",
      },
      {
        label: "Android app",
        href: "https://play.google.com/store/apps/details?id=com.n9tools.n9code",
      },
      { label: "Terms", href: "https://n9.codes/terms-of-service" },
      { label: "Privacy", href: "https://n9.codes/privacy-policy" },
      { label: "Security", href: "https://n9.codes/security-policy" },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
  // apps/marketing serves the site-wide robots.txt.
  seo: { robots: false },
  // Served from apps/marketing's output at n9.codes/docs.
  deployment: { site: "https://n9.codes", base: "/docs" },
});
