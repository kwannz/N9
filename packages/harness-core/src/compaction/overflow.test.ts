// 职责：守住超限错误的错误码分类：HTTP 413 与 400 context_length_exceeded 同类，其余错误不算。
// 边界：纯错误对象测试，不发请求。
// 不变量：两类信号都返回非空类别并进入同一条泄洪路径；限流、鉴权与普通 400 不误判。

import * as fc from "fast-check";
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

describe("L1 vendor overflow messages", () => {
  it("classifies Anthropic, Gemini and OpenAI/DeepSeek overflow wording", () => {
    const cases: ReadonlyArray<unknown> = [
      {
        status: 400,
        error: {
          type: "invalid_request_error",
          message: "prompt is too long: 208112 tokens > 200000 maximum",
        },
      },
      new Error("Anthropic 400: prompt is too long"),
      {
        status: 400,
        message:
          "The input token count (1050000) exceeds the maximum number of tokens allowed (1048576).",
      },
      new Error("Gemini error: input token count exceeds the maximum"),
      { status: 400, error: { message: "This model's maximum context length is 65536 tokens." } },
      new Error("400 Bad Request: maximum context length exceeded"),
      { status: 400, message: "too many tokens in request" },
      { message: "too many tokens" },
    ];
    for (const error of cases) {
      expect(classifyOverflowError(error), JSON.stringify(error)).toBe("context-length-exceeded");
    }
  });

  it("keeps unrelated errors outside the overflow categories", () => {
    for (const error of [
      { status: 400, message: "maximum output length is 4096" },
      { status: 429, message: "too many tokens per minute; rate limited" },
      new Error("maximum tool calls reached"),
    ]) {
      expect(classifyOverflowError(error), JSON.stringify(error)).not.toBe("http-413");
    }
    expect(
      classifyOverflowError({ status: 429, message: "too many tokens per minute" }),
    ).toBeUndefined();
  });
});

describe("L1 vendor overflow property", () => {
  it("classifies arbitrary vendor wording wrappers with and without HTTP status", () => {
    const vendorMessage = fc.oneof(
      fc.string({ maxLength: 20 }).map((suffix) => `prompt is too long: ${suffix}`),
      fc
        .string({ maxLength: 20 })
        .map((suffix) => `The input token count (${suffix.length}) exceeds the maximum allowed`),
      fc
        .string({ maxLength: 20 })
        .map((suffix) => `This model's maximum context length is ${suffix}`),
      fc.string({ maxLength: 20 }).map((suffix) => `too many tokens: ${suffix}`),
    );
    fc.assert(
      fc.property(
        vendorMessage,
        fc.oneof(fc.constant(400), fc.constant(undefined)),
        (message, status) => {
          const error = status === undefined ? new Error(message) : { status, message };
          expect(classifyOverflowError(error), message).toBe("context-length-exceeded");
        },
      ),
      { numRuns: 100 },
    );
  });

  it("∀ wrapped error bodies: nested status, code and message signals classify deterministically", () => {
    const wrapperKey = fc.constantFrom(
      "error",
      "response",
      "body",
      "responseBody",
      "payload",
      "details",
      "meta",
      "custom",
    );
    const wrapped = fc
      .tuple(
        fc.constantFrom(
          "http-413" as const,
          "context-length-exceeded" as const,
          "rate-limited" as const,
        ),
        fc.array(wrapperKey, { maxLength: 3 }),
        fc.string({ maxLength: 12 }),
      )
      .map(([kind, keys, suffix]) => {
        const leaf =
          kind === "http-413"
            ? { status: 413, message: `payload too large ${suffix}` }
            : kind === "context-length-exceeded"
              ? {
                  status: 400,
                  code: "context_length_exceeded",
                  message: `prompt is too long: ${suffix}`,
                }
              : { status: 429, message: `too many tokens per minute ${suffix}` };
        const value = [...keys].reverse().reduce<unknown>((inner, key) => ({ [key]: inner }), leaf);
        return { kind, value };
      });
    fc.assert(
      fc.property(wrapped, ({ kind, value }) => {
        expect(classifyOverflowError(value)).toBe(kind === "rate-limited" ? undefined : kind);
      }),
      { numRuns: 80 },
    );
  });
});

describe("413 context hardening", () => {
  it("keeps top-level numeric 413 but ignores bare numbers inside nested arrays", () => {
    expect(classifyOverflowError(413)).toBe("http-413");
    expect(classifyOverflowError({ status: 413 })).toBe("http-413");
    expect(classifyOverflowError({ statusCode: "413" })).toBe("http-413");
    expect(classifyOverflowError({ details: [413] })).toBeUndefined();
    expect(classifyOverflowError([413])).toBeUndefined();
    expect(classifyOverflowError({ response: { data: [413], items: [[413]] } })).toBeUndefined();
    expect(classifyOverflowError({ message: "processed 413 items" })).toBeUndefined();
  });

  it("requires an HTTP/status context for 413 in message bodies", () => {
    for (const message of [
      "Anthropic API error (413): request too large",
      "HTTP 413",
      "HTTP/1.1 413 Payload Too Large",
      "status 413",
      "statusCode: 413",
      "status=413",
      "Request failed with status code 413",
      "413 Request Entity Too Large",
      "Payload Too Large (413)",
      "413: request too large",
      "413",
    ]) {
      expect(classifyOverflowError(new Error(message)), message).toBe("http-413");
    }
    for (const message of [
      "line 413 has a bug",
      "processed 413 records",
      "port 413 is already open",
      "request id 413 was accepted",
      "413 records processed",
      "token budget is 413 total",
      "see http://example.com/413/not-a-status",
    ]) {
      expect(classifyOverflowError(new Error(message)), message).toBeUndefined();
    }
  });

  it("∀ ordinary messages carrying the number 413: never misclassified as overflow", () => {
    const messages = fc.sample(
      fc.tuple(
        fc.constantFrom("line", "record", "item", "file", "port", "revision", "count", "offset"),
        fc.constantFrom(" ", ": ", " #", " = ", " -> "),
        fc.constantFrom("has a bug", "was processed", "is open", "in the report", "total"),
      ),
      { numRuns: 250, seed: 0x4d21_9a7e },
    );
    for (const [subject, separator, tail] of messages) {
      const message = `${subject}${separator}413 ${tail}`;
      expect(classifyOverflowError(new Error(message)), message).toBeUndefined();
    }
    const contextual = fc.sample(
      fc.constantFrom(
        "HTTP 413",
        "status 413",
        "statusCode: 413",
        "Anthropic API error (413): request too large",
        "Request failed with status code 413",
        "413 Payload Too Large",
      ),
      { numRuns: 250, seed: 0x1b6c_5e20 },
    );
    for (const message of contextual) {
      expect(classifyOverflowError(new Error(message)), message).toBe("http-413");
    }
  });
});

