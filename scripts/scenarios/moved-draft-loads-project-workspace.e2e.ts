import { expect } from "e2e";

import { test, WEB } from "./n9.ts";

test(
  "A moved draft loads the workspace default of a project it has never opened",
  WEB,
  async ({ n9, app, browser, screen }) => {
    await n9.project("checkout-project", {
      "n9.json": JSON.stringify({ defaultThreadEnvMode: "local" }),
    });
    await n9.open();
    const picker = browser.locator("[data-draft-project-trigger]");
    const workspace = browser.locator('[data-composer-shortcut="composer.workspace"]');
    await picker.filter({ hasText: "checkout-project" }).waitFor();
    await screen.getByRole("textbox").fill("Plan the implementation");

    await n9.project("worktree-project", {
      "n9.json": JSON.stringify({ defaultThreadEnvMode: "worktree" }),
    });
    await picker.tap();
    await screen.getByRole("option", "worktree-project", { exact: true }).tap();
    await picker.filter({ hasText: "worktree-project" }).waitFor();
    await app.screenshot("workspace-after-moving-draft");
    await expect(workspace).toContainText("New worktree");
  },
);
