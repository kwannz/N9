import { DEFAULT_HOSTED_APP_URL } from "@n9tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({
    APP_VARIANT: process.env.APP_VARIANT,
    N9CODE_EAS_PROJECT_ID: process.env.N9CODE_EAS_PROJECT_ID,
    N9CODE_APPLE_TEAM_ID: process.env.N9CODE_APPLE_TEAM_ID,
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
  [undefined, "com.berserkapi.n9", "com.n9tools.n9"],
  ["production", "com.berserkapi.n9", "com.n9tools.n9"],
])(
  "keeps the iOS and Android identifiers for APP_VARIANT=%j",
  async (value, iosIdentifier, androidIdentifier) => {
    const config = await loadConfig(value);
    expect(config.ios?.bundleIdentifier).toBe(iosIdentifier);
    expect(config.android?.package).toBe(androidIdentifier);
    const host = new URL(DEFAULT_HOSTED_APP_URL).host;
    expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
    expect(config.ios?.associatedDomains).toContain(`webcredentials:${host}`);
    expect(config.ios?.associatedDomains).toContain("applinks:platform.berserkapi.com");
    expect(config.ios?.associatedDomains).toContain("webcredentials:platform.berserkapi.com");
    expect(config.android?.intentFilters?.[0]?.data).toEqual([
      { scheme: "https", host, pathPrefix: "/threads/" },
    ]);
  },
);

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

it("signs only with the Apple team the builder names", async () => {
  vi.stubEnv("N9CODE_APPLE_TEAM_ID", undefined);
  expect((await loadConfig("production")).ios).not.toHaveProperty("appleTeamId");
  vi.stubEnv("N9CODE_APPLE_TEAM_ID", "MYTEAM1234");
  expect((await loadConfig("production")).ios?.appleTeamId).toBe("MYTEAM1234");
});
