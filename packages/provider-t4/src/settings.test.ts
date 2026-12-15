// 职责：守住 Endpoint URL 的校验与配置表单的呈现：只接受可安全广播的 http(s) 地址，首屏先问协议与端点。
// 边界：纯 schema 测试，不读写设置文件、不启动 Pi。
// 不变量：baseUrl 非空时必须是 http(s) 且不含 userinfo/query/hash；空值保持“未配置”；
// 表单顺序是协议 → 端点 → 密钥 → 二进制路径，密钥始终是密码控件。

import * as fc from "fast-check";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { t4HarnessEndpointIdentity } from "./server/conformance.ts";
import { normalizeT4HarnessBaseUrl, T4HarnessSettings } from "./settings.ts";

const decode = Schema.decodeUnknownOption(T4HarnessSettings);

const decodedBaseUrl = (value: string): string | undefined => {
  const decoded = decode({ baseUrl: value });
  return Option.isSome(decoded) ? decoded.value.baseUrl : undefined;
};

describe("N9 Harness settings form", () => {
  const fieldAnnotations = (key: string) => {
    const field = T4HarnessSettings.fields[key as keyof typeof T4HarnessSettings.fields];
    return (
      Schema.resolveAnnotationsKey(field as never) ?? Schema.resolveAnnotations(field as never)
    );
  };

  it("asks for the protocol and endpoint before the binary path", () => {
    expect(Schema.resolveAnnotations(T4HarnessSettings)?.providerSettingsFormSchema?.order).toEqual(
      ["protocol", "baseUrl", "apiKey", "binaryPath"],
    );
  });

  it("labels every visible field for a relay instance and keeps the key masked", () => {
    for (const key of ["protocol", "baseUrl", "apiKey", "binaryPath"]) {
      const annotations = fieldAnnotations(key);
      expect(annotations?.title, key).toBeTruthy();
      expect(annotations?.description, key).toBeTruthy();
    }
    expect(fieldAnnotations("apiKey")?.providerSettingsForm?.control).toBe("password");
    expect(fieldAnnotations("apiKey")?.settingsSecret).toBe(true);
  });
});

describe("N9 Harness endpoint URL", () => {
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

describe("N9 Harness base URL normalization", () => {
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
    // 尾部的 `/` 不是端点身份的一部分：保留它会让同一端点算出两个缓存键。
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/v1/", "openai-responses")).toBe(
      "https://api.deepseek.com/v1",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/v1///", "openai-chat")).toBe(
      "https://api.deepseek.com/v1",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/", "openai-chat")).toBe(
      "https://api.deepseek.com",
    );
    expect(normalizeT4HarnessBaseUrl("https://api.deepseek.com/v1/?route=eu", "google")).toBe(
      "https://api.deepseek.com/v1?route=eu",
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

  it("∀ protocols: trailing slashes normalize once and never change the endpoint identity", () => {
    const protocols = ["openai-chat", "anthropic", "openai-responses", "google"];
    const endpoint = fc.tuple(
      fc.constantFrom("http:", "https:"),
      fc.stringMatching(/^[a-z][a-z0-9-]{1,20}$/u),
      fc.array(fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/u), { maxLength: 3 }),
    );
    fc.assert(
      fc.property(
        fc.constantFrom(...protocols),
        endpoint,
        fc.integer({ min: 1, max: 4 }),
        (protocol, [scheme, host, segments], slashes) => {
          const base = `${scheme}//${host}.example.com${segments.map((segment) => `/${segment}`).join("")}`;
          const normalized = normalizeT4HarnessBaseUrl(base, protocol);
          const withSlashes = `${base}${"/".repeat(slashes)}`;
          // 任意数量的尾部 `/` 都是同一个端点，且归一化是幂等的。
          expect(normalizeT4HarnessBaseUrl(withSlashes, protocol)).toBe(normalized);
          expect(normalizeT4HarnessBaseUrl(normalized, protocol)).toBe(normalized);
          expect(
            t4HarnessEndpointIdentity({ baseUrl: withSlashes, protocol, model: "probe-model" }),
          ).toBe(
            t4HarnessEndpointIdentity({ baseUrl: normalized, protocol, model: "probe-model" }),
          );
        },
      ),
      { numRuns: 80 },
    );
  });
});
