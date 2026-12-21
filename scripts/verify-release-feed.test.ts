import { describe, expect, it } from "vite-plus/test";

import { appUpdateYmlProblem } from "./verify-release-feed.ts";

describe("appUpdateYmlProblem", () => {
  it.each([
    ["the latest release's files", "https://github.com/kwannz/N9/releases/latest/download", null],
    ["a mirror", "https://n9.codes/n9", null],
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
