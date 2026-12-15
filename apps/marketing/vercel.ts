import type { VercelConfig } from "@vercel/config/v1";

import { SITE } from "./src/lib/site";

export const config: VercelConfig = {
  git: {
    deploymentEnabled: false,
  },
  // Vercel's cached node_modules is linked to the workspace's .pnpm-store.
  installCommand:
    "npm install -g vite-plus && vp exec -w -- env pnpm_config_store_dir=.pnpm-store vp install --filter '@t4tools/marketing...'",
  buildCommand: "vp run --filter @t4tools/marketing build",
  outputDirectory: "dist",
  // One URL per page: `/download/` and `/download` both served 200 before, which splits ranking signals.
  trailingSlash: false,
  // curl | sh requires plain, uncompressed scripts with no cache across deploys.
  headers: [
    {
      source: "/install.sh",
      headers: [
        { key: "Content-Type", value: "text/x-shellscript; charset=utf-8" },
        { key: "Cache-Control", value: "public, max-age=300" },
      ],
    },
    {
      source: "/install.ps1",
      headers: [
        { key: "Content-Type", value: "text/plain; charset=utf-8" },
        { key: "Cache-Control", value: "public, max-age=300" },
      ],
    },
  ],
  // Only channels configured in src/lib/site.ts get a redirect; unset ones would point nowhere.
  redirects: [
    ...(SITE.channels.webApp
      ? [{ source: "/app", destination: SITE.channels.webApp, permanent: true }]
      : []),
    // One QR code in the desktop app serves both stores. iPadOS reports a Mac, so it gets /download.
    ...(SITE.channels.iosAppStore
      ? [
          {
            source: "/mobile",
            has: [{ type: "header" as const, key: "user-agent", value: ".*(iPhone|iPad|iPod).*" }],
            destination: SITE.channels.iosAppStore,
            permanent: false,
          },
        ]
      : []),
    ...(SITE.channels.googlePlay
      ? [
          {
            source: "/mobile",
            has: [{ type: "header" as const, key: "user-agent", value: ".*Android.*" }],
            destination: SITE.channels.googlePlay,
            permanent: false,
          },
        ]
      : []),
    { source: "/mobile", destination: "/download", permanent: false },
  ],
};