describe("Error subclass property extraction", () => {
  // oxlint-disable-next-line effecttsgo/extends-native-error -- 测试 Error 子类属性提取必须继承原生 Error。
  class ApiError extends Error {
    constructor(message: string, fields: Record<string, unknown> = {}) {
      super(message);
      this.name = "ApiError";
      Object.assign(this, fields);
    }
  }

  it("extracts status, code, and nested response fields from Error subclasses", () => {
    expect(classifyOverflowError(new ApiError("request failed", { status: 413 }))).toBe("http-413");
    expect(
      classifyOverflowError(
        new ApiError("request failed", {
          status: 500,
          statusCode: 400,
          responseBody: { error: { code: "context_length_exceeded" } },
        }),
      ),
    ).toBe("context-length-exceeded");
    expect(
      classifyOverflowError(
        Object.assign(new Error("upstream error"), {
          code: "context_length_exceeded",
        }),
      ),
    ).toBe("context-length-exceeded");
    expect(
      classifyOverflowError(
        Object.assign(new Error("upstream error"), {
          statusCode: 400,
          error: { error: { code: "context_length_exceeded" } },
        }),
      ),
    ).toBe("context-length-exceeded");
    expect(
      classifyOverflowError(
        Object.assign(new Error("upstream error"), {
          httpStatus: "413",
        }),
      ),
    ).toBe("http-413");
  });

  it("follows nested Error.cause chains without losing the outer properties", () => {
    const inner = new ApiError("inner failed", {
      status: 400,
      code: "context_length_exceeded",
    });
    expect(classifyOverflowError(new Error("outer failed", { cause: inner }))).toBe(
      "context-length-exceeded",
    );
    const limited = Object.assign(new Error("rate limited"), { status: 429 });
    const outer = new Error("wrapped", { cause: limited });
    expect(classifyOverflowError(outer)).toBeUndefined();
  });

  it("∀ Error subclasses: overflow status/code/body signals classify while unrelated ones do not", () => {
    const safeMessage = fc
      .array(fc.constantFrom("alpha", "beta", "gamma", "delta", "omega"), { maxLength: 4 })
      .map((parts) => parts.join(" ") || "request failed");
    const statusKey = fc.constantFrom("status", "statusCode", "httpStatus", "status_code");
    const wrapperKey = fc.constantFrom(
      "responseBody",
      "response_body",
      "response",
      "body",
      "payload",
      "data",
      "details",
      "error",
    );

    const overflowError = fc.oneof(
      fc.tuple(statusKey, safeMessage).map(([key, message]) => ({
        message,
        props: { [key]: 413 },
        expected: "http-413" as const,
      })),
      fc.tuple(statusKey, safeMessage).map(([key, message]) => ({
        message,
        props: { [key]: "413" },
        expected: "http-413" as const,
      })),
      fc.tuple(statusKey, safeMessage).map(([key, message]) => ({
        message,
        props: { [key]: 400, code: "context_length_exceeded" },
        expected: "context-length-exceeded" as const,
      })),
      fc.tuple(wrapperKey, safeMessage).map(([key, message]) => ({
        message,
        props: { statusCode: 400, [key]: { error: { code: "context_length_exceeded" } } },
        expected: "context-length-exceeded" as const,
      })),
      fc.tuple(wrapperKey, safeMessage).map(([key, message]) => ({
        message,
        props: { status: 400, [key]: { type: "context_length_exceeded" } },
        expected: "context-length-exceeded" as const,
      })),
    );

    fc.assert(
      fc.property(overflowError, ({ message, props, expected }) => {
        const error = new ApiError(message, props);
        expect(classifyOverflowError(error), JSON.stringify(props)).toBe(expected);
      }),
      { numRuns: 250 },
    );

    const unrelatedError = fc
      .tuple(
        safeMessage,
        fc.constantFrom("status", "statusCode", "httpStatus", "status_code"),
        fc.constantFrom(400, 401, 429, 500),
        fc.constantFrom(
          "invalid_request_error",
          "rate_limit_exceeded",
          "invalid_api_key",
          "upstream_error",
        ),
      )
      .map(([message, key, status, code]) => ({
        message,
        props: { [key]: status, code },
      }));

    fc.assert(
      fc.property(unrelatedError, ({ message, props }) => {
        expect(
          classifyOverflowError(new ApiError(message, props)),
          JSON.stringify(props),
        ).toBeUndefined();
      }),
      { numRuns: 250 },
    );
  });
});
