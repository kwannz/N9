import { expect } from "e2e";

import { test, WEB } from "./t4.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ t4, app, screen }) => {
    const project = await t4.project("demo");
    const thread = await t4.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await t4.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
