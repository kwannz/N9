// 职责：守住 Endpoint URL 的校验：只接受可安全广播的 http(s) 地址，不接受携带凭据的 URL。
// 边界：纯 schema 测试，不读写设置文件、不启动 Pi。
// 不变量：baseUrl 非空时必须是 http(s) 且不含 userinfo/query/hash；空值保持“未配置”。

import * as fc from "fast-check";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { normalizeT4HarnessBaseUrl, T4HarnessSettings } from "./settings.ts";

const decode = Schema.decodeUnknownOption(T4HarnessSettings);

const decodedBaseUrl = (value: string): string | undefined => {
  const decoded = decode({ baseUrl: value });
  return Option.isSome(decoded) ? decoded.value.baseUrl : undefined;
};

describe("T4 Harness endpoint URL", () => {
  it("accepts empty and plain http(s) addresses", () => {
    for (const value of [
      "",
      "https://api.deepseek.com",
      "https://api.deepseek.com/anthropic",
      "http://127.0.0.1:11434/v1",
    ]) {
      expect(decodedBaseUrl(value), value).toBe(value);
    }
  });

  it("rejects non-http schemes and URLs that carry credentials or fragments", () => {
    for (const value of [
      "file:///etc/passwd",
      "ftp://example.com",
      "not a url",
      "https://sk-live-xxx@api.example.com",
      "https://user:pass@api.example.com",
      "https://api.example.com?token=secret",
      "https://api.example.com#fragment",
    ]) {
      expect(decodedBaseUrl(value), value).toBeUndefined();
    }
  });

  it("only ever admits a plain http(s) address", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.webUrl()), (value) => {
        const decoded = decodedBaseUrl(value);
        // The empty string is the documented “not configured yet” value.
        if (decoded === undefined || decoded.length === 0) return;
        expect(() => new URL(decoded)).not.toThrow();
        const url = new URL(decoded);
        expect(url.protocol === "http:" || url.protocol === "https:").toBe(true);
        expect(url.username).toBe("");
        expect(url.password).toBe("");
        expect(url.search).toBe("");
        expect(url.hash).toBe("");
      }),
    );
  });
});

describe("T4 Harness base URL normalization", () => {
  it("strips one trailing /v1 from Anthropic endpoints only", () => {
    expect(normalizeT4HarnessBaseUrl("https://api.anthropic.com/v1", "anthropic")).toBe(
      "https://api.anthropic.com",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.anthropic.com/v1/", "anthropic")).toBe(
      "https://api.anthropic.com",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/anthropic/v1", " anthropic ")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/anthropic/v1/", "anthropic")).toBe(
      "https://api.deepseek.com/anthropic",
    );
    expect(normalizeT4HarnessBaseUrl("  https://api.anthropic.com/v1  ", "anthropic")).toBe(
      "https://api.anthropic.com",
    );
  });

  it("keeps /v1 for other protocols and leaves empty values alone", () => {
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/v1", "openai-chat")).toBe(
      "https://api.deepseek.com/v1",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/v1/", "openai-responses")).toBe(
      "https://api.deepseek.com/v1/",
    );
    expect(normalizeT4HarnessBaseUrl("", "anthropic")).toBe("");
    expect(normalizeT4HarnessBaseUrl("   ", "anthropic")).toBe("");
  });

  it("falls back to string stripping for unparseable endpoints", () => {
    expect(normalizeT4HarnessBaseUrl("api.anthropic.com/v1", "anthropic")).toBe(
      "api.anthropic.com",
    );
    expect(normalizeT4HarnessBaseUrl("api.anthropic.com/v1/", "anthropic")).toBe(
      "api.anthropic.com",
    );
  });
});
