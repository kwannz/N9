import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  TELEMETRY_CHANNELS,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_FEATURES,
  TELEMETRY_OUTCOMES,
  TELEMETRY_PLATFORMS,
  telemetryBody,
  telemetryErrorCode,
  telemetryRecord,
  telemetryRequestId,
} from "./telemetryFields.ts";

const KEYS = new Set([
  "service.version",
  "n9.channel",
  "os.type",
  "n9.feature",
  "n9.outcome",
  "n9.error_code",
  "n9.duration_ms",
  "n9.first_token_ms",
  "n9.request_id",
]);
const WORDS = new Set<string>([
  ...TELEMETRY_FEATURES,
  ...TELEMETRY_OUTCOMES,
  ...TELEMETRY_ERROR_CODES,
  ...TELEMETRY_CHANNELS,
  ...TELEMETRY_PLATFORMS,
]);
const listed = (value: string) =>
  WORDS.has(value) || /^\d{1,3}(\.\d{1,3}){2}$/u.test(value) || /^req_[0-9a-f]{32}$/u.test(value);

const secret = fc.oneof(
  fc.constantFrom(
    // Not a real key; in one piece it trips GitHub's push protection.
    ["sk", "bsk", "0123456789abcdefghijABCDEFGHIJ0123456789"].join("-"),
    "someone@example.com",
    "/Users/someone/work/secret-repo/src/main.rs",
    "git push origin feature/salary",
    "帮我重构这个函数",
    "req_0123456789abcdef0123456789abcdefTAIL",
    "0.7.0-someone",
    "toString",
    "constructor",
    "__proto__",
  ),
  fc.string(),
);
const properties = fc.dictionary(
  fc.oneof(
    fc.constantFrom(
      "feature",
      "terminalStatus",
      "outcome",
      "status",
      "errorCode",
      "requestId",
      "durationMs",
      "firstTokenMs",
      "model",
      "instanceId",
    ),
    secret,
  ),
  fc.oneof(secret, fc.double(), fc.anything()),
);
const EVENTS = [
  "provider.request.completed",
  "server.boot.heartbeat",
  "mcp.tool.invoked",
  "mcp.delegated_task.finished",
  "feature.used",
];

describe("telemetryFields", () => {
  it("whatever an event carries, only listed keys and values leave", () => {
    let records = 0;
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...EVENTS), secret),
        properties,
        secret,
        secret,
        (event, values, version, channel) => {
          const record = telemetryRecord(event, values);
          if (record === null) return !EVENTS.includes(event);
          records += 1;
          const body = JSON.stringify(
            telemetryBody({ version, channel, platform: channel }, [record]),
          );
          JSON.parse(body, (key, value) => {
            if (key === "key") expect(KEYS).toContain(value);
            if (key === "stringValue") expect(listed(value), value).toBe(true);
            if (key === "intValue") {
              expect(value).toMatch(/^\d+$/u);
              expect(Number(value)).toBeLessThanOrEqual(86_400_000);
            }
            return value;
          });
          return true;
        },
      ),
      { numRuns: 2_000 },
    );
    expect(records).toBeGreaterThan(500);
  });

  it("a feature that is not a string counts as missing, even one that cannot be converted", () => {
    const missing = telemetryRecord("feature.used");
    expect(missing).toMatchObject({ feature: "other" });
    for (const feature of [Object.create(null), Symbol("x"), { toString: null }, ["thread.pin"]]) {
      expect(telemetryRecord("feature.used", { feature })).toEqual(missing);
    }
    expect(telemetryRecord("feature.used", { feature: "thread.pin" })).toMatchObject({
      feature: "thread",
    });
  });

  it("names the kind of a failure without keeping its text", () => {
    const cases = {
      "api_error_402 API Error: 402 该 API Key 配额不足：剩余 ¥0": "api_key_quota_exceeded",
      "api_error_402 API Error: 402 余额不足": "insufficient_balance",
      "null 401: invalid": "invalid_api_key",
      "api_error_503 busy": "overloaded",
      "x prompt is too long: 900000 tokens": "context_length_exceeded",
      "TypeError: fetch failed": "network_error",
      "request timed out": "timeout",
      "in 4020 files": "other",
    };
    for (const [message, code] of Object.entries(cases)) {
      expect(telemetryErrorCode(message), message).toBe(code);
    }
    expect(telemetryRequestId(`x "request_id":"req_${"a".repeat(32)}"`)).toBe(
      `req_${"a".repeat(32)}`,
    );
    expect(telemetryRequestId(`req_${"a".repeat(33)}`)).toBeUndefined();
  });

  it("a chat keeps its timings, and a failed one the gateway's request id", () => {
    const requestId = `req_${"0".repeat(32)}`;
    const run = { durationMs: 1500.4, firstTokenMs: 200, model: "secret-model" };
    expect(
      telemetryRecord("provider.request.completed", { ...run, terminalStatus: "completed" }),
    ).toEqual({
      feature: "chat",
      outcome: "success",
      errorCode: "none",
      durationMs: 1500,
      firstTokenMs: 200,
    });
    expect(
      telemetryRecord("provider.request.completed", {
        ...run,
        terminalStatus: "failed",
        errorCode: "overloaded",
        requestId,
      }),
    ).toEqual({
      feature: "chat",
      outcome: "failure",
      errorCode: "overloaded",
      durationMs: 1500,
      requestId,
    });
  });
});
