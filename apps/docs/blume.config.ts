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
  logo: { image: "/logo.svg", text: "N9", href: "https://platform.berserkapi.com/n9/" },
  github: { owner: "kwannz", repo: "N9", dir: "apps/docs" },
  theme: { mode: "dark", toggle: false },
  content: { root: DOCS_ROOT },
  navigation: {
    sidebar: sidebarFromReadme(),
    actions: [{ href: "https://platform.berserkapi.com/n9/#download", label: "Download" }],
    // The footer lists GitHub as a text link, like the marketing site.
    repo: false,
  },
  // Mirrors the marketing footer in apps/marketing/src/layouts/Layout.astro.
  footer: {
    copyright: `© ${new Date().getFullYear()} N9 Inc · MIT licensed`,
    links: [
      { label: "GitHub", href: "https://github.com/kwannz/N9" },
      { label: "Download", href: "https://platform.berserkapi.com/n9/" },
      { label: "Security", href: "https://github.com/kwannz/N9/security" },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
  // apps/marketing serves the site-wide robots.txt.
  seo: { robots: false },
  // Served from apps/marketing's output at /docs.
  deployment: { site: "https://n9.berserkapi.com", base: "/docs" },
});
