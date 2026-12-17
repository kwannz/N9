import { expect } from "e2e";

import { test, WEB } from "./n9.ts";

test("A new thread title does not split a joined emoji", WEB, async ({ n9, app, screen }) => {
  await n9.project("demo");
  await n9.open();

  const prefix = "Please review the changes we made in this module";
  const composer = screen.getByRole("textbox");
  await composer.fill(`${prefix} 👩‍💻 before publishing the release notes`);
  await composer.press("Enter");

  const title = screen.getByRole("heading", new RegExp(`^${prefix}`));
  await title.waitFor();
  await app.screenshot("first-message-title");
  expect(await title.textContent()).toMatch(new RegExp(`^${prefix}(?: 👩‍💻)?\\.\\.\\.$`));
});
