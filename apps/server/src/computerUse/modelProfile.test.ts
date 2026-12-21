// 职责：固化 computer use 模型画像的关键判定：谁能看截图、截图多大、文本预算多少，以及未知模型的可用默认值。
// 边界：只测纯函数；坐标换算与工具行为在 mcp/McpComputerToolkit.test.ts。
// 不变量：任意 (driver, model) 都得到可用画像；丢弃图片的 driver 不因模型能看图而放行。
import { expect, it } from "@effect/vitest";
import * as fc from "fast-check";

import { computerModelProfile } from "./modelProfile.ts";

it.each([
  ["claudeAgent", "claude-opus-5-5[1m]", 1568],
  ["claudeAgent", "claude-opus-4-7", 1568],
  ["claudeAgent", "claude-haiku-4-5", 1092],
  // A date is not a minor version.
  ["claudeAgent", "claude-sonnet-4-20250514", 1092],
  ["claudeAgent", "opus", 1092],
  ["opencode", "anthropic/claude-sonnet-5-5", 1568],
  ["cursor", "claude-4.6-sonnet", 1092],
  ["codex", "gpt-5.4", 1600],
  ["codex", "gpt-6.1-sol", 1280],
  ["codex", "gpt-5.2", 1600],
  ["codex", "gpt-5.3-codex", 1092],
  ["opencode", "openai/gpt-5", 768],
  ["opencode", "openai/gpt-5.1", 768],
  ["pi", "gpt-4o", 768],
  ["pi", "deepseek/deepseek-flash", 1280],
  ["n9", "deepseek-flash", 1280],
  ["antigravity", "gemini-4-pro", 1280],
  ["antigravity", "antigravity-default", 1280],
  // The app withholds images itself where the model cannot read them.
  ["cursor", "some-new-model", 1092],
])("%s with %s gets screenshots of at most %i pixels", (driver, model, screenshotMaxEdge) => {
  expect(computerModelProfile({ driver, model })).toMatchObject({
    images: { readable: true },
    screenshotMaxEdge,
  });
});

it.each([
  ["codex", "gpt-5.3-codex-spark", "model"],
  ["pi", "deepseek-v4-pro", "model"],
  ["opencode", "zai/glm-5.3", "model"],
  ["n9", "some-new-model", "unknown"],
  ["muse", "muse-spark", "driver"],
  ["kiro", "claude-opus-5-5", "driver"],
  ["claudeAgent", "some-new-model", "unknown"],
])("%s with %s works from the tree alone (%s)", (driver, model, because) => {
  expect(computerModelProfile({ driver, model }).images).toEqual({ readable: false, because });
});

it("gives every driver and model a working profile", () => {
  fc.assert(
    fc.property(
      fc.oneof(fc.constant(undefined), fc.constantFrom("constructor", "codex"), fc.string()),
      fc.oneof(
        fc.string(),
        fc.string().map((tail) => `claude-${tail}`),
      ),
      (driver, model) => {
        const profile = computerModelProfile({ driver, model });
        expect(profile.screenshotMaxEdge).toBeGreaterThanOrEqual(768);
        expect(profile.textBudgetBytes).toBeGreaterThanOrEqual(8_000);
        expect(profile.textBudgetBytes).toBeLessThanOrEqual(20_000);
      },
    ),
  );
});
