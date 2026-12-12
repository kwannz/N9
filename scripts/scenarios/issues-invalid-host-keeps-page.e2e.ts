import { expect } from "e2e";

import { test, WEB } from "./t4.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ t4, app, browser }) => {
  await t4.project("demo");
  await t4.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
