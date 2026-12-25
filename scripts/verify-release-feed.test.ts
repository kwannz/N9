import { describe, expect, it } from "vite-plus/test";

import { appUpdateYmlProblem, gatewaySettingsProblem } from "./verify-release-feed.ts";

describe("gatewaySettingsProblem", () => {
  it.each([
    [
      "the live sign-in API",
      200,
      '{"code":0,"data":{"registration_enabled":true,"turnstile_required":true},"message":"ok"}',
      null,
    ],
    ["an entry whose upstream is down", 504, "<html>504 Gateway Time-out</html>", /HTTP 504/],
    [
      "the API-only host",
      401,
      '{"error":{"message":"Authentication Fails (missing key)"}}',
      /HTTP 401/,
    ],
    ["a page served for any path", 200, "<!doctype html><html></html>", /not the sign-in API/],
    ["an error envelope", 200, '{"code":500,"message":"busy"}', /not the sign-in API/],
  ])("judges %s", (_case, status, body, problem) => {
    const found = gatewaySettingsProblem(status, body);
    if (problem === null) expect(found).toBeNull();
    else expect(found).toMatch(problem);
  });
});

describe("appUpdateYmlProblem", () => {
  it.each([
    ["the latest release's files", "https://github.com/kwannz/N9/releases/latest/download", null],
    ["a mirror", "https://berserkapi.com/n9", null],
    ["0.3.4's HTML page", "https://github.com/kwannz/N9/releases", /serves no update manifests/],
    ["one fixed release", "https://github.com/kwannz/N9/releases/download/v1.0.0", /serves no/],
    ["plain HTTP", "http://localhost:3000", /not HTTPS/],
    ["no URL", "", /missing or malformed/],
  ])("judges %s", (_case, url, problem) => {
    const found = appUpdateYmlProblem(`provider: generic\nurl: ${url}\nupdaterCacheDirName: n9\n`);
    if (problem === null) expect(found).toBeNull();
    else expect(found).toMatch(problem);
  });

  it("rejects a provider that ignores the URL", () => {
    expect(appUpdateYmlProblem("owner: kwannz\nrepo: N9\nprovider: github\n")).toMatch(
      /not generic/,
    );
  });
});
