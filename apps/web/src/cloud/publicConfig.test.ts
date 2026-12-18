import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("resolveCloudPublicConfig", () => {
  it("reads deployment values from the environment and the desktop bridge", () => {
    const connectConfig = {
      clerkPublishableKey: `pk_live_${btoa("clerk.example.com$")}`,
      clerkJwtTemplate: "desktop",
      relayUrl: "https://relay.example.com",
    };
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "");
    vi.stubEnv("VITE_N9CODE_RELAY_URL", "");
    vi.stubGlobal("window", { desktopBridge: { connectConfig } });

    expect(resolveCloudPublicConfig()).toMatchObject(connectConfig);
  });
});

describe("hasCloudPublicConfig", () => {
  it("stays false in a personal build even with a complete Connect deployment", () => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", `pk_live_${btoa("clerk.example.com$")}`);
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "n9-relay");
    vi.stubEnv("VITE_N9CODE_RELAY_URL", "https://relay.example.test");
    vi.stubGlobal("window", { location: new URL("https://example.com") });

    expect(hasCloudPublicConfig()).toBe(false);
    expect(hasCloudPublicConfig({} as never)).toBe(false);
  });
});
