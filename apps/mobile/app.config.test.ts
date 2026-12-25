import { DEFAULT_HOSTED_APP_URL } from "@n9tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    N9CODE_EAS_PROJECT_ID: process.env.N9CODE_EAS_PROJECT_ID,
  }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.n9tools.n9"],
  ["production", "com.n9tools.n9"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while n9.berserkapi.com lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it.each([
  ["development", "n9-dev"],
  ["preview", "n9-preview"],
  ["production", "n9"],
])(
  "registers the N9 scheme first and keeps the N9 one for APP_VARIANT=%j",
  async (value, scheme) => {
    const config = await loadConfig(value);
    expect(config.scheme).toEqual([scheme, scheme.replace(/^n9/, "n9code")]);
  },
);

// Whoever owns the Expo project can push code into installed apps.
it("takes updates only from an Expo project the builder names", async () => {
  vi.stubEnv("N9CODE_EAS_PROJECT_ID", undefined);
  const unowned = await loadConfig("production");
  expect(unowned.updates).toMatchObject({ enabled: false });
  expect(JSON.stringify(unowned)).not.toMatch(/u\.expo\.dev|projectId|pingdotgg/);

  vi.stubEnv("N9CODE_EAS_PROJECT_ID", "my-project");
  const owned = await loadConfig("production");
  expect(owned.updates).toMatchObject({ enabled: true, url: "https://u.expo.dev/my-project" });
});
