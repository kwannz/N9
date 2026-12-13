// 职责：守住超限错误的错误码分类：HTTP 413 与 400 context_length_exceeded 同类，其余错误不算。
// 边界：纯错误对象测试，不发请求。
// 不变量：两类信号都返回非空类别并进入同一条泄洪路径；限流、鉴权与普通 400 不误判。

import { describe, expect, it } from "vite-plus/test";

import { classifyOverflowError } from "./overflow.ts";

describe("overflow classification", () => {
  it("classifies HTTP 413 from numbers, objects, and messages", () => {
    expect(classifyOverflowError(413)).toBe("http-413");
    expect(classifyOverflowError({ status: 413 })).toBe("http-413");
    expect(classifyOverflowError({ statusCode: "413" })).toBe("http-413");
    expect(classifyOverflowError(new Error("Anthropic API error (413): request too large"))).toBe(
      "http-413",
    );
    expect(classifyOverflowError({ response: { status: 413 } })).toBe("http-413");
  });

  it("classifies 400 context_length_exceeded from codes and messages", () => {
    expect(classifyOverflowError({ status: 400, code: "context_length_exceeded" })).toBe(
      "context-length-exceeded",
    );
    expect(
      classifyOverflowError({
        status: 400,
        error: { type: "invalid_request_error", code: "context_length_exceeded" },
      }),
    ).toBe("context-length-exceeded");
    expect(
      classifyOverflowError(new Error("400 Bad Request: context_length_exceeded: too many tokens")),
    ).toBe("context-length-exceeded");
    expect(classifyOverflowError({ message: "context_length_exceeded: too many tokens" })).toBe(
      "context-length-exceeded",
    );
  });

  it("finds the overflow code inside wrapped response bodies", () => {
    expect(
      classifyOverflowError({
        status: 400,
        responseBody: { error: { code: "context_length_exceeded" } },
      }),
    ).toBe("context-length-exceeded");
    expect(
      classifyOverflowError({
        status: 400,
        responseBody: '{"error":{"code":"context_length_exceeded"}}',
      }),
    ).toBe("context-length-exceeded");
    expect(
      classifyOverflowError({ status: 400, details: [{ code: "context_length_exceeded" }] }),
    ).toBe("context-length-exceeded");
  });

  it("does not classify quota, auth, or unrelated 400 errors", () => {
    expect(classifyOverflowError({ status: 429, code: "rate_limit_exceeded" })).toBeUndefined();
    expect(classifyOverflowError({ status: 401, code: "invalid_api_key" })).toBeUndefined();
    expect(classifyOverflowError({ status: 400, code: "invalid_request_error" })).toBeUndefined();
    expect(classifyOverflowError({ status: 500 })).toBeUndefined();
    expect(classifyOverflowError("network down")).toBeUndefined();
    expect(classifyOverflowError(undefined)).toBeUndefined();
  });

  it("maps both classes to non-empty flood-path categories", () => {
    expect(classifyOverflowError(413)).not.toBeUndefined();
    expect(
      classifyOverflowError({ status: 400, code: "context_length_exceeded" }),
    ).not.toBeUndefined();
  });
});
