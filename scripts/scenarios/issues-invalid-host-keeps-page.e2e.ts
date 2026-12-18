import { expect } from "e2e";

import { test, WEB } from "./n9.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ n9, app, browser }) => {
  await n9.project("demo");
  await n9.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
