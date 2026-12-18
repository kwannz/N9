// 职责：守住录制脚本的 I26 不变量：密钥变量名必须属于已知厂商，且请求拒绝重定向。
// 边界：纯逻辑测试，不发网络请求；真实录制仍由维护者手工运行脚本。
// 不变量：未识别的 --key-env 与跨厂商地址一律在 fetch 前拒绝；重定向不会带走密钥。

import { describe, expect, it } from "vite-plus/test";

import { assertSameVendor, RECORDING_REDIRECT } from "./record-n9-harness-replay-fixture.ts";

describe("recording fixture vendor guard", () => {
  it("accepts a recognized key variable with its vendor host", () => {
    expect(() =>
      assertSameVendor("ANTHROPIC_API_KEY", new URL("https://api.anthropic.com/v1/messages")),
    ).not.toThrow();
    expect(() =>
      assertSameVendor("DEEPSEEK_API_KEY", new URL("https://api.deepseek.com/chat/completions")),
    ).not.toThrow();
  });

  it("refuses a recognized key variable directed at another vendor", () => {
    expect(() =>
      assertSameVendor("ANTHROPIC_API_KEY", new URL("https://api.deepseek.com/v1/messages")),
    ).toThrow(/different vendor/);
    expect(() =>
      assertSameVendor("DEEPSEEK_API_KEY", new URL("https://api.anthropic.com/v1/messages")),
    ).toThrow(/different vendor/);
  });

  it("refuses an unrecognized key variable instead of skipping the check", () => {
    for (const keyEnv of ["SECRET_KEY", "CLAUDE_API_KEY"]) {
      expect(() =>
        assertSameVendor(keyEnv, new URL("https://anything.example/v1/messages")),
      ).toThrow(/does not name a known vendor/);
    }
  });

  it("never follows redirects that could carry the key to another origin", () => {
    expect(RECORDING_REDIRECT).toBe("error");
  });
});
